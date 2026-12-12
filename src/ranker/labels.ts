import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { LineCounter, isMap, isScalar, isSeq, parseDocument, stringify } from "yaml";
import { formatPay } from "../pay.js";
import { applyLinkKind } from "../text.js";
import type { CompanySize, Flag, Pay } from "../types.js";

/** apply = would apply; maybe = would consider; no = not for me. Stored as 2 / 1 / 0. */
export const LABELS = { no: 0, maybe: 1, apply: 2 } as const;
export type Label = keyof typeof LABELS;

/** "skip" marks an entry as seen but not training data (can't tell from the entry). */
const ALIASES: Record<string, Label | "skip"> = {
  apply: "apply", a: "apply", "2": "apply",
  maybe: "maybe", m: "maybe", "1": "maybe",
  no: "no", n: "no", "0": "no",
  skip: "skip", s: "skip",
};

/** What a posting looked like when it was handed out for labeling; training reads this, not the database. */
export type PostingSnapshot = {
  id: string;
  company: string;
  title: string;
  locations: string[];
  remote: boolean | null;
  description: string | null;
  flags: Flag[];
  crossover: boolean;
  companySize: CompanySize | null;
  applyUrl: string;
  snapshotAt: string;
  /** Base pay as the ranker sees it (see asSourced). Absent in snapshots made before pay was tracked. */
  pay?: Pay | null;
};

/** One entry of a batch as the labeling view shows it. */
export type BatchEntry = {
  id: string;
  /** The entry's label, or null while blank. */
  label: Label | "skip" | null;
  /** What the file says when it isn't a label the reader accepts; label is null then. */
  invalid: string | null;
};

/** A label the owner set that conflicts with one in another batch; nothing was written. */
export class LabelConflictError extends Error {}

export type LabeledPosting = { snapshot: PostingSnapshot; label: Label; file: string };

const SNAPSHOTS = "postings.jsonl";
const BATCH = /^batch-.*\.yaml$/;

const BATCH_HEADER = `# Label each posting: apply / maybe / no (or a / m / n), or skip (s) if you can't tell.
# A new batch arrives once every entry has a label. Don't edit the id lines.
`;

const LINK_NOTES = { careers: "careers page, not this job", "hn-post": "Hacker News post; no apply link" } as const;

/** One batch entry: an empty label line, then the posting's details as YAML. */
function batchEntry(p: PostingSnapshot): string {
  const link = applyLinkKind(p.applyUrl);
  const details = stringify(
    {
      company: p.company,
      title: p.title,
      locations: p.locations.join("; "),
      ...(p.flags.length ? { flags: p.flags.join(" ") } : {}),
      ...(p.pay ? { pay: formatPay(p.pay) } : {}),
      has_description: p.description ? "yes" : "no",
      apply_url: p.applyUrl,
      ...(link === "job" ? {} : { link: LINK_NOTES[link] }),
      id: p.id,
    },
    { lineWidth: 0 },
  );
  return "- label:\n" + details.replace(/^(?=.)/gm, "  ");
}

// --- Label store ---

export class LabelStore {
  constructor(readonly dir: string) {}

  snapshots(): Map<string, PostingSnapshot> {
    const path = join(this.dir, SNAPSHOTS);
    const out = new Map<string, PostingSnapshot>();
    if (!existsSync(path)) return out;
    for (const line of readFileSync(path, "utf8").split("\n")) {
      if (!line.trim()) continue;
      const snap = JSON.parse(line) as PostingSnapshot;
      out.set(snap.id, snap);
    }
    return out;
  }

  batchFiles(): string[] {
    if (!existsSync(this.dir)) return [];
    return readdirSync(this.dir)
      .filter((f) => BATCH.test(f))
      // Compare without ".yaml" so batch-2026-10-21.yaml sorts before batch-2026-10-21-2.yaml.
      .sort((a, b) => a.replace(/\.yaml$/, "").localeCompare(b.replace(/\.yaml$/, "")));
  }

  /** Each entry in a batch file: its raw label (lowercased, "" if blank), id, and where it is. */
  private *entries(file: string): Generator<{ raw: string; shown: string; id: string; where: string }> {
    const lines = new LineCounter();
    const doc = parseDocument(readFileSync(join(this.dir, file), "utf8"), { lineCounter: lines });
    if (doc.errors.length) throw new Error(`${file}: ${doc.errors[0]!.message}`);
    if (doc.contents === null) return;
    if (!isSeq(doc.contents)) throw new Error(`${file}: expected a list of postings`);
    for (const item of doc.contents.items) {
      const where = `${file} line ${isMap(item) && item.range ? lines.linePos(item.range[0]).line : "?"}`;
      if (!isMap(item)) throw new Error(`${where}: expected a posting with label and id`);
      const value = item.get("label");
      const shown = value == null ? "" : String(value);
      yield { raw: shown.trim().toLowerCase(), shown, id: String(item.get("id") ?? "").trim(), where };
    }
  }

