import { trackIds, wantedStatuses, type Config } from "./config.js";
import type { EvaluatedPosting, Store } from "./db/store.js";
import { buildDigest, type Digest } from "./digest/build.js";
import { sendEmail, smtpFromEnv, writeJobSummary } from "./digest/send.js";
import { Evaluator } from "./filter/evaluate.js";
import type { HttpClient } from "./http.js";
import { isEmailSource } from "./sources/email-alerts.js";
import { isManualSource } from "./sources/manual.js";
import { fetchAll, fetchWatchlistEntry } from "./sources/index.js";
import { normalizeUrl } from "./text.js";
import type { Evaluation, PostingStatus, SourcedPosting, Track } from "./types.js";

const STATUS_RANK: Record<PostingStatus, number> = { excluded: 0, internship: 1, included: 2 };

function mergeEvaluations(a: Evaluation, b: Evaluation): Evaluation {
  const best = STATUS_RANK[b.status] > STATUS_RANK[a.status] ? b : a;
  return {
    ...best,
    crossover: a.crossover || b.crossover,
    companySize: a.companySize ?? b.companySize,
    flags: [...new Set([...a.flags, ...b.flags])].sort(),
  };
}

/**
 * Evaluate every fetched posting and collapse duplicates within the run. Two
 * postings are the same role if they share an id or a normalized apply URL.
 * The merged status is the most permissive one: a role a curated new-grad
 * list includes stays included even if the company's own board lacks a
 * new-grad keyword.
 */
export function evaluateAndMerge(items: SourcedPosting[], evaluator: Evaluator, now: Date): EvaluatedPosting[] {
  const merged: EvaluatedPosting[] = [];
  const byKey = new Map<string, EvaluatedPosting>();
  for (const { posting, hints } of items) {
    const evaluation = evaluator.evaluate(posting, hints, now);
    const source = { source: posting.source, sourceUrl: posting.sourceUrl, applyUrl: posting.applyUrl };
    const keys = [`id:${posting.id}`];
    if (!hints.sharedApplyUrl) keys.push(`url:${normalizeUrl(posting.applyUrl)}`);
    const existing = keys.map((k) => byKey.get(k)).find(Boolean);
    if (existing) {
      existing.matchByUrl &&= !hints.sharedApplyUrl;
      existing.evaluation = mergeEvaluations(existing.evaluation, evaluation);
      existing.sources.push(source);
      // Prefer the richer record (company boards have descriptions; Simplify does not),
      // keeping pay from whichever record states it.
      const pay = existing.posting.pay ?? posting.pay;
      if (posting.descriptionText.length > existing.posting.descriptionText.length) existing.posting = { ...posting, pay: posting.pay ?? pay };
      else existing.posting = { ...existing.posting, pay };
      keys.forEach((k) => byKey.set(k, existing));
    } else {
      const entry: EvaluatedPosting = { posting, evaluation, sources: [source], matchByUrl: !hints.sharedApplyUrl };
      merged.push(entry);
      keys.forEach((k) => byKey.set(k, entry));
    }
  }
  return merged;
}

export type FetchSummary = {
  runId: number;
  counts: Record<string, number>;
  errors: { source: string; target: string; message: string }[];
};

export async function runFetch(deps: { config: Config; store: Store; http: HttpClient; now?: Date }): Promise<FetchSummary> {
  const { config, store, http } = deps;
  const now = deps.now ?? new Date();
  const runId = store.startRun("fetch", now);
  const fetched = await fetchAll(http, config);
  const evaluator = new Evaluator(config.filters, config.tracks, config.profile);
  const merged = evaluateAndMerge(fetched.postings, evaluator, now);
  const upserted = store.upsertPostings(merged, runId, now);
  const closed = store.closeUnseen(fetched.perTarget, now, (s) => isEmailSource(s) || isManualSource(s));

  const counts: Record<string, number> = {
    fetched: fetched.postings.length,
    unique: merged.length,
    inserted: upserted.inserted,
    updated: upserted.updated,
    included: merged.filter((m) => m.evaluation.status === "included").length,
    internship: merged.filter((m) => m.evaluation.status === "internship").length,
    excluded: merged.filter((m) => m.evaluation.status === "excluded").length,
    sourceErrors: fetched.errors.length,
    closed,
  };
  for (const t of fetched.perTarget) counts[`source:${t.source}`] = (counts[`source:${t.source}`] ?? 0) + t.count;
  store.finishRun(runId, counts, fetched.errors);
  return { runId, counts, errors: fetched.errors };
}

export type AddOutcome = {
  /** The stored id: an existing posting's when the apply link matched one. */
  id: string;
  merged: boolean;
  evaluation: Evaluation;
  /** Why the filters would have excluded it, when they would have. */
  wouldExclude: string | null;
};

/**
 * Store a posting the owner added by hand. The filters classify it (track,
 * crossover, flags) but never exclude it: the owner already decided it's
 * relevant. It's marked digested at once, since the owner has seen it, so
 * scoring must target it by id (`runScore`'s `only`).
 */
