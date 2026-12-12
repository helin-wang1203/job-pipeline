import { trackIds, type TracksConfig } from "../config.js";
import type { DigestRow, RunRow } from "../db/store.js";
import { formatPay } from "../pay.js";
import { applyLinkKind, normalizeCompany } from "../text.js";
import type { Flag, SourceError } from "../types.js";

const FLAG_BADGES: Record<Flag, string> = { phd: "PhD", citizenship: "Citizenship", clearance: "Clearance" };

export type Digest = {
  subject: string;
  markdown: string;
  html: string;
  postingIds: string[];
  errors: SourceError[];
};

/** Fit at or above this counts as a strong match in the subject line. */
const STRONG_FIT = 70;

export function isCrossover(row: DigestRow): boolean {
  return row.crossover || Boolean(row.score?.crossover);
}

export function badges(row: DigestRow): string[] {
  const out: string[] = [];
  if (row.score) out.push(`Fit ${row.score.fit}`);
  if (isCrossover(row)) out.push("Crossover");
  if (row.companySize === "startup") out.push("Startup");
  out.push(...row.flags.map((f) => FLAG_BADGES[f]));
  if (row.ats === "workday") out.push("Manual (Workday)");
  const link = applyLinkKind(row.applyUrl);
  if (link === "careers") out.push("Careers page");
  if (link === "hn-post") out.push("No apply link");
  if (row.score && !row.hasDescription) out.push("Title only");
  return out;
}

function byPostedDesc(a: DigestRow, b: DigestRow): number {
  if (a.postedAt === b.postedAt) return a.company.localeCompare(b.company);
  if (!a.postedAt) return 1;
  if (!b.postedAt) return -1;
  return b.postedAt.localeCompare(a.postedAt);
}

/** Scored roles by fit, then unscored roles by ranker score and similarity to the bank, then newest first. */
function byRank(a: DigestRow, b: DigestRow): number {
  if (Boolean(a.score) !== Boolean(b.score)) return a.score ? -1 : 1;
  if (a.score && b.score && a.score.fit !== b.score.fit) return b.score.fit - a.score.fit;
  if ((a.rankScore ?? null) !== (b.rankScore ?? null)) return (b.rankScore ?? -Infinity) - (a.rankScore ?? -Infinity);
  if ((a.similarity ?? null) !== (b.similarity ?? null)) return (b.similarity ?? -Infinity) - (a.similarity ?? -Infinity);
  return byPostedDesc(a, b);
}

/** One short line of what the bank covers and what it doesn't. */
function scoreLine(row: DigestRow): string | null {
  if (!row.score) return null;
  const parts: string[] = [];
  if (row.score.met.length) parts.push(`met: ${row.score.met.slice(0, 3).join("; ")}`);
  if (row.score.missing.length) parts.push(`missing: ${row.score.missing.slice(0, 3).join("; ")}`);
  return parts.length ? parts.join(" · ") : null;
}

