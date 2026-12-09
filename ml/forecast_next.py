"""Next-24-hour energy outlook from the saved gap-aware models.

Loads the five saved LSTM refits, the MinMax scaler and the XGBoost model from a
training-artifacts folder and forecasts the hours after the latest complete hour.
The LSTM forward pass runs in NumPy from the saved weights, so TensorFlow is not
needed here (Windows Smart App Control can block TensorFlow's DLLs).

Forecasting is recursive: each predicted hour becomes input for the next one.
Missing hours inside the 24-hour lookback are filled the same way (the model's
own prediction), and every filled hour is counted in the output.

With --history-output it also writes a daily forecast history: for every past day,
the 24-hour forecast the same saved models would have issued at 00:00 Manila time
using only the readings before that midnight, next to that day's actual readings.
Days inside the models' final training period are marked, because those forecasts
are not out-of-sample.

    python ml/forecast_next.py --input readings.csv --artifacts data/gap-aware-models-run2 \
        --output data/forecast-outlook.json \
        [--history-output data/forecast-history.json --results data/model-results-gap-aware-run2.json]
"""

from __future__ import annotations

import argparse
import io
import json
import zipfile
from datetime import datetime, timezone
from pathlib import Path

import h5py
import joblib
import numpy as np
import pandas as pd

LOOKBACK = 24
HORIZON = 24
HISTORY_HOURS = 24
# Give up if the lookback would need more than this many model-filled hours.
MAX_FILLED_HOURS = 48
MANILA = "Asia/Manila"


def sigmoid(value: np.ndarray) -> np.ndarray:
    return 1.0 / (1.0 + np.exp(-value))


class NumpyLstm:
    """Keras LSTM(units) -> Dense(1), loaded from a .keras file (gate order i, f, c, o)."""

    def __init__(self, path: Path):
        with zipfile.ZipFile(path) as archive:
            config = json.loads(archive.read("config.json"))
            weights = h5py.File(io.BytesIO(archive.read("model.weights.h5")), "r")
            self.kernel = np.asarray(weights["layers/lstm/cell/vars/0"], dtype=np.float64)
            self.recurrent = np.asarray(weights["layers/lstm/cell/vars/1"], dtype=np.float64)
            self.bias = np.asarray(weights["layers/lstm/cell/vars/2"], dtype=np.float64)
            self.dense_kernel = np.asarray(weights["layers/dense/vars/0"], dtype=np.float64)
            self.dense_bias = np.asarray(weights["layers/dense/vars/1"], dtype=np.float64)
        layers = {layer["class_name"]: layer["config"] for layer in config["config"]["layers"]}
        lstm = layers["LSTM"]
        if (
            lstm.get("activation") != "tanh"
            or lstm.get("recurrent_activation") != "sigmoid"
            or lstm.get("return_sequences")
            or lstm.get("go_backwards")
            or layers["Dense"].get("activation") != "linear"
        ):
            raise ValueError(f"{path.name}: unsupported LSTM configuration")
        self.units = int(lstm["units"])

    def predict(self, sequences: np.ndarray) -> np.ndarray:
        """sequences: (batch, timesteps, 1) scaled values -> (batch,) scaled predictions."""
        batch = sequences.shape[0]
        hidden = np.zeros((batch, self.units))
        cell = np.zeros((batch, self.units))
        u = self.units
        for step in range(sequences.shape[1]):
            z = sequences[:, step, :] @ self.kernel + hidden @ self.recurrent + self.bias
            input_gate = sigmoid(z[:, :u])
            forget_gate = sigmoid(z[:, u:2 * u])
            candidate = np.tanh(z[:, 2 * u:3 * u])
            output_gate = sigmoid(z[:, 3 * u:])
            cell = forget_gate * cell + input_gate * candidate
            hidden = output_gate * np.tanh(cell)
        return (hidden @ self.dense_kernel + self.dense_bias).reshape(-1)


class SavedModels:
    def __init__(self, artifacts: Path):
        from xgboost import XGBRegressor

        lstm_paths = sorted(artifacts.glob("lstm-seed-*.keras"))
        if not lstm_paths:
            raise FileNotFoundError(f"No lstm-seed-*.keras files in {artifacts}")
        self.lstms = [NumpyLstm(path) for path in lstm_paths]
        self.scaler = joblib.load(artifacts / "scaler.joblib")
        self.xgboost = XGBRegressor()
        self.xgboost.load_model(artifacts / "xgboost.json")
        manifest_path = artifacts / "training-manifest.json"
        self.manifest = json.loads(manifest_path.read_text(encoding="utf-8")) if manifest_path.exists() else {}

    def lstm_seed_predictions(self, windows: np.ndarray) -> np.ndarray:
        """windows: (batch, 24) kWh -> (seeds, batch) kWh."""
        scaled = self.scaler.transform(windows.reshape(-1, 1)).reshape(-1, LOOKBACK, 1)
        return np.asarray([
            self.scaler.inverse_transform(model.predict(scaled).reshape(-1, 1)).reshape(-1)
            for model in self.lstms
        ])

    def xgboost_predictions(self, windows: np.ndarray, target_times: list[pd.Timestamp]) -> np.ndarray:
        hours = np.asarray([time.tz_convert(MANILA).hour for time in target_times], dtype=np.float64)
        features = np.column_stack([
            windows,
            np.sin(2 * np.pi * hours / 24),
            np.cos(2 * np.pi * hours / 24),
        ]).astype(np.float32)
        return self.xgboost.predict(features).astype(np.float64)


