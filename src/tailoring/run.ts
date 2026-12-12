import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Config } from "../config.js";
import type { Store } from "../db/store.js";
import type { LoadedBank } from "../scoring/bank.js";
import { DescriptionFetcher, parseAtsJobUrl } from "../scoring/enrich.js";
import { costUsd, type TokenUsage } from "../scoring/types.js";
import type { SourceError, Track } from "../types.js";
import { renderPacket, texHashes } from "./packet.js";
import { compileLatex, renderResume, type Compiled, type Contact } from "./render.js";
import type { FailedDraft, Issue, Packet } from "./schemas.js";
import type { LoadedTemplates, Tailor, TailorOutput } from "./types.js";
import { BankIndex, verifyOutput } from "./verify.js";

export type TailorSummary = {
  postingId: string;
  ok: boolean;
  dir: string;
  track: Track | null;
  attempts: number;
  costUsd: number;
  /** Verification failures from the last attempt, when `ok` is false. */
  problems: string[];
  notes: string[];
  files: string[];
  /** Resume page count, when it was compiled. */
  pages: number | null;
  /** Failures that didn't stop the packet (description lookup, LaTeX). */
  errors: SourceError[];
};

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

/**
 * Phase 3: build an application packet for one posting.
 * 1. pick the track: --track, else the current score's, else the filter's;
 * 2. look up a missing description from the apply link (Greenhouse, Lever, Ashby);
 * 3. ask the model for a packet, verify it against the bank, and compile the
 *    resume in out/<id>/attempt/; retry with the failures listed (or "runs to 2 pages"),
 *    up to `max_attempts`. A verified packet that's still too long is kept, with a note;
 * 4. write out/<id>/ (resume, cover letter, screening answers, packet.json),
 *    compile the PDFs, and mark the posting packet_ready unless it's further along.
 * A packet that never passes verification is not written; the failures go to
 * out/<id>/verification-failed.txt, and the last draft with them to draft-failed.json,
 * which the app's editor can open for repair. A packet that passes removes both.
 */
