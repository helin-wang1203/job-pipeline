import { HttpError, type HttpClient } from "../http.js";
import { payFromText } from "../pay.js";
import { ashbyDescription, ashbyPay, ashbyResponseSchema, ashbyUrl } from "../sources/ashby.js";
import { greenhouseJobSchema } from "../sources/greenhouse.js";
import { leverDescription, leverPay, leverPostingSchema } from "../sources/lever.js";
import { htmlToText } from "../text.js";
import type { Pay } from "../types.js";

/** A looked-up job: its plain-text description (null if empty) and base pay, when stated. */
export type FoundJob = { description: string | null; pay: Pay | null };

/** A single job on a public ATS board, parsed from its apply link. */
export type AtsJobRef =
  | { ats: "greenhouse"; token: string; jobId: string }
  | { ats: "lever"; company: string; jobId: string; eu: boolean }
  | { ats: "ashby"; org: string; jobId: string };

const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";

/**
 * Recognizes job links on Greenhouse (job-boards[.eu].greenhouse.io and
 * boards.greenhouse.io), Lever (jobs[.eu].lever.co), and Ashby
 * (jobs.ashbyhq.com). Anything else (Workday, company sites) returns null.
 */
export function parseAtsJobUrl(url: string): AtsJobRef | null {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  const host = u.host.toLowerCase();
  const parts = u.pathname.split("/").filter(Boolean);
  if (/^(job-boards(\.eu)?|boards)\.greenhouse\.io$/.test(host) && parts[1] === "jobs" && /^\d+$/.test(parts[2] ?? "")) {
    return { ats: "greenhouse", token: parts[0]!, jobId: parts[2]! };
  }
  const lever = /^jobs\.(eu\.)?lever\.co$/.exec(host);
  if (lever && parts[0] && new RegExp(`^${UUID}$`, "i").test(parts[1] ?? "")) {
    return { ats: "lever", company: parts[0], jobId: parts[1]!, eu: Boolean(lever[1]) };
  }
  if (host === "jobs.ashbyhq.com" && parts[0] && new RegExp(`^${UUID}$`, "i").test(parts[1] ?? "")) {
    return { ats: "ashby", org: parts[0], jobId: parts[1]! };
  }
  return null;
}

/**
 * Fetches job descriptions from public ATS APIs (verified live 2026-10-20).
 * Greenhouse EU boards are served by the main API host; Lever EU boards have
 * their own. Ashby has no single-job endpoint, so each board is fetched once
 * per run and reused.
 */
export class DescriptionFetcher {
  private readonly ashbyBoards = new Map<string, Promise<Map<string, FoundJob>>>();

  constructor(private readonly http: HttpClient) {}

  /** The job's description and pay, or null when the job no longer exists. */
  async fetch(ref: AtsJobRef): Promise<FoundJob | null> {
    try {
      switch (ref.ats) {
        case "greenhouse": {
          const url = `https://boards-api.greenhouse.io/v1/boards/${encodeURIComponent(ref.token)}/jobs/${ref.jobId}`;
          const job = greenhouseJobSchema.parse(await this.http.getJson(url));
          const description = htmlToText(job.content ?? "");
          return { description: description || null, pay: payFromText(description) };
        }
        case "lever": {
          const host = ref.eu ? "api.eu.lever.co" : "api.lever.co";
          const url = `https://${host}/v0/postings/${encodeURIComponent(ref.company)}/${ref.jobId}`;
          const job = leverPostingSchema.parse(await this.http.getJson(url));
          return { description: leverDescription(job) || null, pay: leverPay(job) };
        }
        case "ashby":
          return (await this.ashbyBoard(ref.org)).get(ref.jobId) ?? null;
      }
    } catch (err) {
      if (err instanceof HttpError && err.status === 404) return null;
      throw err;
    }
  }

  private ashbyBoard(org: string): Promise<Map<string, FoundJob>> {
    let board = this.ashbyBoards.get(org);
    if (!board) {
      board = this.http.getJson(ashbyUrl(org)).then((payload) => {
        const jobs = ashbyResponseSchema.parse(payload).jobs;
        return new Map(jobs.map((j) => [j.id, { description: ashbyDescription(j) || null, pay: ashbyPay(j) }]));
      });
      this.ashbyBoards.set(org, board);
    }
    return board;
  }
}
