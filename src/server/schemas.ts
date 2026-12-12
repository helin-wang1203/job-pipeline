// Shared by the server and the browser UI. Imports only zod, ../types.js, and other Node-free schema
// modules (tests/server.test.ts checks), or Vite would try to bundle Node-only code into the UI.
import { z } from "zod";
import { scoreResultSchema } from "../scoring/schemas.js";
import { failedDraftSchema, issueSchema, packetSchema, tailorOutputSchema } from "../tailoring/schemas.js";
import { APPLICATION_STATUSES, COMPANY_SIZES, FLAGS, TRACK_ID } from "../types.js";

/**
 * A file the server watches. `error` is set when the latest reload failed; the server then keeps
 * using the copy loaded at `loadedAt` (null if no load has ever worked).
 */
export const loadStateSchema = z.object({
  loadedAt: z.string().nullable(),
  error: z.string().nullable(),
});
export type LoadState = z.infer<typeof loadStateSchema>;

/** GET /api/health */
export const healthSchema = z.object({
  config: loadStateSchema,
  templates: loadStateSchema,
  bank: loadStateSchema.extend({ hash: z.string().nullable() }),
});
export type Health = z.infer<typeof healthSchema>;

/** GET /api/tracks: the tracks config/tracks.yaml defines, in its order. */
export const tracksViewSchema = z.object({ tracks: z.array(z.object({ id: z.string(), label: z.string() })) });
export type TracksView = z.infer<typeof tracksViewSchema>;

/** One row of GET /api/rankings; see `Store.rankings`. */
export const rankingRowSchema = z.object({
  id: z.string(),
  company: z.string(),
  title: z.string(),
  locations: z.array(z.string()),
  remote: z.boolean().nullable(),
  postedAt: z.string().nullable(),
  applyUrl: z.string(),
  /** "careers" and "hn-post" links don't lead straight to an application. */
  linkKind: z.enum(["job", "careers", "hn-post"]),
  ats: z.string().nullable(),
  track: z.string().min(1).nullable(),
  crossover: z.boolean(),
  flags: z.array(z.enum(FLAGS)),
  companySize: z.enum(COMPANY_SIZES).nullable(),
  sources: z.array(z.string()),
  hasDescription: z.boolean(),
  pay: z.object({ min: z.number(), max: z.number() }).nullable(),
  closedAt: z.string().nullable(),
  status: z.enum(APPLICATION_STATUSES).nullable(),
  score: scoreResultSchema.nullable(),
  scoreBankHash: z.string().nullable(),
  scoredAt: z.string().nullable(),
});
export type RankingRowView = z.infer<typeof rankingRowSchema>;

/** GET /api/rankings[?closed=1] */
export const rankingsSchema = z.object({
  /** The bank loaded now; a score made against another hash is from an earlier bank. Null if it never loaded. */
  bankHash: z.string().nullable(),
  /** When the bank file was last modified. */
  bankEditedAt: z.string().nullable(),
  rows: z.array(rankingRowSchema),
});
export type Rankings = z.infer<typeof rankingsSchema>;

/** GET /api/postings/:id */
export const postingDetailSchema = z.object({
  id: z.string(),
  description: z.string().nullable(),
  secondaryTrack: z.string().min(1).nullable(),
  firstSeenAt: z.string(),
  sources: z.array(z.object({ source: z.string(), sourceUrl: z.string() })),
});
export type PostingDetailView = z.infer<typeof postingDetailSchema>;

/** The JSON summary `add --json` prints on stdout. */
export const addSummarySchema = z.object({
  id: z.string(),
  /** True when the link matched a posting already stored, which was updated. */
  merged: z.boolean(),
  company: z.string(),
  title: z.string(),
  locations: z.array(z.string()),
  track: z.string().min(1),
  crossover: z.boolean(),
  flags: z.array(z.enum(FLAGS)),
  /** Why the filters would have left it out; it's added anyway. */
  wouldExclude: z.string().nullable(),
  notes: z.array(z.string()),
  score: scoreResultSchema.nullable(),
  status: z.enum(APPLICATION_STATUSES).nullable(),
});
export type AddSummary = z.infer<typeof addSummarySchema>;

