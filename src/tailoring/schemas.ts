// Pure zod schemas for tailoring. Imports only zod, so the app's browser code can use them.
import { z } from "zod";

const bulletOut = z.object({ source_id: z.string(), text: z.string() });
const entryOut = z.object({ id: z.string(), bullets: z.array(bulletOut) });
const prose = z.object({ text: z.string(), source_ids: z.array(z.string()) });

/**
 * What the tailoring model returns. It only picks and rephrases: entry
 * headers, dates, GPA, and honors are filled in from the bank at render time.
 */
export const tailorOutputSchema = z.object({
  resume: z.object({
    coursework: z.array(z.object({ education_id: z.string(), courses: z.array(z.string()) })),
    experience: z.array(entryOut),
    projects: z.array(entryOut),
    skills: z.array(z.object({ group: z.string(), items: z.array(z.string()) })),
  }),
  cover_letter: z.array(prose),
  screening_answers: z.array(z.object({ question: z.string(), answer: z.string(), source_ids: z.array(z.string()) })),
});
export type TailorOutput = z.infer<typeof tailorOutputSchema>;

/** Where in a packet's output a verification problem is. Indexes are positions in the output's lists. */
export const issueAtSchema = z.discriminatedUnion("part", [
  z.object({ part: z.literal("entry"), section: z.enum(["experience", "projects"]), entry: z.number().int() }),
  z.object({ part: z.literal("bullet"), section: z.enum(["experience", "projects"]), entry: z.number().int(), bullet: z.number().int() }),
  z.object({ part: z.literal("coursework"), index: z.number().int() }),
  z.object({ part: z.literal("skills"), index: z.number().int() }),
  z.object({ part: z.literal("cover_letter"), paragraph: z.number().int() }),
  z.object({ part: z.literal("screening"), answer: z.number().int() }),
  z.object({ part: z.literal("resume") }),
]);
export type IssueAt = z.infer<typeof issueAtSchema>;

/**
 * A verification problem. evidence: a claim, source, or copied list that doesn't trace to the bank,
 * which no save may keep. limit: layout (lengths, counts, repeats, empties), which is the owner's call.
 */
export const issueSchema = z.object({ kind: z.enum(["evidence", "limit"]), at: issueAtSchema, message: z.string() });
export type Issue = z.infer<typeof issueSchema>;

const SECTIONS = ["education", "experience", "projects", "skills", "honors", "publications"] as const;
export type Section = (typeof SECTIONS)[number];

const headings = z
  .object(Object.fromEntries(SECTIONS.map((s) => [s, z.string().min(1)])) as Record<Section, z.ZodString>)
  // Added after the others, so a template written before it still loads.
  .extend({ publications: z.string().min(1).default("PUBLICATIONS AND PRESENTATIONS") });

export const templatesSchema = z.object({
  headings,
  skill_groups: z.record(z.string(), z.string()),
  tracks: z.record(
    z.string().min(1),
    z.object({
      lead: z.string(),
      sections: z.array(z.enum(SECTIONS)).min(1),
      headings: headings.partial().default({}),
      max_bullets: z.number().int().positive(),
      max_bullet_words: z.number().int().positive(),
      max_coursework: z.number().int().nonnegative(),
      max_coursework_total: z.number().int().nonnegative(),
      max_skill_items: z.number().int().nonnegative(),
    }),
  ),
});
export type Templates = z.infer<typeof templatesSchema>;

const packetPosting = z.object({ id: z.string(), company: z.string(), title: z.string(), applyUrl: z.string(), locations: z.array(z.string()) });

/** out/<posting id>/packet.json: a verified packet, written by `tailor` or the app's packet editor. */
export const packetSchema = z.object({
  posting: packetPosting,
  track: z.string().min(1),
  model: z.string(),
  /** The bank the packet was verified against. */
  bankHash: z.string(),
  /** When it was tailored; the cover letter's date. */
  createdAt: z.string(),
  notes: z.array(z.string()).default([]),
  output: tailorOutputSchema,
  /** sha256 of resume.tex and cover_letter.tex as rendered, so a hand edit shows. Absent before 2026-11-05. */
  texHashes: z.object({ resume: z.string(), cover_letter: z.string() }).optional(),
  /** When the app's editor last saved it. */
  editedAt: z.string().optional(),
  /** Limit problems the owner saved it with (lengths, counts); evidence problems are never saved. */
  warnings: z.array(z.string()).default([]),
});
export type Packet = z.infer<typeof packetSchema>;

/** out/<posting id>/draft-failed.json: the last draft that failed verification, for repair in the editor. */
export const failedDraftSchema = z.object({
  posting: packetPosting,
  track: z.string().min(1),
  model: z.string(),
  bankHash: z.string(),
  createdAt: z.string(),
  problems: z.array(z.string()),
  issues: z.array(issueSchema),
  output: tailorOutputSchema,
});
export type FailedDraft = z.infer<typeof failedDraftSchema>;
