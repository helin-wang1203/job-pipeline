import { createHash } from "node:crypto";
import { chmodSync, existsSync, readdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { TailoringConfig } from "../config.js";
import { bankSchema, type Bank } from "../scoring/bank-schema.js";
import { parseBank, unknownBankTracks, type LoadedBank } from "../scoring/bank.js";
import type { Track } from "../types.js";
import { writeBankText } from "../scoring/bank-write.js";
import { BankIndex, unsupportedClaims } from "../tailoring/verify.js";
import type { BankCheck, BankEdit } from "./schemas.js";

type Path = (string | number)[];
type Problem = { path: Path; message: string };
type Section = "education" | "experience" | "projects" | "publications";

const PREFIX: Record<Section, string> = { education: "edu", experience: "exp", projects: "proj", publications: "pub" };
const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
/** The files in out/<posting id>/ that cite bank ids. */
const PACKET_FILES = ["packet.json", "draft-failed.json"];
const POSTING_ID = /^[0-9a-f]{64}$/;
const BANK_ID = /^(?:edu|exp|proj|pub)-[\w-]+$/;

export const fileHash = (text: string) => createHash("sha256").update(text).digest("hex");

/** The bank as the editor holds it. */
export function toEdit(bank: Bank): BankEdit {
  const bullets = (bs: Bank["experience"][number]["bullets"]) => bs.map((b) => ({ id: b.id, text: b.text, skills: b.skills, metrics: b.metrics }));
  return {
    education: bank.education.map((e) => ({ ...e, location: e.location ?? "", gpa: e.gpa ?? "" })),
    experience: bank.experience.map((e) => ({ ...e, location: e.location ?? "", bullets: bullets(e.bullets) })),
    projects: bank.projects.map((p) => ({ ...p, dates: p.dates ?? "", bullets: bullets(p.bullets) })),
    skills: Object.entries(bank.skills).map(([group, items]) => ({ group, items })),
    publications: bank.publications.map((p) => ({ id: p.id, text: p.text, tracks: [...p.tracks] })),
  };
}

/**
 * Every bank id cited by a packet or failed draft in `outDir`, with the postings citing it. Packets
 * are the only record of ids that have been used, so a deleted bullet's number isn't given out again
 * while a packet still cites it.
 */
export function outCitations(outDir: string): Map<string, string[]> {
  const cited = new Map<string, string[]>();
  if (!existsSync(outDir)) return cited;
  for (const postingId of readdirSync(outDir).filter((d) => POSTING_ID.test(d))) {
    const ids = new Set<string>();
    for (const file of PACKET_FILES) {
      const path = join(outDir, postingId, file);
      if (!existsSync(path)) continue;
      try {
        collectIds(JSON.parse(readFileSync(path, "utf8")), ids);
      } catch {
        // A half-written or hand-broken file cites nothing we can read.
      }
    }
    for (const id of ids) cited.set(id, [...(cited.get(id) ?? []), postingId]);
  }
  return cited;
}

function collectIds(value: unknown, into: Set<string>): void {
  if (typeof value === "string") {
    if (BANK_ID.test(value)) into.add(value);
  } else if (Array.isArray(value)) {
    for (const v of value) collectIds(v, into);
  } else if (value && typeof value === "object") {
    for (const v of Object.values(value)) collectIds(v, into);
  }
}

type Built = { bank: Bank; errors: Problem[]; newIds: { path: Path; id: string }[] };

/**
 * The bank an edit describes. Existing ids must stay where they are; a new entry's id must be its
 * prefix plus a slug no bank entry or packet has used; a new bullet gets one past the highest
 * number its entry has ever had in the bank or in any packet.
 */
export function fromEdit(edit: BankEdit, current: Bank, cited: Iterable<string>): Built {
  const errors: Problem[] = [];
  const newIds: Built["newIds"] = [];
  const entrySection = new Map<string, Section>();
  const bulletOwner = new Map<string, string>();
  for (const section of ["education", "experience", "projects", "publications"] as const) {
    for (const e of current[section]) {
      entrySection.set(e.id, section);
      if ("bullets" in e) for (const b of e.bullets) bulletOwner.set(b.id, e.id);
    }
  }
  const used = new Set<string>([...entrySection.keys(), ...bulletOwner.keys(), ...cited]);
  const seen = new Set<string>();

  const checkEntryId = (section: Section, id: string, isNew: boolean | undefined, path: Path) => {
    const was = entrySection.get(id);
    if (was && was !== section) return errors.push({ path, message: `${id} is already an entry in ${was}.` });
    if (seen.has(id)) return errors.push({ path, message: `The id ${id} is used twice.` });
    seen.add(id);
    if (was === section && !isNew) return;
    const prefix = `${PREFIX[section]}-`;
    const slug = id.slice(prefix.length);
    if (!id.startsWith(prefix) || !SLUG.test(slug)) {
      errors.push({ path, message: `A new id is ${prefix} plus lowercase letters, digits, and hyphens, like ${prefix}acme.` });
    } else if (/-b\d+$/.test(id)) {
      errors.push({ path, message: "An entry id can't end in -b and a number; bullet ids look like that." });
    } else if (used.has(id)) {
      errors.push({ path, message: `${id} was used before (by an entry in the bank, or a packet in out/ cites it); choose another.` });
    }
  };

  const nextNumber = (entryId: string) => {
    const re = new RegExp(`^${entryId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}-b(\\d+)$`);
    let max = 0;
    for (const id of used) max = Math.max(max, Number(re.exec(id)?.[1] ?? 0));
    return max + 1;
  };

  const bullets = (section: "experience" | "projects", i: number, entryId: string, list: BankEdit["experience"][number]["bullets"]) =>
    list.map((b, j) => {
      const path = [section, i, "bullets", j];
      let id = b.id;
      if (id === null) {
        id = `${entryId}-b${nextNumber(entryId)}`;
        used.add(id);
        newIds.push({ path, id });
      } else if (bulletOwner.get(id) !== entryId) {
        errors.push({ path, message: `${id} isn't a bullet of ${entryId}; bullets keep their ids and can't move between entries.` });
      }
      return { id, text: b.text, skills: b.skills, metrics: b.metrics };
    });

  // An optional field left empty is omitted, unless the file already had it as "".
  const opt = (value: string, was: string | undefined) => (value !== "" ? value : was === "" ? "" : undefined);
  const find = <T extends { id: string }>(list: T[], id: string) => list.find((x) => x.id === id);

  const bank: Bank = {
    contact: {},
    education: edit.education.map((e, i) => {
      checkEntryId("education", e.id, e.isNew, ["education", i, "id"]);
      const was = find(current.education, e.id);
      return {
        id: e.id,
        school: e.school,
        degree: e.degree,
        dates: e.dates,
        location: opt(e.location, was?.location),
        gpa: opt(e.gpa, was?.gpa),
        honors: e.honors,
        coursework: e.coursework,
      };
    }),
    experience: edit.experience.map((e, i) => {
      checkEntryId("experience", e.id, e.isNew, ["experience", i, "id"]);
      const was = find(current.experience, e.id);
      return {
        id: e.id,
        org: e.org,
        role: e.role,
        dates: e.dates,
        location: opt(e.location, was?.location),
        tracks: e.tracks,
        nda: e.nda,
        bullets: bullets("experience", i, e.id, e.bullets),
      };
    }),
    projects: edit.projects.map((p, i) => {
      checkEntryId("projects", p.id, p.isNew, ["projects", i, "id"]);
      const was = find(current.projects, p.id);
      return { id: p.id, name: p.name, dates: opt(p.dates, was?.dates), tracks: p.tracks, bullets: bullets("projects", i, p.id, p.bullets) };
    }),
    skills: {},
    publications: edit.publications.map((p, i) => {
      checkEntryId("publications", p.id, p.isNew, ["publications", i, "id"]);
      return { id: p.id, text: p.text, tracks: p.tracks };
    }),
  };
  edit.skills.forEach((g, k) => {
    const name = g.group.trim();
    if (!name) errors.push({ path: ["skills", k, "group"], message: "A skill group needs a name." });
    else if (name in bank.skills) errors.push({ path: ["skills", k, "group"], message: `There are two groups named ${name}.` });
    else bank.skills[name] = g.items;
  });
  return { bank, errors, newIds };
}

/** Maps a schema issue's path in the bank onto the edit (skill groups are a list there, a record in the bank). */
function editPath(path: PropertyKey[], edit: BankEdit): Path {
  const p = path.map((x) => (typeof x === "symbol" ? String(x) : x));
  if (p[0] === "skills" && typeof p[1] === "string") return ["skills", edit.skills.findIndex((g) => g.group.trim() === p[1]), "items", ...p.slice(2)];
  return p;
}

export type CheckResult = BankCheck & { text: string | null; loaded: LoadedBank | null };

/** Everything a save would do with `edit`, given the file's current text: errors, flags, and the new text. */
export function checkEdit(
  edit: BankEdit,
  currentText: string,
  cited: Iterable<string>,
  tailoring: Pick<TailoringConfig, "technology_terms" | "not_technology" | "abbreviations"> | null,
  /** The track ids config/tracks.yaml defines; null when the config didn't load, and tracks then go unchecked. */
  tracks: readonly Track[] | null = null,
): CheckResult {
  const current = parseBank(currentText, undefined, { allowEmpty: true });
  const built = fromEdit(edit, current.bank, cited);
  const errors = [...built.errors];
  const parsed = bankSchema.safeParse(built.bank);
  if (!parsed.success) for (const issue of parsed.error.issues) errors.push({ path: editPath(issue.path, edit), message: issue.message });

  if (tracks) {
    for (const u of unknownBankTracks(built.bank, tracks)) {
      errors.push({ path: [u.section, u.index, "tracks"], message: `"${u.track}" isn't a track in config/tracks.yaml; untick it or define it there` });
    }
  }

  let text: string | null = null;
  let loaded: LoadedBank | null = null;
  if (errors.length === 0) {
    try {
      text = writeBankText(currentText, built.bank);
      loaded = parseBank(text);
    } catch (err) {
      errors.push({ path: [], message: err instanceof Error ? err.message : String(err) });
      text = null;
    }
  }

  const selfCheck: BankCheck["selfCheck"] = [];
  if (tailoring) {
    const index = new BankIndex(built.bank);
    for (const section of ["experience", "projects"] as const) {
      built.bank[section].forEach((e, i) =>
        e.bullets.forEach((b, j) => {
          const source = index.bullets.get(b.id)?.source;
          const problems = source === undefined ? [] : unsupportedClaims(b.text, source, tailoring);
          if (problems.length) selfCheck.push({ path: [section, i, "bullets", j], problems });
        }),
      );
    }
  }

  return {
    errors,
    selfCheck,
    hashChanged: loaded !== null && loaded.hash !== current.hash,
    chunksChanged: loaded !== null && loaded.chunksHash !== current.chunksHash,
    newIds: built.newIds,
    text,
    loaded,
  };
}

/**
 * Writes the file by a rename, so a reader never sees half of it. A symlink is followed, so the link
 * stays a link, and the file keeps its mode.
 */
export function writeAtomically(path: string, text: string): void {
  const target = existsSync(path) ? realpathSync(path) : path;
  const tmp = join(dirname(target), `.${basename(target)}.tmp`);
  writeFileSync(tmp, text);
  if (existsSync(target)) chmodSync(tmp, statSync(target).mode & 0o7777);
  renameSync(tmp, target);
}
