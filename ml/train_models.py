"""Evaluate one-hour-ahead models using the Chapter 3 household protocol."""

from __future__ import annotations

import argparse
import json
import os
import random
from datetime import datetime, timezone
from pathlib import Path

import numpy as np
import pandas as pd
from sklearn.metrics import mean_absolute_error, mean_squared_error
from sklearn.preprocessing import MinMaxScaler

PROTOCOL = "cspc-chapter-3-hourly-v1"
EXPLORATORY_PROTOCOL = "cspc-chapter-3-hourly-partial-50-v1"
GAP_AWARE_PROTOCOL = "cspc-chapter-3-hourly-gap-aware-v1"
LOOKBACK = 24
DATASET_HOURS = 480
MINIMUM_COVERAGE_SECONDS = 1800
TRAIN_TARGETS = 312
VALIDATION_TARGETS = 72
TEST_TARGETS = 72


def metric_set(actual: np.ndarray, predicted: np.ndarray) -> dict[str, float]:
    nonzero = np.abs(actual) > 1e-9
    mape = (
        np.mean(np.abs((actual[nonzero] - predicted[nonzero]) / actual[nonzero])) * 100
        if np.any(nonzero)
        else 0.0
    )
    return {
        "mae": round(float(mean_absolute_error(actual, predicted)), 4),
        "rmse": round(float(np.sqrt(mean_squared_error(actual, predicted))), 4),
        "mape": round(float(mape), 4),
    }


def load_hourly_series(csv_path: Path) -> pd.Series:
    frame = pd.read_csv(csv_path)
    required = {"measured_at", "interval_energy_kwh", "quality"}
    missing = required.difference(frame.columns)
    if missing:
        raise ValueError(f"CSV is missing required columns: {', '.join(sorted(missing))}")

    frame["measured_at"] = pd.to_datetime(frame["measured_at"], utc=True, errors="coerce")
    frame["interval_energy_kwh"] = pd.to_numeric(frame["interval_energy_kwh"], errors="coerce")
    frame = frame.dropna(subset=["measured_at"])
    start = pd.Timestamp("2026-10-16 00:00", tz="Asia/Manila").tz_convert("UTC")
    expected = pd.date_range(start, periods=DATASET_HOURS, freq="h")
    frame = frame[frame["measured_at"].between(expected[0], expected[-1])]
    duplicates = int(frame["measured_at"].duplicated().sum())
    frame = frame.drop_duplicates(subset=["measured_at"], keep=False)
    indexed = frame.set_index("measured_at").reindex(expected)
    energy = indexed["interval_energy_kwh"]
    missing_count = int(energy.isna().sum())
    present = indexed.index.isin(frame["measured_at"])
    invalid_quality = indexed["quality"].fillna("").ne("valid")
    invalid_energy = ~np.isfinite(energy.fillna(np.nan)) | energy.lt(0)
    invalid_count = int((present & (invalid_quality | invalid_energy)).sum())
    if missing_count or invalid_count or duplicates:
        raise ValueError(
            "Chapter 3 training requires 480 consecutive valid hourly kWh readings "
            f"from 2026-10-16 00:00 to 2026-11-05 00:00 (Asia/Manila). "
            f"Found {DATASET_HOURS - missing_count} of {DATASET_HOURS} hours; "
            f"{missing_count} missing, {invalid_count} flagged or invalid, "
            f"{duplicates} duplicate timestamps. Missing values are not filled; "
            "check the gateway export and documented data corrections before training."
        )
    series = pd.Series(energy.to_numpy(dtype=np.float64), index=expected, name="energy_kwh")
    return series


def load_exploratory_hourly_data(csv_path: Path) -> tuple[pd.Series, np.ndarray, np.ndarray]:
    frame = pd.read_csv(csv_path)
    required = {"measured_at", "interval_energy_kwh", "interval_seconds"}
    missing = required.difference(frame.columns)
    if missing:
        raise ValueError(f"CSV is missing required columns: {', '.join(sorted(missing))}")

    frame["measured_at"] = pd.to_datetime(frame["measured_at"], utc=True, errors="coerce")
    frame["interval_energy_kwh"] = pd.to_numeric(frame["interval_energy_kwh"], errors="coerce")
    frame["interval_seconds"] = pd.to_numeric(frame["interval_seconds"], errors="coerce")
    frame = frame.dropna(subset=["measured_at"])
    start = pd.Timestamp("2026-10-16 00:00", tz="Asia/Manila").tz_convert("UTC")
    expected = pd.date_range(start, periods=DATASET_HOURS, freq="h")
    frame = frame[frame["measured_at"].between(expected[0], expected[-1])]
    duplicates = int(frame["measured_at"].duplicated().sum())
    if duplicates:
        raise ValueError(f"Exploratory forecast cannot use duplicate hourly timestamps ({duplicates}).")

    indexed = frame.set_index("measured_at").reindex(expected)
    energy = indexed["interval_energy_kwh"].to_numpy(dtype=np.float64)
    observed_seconds = np.nan_to_num(
        indexed["interval_seconds"].to_numpy(dtype=np.float64),
        nan=0.0,
    )
    observed_seconds = np.clip(observed_seconds, 0, 3600)
    eligible = (
        (observed_seconds >= MINIMUM_COVERAGE_SECONDS)
        & np.isfinite(energy)
        & (energy >= 0)
    )
    series = pd.Series(energy, index=expected, name="observed_energy_kwh")
    return series, observed_seconds, eligible