function locationText(row: DigestRow): string {
  const locs = row.locations.length ? row.locations : row.remote ? ["Remote"] : ["Location n/a"];
  return locs.length > 3 ? `${locs.slice(0, 3).join("; ")} +${locs.length - 3} more` : locs.join("; ");
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

function escapeMd(s: string): string {
  return s.replace(/([\\`*_[\]|<>])/g, "\\$1");
}

type Section = { title: string; rows: DigestRow[] };

/**
 * One line per role: the same company + title in several locations is stored
 * as separate postings (the id includes location) but reads as one role.
 */
export function collapseRoles(rows: DigestRow[]): DigestRow[] {
  const byRole = new Map<string, DigestRow>();
  for (const r of [...rows].sort(byPostedDesc)) {
    const key = `${normalizeCompany(r.company)}\u0000${r.title.toLowerCase().replace(/\s+/g, " ").trim()}`;
    const seen = byRole.get(key);
    if (!seen) {
      byRole.set(key, { ...r, locations: [...r.locations] });
      continue;
    }
    seen.locations = [...new Set([...seen.locations, ...r.locations])];
    seen.flags = [...new Set([...seen.flags, ...r.flags])];
    seen.crossover ||= r.crossover;
    seen.sources = [...new Set([...seen.sources, ...r.sources])];
    if (r.score && (!seen.score || r.score.fit > seen.score.fit)) {
      seen.score = r.score;
      seen.hasDescription = r.hasDescription;
    }
    if (r.similarity !== null && (seen.similarity === null || r.similarity > seen.similarity)) seen.similarity = r.similarity;
    if (r.rankScore !== null && (seen.rankScore === null || r.rankScore > seen.rankScore)) seen.rankScore = r.rankScore;
    seen.pay ??= r.pay;
  }
  return [...byRole.values()];
}

export function buildDigest(opts: {
  rows: DigestRow[];
  runs: RunRow[];
  tracks: TracksConfig;
  date: Date;
  /** Short notices shown under the intro, e.g. a new label batch. */
  notes?: string[];
}): Digest {
  const { runs, tracks, date } = opts;
  const roles = collapseRoles(opts.rows);
  const day = date.toISOString().slice(0, 10);
  const sections: Section[] = trackIds(tracks).map((t) => ({
    title: tracks.tracks[t]?.label ?? t,
    rows: roles.filter((r) => (r.score?.track ?? r.track) === t).sort(byRank),
  })).filter((s) => s.rows.length > 0);
  const errors = runs.flatMap((r) => r.errors);
  const crossover = roles.filter(isCrossover).length;
  const scored = roles.filter((r) => r.score).length;
  const strong = roles.filter((r) => (r.score?.fit ?? 0) >= STRONG_FIT).length;
  const n = roles.length;
  let intro = `${n} new role${n === 1 ? "" : "s"} since the last digest`;
  intro += scored ? ` (${scored} scored; ${strong} at fit ${STRONG_FIT}+).` : ".";
  if (runs.some((r) => r.counts.budgetExhausted)) {
    intro += " The monthly LLM budget was reached, so some roles are unscored and ranked by similarity to your experience bank.";
  }

  const highlights = [strong ? `${strong} strong` : "", crossover ? `${crossover} crossover` : ""].filter(Boolean);
  const subject =
    `Job digest ${day}: ${n} new` +
    (highlights.length ? ` (${highlights.join(", ")})` : "") +
    (errors.length ? ` — ${errors.length} source error${errors.length > 1 ? "s" : ""}` : "");

  const notes = opts.notes ?? [];
  const md: string[] = [`# Job digest — ${day}`, "", intro, "", ...notes.flatMap((n) => [`> ${escapeMd(n)}`, ""])];
  const html: string[] = [
    `<h1 style="font-size:20px">Job digest — ${day}</h1>`,
    `<p>${intro}</p>`,
    ...notes.map((n) => `<p style="background:#f4f4f4;padding:6px 8px">${escapeHtml(n)}</p>`),
  ];

  for (const s of sections) {
    md.push(`## ${s.title} (${s.rows.length})`, "");
    html.push(`<h2 style="font-size:16px;margin-top:20px">${escapeHtml(s.title)} (${s.rows.length})</h2><ul>`);
    for (const r of s.rows) {
      const b = badges(r);
      const posted = (r.pay ? ` · ${formatPay(r.pay)}` : "") + (r.postedAt ? ` · posted ${r.postedAt.slice(0, 10)}` : "");
      md.push(
        `- **${escapeMd(r.company)}** — ${escapeMd(r.title)} · ${escapeMd(locationText(r))}${posted}` +
          `${b.length ? ` · ${b.map((x) => `\`${x}\``).join(" ")}` : ""} · [apply](${r.applyUrl})`,
      );
      const line = scoreLine(r);
      if (line) md.push(`  - ${escapeMd(line)}`);
      html.push(
        `<li style="margin-bottom:6px"><b>${escapeHtml(r.company)}</b> — <a href="${escapeHtml(r.applyUrl)}">${escapeHtml(r.title)}</a>` +
          ` <span style="color:#666">· ${escapeHtml(locationText(r))}${posted}</span>` +
          b.map((x) => ` <span style="background:#eef;border-radius:3px;padding:0 4px;font-size:12px">${escapeHtml(x)}</span>`).join("") +
          (scoreLine(r) ? `<br><span style="color:#666;font-size:12px">${escapeHtml(scoreLine(r)!)}</span>` : "") +
          `</li>`,
      );
    }
    md.push("");
    html.push("</ul>");
  }

  if (errors.length) {
    md.push("## Source errors", "", "These sources failed; their postings may be missing from this digest.", "");
    html.push(`<h2 style="font-size:16px;color:#a00">Source errors</h2><ul>`);
    for (const e of errors) {
      md.push(`- ${e.source} · ${escapeMd(e.target)}: ${escapeMd(e.message)}`);
      html.push(`<li>${escapeHtml(e.source)} · ${escapeHtml(e.target)}: ${escapeHtml(e.message)}</li>`);
    }
    md.push("");
    html.push("</ul>");
  }

  return {
    subject,
    markdown: md.join("\n"),
    html: `<div style="font-family:system-ui,sans-serif;font-size:14px;max-width:760px">${html.join("\n")}</div>`,
    postingIds: opts.rows.map((r) => r.id),
    errors,
  };
}
