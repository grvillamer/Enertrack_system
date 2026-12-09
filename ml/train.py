"""Train gap-aware forecasting models and save artifacts for a later test run."""

from __future__ import annotations

import argparse
import hashlib
from pathlib import Path

from train_models import GAP_AWARE_PROTOCOL, load_gap_aware_hourly_data, run_exploratory_training


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as source:
        for chunk in iter(lambda: source.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def main() -> None:
    parser = argparse.ArgumentParser(
        description="Train gap-aware hourly models without calculating test metrics."
    )
    parser.add_argument("--input", required=True, type=Path, help="Hourly Shelly CSV export")
    parser.add_argument(
        "--artifacts",
        type=Path,
        default=Path("data/gap-aware-models"),
        help="Directory for trained models and training metadata",
    )
    args = parser.parse_args()

    if not args.input.is_file():
        raise SystemExit(f"Input CSV not found: {args.input}")
    if args.artifacts.exists() and any(args.artifacts.iterdir()):
        raise SystemExit(
            f"Artifacts directory is not empty: {args.artifacts}. "
            "Choose a new directory or move the existing artifacts first."
        )

    try:
        series, observed_seconds, eligible = load_gap_aware_hourly_data(args.input)
        run_exploratory_training(
            series,
            observed_seconds,
            eligible,
            output_path=Path("data/model-results-gap-aware.json"),
            protocol=GAP_AWARE_PROTOCOL,
            stage="train",
            artifacts_path=args.artifacts,
            input_sha256=sha256_file(args.input),
        )
    except ValueError as error:
        raise SystemExit(f"Training failed: {error}") from None


if __name__ == "__main__":
    main()
    