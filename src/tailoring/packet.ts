import { createHash } from "node:crypto";
import type { Bank } from "../scoring/bank.js";
import type { Track } from "../types.js";
import { coverLetterMarkdown, renderCoverLetter, renderResume, screeningMarkdown, type Contact } from "./render.js";
import type { LoadedTemplates, TailorOutput } from "./types.js";

/** The files a packet's output renders to, besides packet.json and the PDFs. */
export type PacketFiles = { "resume.tex": string; "cover_letter.tex": string; "cover_letter.md": string; "screening_answers.md": string };

export const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

/**
 * Everything `tailor` and the app's editor write from a packet's output. `date` is the cover
 * letter's date: when it was tailored, so re-rendering an unedited packet gives the same text.
 */
export function renderPacket(a: {
  bank: Bank;
  output: TailorOutput;
  track: Track;
  templates: LoadedTemplates;
  contact: Contact;
  company: string;
  date: Date;
  questions: string[];
}): PacketFiles {
  return {
    "resume.tex": renderResume(a.bank, a.output, a.track, a.templates, a.contact),
    "cover_letter.tex": renderCoverLetter(a.output, a.company, a.templates, a.contact, a.date),
    "cover_letter.md": coverLetterMarkdown(a.output, a.company, a.contact, a.date),
    "screening_answers.md": screeningMarkdown(a.output, a.questions),
  };
}

export const texHashes = (files: PacketFiles) => ({ resume: sha256(files["resume.tex"]), cover_letter: sha256(files["cover_letter.tex"]) });
