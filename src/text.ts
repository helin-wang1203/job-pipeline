import { createHash } from "node:crypto";
import { decode } from "html-entities";
import type { Ats } from "./types.js";

const BLOCK_TAGS = /<\/?(?:p|div|br|li|ul|ol|h[1-6]|tr|table|section|article)\b[^>]*>/gi;

/** Convert an HTML fragment (possibly entity-escaped, as Greenhouse sends it) to plain text. */
export function htmlToText(html: string): string {
  let s = html;
  // Greenhouse double-escapes: the markup itself arrives as &lt;p&gt;...
  if (/&lt;\/?[a-z]/i.test(s)) s = decode(s);
  s = s
    .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, " ")
    .replace(BLOCK_TAGS, "\n")
    .replace(/<[^>]+>/g, " ");
  s = decode(s).replace(/ /g, " ");
  return s
    .split("\n")
    .map((line) => line.replace(/[ \t]+/g, " ").trim())
    .filter(Boolean)
    .join("\n");
}

function normalize(s: string): string {
  return s
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

export function normalizeCompany(company: string): string {
  return normalize(company)
    .replace(/\b(inc|llc|ltd|corp|corporation|co|company|gmbh|plc)\b/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

export function postingId(company: string, title: string, location: string[]): string {
  const loc = location.map(normalize).sort().join("|");
  return createHash("sha256")
    .update([normalizeCompany(company), normalize(title), loc].join("\u0000"))
    .digest("hex");
}

/** Strip tracking params and trailing slashes so the same apply link compares equal across sources. */
export function normalizeUrl(url: string): string {
  try {
    const u = new URL(url);
    for (const key of [...u.searchParams.keys()]) {
      if (/^(utm_|ref$|source$|gh_src$|lever-source)/i.test(key)) u.searchParams.delete(key);
    }
    u.hash = "";
    return `${u.host.toLowerCase()}${u.pathname.replace(/\/+$/, "")}${u.search}`;
  } catch {
    return url.trim();
  }
}

export function detectAts(url: string): Ats {
  const host = (() => {
    try {
      return new URL(url).host.toLowerCase();
    } catch {
      return "";
    }
  })();
  if (host.includes("greenhouse.io") || /[?&]gh_jid=/.test(url)) return "greenhouse";
  if (host.endsWith("lever.co")) return "lever";
  if (host.endsWith("ashbyhq.com")) return "ashby";
  if (host.includes("myworkdayjobs.com") || host.includes("workday")) return "workday";
  return "other";
}

/**
 * Whether an apply link points at one job, a general careers page, or (for
 * Hacker News posts with no link) the post itself. A guess from the URL:
 * a job id in the query (gh_jid, ashby_jid) or the path (".../8633354002",
 * ".../2E183FDDB9/apply"), or a path that doesn't end in a generic word
 * ("careers", "jobs", "open-roles", ...), counts as a job.
 */
export function applyLinkKind(url: string): "job" | "careers" | "hn-post" {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return "careers";
  }
  const host = u.host.toLowerCase().replace(/^www\./, "");
  if (host === "news.ycombinator.com") return "hn-post";
  if ([...u.searchParams.keys()].some((k) => /_jid$/i.test(k))) return "job";
  const parts = u.pathname.split("/").filter(Boolean);
  if (parts.length === 0) return "careers"; // a homepage
  // A whole ATS board rather than one job on it.
  if (parts.length === 1 && /^(?:jobs\.ashbyhq\.com|jobs\.(?:eu\.)?lever\.co|(?:job-boards(?:\.eu)?|boards)\.greenhouse\.io)$/.test(host)) return "careers";
  if (host === "linkedin.com" && parts[0] === "company") return "careers";
  if (parts.some((p) => /\d{3,}/.test(p) || /^(?=.*\d)[0-9a-f-]{8,}$/i.test(p))) return "job";
  const last = parts.at(-1)!.toLowerCase().replace(/\.html?$/, "");
  return /^(?:careers?|jobs?|join(?:-us)?|work-with-us|hiring|open-(?:roles|positions)|openings|positions|apply)$/.test(last) ? "careers" : "job";
}

export function toIsoDate(value: string | number | null | undefined): string | null {
  if (value === null || value === undefined || value === "") return null;
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}
