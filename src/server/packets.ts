import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Bank } from "../scoring/bank.js";
import { renderPacket, sha256, texHashes, type PacketFiles } from "../tailoring/packet.js";
import type { Contact } from "../tailoring/render.js";
import { failedDraftSchema, packetSchema, type FailedDraft, type Packet } from "../tailoring/schemas.js";
import type { LoadedTemplates, TailorOutput } from "../tailoring/types.js";
import type { Track } from "../types.js";
import { writeAtomically } from "./bank-edit.js";
import type { PacketHashes, TexDoc } from "./schemas.js";

/** Posting ids are sha256 hex; tests use shorter ones. Nothing else ever reaches a path. */
export const POSTING_ID = /^[0-9a-f]{8,64}$/;

/** The files the app serves from a packet, by the name a route takes; never a client-supplied path. */
export const PACKET_FILES: Record<string, { path: string; type: string }> = {
  "resume.pdf": { path: "resume.pdf", type: "application/pdf" },
  "cover_letter.pdf": { path: "cover_letter.pdf", type: "application/pdf" },
  "resume.tex": { path: "resume.tex", type: "text/plain; charset=utf-8" },
  "cover_letter.tex": { path: "cover_letter.tex", type: "text/plain; charset=utf-8" },
  "cover_letter.md": { path: "cover_letter.md", type: "text/plain; charset=utf-8" },
  "screening_answers.md": { path: "screening_answers.md", type: "text/plain; charset=utf-8" },
  "preview-resume.pdf": { path: join("preview", "resume.pdf"), type: "application/pdf" },
  "preview-cover_letter.pdf": { path: join("preview", "cover_letter.pdf"), type: "application/pdf" },
};

const TEX = { resume: "resume.tex", cover_letter: "cover_letter.tex" } as const;

const readIf = (path: string) => (existsSync(path) ? readFileSync(path, "utf8") : null);

export type LoadedPacket = {
  dir: string;
  packet: Packet | null;
  /** Why packet.json couldn't be read, if it exists but doesn't parse. */
  packetError: string | null;
  draft: FailedDraft | null;
  hashes: PacketHashes;
  /** The .tex files as they are on disk. */
  tex: { resume: string | null; cover_letter: string | null };
};

export function loadPacket(outDir: string, id: string): LoadedPacket {
  const dir = join(outDir, id);
  const packetText = readIf(join(dir, "packet.json"));
  const draftText = readIf(join(dir, "draft-failed.json"));
  let packet: Packet | null = null;
  let packetError: string | null = null;
  if (packetText !== null) {
    try {
      packet = packetSchema.parse(JSON.parse(packetText));
    } catch (err) {
      packetError = `packet.json can't be read: ${err instanceof Error ? err.message : err}`;
    }
  }
  let draft: FailedDraft | null = null;
  if (draftText !== null) {
    try {
      draft = failedDraftSchema.parse(JSON.parse(draftText));
    } catch {
      // A failed draft that can't be read is just not offered.
    }
  }
  const tex = { resume: readIf(join(dir, TEX.resume)), cover_letter: readIf(join(dir, TEX.cover_letter)) };
  const hash = (t: string | null) => (t === null ? null : sha256(t));
  return {
    dir,
    packet,
    packetError,
    draft,
    tex,
    hashes: { packet: hash(packetText), draft: hash(draftText), resume: hash(tex.resume), cover_letter: hash(tex.cover_letter) },
  };
}

/**
 * Whether each .tex differs from what the packet's output renders to, i.e. was edited by hand. With
 * `texHashes` that's a hash comparison. Older packets have none, so the output is rendered again
 * (dated when it was tailored) and compared; a changed bank or contact detail also makes that differ,
 * which errs toward not overwriting the owner's work.
 */
export function handEdited(
  loaded: LoadedPacket,
  render: (packet: Packet) => PacketFiles | null,
): { resume: boolean; cover_letter: boolean } {
  const { packet, tex } = loaded;
  if (!packet) return { resume: false, cover_letter: false };
  if (packet.texHashes) {
    return {
      resume: tex.resume !== null && sha256(tex.resume) !== packet.texHashes.resume,
      cover_letter: tex.cover_letter !== null && sha256(tex.cover_letter) !== packet.texHashes.cover_letter,
    };
  }
  const files = render(packet);
  return {
    resume: tex.resume !== null && (files === null || files["resume.tex"] !== tex.resume),
    cover_letter: tex.cover_letter !== null && (files === null || files["cover_letter.tex"] !== tex.cover_letter),
  };
}

/** Postings with a packet or a failed draft in `outDir`. */
export function packetIds(outDir: string): string[] {
  if (!existsSync(outDir)) return [];
  return readdirSync(outDir).filter(
    (d) => POSTING_ID.test(d) && (existsSync(join(outDir, d, "packet.json")) || existsSync(join(outDir, d, "draft-failed.json"))),
  );
}

/** Removes every out/<id>/preview/ left from an earlier run (a tab closed mid-edit, say). */
export function clearPreviews(outDir: string): void {
  if (!existsSync(outDir)) return;
  for (const d of readdirSync(outDir)) if (POSTING_ID.test(d)) rmSync(join(outDir, d, "preview"), { recursive: true, force: true });
}

export const SUPERSEDED = Symbol("superseded");

/** A save found the packet changed on disk while it compiled (a tailor run finishing, say); nothing was written. */
export class ChangedOnDisk extends Error {
  constructor() {
    super("The packet's files changed on disk while this save compiled (a tailor run, or an edit elsewhere). Reload to see them; nothing was saved.");
  }
}

