import { z } from "zod";
import type { WatchlistEntry } from "../config.js";
import type { HttpClient } from "../http.js";
import { payFromText } from "../pay.js";
import { htmlToText, postingId, toIsoDate } from "../text.js";
import type { SourcedPosting } from "../types.js";

// Verified against live boards on 2026-10-18. Only fields we use are required.
export const greenhouseJobSchema = z.looseObject({
  id: z.number(),
  title: z.string(),
  absolute_url: z.string(),
  location: z.object({ name: z.string().nullable() }).nullable().optional(),
  first_published: z.string().nullable().optional(),
  updated_at: z.string().nullable().optional(),
  content: z.string().nullable().optional(),
  company_name: z.string().optional(),
});
export const greenhouseResponseSchema = z.looseObject({ jobs: z.array(greenhouseJobSchema) });

export function greenhouseUrl(token: string): string {
  return `https://boards-api.greenhouse.io/v1/boards/${encodeURIComponent(token)}/jobs?content=true`;
}

export function splitLocations(raw: string | null | undefined): string[] {
  if (!raw) return [];
  // Case-sensitive " or " so the state abbreviation in "Portland, OR" survives.
  return raw
    .split(/\s*[;|]\s*|\s+or\s+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

export function parseGreenhouse(payload: unknown, entry: WatchlistEntry): SourcedPosting[] {
  const data = greenhouseResponseSchema.parse(payload);
  return data.jobs.map((job) => {
    const location = splitLocations(job.location?.name);
    const descriptionText = htmlToText(job.content ?? "");
    return {
      posting: {
        id: postingId(entry.name, job.title, location),
        source: "greenhouse",
        sourceUrl: greenhouseUrl(entry.token),
        applyUrl: job.absolute_url,
        company: entry.name,
        title: job.title.trim(),
        location,
        remote: location.some((l) => /remote/i.test(l)) ? true : null,
        postedAt: toIsoDate(job.first_published ?? job.updated_at),
        descriptionText,
        ats: "greenhouse",
        pay: payFromText(descriptionText),
        raw: job,
      },
      hints: { tracks: entry.tracks, size: entry.size },
    };
  });
}

export async function fetchGreenhouse(http: HttpClient, entry: WatchlistEntry): Promise<SourcedPosting[]> {
  return parseGreenhouse(await http.getJson(greenhouseUrl(entry.token)), entry);
}
