# Learned ranker

A model trained on your own labels that decides which postings reach the LLM
each day, replacing the raw similarity ranking. You write the model in Python;
the pipeline runs it from Node via ONNX, so the daily run needs no Python.

```
 label-batch          you             export-training       train.py --export     check-ranker
 ───────────► YAML ──────────► labels ───────────────► data/ ──────────────► model/ ───────────► enable
 (TypeScript)       apply/maybe/no       (TypeScript:          (Python: you)        (parity in Node)
                                          same features as
                                          the daily run)
```

## The loop

From the repo root:

```sh
# one-time Python setup (Python 3.15 works; onnxruntime isn't needed in Python)
python3 -m venv ranker/.venv && ranker/.venv/bin/pip install -r ranker/requirements.txt

git pull                                  # new batches arrive automatically (see below)
#   → type after each "label:": apply / maybe / no / skip (or a / m / n / s),
#     or use the app's Label page (pnpm run app); then commit and push
pnpm run pipeline export-training         # → ranker/data/train.jsonl + features.json
ranker/.venv/bin/python ranker/evaluate.py          # the similarity baseline: the bar to clear
ranker/.venv/bin/python ranker/train.py             # cross-validate your model vs. that baseline
ranker/.venv/bin/python ranker/train.py --export    # fit on everything → ranker/model/
pnpm run pipeline check-ranker            # ONNX in Node must match scikit-learn
```

Then set `ranker.enabled: true` in `config/scoring.yaml` and commit
`ranker/model/` and `profile/labels/`. Leave it off until your model beats the
baseline. If the model can't be used (file missing, or trained on another
feature version, embedding model, or bank bullets), the pipeline logs why
in the digest and ranks by similarity instead.

## Labels

- **apply**: you'd apply. **maybe**: worth a closer look. **no**: not for you.
  **skip**: you can't tell from the entry; it's left out of training.
- **Batches arrive automatically.** Once every entry in every batch has a
  label (skip counts) and you've pushed, the next daily run writes a new
  batch of 30 (`ranker.auto_batch` in `config/scoring.yaml`), commits it to
  main, and the digest says so. `git pull` to get it. There's never more than
  one open batch. To make one by hand instead: `pnpm run pull-state`, then
  `pnpm run pipeline label-batch --n 30`.
- Batches draw 30% from the top 15% of today's similarity ranking, 30% from
  the next 35%, and 40% from the bottom half, plus a few crossover roles. The
  top is oversampled because good matches are rare; the bottom gets the most
  because the first batch (half from the top) was 37/45 maybe-or-apply, which
  left the model few negatives. Postings are shuffled, and similarity isn't
  shown, so the file doesn't nudge your judgment.
- Label from what's in the entry; open the link when the title isn't enough.
  Most postings have no description at ranking time (SimplifyJobs doesn't
  supply one), and the features reflect that, matching what the daily run sees.
  Descriptions the pipeline fetched later, for postings that already made the
  top 30, are left out of both snapshots and ranking features. Otherwise "has
  a description" would leak "was picked before".
- A `link:` line appears when the apply link is a general careers page or
  a Hacker News post rather than the job itself. Judge the role, not the
  link: the model never sees the URL.
- A `pay:` line appears when the ranker can see the posting's pay. Label
  what you'd actually do: if you'd apply despite low pay, that's `apply`.
  Snapshots from before pay was tracked count as pay unknown.
- You can add a `note: "..."` line to any entry for your own reference
  (quote it if it contains a colon); training ignores it.
- `profile/labels/postings.jsonl` keeps a snapshot of each posting as it was
  when handed out, so training never depends on the database (which the daily
  run overwrites). Don't edit the `id` lines.

## Your part: `train.py`

`build_model()` returns an unfitted scikit-learn estimator or Pipeline;
`make_target()` maps labels (0 no, 1 maybe, 2 apply) to what it learns. The
default target is binary (maybe or apply vs. no). Return `y` unchanged for a
3-class model.

**Features** (`data/features.json`, version 2): `emb_0`–`emb_383` (the
posting's embedding), one `sim_<track>` per track in `config/tracks.yaml`
(mean of the 3 closest bank bullets per track),
`sim_max_bullet`, `flag_phd`, `flag_citizenship`, `flag_clearance`,
`crossover_keyword`, `size_startup` / `size_growth` / `size_large`,
`has_description`, `remote`, `description_length`, `pay_known`,
`pay_mid_100k` (midpoint of the yearly base range in $100K; 0 when unknown).
Pay is unknown for most postings: SimplifyJobs states none, so it's only
known from company boards, Hacker News posts, and (with `enrich.pay_lookup`)
Greenhouse/Lever/Ashby lookups. Pay found by top-N enrichment is never a
feature, for the same reason fetched descriptions aren't. These are computed in
`src/ranker/features.ts`. To add one, add it there, bump `FEATURE_VERSION`,
then export and retrain.

**What exports:** anything skl2onnx converts. LogisticRegression,
SVC(probability=True), MLPClassifier, RandomForestClassifier, and Pipelines
with scalers all work. HistGradientBoostingClassifier doesn't, with the
current skl2onnx.

**Evaluation** (`evaluate.py`): repeated stratified 5-fold CV, with your model
and the baseline scored on the same held-out folds:

| Metric | Meaning |
|---|---|
| `ap` | Average precision, with maybe + apply as relevant |
| `ndcg` | Ranking quality with graded gains (apply 2, maybe 1, no 0) |
| `apply@20` | Share of "apply" postings that land in the top 20% |

At least 40 labels are needed (5+ relevant, 5+ no). With few labels the
spread (±) is wide, so a model that wins by less than the spread hasn't
clearly won. Label more batches.

**The score** the pipeline uses is `Σ output[c] × class_weights[c]` (see
`common.py`): P(relevant) for a binary classifier, P(maybe)·0.5 + P(apply) for
3 classes, the prediction for a regressor. Evaluation uses the same function,
so what you measure is what runs.

## Files

| Path | In git | What |
|---|---|---|
| `profile/labels/batch-*.yaml` | yes | Your labels |
| `profile/labels/postings.jsonl` | yes | Posting snapshots (public posting data) |
| `ranker/data/` | no | Derived training data; regenerate with `export-training` |
| `ranker/model/` | yes | `ranker.onnx`, `meta.json` (contract checked by the pipeline), `parity.json` |
| `ranker/.venv/` | no | Python environment |

**After editing bank bullets, re-export and retrain.** The similarity
features depend on each bullet's text and skills, its entry's title, and its
tracks, so the pipeline refuses a model trained against other bullets
(`meta.json` records `bank_chunks_hash`, a hash of exactly those) and falls
back to similarity until you do. Other bank edits (education, skill groups,
dates, metrics, NDA flags) don't affect the model. The app's bank editor says
before saving whether a change needs a retrain.
