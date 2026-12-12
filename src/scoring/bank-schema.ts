import { z } from "zod";

// Node-free, so the app's UI can check fields with the same schema the pipeline loads the bank with.

// Checked against config/tracks.yaml where the bank is loaded (assertBankTracks); this schema has no config.
const track = z.string().min(1);
// `dates: 2027` parses as a number; accept it. GPA stays strict: unquoted 3.90 would lose its zero.
const dates = z.coerce.string();

const bullet = z.object({
  id: z.string().min(1),
  text: z.string().min(1),
  skills: z.array(z.string()).default([]),
  metrics: z.array(z.string()).default([]),
});

export const bankSchema = z.object({
  contact: z.record(z.string(), z.unknown()).default({}),
  education: z.array(
    z.object({
      id: z.string().min(1),
      school: z.string(),
      degree: z.string(),
      dates,
      location: z.string().optional(),
      gpa: z.string().optional(),
      honors: z.array(z.string()).default([]),
      coursework: z.array(z.string()).default([]),
    }),
  ),
  experience: z.array(
    z.object({
      id: z.string().min(1),
      org: z.string(),
      role: z.string(),
      dates,
      location: z.string().optional(),
      tracks: z.array(track).min(1),
      nda: z.boolean().default(false),
      bullets: z.array(bullet),
    }),
  ),
  projects: z.array(
    z.object({
      id: z.string().min(1),
      name: z.string(),
      dates: dates.optional(),
      tracks: z.array(track).min(1),
      bullets: z.array(bullet),
    }),
  ),
  /** Group names are the owner's own ("languages", "lab techniques", …). */
  skills: z.record(z.string(), z.array(z.string())),
  /**
   * Publications, presentations, and posters, each as the citation should read. They go on the
   * resume exactly as written, never rephrased. `tracks`: the tracks whose resume lists it; empty for all.
   */
  publications: z
    .array(z.object({ id: z.string().min(1), text: z.string().min(1), tracks: z.array(track).default([]) }))
    .default([]),
});
export type Bank = z.infer<typeof bankSchema>;
