import type { TailoringConfig } from "../config.js";
import type { Bank } from "../scoring/bank.js";
import type { Issue, IssueAt } from "./schemas.js";
import type { TailorOutput, Templates } from "./types.js";
import type { Track } from "../types.js";

/** Pseudo source id for the bank's skills section, citable from prose. */
export const SKILLS_SOURCE = "skills";

type BulletInfo = { entryId: string; text: string; source: string; nda: boolean };
type EntryInfo = { kind: "experience" | "project"; source: string; nda: boolean; bulletIds: Set<string> };

/** Everything citable in the bank, with the text a claim citing it may draw on. */
export class BankIndex {
  readonly bullets = new Map<string, BulletInfo>();
  readonly entries = new Map<string, EntryInfo>();
  /** Education ids, publication ids, and skills, citable from prose only. */
  readonly other = new Map<string, string>();

  constructor(readonly bank: Bank) {
    const add = (kind: EntryInfo["kind"], id: string, header: string, nda: boolean, bullets: Bank["experience"][number]["bullets"]) => {
      const texts = bullets.map((b) => [b.text, ...b.skills, ...b.metrics].join("\n"));
      this.entries.set(id, { kind, source: [header, ...texts].join("\n"), nda, bulletIds: new Set(bullets.map((b) => b.id)) });
      bullets.forEach((b, i) => this.bullets.set(b.id, { entryId: id, text: b.text, source: `${header}\n${texts[i]}`, nda }));
    };
    for (const e of bank.experience) add("experience", e.id, [e.role, e.org, e.dates, e.location ?? ""].join("\n"), e.nda, e.bullets);
    for (const p of bank.projects) add("project", p.id, [p.name, p.dates ?? ""].join("\n"), false, p.bullets);
    for (const e of bank.education) {
      this.other.set(e.id, [e.school, e.degree, e.dates, e.location ?? "", e.gpa ?? "", ...e.honors, ...e.coursework].join("\n"));
    }
    for (const p of bank.publications) this.other.set(p.id, p.text);
    this.other.set(SKILLS_SOURCE, Object.values(bank.skills).flat().join("\n"));
  }

  /** Source text for a citable id, or undefined if the id isn't in the bank. */
  sourceOf(id: string): string | undefined {
    return this.bullets.get(id)?.source ?? this.entries.get(id)?.source ?? this.other.get(id);
  }

  /** True if the id is, or belongs to, an entry under NDA. */
  isNda(id: string): boolean {
    return this.entries.get(id)?.nda ?? this.bullets.get(id)?.nda ?? false;
  }
}

// "one" is left out: it's too common in prose ("one of the reasons") to read as a count.
const NUMBER_WORDS = ["two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve"];
const NUMBER_WORD_RE = new RegExp(`\\b(${NUMBER_WORDS.join("|")})\\b`, "gi");
const MAGNITUDE_RE = /\b(dozens|hundreds|thousands|millions|billions)\b/gi;