  /** Every filled-in label, joined to its snapshot. Skipped entries are left out; conflicting labels are an error. */
  labeled(): LabeledPosting[] {
    const snaps = this.snapshots();
    const byId = new Map<string, LabeledPosting>();
    for (const file of this.batchFiles()) {
      for (const { raw, shown, id, where } of this.entries(file)) {
        if (!raw) continue;
        const label = ALIASES[raw];
        if (!label) throw new Error(`${where}: label "${shown}" isn't one of apply / maybe / no / skip (or a / m / n / s)`);
        if (label === "skip") continue;
        const snapshot = snaps.get(id);
        if (!snapshot) throw new Error(`${where}: no snapshot for posting ${id}; don't edit the id lines`);
        const prev = byId.get(id);
        if (prev && prev.label !== label) throw new Error(`${where}: posting already labeled "${prev.label}" in ${prev.file}`);
        byId.set(id, { snapshot, label, file });
      }
    }
    return [...byId.values()];
  }

  /** Each entry of one batch file, in order. */
  batch(file: string): BatchEntry[] {
    return [...this.entries(this.batchFile(file))].map(({ raw, shown, id }) => {
      const label = raw ? (ALIASES[raw] ?? null) : null;
      return { id, label, invalid: raw && !label ? shown : null };
    });
  }

  /**
   * Sets one entry's label in a batch file, or clears it with null. Only that entry's label value
   * changes, so comments, snapshot lines, and id lines stay as they are; the file is replaced
   * atomically. Like `labeled()`, refuses a label that differs from the posting's label in another batch.
   */
  setLabel(file: string, id: string, label: Label | "skip" | null): void {
    file = this.batchFile(file);
    if (label && label !== "skip") {
      for (const other of this.batchFiles()) {
        if (other === file) continue;
        for (const e of this.entries(other)) {
          const theirs = ALIASES[e.raw];
          if (e.id === id && theirs && theirs !== "skip" && theirs !== label) {
            throw new LabelConflictError(`This posting is labeled "${theirs}" in ${other}; change it there first.`);
          }
        }
      }
    }
    const path = join(this.dir, file);
    const text = readFileSync(path, "utf8");
    const doc = parseDocument(text);
    if (doc.errors.length) throw new Error(`${file}: ${doc.errors[0]!.message}`);
    const matches = isSeq(doc.contents)
      ? doc.contents.items.filter((item) => isMap(item) && String(item.get("id") ?? "").trim() === id)
      : [];
    if (matches.length !== 1) throw new Error(matches.length ? `${file} lists posting ${id} twice` : `${file} has no posting ${id}`);
    const pair = isMap(matches[0]) ? matches[0].items.find((p) => isScalar(p.key) && p.key.value === "label") : undefined;
    const keyEnd = isScalar(pair?.key) ? pair.key.range?.[1] : undefined;
    const valueEnd = isScalar(pair?.value) ? pair.value.range?.[1] : undefined;
    if (keyEnd === undefined || valueEnd === undefined) throw new Error(`${file}: posting ${id} has no label line`);
    // Replace ": <old value>" after the key; a comment after the value stays, a space before it.
    const rest = text.slice(valueEnd);
    const updated = text.slice(0, keyEnd) + (label ? `: ${label}` : ":") + (rest.startsWith("#") ? " " : "") + rest;
    const tmp = join(this.dir, `.${file}.tmp`);
    writeFileSync(tmp, updated);
    renameSync(tmp, path);
  }

  /** A batch file name from outside, checked against the files that exist. */
  private batchFile(file: string): string {
    if (!this.batchFiles().includes(file)) throw new Error(`No batch file named ${file}`);
    return file;
  }

  /** Batch files with at least one entry still unlabeled. */
  openBatches(): string[] {
    return this.batchFiles().filter((f) => [...this.entries(f)].some((e) => !e.raw));
  }

  /** Write a new batch file and record its postings' snapshots. Returns the file name. */
  writeBatch(snaps: PostingSnapshot[], now: Date, known: Map<string, PostingSnapshot> = this.snapshots()): string {
    mkdirSync(this.dir, { recursive: true });
    const day = now.toISOString().slice(0, 10);
    let file = `batch-${day}.yaml`;
    for (let n = 2; existsSync(join(this.dir, file)); n++) file = `batch-${day}-${n}.yaml`;
    writeFileSync(join(this.dir, file), BATCH_HEADER + snaps.map((p) => "\n" + batchEntry(p)).join(""));
    const fresh = snaps.filter((s) => !known.has(s.id));
    if (fresh.length) appendFileSync(join(this.dir, SNAPSHOTS), fresh.map((s) => JSON.stringify(s)).join("\n") + "\n");
    return file;
  }
}
