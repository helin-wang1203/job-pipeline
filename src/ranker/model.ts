import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { Track } from "../types.js";
import { FEATURE_VERSION, featureNames } from "./features.js";

/** Written by ranker/export.py next to ranker.onnx. */
export const metaSchema = z.object({
  feature_version: z.number().int(),
  feature_names: z.array(z.string()),
  /** The embedding model the emb_* features came from; vectors from another model mean nothing to it. */
  embedding_model: z.string(),
  /** The bank chunks the sim_* features were computed against (`LoadedBank.chunksHash`). */
  bank_chunks_hash: z.string(),
  input: z.string(),
  output: z.string(),
  /** Score = Σ output[c] × class_weights[c]; e.g. [0, 1] for P(good), [0, 0.5, 1] for 3 classes. */
  class_weights: z.array(z.number()).min(1),
  trained_at: z.string(),
  n_labels: z.number().int().optional(),
});
export type RankerMeta = z.infer<typeof metaSchema>;

export interface Ranker {
  score(features: number[][]): Promise<number[]>;
}

/** What a trained model must match to be used: today's embedding model, bank bullets, and tracks (in tracks.yaml's order). */
export type RankerExpectation = { embeddingModel: string; bankChunksHash: string; tracks: readonly Track[] };

/**
 * Load the trained ranker from `dir`. Refuses a model whose features don't
 * match today's (another feature version, feature list, embedding model, or
 * bank bullets), since its scores would be meaningless. The run then
 * ranks by similarity and the digest shows why.
 */
export async function loadOnnxRanker(dir: string, expect: RankerExpectation): Promise<Ranker> {
  const { embeddingModel, bankChunksHash, tracks } = expect;
  const metaPath = join(dir, "meta.json");
  const modelPath = join(dir, "ranker.onnx");
  if (!existsSync(metaPath) || !existsSync(modelPath)) throw new Error(`no trained model in ${dir} (need ranker.onnx and meta.json)`);
  const meta = metaSchema.parse(JSON.parse(readFileSync(metaPath, "utf8")));
  if (meta.feature_version !== FEATURE_VERSION) {
    throw new Error(`model uses feature version ${meta.feature_version}, code is at ${FEATURE_VERSION}; re-export and retrain`);
  }
  if (meta.embedding_model !== embeddingModel) {
    throw new Error(`model was trained on ${meta.embedding_model} embeddings, config uses ${embeddingModel}; re-export and retrain`);
  }
  if (meta.bank_chunks_hash !== bankChunksHash) {
    // Similarity features shift when bullets, skills, titles, or tracks change, so the model's inputs no longer mean what it learned.
    throw new Error("model was trained against different bank bullets; run export-training and retrain");
  }
  const expected = featureNames(meta.feature_names.filter((n) => n.startsWith("emb_")).length, tracks);
  if (meta.feature_names.length !== expected.length || meta.feature_names.some((n, i) => n !== expected[i])) {
    const different = meta.feature_names.length === expected.length ? "a different feature list (did the tracks in tracks.yaml change?)" : `${meta.feature_names.length} features, code computes ${expected.length}`;
    throw new Error(`model was trained on ${different}; re-export and retrain`);
  }
  const ort = await import("onnxruntime-node");
  const session = await ort.InferenceSession.create(modelPath);
  const width = expected.length;
  return {
    async score(rows) {
      if (!rows.length) return [];
      if (rows.some((r) => r.length !== width)) throw new Error(`feature rows must have ${width} values`);
      const input = new ort.Tensor("float32", Float32Array.from(rows.flat()), [rows.length, width]);
      const out = (await session.run({ [meta.input]: input }))[meta.output];
      if (!out) throw new Error(`model has no output "${meta.output}"`);
      const data = out.data as Float32Array;
      const cols = data.length / rows.length;
      if (cols !== meta.class_weights.length) throw new Error(`model output has ${cols} columns, meta has ${meta.class_weights.length} class weights`);
      return rows.map((_, i) => meta.class_weights.reduce((s, w, c) => s + w * data[i * cols + c]!, 0));
    },
  };
}

const paritySchema = z
  .object({ X: z.array(z.array(z.number())).min(1), scores: z.array(z.number()) })
  .refine((p) => p.scores.length === p.X.length, { message: "parity.json needs one score per row of X" })
  .refine((p) => p.X.every((r) => r.length === p.X[0]!.length), { message: "parity.json rows of X differ in length" });

/** Compare the ONNX model's scores here with what scikit-learn produced (parity.json). */
export async function checkParity(dir: string, expect: RankerExpectation): Promise<{ maxDiff: number; rows: number }> {
  const parity = paritySchema.parse(JSON.parse(readFileSync(join(dir, "parity.json"), "utf8")));
  const ranker = await loadOnnxRanker(dir, expect);
  const got = await ranker.score(parity.X);
  const maxDiff = Math.max(0, ...got.map((g, i) => Math.abs(g - parity.scores[i]!)));
  return { maxDiff, rows: got.length };
}
