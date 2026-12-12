import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";

/**
 * Looks through the files that would be published for anything taken from a private copy:
 * contact details, the bank's schools and employers, the owner's own list of terms, and wording
 * copied from the bank. It reads local files only and changes nothing.
 */

/** Folders that belong to a private copy and are never published. */
export const PRIVATE_PATHS = ["config/", "profile/", "out/", "private/"];
/** The owner's own terms: one per line, `term` or `term | path, path` for files it may appear in. */
export const TERMS_FILE = "private/scan-terms.txt";
/** How many words in a row, the same as in the bank, count as copied wording. */
export const PHRASE_WORDS = 5;
const MIN_TERM = 4;
const CONTACT_KEYS = /^(CONTACT_[A-Z]+|DIGEST_TO_EMAIL|DIGEST_FROM_EMAIL|SMTP_USER)$/;

export type Term = { text: string; from: string; allowedIn: string[] };
export type Phrases = { windows: Set<string>; allowed: Set<string> };
export type Personal = { terms: Term[]; phrases: Phrases; sources: string[] };
export type Hit = { file: string; line: number; found: string; from: string };

const words = (text: string): string[] => text.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);

function windows(text: string, size = PHRASE_WORDS): string[] {
  const w = words(text);
  const out: string[] = [];
  for (let i = 0; i + size <= w.length; i++) out.push(w.slice(i, i + size).join(" "));
  return out;
}

