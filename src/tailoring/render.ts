import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { Bank } from "../scoring/bank.js";
import type { Track } from "../types.js";
import type { LoadedTemplates, Section, TailorOutput } from "./types.js";

/** Contact details, read from env at render time; never stored in the bank or the repo. */
export type Contact = { name: string; address?: string; phone?: string; email?: string; linkedin?: string; website?: string };

export function contactFromEnv(env: NodeJS.ProcessEnv = process.env): Contact {
  const name = env.CONTACT_NAME?.trim();
  if (!name) throw new Error("CONTACT_NAME is not set; add your contact details to .env (see .env.example)");
  const opt = (v: string | undefined) => v?.trim() || undefined;
  return {
    name,
    address: opt(env.CONTACT_ADDRESS),
    phone: opt(env.CONTACT_PHONE),
    email: opt(env.CONTACT_EMAIL),
    linkedin: opt(env.CONTACT_LINKEDIN),
    website: opt(env.CONTACT_WEBSITE),
  };
}

const LATEX_SPECIAL: Record<string, string> = {
  "\\": "\\textbackslash{}",
  "&": "\\&",
  "%": "\\%",
  $: "\\$",
  "#": "\\#",
  _: "\\_",
  "{": "\\{",
  "}": "\\}",
  "~": "\\textasciitilde{}",
  "^": "\\textasciicircum{}",
  // Characters pdflatex's utf8 input doesn't know.
  "→": "\\textrightarrow{}",
  "×": "\\texttimes{}",
  "≈": "$\\approx$",
  "≤": "$\\leq$",
  "≥": "$\\geq$",
  "−": "\\textminus{}",
  "…": "\\ldots{}",
  "•": "\\textbullet{}",
};

