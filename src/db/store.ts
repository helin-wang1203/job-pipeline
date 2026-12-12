import Database from "better-sqlite3";
import { scoreResultSchema, type ScoreResult, type TokenUsage } from "../scoring/types.js";
import { normalizeUrl } from "../text.js";
import type { ApplicationStatus, CompanySize, Evaluation, Flag, NormalizedPosting, Pay, PostingStatus, SourceError, Track } from "../types.js";
import { migrate } from "./schema.js";

/** A posting after evaluation and in-run merging, ready to persist. */
export type EvaluatedPosting = {
  posting: NormalizedPosting;
  evaluation: Evaluation;
  /** Every source this posting was seen on in this run. */
  sources: { source: string; sourceUrl: string; applyUrl: string }[];
  /** False when the apply URL is shared by several postings and can't identify this one. */
  matchByUrl: boolean;
};

export type DigestRow = {
  id: string;
  company: string;
  title: string;
  locations: string[];
  remote: boolean | null;
  postedAt: string | null;
  applyUrl: string;
  ats: string | null;
  track: Track | null;
  crossover: boolean;
  flags: Flag[];
  companySize: CompanySize | null;
  sources: string[];
  /** Best-track similarity to the experience bank; null if never embedded. */
  similarity: number | null;
  /** Trained ranker's score; null if the ranker wasn't used. */
  rankScore: number | null;
  /** LLM score for the current bank; null if unscored. */
  score: ScoreResult | null;
  hasDescription: boolean;
  /** Base pay from any lookup, for display. */
  pay: Pay | null;
};

/** Where a posting's pay came from; see migration 5. Only "enriched" pay is kept from the ranker. */
export type PayFrom = "source" | "lookup" | "enriched";

/** A posting that may be embedded and sent to the scorer. */
export type ScoringCandidate = {
  id: string;
  company: string;
  title: string;
  locations: string[];
  remote: boolean | null;
  description: string | null;
  applyUrl: string;
  crossover: boolean;
  flags: Flag[];
  companySize: CompanySize | null;
  similarity: number | null;
  rankScore: number | null;
  enrichedAt: string | null;
  pay: Pay | null;
  payFrom: PayFrom | null;
};

export { APPLICATION_STATUSES, type ApplicationStatus } from "../types.js";
/** Statuses a new packet may replace with packet_ready; the rest are further along. */
const PACKET_READY_FROM: readonly ApplicationStatus[] = ["new", "skipped", "shortlisted", "packet_ready"];

/** A posting as `shortlist` and `tailor` see it. */
export type ApplicationRow = {
  id: string;
  company: string;
  title: string;
  locations: string[];
  description: string | null;
  applyUrl: string;
  track: Track | null;
  enrichedAt: string | null;
  closedAt: string | null;
  status: ApplicationStatus | null;
};

/** A posting as the app's rankings view lists it. */
export type RankingRow = {
  id: string;
  company: string;
  title: string;
  locations: string[];
  remote: boolean | null;
  postedAt: string | null;
  applyUrl: string;
  ats: string | null;
  track: Track | null;
  crossover: boolean;
  flags: Flag[];
  companySize: CompanySize | null;
  sources: string[];
  hasDescription: boolean;
  pay: Pay | null;
  closedAt: string | null;
  status: ApplicationStatus | null;
  /** The newest score for any bank, so a bank edit doesn't blank the list; null if never scored. */
  score: ScoreResult | null;
  /** The bank hash `score` was made against, and when. */
  scoreBankHash: string | null;
  scoredAt: string | null;
};

/** What the rankings view shows when a row is opened. */
export type PostingDetail = {
  id: string;
  description: string | null;
  secondaryTrack: Track | null;
  firstSeenAt: string;
  sources: { source: string; sourceUrl: string }[];
};

/** A posting on the app's application board. */
export type BoardRow = {
  id: string;
  company: string;
  title: string;
  locations: string[];
  applyUrl: string;
  track: Track | null;
  closedAt: string | null;
  status: ApplicationStatus;
  updatedAt: string;
  /** Newest score of any bank; null if never scored. */
  fit: number | null;
};

export type RunRow = {
  id: number;
  command: string;
  startedAt: string;
  finishedAt: string | null;
  counts: Record<string, number>;
  errors: SourceError[];
};