def load_hourly(csv_path: Path) -> pd.Series:
    frame = pd.read_csv(csv_path)
    frame["measured_at"] = pd.to_datetime(frame["measured_at"], utc=True, errors="coerce")
    frame["interval_energy_kwh"] = pd.to_numeric(frame["interval_energy_kwh"], errors="coerce")
    frame = frame.dropna(subset=["measured_at"]).drop_duplicates(subset=["measured_at"], keep="last")
    frame = frame[np.isfinite(frame["interval_energy_kwh"]) & (frame["interval_energy_kwh"] >= 0)]
    return frame.set_index("measured_at")["interval_energy_kwh"].sort_index().astype(np.float64)


def build_outlook(
    series: pd.Series,
    models: SavedModels,
    now: pd.Timestamp,
    issue_hour: pd.Timestamp | None = None,
) -> dict:
    """Forecast the 24 hours after the latest complete hour.

    With issue_hour, forecast the 24 hours starting at issue_hour instead, using only
    readings before it (missing hours just before it are filled by the model).
    """
    current_hour = issue_hour if issue_hour is not None else now.floor("h")
    complete = series[series.index < current_hour]
    if complete.empty:
        raise ValueError("No complete hourly readings are available for the outlook")
    last_hour = current_hour - pd.Timedelta(hours=1) if issue_hour is not None else complete.index[-1]

    # Start from the most recent run of 24 consecutive recorded hours, then roll forward
    # to the last complete hour, filling any missing hour with the model's own prediction.
    hourly = complete.reindex(pd.date_range(complete.index[0], last_hour, freq="h"))
    present = hourly.notna().to_numpy()
    run_end = None
    run_length = 0
    for index in range(len(present) - 1, -1, -1):
        run_length = run_length + 1 if present[index] else 0
        if run_length >= LOOKBACK:
            run_end = index + LOOKBACK - 1
            break
    if run_end is None:
        raise ValueError("Need at least 24 consecutive recorded hours to start the outlook")

    values = list(hourly.iloc[run_end - LOOKBACK + 1:run_end + 1].to_numpy())
    filled = 0
    for index in range(run_end + 1, len(hourly)):
        actual = hourly.iloc[index]
        if np.isnan(actual):
            window = np.asarray(values[-LOOKBACK:]).reshape(1, -1)
            actual = float(np.mean(models.lstm_seed_predictions(window)))
            filled += 1
            if filled > MAX_FILLED_HOURS:
                raise ValueError("Too many missing hours since the last complete day of readings")
        values.append(max(0.0, float(actual)))
    filled_in_lookback = int(np.count_nonzero(np.isnan(hourly.iloc[-LOOKBACK:].to_numpy())))

    lstm_values = list(values[-LOOKBACK:])
    xgb_values = list(values[-LOOKBACK:])
    forecast = []
    for step in range(1, HORIZON + 1):
        target = last_hour + pd.Timedelta(hours=step)
        seed_predictions = models.lstm_seed_predictions(np.asarray(lstm_values[-LOOKBACK:]).reshape(1, -1))[:, 0]
        lstm = max(0.0, float(np.mean(seed_predictions)))
        xgb = max(0.0, float(models.xgboost_predictions(np.asarray(xgb_values[-LOOKBACK:]).reshape(1, -1), [target])[0]))
        lstm_values.append(lstm)
        xgb_values.append(xgb)
        forecast.append({
            "timestamp": target.tz_convert(MANILA).isoformat(),
            "lstm": round(lstm, 4),
            "lstmSeedStd": round(float(np.std(seed_predictions, ddof=1)), 4),
            "xgboost": round(xgb, 4),
        })

    history_index = pd.date_range(last_hour - pd.Timedelta(hours=HISTORY_HOURS - 1), last_hour, freq="h")
    history = [
        {
            "timestamp": time.tz_convert(MANILA).isoformat(),
            "actual": None if np.isnan(value) else round(float(value), 4),
        }
        for time, value in zip(history_index, complete.reindex(history_index).to_numpy())
    ]
    return {
        "verified": True,
        "kind": "next-24-hour-outlook",
        "generatedAt": datetime.now(timezone.utc).isoformat(),
        "units": "kWh",
        "method": "recursive",
        "lookbackHours": LOOKBACK,
        "horizonHours": HORIZON,
        "lastActualHour": last_hour.tz_convert(MANILA).isoformat(),
        "filledLookbackHours": filled_in_lookback,
        "modelProtocol": models.manifest.get("protocol"),
        "lstmSeeds": len(models.lstms),
        "history": history,
        "forecast": forecast,
    }


