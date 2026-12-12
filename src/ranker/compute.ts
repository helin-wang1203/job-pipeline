import type { PayFrom } from "../db/store.js";
import type { Pay, Track } from "../types.js";
import { bankChunks, type Bank } from "../scoring/bank.js";
import { postingText, trackSimilarities, type Embedder, type TrackSimilarities } from "../scoring/embed.js";
import { featureVector, type FeatureInput } from "./features.js";

export type EmbeddablePosting = FeatureInput & { title: string; company: string };

/**
 * The posting as its source supplied it. A description fetched later
 * (`enrichedAt` set) is dropped: top-N enrichment only happens to postings
 * that already made the top N, so letting the ranker or its training data see
 * it would leak "was picked before" into the features. Pay follows the same
 * rule, except pay from `enrich.pay_lookup`, which covers every ATS-linked
 * posting regardless of rank.
 */
export function asSourced<T extends { description: string | null; enrichedAt?: string | null; pay: Pay | null; payFrom?: PayFrom | null }>(p: T): T {
  const pay = p.payFrom === "enriched" ? null : p.pay;
  return p.enrichedAt || pay !== p.pay ? { ...p, description: p.enrichedAt ? null : p.description, pay } : p;
}

export type EmbeddedPosting = { vector: number[]; sims: TrackSimilarities };

/** Embed the bank's chunks and each posting, and compare them. One embedder pass per call. */
export async function embedPostings(bank: Bank, embedder: Embedder, postings: EmbeddablePosting[]): Promise<EmbeddedPosting[]> {
  const chunks = bankChunks(bank);
  const chunkVectors = await embedder.embed(chunks.map((c) => c.text));
  const indexed = chunks.map((chunk, i) => ({ chunk, vector: chunkVectors[i]! }));
  const vectors = await embedder.embed(postings.map(postingText));
  return vectors.map((vector) => ({ vector, sims: trackSimilarities(vector, indexed) }));
}

export function features(postings: EmbeddablePosting[], embedded: EmbeddedPosting[], tracks: readonly Track[]): number[][] {
  return postings.map((p, i) => featureVector(p, embedded[i]!.vector, embedded[i]!.sims, tracks));
}
