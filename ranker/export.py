"""Export a fitted scikit-learn model to ranker/model/ for the pipeline to load.

Writes ranker.onnx, meta.json (the contract src/ranker/model.ts checks), and
parity.json (sample inputs + scikit-learn's scores). Afterwards, run
`pnpm run pipeline check-ranker` to confirm Node's onnxruntime agrees.
"""

from __future__ import annotations

import json
from datetime import datetime, timezone
from pathlib import Path

import numpy as np
from skl2onnx import to_onnx

import common
from data import Dataset

MODEL_DIR = Path(__file__).parent / "model"
PARITY_ROWS = 20


def final_estimator(model):
    return model.steps[-1][1] if hasattr(model, "steps") else model


def export(model, data: Dataset, cv: dict | None = None, out_dir: Path = MODEL_DIR) -> Path:
    is_classifier = hasattr(model, "predict_proba")
    # zipmap=False makes classifiers output a plain [n, classes] probability tensor.
    options = {id(final_estimator(model)): {"zipmap": False}} if is_classifier else None
    onx = to_onnx(model, data.X[:1], options=options, target_opset={"": 17, "ai.onnx.ml": 3})
    output = "probabilities" if is_classifier else "variable"
    outputs = [o.name for o in onx.graph.output]
    if output not in outputs:
        raise RuntimeError(f"expected an ONNX output named {output!r}, got {outputs}")

    out_dir.mkdir(parents=True, exist_ok=True)
    (out_dir / "ranker.onnx").write_bytes(onx.SerializeToString())
    meta = {
        "feature_version": data.meta["feature_version"],
        "feature_names": data.feature_names,
        "embedding_model": data.meta["embedding_model"],
        "input": onx.graph.input[0].name,
        "output": output,
        "class_weights": common.class_weights(model),
        "trained_at": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "n_labels": len(data),
        "label_counts": data.counts(),
        "bank_chunks_hash": data.meta["bank_chunks_hash"],
        "model": repr(model),
        "cv": cv,
    }
    (out_dir / "meta.json").write_text(json.dumps(meta, indent=2) + "\n")
    sample = data.X[:PARITY_ROWS]
    parity = {"X": sample.astype(float).tolist(), "scores": np.asarray(common.scores(model, sample), dtype=float).tolist()}
    (out_dir / "parity.json").write_text(json.dumps(parity) + "\n")
    return out_dir
