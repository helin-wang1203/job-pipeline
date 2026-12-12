import { z } from "zod";
import type { WatchlistEntry } from "../config.js";
import type { HttpClient } from "../http.js";
import { payFromText, structuredPay } from "../pay.js";
import { htmlToText, postingId, toIsoDate } from "../text.js";
import type { Pay, SourcedPosting } from "../types.js";

// Verified against live boards on 2026-10-18. Only fields we use are required.
const jobSchema = z.looseObject({
  id: z.string(),
  title: z.string(),
  location: z.string().nullable().optional(),
  secondaryLocations: z.array(z.looseObject({ location: z.string() })).optional(),
  isRemote: z.boolean().nullable().optional(),
  isListed: z.boolean().optional(),
  employmentType: z.string().nullable().optional(),
  publishedAt: z.string().nullable().optional(),
  jobUrl: z.string(),
  applyUrl: z.string().optional(),
  descriptionPlain: z.string().nullable().optional(),
  descriptionHtml: z.string().nullable().optional(),
  // Present with includeCompensation=true. Verified live 2026-10-21.
  compensation: z
    .looseObject({
      summaryComponents: z
        .array(
          z.looseObject({
            compensationType: z.string(),
            interval: z.string().nullish(),
            currencyCode: z.string().nullish(),
            minValue: z.number().nullish(),
            maxValue: z.number().nullish(),
          }),
        )
        .optional(),
    })
    .nullish(),
});
export const ashbyResponseSchema = z.looseObject({ jobs: z.array(jobSchema) });

export function ashbyDescription(job: z.infer<typeof jobSchema>): string {
  return job.descriptionPlain?.trim() || htmlToText(job.descriptionHtml ?? "");
}

/** The salary component of Ashby's compensation summary, else whatever the description states. */
export function ashbyPay(job: z.infer<typeof jobSchema>): Pay | null {
  const salary = job.compensation?.summaryComponents?.find((c) => c.compensationType === "Salary");
  const structured = salary && structuredPay(salary.minValue, salary.maxValue, salary.interval ?? "", salary.currencyCode);
  return structured || payFromText(ashbyDescription(job));
}

export function ashbyUrl(token: string): string {
  return `https://api.ashbyhq.com/posting-api/job-board/${encodeURIComponent(token)}?includeCompensation=true`;
}

export function parseAshby(payload: unknown, entry: WatchlistEntry): SourcedPosting[] {
  const data = ashbyResponseSchema.parse(payload);
  return data.jobs
    .filter((job) => job.isListed !== false)
    .map((job) => {
      const location = [job.location, ...(job.secondaryLocations ?? []).map((l) => l.location)].filter(
        (l): l is string => Boolean(l),
      );
      return {
        posting: {
          id: postingId(entry.name, job.title, location),
          source: "ashby",
          sourceUrl: ashbyUrl(entry.token),
          applyUrl: job.applyUrl ?? job.jobUrl,
          company: entry.name,
          title: job.title.trim(),
          location,
          remote: job.isRemote ?? null,
          postedAt: toIsoDate(job.publishedAt),
          descriptionText: ashbyDescription(job),
          ats: "ashby",
          pay: ashbyPay(job),
          raw: job,
        },
        hints: { tracks: entry.tracks, size: entry.size, internship: job.employmentType === "Intern" || undefined },
      };
    });
}

export async function fetchAshby(http: HttpClient, entry: WatchlistEntry): Promise<SourcedPosting[]> {
  return parseAshby(await http.getJson(ashbyUrl(entry.token)), entry);
}