type PostingRow = {
  id: string;
  company: string;
  title: string;
  locations: string;
  remote: number | null;
  posted_at: string | null;
  apply_url: string;
  ats: string | null;
  track: Track | null;
  crossover: number;
  flags: string;
  company_size: CompanySize | null;
  sources: string | null;
  similarity: number | null;
  rank_score: number | null;
  score: string | null;
  has_description: number;
  pay_min: number | null;
  pay_max: number | null;
};

/** `ids` are the stored ids, in input order: an existing posting's id when the input merged into one. */
export type UpsertCounts = { inserted: number; updated: number; ids: string[] };

export class Store {
  readonly db: Database.Database;

  constructor(path: string) {
    this.db = new Database(path);
    this.db.pragma("journal_mode = WAL");
    this.db.pragma("foreign_keys = ON");
    migrate(this.db);
  }

  close(): void {
    // Fold the WAL back into the main file so the single .sqlite file is complete.
    this.db.pragma("wal_checkpoint(TRUNCATE)");
    this.db.close();
  }

  startRun(command: string, now = new Date()): number {
    const info = this.db
      .prepare("INSERT INTO runs (command, started_at) VALUES (?, ?)")
      .run(command, now.toISOString());
    return Number(info.lastInsertRowid);
  }

  finishRun(id: number, counts: Record<string, number>, errors: SourceError[], now = new Date()): void {
    this.db
      .prepare("UPDATE runs SET finished_at = ?, counts = ?, errors = ? WHERE id = ?")
      .run(now.toISOString(), JSON.stringify(counts), JSON.stringify(errors), id);
  }

  /**
   * Persist one run's postings. A posting already stored (matched by id, or by
   * normalized apply URL from another source) is updated in place; its status
   * is replaced with this run's evaluation so config changes take effect.
   */
  upsertPostings(items: EvaluatedPosting[], runId: number, now = new Date()): UpsertCounts {
    const ts = now.toISOString();
    const findByUrl = this.db.prepare<[string], { posting_id: string }>(
      "SELECT posting_id FROM posting_sources WHERE apply_url_norm = ? LIMIT 1",
    );
    const findById = this.db.prepare<[string], { id: string }>("SELECT id FROM postings WHERE id = ?");
    const insert = this.db.prepare(`
      INSERT INTO postings (id, company, title, locations, remote, posted_at, description, apply_url, ats,
        status, exclude_reason, track, secondary_track, crossover, flags, company_size,
        first_seen_at, last_seen_at, first_seen_run, raw, pay_min, pay_max, pay_from)
      VALUES (@id, @company, @title, @locations, @remote, @postedAt, @description, @applyUrl, @ats,
        @status, @reason, @track, @secondaryTrack, @crossover, @flags, @companySize, @ts, @ts, @runId, @raw,
        @payMin, @payMax, CASE WHEN @payMin IS NULL THEN NULL ELSE 'source' END)`);
    const update = this.db.prepare(`
      UPDATE postings SET
        status = @status, exclude_reason = @reason, track = @track, secondary_track = @secondaryTrack,
        crossover = @crossover, flags = @flags, last_seen_at = @ts,
        company_size = COALESCE(@companySize, company_size),
        posted_at = COALESCE(posted_at, @postedAt),
        description = CASE WHEN @description IS NULL THEN NULL
                           WHEN length(COALESCE(description, '')) >= length(@description) THEN description
                           ELSE @description END,
        raw = CASE WHEN @raw IS NULL THEN NULL ELSE COALESCE(raw, @raw) END,
        closed_at = NULL,
        -- Pay the source states replaces any looked-up pay; otherwise keep what's there.
        pay_from = CASE WHEN @payMin IS NULL THEN pay_from ELSE 'source' END,
        pay_min = COALESCE(@payMin, pay_min),
        pay_max = CASE WHEN @payMin IS NULL THEN pay_max ELSE @payMax END
      WHERE id = @id`);
    const upsertSource = this.db.prepare(`
      INSERT INTO posting_sources (posting_id, source, source_url, apply_url, apply_url_norm, first_seen_at, last_seen_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (posting_id, source, apply_url_norm) DO UPDATE SET last_seen_at = excluded.last_seen_at`);

    const counts: UpsertCounts = { inserted: 0, updated: 0, ids: [] };
    this.db.transaction(() => {
      for (const { posting, evaluation, sources, matchByUrl } of items) {
        const existingId =
          (matchByUrl ? sources.map((s) => findByUrl.get(normalizeUrl(s.applyUrl))?.posting_id).find(Boolean) : undefined) ??
          findById.get(posting.id)?.id;
        const keep = evaluation.status !== "excluded";
        const params = {
          id: existingId ?? posting.id,
          company: posting.company,
          title: posting.title,
          locations: JSON.stringify(posting.location),
          remote: posting.remote === null ? null : Number(posting.remote),
          postedAt: posting.postedAt,
          description: keep ? posting.descriptionText : null,
          applyUrl: posting.applyUrl,
          ats: posting.ats,
          status: evaluation.status,
          reason: evaluation.reason,
          track: evaluation.track,
          secondaryTrack: evaluation.secondaryTrack,
          crossover: Number(evaluation.crossover),
          flags: JSON.stringify(evaluation.flags),
          companySize: evaluation.companySize,
          ts,
          runId,
          raw: keep ? JSON.stringify(posting.raw) : null,
          payMin: posting.pay?.min ?? null,
          payMax: posting.pay?.max ?? null,
        };
        if (existingId) {
          update.run(params);
          counts.updated++;
        } else {
          insert.run(params);
          counts.inserted++;
        }
        counts.ids.push(params.id);
        for (const s of sources) {
          upsertSource.run(params.id, s.source, s.sourceUrl, s.applyUrl, normalizeUrl(s.applyUrl), ts, ts);
        }
      }
    })();
    return counts;
  }

