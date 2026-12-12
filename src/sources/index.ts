import type { Config, WatchlistEntry } from "../config.js";
import type { HttpClient } from "../http.js";
import type { SourceError, SourcedPosting } from "../types.js";
import { ashbyUrl, fetchAshby } from "./ashby.js";
import { parseAlertMessages, parsedSenderDomains, readAlertEmails } from "./email-alerts.js";
import { gmailCredentialsFromEnv } from "./gmail.js";
import { fetchGreenhouse, greenhouseUrl } from "./greenhouse.js";
import { HN_SOURCE, fetchHn } from "./hackernews.js";
import { fetchLever, leverUrl } from "./lever.js";
import { SIMPLIFY_SOURCE, fetchSimplify } from "./simplify.js";

export function fetchWatchlistEntry(http: HttpClient, entry: WatchlistEntry): Promise<SourcedPosting[]> {
  switch (entry.ats) {
    case "greenhouse":
      return fetchGreenhouse(http, entry);
    case "lever":
      return fetchLever(http, entry);
    case "ashby":
      return fetchAshby(http, entry);
  }
}

/** The board URL a watchlist entry's postings record as their sourceUrl. */
function boardUrl(entry: WatchlistEntry): string {
  switch (entry.ats) {
    case "greenhouse":
      return greenhouseUrl(entry.token);
    case "lever":
      return leverUrl(entry.token, entry.region);
    case "ashby":
      return ashbyUrl(entry.token);
  }
}

/**
 * `sourceUrl` narrows a job to one board's postings; null means the job
 * covers every posting from its source (SimplifyJobs, Hacker News).
 */
type Job = { source: string; target: string; sourceUrl: string | null; run: () => Promise<SourcedPosting[]> };

/** A target that fetched successfully, and which stored postings it accounts for. */
export type FetchedTarget = { source: string; target: string; sourceUrl: string | null; count: number };

export type FetchAllResult = {
  postings: SourcedPosting[];
  errors: SourceError[];
  perTarget: FetchedTarget[];
};

/**
 * Fetch every configured source. Failures are isolated per target: one broken
 * board is recorded in `errors` and never stops the others. Different hosts run
 * concurrently; the HttpClient serializes requests to the same host.
 */
export async function fetchAll(http: HttpClient, config: Config, env: NodeJS.ProcessEnv = process.env): Promise<FetchAllResult> {
  const jobs: Job[] = config.watchlist.companies.map((entry) => ({
    source: entry.ats,
    target: `${entry.name} (${entry.token})`,
    sourceUrl: boardUrl(entry),
    run: () => fetchWatchlistEntry(http, entry),
  }));
  const simplify = config.sources.simplify_newgrad;
  if (simplify.enabled) {
    jobs.push({ source: SIMPLIFY_SOURCE, target: simplify.listings_url, sourceUrl: null, run: () => fetchSimplify(http, simplify) });
  }
  const hn = config.sources.hn_whoishiring;
  if (hn.enabled) {
    jobs.push({ source: HN_SOURCE, target: "Ask HN: Who is hiring?", sourceUrl: null, run: () => fetchHn(http, hn) });
  }

  // Skipped without Gmail credentials, and until some site has a parser.
  const alerts = config.sources.email_alerts;
  const creds = gmailCredentialsFromEnv(env);
  const fromDomains = parsedSenderDomains(alerts);
  if (alerts.enabled && creds && fromDomains.length) {
    const label = env.GMAIL_ALERTS_LABEL?.trim() || alerts.label;
    jobs.push({
      source: "email-alerts",
      target: `Gmail label ${label}`,
      sourceUrl: null,
      run: async () => parseAlertMessages(await readAlertEmails(http, alerts, creds, { label, fromDomains }), alerts).postings,
    });
  }

  const settled = await Promise.allSettled(jobs.map((j) => j.run()));
  const result: FetchAllResult = { postings: [], errors: [], perTarget: [] };
  settled.forEach((s, i) => {
    const job = jobs[i]!;
    if (s.status === "fulfilled") {
      result.postings.push(...s.value);
      result.perTarget.push({ source: job.source, target: job.target, sourceUrl: job.sourceUrl, count: s.value.length });
    } else {
      const message = s.reason instanceof Error ? s.reason.message : String(s.reason);
      result.errors.push({ source: job.source, target: job.target, message: message.slice(0, 500) });
    }
  });
  return result;
}