def load_gap_aware_hourly_data(csv_path: Path) -> tuple[pd.Series, np.ndarray, np.ndarray]:
    frame = pd.read_csv(csv_path)
    required = {"measured_at", "interval_energy_kwh", "interval_seconds"}
    missing = required.difference(frame.columns)
    if missing:
        raise ValueError(f"CSV is missing required columns: {', '.join(sorted(missing))}")

    frame["measured_at"] = pd.to_datetime(frame["measured_at"], utc=True, errors="coerce")
    frame["interval_energy_kwh"] = pd.to_numeric(frame["interval_energy_kwh"], errors="coerce")
    frame["interval_seconds"] = pd.to_numeric(frame["interval_seconds"], errors="coerce")
    frame = frame.dropna(subset=["measured_at"])
    start = pd.Timestamp("2026-10-16 00:00", tz="Asia/Manila").tz_convert("UTC")
    expected = pd.date_range(start, periods=DATASET_HOURS, freq="h")
    frame = frame[frame["measured_at"].between(expected[0], expected[-1])]
    duplicates = int(frame["measured_at"].duplicated().sum())
    if duplicates:
        raise ValueError(f"Gap-aware forecast cannot use duplicate hourly timestamps ({duplicates}).")

    indexed = frame.set_index("measured_at").reindex(expected)
    present = expected.isin(frame["measured_at"])
    energy = indexed["interval_energy_kwh"].to_numpy(dtype=np.float64)
    observed_seconds = np.nan_to_num(
        indexed["interval_seconds"].to_numpy(dtype=np.float64),
        nan=0.0,
    )
    observed_seconds = np.clip(observed_seconds, 0, 3600)
    previous_slot_present = np.ones(DATASET_HOURS, dtype=bool)
    previous_slot_present[1:] = present[:-1]
    usable = (
        present
        & previous_slot_present
        & np.isfinite(energy)
        & (energy >= 0)
    )
    series = pd.Series(energy, index=expected, name="observed_energy_kwh")
    return series, observed_seconds, usable


def supervised_data(series: pd.Series, lookback: int):
    values = series.to_numpy(dtype=np.float32)
    timestamps = series.index
    sequences, features, targets, target_times = [], [], [], []
    for index in range(lookback, len(values)):
        window = values[index - lookback:index]
        timestamp = timestamps[index]
        sequences.append(window.reshape(lookback, 1))
        features.append(
            np.concatenate(
                [
                    window,
                    [
                        np.sin(2 * np.pi * timestamp.hour / 24),
                        np.cos(2 * np.pi * timestamp.hour / 24),
                    ],
                ]
            )
        )
        targets.append(values[index])
        target_times.append(timestamp)
    return np.array(sequences), np.array(features), np.array(targets), target_times