/** The JSON summary `tailor <posting> --json` prints on stdout: runTailor's summary and the status after it. */
export const tailorJobSummarySchema = z.object({
  postingId: z.string(),
  ok: z.boolean(),
  dir: z.string(),
  track: z.string().min(1).nullable(),
  attempts: z.number().int(),
  costUsd: z.number(),
  problems: z.array(z.string()),
  notes: z.array(z.string()),
  files: z.array(z.string()),
  pages: z.number().int().nullable(),
  errors: z.array(z.object({ source: z.string(), target: z.string(), message: z.string() })),
  status: z.enum(APPLICATION_STATUSES).nullable(),
});
export type TailorJobSummary = z.infer<typeof tailorJobSummarySchema>;

export const JOB_KINDS = ["add", "pull", "tailor"] as const;
export type JobKind = (typeof JOB_KINDS)[number];

/** A long job run as a CLI child process; see src/server/jobs.ts. */
export const jobViewSchema = z.object({
  id: z.number().int(),
  kind: z.enum(JOB_KINDS),
  label: z.string(),
  status: z.enum(["running", "succeeded", "failed"]),
  startedAt: z.string(),
  finishedAt: z.string().nullable(),
  exitCode: z.number().int().nullable(),
  /** How many log lines it has written so far. */
  lines: z.number().int(),
  /** The command's JSON summary once it succeeds; its shape depends on `kind` (`addSummarySchema` for add). */
  summary: z.unknown(),
  error: z.string().nullable(),
});
export type JobView = z.infer<typeof jobViewSchema>;

/** GET /api/job: the running job, or the last one to finish since the server started. */
export const jobStateSchema = z.object({ job: jobViewSchema.nullable() });

/** POST /api/jobs/add */
export const addRequestSchema = z.object({
  input: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("link"), link: z.url({ protocol: /^https?$/ }), company: z.string().trim().min(1).optional() }),
    /** A pasted posting in the `add --file` format: header lines, a blank line, the description. */
    z.object({ kind: z.literal("paste"), text: z.string().trim().min(1) }),
  ]),
  track: z.string().regex(TRACK_ID).nullable(),
  shortlist: z.boolean(),
  score: z.boolean(),
});
export type AddRequest = z.infer<typeof addRequestSchema>;

/** GET /api/budget: LLM spend this UTC month against the cap. */
export const budgetSchema = z.object({ spentUsd: z.number(), capUsd: z.number().nullable() });
export type Budget = z.infer<typeof budgetSchema>;

/** PUT /api/postings/:id/status. Any status may be set from the app, as from the CLI's database. */
export const statusRequestSchema = z.object({ status: z.enum(APPLICATION_STATUSES) });

/** The statuses the application board shows, in column order. */
export const BOARD_STATUSES = ["shortlisted", "packet_ready", "applied", "interview", "offer", "rejected"] as const;

/** GET /api/board */
export const boardSchema = z.object({
  rows: z.array(
    z.object({
      id: z.string(),
      company: z.string(),
      title: z.string(),
      locations: z.array(z.string()),
      applyUrl: z.string(),
      track: z.string().min(1).nullable(),
      closedAt: z.string().nullable(),
      status: z.enum(APPLICATION_STATUSES),
      updatedAt: z.string(),
      fit: z.number().nullable(),
    }),
  ),
});
export type Board = z.infer<typeof boardSchema>;

const runSchema = z.object({
  id: z.number().int(),
  command: z.string(),
  startedAt: z.string(),
  finishedAt: z.string().nullable(),
  counts: z.record(z.string(), z.number()),
  errors: z.array(z.object({ source: z.string(), target: z.string(), message: z.string() })),
});
export type RunView = z.infer<typeof runSchema>;