/** Escapes text for LaTeX body copy. */
export function escapeLatex(s: string): string {
  return s
    .replace(/[\\&%$#_{}~^→×≈≤≥−…•]/g, (c) => LATEX_SPECIAL[c]!)
    .replace(/[₀-₉]/g, (c) => `\\textsubscript{${c.charCodeAt(0) - 0x2080}}`);
}

/** "EE 201: Digital Electronics" → "Digital Electronics". The bank keeps course codes; resumes show names. */
export function courseName(course: string): string {
  return course.replace(/^[A-Z]{2,5}(\/[A-Z]{2,5})?\s+[\d.]+(\/[\d.]+)?:\s*/, "");
}

function fill(template: string, vars: Record<string, string>): string {
  return template.replace(/\{\{(\w+)\}\}/g, (_, key: string) => {
    if (!(key in vars)) throw new Error(`Template slot {{${key}}} has no value`);
    return vars[key]!;
  });
}

function contactLine(c: Contact): string {
  return [c.address, c.phone, c.email, c.linkedin, c.website]
    .filter((v): v is string => Boolean(v))
    .map(escapeLatex)
    .join(" \\enspace$\\bullet$\\enspace ");
}

const itemize = (items: string[]) =>
  items.length ? ["\\begin{itemize}", ...items.map((i) => `  \\item ${i}`), "\\end{itemize}"] : [];

const place = (location?: string) => (location ? ` | ${escapeLatex(location)}` : "");

/** The resume body: each section in the track's order, built from the template's macros. */
export function resumeBody(bank: Bank, out: TailorOutput, track: Track, templates: LoadedTemplates): string {
  const t = templates.tracks[track]!;
  const heading = (s: Section) => `\\resumesection{${escapeLatex(t.headings[s] ?? templates.headings[s])}}`;
  const degree = (e: Bank["education"][number], datesOnDegreeLine: boolean) => {
    const courses = out.resume.coursework.find((c) => c.education_id === e.id)?.courses ?? [];
    const name = `\\textbf{${escapeLatex(e.degree)}}`;
    return [
      datesOnDegreeLine ? `\\entryline{${name}}{${escapeLatex(e.dates)}}` : `${name}\\par`,
      ...itemize([
        ...(e.gpa ? [`Cumulative GPA: ${escapeLatex(e.gpa)}`] : []),
        ...(courses.length ? [`Relevant Courses: ${courses.map((c) => escapeLatex(courseName(c))).join(", ")}.`] : []),
      ]),
    ];
  };
  const blocks: Record<Section, () => string[][]> = {
    // Consecutive degrees from one school share its line, and each degree shows its own dates.
    education: () => {
      const groups: Bank["education"][] = [];
      for (const e of bank.education) {
        const last = groups.at(-1);
        if (last && last[0]!.school === e.school && last[0]!.location === e.location) last.push(e);
        else groups.push([e]);
      }
      return groups.map((g) => {
        const school = `\\textbf{${escapeLatex(g[0]!.school)}}${place(g[0]!.location)}`;
        if (g.length === 1) return [`\\entryline{${school}}{${escapeLatex(g[0]!.dates)}}`, ...degree(g[0]!, false)];
        return [`${school}\\par`, ...g.flatMap((e) => degree(e, true))];
      });
    },
    // Experience stays in the bank's (reverse-chronological) order; projects keep the model's relevance order.
    experience: () =>
      bank.experience.flatMap((e) => {
        const picked = out.resume.experience.find((x) => x.id === e.id);
        if (!picked?.bullets.length) return [];
        return [[
          `\\entryline{\\textbf{\\textit{${escapeLatex(e.role)},}} \\textbf{${escapeLatex(e.org)}}${place(e.location)}}{${escapeLatex(e.dates)}}`,
          ...itemize(picked.bullets.map((b) => escapeLatex(b.text))),
        ]];
      }),
    projects: () =>
      out.resume.projects.flatMap((picked) => {
        const p = bank.projects.find((x) => x.id === picked.id);
        if (!p || !picked.bullets.length) return [];
        return [[`\\entryline{\\textbf{\\textit{${escapeLatex(p.name)}}}}{${escapeLatex(p.dates ?? "")}}`, ...itemize(picked.bullets.map((b) => escapeLatex(b.text)))]];
      }),
    skills: () => {
      const lines = out.resume.skills
        .filter((s) => s.items.length)
        .map((s) => `\\textbf{${escapeLatex(templates.skill_groups[s.group] ?? s.group)}:} ${s.items.map(escapeLatex).join(", ")}`);
      return lines.length ? [itemize(lines)] : [];
    },
    // Straight from the bank, as written: every publication for this track, in the bank's order.
    publications: () => {
      const lines = bank.publications.filter((p) => !p.tracks.length || p.tracks.includes(track)).map((p) => escapeLatex(p.text));
      return lines.length ? [itemize(lines)] : [];
    },
    honors: () => {
      const lines = bank.education.flatMap((e) =>
        e.honors.map((h) => `${escapeLatex(h.charAt(0).toUpperCase() + h.slice(1))}, ${escapeLatex(e.school)}`),
      );
      return lines.length ? [itemize(lines)] : [];
    },
  };
  const parts: string[] = [];
  for (const section of t.sections) {
    const entries = blocks[section]();
    if (!entries.length) continue;
    parts.push(heading(section), entries.map((e) => e.join("\n")).join("\n\\entrygap\n"));
  }
  return parts.join("\n\n");
}

export function renderResume(bank: Bank, out: TailorOutput, track: Track, templates: LoadedTemplates, contact: Contact): string {
  return fill(templates.resume, {
    name: escapeLatex(contact.name),
    contact: contactLine(contact),
    body: resumeBody(bank, out, track, templates),
  });
}

const longDate = (d: Date) => d.toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric", timeZone: "UTC" });

export function renderCoverLetter(out: TailorOutput, company: string, templates: LoadedTemplates, contact: Contact, now: Date): string {
  return fill(templates.coverLetter, {
    name: escapeLatex(contact.name),
    contact: contactLine(contact),
    date: longDate(now),
    recipient: `Hiring Team\\\\\n${escapeLatex(company)}`,
    body: out.cover_letter.map((p) => escapeLatex(p.text)).join("\n\n"),
  });
}

/** The cover letter as plain text, for editing before it's sent. */
export function coverLetterMarkdown(out: TailorOutput, company: string, contact: Contact, now: Date): string {
  const header = [contact.name, ...[contact.address, contact.phone, contact.email, contact.linkedin, contact.website].filter(Boolean)];
  return [header.join("\n"), longDate(now), `Hiring Team\n${company}`, "Dear Hiring Team,", ...out.cover_letter.map((p) => p.text), `Sincerely,\n${contact.name}`]
    .join("\n\n")
    .concat("\n");
}

export function screeningMarkdown(out: TailorOutput, questions: string[]): string {
  const lines = ["# Screening answers", "", "Drafts drawn only from the experience bank. Edit before pasting.", ""];
  for (const q of questions) {
    const a = out.screening_answers.find((x) => x.question.trim() === q.trim());
    lines.push(`## ${q}`, "");
    if (a?.answer.trim()) lines.push(a.answer.trim(), "", `_Sources: ${a.source_ids.join(", ")}_`, "");
    else lines.push("_The bank doesn't answer this one; it's left for you._", "");
  }
  return lines.join("\n");
}

export type Compiled = { pdf: string; pages: number | null };

const latexArgs = (name: string) => ["-interaction=nonstopmode", "-halt-on-error", "-no-shell-escape", `${name}.tex`];

/**
 * Compiles `<dir>/<name>.tex` to PDF with shell escape off. Throws with the
 * end of the LaTeX log if compilation fails.
 */
export function compileLatex(engine: string, dir: string, name: string): Compiled {
  const r = spawnSync(engine, latexArgs(name), { cwd: dir, encoding: "utf8", timeout: 60_000 });
  if (r.error) throw new Error(`Could not run ${engine}: ${r.error.message}`);
  return compiled(engine, dir, name, r.status, r.stdout);
}

/** `compileLatex` without blocking, for the app's server, where a second of spawnSync would stall every request. */
export function compileLatexAsync(engine: string, dir: string, name: string): Promise<Compiled> {
  return new Promise((resolve, reject) => {
    const child = spawn(engine, latexArgs(name), { cwd: dir, stdio: ["ignore", "pipe", "ignore"], timeout: 60_000 });
    let stdout = "";
    child.stdout.setEncoding("utf8").on("data", (d: string) => (stdout += d));
    child.on("error", (err) => reject(new Error(`Could not run ${engine}: ${err.message}`)));
    child.on("close", (status) => {
      try {
        resolve(compiled(engine, dir, name, status, stdout));
      } catch (err) {
        reject(err);
      }
    });
  });
}

/** The result of a finished compile, from its exit status and log. */
function compiled(engine: string, dir: string, name: string, status: number | null, stdout: string): Compiled {
  const log = existsSync(join(dir, `${name}.log`)) ? readFileSync(join(dir, `${name}.log`), "utf8") : stdout;
  if (status !== 0) {
    const tail = log.split("\n").filter((l) => l.startsWith("!") || l.startsWith("l.")).slice(0, 6).join("\n");
    throw new Error(`${engine} failed on ${name}.tex (log: ${join(dir, `${name}.log`)}):\n${tail}`);
  }
  // LaTeX exits 0 on a document with no pages and leaves any earlier PDF in place, so that PDF isn't this one.
  if (/No pages of output/.test(log) || !existsSync(join(dir, `${name}.pdf`))) {
    throw new Error(`${engine} wrote no PDF for ${name}.tex: the document has no pages (log: ${join(dir, `${name}.log`)})`);
  }
  for (const ext of ["aux", "out", "log"]) rmSync(join(dir, `${name}.${ext}`), { force: true });
  const pages = /Output written on .*?\((\d+) pages?/.exec(log);
  return { pdf: join(dir, `${name}.pdf`), pages: pages ? Number(pages[1]) : null };
}