def run_exploratory_training(
    series: pd.Series,
    observed_seconds: np.ndarray,
    eligible: np.ndarray,
    output_path: Path,
    protocol: str = EXPLORATORY_PROTOCOL,
    stage: str = "combined",
    artifacts_path: Path | None = None,
    input_sha256: str | None = None,
) -> None:
    if stage not in ("combined", "train"):
        raise ValueError(f"Unsupported training stage: {stage}")
    from tensorflow import keras
    from xgboost import XGBRegressor

    raw_values = series.to_numpy(dtype=np.float64)
    windows = []
    for target_index in range(LOOKBACK, DATASET_HOURS):
        if eligible[target_index - LOOKBACK:target_index + 1].all():
            windows.append(target_index)
    target_indices = np.asarray(windows, dtype=np.int64)
    train_indices = target_indices[target_indices < LOOKBACK + TRAIN_TARGETS]
    validation_indices = target_indices[
        (target_indices >= LOOKBACK + TRAIN_TARGETS)
        & (target_indices < LOOKBACK + TRAIN_TARGETS + VALIDATION_TARGETS)
    ]
    fit_indices = target_indices[target_indices < LOOKBACK + TRAIN_TARGETS + VALIDATION_TARGETS]
    test_indices = target_indices[target_indices >= LOOKBACK + TRAIN_TARGETS + VALIDATION_TARGETS]
    print(
        "Usable examples by chronological partition: "
        f"training={len(train_indices)}, validation={len(validation_indices)}, "
        f"test={len(test_indices)}."
    )
    if not len(train_indices) or not len(validation_indices) or not len(test_indices):
        raise ValueError(
            "The selected exploratory rule did not leave at least one complete lookback-and-target "
            f"window in every chronological split (train={len(train_indices)}, "
            f"validation={len(validation_indices)}, test={len(test_indices)})."
        )

    sequences = np.asarray(
        [raw_values[index - LOOKBACK:index] for index in target_indices],
        dtype=np.float32,
    ).reshape(-1, LOOKBACK, 1)
    targets = raw_values[target_indices].astype(np.float32)
    features = []
    for index in target_indices:
        local_hour = series.index[index].tz_convert("Asia/Manila").hour
        features.append(
            np.concatenate(
                [
                    raw_values[index - LOOKBACK:index],
                    [
                        np.sin(2 * np.pi * local_hour / 24),
                        np.cos(2 * np.pi * local_hour / 24),
                    ],
                ]
            )
        )
    xgb_features = np.asarray(features, dtype=np.float32)
    target_position = {index: position for position, index in enumerate(target_indices)}
    train_positions = np.asarray([target_position[index] for index in train_indices])
    validation_positions = np.asarray([target_position[index] for index in validation_indices])
    fit_positions = np.asarray([target_position[index] for index in fit_indices])
    test_positions = np.asarray([target_position[index] for index in test_indices])
    actual = raw_values[test_indices]

    tuning_scaler = MinMaxScaler()
    tuning_values = raw_values[:LOOKBACK + TRAIN_TARGETS]
    tuning_eligible = eligible[:LOOKBACK + TRAIN_TARGETS]
    tuning_scaler.fit(tuning_values[tuning_eligible].reshape(-1, 1))

    def scale_sequences(scaler: MinMaxScaler) -> np.ndarray:
        scaled = np.full(DATASET_HOURS, np.nan, dtype=np.float32)
        scaled[eligible] = scaler.transform(raw_values[eligible].reshape(-1, 1)).reshape(-1)
        return np.asarray(
            [scaled[index - LOOKBACK:index].reshape(LOOKBACK, 1) for index in target_indices],
            dtype=np.float32,
        )

    tuning_sequences = scale_sequences(tuning_scaler)
    tuning_targets = tuning_scaler.transform(targets.reshape(-1, 1)).reshape(-1)
    best_lstm = None
    for units in (16, 32):
        for learning_rate in (0.001, 0.01):
            keras.utils.set_random_seed(42)
            candidate = keras.Sequential(
                [
                    keras.layers.Input(shape=(LOOKBACK, 1)),
                    keras.layers.LSTM(units),
                    keras.layers.Dense(1),
                ]
            )
            candidate.compile(
                optimizer=keras.optimizers.Adam(learning_rate=learning_rate),
                loss="mae",
            )
            history = candidate.fit(
                tuning_sequences[train_positions],
                tuning_targets[train_positions],
                validation_data=(
                    tuning_sequences[validation_positions],
                    tuning_targets[validation_positions],
                ),
                epochs=200,
                batch_size=8,
                callbacks=[
                    keras.callbacks.EarlyStopping(
                        monitor="val_loss", patience=20, restore_best_weights=True
                    )
                ],
                verbose=0,
                shuffle=False,
            )
            best_epoch = int(np.argmin(history.history["val_loss"])) + 1
            validation_scaled = candidate.predict(
                tuning_sequences[validation_positions], verbose=0
            ).reshape(-1, 1)
            validation_predictions = tuning_scaler.inverse_transform(validation_scaled).reshape(-1)
            validation_mae = float(
                mean_absolute_error(raw_values[validation_indices], validation_predictions)
            )
            if best_lstm is None or validation_mae < best_lstm["validationMae"]:
                best_lstm = {
                    "units": units,
                    "learningRate": learning_rate,
                    "epochs": best_epoch,
                    "validationMae": validation_mae,
                }

    final_scaler = MinMaxScaler()
    fit_values = raw_values[:LOOKBACK + TRAIN_TARGETS + VALIDATION_TARGETS]
    fit_eligible = eligible[:LOOKBACK + TRAIN_TARGETS + VALIDATION_TARGETS]
    final_scaler.fit(fit_values[fit_eligible].reshape(-1, 1))
    final_sequences = scale_sequences(final_scaler)
    final_targets = final_scaler.transform(targets.reshape(-1, 1)).reshape(-1)
    lstm_seed_predictions = []
    lstm_training_seed_predictions = []
    for seed in range(42, 47):
        os.environ["PYTHONHASHSEED"] = str(seed)
        random.seed(seed)
        np.random.seed(seed)
        keras.utils.set_random_seed(seed)
        final_model = keras.Sequential(
            [
                keras.layers.Input(shape=(LOOKBACK, 1)),
                keras.layers.LSTM(best_lstm["units"]),
                keras.layers.Dense(1),
            ]
        )
        final_model.compile(
            optimizer=keras.optimizers.Adam(learning_rate=best_lstm["learningRate"]),
            loss="mae",
        )
        final_model.fit(
            final_sequences[fit_positions],
            final_targets[fit_positions],
            epochs=best_lstm["epochs"],
            batch_size=8,
            verbose=0,
            shuffle=False,
        )
        if stage == "train":
            if artifacts_path is None:
                raise ValueError("Training-only mode requires an artifacts directory.")
            artifacts_path.mkdir(parents=True, exist_ok=True)
            final_model.save(artifacts_path / f"lstm-seed-{seed}.keras")
            scaled_prediction = final_model.predict(
                final_sequences[train_positions], verbose=0
            ).reshape(-1, 1)
            lstm_training_seed_predictions.append(
                final_scaler.inverse_transform(scaled_prediction).reshape(-1)
            )
        else:
            scaled_prediction = final_model.predict(
                final_sequences[test_positions], verbose=0
            ).reshape(-1, 1)
            lstm_seed_predictions.append(final_scaler.inverse_transform(scaled_prediction).reshape(-1))
    if stage == "train":
        if artifacts_path is None or input_sha256 is None:
            raise ValueError("Training-only mode requires artifacts directory and input hash.")
        final_scaler_path = artifacts_path / "scaler.joblib"
        from joblib import dump

        dump(final_scaler, final_scaler_path)
    if stage == "combined":
        lstm_seed_predictions = np.asarray(lstm_seed_predictions)
        lstm_predictions = np.mean(lstm_seed_predictions, axis=0)
        lstm_absolute_errors = np.abs(lstm_seed_predictions - actual)

    best_xgb = None
    for estimators in (100, 200):
        for depth in (2, 3):
            for learning_rate in (0.05, 0.1):
                candidate = XGBRegressor(
                    n_estimators=estimators,
                    max_depth=depth,
                    learning_rate=learning_rate,
                    subsample=0.8,
                    objective="reg:squarederror",
                    random_state=42,
                    n_jobs=1,
                )
                candidate.fit(xgb_features[train_positions], raw_values[train_indices])
                validation_predictions = candidate.predict(xgb_features[validation_positions])
                validation_mae = float(
                    mean_absolute_error(raw_values[validation_indices], validation_predictions)
                )
                if best_xgb is None or validation_mae < best_xgb["validationMae"]:
                    best_xgb = {
                        "estimators": estimators,
                        "maxDepth": depth,
                        "learningRate": learning_rate,
                        "validationMae": validation_mae,
                    }

    xgboost = XGBRegressor(
        n_estimators=best_xgb["estimators"],
        max_depth=best_xgb["maxDepth"],
        learning_rate=best_xgb["learningRate"],
        subsample=0.8,
        objective="reg:squarederror",
        random_state=42,
        n_jobs=1,
    )
    xgboost.fit(xgb_features[fit_positions], raw_values[fit_indices])
    if stage == "train":
        if artifacts_path is None or input_sha256 is None:
            raise ValueError("Training-only mode requires artifacts directory and input hash.")
        xgboost.save_model(artifacts_path / "xgboost.json")
        lstm_training_seed_predictions = np.asarray(lstm_training_seed_predictions)
        lstm_training_seed_metrics = [
            metric_set(raw_values[train_indices], predictions)
            for predictions in lstm_training_seed_predictions
        ]
        training_metrics = {
            "lstm": {
                "mean": {
                    key: round(
                        float(np.mean([item[key] for item in lstm_training_seed_metrics])),
                        4,
                    )
                    for key in ("mae", "rmse", "mape")
                },
                "std": {
                    key: round(
                        float(np.std([item[key] for item in lstm_training_seed_metrics], ddof=1)),
                        4,
                    )
                    for key in ("mae", "rmse", "mape")
                },
                "nonzeroActualHours": int(
                    np.count_nonzero(np.abs(raw_values[train_indices]) > 1e-9)
                ),
            },
            "xgboost": metric_set(
                raw_values[train_indices],
                xgboost.predict(xgb_features[train_positions]),
            ),
            "persistence": metric_set(
                raw_values[train_indices],
                raw_values[train_indices - 1],
            ),
            "sameHourPreviousDay": metric_set(
                raw_values[train_indices],
                raw_values[train_indices - LOOKBACK],
            ),
        }
        metadata = {
            "protocol": protocol,
            "inputSha256": input_sha256,
            "lookbackHours": LOOKBACK,
            "trainingMetricsAreInSample": True,
            "trainingMetrics": training_metrics,
            "dataset": {
                "candidateTrainingRecords": len(train_indices),
                "validationRecords": len(validation_indices),
                "finalTrainingRecords": len(fit_indices),
                "testRecords": len(test_indices),
            },
            "selectedHyperparameters": {
                "lstm": {
                    key: value for key, value in best_lstm.items() if key != "validationMae"
                },
                "lstmValidationMaeKwh": round(best_lstm["validationMae"], 4),
                "xgboost": {
                    key: value for key, value in best_xgb.items() if key != "validationMae"
                },
                "xgboostValidationMaeKwh": round(best_xgb["validationMae"], 4),
            },
            "testActualsArePartialCoverage": True,
        }
        manifest_path = artifacts_path / "training-manifest.json"
        manifest_path.write_text(json.dumps(metadata, indent=2), encoding="utf-8")
        print(
            f"Training complete. Saved five LSTM models, XGBoost, scaler, and manifest "
            f"to {artifacts_path}. No test metrics were calculated."
        )
        print_training_metrics(training_metrics, len(train_indices))
        return
    xgb_predictions = xgboost.predict(xgb_features[test_positions])
    persistence_predictions = raw_values[test_indices - 1]
    previous_day_predictions = raw_values[test_indices - LOOKBACK]
    seed_metrics = [metric_set(actual, predictions) for predictions in lstm_seed_predictions]
    metrics = {
        "lstm": {
            "mean": {
                key: round(float(np.mean([item[key] for item in seed_metrics])), 4)
                for key in ("mae", "rmse", "mape")
            },
            "std": {
                key: round(float(np.std([item[key] for item in seed_metrics], ddof=1)), 4)
                for key in ("mae", "rmse", "mape")
            },
            "nonzeroActualHours": int(np.count_nonzero(np.abs(actual) > 1e-9)),
        },
        "xgboost": metric_set(actual, xgb_predictions),
        "persistence": metric_set(actual, persistence_predictions),
        "sameHourPreviousDay": metric_set(actual, previous_day_predictions),
    }

    def span(indices: np.ndarray) -> tuple[str, str]:
        return series.index[indices[0]].isoformat(), series.index[indices[-1]].isoformat()

    training_start, training_end = span(train_indices)
    validation_start, validation_end = span(validation_indices)
    test_start, test_end = span(test_indices)
    data_quality = {
        "eligibleHours": int(np.count_nonzero(eligible)),
        "missingHours": int(np.count_nonzero(observed_seconds == 0)),
        "excludedHours": int(DATASET_HOURS - np.count_nonzero(eligible)),
        "actualsArePartialCoverage": True,
    }
    if protocol == EXPLORATORY_PROTOCOL:
        data_quality["minimumCoverageSeconds"] = MINIMUM_COVERAGE_SECONDS
    else:
        data_quality["qualityFlagIgnored"] = True
        data_quality["eligibilityRule"] = (
            "hour must be present with finite nonnegative energy; "
            "a present hour after a missing slot is unusable"
        )

    result = {
        "verified": True,
        "protocol": protocol,
        "protocolDeviation": True,
        "generatedAt": datetime.now(timezone.utc).isoformat(),
        "granularity": "Hourly",
        "target": "hourly_energy_kwh",
        "units": "kWh",
        "dataQuality": data_quality,
        "dataset": {
            "candidateTrainingRecords": len(train_indices),
            "validationRecords": len(validation_indices),
            "finalTrainingRecords": len(fit_indices),
            "testRecords": len(test_indices),
            "windowStart": series.index[0].isoformat(),
            "windowEnd": (series.index[-1] + pd.Timedelta(hours=1)).isoformat(),
            "trainingStart": training_start,
            "trainingEnd": training_end,
            "validationStart": validation_start,
            "validationEnd": validation_end,
            "testStart": test_start,
            "testEnd": test_end,
        },
        "predictions": [
            {
                "timestamp": timestamp.tz_convert("Asia/Manila").isoformat(),
                "label": timestamp.tz_convert("Asia/Manila").strftime("%m-%d %H:%M"),
                "actual": round(float(observed), 4),
                "actualCoverageSeconds": round(float(observed_seconds[index]), 1),
                "lstm": round(float(lstm), 4),
                "lstmAbsoluteErrorMean": round(float(np.mean(lstm_absolute_errors[:, i])), 4),
                "lstmAbsoluteErrorStd": round(float(np.std(lstm_absolute_errors[:, i], ddof=1)), 4),
                "xgboost": round(float(xgb), 4),
                "persistence": round(float(persistence), 4),
                "sameHourPreviousDay": round(float(previous_day), 4),
            }
            for i, (index, timestamp, observed, lstm, xgb, persistence, previous_day) in enumerate(zip(
                test_indices, series.index[test_indices], actual, lstm_predictions, xgb_predictions,
                persistence_predictions, previous_day_predictions, strict=True
            ))
        ],
        "metrics": metrics,
        "selectedHyperparameters": {
            "lookbackHours": LOOKBACK,
            "lstm": {
                key: value for key, value in best_lstm.items() if key != "validationMae"
            },
            "lstmValidationMaeKwh": round(best_lstm["validationMae"], 4),
            "xgboost": {
                key: value for key, value in best_xgb.items() if key != "validationMae"
            },
            "xgboostValidationMaeKwh": round(best_xgb["validationMae"], 4),
        },
    }
    output_path.parent.mkdir(parents=True, exist_ok=True)
    output_path.write_text(json.dumps(result, indent=2), encoding="utf-8")
    print(
        f"Exploratory forecast written to {output_path}: "
        f"{len(train_indices)} training, {len(validation_indices)} validation, "
        f"{len(test_indices)} test windows."
    )
    print("\nTest-set metrics (kWh targets):")
    print(f"{'Model':<30} {'MAE (kWh)':>18} {'RMSE (kWh)':>18} {'MAPE (%)':>18}")
    print("-" * 86)
    metric_rows = (
        (
            "LSTM (mean +/- SD, 5 seeds)",
            "lstm",
            ("mean", "std"),
        ),
        ("XGBoost", "xgboost", None),
        ("Persistence", "persistence", None),
        ("Same-hour previous day", "sameHourPreviousDay", None),
    )
    for label, model, summary in metric_rows:
        if summary:
            mean_key, std_key = summary
            values = [
                f"{metrics[model][mean_key][key]:.4f} +/- "
                f"{metrics[model][std_key][key]:.4f}"
                for key in ("mae", "rmse", "mape")
            ]
        else:
            values = [
                f"{metrics[model][key]:.4f}"
                for key in ("mae", "rmse", "mape")
            ]
        print(f"{label:<30} {values[0]:>18} {values[1]:>18} {values[2]:>18}")
    print(
        f"\nCommon test targets: {len(test_indices)}; "
        f"LSTM MAPE nonzero targets: {metrics['lstm']['nonzeroActualHours']}."
    )
    if data_quality["actualsArePartialCoverage"]:
        print(
            "Caveat: actuals include partial-coverage hourly readings; "
            "treat these results as exploratory, not verified full-hour consumption."
        )


