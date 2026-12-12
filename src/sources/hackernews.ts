import { decode } from "html-entities";
import { z } from "zod";
import type { SourcesConfig } from "../config.js";
import { PatternSet, compilePattern } from "../filter/patterns.js";
import type { HttpClient } from "../http.js";
import { payFromText } from "../pay.js";
import { detectAts, htmlToText, postingId, toIsoDate } from "../text.js";
import type { SourcedPosting } from "../types.js";

export const HN_SOURCE = "hn-whoishiring";
type HnConfig = SourcesConfig["hn_whoishiring"];

// Verified 2026-10-18 against hn.algolia.com/api/v1. Only fields we use are required.
export const hnSearchSchema = z.looseObject({
  hits: z.array(z.looseObject({ objectID: z.string(), title: z.string().nullable(), created_at: z.string() })),
});
export const hnThreadSchema = z.looseObject({
  id: z.number(),
  title: z.string().nullable().optional(),
  children: z.array(
    z.looseObject({
      id: z.number(),
      author: z.string().nullable(), // null when deleted
      text: z.string().nullable(), // null when deleted
      created_at: z.string(),
    }),
  ),
});

const hnItemUrl = (id: number | string) => `https://news.ycombinator.com/item?id=${id}`;

type Matchers = {
  role: PatternSet;
  location: PatternSet;
  salary: RegExp;
  employment: PatternSet;
  internship: PatternSet;
  applyLink: RegExp;
};

function matchers(cfg: HnConfig): Matchers {
  return {
    role: new PatternSet(cfg.role_keywords),
    location: new PatternSet(cfg.location_keywords),
    salary: compilePattern(cfg.salary_pattern),
    employment: new PatternSet(cfg.employment_keywords),
    internship: new PatternSet(cfg.internship_keywords),
    applyLink: compilePattern(cfg.apply_link_pattern),
  };
}

const LINK_SEGMENT = /^(?:https?:\/\/|www\.)\S+$|^[\w-]+(?:\.[\w-]+)+(?:\/\S*)?$/i;

/** Split on `separator` only outside parentheses, keeping each separator for re-joining. */
function splitTopLevel(text: string, separator: RegExp): { part: string; sep: string }[] {
  const out: { part: string; sep: string }[] = [];
  let depth = 0;
  let start = 0;
  let sep = "";
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (ch === "(") depth++;
    else if (ch === ")") depth = Math.max(0, depth - 1);
    else if (depth === 0) {
      const m = separator.exec(text.slice(i));
      if (m && m.index === 0) {
        out.push({ part: text.slice(start, i).trim(), sep });
        sep = m[0];
        i += m[0].length - 1;
        start = i + 1;
      }
    }
  }
  out.push({ part: text.slice(start).trim(), sep });
  return out.filter((p) => p.part);
}

/**
 * "Senior SWE, R&D Engineer" -> two roles. A fragment with no role keyword is
 * glued back on ("Software Engineer, Backend" stays one role; a leading
 * "Senior/Lead Platform & DevOps Engineer" stays whole).
 */
export function splitRoles(segment: string, role: PatternSet): string[] {
  const roles: string[] = [];
  let pending = "";
  for (const { part, sep } of splitTopLevel(segment, /^\s*(?:,|;|\s&\s|\sand\s|\s\+\s)\s*/i)) {
    if (role.firstMatch(part)) {
      roles.push(pending ? `${pending}${sep}${part}` : part);
      pending = "";
    } else if (roles.length && !pending) {
      roles[roles.length - 1] += `${sep}${part}`;
    } else {
      pending = pending ? `${pending}${sep}${part}` : part;
    }
  }
  if (pending) roles.push(pending);
  return roles.map((r) => r.replace(/\s+/g, " ").trim());
}

export type ParsedHeader = {
  company: string;
  roles: string[];
  locations: string[];
  remote: boolean | null;
  internship: boolean;
};

