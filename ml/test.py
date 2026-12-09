"""Evaluate saved gap-aware forecasting models on their held-out test targets."""

from __future__ import annotations

import argparse
import hashlib
from pathlib import Path

from train_models import (
    GAP_AWARE_PROTOCOL,
    load_gap_aware_hourly_data,
    run_exploratory_testing,
)


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as source:
        for chunk in iter(lambda: source.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def main() -> None:
    parser = argparse.ArgumentParser(
        description="Test saved gap-aware hourly models without retraining them."
    )
    parser.add_argument("--input", required=True, type=Path, help="Same hourly CSV used to train")
    parser.add_argument(
        "--artifacts",
        type=Path,
        default=Path("data/gap-aware-models"),
        help="Directory containing trained models and metadata",
    )
    parser.add_argument(
        "--output",
        type=Path,
        default=Path("data/model-results-gap-aware.json"),
        help="Path for test predictions and metrics",
    )
    args = parser.parse_args()

    if not args.input.is_file():
        raise SystemExit(f"Input CSV not found: {args.input}")

    try:
        series, observed_seconds, eligible = load_gap_aware_hourly_data(args.input)
        run_exploratory_testing(
            series,
            observed_seconds,
            eligible,
            artifacts_path=args.artifacts,
            output_path=args.output,
            protocol=GAP_AWARE_PROTOCOL,
            input_sha256=sha256_file(args.input),
        )
    except ValueError as error:
        raise SystemExit(f"Testing failed: {error}") from None


if __name__ == "__main__":
    main()