  /**
   * Postings that should appear in the next digest: kept by the filters and
   * never digested. Scores are joined for `bankHash` only, so a score made
   * against an older bank isn't shown as current.
   */
  pendingDigest(statuses: PostingStatus[] = ["included"], bankHash: string | null = null): DigestRow[] {
    const rows = this.db
      .prepare<(string | null)[], PostingRow>(
        `SELECT p.id, p.company, p.title, p.locations, p.remote, p.posted_at, p.apply_url, p.ats,
                p.track, p.crossover, p.flags, p.company_size, p.similarity, p.rank_score, p.pay_min, p.pay_max,
                length(COALESCE(p.description, '')) > 0 AS has_description,
                (SELECT result FROM scores sc WHERE sc.posting_id = p.id AND sc.bank_hash = ?) AS score,
                (SELECT json_group_array(DISTINCT s.source) FROM posting_sources s WHERE s.posting_id = p.id) AS sources
         FROM postings p
         WHERE p.digested_at IS NULL AND p.closed_at IS NULL AND p.status IN (${statuses.map(() => "?").join(", ")})`,
      )
      .all(bankHash, ...statuses);
    return rows.map((r) => ({
      id: r.id,
      company: r.company,
      title: r.title,
      locations: JSON.parse(r.locations) as string[],
      remote: r.remote === null ? null : r.remote === 1,
      postedAt: r.posted_at,
      applyUrl: r.apply_url,
      ats: r.ats,
      track: r.track,
      crossover: r.crossover === 1,
      flags: JSON.parse(r.flags) as Flag[],
      companySize: r.company_size,
      sources: r.sources ? (JSON.parse(r.sources) as string[]) : [],
      similarity: r.similarity,
      rankScore: r.rank_score,
      score: parseScore(r.score),
      hasDescription: r.has_description === 1,
      pay: payOf(r.pay_min, r.pay_max),
    }));
  }