/** GET /api/pipeline: recent runs, and how the last score run ranked its candidates. */
export const pipelineSchema = z.object({
  runs: z.array(runSchema),
  ranker: z.object({
    /** model: the learned ranker; fallback: it failed and similarity ranked; similarity: it was off. */
    used: z.enum(["model", "fallback", "similarity"]).nullable(),
    /** The ranker's error when it fell back. */
    reason: z.string().nullable(),
    runId: z.number().int().nullable(),
    runAt: z.string().nullable(),
    /** Whether config/scoring.yaml enables it now. */
    enabledNow: z.boolean().nullable(),
  }),
});
export type PipelineView = z.infer<typeof pipelineSchema>;

export const LABEL_VALUES = ["apply", "maybe", "no", "skip"] as const;
export type LabelValue = (typeof LABEL_VALUES)[number];

/** GET /api/labels: the batch files, oldest first. */
export const labelBatchesSchema = z.object({
  batches: z.array(
    z.object({
      file: z.string(),
      total: z.number().int(),
      labeled: z.number().int(),
      /** Why the file couldn't be read (a YAML error, say); its counts are 0 then. */
      error: z.string().nullable(),
    }),
  ),
});
export type LabelBatches = z.infer<typeof labelBatchesSchema>;

/** GET /api/labels/:file: one batch's entries with the snapshot each was labeled from. */
export const labelBatchSchema = z.object({
  file: z.string(),
  entries: z.array(
    z.object({
      id: z.string(),
      label: z.enum(LABEL_VALUES).nullable(),
      /** A value in the file that isn't a label; the entry counts as unlabeled. */
      invalid: z.string().nullable(),
      /** What the posting looked like when the batch was written; null if postings.jsonl lacks it. */
      snapshot: z
        .object({
          company: z.string(),
          title: z.string(),
          locations: z.array(z.string()),
          remote: z.boolean().nullable(),
          description: z.string().nullable(),
          flags: z.array(z.enum(FLAGS)),
          crossover: z.boolean(),
          companySize: z.enum(COMPANY_SIZES).nullable(),
          applyUrl: z.string(),
          pay: z.object({ min: z.number(), max: z.number() }).nullable(),
          linkKind: z.enum(["job", "careers", "hn-post"]),
        })
        .nullable(),
    }),
  ),
});
export type LabelBatch = z.infer<typeof labelBatchSchema>;
export type LabelEntryView = LabelBatch["entries"][number];

/** PUT /api/labels/:file/:id, and its reply; null clears the label. */
export const setLabelRequestSchema = z.object({ label: z.enum(LABEL_VALUES).nullable() });

/** GET /api/git/status: what the "not pushed" banner shows. */
export const repoStatusSchema = z.object({
  /** Changed or new files under the watched paths that aren't committed. */
  uncommitted: z.array(z.string()),
  /** Commits on main not on origin/main, and the reverse; null when git couldn't tell. */
  ahead: z.number().int().nullable(),
  behind: z.number().int().nullable(),
  /** Label batch files that origin/main added and local main lacks. */
  newBatches: z.array(z.string()),
  /** The last successful `git fetch origin main` since the server started. */
  fetchedAt: z.string().nullable(),
  /** Why the last fetch failed; the counts then reflect what was last fetched. */
  fetchError: z.string().nullable(),
  /** Why git couldn't report at all (no origin/main, say). */
  error: z.string().nullable(),
});
export type RepoStatus = z.infer<typeof repoStatusSchema>;

const bulletEditSchema = z.object({
  /** null for a bullet added in the editor; the server gives it the entry's next unused number. */
  id: z.string().nullable(),
  text: z.string(),
  skills: z.array(z.string()),
  metrics: z.array(z.string()),
});

/**
 * The bank as the editor holds it. Optional text fields are "" when empty, and skill groups are a
 * list so they keep their order. Ids of existing entries and bullets can't change; a new entry's id
 * is its prefix and the slug the owner typed, and it carries `isNew`, so an entry deleted and added
 * again under the same id in one save counts as reusing that id.
 */
