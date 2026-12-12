import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";
import { z } from "zod";
import { ALERT_SITES, COMPANY_SIZES, MAX_TRACKS, TRACK_ID, type Track } from "./types.js";

const track = z.string().regex(TRACK_ID, "a track id is lowercase letters, digits, and underscores, starting with a letter");
const patternList = z.array(z.coerce.string()).default([]);

export const watchlistSchema = z.object({
  companies: z.array(
    z.object({
      name: z.string().min(1),
      ats: z.enum(["greenhouse", "lever", "ashby"]),
      token: z.string().min(1),
      // Lever only: boards hosted on jobs.eu.lever.co are served by api.eu.lever.co.
      region: z.literal("eu").optional(),
      tracks: z.array(track).default([]),
      size: z.enum(COMPANY_SIZES).optional(),
      notes: z.string().optional(),
    }).refine((e) => !e.region || e.ats === "lever", { message: "region applies only to Lever boards", path: ["region"] }),
  ),
});
export type Watchlist = z.infer<typeof watchlistSchema>;
export type WatchlistEntry = Watchlist["companies"][number];

export const tracksSchema = z
  .object({
    tracks: z
      .record(
        track,
        z.object({
          label: z.string().min(1),
          /** What the track covers, in a phrase; the scoring model reads it. Defaults to the label. */
          covers: z.string().default(""),
          title_keywords: patternList,
          /** SimplifyJobs categories that belong to this track; a category no track lists is dropped. */
          simplify_categories: z.array(z.string().min(1)).default([]),
        }),
      )
      .refine((t) => Object.keys(t).length >= 1 && Object.keys(t).length <= MAX_TRACKS, { message: `define 1 to ${MAX_TRACKS} tracks` }),
    crossover_track_pairs: z.array(z.tuple([track, track])).default([]),
    crossover_keywords: patternList,
    /** Roles that bridge tracks, as examples for the scoring model. */
    crossover_examples: z.array(z.string().min(1)).default([]),
  })
  .superRefine((cfg, ctx) => {
    cfg.crossover_track_pairs.forEach((pair, i) =>
      pair.forEach((t, j) => {
        if (!Object.hasOwn(cfg.tracks, t)) ctx.addIssue({ code: "custom", path: ["crossover_track_pairs", i, j], message: `unknown track "${t}"` });
      }),
    );
  });
export type TracksConfig = z.infer<typeof tracksSchema>;

/** The track ids, in the order tracks.yaml lists them (the digest's section order, and the tie-break). */
export function trackIds(tracks: TracksConfig): Track[] {
  return Object.keys(tracks.tracks);
}

/** Throws unless every track in `used` is defined in tracks.yaml. `where` names the file for the message. */
export function assertKnownTracks(tracks: TracksConfig, used: Iterable<Track>, where: string): void {
  const unknown = [...new Set(used)].filter((t) => !Object.hasOwn(tracks.tracks, t));
  if (unknown.length) {
    throw new Error(`${where} names ${unknown.length === 1 ? "a track" : "tracks"} not defined in tracks.yaml: ${unknown.join(", ")} (defined: ${trackIds(tracks).join(", ")})`);
  }
}

export const filtersSchema = z.object({
  include: z.object({
    title: patternList,
    description: patternList,
    not_required_for_sizes: z.array(z.enum(COMPANY_SIZES)).default([]),
    not_required_for_companies: patternList,
  }),
  exclude: z.object({
    companies: patternList,
    title: patternList,
    experience: z.object({
      min_years: z.number().int().positive(),
      max_years: z.number().int().positive(),
      pattern: z.string(),
    }),
  }),
  location: z.object({
    us_state_codes: z.array(z.string().regex(/^[A-Z]{2}$/)),
    us: patternList,
    non_us: patternList,
  }),
  internship: z.object({ title: patternList }),
  flags: z.object({ phd: patternList, citizenship: patternList, clearance: patternList }),
  max_age_days: z.number().int().positive(),
  max_age_exempt_sources: z.array(z.string()).default([]),
});
export type FiltersConfig = z.infer<typeof filtersSchema>;

const line = z.string().trim().min(1);

/** config/profile.yaml: who is applying and what for. The prompts and filters read it, so no code describes a person. */
export const profileSchema = z.object({
  /** The candidate in a phrase, completing "The candidate is …". */
  about: line,
  seeking: z.enum(["full_time", "internship", "both"]),
  /** When they can start, e.g. "mid-2027". Empty to leave out. */
  start: z.string().trim().default(""),
  target_fields: z.array(line).default([]),
  /** Drop postings whose locations are all outside the US (filters.yaml `location`). */
  us_only: z.boolean(),
  /** Things the scoring model should raise as red flags, besides the built-in ones. */
  red_flags: z.array(line).default([]),
  /** Standing instructions for tailored materials, e.g. how to state a job title. */
  tailoring_notes: z.array(line).default([]),
});
export type Profile = z.infer<typeof profileSchema>;

/** The posting statuses the owner wants to see, per `seeking`: full-time roles are `included`, internships `internship`. */
export function wantedStatuses(profile: Profile): ("included" | "internship")[] {
  return profile.seeking === "full_time" ? ["included"] : profile.seeking === "internship" ? ["internship"] : ["included", "internship"];
}

/** The sentence both prompts open with. */
export function candidateLine(profile: Profile): string {
  const roles = { full_time: "full-time new-grad or early-career roles", internship: "internships or co-ops", both: "full-time early-career roles or internships" }[profile.seeking];
  const fields = profile.target_fields.length ? ` Target fields: ${profile.target_fields.join(", ")}.` : "";
  return `The candidate is ${profile.about}, looking for ${roles}${profile.start ? ` starting ${profile.start}` : ""}.${fields}`;
}