def run_exploratory_testing(
    series: pd.Series,
    observed_seconds: np.ndarray,
    eligible: np.ndarray,
    artifacts_path: Path,
    output_path: Path,
    protocol: str,
    input_sha256: str,
) -> None:
    from joblib import load
    from tensorflow import keras
    from xgboost import XGBRegressor

    manifest_path = artifacts_path / "training-manifest.json"
    if not manifest_path.is_file():
        raise ValueError(
            f"Training artifacts are missing at {artifacts_path}; run ml/train.py first."
        )
    metadata = json.loads(manifest_path.read_text(encoding="utf-8"))
    if metadata.get("protocol") != protocol:
        raise ValueError("Training artifact protocol does not match the selected test mode.")
    if metadata.get("inputSha256") != input_sha256:
        raise ValueError(
            "The hourly CSV differs from the one used for training; use the same CSV "
            "or train again before testing."
        )

    raw_values = series.to_numpy(dtype=np.float64)
    target_indices = np.asarray(
        [
            target_index
            for target_index in range(LOOKBACK, DATASET_HOURS)
            if eligible[target_index - LOOKBACK:target_index + 1].all()
        ],
        dtype=np.int64,
    )
    train_indices = target_indices[target_indices < LOOKBACK + TRAIN_TARGETS]
    validation_indices = target_indices[
        (target_indices >= LOOKBACK + TRAIN_TARGETS)
        & (target_indices < LOOKBACK + TRAIN_TARGETS + VALIDATION_TARGETS)
    ]
    fit_indices = target_indices[
        target_indices < LOOKBACK + TRAIN_TARGETS + VALIDATION_TARGETS
    ]
    test_indices = target_indices[
        target_indices >= LOOKBACK + TRAIN_TARGETS + VALIDATION_TARGETS
    ]
    expected_counts = metadata["dataset"]
    actual_counts = {
        "candidateTrainingRecords": len(train_indices),
        "validationRecords": len(validation_indices),
        "finalTrainingRecords": len(fit_indices),
        "testRecords": len(test_indices),
    }
    if actual_counts != expected_counts:
        raise ValueError(
            f"Training artifact split counts {expected_counts} do not match "
            f"the current CSV ({actual_counts})."
        )

    scaler = load(artifacts_path / "scaler.joblib")
    test_sequences = np.asarray(
        [
            raw_values[index - LOOKBACK:index]
            for index in test_indices
        ],
        dtype=np.float64,
    )
    scaled_sequences = scaler.transform(
        test_sequences.reshape(-1, 1)
    ).reshape(-1, LOOKBACK, 1)
    lstm_seed_predictions = []
    for seed in range(42, 47):
        model_path = artifacts_path / f"lstm-seed-{seed}.keras"
        if not model_path.is_file():
            raise ValueError(f"Required trained model is missing: {model_path}")
        model = keras.models.load_model(model_path, compile=False)
        scaled_prediction = model.predict(scaled_sequences, verbose=0).reshape(-1, 1)
        lstm_seed_predictions.append(
            scaler.inverse_transform(scaled_prediction).reshape(-1)
        )
    lstm_seed_predictions = np.asarray(lstm_seed_predictions)
    lstm_predictions = np.mean(lstm_seed_predictions, axis=0)
    actual = raw_values[test_indices]

    xgb_features = []
    for index in test_indices:
        local_hour = series.index[index].tz_convert("Asia/Manila").hour
        xgb_features.append(
            np.concatenate(
                [
                    raw_values[index - LOOKBACK:index],
                    [
                        np.sin(2 * np.pi * local_hour / 24),
                        np.cos(2 * np.pi * local_hour / 24),
                    ],
                ]
            )
        )
    xgboost = XGBRegressor()
    xgboost.load_model(artifacts_path / "xgboost.json")
    xgb_predictions = xgboost.predict(np.asarray(xgb_features, dtype=np.float32))
    persistence_predictions = raw_values[test_indices - 1]
    previous_day_predictions = raw_values[test_indices - LOOKBACK]
    lstm_seed_metrics = [
        metric_set(actual, predictions) for predictions in lstm_seed_predictions
    ]
    metrics = {
        "lstm": {
            "mean": {
                key: round(float(np.mean([item[key] for item in lstm_seed_metrics])), 4)
                for key in ("mae", "rmse", "mape")
            },
            "std": {
                key: round(
                    float(np.std([item[key] for item in lstm_seed_metrics], ddof=1)), 4
                )
                for key in ("mae", "rmse", "mape")
            },
            "nonzeroActualHours": int(np.count_nonzero(np.abs(actual) > 1e-9)),
        },
        "xgboost": metric_set(actual, xgb_predictions),
        "persistence": metric_set(actual, persistence_predictions),
        "sameHourPreviousDay": metric_set(actual, previous_day_predictions),
    }

    def span(indices: np.ndarray) -> tuple[str, str]:
        return series.index[indices[0]].isoformat(), series.index[indices[-1]].isoformat()

    training_start, training_end = span(train_indices)
    validation_start, validation_end = span(validation_indices)
    test_start, test_end = span(test_indices)
    data_quality = {
        "eligibleHours": int(np.count_nonzero(eligible)),
        "missingHours": int(np.count_nonzero(observed_seconds == 0)),
        "excludedHours": int(DATASET_HOURS - np.count_nonzero(eligible)),
        "actualsArePartialCoverage": True,
        "qualityFlagIgnored": True,
        "eligibilityRule": (
            "hour must be present with finite nonnegative energy; "
            "a present hour after a missing slot is unusable"
        ),
    }
    result = {
        "verified": True,
        "protocol": protocol,
        "protocolDeviation": True,
        "generatedAt": datetime.now(timezone.utc).isoformat(),
        "granularity": "Hourly",
        "target": "hourly_energy_kwh",
        "units": "kWh",
        "dataQuality": data_quality,
        "dataset": {
            **actual_counts,
            "windowStart": series.index[0].isoformat(),
            "windowEnd": (series.index[-1] + pd.Timedelta(hours=1)).isoformat(),
            "trainingStart": training_start,
            "trainingEnd": training_end,
            "validationStart": validation_start,
            "validationEnd": validation_end,
            "testStart": test_start,
            "testEnd": test_end,
        },
        "predictions": [
            {
                "timestamp": timestamp.tz_convert("Asia/Manila").isoformat(),
                "label": timestamp.tz_convert("Asia/Manila").strftime("%m-%d %H:%M"),
                "actual": round(float(observed), 4),
                "actualCoverageSeconds": round(float(observed_seconds[index]), 1),
                "lstm": round(float(lstm), 4),
                "lstmAbsoluteErrorMean": round(
                    float(np.mean(np.abs(lstm_seed_predictions[:, i] - observed))), 4
                ),
                "lstmAbsoluteErrorStd": round(
                    float(np.std(np.abs(lstm_seed_predictions[:, i] - observed), ddof=1)), 4
                ),
                "xgboost": round(float(xgb), 4),
                "persistence": round(float(persistence), 4),
                "sameHourPreviousDay": round(float(previous_day), 4),
            }
            for i, (index, timestamp, observed, lstm, xgb, persistence, previous_day) in enumerate(
                zip(
                    test_indices,
                    series.index[test_indices],
                    actual,
                    lstm_predictions,
                    xgb_predictions,
                    persistence_predictions,
                    previous_day_predictions,
                    strict=True,
                )
            )
        ],
        "metrics": metrics,
        "selectedHyperparameters": {
            "lookbackHours": LOOKBACK,
            **metadata["selectedHyperparameters"],
        },
    }
    output_path.parent.mkdir(parents=True, exist_ok=True)
    output_path.write_text(json.dumps(result, indent=2), encoding="utf-8")
    print(f"Tested saved models on {len(test_indices)} common test targets.")
    print_test_metrics(metrics, len(test_indices))
    print(f"Test results saved to {output_path}.")