/** Every number in the text, digits normalized ("2,150" → "2150", "two" → "2"), plus magnitude words. */
export function numbersIn(text: string): Set<string> {
  const t = text.replace(NUMBER_WORD_RE, (w) => String(NUMBER_WORDS.indexOf(w.toLowerCase()) + 2));
  const found = new Set<string>();
  for (const m of t.matchAll(/\d+(?:[.,]\d+)*/g)) found.add(m[0].replace(/,(?=\d{3}\b)/g, ""));
  for (const m of t.matchAll(MAGNITUDE_RE)) found.add(m[0].toLowerCase());
  return found;
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Matches a configured term as a whole word; case-sensitive unless the term is all lowercase. */
function termRegex(term: string, anyCase: boolean): RegExp {
  const flags = anyCase || term === term.toLowerCase() ? "i" : "";
  return new RegExp(`(?<![\\w+#.])${escapeRe(term)}(?![\\w+#])`, flags);
}

/** Words that read as a tool or technology name: camelCase, ALL-CAPS, or containing . + #. */
export function toolLikeWords(text: string, notTechnology: string[]): string[] {
  const skip = new Set(notTechnology.map((w) => w.replace(/\.+$/, "").toLowerCase()));
  const words = text.split(/[\s,;:()"“”‘’[\]{}!?/–—]+/).map((w) => w.replace(/^'+|['.]+$/g, ""));
  return words.filter((w) => {
    if (!w || skip.has(w.toLowerCase())) return false;
    const caps = (w.match(/[A-Z]/g) ?? []).length;
    return (
      /[a-z][A-Z]/.test(w) ||
      (caps >= 2 && /^[A-Z][A-Z0-9&-]*[A-Z0-9]s?$/.test(w)) ||
      /[A-Za-z]\.[A-Za-z]/.test(w) ||
      /^\.[A-Za-z]/.test(w) ||
      /[A-Za-z](\+\+|#)$/.test(w)
    );
  });
}

/**
 * Problems with `text` as a claim drawn from `source`: numbers, configured
 * technology terms, or tool-like words that `source` doesn't contain. A
 * configured abbreviation ("ML") is supported when `source` has its full form
 * ("machine learning"; hyphens and spaces match each other).
 */
export function unsupportedClaims(
  text: string,
  source: string,
  cfg: Pick<TailoringConfig, "technology_terms" | "not_technology" | "abbreviations">,
): string[] {
  const problems: string[] = [];
  const have = numbersIn(source);
  for (const n of numbersIn(text)) if (!have.has(n)) problems.push(`adds the number "${n}"`);
  const lowerSource = source.toLowerCase();
  const reported = new Set<string>();
  for (const term of cfg.technology_terms) {
    if (termRegex(term, false).test(text) && !termRegex(term, true).test(source)) {
      problems.push(`adds "${term}"`);
      reported.add(term.toLowerCase());
    }
  }
  const spaced = (s: string) => s.toLowerCase().replace(/-/g, " ");
  const fullForms = new Map(Object.entries(cfg.abbreviations).map(([k, v]) => [k.toLowerCase(), spaced(v)]));
  for (const w of toolLikeWords(text, cfg.not_technology)) {
    const lw = w.toLowerCase();
    if (reported.has(lw) || lowerSource.includes(lw) || (lw.endsWith("s") && lowerSource.includes(lw.slice(0, -1)))) continue;
    const full = fullForms.get(lw) ?? fullForms.get(lw.replace(/s$/, ""));
    if (full && spaced(source).includes(full)) continue;
    problems.push(`adds "${w}"`);
    reported.add(lw);
  }
  return problems;
}

/**
 * `output` is the model's output with NDA bullets reset to the bank's wording. `problems` is each
 * issue's message, for the CLI and for retry feedback.
 */
export type Verification = { output: TailorOutput; problems: string[]; issues: Issue[]; notes: string[] };

/**
 * The required Phase 3 check. Every resume bullet must cite a bullet of the
 * entry it's listed under and add no number, tool, or technology that bullet
 * (with its entry's header, skills, and metrics) doesn't state. Bullets from
 * an NDA entry are replaced with the bank's text as written. Prose (cover
 * letter, screening answers) must cite its sources and is held to the same
 * rule against the union of what it cites, plus the posting's company and
 * title. Coursework and skills must be copied exactly from the bank. Each
 * problem says where it is and whether it's evidence (a claim the bank doesn't
 * support) or a limit (layout).
 */
export function verifyOutput(
  index: BankIndex,
  raw: TailorOutput,
  ctx: { track: Track; templates: Templates; posting: { company: string; title: string }; config: TailoringConfig },
): Verification {
  const { bank } = index;
  const output = structuredClone(raw);
  const issues: Issue[] = [];
  const evidence = (at: IssueAt, message: string) => issues.push({ kind: "evidence", at, message });
  const limit = (at: IssueAt, message: string) => issues.push({ kind: "limit", at, message });
  const notes: string[] = [];
  const limits = ctx.templates.tracks[ctx.track]!;
  const banned = (at: IssueAt, where: string, text: string) => {
    for (const pattern of ctx.config.banned_patterns) {
      const m = new RegExp(pattern, "i").exec(text);
      if (m) evidence(at, `${where}: uses "${m[0]}", which the bank doesn't support`);
    }
  };

  // Resume entries and bullets.
  const usedBullets = new Set<string>();
  let bulletCount = 0;
  for (const [section, kind] of [["experience", "experience"], ["projects", "project"]] as const) {
    const seen = new Set<string>();
    output.resume[section].forEach((entry, e) => {
      const entryAt: IssueAt = { part: "entry", section, entry: e };
      const info = index.entries.get(entry.id);
      if (!info || info.kind !== kind) {
        evidence(entryAt, `resume ${section}: "${entry.id}" is not a ${kind} id in the bank`);
        return;
      }
      if (seen.has(entry.id)) limit(entryAt, `resume ${section}: "${entry.id}" is listed twice`);
      seen.add(entry.id);
      if (!entry.bullets.length) limit(entryAt, `resume ${section}: "${entry.id}" has no bullets`);
      entry.bullets.forEach((b, j) => {
        const at: IssueAt = { part: "bullet", section, entry: e, bullet: j };
        bulletCount++;
        const where = `resume bullet "${b.text.slice(0, 60)}"`;
        if (!info.bulletIds.has(b.source_id)) {
          evidence(at, `${where}: source id "${b.source_id}" is not a bullet of ${entry.id}`);
          return;
        }
        if (usedBullets.has(b.source_id)) limit(at, `${where}: ${b.source_id} is used twice`);
        usedBullets.add(b.source_id);
        const bullet = index.bullets.get(b.source_id)!;
        if (bullet.nda) {
          if (b.text.trim() !== bullet.text) notes.push(`${b.source_id} is under NDA; used the bank's wording as written.`);
          b.text = bullet.text;
          return;
        }
        if (!b.text.trim()) limit(at, `${where}: empty bullet (${b.source_id})`);
        const words = b.text.trim().split(/\s+/).length;
        if (words > limits.max_bullet_words) limit(at, `${where} (${b.source_id}): ${words} words; the limit is ${limits.max_bullet_words}`);
        for (const p of unsupportedClaims(b.text, bullet.source, ctx.config)) evidence(at, `${where} (${b.source_id}): ${p}`);
        banned(at, where, b.text);
      });
    });
  }
  if (bulletCount > limits.max_bullets) limit({ part: "resume" }, `resume has ${bulletCount} bullets; the ${ctx.track} limit is ${limits.max_bullets}`);
  if (!bulletCount) limit({ part: "resume" }, "resume has no experience or project bullets");

  // Coursework and skills are copied, not written.
  output.resume.coursework.forEach((c, i) => {
    const at: IssueAt = { part: "coursework", index: i };
    const edu = bank.education.find((e) => e.id === c.education_id);
    if (!edu) {
      evidence(at, `coursework: "${c.education_id}" is not an education id in the bank`);
      return;
    }
    for (const course of c.courses) {
      if (!edu.coursework.includes(course)) evidence(at, `coursework: "${course}" is not listed under ${edu.id}`);
    }
  });
  output.resume.skills.forEach((s, i) => {
    const at: IssueAt = { part: "skills", index: i };
    const group = Object.hasOwn(bank.skills, s.group) ? bank.skills[s.group] : undefined;
    if (!group) {
      evidence(at, `skills: "${s.group}" is not a skills group in the bank`);
      return;
    }
    for (const item of s.items) if (!group.includes(item)) evidence(at, `skills: "${item}" is not listed under ${s.group}`);
  });

  // Prose.
  const context = `${ctx.posting.company}\n${ctx.posting.title}`;
  const checkProse = (at: IssueAt, where: string, text: string, sourceIds: string[]) => {
    if (!text.trim()) return;
    if (!sourceIds.length) evidence(at, `${where}: cites no sources`);
    const sources = sourceIds.map((id) => {
      const s = index.sourceOf(id);
      if (s === undefined) evidence(at, `${where}: source id "${id}" is not in the bank`);
      return s ?? "";
    });
    for (const p of unsupportedClaims(text, [context, ...sources].join("\n"), ctx.config)) evidence(at, `${where}: ${p}`);
    banned(at, where, text);
  };
  output.cover_letter.forEach((para, i) => checkProse({ part: "cover_letter", paragraph: i }, `cover letter paragraph ${i + 1}`, para.text, para.source_ids));
  output.screening_answers.forEach((a, i) => checkProse({ part: "screening", answer: i }, `screening answer "${a.question}"`, a.answer, a.source_ids));

  notes.push(...trimLists(output, limits));
  return { output, problems: issues.map((i) => i.message), issues, notes };
}

/**
 * Over-long coursework and skills lists are cut, not retried: dropping items
 * can't add a claim, and a retry costs a model call. Items keep the model's
 * order, so its first picks stay. Changes `output` in place; returns notes.
 */
export function trimLists(
  output: TailorOutput,
  limits: { max_coursework: number; max_coursework_total: number; max_skill_items: number },
): string[] {
  const notes: string[] = [];
  let courses = 0;
  for (const c of output.resume.coursework) {
    const keep = Math.max(0, Math.min(limits.max_coursework, limits.max_coursework_total - courses));
    if (c.courses.length > keep) {
      notes.push(`Dropped ${c.courses.length - keep} course(s) under ${c.education_id} to fit the limits: ${c.courses.slice(keep).join("; ")}.`);
      c.courses = c.courses.slice(0, keep);
    }
    courses += c.courses.length;
  }
  let skills = 0;
  for (const s of output.resume.skills) {
    const keep = Math.max(0, limits.max_skill_items - skills);
    if (s.items.length > keep) {
      notes.push(`Dropped ${s.items.length - keep} ${s.group} skill(s) to fit the limit: ${s.items.slice(keep).join("; ")}.`);
      s.items = s.items.slice(0, keep);
    }
    skills += s.items.length;
  }
  return notes;
}