  /**
   * Every included posting (manual ones are stored included whatever the filters say) with its
   * newest score of any bank hash. Closed postings only with `includeClosed`.
   */
  rankings(opts: { includeClosed?: boolean } = {}): RankingRow[] {
    const rows = this.db
      .prepare<[], Record<string, unknown>>(
        `SELECT p.id, p.company, p.title, p.locations, p.remote, p.posted_at, p.apply_url, p.ats,
                p.track, p.crossover, p.flags, p.company_size, p.pay_min, p.pay_max, p.closed_at,
                length(COALESCE(p.description, '')) > 0 AS has_description,
                a.status, sc.result AS score, sc.bank_hash AS score_bank_hash, sc.created_at AS scored_at,
                (SELECT json_group_array(DISTINCT s.source) FROM posting_sources s WHERE s.posting_id = p.id) AS sources
         FROM postings p
         LEFT JOIN applications a ON a.posting_id = p.id
         LEFT JOIN scores sc ON sc.rowid =
           (SELECT s2.rowid FROM scores s2 WHERE s2.posting_id = p.id ORDER BY s2.created_at DESC, s2.rowid DESC LIMIT 1)
         WHERE p.status = 'included' ${opts.includeClosed ? "" : "AND p.closed_at IS NULL"}`,
      )
      .all();
    return rows.map((r) => {
      const score = parseScore(r.score as string | null);
      return {
        id: r.id as string,
        company: r.company as string,
        title: r.title as string,
        locations: JSON.parse(r.locations as string) as string[],
        remote: r.remote === null ? null : r.remote === 1,
        postedAt: r.posted_at as string | null,
        applyUrl: r.apply_url as string,
        ats: r.ats as string | null,
        track: r.track as Track | null,
        crossover: r.crossover === 1,
        flags: JSON.parse(r.flags as string) as Flag[],
        companySize: r.company_size as CompanySize | null,
        sources: r.sources ? (JSON.parse(r.sources as string) as string[]) : [],
        hasDescription: r.has_description === 1,
        pay: payOf(r.pay_min as number | null, r.pay_max as number | null),
        closedAt: r.closed_at as string | null,
        status: r.status as ApplicationStatus | null,
        score,
        scoreBankHash: score ? (r.score_bank_hash as string) : null,
        scoredAt: score ? (r.scored_at as string) : null,
      };
    });
  }

  postingDetail(id: string): PostingDetail | null {
    const p = this.db
      .prepare<[string], { id: string; description: string | null; secondary_track: Track | null; first_seen_at: string }>(
        "SELECT id, description, secondary_track, first_seen_at FROM postings WHERE id = ?",
      )
      .get(id);
    if (!p) return null;
    const sources = this.db
      .prepare<[string], { source: string; source_url: string }>(
        "SELECT DISTINCT source, source_url FROM posting_sources WHERE posting_id = ? ORDER BY first_seen_at",
      )
      .all(id)
      .map((s) => ({ source: s.source, sourceUrl: s.source_url }));
    return { id: p.id, description: p.description || null, secondaryTrack: p.secondary_track, firstSeenAt: p.first_seen_at, sources };
  }

  /**
   * Included postings with no score for `bankHash`. With `pendingOnly`, just
   * the ones the next digest will show; otherwise any (for backfills). With
   * `ids`, only those postings.
   */
  scoringCandidates(bankHash: string, opts: { pendingOnly: boolean; statuses: PostingStatus[]; ids?: string[] }): ScoringCandidate[] {
    const ids = opts.ids ?? [];
    const only = opts.ids ? `AND p.id IN (${ids.map(() => "?").join(", ") || "''"})` : "";
    return this.candidates(opts.statuses, `${opts.pendingOnly ? "AND p.digested_at IS NULL" : ""} ${only}
      AND NOT EXISTS (SELECT 1 FROM scores sc WHERE sc.posting_id = p.id AND sc.bank_hash = ?)`, [...ids, bankHash]);
  }

  /** Every posting with one of `statuses`, digested or not (the pool for labeling). */
  postingsWithStatus(statuses: PostingStatus[]): ScoringCandidate[] {
    return this.candidates(statuses, "", []);
  }

  private candidates(statuses: PostingStatus[], extraWhere: string, extraParams: string[]): ScoringCandidate[] {
    const rows = this.db
      .prepare<string[], Record<string, unknown>>(
        `SELECT id, company, title, locations, remote, description, apply_url, crossover, flags, company_size,
                similarity, rank_score, enriched_at, pay_min, pay_max, pay_from
         FROM postings p
         WHERE p.closed_at IS NULL AND p.status IN (${statuses.map(() => "?").join(", ")}) ${extraWhere}`,
      )
      .all(...statuses, ...extraParams);
    return rows.map((r) => ({
      id: r.id as string,
      company: r.company as string,
      title: r.title as string,
      locations: JSON.parse(r.locations as string) as string[],
      remote: r.remote === null ? null : r.remote === 1,
      description: (r.description as string | null) || null,
      applyUrl: r.apply_url as string,
      crossover: r.crossover === 1,
      flags: JSON.parse(r.flags as string) as Flag[],
      companySize: r.company_size as CompanySize | null,
      similarity: r.similarity as number | null,
      rankScore: r.rank_score as number | null,
      enrichedAt: r.enriched_at as string | null,
      pay: payOf(r.pay_min as number | null, r.pay_max as number | null),
      payFrom: r.pay_from as PayFrom | null,
    }));
  }

