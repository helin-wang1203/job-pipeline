import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ScoringCandidate, Store } from "../db/store.js";
import type { LoadedBank } from "../scoring/bank.js";
import { bestTrack, type Embedder } from "../scoring/embed.js";
import type { PostingStatus, Track } from "../types.js";
import { asSourced, embedPostings, features } from "./compute.js";
import { FEATURE_VERSION, featureNames } from "./features.js";
import { LABELS, type LabelStore, type PostingSnapshot } from "./labels.js";

/** Small seeded PRNG (mulberry32) so a batch can be reproduced in tests. */
export function seededRandom(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function sample<T>(items: T[], k: number, rand: () => number): T[] {
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [copy[i], copy[j]] = [copy[j]!, copy[i]!];
  }
  return copy.slice(0, Math.max(0, k));
}

/**
 * Pick `n` postings to label from a pool ranked by similarity: 30% from the
 * top 15%, 30% from the next 35%, 40% from the bottom half, plus up to 10%
 * from keyword-crossover postings. The top is oversampled relative to its
 * size because good matches are rare; the bottom gets the most because the
 * first batch (half from the top) came back 37/45 maybe-or-apply, leaving the
 * model few negatives (owner's choice, 2026-10-25). Output order is shuffled
 * so the file doesn't hint at the current ranking.
 */
export function selectForLabeling<T extends { crossover: boolean }>(ranked: T[], n: number, rand: () => number): T[] {
  const chosen = new Set<T>(sample(ranked.filter((p) => p.crossover), Math.ceil(n * 0.1), rand));
  const cut1 = Math.ceil(ranked.length * 0.15);
  const cut2 = Math.ceil(ranked.length * 0.5);
  const strata: [T[], number][] = [
    [ranked.slice(0, cut1), 0.3],
    [ranked.slice(cut1, cut2), 0.3],
    [ranked.slice(cut2), 0.4],
  ];
  const left = () => n - chosen.size;
  const quota = left();
  for (const [stratum, share] of strata) {
    for (const p of sample(stratum.filter((x) => !chosen.has(x)), Math.min(Math.round(quota * share), left()), rand)) chosen.add(p);
  }
  // A short stratum leaves room; fill it from whatever is left.
  for (const p of sample(ranked.filter((x) => !chosen.has(x)), left(), rand)) chosen.add(p);
  return sample([...chosen], chosen.size, rand);
}

/** Snapshots keep only source-supplied descriptions, matching what the ranker sees (see asSourced). */
function snapshot(candidate: ScoringCandidate, now: Date): PostingSnapshot {
  const c = asSourced(candidate);
  return {
    id: c.id,
    company: c.company,
    title: c.title,
    locations: c.locations,
    remote: c.remote,
    description: c.description,
    flags: c.flags,
    crossover: c.crossover,
    companySize: c.companySize,
    applyUrl: c.applyUrl,
    snapshotAt: now.toISOString(),
    pay: c.pay,
  };
}

/** Write a new batch of unlabeled postings for the owner to label. */
export async function labelBatch(deps: {
  store: Store;
  bank: LoadedBank;
  /** Lazy so the model only loads when there's something to label. */
  embedder: () => Promise<Embedder>;
  labels: LabelStore;
  /** The statuses the owner wants (`wantedStatuses`); full-time roles only by default. */
  statuses?: PostingStatus[];
  n: number;
  now?: Date;
  rand?: () => number;
}): Promise<{ file: string | null; count: number; pool: number }> {
  const now = deps.now ?? new Date();
  const known = deps.labels.snapshots();
  const pool = deps.store.postingsWithStatus(deps.statuses ?? ["included"]).filter((p) => !known.has(p.id));
  if (!pool.length) return { file: null, count: 0, pool: 0 };
  const embedded = await embedPostings(deps.bank.bank, await deps.embedder(), pool.map(asSourced));
  const ranked = pool
    .map((p, i) => ({ ...p, similarity: bestTrack(embedded[i]!.sims)?.score ?? 0 }))
    .sort((a, b) => b.similarity - a.similarity);
  const picked = selectForLabeling(ranked, Math.min(deps.n, ranked.length), deps.rand ?? seededRandom(now.getTime()));
  const file = deps.labels.writeBatch(picked.map((p) => snapshot(p, now)), now, known);
  return { file, count: picked.length, pool: pool.length };
}

/**
 * The daily run's batch step: write a new batch only when every existing one
 * is fully labeled, so there's never more than one open batch.
 */
export async function autoLabelBatch(deps: Parameters<typeof labelBatch>[0]): Promise<{ file: string | null; count: number; open: string[] }> {
  const open = deps.labels.openBatches();
  if (open.length) return { file: null, count: 0, open };
  const { file, count } = await labelBatch(deps);
  return { file, count, open: [] };
}

/**
 * Turn every labeled posting into a training row for ranker/train.py:
 * the exact feature vector the pipeline will compute at ranking time, the
 * label, and the current similarity ranking's score as the baseline to beat.
 */
export async function exportTraining(deps: {
  bank: LoadedBank;
  /** The track ids, in tracks.yaml's order; one sim_* feature each. */
  tracks: readonly Track[];
  embedder: Embedder;
  embeddingModel: string;
  labels: LabelStore;
  outDir: string;
  now?: Date;
}): Promise<Record<string, number>> {
  const labeled = deps.labels.labeled();
  const snaps = labeled.map((l) => ({ ...l.snapshot, pay: l.snapshot.pay ?? null }));
  const embedded = await embedPostings(deps.bank.bank, deps.embedder, snaps);
  const rows = features(snaps, embedded, deps.tracks);
  const dim = embedded[0]?.vector.length ?? 0;
  mkdirSync(deps.outDir, { recursive: true });
  writeFileSync(
    join(deps.outDir, "train.jsonl"),
    labeled
      .map((l, i) =>
        JSON.stringify({
          id: l.snapshot.id,
          file: l.file,
          label: l.label,
          y: LABELS[l.label],
          baseline: bestTrack(embedded[i]!.sims)?.score ?? 0,
          features: rows[i],
        }),
      )
      .join("\n") + (labeled.length ? "\n" : ""),
  );
  writeFileSync(
    join(deps.outDir, "features.json"),
    JSON.stringify(
      {
        feature_version: FEATURE_VERSION,
        feature_names: dim ? featureNames(dim, deps.tracks) : [],
        embedding_model: deps.embeddingModel,
        bank_chunks_hash: deps.bank.chunksHash,
        exported_at: (deps.now ?? new Date()).toISOString(),
        n_rows: labeled.length,
      },
      null,
      2,
    ) + "\n",
  );
  const counts: Record<string, number> = { rows: labeled.length, apply: 0, maybe: 0, no: 0 };
  for (const l of labeled) counts[l.label]!++;
  return counts;
}