type Waiting = { task: () => Promise<unknown>; kind: "preview" | "save"; resolve: (v: unknown) => void; reject: (e: unknown) => void };

/**
 * One compile per posting at a time: two in one directory would overwrite each other's .aux and
 * .pdf. A request that arrives while one runs waits; a newer one replaces it, so at most one waits
 * and it's always the newest. A replaced request resolves to SUPERSEDED. A preview never replaces a
 * waiting save, which compiles the newest text anyway; it resolves to SUPERSEDED instead.
 */
export class CompileQueue {
  private running = new Set<string>();
  private waiting = new Map<string, Waiting>();

  run<T>(key: string, task: () => Promise<T>, kind: "preview" | "save" = "preview"): Promise<T | typeof SUPERSEDED> {
    return new Promise((resolve, reject) => {
      const entry = { task, kind, resolve: resolve as (v: unknown) => void, reject };
      if (!this.running.has(key)) return this.start(key, entry);
      const waiting = this.waiting.get(key);
      if (waiting?.kind === "save" && kind === "preview") return resolve(SUPERSEDED);
      waiting?.resolve(SUPERSEDED);
      this.waiting.set(key, entry);
    });
  }

  private start(key: string, entry: Waiting): void {
    this.running.add(key);
    entry
      .task()
      .then(entry.resolve, entry.reject)
      .finally(() => {
        this.running.delete(key);
        const next = this.waiting.get(key);
        if (next) {
          this.waiting.delete(key);
          this.start(key, next);
        }
      });
  }
}

export type Compile = (dir: string, name: string) => Promise<{ pages: number | null }>;

/** Renders and compiles both documents into out/<id>/preview/. Throws with LaTeX's error if either fails. */
export async function compilePreview(dir: string, files: PacketFiles, compile: Compile): Promise<{ pages: number | null }> {
  const preview = join(dir, "preview");
  mkdirSync(preview, { recursive: true });
  for (const name of ["resume", "cover_letter"] as const) writeFileSync(join(preview, `${name}.tex`), files[`${name}.tex`]);
  const resume = await compile(preview, "resume");
  await compile(preview, "cover_letter");
  return { pages: resume.pages };
}

/**
 * Saves an edited output as the packet: compiles in preview/, then moves the .tex and .pdf files
 * into place and writes the Markdown files and packet.json. Nothing in the packet changes unless
 * both documents compile. Removes the failed draft and its text, which the packet replaces.
 */
export async function savePacket(a: {
  dir: string;
  base: { posting: Packet["posting"]; track: Track; model: string; createdAt: string };
  output: TailorOutput;
  notes: string[];
  warnings: string[];
  bank: Bank;
  bankHash: string;
  templates: LoadedTemplates;
  contact: Contact;
  questions: string[];
  compile: Compile;
  now: Date;
  /** Whether the packet's files are still as the editor loaded them; checked again once the compile is done. */
  unchanged: () => boolean;
}): Promise<{ packet: Packet; pages: number | null }> {
  const files = renderPacket({
    bank: a.bank,
    output: a.output,
    track: a.base.track,
    templates: a.templates,
    contact: a.contact,
    company: a.base.posting.company,
    date: new Date(a.base.createdAt),
    questions: a.questions,
  });
  const { pages } = await compilePreview(a.dir, files, a.compile);
  if (!a.unchanged()) throw new ChangedOnDisk();
  const preview = join(a.dir, "preview");
  for (const f of ["resume.tex", "resume.pdf", "cover_letter.tex", "cover_letter.pdf"]) renameSync(join(preview, f), join(a.dir, f));
  writeAtomically(join(a.dir, "cover_letter.md"), files["cover_letter.md"]);
  writeAtomically(join(a.dir, "screening_answers.md"), files["screening_answers.md"]);
  const packet: Packet = {
    ...a.base,
    bankHash: a.bankHash,
    notes: a.notes,
    output: a.output,
    texHashes: texHashes(files),
    editedAt: a.now.toISOString(),
    warnings: a.warnings,
  };
  writeAtomically(join(a.dir, "packet.json"), `${JSON.stringify(packet, null, 2)}\n`);
  for (const f of ["draft-failed.json", "verification-failed.txt"]) rmSync(join(a.dir, f), { force: true });
  rmSync(preview, { recursive: true, force: true });
  return { packet, pages };
}

/** Compiles hand-typed LaTeX for one document into out/<id>/preview/. Throws with LaTeX's error if it fails. */
export async function compileTexPreview(dir: string, doc: TexDoc, text: string, compile: Compile): Promise<{ pages: number | null }> {
  const preview = join(dir, "preview");
  mkdirSync(preview, { recursive: true });
  writeFileSync(join(preview, `${doc}.tex`), text);
  return compile(preview, doc);
}

/**
 * Saves hand-typed LaTeX from the raw editor: compiles in preview/, then moves the .tex and .pdf
 * into place. The text is the owner's and is never verified. packet.json is left alone, so its
 * texHashes no longer match and the packet shows as hand-edited until a form save renders it again.
 */
export async function saveTex(dir: string, doc: TexDoc, text: string, compile: Compile, unchanged: () => boolean): Promise<{ pages: number | null }> {
  const { pages } = await compileTexPreview(dir, doc, text, compile);
  if (!unchanged()) throw new ChangedOnDisk();
  const preview = join(dir, "preview");
  for (const ext of ["tex", "pdf"]) renameSync(join(preview, `${doc}.${ext}`), join(dir, `${doc}.${ext}`));
  rmSync(preview, { recursive: true, force: true });
  return { pages };
}