def final_training_end(results_path: Path | None) -> pd.Timestamp | None:
    """Last hour the saved models were fitted on (training + validation partitions)."""
    if results_path is None or not results_path.exists():
        return None
    dataset = json.loads(results_path.read_text(encoding="utf-8")).get("dataset", {})
    end = dataset.get("validationEnd") or dataset.get("trainingEnd")
    return pd.Timestamp(end).tz_convert("UTC") if end else None


def build_history(
    series: pd.Series,
    models: SavedModels,
    now: pd.Timestamp,
    training_end: pd.Timestamp | None,
    previous: dict | None = None,
) -> dict:
    """One 24-hour forecast per Manila day, issued at that day's midnight, plus the day's actuals.

    Finished days from a previous history made with the same models are reused as-is,
    since neither their inputs nor their actuals change any more.
    """
    if series.empty:
        raise ValueError("No hourly readings are available for the forecast history")
    training_end_text = training_end.tz_convert(MANILA).isoformat() if training_end is not None else None
    reusable = {}
    if (
        previous
        and previous.get("kind") == "daily-forecast-history"
        and previous.get("modelProtocol") == models.manifest.get("protocol")
        and previous.get("lstmSeeds") == len(models.lstms)
        and previous.get("finalTrainingEnd") == training_end_text
    ):
        reusable = {day["date"]: day for day in previous.get("days", []) if day.get("complete")}
    current_hour = now.floor("h")
    first_day = (series.index[0] + pd.Timedelta(hours=LOOKBACK)).tz_convert(MANILA).ceil("D")
    last_day = now.tz_convert(MANILA).floor("D")
    days = []
    skipped = []
    for day in pd.date_range(first_day, last_day, freq="D"):
        issue_hour = day.tz_convert("UTC")
        date = day.strftime("%Y-%m-%d")
        if date in reusable:
            days.append(reusable[date])
            continue
        try:
            outlook = build_outlook(series, models, now, issue_hour=issue_hour)
        except ValueError as error:
            skipped.append({"date": date, "reason": str(error)})
            continue
        points = []
        for point in outlook["forecast"]:
            target = pd.Timestamp(point["timestamp"]).tz_convert("UTC")
            actual = series.get(target) if target < current_hour else None
            points.append({
                "timestamp": point["timestamp"],
                "actual": None if actual is None or np.isnan(actual) else round(float(actual), 4),
                "lstm": point["lstm"],
                "xgboost": point["xgboost"],
            })
        days.append({
            "date": date,
            "issuedAt": day.isoformat(),
            "inTrainingPeriod": bool(training_end is not None and issue_hour <= training_end),
            "complete": bool(issue_hour + pd.Timedelta(hours=HORIZON) <= current_hour),
            "filledLookbackHours": outlook["filledLookbackHours"],
            "points": points,
        })
    return {
        "verified": True,
        "kind": "daily-forecast-history",
        "generatedAt": datetime.now(timezone.utc).isoformat(),
        "units": "kWh",
        "method": "recursive, issued at 00:00 Asia/Manila from readings before that midnight",
        "finalTrainingEnd": training_end_text,
        "modelProtocol": models.manifest.get("protocol"),
        "lstmSeeds": len(models.lstms),
        "days": days,
        "skipped": skipped,
    }


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--input", required=True, type=Path, help="Hourly CSV (measured_at, interval_energy_kwh)")
    parser.add_argument("--artifacts", required=True, type=Path, help="Saved training artifacts folder")
    parser.add_argument("--output", required=True, type=Path)
    parser.add_argument("--history-output", type=Path, help="Also write the daily forecast history here")
    parser.add_argument("--results", type=Path, help="Model results JSON with the training partition dates")
    args = parser.parse_args()

    models = SavedModels(args.artifacts)
    series = load_hourly(args.input)
    now = pd.Timestamp.now(tz="UTC")
    outlook = build_outlook(series, models, now)
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps(outlook, indent=2), encoding="utf-8")
    print(
        f"Outlook written to {args.output}: {HORIZON} hours after {outlook['lastActualHour']} "
        f"({outlook['filledLookbackHours']} lookback hours filled by the model)."
    )
    if args.history_output:
        previous = None
        if args.history_output.exists():
            try:
                previous = json.loads(args.history_output.read_text(encoding="utf-8"))
            except (OSError, ValueError):
                previous = None
        try:
            history = build_history(series, models, now, final_training_end(args.results), previous)
        except ValueError as error:
            # The outlook above is already written; a history problem must not fail it.
            print(f"Forecast history skipped: {error}")
            return
        args.history_output.parent.mkdir(parents=True, exist_ok=True)
        args.history_output.write_text(json.dumps(history, indent=1), encoding="utf-8")
        print(
            f"Forecast history written to {args.history_output}: "
            f"{len(history['days'])} days, {len(history['skipped'])} skipped."
        )


if __name__ == "__main__":
    main()
