import { z } from "zod";

/** The scoring model's verdict on one posting (CLAUDE.md, Phase 2). Node-free, so the app's UI can share it. */
export const scoreResultSchema = z.object({
  track: z.string().min(1),
  fit: z.number().int().min(0).max(100),
  met: z.array(z.string()),
  missing: z.array(z.string()),
  red_flags: z.array(z.string()),
  crossover: z.boolean(),
  one_line_pitch: z.string(),
});
export type ScoreResult = z.infer<typeof scoreResultSchema>;
