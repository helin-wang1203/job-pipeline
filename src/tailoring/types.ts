import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";
import { z } from "zod";
import type { Track } from "../types.js";
import type { TokenUsage } from "../scoring/types.js";
import { templatesSchema, type Templates, type TailorOutput } from "./schemas.js";

export { tailorOutputSchema, templatesSchema, type Section, type Templates, type TailorOutput } from "./schemas.js";

/** What the tailoring model sees of a posting. */
export type PostingForTailoring = {
  company: string;
  title: string;
  locations: string[];
  description: string | null;
};

export type TailorCall = { output: TailorOutput; usage: TokenUsage };

export interface Tailor {
  readonly model: string;
  /** `feedback` lists what failed verification on the previous attempt. */
  generate(req: { posting: PostingForTailoring; track: Track; guidance: string; feedback: string[] }): Promise<TailorCall>;
}

export type LoadedTemplates = Templates & { resume: string; coverLetter: string };

/** `tracks`: the ids config/tracks.yaml defines; when given, each needs an entry here. */
export function loadTemplates(dir = process.env.PIPELINE_TEMPLATES_DIR || "profile/templates", tracks: readonly Track[] = []): LoadedTemplates {
  const path = join(dir, "tracks.yaml");
  const result = templatesSchema.safeParse(parse(readFileSync(path, "utf8")));
  if (!result.success) throw new Error(`Invalid templates ${path}:\n${z.prettifyError(result.error)}`);
  for (const t of tracks) if (!result.data.tracks[t]) throw new Error(`Invalid templates ${path}: no entry for track "${t}"`);
  return {
    ...result.data,
    resume: readFileSync(join(dir, "resume.tex"), "utf8"),
    coverLetter: readFileSync(join(dir, "cover_letter.tex"), "utf8"),
  };
}
