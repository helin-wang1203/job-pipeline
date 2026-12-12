"""Train the posting ranker.

    ranker/.venv/bin/python ranker/train.py            # cross-validate against the baseline
    ranker/.venv/bin/python ranker/train.py --export   # ...then fit on everything and export

build_model() and make_target() are yours to design. Everything else
(loading, evaluation, export) is wired up; see ranker/README.md.
"""

from __future__ import annotations

import sys

import numpy as np

import data
import evaluate
import export


def make_target(y: np.ndarray) -> np.ndarray:
    """Map labels (0 = no, 1 = maybe, 2 = apply) to what the model learns.

    Default: "worth a look" (maybe or apply) vs. no. Return `y` unchanged to
    train a 3-class model; its score becomes P(maybe) * 0.5 + P(apply).
    """
    return (y >= 1).astype(np.int64)


def build_model():
    """Return an unfitted scikit-learn estimator or Pipeline.

    It needs predict_proba (a classifier) or predict (a regressor) and must
    convert with skl2onnx: LogisticRegression, SVC(probability=True),
    MLPClassifier, and RandomForestClassifier all do;
    HistGradientBoostingClassifier currently doesn't.

    Features (data/features.json): 384 embedding dimensions (emb_*), then 16 engineered:
    per-track similarity to your bank, the closest single bullet, filter flags,
    crossover keyword, company size, has_description, remote, description
    length, pay_known, and pay_mid_100k (0 when unknown, which is most postings).
    With a few hundred labels, 400 features is a lot: think about
    regularization, scaling, or using only some of the columns.
    """
    raise NotImplementedError("Design your model in build_model(); see ranker/README.md.")


def main() -> None:
    d = data.load()
    print(f"{len(d)} labeled postings: {d.counts()}\n")
    evaluate.check_enough(d)
    results = evaluate.cross_validate(build_model, make_target, d)
    evaluate.report(results)
    if "--export" in sys.argv:
        model = build_model().fit(d.X, make_target(d.y))
        out = export.export(model, d, cv=results)
        print(f"\nExported to {out}/. Next: `pnpm run pipeline check-ranker`, then set ranker.enabled in config/scoring.yaml.")


if __name__ == "__main__":
    main()
