import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { parse } from "yaml";
import { z } from "zod";
import type { Track } from "../types.js";
import { bankSchema, type Bank } from "./bank-schema.js";

export { bankSchema, type Bank } from "./bank-schema.js";

export type LoadedBank = {
  bank: Bank;
  /** sha256 of the parsed content, so comment or formatting edits don't invalidate cached scores. */
  hash: string;
  /**
   * sha256 of what similarity compares postings with (`bankChunks` text and tracks, in any order).
   * The learned ranker checks this one, so edits to education, skill groups, dates, or ids don't turn it off.
   */
  chunksHash: string;
};

/** `tracks`: the ids config/tracks.yaml defines; when given, an entry naming any other track is refused. */
export function parseBank(text: string, tracks?: readonly Track[], opts: { allowEmpty?: boolean } = {}): LoadedBank {
  const result = bankSchema.safeParse(parse(text));
  if (!result.success) throw new Error(`Invalid experience bank:\n${z.prettifyError(result.error)}`);
  const bank = result.data;
  const ids = [
    ...bank.education.map((e) => e.id),
    ...[...bank.experience, ...bank.projects].flatMap((e) => [e.id, ...e.bullets.map((b) => b.id)]),
    ...bank.publications.map((p) => p.id),
  ];
  const dup = ids.find((id, i) => ids.indexOf(id) !== i);
  if (dup) throw new Error(`Invalid experience bank: duplicate id "${dup}"`);
  // Scoring and tailoring need something to work from; the bank editor opens an empty bank to fill it in.
  if (!opts.allowEmpty && bank.experience.length + bank.projects.length === 0) {
    throw new Error("The experience bank has no experience or projects yet. Fill it in with the app's Bank view (pnpm run app) or in the YAML file.");
  }
  if (tracks) {
    const problems = unknownBankTracks(bank, tracks);
    if (problems.length) {
      throw new Error(`Invalid experience bank: ${problems.map((p) => `${p.id} names track "${p.track}"`).join("; ")}. config/tracks.yaml defines: ${tracks.join(", ")}`);
    }
  }
  // A bank without publications hashes as it did before the field existed, so adding the field didn't stale every score.
  const { publications, ...rest } = bank;
  const hash = createHash("sha256").update(JSON.stringify(publications.length ? bank : rest)).digest("hex");
  return { bank, hash, chunksHash: chunksHash(bank) };
}

export function loadBank(path = process.env.PIPELINE_BANK_PATH || "profile/experience_bank.yaml", tracks?: readonly Track[]): LoadedBank {
  return parseBank(readFileSync(path, "utf8"), tracks);
}

/** Entries whose `tracks` name one that config/tracks.yaml doesn't define. */
export function unknownBankTracks(bank: Bank, tracks: readonly Track[]): { section: "experience" | "projects" | "publications"; index: number; id: string; track: Track }[] {
  return (["experience", "projects", "publications"] as const).flatMap((section) =>
    bank[section].flatMap((e, index) => e.tracks.filter((t) => !tracks.includes(t)).map((track) => ({ section, index, id: e.id, track }))),
  );
}

/** One embeddable piece of the bank: a bullet with its entry name and skills. */
export type BankChunk = { id: string; tracks: Track[]; text: string };

export function bankChunks(bank: Bank): BankChunk[] {
  const entries = [
    ...bank.experience.map((e) => ({ title: `${e.role}, ${e.org}`, tracks: e.tracks, bullets: e.bullets })),
    ...bank.projects.map((p) => ({ title: p.name, tracks: p.tracks, bullets: p.bullets })),
  ];
  return entries.flatMap((e) =>
    e.bullets.map((b) => ({
      id: b.id,
      tracks: e.tracks,
      text: `${e.title}: ${b.text}${b.skills.length ? ` (${b.skills.join(", ")})` : ""}`,
    })),
  );
}

/** See `LoadedBank.chunksHash`. Sorted, since a track's similarity doesn't depend on the chunks' order (or a chunk's tracks'). */
export function chunksHash(bank: Bank): string {
  const chunks = bankChunks(bank)
    .map((c) => JSON.stringify([c.text, [...c.tracks].sort()]))
    .sort();
  return createHash("sha256").update(JSON.stringify(chunks)).digest("hex");
}

/**
 * The whole bank as compact text for the scoring prompt. Ids stay in so the
 * model's reasoning lines up with what Phase 3 tailoring can cite. Contact
 * details are never included.
 */
export function renderBank(bank: Bank): string {
  const out: string[] = ["## Education"];
  for (const e of bank.education) {
    out.push(`- [${e.id}] ${e.degree}, ${e.school} (${e.dates})${e.gpa ? `, GPA ${e.gpa}` : ""}`);
    if (e.honors.length) out.push(`  Honors: ${e.honors.join("; ")}`);
    if (e.coursework.length) out.push(`  Coursework: ${e.coursework.join("; ")}`);
  }
  out.push("", "## Experience");
  for (const e of bank.experience) {
    out.push(`- [${e.id}] ${e.role}, ${e.org} (${e.dates}); tracks: ${e.tracks.join(", ")}${e.nda ? "; under NDA" : ""}`);
    for (const b of e.bullets) out.push(`  - [${b.id}] ${b.text}`);
  }
  out.push("", "## Projects");
  for (const p of bank.projects) {
    out.push(`- [${p.id}] ${p.name}; tracks: ${p.tracks.join(", ")}`);
    for (const b of p.bullets) out.push(`  - [${b.id}] ${b.text}`);
  }
  out.push("", "## Skills");
  for (const [group, items] of Object.entries(bank.skills)) out.push(`- ${group}: ${items.join(", ")}`);
  if (bank.publications.length) {
    out.push("", "## Publications and presentations");
    for (const p of bank.publications) out.push(`- [${p.id}] ${p.text}`);
  }
  return out.join("\n");
}
