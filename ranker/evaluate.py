"""Cross-validated comparison of a model against today's similarity ranking.

Run on its own (`python ranker/evaluate.py`) to see the baseline's numbers:
that's the bar a model has to clear before it's worth enabling.
"""

from __future__ import annotations

from typing import Callable

import numpy as np
from sklearn.metrics import average_precision_score, ndcg_score
from sklearn.model_selection import RepeatedStratifiedKFold

import common
from data import Dataset, load

MIN_LABELS = 40
MIN_PER_CLASS = 5
TOP_SHARE = 0.2  # "top of the ranking" = the best-scored 20% of a fold


def metrics(score: np.ndarray, y: np.ndarray) -> dict[str, float]:
    """All higher-is-better.

    ap:       average precision, treating maybe + apply as relevant.
    ndcg:     ranking quality with graded gains (apply 2, maybe 1, no 0).
    apply@20: share of the fold's "apply" postings that land in its top 20%.
    """
    out = {"ap": average_precision_score(y >= 1, score), "ndcg": ndcg_score(y[None, :], score[None, :])}
    if (y == 2).any():
        top = np.argsort(-score)[: max(1, int(round(len(y) * TOP_SHARE)))]
        out["apply@20"] = float((y[top] == 2).sum() / (y == 2).sum())
    return out


def check_enough(data: Dataset) -> None:
    counts = data.counts()
    relevant = counts["maybe"] + counts["apply"]
    if len(data) < MIN_LABELS or relevant < MIN_PER_CLASS or counts["no"] < MIN_PER_CLASS:
        raise SystemExit(
            f"Not enough labels yet: {counts}. Need at least {MIN_LABELS} labeled postings, with "
            f"{MIN_PER_CLASS}+ marked maybe/apply and {MIN_PER_CLASS}+ marked no. Label another batch."
        )


def cross_validate(
    build_model: Callable[[], object],
    make_target: Callable[[np.ndarray], np.ndarray],
    data: Dataset,
    n_splits: int = 5,
    n_repeats: int = 3,
    seed: int = 0,
) -> dict[str, dict[str, tuple[float, float]]]:
    """Repeated stratified k-fold. Each fold trains on the rest and scores the held-out part;
    the baseline scores the same held-out part by similarity. Returns {who: {metric: (mean, std)}}."""
    strata = np.minimum(data.y, 1) if np.bincount(data.y, minlength=3).min() < n_splits else data.y
    folds = RepeatedStratifiedKFold(n_splits=n_splits, n_repeats=n_repeats, random_state=seed)
    per = {"model": [], "baseline": []}
    for train, test in folds.split(data.X, strata):
        target = make_target(data.y[train])
        if len(np.unique(target)) < 2:
            continue  # a fold with one class can't train a classifier
        model = build_model().fit(data.X[train], target)
        per["model"].append(metrics(common.scores(model, data.X[test]), data.y[test]))
        per["baseline"].append(metrics(data.baseline[test], data.y[test]))
    return {who: summarize(rows) for who, rows in per.items()}


def baseline_only(data: Dataset, n_splits: int = 5, n_repeats: int = 3, seed: int = 0):
    strata = np.minimum(data.y, 1)
    folds = RepeatedStratifiedKFold(n_splits=n_splits, n_repeats=n_repeats, random_state=seed)
    return {"baseline": summarize([metrics(data.baseline[t], data.y[t]) for _, t in folds.split(data.X, strata)])}


def summarize(rows: list[dict[str, float]]) -> dict[str, tuple[float, float]]:
    keys = sorted({k for r in rows for k in r})
    return {k: (float(np.mean(v)), float(np.std(v))) for k in keys if (v := [r[k] for r in rows if k in r])}


def report(results: dict[str, dict[str, tuple[float, float]]]) -> None:
    names = sorted({m for r in results.values() for m in r})
    print(f"{'':10}" + "".join(f"{n:>18}" for n in names))
    for who, r in results.items():
        print(f"{who:10}" + "".join(f"{r[n][0]:>11.3f} ± {r[n][1]:.3f}" if n in r else f"{'—':>18}" for n in names))
    if "model" in results:
        wins = [n for n in names if n in results["model"] and results["model"][n][0] > results["baseline"][n][0]]
        print(f"\nModel beats the baseline on {len(wins)}/{len(names)} metrics: {', '.join(wins) or 'none'}.")


if __name__ == "__main__":
    d = load()
    print(f"{len(d)} labeled postings: {d.counts()}\n")
    check_enough(d)
    report(baseline_only(d))