export async function runTailor(deps: {
  config: Config;
  store: Store;
  bank: LoadedBank;
  templates: LoadedTemplates;
  tailor: Tailor;
  contact: Contact;
  fetcher: DescriptionFetcher;
  postingId: string;
  track?: Track;
  outDir?: string;
  /** Replaced in tests; null skips compiling. */
  compile?: ((dir: string, name: string) => Compiled) | null;
  now?: Date;
  log?: (msg: string) => void;
}): Promise<TailorSummary> {
  const { config, store, bank, templates, tailor } = deps;
  const now = deps.now ?? new Date();
  const log = deps.log ?? console.log;
  const cfg = config.tailoring;
  const engine = cfg.latex_engine;
  const compile = deps.compile === undefined ? (engine ? (dir: string, name: string) => compileLatex(engine, dir, name) : null) : deps.compile;
  const dir = join(deps.outDir ?? "out", deps.postingId);
  const attemptDir = join(dir, "attempt");

  const row = store.application(deps.postingId);
  if (!row) throw new Error(`No posting with id ${deps.postingId}`);
  if (row.closedAt) log(`Note: no source has listed this posting since ${row.closedAt.slice(0, 10)}; it may be closed.`);

  const track = deps.track ?? store.scoreFor(row.id, bank.hash)?.track ?? row.track;
  if (!track) throw new Error(`Posting ${row.id} has no track; pass --track ${Object.keys(templates.tracks).join(" | ")}`);

  const price = config.scoring.budget.prices[tailor.model];
  if (!price) throw new Error(`${tailor.model} has no price in config/scoring.yaml; refusing to call an unpriced model`);

  const runId = store.startRun("tailor", now);
  const errors: SourceError[] = [];
  const summary: TailorSummary = {
    postingId: row.id, ok: false, dir, track, attempts: 0, costUsd: 0, problems: [], notes: [], files: [], pages: null, errors,
  };
  const record = (usage: TokenUsage) => {
    const cost = costUsd(usage, price);
    store.recordUsage({ runId, postingId: row.id, model: tailor.model, usage, costUsd: cost }, now);
    summary.costUsd += cost;
  };

  try {
    let description = row.description;
    const ref = parseAtsJobUrl(row.applyUrl);
    if (!description && !row.enrichedAt && ref) {
      try {
        const found = await deps.fetcher.fetch(ref);
        store.setEnriched(row.id, found, "enriched", now);
        description = found?.description ?? null;
      } catch (err) {
        errors.push({ source: "enrich", target: row.applyUrl, message: message(err) });
      }
    }
    if (!description) log("No description for this posting; tailoring from the title only.");

    const t = templates.tracks[track]!;
    const guidance =
      `${t.lead} Resume sections, in order: ${t.sections.join(", ")}. ` +
      `At most ${t.max_bullets} bullets in all, each at most ${t.max_bullet_words} words (shorten long bullets by leaving details out), ` +
      `at most ${t.max_coursework} courses per degree and ${t.max_coursework_total} in all, ` +
      `and at most ${t.max_skill_items} skills in all (most relevant first; extras are dropped).`;
    const posting = {
      company: row.company,
      title: row.title,
      locations: row.locations,
      description: description ? description.slice(0, cfg.max_description_chars) : null,
    };
    const index = new BankIndex(bank.bank);
    const write = (name: string, text: string) => {
      const path = join(dir, name);
      writeFileSync(path, text);
      if (!summary.files.includes(path)) summary.files.push(path);
    };
    let feedback: string[] = [];
    // The last output that failed verification, saved with the failures so they can be read in context.
    let lastFailed: TailorOutput | null = null;
    let lastIssues: Issue[] = [];
    // The last output that passed verification; kept even if a later attempt fails.
    let passed: TailorOutput | null = null;
    let fits = false;
    const postingInfo = { id: row.id, company: row.company, title: row.title, applyUrl: row.applyUrl, locations: row.locations };
    // Kept for the owner when no attempt passes, including when a later attempt throws (budget, API error).
    const writeFailed = () => {
      mkdirSync(dir, { recursive: true });
      const path = join(dir, "verification-failed.txt");
      writeFileSync(path, `${row.company} — ${row.title}\n\n${summary.problems.map((p) => `- ${p}`).join("\n")}\n${lastFailed ? failedDraft(lastFailed) : ""}`);
      summary.files.push(path);
      if (lastFailed) {
        const draft: FailedDraft = {
          posting: postingInfo, track, model: tailor.model, bankHash: bank.hash, createdAt: now.toISOString(),
          problems: summary.problems, issues: lastIssues, output: lastFailed,
        };
        write("draft-failed.json", `${JSON.stringify(draft, null, 2)}\n`);
      }
    };

    for (let attempt = 1; attempt <= cfg.max_attempts && !fits; attempt++) {
      if (store.monthSpendUsd(now) >= config.scoring.budget.monthly_usd) {
        if (!passed && lastFailed) writeFailed();
        throw new Error(`Monthly LLM budget of $${config.scoring.budget.monthly_usd} reached; tailoring is paused until next month`);
      }
      summary.attempts = attempt;
      let output: TailorOutput;
      try {
        const call = await tailor.generate({ posting, track, guidance, feedback });
        record(call.usage);
        output = call.output;
      } catch (err) {
        const spent = (err as { usage?: TokenUsage }).usage;
        if (spent) record(spent);
        if (!passed && lastFailed) writeFailed();
        throw err;
      }
      const v = verifyOutput(index, output, { track, templates, posting, config: cfg });
      if (v.problems.length) {
        log(`Attempt ${attempt}: ${v.problems.length} verification failure(s).`);
        summary.problems = v.problems;
        feedback = v.problems;
        lastFailed = output;
        lastIssues = v.issues;
        continue;
      }
      passed = v.output;
      summary.problems = [];
      summary.notes = v.notes;
      // Word limits only approximate a page, so the compiled PDF decides.
      if (!compile) break;
      // Compiled apart from the packet, so a run that stops midway leaves an existing packet untouched.
      mkdirSync(attemptDir, { recursive: true });
      writeFileSync(join(attemptDir, "resume.tex"), renderResume(bank.bank, passed, track, templates, deps.contact));
      let pages: number | null = null;
      try {
        pages = compile(attemptDir, "resume").pages;
      } catch {
        break; // reported when the final files are compiled below
      }
      if (pages === null || pages <= 1) {
        fits = true;
      } else {
        log(`Attempt ${attempt}: the resume runs to ${pages} pages.`);
        feedback = [`The resume runs to ${pages} pages and must fit on one. Drop the least relevant bullets or shorten them.`];
      }
    }

    mkdirSync(dir, { recursive: true });
    if (!passed) {
      writeFailed();
      errors.push({ source: "tailor", target: row.id, message: `verification failed after ${summary.attempts} attempt(s)` });
      return summary;
    }
    for (const name of ["verification-failed.txt", "draft-failed.json"]) rmSync(join(dir, name), { force: true });
    summary.problems = [];

    const files = renderPacket({
      bank: bank.bank, output: passed, track, templates, contact: deps.contact, company: row.company, date: now, questions: cfg.screening_questions,
    });
    for (const [name, text] of Object.entries(files)) write(name, text);
    // An earlier packet's PDFs no longer match; one that doesn't compile again is left out, not left stale.
    for (const name of ["resume", "cover_letter"]) rmSync(join(dir, `${name}.pdf`), { force: true });
    const packet: Packet = {
      posting: postingInfo, track, model: tailor.model, bankHash: bank.hash, createdAt: now.toISOString(),
      notes: summary.notes, output: passed, texHashes: texHashes(files), warnings: [],
    };
    write("packet.json", `${JSON.stringify(packet, null, 2)}\n`);
    if (compile) {
      for (const name of ["resume", "cover_letter"]) {
        try {
          const c = compile(dir, name);
          summary.files.push(c.pdf);
          if (name === "resume") summary.pages = c.pages;
        } catch (err) {
          errors.push({ source: "latex", target: name, message: message(err) });
        }
      }
      if (summary.pages !== null && summary.pages > 1) summary.notes.push(`The resume runs to ${summary.pages} pages; trim it in resume.tex.`);
    }
    const status = store.markPacketReady(row.id, now);
    if (status !== "packet_ready") summary.notes.push(`The posting is already ${status}; its status was left unchanged.`);
    summary.ok = true;
    return summary;
  } catch (err) {
    errors.push({ source: "tailor", target: row.id, message: message(err) });
    throw err;
  } finally {
    rmSync(attemptDir, { recursive: true, force: true });
    store.finishRun(runId, { attempts: summary.attempts, ok: Number(summary.ok), costUsd: Math.round(summary.costUsd * 1e6) / 1e6 }, errors, now);
  }
}

/** The failed attempt's text, below its failures in verification-failed.txt. */
function failedDraft(out: TailorOutput): string {
  const lines = ["", "--- Last attempt (not used) ---", "", "Resume bullets:"];
  for (const e of [...out.resume.experience, ...out.resume.projects]) {
    for (const b of e.bullets) lines.push(`- [${b.source_id}] ${b.text}`);
  }
  lines.push("", "Cover letter:");
  out.cover_letter.forEach((p, i) => lines.push(`${i + 1}. [${p.source_ids.join(", ")}] ${p.text}`));
  lines.push("", "Screening answers:");
  for (const a of out.screening_answers) lines.push(`- ${a.question} [${a.source_ids.join(", ")}]`, `  ${a.answer}`);
  return `${lines.join("\n")}\n`;
}
