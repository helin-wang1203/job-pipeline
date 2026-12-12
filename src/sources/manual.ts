import { HttpError, type HttpClient } from "../http.js";
import { payFromText } from "../pay.js";
import { parseAtsJobUrl, type AtsJobRef } from "../scoring/enrich.js";
import { detectAts, postingId, toIsoDate } from "../text.js";
import type { NormalizedPosting, SourcedPosting, Track } from "../types.js";
import { ashbyResponseSchema, ashbyUrl, parseAshby } from "./ashby.js";
import { greenhouseJobSchema, parseGreenhouse, splitLocations } from "./greenhouse.js";
import { leverPostingSchema, parseLever } from "./lever.js";

/**
 * Postings the owner adds by hand (`pnpm run pipeline add`): roles found on
 * sites the fetchers can't reach. They exist only in the local database:
 * never closed by a fetch run (no source re-lists them) and carried across
 * `pull-state`.
 */
export const MANUAL_SOURCE = "manual";
export const isManualSource = (source: string) => source === MANUAL_SOURCE;

/** A pasted posting, as the owner wrote it. */
export type ManualInput = {
  company: string;
  title: string;
  location: string[];
  applyUrl: string;
  postedAt: string | null;
  description: string;
};

const HEADER_KEYS = ["company", "title", "url", "location", "posted"] as const;

/**
 * Parse a pasted posting file: `key: value` header lines, a blank line, then
 * the description as copied from the page. Keys are company, title, url
 * (required), location (optional; several separated by `;`), and posted
 * (optional date).
 */
export function parseManualFile(text: string): ManualInput {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const fields = new Map<string, string>();
  let i = 0;
  for (; i < lines.length; i++) {
    const line = lines[i]!;
    if (!line.trim()) {
      if (fields.size) break;
      continue; // leading blank lines
    }
    const m = /^([A-Za-z]+)\s*:\s*(.*)$/.exec(line);
    const key = m?.[1]?.toLowerCase();
    if (!m || !key || !(HEADER_KEYS as readonly string[]).includes(key)) {
      throw new Error(
        `Line ${i + 1} isn't a header line (expected one of ${HEADER_KEYS.join(", ")} followed by a colon): ${line.trim()}`,
      );
    }
    fields.set(key, m[2]!.trim());
  }
  const missing = ["company", "title", "url"].filter((k) => !fields.get(k));
  if (missing.length) throw new Error(`The header is missing: ${missing.join(", ")}`);
  const url = fields.get("url")!;
  if (!/^https?:\/\//i.test(url)) throw new Error(`url must start with http:// or https://: ${url}`);
  const posted = fields.get("posted");
  const postedAt = posted ? toIsoDate(posted) : null;
  if (posted && !postedAt) throw new Error(`posted isn't a date: ${posted}`);
  return {
    company: fields.get("company")!,
    title: fields.get("title")!,
    applyUrl: url,
    location: splitLocations(fields.get("location")),
    postedAt,
    description: lines.slice(i).join("\n").trim(),
  };
}

/** A pasted posting as the pipeline stores it. */
export function manualPosting(input: ManualInput): SourcedPosting {
  const location = input.location;
  const description = input.description;
  const posting: NormalizedPosting = {
    id: postingId(input.company, input.title, location),
    source: MANUAL_SOURCE,
    sourceUrl: input.applyUrl,
    applyUrl: input.applyUrl,
    company: input.company.trim(),
    title: input.title.trim(),
    location,
    remote: location.some((l) => /remote/i.test(l)) ? true : null,
    postedAt: input.postedAt,
    descriptionText: description,
    ats: detectAts(input.applyUrl),
    pay: payFromText(description),
    raw: { manual: true, pastedChars: description.length },
  };
  return { posting, hints: { earlyCareer: true } };
}

/** "acme-robotics" → "Acme Robotics": the fallback company name for boards that don't state one. */
export function companyFromSlug(slug: string): string {
  return slug
    .split(/[-_]+/)
    .filter(Boolean)
    .map((w) => w[0]!.toUpperCase() + w.slice(1))
    .join(" ");
}

export type FetchedManual = { sourced: SourcedPosting; ref: AtsJobRef; companyGuessed: boolean };

/**
 * Fetch one job from its public Greenhouse, Lever, or Ashby link and
 * normalize it like the board fetchers do, with source `manual`. Greenhouse
 * states the company name; Lever and Ashby don't, so without `company` the
 * board slug is used and `companyGuessed` is true.
 */
export async function fetchManualJob(http: HttpClient, url: string, company?: string): Promise<FetchedManual> {
  const ref = parseAtsJobUrl(url);
  if (!ref) {
    throw new Error(
      `${url} isn't a Greenhouse, Lever, or Ashby job link. Paste the posting into a file instead: pnpm run pipeline add --file <path>`,
    );
  }
  const notFound = () => new Error(`${url}: the job no longer exists on its board (404)`);
  const base = { tracks: [] as Track[] };
  let parsed: SourcedPosting | undefined;
  let companyGuessed = false;
  try {
    switch (ref.ats) {
      case "greenhouse": {
        const job = greenhouseJobSchema.parse(
          await http.getJson(`https://boards-api.greenhouse.io/v1/boards/${encodeURIComponent(ref.token)}/jobs/${ref.jobId}`),
        );
        const name = company ?? job.company_name;
        companyGuessed = !name;
        parsed = parseGreenhouse({ jobs: [job] }, { ...base, name: name ?? companyFromSlug(ref.token), ats: "greenhouse", token: ref.token })[0];
        break;
      }
      case "lever": {
        const host = ref.eu ? "api.eu.lever.co" : "api.lever.co";
        const job = leverPostingSchema.parse(await http.getJson(`https://${host}/v0/postings/${encodeURIComponent(ref.company)}/${ref.jobId}`));
        companyGuessed = !company;
        parsed = parseLever([job], { ...base, name: company ?? companyFromSlug(ref.company), ats: "lever", token: ref.company, region: ref.eu ? "eu" : undefined })[0];
        break;
      }
      case "ashby": {
        const board = ashbyResponseSchema.parse(await http.getJson(ashbyUrl(ref.org)));
        const job = board.jobs.find((j) => j.id.toLowerCase() === ref.jobId.toLowerCase());
        if (!job) throw notFound();
        companyGuessed = !company;
        parsed = parseAshby({ jobs: [job] }, { ...base, name: company ?? companyFromSlug(ref.org), ats: "ashby", token: ref.org })[0];
        break;
      }
    }
  } catch (err) {
    if (err instanceof HttpError && err.status === 404) throw notFound();
    throw err;
  }
  if (!parsed) throw notFound();
  const posting: NormalizedPosting = { ...parsed.posting, source: MANUAL_SOURCE, sourceUrl: url };
  return { sourced: { posting, hints: { ...parsed.hints, earlyCareer: true } }, ref, companyGuessed };
}
