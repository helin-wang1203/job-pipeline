import type { Track } from "../types.js";
import type { BankChunk } from "./bank.js";

/** Turns texts into unit-length vectors (cosine similarity = dot product). */
export interface Embedder {
  embed(texts: string[]): Promise<number[][]>;
}

const BATCH = 32;

/**
 * A sentence-embedding model run locally through transformers.js. The model is
 * downloaded on first use into `cacheDir`. The import is lazy so commands and
 * tests that never embed don't load onnxruntime.
 */
export async function localEmbedder(model: string, cacheDir: string): Promise<Embedder> {
  const { pipeline, env } = await import("@huggingface/transformers");
  env.cacheDir = cacheDir;
  const extract = await pipeline("feature-extraction", model, { dtype: "q8" });
  return {
    async embed(texts) {
      const out: number[][] = [];
      for (let i = 0; i < texts.length; i += BATCH) {
        const tensor = await extract(texts.slice(i, i + BATCH), { pooling: "mean", normalize: true });
        out.push(...(tensor.tolist() as number[][]));
      }
      return out;
    },
  };
}

export function dot(a: number[], b: number[]): number {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i]! * b[i]!;
  return s;
}

/** How many of a track's closest bank chunks are averaged into its similarity. */
const TOP_K = 3;

export type Similarity = { score: number; track: Track };

export type EmbeddedChunk = { chunk: BankChunk; vector: number[] };

/** Per-track similarity (mean of the top-k chunks) and the single closest chunk. */
export type TrackSimilarities = { perTrack: Partial<Record<Track, number>>; maxChunk: number };

export function trackSimilarities(vector: number[], chunks: EmbeddedChunk[]): TrackSimilarities {
  const scores = new Map<Track, number[]>();
  let maxChunk = -Infinity;
  for (const { chunk, vector: v } of chunks) {
    const s = dot(vector, v);
    maxChunk = Math.max(maxChunk, s);
    for (const t of chunk.tracks) {
      const list = scores.get(t) ?? [];
      list.push(s);
      scores.set(t, list);
    }
  }
  const perTrack: Partial<Record<Track, number>> = {};
  for (const [track, list] of scores) {
    const top = list.sort((a, b) => b - a).slice(0, TOP_K);
    perTrack[track] = top.reduce((a, b) => a + b, 0) / top.length;
  }
  return { perTrack, maxChunk: chunks.length ? maxChunk : 0 };
}

/**
 * Similarity of a posting to the bank: for each track, the mean of the posting's
 * top-k cosine similarities to that track's chunks; the best track wins.
 * Averaging a few chunks keeps one lucky keyword match from dominating.
 */
export function similarityTo(vector: number[], chunks: EmbeddedChunk[]): Similarity | null {
  return bestTrack(trackSimilarities(vector, chunks));
}

export function bestTrack(sims: TrackSimilarities): Similarity | null {
  let best: Similarity | null = null;
  for (const [track, score] of Object.entries(sims.perTrack) as [Track, number][]) {
    if (!best || score > best.score) best = { score, track };
  }
  return best;
}

/** The text embedded for a posting; the model truncates long input itself. */
export function postingText(p: { title: string; company: string; description: string | null }): string {
  return `${p.title} at ${p.company}\n${(p.description ?? "").slice(0, 2000)}`;
}