  /**
   * Mark postings closed that this run's fetch should have seen but didn't.
   * A posting is closed only when every source it came from was fetched
   * successfully in this run: a board that errored, or that came back empty
   * (more likely a broken response than a board with no jobs), closes nothing.
   * Sources matching `ignore` (alert emails, which only cover the last few
   * days) never close a posting or keep one open: one seen only there stays open.
   * Returns how many postings were closed.
   */
  closeUnseen(
    fetched: { source: string; sourceUrl: string | null; count: number }[],
    now = new Date(),
    ignore: (source: string) => boolean = () => false,
  ): number {
    const ts = now.toISOString();
    const checked = fetched.filter((f) => f.count > 0);
    const covers = (source: string, sourceUrl: string) =>
      checked.some((f) => f.source === source && (f.sourceUrl === null || f.sourceUrl === sourceUrl));
    const rows = this.db
      .prepare<[string], { posting_id: string; source: string; source_url: string }>(
        `SELECT s.posting_id, s.source, s.source_url FROM posting_sources s JOIN postings p ON p.id = s.posting_id
         WHERE p.closed_at IS NULL AND p.last_seen_at < ?`,
      )
      .all(ts);
    const bySource = new Map<string, boolean>();
    for (const r of rows) {
      if (!ignore(r.source)) bySource.set(r.posting_id, (bySource.get(r.posting_id) ?? true) && covers(r.source, r.source_url));
    }
    const ids = [...bySource].filter(([, all]) => all).map(([id]) => id);
    const stmt = this.db.prepare("UPDATE postings SET closed_at = ? WHERE id = ?");
    this.db.transaction(() => ids.forEach((id) => stmt.run(ts, id)))();
    return ids.length;
  }

  setSimilarities(items: { id: string; score: number; track: Track }[]): void {
    const stmt = this.db.prepare("UPDATE postings SET similarity = ?, similarity_track = ? WHERE id = ?");
    this.db.transaction(() => items.forEach((i) => stmt.run(i.score, i.track, i.id)))();
  }

  /** Null clears a score left by an earlier run. */
  setRankScores(items: { id: string; score: number | null }[]): void {
    const stmt = this.db.prepare("UPDATE postings SET rank_score = ? WHERE id = ?");
    this.db.transaction(() => items.forEach((i) => stmt.run(i.score, i.id)))();
  }

  /**
   * Record a description lookup; `found` is null when the job no longer exists.
   * Pay found this way fills in only where the source stated none.
   */
  setEnriched(id: string, found: { description: string | null; pay: Pay | null } | null, via: "lookup" | "enriched", now = new Date()): void {
    this.db
      .prepare(
        `UPDATE postings SET enriched_at = @ts, description = COALESCE(@description, description),
           pay_from = CASE WHEN pay_min IS NULL AND @payMin IS NOT NULL THEN @via ELSE pay_from END,
           pay_max = CASE WHEN pay_min IS NULL THEN @payMax ELSE pay_max END,
           pay_min = COALESCE(pay_min, @payMin)
         WHERE id = @id`,
      )
      .run({ id, ts: now.toISOString(), description: found?.description ?? null, payMin: found?.pay?.min ?? null, payMax: found?.pay?.max ?? null, via });
  }

  saveScore(postingId: string, bankHash: string, model: string, result: ScoreResult, now = new Date()): void {
    this.db
      .prepare(
        `INSERT INTO scores (posting_id, bank_hash, model, result, created_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (posting_id, bank_hash) DO UPDATE SET model = excluded.model, result = excluded.result,
           created_at = excluded.created_at`,
      )
      .run(postingId, bankHash, model, JSON.stringify(result), now.toISOString());
  }