function envValues(text: string): Term[] {
  const terms: Term[] = [];
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*([A-Z_]+)\s*=\s*(.*)$/.exec(line);
    if (!m || !CONTACT_KEYS.test(m[1]!)) continue;
    const value = m[2]!.trim().replace(/^(["'])(.*)\1$/, "$2");
    // The license carries the owner's name on purpose.
    if (value.length >= MIN_TERM) terms.push({ text: value, from: `.env ${m[1]}`, allowedIn: m[1] === "CONTACT_NAME" ? ["LICENSE"] : [] });
  }
  return terms;
}

type RawBank = {
  education?: { school?: unknown; coursework?: unknown; honors?: unknown }[];
  experience?: { org?: unknown; bullets?: { text?: unknown }[] }[];
  projects?: { name?: unknown; bullets?: { text?: unknown }[] }[];
  publications?: { text?: unknown }[];
};
const strings = (v: unknown): string[] => (Array.isArray(v) ? v : [v]).filter((s): s is string => typeof s === "string" && s.trim() !== "");

/** Schools and employers as terms (each comma-separated part on its own), and all free text as phrases. */
function fromBank(text: string): { terms: Term[]; prose: string[] } {
  const bank = (parseYaml(text) ?? {}) as RawBank;
  const names = [...(bank.education ?? []).flatMap((e) => strings(e.school)), ...(bank.experience ?? []).flatMap((e) => strings(e.org))];
  // "School, Department (Prof. Name)": the first part always, later parts only if more than one word,
  // so a department named "Mathematics" doesn't flag every use of the word.
  const parts = new Set(
    names.flatMap((n) => n.split(/[,()]/).map((p) => p.trim()).filter((p, i) => p.length >= MIN_TERM && (i === 0 || /\s/.test(p)))),
  );
  const prose = [
    ...(bank.education ?? []).flatMap((e) => [...strings(e.coursework), ...strings(e.honors)]),
    ...[...(bank.experience ?? []), ...(bank.projects ?? [])].flatMap((e) => (e.bullets ?? []).flatMap((b) => strings(b.text))),
    ...(bank.projects ?? []).flatMap((p) => strings(p.name)),
    ...(bank.publications ?? []).flatMap((p) => strings(p.text)),
  ];
  return { terms: [...parts].map((text) => ({ text, from: "the bank's schools and employers", allowedIn: [] })), prose };
}

/** `term`, `term | path, path`, or `ok: words that may match the bank`; `#` starts a comment. */
function fromTermsFile(text: string): { terms: Term[]; allowed: string[] } {
  const terms: Term[] = [];
  const allowed: string[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    if (line.toLowerCase().startsWith("ok:")) {
      allowed.push(line.slice(3));
      continue;
    }
    const [term, paths] = line.split("|").map((s) => s.trim());
    if (term) terms.push({ text: term, from: TERMS_FILE, allowedIn: paths ? paths.split(",").map((p) => p.trim()).filter(Boolean) : [] });
  }
  return { terms, allowed };
}

/** What to look for, read from a private copy at `root`: its `.env`, its bank, and its terms file. */
export function personalData(root = "."): Personal {
  const read = (path: string) => (existsSync(join(root, path)) ? readFileSync(join(root, path), "utf8") : null);
  const sources: string[] = [];
  const byText = new Map<string, Term>();
  const add = (found: Term[]) => {
    for (const t of found) {
      const key = t.text.toLowerCase();
      const had = byText.get(key);
      // A line in the terms file can widen where a term found elsewhere is allowed.
      if (had) had.allowedIn = [...new Set([...had.allowedIn, ...t.allowedIn])];
      else byText.set(key, { ...t });
    }
  };
  const phrases: Phrases = { windows: new Set(), allowed: new Set() };

  const env = read(".env");
  if (env !== null) {
    sources.push(".env");
    add(envValues(env));
  }
  const bank = read("profile/experience_bank.yaml");
  if (bank !== null) {
    sources.push("the experience bank");
    const found = fromBank(bank);
    add(found.terms);
    for (const p of found.prose) for (const w of windows(p)) phrases.windows.add(w);
  }
  const list = read(TERMS_FILE);
  if (list !== null) {
    sources.push(TERMS_FILE);
    const found = fromTermsFile(list);
    add(found.terms);
    for (const a of found.allowed) for (const w of windows(a)) phrases.allowed.add(w);
  }
  return { terms: [...byText.values()], phrases, sources };
}

/** The files git tracks under `root`, without a private copy's own folders. */
export function publishableFiles(root = "."): string[] {
  const res = spawnSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (res.status !== 0) throw new Error(`Couldn't list the tracked files (is this a git repository?): ${(res.stderr || res.error?.message || "").trim()}`);
  return res.stdout.split("\0").filter((f) => f && f !== ".env" && !PRIVATE_PATHS.some((p) => f.startsWith(p)));
}

/** Every place one of `files` holds a term (ignoring case) or a run of words copied from the bank. */
export function scanFiles(root: string, files: string[], personal: Personal): Hit[] {
  const hits: Hit[] = [];
  const terms = personal.terms.map((t) => ({ ...t, lower: t.text.toLowerCase() }));
  for (const file of files) {
    let text: string;
    try {
      text = readFileSync(join(root, file), "utf8");
    } catch {
      continue; // listed but deleted in the working tree
    }
    if (text.includes("\0")) continue; // binary
    const lines = text.split(/\r?\n/);
    lines.forEach((line, i) => {
      const lower = line.toLowerCase();
      for (const t of terms) {
        if (!t.allowedIn.includes(file) && lower.includes(t.lower)) hits.push({ file, line: i + 1, found: t.text, from: t.from });
      }
      if (!personal.phrases.windows.size) return;
      const seen = new Set<string>();
      for (const w of windows(line)) {
        if (!personal.phrases.windows.has(w) || personal.phrases.allowed.has(w) || seen.has(w)) continue;
        seen.add(w);
        hits.push({ file, line: i + 1, found: w, from: "wording in the bank" });
      }
    });
  }
  return hits;
}

export type ScanResult = { hits: Hit[]; files: number; sources: string[] };

/** Scans the tracked files under `root` against the private copy at `privateRoot` (the same folder by default). */
export function scan(root = ".", privateRoot = root): ScanResult {
  const personal = personalData(privateRoot);
  const files = publishableFiles(root);
  return { hits: scanFiles(root, files, personal), files: files.length, sources: personal.sources };
}

export function formatScan(result: ScanResult): string {
  if (!result.sources.length) {
    return `Nothing to compare against: no .env, experience bank, or ${TERMS_FILE} here.\nRun this in your private copy, or pass --against <path to it>.`;
  }
  const head = `Checked ${result.files} tracked files against ${result.sources.join(", ")}.`;
  if (!result.hits.length) return `${head}\nNothing personal found.`;
  // Consecutive windows of one copied sentence are one finding per line.
  const lines = new Map<string, string[]>();
  for (const h of result.hits) {
    const key = `${h.file}:${h.line}  (${h.from})`;
    lines.set(key, [...(lines.get(key) ?? []), h.found]);
  }
  const body = [...lines].map(([where, found]) => `  ${where}\n      ${found.slice(0, 3).join("; ")}${found.length > 3 ? `; and ${found.length - 3} more` : ""}`);
  return [head, `${lines.size} line${lines.size === 1 ? "" : "s"} to look at:`, ...body, "", `If one is fine as it is, add it to ${TERMS_FILE}: "term | path" to allow a term in a file, or "ok: the words" to allow wording.`].join("\n");
}