export const bankEditSchema = z.object({
  education: z.array(
    z.object({
      id: z.string(),
      isNew: z.boolean().optional(),
      school: z.string(),
      degree: z.string(),
      dates: z.string(),
      location: z.string(),
      gpa: z.string(),
      honors: z.array(z.string()),
      coursework: z.array(z.string()),
    }),
  ),
  experience: z.array(
    z.object({
      id: z.string(),
      isNew: z.boolean().optional(),
      org: z.string(),
      role: z.string(),
      dates: z.string(),
      location: z.string(),
      tracks: z.array(z.string().min(1)),
      nda: z.boolean(),
      bullets: z.array(bulletEditSchema),
    }),
  ),
  projects: z.array(
    z.object({
      id: z.string(),
      isNew: z.boolean().optional(),
      name: z.string(),
      dates: z.string(),
      tracks: z.array(z.string().min(1)),
      bullets: z.array(bulletEditSchema),
    }),
  ),
  skills: z.array(z.object({ group: z.string(), items: z.array(z.string()) })),
  /** Citations as they should read on the resume. `tracks` empty means every track. Absent from editors loaded before the field existed. */
  publications: z.array(z.object({ id: z.string(), isNew: z.boolean().optional(), text: z.string(), tracks: z.array(z.string().min(1)) })).default([]),
});
export type BankEdit = z.infer<typeof bankEditSchema>;

/** Where in the edit a problem is, e.g. ["experience", 0, "bullets", 2, "text"]; [] for the whole bank. */
const editPathSchema = z.array(z.union([z.string(), z.number()]));

/** GET /api/bank */
export const bankViewSchema = z.object({
  /** sha256 of the file's text, sent back with a save so one made after an outside edit is refused. */
  fileHash: z.string(),
  bank: bankEditSchema,
  /** Packets in out/ that cite each id (entry or bullet), so a delete can say what still cites it. */
  citations: z.record(z.string(), z.array(z.object({ postingId: z.string(), company: z.string().nullable(), title: z.string().nullable() }))),
});
export type BankView = z.infer<typeof bankViewSchema>;

/** GET /api/bank/hash: just the file's hash, for the editor's changed-on-disk poll. */
export const bankHashSchema = z.object({ fileHash: z.string() });
export type BankHash = z.infer<typeof bankHashSchema>;

/** POST /api/bank/check: what saving `bank` would do, without saving. */
export const bankCheckSchema = z.object({
  errors: z.array(z.object({ path: editPathSchema, message: z.string() })),
  /** Bullets the tailoring check would flag in their own words: the check is wrong, not the bullet. */
  selfCheck: z.array(z.object({ path: editPathSchema, problems: z.array(z.string()) })),
  /** Cached scores go stale (any content change). */
  hashChanged: z.boolean(),
  /** The ranker's similarity inputs change, so it's off until retrained. */
  chunksChanged: z.boolean(),
  /** Ids new bullets would get. */
  newIds: z.array(z.object({ path: editPathSchema, id: z.string() })),
});
export type BankCheck = z.infer<typeof bankCheckSchema>;

/** PUT /api/bank */
export const bankSaveRequestSchema = z.object({ baseFileHash: z.string(), bank: bankEditSchema });

/** PUT /api/bank's reply: what the save changed, and the file's new hash. */
export const bankSaveResponseSchema = bankCheckSchema.extend({ fileHash: z.string() });

/** sha256 of a packet's files as the editor loaded them (null: absent); a save is refused if any changed. */
export const packetHashesSchema = z.object({
  packet: z.string().nullable(),
  draft: z.string().nullable(),
  resume: z.string().nullable(),
  cover_letter: z.string().nullable(),
});
export type PacketHashes = z.infer<typeof packetHashesSchema>;

