import { z } from "zod";
import type { SourcesConfig } from "../config.js";
import type { HttpClient } from "../http.js";
import { detectAts, postingId, toIsoDate } from "../text.js";
import type { Flag, SourcedPosting } from "../types.js";

// Verified 2026-10-18 against .github/scripts/listings.json on the dev branch.
// The file is a flat array; there are no descriptions, only metadata.
const listingSchema = z.looseObject({
  id: z.string(),
  company_name: z.string(),
  title: z.string(),
  url: z.string(),
  category: z.string().nullable().optional(),
  locations: z.array(z.string()).default([]),
  active: z.boolean(),
  is_visible: z.boolean().default(true),
  date_posted: z.number().nullable().optional(), // unix seconds
  sponsorship: z.string().nullable().optional(),
  degrees: z.array(z.string()).optional(),
});
export const simplifyResponseSchema = z.array(listingSchema);

export const SIMPLIFY_SOURCE = "simplify-newgrad";

export function parseSimplify(payload: unknown, cfg: SourcesConfig["simplify_newgrad"]): SourcedPosting[] {
  const out: SourcedPosting[] = [];
  for (const item of simplifyResponseSchema.parse(payload)) {
    if (!item.active || !item.is_visible) continue;
    const trustedTracks = cfg.category_tracks[item.category ?? ""];
    if (!trustedTracks) continue;

    const flags: Flag[] = [];
    if (item.sponsorship && cfg.citizenship_sponsorship_values.includes(item.sponsorship)) flags.push("citizenship");
    if (item.degrees?.length === 1 && item.degrees[0] === "PhD") flags.push("phd");

    const location = item.locations.map((l) => l.trim()).filter(Boolean);
    out.push({
      posting: {
        id: postingId(item.company_name, item.title, location),
        source: SIMPLIFY_SOURCE,
        sourceUrl: cfg.repo_url,
        applyUrl: item.url,
        company: item.company_name.trim(),
        title: item.title.trim(),
        location,
        remote: location.some((l) => /remote/i.test(l)) ? true : null,
        postedAt: toIsoDate(item.date_posted ? item.date_posted * 1000 : null),
        descriptionText: "",
        pay: null,
        ats: detectAts(item.url),
        raw: item,
      },
      hints: { trustedTracks, earlyCareer: true, flags },
    });
  }
  return out;
}

export async function fetchSimplify(http: HttpClient, cfg: SourcesConfig["simplify_newgrad"]): Promise<SourcedPosting[]> {
  return parseSimplify(await http.getJson(cfg.listings_url), cfg);
}
