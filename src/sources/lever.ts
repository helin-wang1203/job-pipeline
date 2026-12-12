import { z } from "zod";
import type { WatchlistEntry } from "../config.js";
import type { HttpClient } from "../http.js";
import { payFromText, structuredPay } from "../pay.js";
import { htmlToText, postingId, toIsoDate } from "../text.js";
import type { Pay, SourcedPosting } from "../types.js";
import { splitLocations } from "./greenhouse.js";

// Verified against live boards on 2026-10-18. Only fields we use are required.
export const leverPostingSchema = z.looseObject({
  id: z.string(),
  text: z.string(),
  hostedUrl: z.string(),
  applyUrl: z.string().optional(),
  createdAt: z.number().optional(),
  workplaceType: z.string().optional(),
  categories: z
    .looseObject({
      location: z.string().optional(),
      allLocations: z.array(z.string()).optional(),
      commitment: z.string().optional(),
    })
    .optional(),
  descriptionPlain: z.string().optional(),
  lists: z.array(z.object({ text: z.string(), content: z.string() })).optional(),
  additionalPlain: z.string().optional(),
  // Verified live 2026-10-21 (Zoox, Lumafield): { min, max, currency: "USD", interval: "per-year-salary" }.
  salaryRange: z
    .looseObject({ min: z.number().nullish(), max: z.number().nullish(), currency: z.string().nullish(), interval: z.string().nullish() })
    .nullish(),
});
export const leverResponseSchema = z.array(leverPostingSchema);

/** Lever splits a posting into an intro, titled lists, and a closing section. */
export function leverDescription(job: z.infer<typeof leverPostingSchema>): string {
  return [
    job.descriptionPlain ?? "",
    ...(job.lists ?? []).map((l) => `${l.text}\n${htmlToText(l.content)}`),
    job.additionalPlain ?? "",
  ]
    .filter(Boolean)
    .join("\n")
    .trim();
}

/** The structured salary range when there is one, else whatever the description states. */
export function leverPay(job: z.infer<typeof leverPostingSchema>): Pay | null {
  const r = job.salaryRange;
  return (r && structuredPay(r.min, r.max, r.interval ?? "", r.currency)) || payFromText(leverDescription(job));
}

export function leverUrl(token: string, region?: "eu"): string {
  const host = region === "eu" ? "api.eu.lever.co" : "api.lever.co";
  return `https://${host}/v0/postings/${encodeURIComponent(token)}?mode=json`;
}

function remoteFromWorkplace(workplaceType: string | undefined): boolean | null {
  if (workplaceType === "remote") return true;
  if (workplaceType === "onsite" || workplaceType === "hybrid") return false;
  return null;
}

export function parseLever(payload: unknown, entry: WatchlistEntry): SourcedPosting[] {
  return leverResponseSchema.parse(payload).map((job) => {
    const cats = job.categories ?? {};
    const location = cats.allLocations?.length
      ? cats.allLocations.flatMap(splitLocations)
      : splitLocations(cats.location);
    return {
      posting: {
        id: postingId(entry.name, job.text, location),
        source: "lever",
        sourceUrl: leverUrl(entry.token, entry.region),
        applyUrl: job.applyUrl ?? job.hostedUrl,
        company: entry.name,
        title: job.text.trim(),
        location,
        remote: remoteFromWorkplace(job.workplaceType),
        postedAt: toIsoDate(job.createdAt),
        descriptionText: leverDescription(job),
        ats: "lever",
        pay: leverPay(job),
        raw: job,
      },
      hints: { tracks: entry.tracks, size: entry.size, internship: /intern/i.test(cats.commitment ?? "") || undefined },
    };
  });
}

export async function fetchLever(http: HttpClient, entry: WatchlistEntry): Promise<SourcedPosting[]> {
  return parseLever(await http.getJson(leverUrl(entry.token, entry.region)), entry);
}
