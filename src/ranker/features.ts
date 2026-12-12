import { COMPANY_SIZES, FLAGS, type CompanySize, type Flag, type Pay, type Track } from "../types.js";
import type { TrackSimilarities } from "../scoring/embed.js";

/**
 * The feature vector shared by training (Python) and ranking (here). Bump the
 * version whenever names or order change; the pipeline refuses a model
 * trained on another version, so retrain after exporting again. Tracks
 * come from config/tracks.yaml, and flags and sizes from types.ts, so adding,
 * removing, renaming, or reordering one changes the feature names, and the
 * loader refuses older models until they're retrained.
 */
export const FEATURE_VERSION = 2;

export type FeatureInput = {
  description: string | null;
  flags: Flag[];
  crossover: boolean;
  companySize: CompanySize | null;
  remote: boolean | null;
  /** Null when unknown, which is most postings (SimplifyJobs states none). */
  pay: Pay | null;
};

export function featureNames(embeddingDim: number, tracks: readonly Track[]): string[] {
  return [
    ...Array.from({ length: embeddingDim }, (_, i) => `emb_${i}`),
    ...tracks.map((t) => `sim_${t}`),
    "sim_max_bullet",
    ...FLAGS.map((f) => `flag_${f}`),
    "crossover_keyword",
    ...COMPANY_SIZES.map((s) => `size_${s}`),
    "has_description",
    "remote",
    "description_length", // log1p(chars) / 10, so roughly 0–1
    "pay_known",
    "pay_mid_100k", // midpoint of the yearly base range in $100K (1.5 = $150K); 0 when unknown
  ];
}

export function featureVector(p: FeatureInput, embedding: number[], sims: TrackSimilarities, tracks: readonly Track[]): number[] {
  const len = p.description?.length ?? 0;
  return [
    ...embedding,
    ...tracks.map((t) => sims.perTrack[t] ?? 0),
    sims.maxChunk,
    ...FLAGS.map((f) => Number(p.flags.includes(f))),
    Number(p.crossover),
    ...COMPANY_SIZES.map((s) => Number(p.companySize === s)),
    Number(len > 0),
    Number(p.remote === true),
    Math.log1p(len) / 10,
    Number(p.pay !== null),
    p.pay ? (p.pay.min + p.pay.max) / 2 / 100_000 : 0,
  ];
}