export const sourcesSchema = z.object({
  simplify_newgrad: z.object({
    enabled: z.boolean(),
    listings_url: z.url(),
    repo_url: z.url(),
    /** Category -> tracks. Older configs list them here; newer ones use `simplify_categories` in tracks.yaml. Both count. */
    category_tracks: z.record(z.string(), z.array(track)).default({}),
    citizenship_sponsorship_values: z.array(z.string()).default([]),
  }),
  hn_whoishiring: z.object({
    enabled: z.boolean(),
    search_url: z.url(),
    item_url: z.string().includes("{id}"),
    thread_title_pattern: z.string(),
    months: z.number().int().positive(),
    size: z.enum(COMPANY_SIZES).optional(),
    role_keywords: patternList,
    location_keywords: patternList,
    salary_pattern: z.string(),
    employment_keywords: patternList,
    internship_keywords: patternList,
    apply_link_pattern: z.string(),
  }),
  email_alerts: z.object({
    enabled: z.boolean(),
    label: z.string().min(1),
    lookback_days: z.number().int().positive(),
    max_messages: z.number().int().positive(),
    early_career: z.boolean(),
    senders: z.record(z.string(), z.enum(ALERT_SITES)),
  }),
  http: z.object({
    user_agent: z.string().min(1),
    min_interval_ms: z.number().int().min(1000),
    max_retries: z.number().int().min(0),
    timeout_ms: z.number().int().positive(),
  }),
});
export type SourcesConfig = z.infer<typeof sourcesSchema>;

export const modelsSchema = z.object({ scoring: z.string(), tailoring: z.string(), embedding: z.string() });

const price = z.object({
  input: z.number().nonnegative(),
  cache_write: z.number().nonnegative(),
  cache_read: z.number().nonnegative(),
  output: z.number().nonnegative(),
});
export type ModelPrice = z.infer<typeof price>;

/** How hard the model thinks (output_config.effort); thinking tokens count toward the output cap. */
const effort = z.enum(["low", "medium", "high", "xhigh", "max"]);

export const scoringSchema = z.object({
  top_n: z.number().int().positive(),
  max_description_chars: z.number().int().positive(),
  max_output_tokens: z.number().int().positive(),
  effort,
  enrich: z.object({
    enabled: z.boolean(),
    pay_lookup: z.boolean().default(false),
    pay_lookup_max_per_run: z.number().int().positive().default(300),
  }),
  budget: z.object({
    monthly_usd: z.number().nonnegative(),
    prices: z.record(z.string(), price),
  }),
  embedding: z.object({ cache_dir: z.string().min(1) }),
  ranker: z.object({
    enabled: z.boolean(),
    model_dir: z.string().min(1),
    labels_dir: z.string().min(1),
    auto_batch: z
      .object({ enabled: z.boolean(), size: z.number().int().positive() })
      .default({ enabled: false, size: 30 }),
  }),
});
export type ScoringConfig = z.infer<typeof scoringSchema>;

export const tailoringSchema = z.object({
  max_attempts: z.number().int().positive(),
  max_description_chars: z.number().int().positive(),
  max_output_tokens: z.number().int().positive(),
  effort,
  latex_engine: z.enum(["pdflatex", "xelatex", "lualatex"]).nullable(),
  screening_questions: z.array(z.string().min(1)),
  technology_terms: patternList,
  not_technology: patternList,
  abbreviations: z.record(z.string(), z.string()).default({}),
  banned_patterns: patternList,
});
export type TailoringConfig = z.infer<typeof tailoringSchema>;

export type Config = {
  profile: Profile;
  watchlist: Watchlist;
  tracks: TracksConfig;
  filters: FiltersConfig;
  sources: SourcesConfig;
  models: z.infer<typeof modelsSchema>;
  scoring: ScoringConfig;
  tailoring: TailoringConfig;
};

function loadYaml<T>(dir: string, file: string, schema: z.ZodType<T>): T {
  const path = join(dir, file);
  const result = schema.safeParse(parse(readFileSync(path, "utf8")));
  if (!result.success) {
    throw new Error(`Invalid config ${path}:\n${z.prettifyError(result.error)}`);
  }
  return result.data;
}

export function loadConfig(dir = process.env.PIPELINE_CONFIG_DIR ?? "config"): Config {
  const tracks = loadYaml(dir, "tracks.yaml", tracksSchema);
  const watchlist = loadYaml(dir, "watchlist.yaml", watchlistSchema);
  const sources = loadYaml(dir, "sources.yaml", sourcesSchema);
  assertKnownTracks(tracks, watchlist.companies.flatMap((c) => c.tracks), join(dir, "watchlist.yaml"));
  assertKnownTracks(tracks, Object.values(sources.simplify_newgrad.category_tracks).flat(), join(dir, "sources.yaml"));
  // Everything about a track lives in tracks.yaml; its categories are folded in here so the source reads one map.
  const categories = sources.simplify_newgrad.category_tracks;
  for (const id of trackIds(tracks)) {
    for (const category of tracks.tracks[id]!.simplify_categories) {
      if (!categories[category]?.includes(id)) categories[category] = [...(categories[category] ?? []), id];
    }
  }
  return {
    profile: loadYaml(dir, "profile.yaml", profileSchema),
    watchlist,
    tracks,
    filters: loadYaml(dir, "filters.yaml", filtersSchema),
    sources,
    models: loadYaml(dir, "models.yaml", modelsSchema),
    scoring: loadYaml(dir, "scoring.yaml", scoringSchema),
    tailoring: loadYaml(dir, "tailoring.yaml", tailoringSchema),
  };
}
