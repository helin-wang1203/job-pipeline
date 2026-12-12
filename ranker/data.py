"""Load the training data written by `pnpm run pipeline export-training`."""

from __future__ import annotations

import json
from dataclasses import dataclass
from pathlib import Path

import numpy as np

DATA_DIR = Path(__file__).parent / "data"
LABEL_NAMES = {0: "no", 1: "maybe", 2: "apply"}


@dataclass
class Dataset:
    X: np.ndarray  # (n, n_features) float32; columns named in feature_names
    y: np.ndarray  # (n,) 0 = no, 1 = maybe, 2 = apply
    baseline: np.ndarray  # (n,) today's similarity score: the ranking to beat
    ids: list[str]
    files: list[str]  # the batch file each label came from
    feature_names: list[str]
    meta: dict  # features.json: feature version, embedding model, bank hash

    def __len__(self) -> int:
        return len(self.y)

    def counts(self) -> dict[str, int]:
        return {name: int((self.y == v).sum()) for v, name in LABEL_NAMES.items()}


def load(data_dir: Path = DATA_DIR) -> Dataset:
    meta_path, rows_path = data_dir / "features.json", data_dir / "train.jsonl"
    if not rows_path.exists():
        raise SystemExit("No training data. Run `pnpm run pipeline export-training` from the repo root first.")
    meta = json.loads(meta_path.read_text())
    rows = [json.loads(line) for line in rows_path.read_text().splitlines() if line.strip()]
    if not rows:
        raise SystemExit("No labeled postings yet. Fill in a batch in profile/labels/ and export again.")
    X = np.asarray([r["features"] for r in rows], dtype=np.float32)
    if X.shape[1] != len(meta["feature_names"]):
        raise SystemExit("train.jsonl and features.json disagree on the feature count; export again.")
    return Dataset(
        X=X,
        y=np.asarray([r["y"] for r in rows], dtype=np.int64),
        baseline=np.asarray([r["baseline"] for r in rows], dtype=np.float64),
        ids=[r["id"] for r in rows],
        files=[r["file"] for r in rows],
        feature_names=meta["feature_names"],
        meta=meta,
    )