def print_test_metrics(metrics: dict, test_count: int) -> None:
    print_metrics_table(
        "Test-set metrics (kWh targets):",
        metrics,
        test_count,
        target_label="Common test targets",
    )


def print_training_metrics(metrics: dict, training_count: int) -> None:
    print_metrics_table(
        "Training-partition metrics (in-sample; kWh targets):",
        metrics,
        training_count,
        target_label="Training targets",
    )


def print_metrics_table(
    title: str,
    metrics: dict,
    sample_count: int,
    target_label: str,
) -> None:
    print(f"\n{title}")
    print(f"{'Model':<30} {'MAE (kWh)':>18} {'RMSE (kWh)':>18} {'MAPE (%)':>18}")
    print("-" * 86)
    metric_rows = (
        ("LSTM (mean +/- SD, 5 seeds)", "lstm", ("mean", "std")),
        ("XGBoost", "xgboost", None),
        ("Persistence", "persistence", None),
        ("Same-hour previous day", "sameHourPreviousDay", None),
    )
    for label, model, summary in metric_rows:
        if summary:
            mean_key, std_key = summary
            values = [
                f"{metrics[model][mean_key][key]:.4f} +/- "
                f"{metrics[model][std_key][key]:.4f}"
                for key in ("mae", "rmse", "mape")
            ]
        else:
            values = [
                f"{metrics[model][key]:.4f}"
                for key in ("mae", "rmse", "mape")
            ]
        print(f"{label:<30} {values[0]:>18} {values[1]:>18} {values[2]:>18}")
    print(
        f"\n{target_label}: {sample_count}; "
        f"LSTM MAPE nonzero targets: {metrics['lstm']['nonzeroActualHours']}."
    )


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--input", required=True, type=Path, help="Hourly Shelly CSV export")
    parser.add_argument("--output", type=Path)
    parser.add_argument(
        "--mode",
        choices=("strict", "exploratory-50", "exploratory-gap-aware"),
        default="strict",
        help="strict Chapter 3, >=50%% coverage, or missing-hour-aware exploratory run",
    )
    args = parser.parse_args()

    if args.mode in ("exploratory-50", "exploratory-gap-aware"):
        try:
            if args.mode == "exploratory-50":
                series, observed_seconds, eligible = load_exploratory_hourly_data(args.input)
                protocol = EXPLORATORY_PROTOCOL
                default_output = Path("data/model-results-exploratory-50.json")
            else:
                series, observed_seconds, eligible = load_gap_aware_hourly_data(args.input)
                protocol = GAP_AWARE_PROTOCOL
                default_output = Path("data/model-results-gap-aware.json")
        except ValueError as error:
            raise SystemExit(f"Input validation failed: {error}") from None
        run_exploratory_training(
            series,
            observed_seconds,
            eligible,
            args.output or default_output,
            protocol,
        )
        return

    output_path = args.output or Path("data/model-results.json")
    try:
        series = load_hourly_series(args.input)
    except ValueError as error:
        raise SystemExit(f"Input validation failed: {error}") from None

    from tensorflow import keras
    from xgboost import XGBRegressor

    sequences, xgb_features, targets, timestamps = supervised_data(series, LOOKBACK)
    train_end = TRAIN_TARGETS
    validation_end = TRAIN_TARGETS + VALIDATION_TARGETS
    fit_end = validation_end
    test_start_index = LOOKBACK + fit_end

    tuning_scaler = MinMaxScaler()
    tuning_scaler.fit(series.iloc[: LOOKBACK + TRAIN_TARGETS].to_numpy().reshape(-1, 1))
    scaled_series = tuning_scaler.transform(series.to_numpy().reshape(-1, 1)).reshape(-1)
    scaled_sequences = np.array(
        [scaled_series[index - LOOKBACK:index].reshape(LOOKBACK, 1)
         for index in range(LOOKBACK, len(scaled_series))]
    )
    scaled_targets = scaled_series[LOOKBACK:]

    best_lstm = None
    for units in (16, 32):
        for learning_rate in (0.001, 0.01):
            keras.utils.set_random_seed(42)
            candidate = keras.Sequential(
                [
                    keras.layers.Input(shape=(LOOKBACK, 1)),
                    keras.layers.LSTM(units),
                    keras.layers.Dense(1),
                ]
            )
            candidate.compile(
                optimizer=keras.optimizers.Adam(learning_rate=learning_rate),
                loss="mae",
            )
            history = candidate.fit(
                scaled_sequences[:train_end],
                scaled_targets[:train_end],
                validation_data=(
                    scaled_sequences[train_end:validation_end],
                    scaled_targets[train_end:validation_end],
                ),
                epochs=200,
                batch_size=8,
                callbacks=[
                    keras.callbacks.EarlyStopping(
                        monitor="val_loss", patience=20, restore_best_weights=True
                    )
                ],
                verbose=0,
                shuffle=False,
            )
            best_epoch = int(np.argmin(history.history["val_loss"])) + 1
            validation_scaled = candidate.predict(
                scaled_sequences[train_end:validation_end], verbose=0
            ).reshape(-1, 1)
            validation_predictions = tuning_scaler.inverse_transform(validation_scaled).reshape(-1)
            validation_mae = float(
                mean_absolute_error(targets[train_end:validation_end], validation_predictions)
            )
            if best_lstm is None or validation_mae < best_lstm["validationMae"]:
                best_lstm = {
                    "units": units,
                    "learningRate": learning_rate,
                    "epochs": best_epoch,
                    "validationMae": validation_mae,
                }

    final_scaler = MinMaxScaler()
    final_scaler.fit(series.iloc[: LOOKBACK + fit_end].to_numpy().reshape(-1, 1))
    final_scaled_series = final_scaler.transform(series.to_numpy().reshape(-1, 1)).reshape(-1)
    final_sequences = np.array(
        [final_scaled_series[index - LOOKBACK:index].reshape(LOOKBACK, 1)
         for index in range(LOOKBACK, len(final_scaled_series))]
    )
    final_scaled_targets = final_scaled_series[LOOKBACK:]
    lstm_seed_predictions = []
    for seed in range(42, 47):
        os.environ["PYTHONHASHSEED"] = str(seed)
        random.seed(seed)
        np.random.seed(seed)
        keras.utils.set_random_seed(seed)
        final_model = keras.Sequential(
            [
                keras.layers.Input(shape=(LOOKBACK, 1)),
                keras.layers.LSTM(best_lstm["units"]),
                keras.layers.Dense(1),
            ]
        )
        final_model.compile(
            optimizer=keras.optimizers.Adam(learning_rate=best_lstm["learningRate"]),
            loss="mae",
        )
        final_model.fit(
            final_sequences[:fit_end],
            final_scaled_targets[:fit_end],
            epochs=best_lstm["epochs"],
            batch_size=8,
            verbose=0,
            shuffle=False,
        )
        scaled_prediction = final_model.predict(final_sequences[fit_end:], verbose=0).reshape(-1, 1)
        lstm_seed_predictions.append(final_scaler.inverse_transform(scaled_prediction).reshape(-1))
    lstm_seed_predictions = np.asarray(lstm_seed_predictions)
    lstm_predictions = np.mean(lstm_seed_predictions, axis=0)
    lstm_absolute_errors = np.abs(lstm_seed_predictions - targets[fit_end:])

    best_xgb = None
    for estimators in (100, 200):
        for depth in (2, 3):
            for learning_rate in (0.05, 0.1):
                candidate = XGBRegressor(
                    n_estimators=estimators,
                    max_depth=depth,
                    learning_rate=learning_rate,
                    subsample=0.8,
                    objective="reg:squarederror",
                    random_state=42,
                    n_jobs=1,
                )
                candidate.fit(xgb_features[:train_end], targets[:train_end])
                validation_predictions = candidate.predict(xgb_features[train_end:validation_end])
                validation_mae = float(
                    mean_absolute_error(targets[train_end:validation_end], validation_predictions)
                )
                if best_xgb is None or validation_mae < best_xgb["validationMae"]:
                    best_xgb = {
                        "estimators": estimators,
                        "maxDepth": depth,
                        "learningRate": learning_rate,
                        "validationMae": validation_mae,
                    }

    xgboost = XGBRegressor(
        n_estimators=best_xgb["estimators"],
        max_depth=best_xgb["maxDepth"],
        learning_rate=best_xgb["learningRate"],
        subsample=0.8,
        objective="reg:squarederror",
        random_state=42,
        n_jobs=1,
    )
    xgboost.fit(xgb_features[:fit_end], targets[:fit_end])
    xgb_predictions = xgboost.predict(xgb_features[fit_end:])
    test_indices = np.arange(test_start_index, DATASET_HOURS)
    actual = series.to_numpy()[test_indices]
    test_times = series.index[test_indices]
    persistence_predictions = series.to_numpy()[test_indices - 1]
    previous_day_predictions = series.to_numpy()[test_indices - LOOKBACK]
    lstm_seed_metrics = [
        metric_set(actual, predictions) for predictions in lstm_seed_predictions
    ]
    lstm_metrics = {
        "mean": {
            key: round(float(np.mean([item[key] for item in lstm_seed_metrics])), 4)
            for key in ("mae", "rmse", "mape")
        },
        "std": {
            key: round(float(np.std([item[key] for item in lstm_seed_metrics], ddof=1)), 4)
            for key in ("mae", "rmse", "mape")
        },
        "nonzeroActualHours": int(np.count_nonzero(np.abs(actual) > 1e-9)),
    }

    result = {
        "verified": True,
        "protocol": PROTOCOL,
        "generatedAt": datetime.now(timezone.utc).isoformat(),
        "granularity": "Hourly",
        "target": "hourly_energy_kwh",
        "units": "kWh",
        "dataset": {
            "candidateTrainingRecords": train_end,
            "validationRecords": VALIDATION_TARGETS,
            "finalTrainingRecords": fit_end,
            "testRecords": len(actual),
            "windowStart": series.index[0].isoformat(),
            "windowEnd": (series.index[-1] + pd.Timedelta(hours=1)).isoformat(),
            "trainingStart": timestamps[0].isoformat(),
            "trainingEnd": timestamps[train_end - 1].isoformat(),
            "validationStart": timestamps[train_end].isoformat(),
            "validationEnd": timestamps[validation_end - 1].isoformat(),
            "testStart": test_times[0].isoformat(),
            "testEnd": test_times[-1].isoformat(),
        },
        "predictions": [
            {
                "timestamp": timestamp.tz_convert("Asia/Manila").isoformat(),
                "label": timestamp.tz_convert("Asia/Manila").strftime("%m-%d %H:%M"),
                "actual": round(float(observed), 4),
                "lstm": round(float(lstm), 4),
                "lstmAbsoluteErrorMean": round(float(np.mean(lstm_absolute_errors[:, i])), 4),
                "lstmAbsoluteErrorStd": round(float(np.std(lstm_absolute_errors[:, i], ddof=1)), 4),
                "xgboost": round(float(xgb), 4),
                "persistence": round(float(persistence), 4),
                "sameHourPreviousDay": round(float(previous_day), 4),
            }
            for i, (timestamp, observed, lstm, xgb, persistence, previous_day) in enumerate(zip(
                test_times, actual, lstm_predictions, xgb_predictions,
                persistence_predictions, previous_day_predictions, strict=True
            ))
        ],
        "metrics": {
            "lstm": lstm_metrics,
            "xgboost": metric_set(actual, xgb_predictions),
            "persistence": metric_set(actual, persistence_predictions),
            "sameHourPreviousDay": metric_set(actual, previous_day_predictions),
        },
        "selectedHyperparameters": {
            "lookbackHours": LOOKBACK,
            "lstm": {
                key: value for key, value in best_lstm.items() if key != "validationMae"
            },
            "lstmValidationMaeKwh": round(best_lstm["validationMae"], 4),
            "xgboost": {
                key: value for key, value in best_xgb.items() if key != "validationMae"
            },
            "xgboostValidationMaeKwh": round(best_xgb["validationMae"], 4),
        },
    }
    output_path.parent.mkdir(parents=True, exist_ok=True)
    output_path.write_text(json.dumps(result, indent=2), encoding="utf-8")
    print(f"Verified model results written to {output_path}")


if __name__ == "__main__":
    main()
