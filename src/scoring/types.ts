import type { ModelPrice } from "../config.js";
import type { ScoreResult } from "./schemas.js";

export { scoreResultSchema, type ScoreResult } from "./schemas.js";

export type TokenUsage = { input: number; output: number; cacheWrite: number; cacheRead: number };

export function costUsd(u: TokenUsage, p: ModelPrice): number {
  return (u.input * p.input + u.cacheWrite * p.cache_write + u.cacheRead * p.cache_read + u.output * p.output) / 1e6;
}

/** What the scorer sees of a posting. */
export type PostingForScoring = {
  company: string;
  title: string;
  locations: string[];
  remote: boolean | null;
  companySize: string | null;
  flags: string[];
  /** Null when no description could be found (scored from title only). */
  description: string | null;
};

export type ScoreCall = { result: ScoreResult; usage: TokenUsage };

export interface Scorer {
  readonly model: string;
  score(posting: PostingForScoring): Promise<ScoreCall>;
}
