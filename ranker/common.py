"""How a fitted model turns into one ranking score. Shared by evaluation and export,
so the score evaluated here is exactly the score the pipeline computes from ONNX."""

from __future__ import annotations

import numpy as np


def class_weights(model) -> list[float]:
    """Per-output weights: score = sum(output[c] * weight[c]).

    Classifiers: weight = class / max class, so a binary model scores P(class 1) and a
    3-class (0/1/2) model scores P(maybe) * 0.5 + P(apply). Regressors: their one output.
    """
    if hasattr(model, "predict_proba"):
        classes = np.asarray(model.classes_, dtype=float)
        if classes.min() < 0 or classes.max() <= 0:
            raise ValueError(f"classes must be non-negative numbers with a positive maximum, got {model.classes_}")
        return (classes / classes.max()).tolist()
    return [1.0]


def scores(model, X: np.ndarray) -> np.ndarray:
    if hasattr(model, "predict_proba"):
        return model.predict_proba(X) @ np.asarray(class_weights(model))
    return np.asarray(model.predict(X), dtype=float).ravel()