/** Parse a "Company | Role(s) | Location | REMOTE | $ | link" header. Returns null if it isn't one. */
export function parseHeader(header: string, cfg: HnConfig, m: Matchers = matchers(cfg)): ParsedHeader | null {
  const separator = header.includes("|") ? /\s*\|\s*/ : /\s+[—–]\s+/;
  const segments = header
    .split(separator)
    .map((s) => s.trim())
    .filter(Boolean);
  if (segments.length < 2) return null;

  const [first, ...rest] = segments as [string, ...string[]];
  const locations: string[] = [];
  // Parentheticals in the company segment are tags ("(YC S24)", "(Series B)") or locations ("(Remote US)").
  for (const [, inner] of first.matchAll(/\(([^)]*)\)/g)) if (inner && m.location.firstMatch(inner)) locations.push(inner.trim());
  const company = first
    .replace(/\([^)]*\)/g, " ")
    .replace(/\bhttps?:\/\/\S+|\bwww\.\S+/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!company) return null;

  const roleSegments: string[] = [];
  const other: string[] = [];
  let internship = false;
  for (const rawSeg of rest) {
    if (LINK_SEGMENT.test(rawSeg)) continue;
    const seg = rawSeg.replace(/\bhttps?:\/\/\S+/gi, " ").replace(/\s+/g, " ").trim();
    if (!seg) continue;
    if (m.role.firstMatch(seg)) roleSegments.push(seg);
    // Salary before location: "$150K - 180K a year 1099 for US" mentions a country but isn't a location.
    else if (m.salary.test(seg)) continue;
    else if (m.location.firstMatch(seg)) locations.push(seg);
    else if (m.employment.firstMatch(seg)) internship ||= m.internship.firstMatch(seg) !== null;
    else other.push(seg);
  }
  // No segment named a role: take the first unclassified one ("C++ Systems, Infrastructure").
  if (!roleSegments.length && other.length) roleSegments.push(other[0]!);
  if (!roleSegments.length) return null;

  const all = segments.join(" ");
  const remote = /\bremote\b/i.test(all) ? true : /\b(?:onsite|on-site|on site|in[- ]office)\b/i.test(all) ? false : null;
  return { company, roles: roleSegments.flatMap((s) => splitRoles(s, m.role)), locations, remote, internship };
}

function links(html: string): string[] {
  return [...html.matchAll(/href="([^"]+)"/g)]
    .map((x) => decode(x[1]!))
    .filter((u) => /^https?:\/\//i.test(u) && !/news\.ycombinator\.com/i.test(u));
}

export function parseHnThread(payload: unknown, cfg: HnConfig): SourcedPosting[] {
  const thread = hnThreadSchema.parse(payload);
  const m = matchers(cfg);
  const out: SourcedPosting[] = [];
  for (const comment of thread.children) {
    if (!comment.text || !comment.author) continue;
    // The header ends at the first paragraph break; some posters use a bare newline.
    const headerHtml = comment.text.split(/<p>|\n/i)[0]!;
    const header = parseHeader(htmlToText(headerHtml).replace(/\n/g, " "), cfg, m);
    if (!header) continue;

    const hrefs = links(comment.text);
    const permalink = hnItemUrl(comment.id);
    const applyUrl = hrefs.find((u) => m.applyLink.test(u)) ?? hrefs[0] ?? permalink;
    const descriptionText = htmlToText(comment.text);
    for (const title of header.roles) {
      out.push({
        posting: {
          id: postingId(header.company, title, header.locations),
          source: HN_SOURCE,
          sourceUrl: permalink,
          applyUrl,
          company: header.company,
          title,
          location: header.locations,
          remote: header.remote,
          postedAt: toIsoDate(comment.created_at),
          descriptionText,
          ats: detectAts(applyUrl),
          // Shared by every role in the post: the first range stated.
          pay: payFromText(descriptionText),
          raw: { id: comment.id, author: comment.author, threadId: thread.id, text: comment.text },
        },
        hints: {
          size: cfg.size,
          internship: header.internship || undefined,
          // Several roles from one post share a link; don't merge them by URL.
          sharedApplyUrl: true,
        },
      });
    }
  }
  return out;
}

/** The ids of the latest `months` "Who is hiring?" threads, newest first. */
export function parseHnSearch(payload: unknown, cfg: HnConfig): string[] {
  const title = compilePattern(cfg.thread_title_pattern);
  return hnSearchSchema
    .parse(payload)
    .hits.filter((h) => h.title && title.test(h.title))
    .sort((a, b) => b.created_at.localeCompare(a.created_at))
    .slice(0, cfg.months)
    .map((h) => h.objectID);
}

export async function fetchHn(http: HttpClient, cfg: HnConfig): Promise<SourcedPosting[]> {
  const ids = parseHnSearch(await http.getJson(cfg.search_url), cfg);
  const out: SourcedPosting[] = [];
  for (const id of ids) out.push(...parseHnThread(await http.getJson(cfg.item_url.replace("{id}", id)), cfg));
  return out;
}