  recordUsage(u: { runId: number; postingId: string; model: string; usage: TokenUsage; costUsd: number }, now = new Date()): void {
    this.db
      .prepare(
        `INSERT INTO llm_usage (run_id, posting_id, model, input_tokens, output_tokens, cache_write_tokens,
           cache_read_tokens, cost_usd, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(u.runId, u.postingId, u.model, u.usage.input, u.usage.output, u.usage.cacheWrite, u.usage.cacheRead, u.costUsd, now.toISOString());
  }

  /** LLM spend so far in `now`'s UTC calendar month. */
  monthSpendUsd(now = new Date()): number {
    const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString();
    const row = this.db
      .prepare<[string], { total: number | null }>("SELECT SUM(cost_usd) AS total FROM llm_usage WHERE created_at >= ?")
      .get(start);
    return row?.total ?? 0;
  }

  markDigested(ids: string[], now = new Date()): void {
    const stmt = this.db.prepare("UPDATE postings SET digested_at = ? WHERE id = ?");
    const ts = now.toISOString();
    this.db.transaction(() => ids.forEach((id) => stmt.run(ts, id)))();
  }

  /**
   * Postings matching `ref`: a full id, an id prefix of 8+ characters, or an
   * apply link as the digest shows it. More than one match means `ref` is ambiguous.
   */
  findPostings(ref: string): ApplicationRow[] {
    const r = ref.trim();
    let ids: string[];
    if (/^https?:\/\//i.test(r)) {
      ids = this.db
        .prepare<[string, string], { id: string }>(
          `SELECT DISTINCT p.id FROM postings p LEFT JOIN posting_sources s ON s.posting_id = p.id
           WHERE s.apply_url_norm = ? OR p.apply_url = ?`,
        )
        .all(normalizeUrl(r), r)
        .map((x) => x.id);
    } else if (/^[0-9a-f]{8,}$/i.test(r)) {
      ids = this.db
        .prepare<[string], { id: string }>("SELECT id FROM postings WHERE id LIKE ? || '%'")
        .all(r.toLowerCase())
        .map((x) => x.id);
    } else {
      throw new Error(`"${ref}" is neither an apply link nor a posting id (8+ hex characters)`);
    }
    return ids.map((id) => this.application(id)!);
  }

  application(id: string): ApplicationRow | null {
    const r = this.db
      .prepare<[string], Record<string, unknown>>(
        `SELECT p.id, p.company, p.title, p.locations, p.description, p.apply_url, p.track, p.enriched_at, p.closed_at,
                a.status
         FROM postings p LEFT JOIN applications a ON a.posting_id = p.id WHERE p.id = ?`,
      )
      .get(id);
    if (!r) return null;
    return {
      id: r.id as string,
      company: r.company as string,
      title: r.title as string,
      locations: JSON.parse(r.locations as string) as string[],
      description: (r.description as string | null) || null,
      applyUrl: r.apply_url as string,
      track: r.track as Track | null,
      enrichedAt: r.enriched_at as string | null,
      closedAt: r.closed_at as string | null,
      status: r.status as ApplicationStatus | null,
    };
  }

  applicationsWithStatus(status: ApplicationStatus): ApplicationRow[] {
    return this.db
      .prepare<[string], { posting_id: string }>("SELECT posting_id FROM applications WHERE status = ? ORDER BY updated_at")
      .all(status)
      .map((r) => this.application(r.posting_id)!);
  }

  setApplicationStatus(id: string, status: ApplicationStatus, now = new Date()): void {
    this.db
      .prepare(
        `INSERT INTO applications (posting_id, status, updated_at) VALUES (?, ?, ?)
         ON CONFLICT (posting_id) DO UPDATE SET status = excluded.status, updated_at = excluded.updated_at`,
      )
      .run(id, status, now.toISOString());
  }

  /**
   * Marks a posting packet_ready unless it has moved past that (applied, interview, ...), which a
   * re-tailor must not undo. Returns the posting's status afterwards.
   */
  markPacketReady(id: string, now = new Date()): ApplicationStatus {
    const row = this.db.prepare<[string], { status: ApplicationStatus }>("SELECT status FROM applications WHERE posting_id = ?").get(id);
    if (row && !PACKET_READY_FROM.includes(row.status)) return row.status;
    this.setApplicationStatus(id, "packet_ready", now);
    return "packet_ready";
  }

  /** A posting's newest score for any bank, as `rankings` picks it. */
  latestScore(id: string): ScoreResult | null {
    const row = this.db
      .prepare<[string], { result: string }>("SELECT result FROM scores WHERE posting_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1")
      .get(id);
    return parseScore(row?.result ?? null);
  }

  /** The current bank's score for a posting, if it has one. */
  scoreFor(id: string, bankHash: string): ScoreResult | null {
    const row = this.db
      .prepare<[string, string], { result: string }>("SELECT result FROM scores WHERE posting_id = ? AND bank_hash = ?")
      .get(id, bankHash);
    return parseScore(row?.result ?? null);
  }

  /**
   * Copy application statuses from another database file (the local one,
   * before `pull-state` replaces it) for postings this one has. A status is
   * kept where it's newer than this database's own. Returns how many were copied.
   */
  copyApplicationsFrom(path: string): number {
    this.db.prepare("ATTACH DATABASE ? AS old").run(path);
    try {
      const hasTable = this.db
        .prepare("SELECT 1 FROM old.sqlite_master WHERE type = 'table' AND name = 'applications'")
        .get();
      if (!hasTable) return 0;
      const info = this.db
        .prepare(
          `INSERT INTO applications (posting_id, status, updated_at, notes)
           SELECT o.posting_id, o.status, o.updated_at, o.notes FROM old.applications o
           WHERE o.posting_id IN (SELECT id FROM postings)
           ON CONFLICT (posting_id) DO UPDATE SET status = excluded.status, updated_at = excluded.updated_at,
             notes = excluded.notes
           WHERE excluded.updated_at > applications.updated_at`,
        )
        .run();
      return info.changes;
    } finally {
      this.db.prepare("DETACH DATABASE old").run();
    }
  }

  /**
   * Copy LLM usage rows from another database file (the local one, before `pull-state` replaces
   * it) that this one lacks, so spend from local tailoring and adds keeps counting toward the
   * monthly budget. Rows the two files share (an earlier pull's daily-run log) are matched by
   * content and skipped; copied rows lose their `run_id`, since the run they belong to isn't in
   * this file. Returns how many rows were copied.
   */
  copyLlmUsageFrom(path: string): number {
    this.db.prepare("ATTACH DATABASE ? AS old").run(path);
    try {
      const hasTable = this.db
        .prepare("SELECT 1 FROM old.sqlite_master WHERE type = 'table' AND name = 'llm_usage'")
        .get();
      if (!hasTable) return 0;
      const info = this.db
        .prepare(
          `INSERT INTO llm_usage (run_id, posting_id, model, input_tokens, output_tokens, cache_write_tokens,
             cache_read_tokens, cost_usd, created_at)
           SELECT NULL, o.posting_id, o.model, o.input_tokens, o.output_tokens, o.cache_write_tokens,
             o.cache_read_tokens, o.cost_usd, o.created_at FROM old.llm_usage o
           WHERE NOT EXISTS (
             SELECT 1 FROM llm_usage u
             WHERE u.posting_id IS o.posting_id AND u.model = o.model AND u.input_tokens = o.input_tokens
               AND u.output_tokens = o.output_tokens AND u.cache_write_tokens = o.cache_write_tokens
               AND u.cache_read_tokens = o.cache_read_tokens AND u.cost_usd = o.cost_usd
               AND u.created_at = o.created_at)`,
        )
        .run();
      return info.changes;
    } finally {
      this.db.prepare("DETACH DATABASE old").run();
    }
  }

  /**
   * Copy postings added by hand (`add`) from another database file, with
   * their source rows and scores, where this one lacks them. The daily run
   * never sees manual postings, so `pull-state` would otherwise drop them.
   * Returns how many postings were copied.
   */
  copyManualPostingsFrom(path: string, source: string): number {
    this.db.prepare("ATTACH DATABASE ? AS old").run(path);
    try {
      const tables = this.db
        .prepare<[], { name: string }>("SELECT name FROM old.sqlite_master WHERE type = 'table'")
        .all()
        .map((r) => r.name);
      if (!tables.includes("postings") || !tables.includes("posting_sources")) return 0;
      const manual = `SELECT DISTINCT posting_id FROM old.posting_sources WHERE source = ?`;
      const cols = POSTING_COLUMNS.join(", ");
      return this.db.transaction(() => {
        const n = this.db
          .prepare(
            `INSERT INTO postings (${cols}) SELECT ${cols} FROM old.postings
             WHERE id IN (${manual}) AND id NOT IN (SELECT id FROM postings)`,
          )
          .run(source).changes;
        this.db
          .prepare(
            `INSERT OR IGNORE INTO posting_sources SELECT * FROM old.posting_sources
             WHERE source = ? AND posting_id IN (SELECT id FROM postings)`,
          )
          .run(source);
        if (tables.includes("scores")) {
          this.db
            .prepare(
              `INSERT OR IGNORE INTO scores SELECT * FROM old.scores
               WHERE posting_id IN (${manual}) AND posting_id IN (SELECT id FROM postings)`,
            )
            .run(source);
        }
        return n;
      })();
    } finally {
      this.db.prepare("DETACH DATABASE old").run();
    }
  }

  /** Postings with one of `statuses`, closed ones included, most recently changed first. */
  board(statuses: readonly ApplicationStatus[]): BoardRow[] {
    const rows = this.db
      .prepare<string[], Record<string, unknown>>(
        `SELECT p.id, p.company, p.title, p.locations, p.apply_url, p.track, p.closed_at, a.status, a.updated_at,
                (SELECT sc.result FROM scores sc WHERE sc.posting_id = p.id ORDER BY sc.created_at DESC, sc.rowid DESC LIMIT 1) AS score
         FROM applications a JOIN postings p ON p.id = a.posting_id
         WHERE a.status IN (${statuses.map(() => "?").join(", ") || "''"})
         ORDER BY a.updated_at DESC`,
      )
      .all(...statuses);
    return rows.map((r) => ({
      id: r.id as string,
      company: r.company as string,
      title: r.title as string,
      locations: JSON.parse(r.locations as string) as string[],
      applyUrl: r.apply_url as string,
      track: r.track as Track | null,
      closedAt: r.closed_at as string | null,
      status: r.status as ApplicationStatus,
      updatedAt: r.updated_at as string,
      fit: parseScore(r.score as string | null)?.fit ?? null,
    }));
  }

  /** The newest runs of any command, newest first. */
  recentRuns(limit: number): RunRow[] {
    return this.db
      .prepare<[number], { id: number; command: string; started_at: string; finished_at: string | null; counts: string; errors: string }>(
        "SELECT * FROM runs ORDER BY id DESC LIMIT ?",
      )
      .all(limit)
      .map(runRow);
  }

  /** Fetch and score runs that finished after the last digest run, i.e. the runs this digest reports on. */
  fetchRunsSinceLastDigest(): RunRow[] {
    const rows = this.db
      .prepare<[], { id: number; command: string; started_at: string; finished_at: string | null; counts: string; errors: string }>(
        `SELECT * FROM runs
         WHERE command IN ('fetch', 'score')
           AND id > COALESCE((SELECT MAX(id) FROM runs WHERE command = 'digest' AND finished_at IS NOT NULL), 0)
         ORDER BY id`,
      )
      .all();
    return rows.map(runRow);
  }
}

function runRow(r: { id: number; command: string; started_at: string; finished_at: string | null; counts: string; errors: string }): RunRow {
  return {
    id: r.id,
    command: r.command,
    startedAt: r.started_at,
    finishedAt: r.finished_at,
    counts: JSON.parse(r.counts) as Record<string, number>,
    errors: JSON.parse(r.errors) as SourceError[],
  };
}

/** Every postings column, for copying rows between databases at the same schema version. */
const POSTING_COLUMNS = [
  "id", "company", "title", "locations", "remote", "posted_at", "description", "apply_url", "ats", "status",
  "exclude_reason", "track", "secondary_track", "crossover", "flags", "first_seen_at", "last_seen_at",
  "first_seen_run", "digested_at", "raw", "company_size", "similarity", "similarity_track", "enriched_at",
  "rank_score", "pay_min", "pay_max", "pay_from", "closed_at",
];

function payOf(min: number | null, max: number | null): Pay | null {
  return min === null || max === null ? null : { min, max };
}

function parseScore(json: string | null): ScoreResult | null {
  if (!json) return null;
  const parsed = scoreResultSchema.safeParse(JSON.parse(json));
  return parsed.success ? parsed.data : null;
}