/** GET /api/packets: what the board shows about each posting's packet. */
export const packetListSchema = z.object({
  packets: z.array(
    z.object({
      id: z.string(),
      hasPacket: z.boolean(),
      hasDraft: z.boolean(),
      warnings: z.number().int(),
      handEdited: z.boolean(),
      editedAt: z.string().nullable(),
    }),
  ),
});
export type PacketList = z.infer<typeof packetListSchema>;

/** GET /api/packets/:id */
export const packetViewSchema = z.object({
  id: z.string(),
  posting: z
    .object({ company: z.string(), title: z.string(), applyUrl: z.string(), status: z.enum(APPLICATION_STATUSES).nullable(), track: z.string().min(1).nullable() })
    .nullable(),
  packet: packetSchema.nullable(),
  packetError: z.string().nullable(),
  /** The last failed draft, when there is one. */
  draft: failedDraftSchema.nullable(),
  hashes: packetHashesSchema,
  handEdited: z.object({ resume: z.boolean(), cover_letter: z.boolean() }),
  /** Whether the packet, and the failed draft, were verified against another bank than today's. */
  bankStale: z.object({ packet: z.boolean(), draft: z.boolean() }),
  /** Which of the packet's files exist, by the names the file route takes. */
  files: z.array(z.string()),
  /** Why previews and saves can't compile or render (no LaTeX engine, no CONTACT_NAME); null when they can. */
  cantRender: z.string().nullable(),
});
export type PacketView = z.infer<typeof packetViewSchema>;

/** POST /api/packets/:id/verify and /preview, and PUT /api/packets/:id. */
export const packetEditSchema = z.object({
  /** Which file the edit started from: a failed draft is repaired into packet.json. */
  from: z.enum(["packet", "draft"]),
  output: tailorOutputSchema,
});
export type PacketEdit = z.infer<typeof packetEditSchema>;

export const packetSaveRequestSchema = packetEditSchema.extend({ base: packetHashesSchema });

/** POST /api/packets/:id/verify: verifyOutput's normalized copy (NDA bullets reset), problems, and notes. */
export const packetCheckSchema = z.object({ output: tailorOutputSchema, issues: z.array(issueSchema), notes: z.array(z.string()) });
export type PacketCheck = z.infer<typeof packetCheckSchema>;

/** POST /api/packets/:id/preview */
export const previewResultSchema = z.object({
  /** false when a newer preview request replaced this one before it ran. */
  done: z.boolean(),
  pages: z.number().int().nullable(),
  error: z.string().nullable(),
  /** Changes with every compile, to bust the PDF frame's cache. */
  stamp: z.string(),
});

/** PUT /api/packets/:id's reply. */
export const packetSaveResultSchema = z.object({ pages: z.number().int().nullable(), status: z.enum(APPLICATION_STATUSES), warnings: z.array(z.string()) });

/** The two LaTeX files the raw editor opens. */
export const TEX_DOCS = ["resume", "cover_letter"] as const;
export type TexDoc = (typeof TEX_DOCS)[number];

/** GET /api/packets/:id/tex/:doc: the file as it is on disk, and its sha256 for the save's check. */
export const texViewSchema = z.object({ text: z.string(), hash: z.string() });
export type TexView = z.infer<typeof texViewSchema>;

/** POST /api/packets/:id/tex/:doc/preview; it answers with previewResultSchema. */
export const texPreviewRequestSchema = z.object({ text: z.string().max(500_000) });

/** PUT /api/packets/:id/tex/:doc: `base` is the hash the editor loaded; a save is refused if the file changed since. */
export const texSaveRequestSchema = texPreviewRequestSchema.extend({ base: z.string() });

/** PUT /api/packets/:id/tex/:doc's reply. */
export const texSaveResultSchema = z.object({ pages: z.number().int().nullable(), hash: z.string(), handEdited: z.boolean() });
export type TexSaveResult = z.infer<typeof texSaveResultSchema>;

/** POST /api/jobs/tailor */
export const tailorRequestSchema = z.object({ id: z.string().regex(/^[0-9a-f]{8,64}$/), track: z.string().regex(TRACK_ID).nullable() });