export function addManualPosting(deps: { config: Config; store: Store; sourced: SourcedPosting; track?: Track; now?: Date }): AddOutcome {
  const { config, store, sourced } = deps;
  const now = deps.now ?? new Date();
  const evaluator = new Evaluator(config.filters, config.tracks, config.profile);
  const hints = deps.track ? { ...sourced.hints, tracks: [deps.track] } : sourced.hints;
  const evaluated = evaluator.evaluate(sourced.posting, hints, now);
  const track = deps.track ?? evaluated.track;
  if (!track) {
    throw new Error(`"${sourced.posting.title}" matches no track's keywords; pass --track ${trackIds(config.tracks).join(" | ")}`);
  }
  const evaluation: Evaluation = {
    ...evaluated,
    status: "included",
    reason: null,
    track,
    // With --track overriding the filter's pick, the filter's pick becomes the secondary.
    secondaryTrack: evaluated.track && evaluated.track !== track ? evaluated.track : evaluated.secondaryTrack,
  };
  const runId = store.startRun("add", now);
  const { posting } = sourced;
  const item: EvaluatedPosting = {
    posting,
    evaluation,
    sources: [{ source: posting.source, sourceUrl: posting.sourceUrl, applyUrl: posting.applyUrl }],
    matchByUrl: true,
  };
  const upserted = store.upsertPostings([item], runId, now);
  const id = upserted.ids[0]!;
  store.markDigested([id], now);
  const wouldExclude = evaluated.status === "included" ? null : `${evaluated.status}: ${evaluated.reason}`;
  store.finishRun(runId, { inserted: upserted.inserted, updated: upserted.updated }, []);
  return { id, merged: upserted.updated > 0, evaluation, wouldExclude };
}

export type DigestOutcome = { digest: Digest; emailed: boolean; summaryWritten: boolean };

/**
 * Build the digest of postings not yet digested, deliver it, then mark them
 * digested. If email is configured and sending fails, nothing is marked, so
 * the next run retries the same postings.
 */
export async function runDigest(deps: {
  config: Config;
  store: Store;
  now?: Date;
  env?: NodeJS.ProcessEnv;
  send?: typeof sendEmail;
  log?: (msg: string) => void;
  /** Hash of the current experience bank; scores for other banks aren't shown. */
  bankHash?: string | null;
  /** Notices for the top of the digest. A digest with only notices is still sent. */
  notes?: string[];
}): Promise<DigestOutcome> {
  const { config, store } = deps;
  const now = deps.now ?? new Date();
  const env = deps.env ?? process.env;
  const send = deps.send ?? sendEmail;
  const log = deps.log ?? console.log;

  const runId = store.startRun("digest", now);
  const statuses: PostingStatus[] = wantedStatuses(config.profile);
  const rows = store.pendingDigest(statuses, deps.bankHash ?? null);
  const notes = deps.notes ?? [];
  const digest = buildDigest({ rows, runs: store.fetchRunsSinceLastDigest(), tracks: config.tracks, date: now, notes });

  const summaryWritten = writeJobSummary(digest, env);
  const smtp = smtpFromEnv(env);
  let emailed = false;
  if (rows.length === 0 && digest.errors.length === 0 && notes.length === 0) {
    log("No new postings and no source errors; skipping email.");
  } else if (smtp) {
    await send(digest, smtp);
    emailed = true;
    log(`Emailed digest: ${digest.subject}`);
  } else {
    log("SMTP is not configured; printing the digest instead of emailing it.\n");
    log(digest.markdown);
  }

  store.markDigested(digest.postingIds, now);
  store.finishRun(runId, { postings: rows.length, emailed: Number(emailed) }, []);
  return { digest, emailed, summaryWritten };
}

export type WatchlistCheck = {
  name: string;
  ats: string;
  token: string;
  ok: boolean;
  total: number;
  included: number;
  error?: string;
  /** The exclude.companies pattern that blocks this entry, if any. */
  excludedBy?: string;
};

export async function checkWatchlist(deps: { config: Config; http: HttpClient; now?: Date }): Promise<WatchlistCheck[]> {
  const { config, http } = deps;
  const evaluator = new Evaluator(config.filters, config.tracks, config.profile);
  return Promise.all(
    config.watchlist.companies.map(async (entry): Promise<WatchlistCheck> => {
      const base = { name: entry.name, ats: entry.ats, token: entry.token, excludedBy: evaluator.excludedCompany(entry.name) ?? undefined };
      try {
        const items = await fetchWatchlistEntry(http, entry);
        const included = items.filter((i) => evaluator.evaluate(i.posting, i.hints, deps.now).status === "included").length;
        return { ...base, ok: items.length > 0, total: items.length, included };
      } catch (err) {
        return { ...base, ok: false, total: 0, included: 0, error: err instanceof Error ? err.message : String(err) };
      }
    }),
  );
}
