import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Config } from "../src/config.js";
import { Store } from "../src/db/store.js";
import { DescriptionFetcher } from "../src/scoring/enrich.js";
import { loadBank, parseBank, type LoadedBank } from "../src/scoring/bank.js";
import { anthropicTailor, renderBankForTailoring } from "../src/tailoring/llm.js";
import { compileLatex, contactFromEnv, courseName, escapeLatex, renderResume, resumeBody, screeningMarkdown } from "../src/tailoring/render.js";
import { sha256 } from "../src/tailoring/packet.js";
import { runTailor } from "../src/tailoring/run.js";
import { failedDraftSchema, packetSchema } from "../src/tailoring/schemas.js";
import { loadTemplates, type Tailor, type TailorOutput } from "../src/tailoring/types.js";
import { BankIndex, numbersIn, toolLikeWords, trimLists, unsupportedClaims, verifyOutput } from "../src/tailoring/verify.js";
import { banksUnderTest, EXAMPLE_TEMPLATES, realConfig } from "./helpers.js";

const NOW = new Date("2026-10-29T12:00:00Z");

const BANK_YAML = `
contact: {}
education:
  - id: edu-1
    school: Example University
    degree: B.E., Electrical Engineering
    dates: Expected Jun 2027
    gpa: "3.9"
    honors: [summa cum laude, Dean's List (2024)]
    coursework: ["EE 201: Digital Electronics", "EE 202: Electronics"]
experience:
  - id: exp-app
    org: Startup
    role: Software Engineer
    dates: 2026 – Present
    tracks: [software_data]
    bullets:
      - id: exp-app-b1
        text: Maintained a Jest suite of 2,150 tests checked in GitHub Actions CI on each push.
        skills: [Jest, GitHub Actions]
        metrics: ["2,150 tests"]
      - id: exp-app-b2
        text: Built a nightly export pipeline on SQLite.
        skills: [SQLite]
  - id: exp-nda
    org: Retailer
    role: Data Intern
    dates: 2025
    tracks: [software_data]
    nda: true
    bullets:
      - id: exp-nda-b1
        text: Trained a model to forecast weekly store demand (WSD).
        skills: [Python, machine learning]
projects:
  - id: proj-fpga
    name: FPGA scope (EE 201)
    tracks: [hardware]
    bullets:
      - id: proj-fpga-b1
        text: On a 4-person team, built an FPGA oscilloscope in VHDL reading a 10-bit ADC over SPI.
        skills: [VHDL, FPGA, SPI]
skills:
  languages: [TypeScript, Python, VHDL]
  tools: [Git, SQLite]
`;

const bank: LoadedBank = parseBank(BANK_YAML);
const index = new BankIndex(bank.bank);
const config = realConfig();
const templates = loadTemplates(EXAMPLE_TEMPLATES);
const posting = { company: "Acme Robotics", title: "Software Engineer, New Grad" };

function good(overrides: Partial<TailorOutput["resume"]> = {}): TailorOutput {
  return {
    resume: {
      coursework: [{ education_id: "edu-1", courses: ["EE 201: Digital Electronics"] }],
      experience: [
        {
          id: "exp-app",
          bullets: [
            { source_id: "exp-app-b1", text: "Kept 2,150 Jest tests green in GitHub Actions CI." },
            { source_id: "exp-app-b2", text: "Built a nightly SQLite export pipeline." },
          ],
        },
        { id: "exp-nda", bullets: [{ source_id: "exp-nda-b1", text: "Trained a model to forecast weekly store demand (WSD)." }] },
      ],
      projects: [{ id: "proj-fpga", bullets: [{ source_id: "proj-fpga-b1", text: "Built a VHDL FPGA oscilloscope on a 4-person team." }] }],
      skills: [{ group: "languages", items: ["TypeScript", "Python"] }],
      ...overrides,
    },
    cover_letter: [
      { text: "I'm applying for the Software Engineer, New Grad role at Acme Robotics.", source_ids: ["edu-1"] },
      { text: "At my startup I maintained 2,150 tests in CI.", source_ids: ["exp-app-b1"] },
    ],
    screening_answers: [
      { question: "Why are you interested in this role?", answer: "I build mobile software in TypeScript.", source_ids: ["skills", "exp-app"] },
    ],
  };
}

const verify = (out: TailorOutput, track: "software_data" | "hardware" = "software_data") =>
  verifyOutput(index, out, { track, templates, posting, config: config.tailoring });

describe("claim checks", () => {
  it("normalizes numbers and number words", () => {
    expect(numbersIn("2,150 tests on a two-person team, 96.8–98.1%, p50 3.2 s, billions of graphs")).toEqual(
      new Set(["2150", "2", "96.8", "98.1", "50", "3.2", "billions"]),
    );
    // "one" reads as prose, not a count.
    expect(numbersIn("one of the reasons")).toEqual(new Set());
  });

  it("spots tool-like words but not ordinary ones", () => {
    expect(toolLikeWords("Used PyTorch, Node.js, C++, C#, AWS and .NET to build iOS apps. The U.S. team, e.g. I.", config.tailoring.not_technology)).toEqual([
      "PyTorch", "Node.js", "C++", "C#", "AWS", ".NET", "iOS",
    ]);
  });

  it("flags numbers, configured terms, and tool-like words the source lacks", () => {
    const cfg = config.tailoring;
    expect(unsupportedClaims("Built it in Rust with Kubernetes for 3 teams.", "Built it.", cfg)).toEqual([
      'adds the number "3"', 'adds "Rust"', 'adds "Kubernetes"',
    ]);
    expect(unsupportedClaims("Shipped APIs with GraphQL.", "shipped an API", cfg)).toEqual(['adds "GraphQL"']);
    expect(unsupportedClaims("Wrote C++ and C.", "Wrote C++.", cfg)).toEqual(['adds "C"']);
    // Configured terms that are capitalized names match case-sensitively, so ordinary words pass.
    expect(unsupportedClaims("Helped the team go live in spring.", "Helped the team go live.", cfg)).toEqual([]);
    expect(unsupportedClaims("Fit a regression.", "Fit a curve.", cfg)).toEqual(['adds "regression"']);
  });

  it("accepts a configured abbreviation when the source has its full form", () => {
    const cfg = config.tailoring;
    expect(unsupportedClaims("Built ML models.", "machine-learning projects", cfg)).toEqual([]);
    expect(unsupportedClaims("Built ML models.", "data analysis", cfg)).toEqual(['adds "ML"']);
    expect(unsupportedClaims("Excited by your AI work.", "Machine learning", cfg)).toEqual(['adds "AI"']);
  });

  it.each(banksUnderTest())("passes every bullet of the $name verbatim (no false positives on the owner's own words)", ({ path, config: own }) => {
    const realIndex = new BankIndex(loadBank(path).bank);
    const failures = [...realIndex.bullets].flatMap(([id, b]) => unsupportedClaims(b.text, b.source, own.tailoring).map((p) => `${id}: ${p}`));
    expect(failures).toEqual([]);
  });
});

describe("verification", () => {
  it("passes a packet that only rephrases", () => {
    const v = verify(good());
    expect(v.problems).toEqual([]);
  });

  it("rejects bullets with no valid source, from another entry, or reused", () => {
    const out = good({
      experience: [
        {
          id: "exp-app",
          bullets: [
            { source_id: "exp-app-b9", text: "Did things." },
            { source_id: "proj-fpga-b1", text: "Built an FPGA oscilloscope." },
            { source_id: "exp-app-b2", text: "Built a SQLite pipeline." },
            { source_id: "exp-app-b2", text: "Built an offline pipeline." },
          ],
        },
        { id: "exp-nope", bullets: [] },
      ],
    });
    const { problems } = verify(out);
    expect(problems).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/source id "exp-app-b9" is not a bullet of exp-app/),
        expect.stringMatching(/source id "proj-fpga-b1" is not a bullet of exp-app/),
        expect.stringMatching(/exp-app-b2 is used twice/),
        expect.stringMatching(/"exp-nope" is not a experience id/),
      ]),
    );
  });

  it("rejects a bullet that adds a number or a tool", () => {
    const out = good();
    out.resume.experience[0]!.bullets[0]!.text = "Kept 1,500 Jest tests green in GitHub Actions CI.";
    out.resume.experience[0]!.bullets[1]!.text = "Built a nightly PostgreSQL pipeline with Redis.";
    const { problems } = verify(out);
    expect(problems).toEqual([
      expect.stringMatching(/exp-app-b1.*adds the number "1500"/),
      expect.stringMatching(/exp-app-b2.*adds "Redis"/),
      expect.stringMatching(/exp-app-b2.*adds "PostgreSQL"/),
    ]);
  });

  it("uses NDA bullets exactly as written, whatever the model wrote", () => {
    const out = good();
    out.resume.experience[1]!.bullets[0]!.text = "Built an XGBoost model that lifted WSD 30%.";
    const v = verify(out);
    expect(v.problems).toEqual([]);
    expect(v.output.resume.experience[1]!.bullets[0]!.text).toBe("Trained a model to forecast weekly store demand (WSD).");
    expect(v.notes).toEqual([expect.stringMatching(/exp-nda-b1 is under NDA/)]);
    // The input isn't modified.
    expect(out.resume.experience[1]!.bullets[0]!.text).toMatch(/XGBoost/);
  });

  it("holds prose about an NDA entry to its bullet text", () => {
    const out = good();
    out.screening_answers[0] = {
      question: "Describe a project.",
      answer: "At the retailer I built a gradient boosting model on 2 years of data.",
      source_ids: ["exp-nda"],
    };
    expect(verify(out).problems).toEqual([
      expect.stringMatching(/adds the number "2"/),
      expect.stringMatching(/adds "gradient boosting"/),
    ]);
  });

  it("requires prose to cite real sources, and allows the company and title", () => {
    const out = good();
    out.cover_letter.push({ text: "I have 5 years of Rust.", source_ids: [] });
    out.cover_letter.push({ text: "Hello.", source_ids: ["made-up"] });
    expect(verify(out).problems).toEqual([
      "cover letter paragraph 3: cites no sources",
      'cover letter paragraph 3: adds the number "5"',
      'cover letter paragraph 3: adds "Rust"',
      'cover letter paragraph 4: source id "made-up" is not in the bank',
    ]);
  });

  it("requires coursework and skills copied exactly from the bank", () => {
    const { problems } = verify(
      good({
        coursework: [{ education_id: "edu-1", courses: ["Digital Electronics"] }, { education_id: "edu-9", courses: [] }],
        skills: [{ group: "languages", items: ["Rust"] }, { group: "cloud", items: ["AWS"] }, { group: "constructor", items: ["x"] }],
      }),
    );
    expect(problems).toEqual([
      'coursework: "Digital Electronics" is not listed under edu-1',
      'coursework: "edu-9" is not an education id in the bank',
      'skills: "Rust" is not listed under languages',
      'skills: "cloud" is not a skills group in the bank',
      'skills: "constructor" is not a skills group in the bank',
    ]);
  });

  it("limits bullet length, except for NDA bullets used as written", () => {
    const out = good();
    out.resume.experience[0]!.bullets[1]!.text = `Built ${"a nightly SQLite export pipeline ".repeat(5)}SQLite pipeline`;
    out.resume.experience[1]!.bullets[0]!.text = "x";
    // 28 words passes, and so does a 1-word rewrite of an NDA bullet, since it's replaced.
    expect(verify(out).problems).toEqual([]);
    out.resume.experience[0]!.bullets[1]!.text += " on device.";
    expect(verify(out).problems).toEqual([expect.stringMatching(/\(exp-app-b2\): 30 words; the limit is 28/)]);
  });

  it("cuts coursework (per degree and in all) and skills to the model's first picks", () => {
    const out = good({
      coursework: [
        { education_id: "a", courses: ["a1", "a2", "a3", "a4", "a5"] },
        { education_id: "b", courses: ["b1", "b2", "b3"] },
        { education_id: "c", courses: ["c1", "c2"] },
      ],
      skills: [{ group: "languages", items: ["L1", "L2", "L3"] }, { group: "tools", items: ["T1", "T2", "T3"] }],
    });
    const notes = trimLists(out, { max_coursework: 4, max_coursework_total: 8, max_skill_items: 4 });
    expect(out.resume.coursework.map((c) => c.courses)).toEqual([["a1", "a2", "a3", "a4"], ["b1", "b2", "b3"], ["c1"]]);
    expect(out.resume.skills.map((s) => s.items)).toEqual([["L1", "L2", "L3"], ["T1"]]);
    expect(notes).toEqual([
      "Dropped 1 course(s) under a to fit the limits: a5.",
      "Dropped 1 course(s) under c to fit the limits: c2.",
      "Dropped 2 tools skill(s) to fit the limit: T2; T3.",
    ]);
  });

  it("enforces the track's bullet limit and the banned patterns", () => {
    const strict = { ...templates, tracks: { ...templates.tracks, software_data: { ...templates.tracks.software_data!, max_bullets: 2 } } };
    const out = good();
    out.cover_letter[0]!.text = "As a co-founder of a startup, I'm applying to Acme Robotics.";
    const { problems, issues } = verifyOutput(index, out, { track: "software_data", templates: strict, posting, config: config.tailoring });
    expect(problems).toEqual([
      "resume has 4 bullets; the software_data limit is 2",
      'cover letter paragraph 1: uses "co-founder", which the bank doesn\'t support',
    ]);
    expect(issues.map((i) => [i.kind, i.at])).toEqual([
      ["limit", { part: "resume" }],
      ["evidence", { part: "cover_letter", paragraph: 0 }],
    ]);
  });

  it("places each problem and tells evidence from limits", () => {
    const out = good();
    const app = out.resume.experience[0]!;
    app.bullets[0]!.text = "Built a mobile app in Rust.";
    app.bullets.push({ source_id: app.bullets[1]!.source_id, text: "Again." });
    app.bullets.push({ source_id: "exp-app-b9", text: "Unknown." });
    out.resume.skills[0]!.items.push("Haskell");
    out.screening_answers[0]!.source_ids = [];
    const kinds = verify(out).issues.map((i) => [i.kind, i.at, i.message.replace(/^.*?: /, "")]);
    expect(kinds).toEqual(
      expect.arrayContaining([
        ["evidence", { part: "bullet", section: "experience", entry: 0, bullet: 0 }, expect.stringContaining('adds "Rust"')],
        ["limit", { part: "bullet", section: "experience", entry: 0, bullet: 2 }, expect.stringContaining("is used twice")],
        ["evidence", { part: "bullet", section: "experience", entry: 0, bullet: 3 }, expect.stringContaining("is not a bullet of exp-app")],
        ["evidence", { part: "skills", index: 0 }, '"Haskell" is not listed under languages'],
        ["evidence", { part: "screening", answer: 0 }, "cites no sources"],
      ]),
    );
  });
});

describe("rendering", () => {
  it("escapes LaTeX specials and characters pdflatex doesn't know", () => {
    expect(escapeLatex("R&D 50% $5 #1 a_b {x} ~ ^ \\")).toBe(
      "R\\&D 50\\% \\$5 \\#1 a\\_b \\{x\\} \\textasciitilde{} \\textasciicircum{} \\textbackslash{}",
    );
    expect(escapeLatex("T₁ 0.82 → 0.999, 640×480")).toBe("T\\textsubscript{1} 0.82 \\textrightarrow{} 0.999, 640\\texttimes{}480");
  });

  it("shows course names without codes", () => {
    expect(courseName("EE 201: Digital Electronics")).toBe("Digital Electronics");
    expect(courseName("MATH/PHYS 450: Senior Project — Numerical Methods (2 terms)")).toBe("Senior Project — Numerical Methods (2 terms)");
    expect(courseName("PHYS 41.02: Topics in Optics")).toBe("Topics in Optics");
  });

  it("builds sections in the track's order, with headers from the bank", () => {
    const sw = resumeBody(bank.bank, good(), "software_data", templates);
    const hw = resumeBody(bank.bank, good(), "hardware", templates);
    const order = (body: string) => [...body.matchAll(/\\resumesection\{([^}]*)\}/g)].map((m) => m[1]);
    expect(order(sw)).toEqual(["EDUCATION", "EXPERIENCES", "PROJECTS", "TECHNICAL SKILLS", "HONORS AND AWARDS"]);
    expect(order(hw)).toEqual(["EDUCATION", "ENGINEERING PROJECTS", "EXPERIENCES", "TECHNICAL SKILLS", "HONORS AND AWARDS"]);
    expect(sw).toContain("\\entryline{\\textbf{\\textit{Software Engineer,}} \\textbf{Startup}}{2026 – Present}");
    expect(sw).toContain("Cumulative GPA: 3.9");
    expect(sw).toContain("Relevant Courses: Digital Electronics.");
    expect(sw).toContain("\\textbf{Languages:} TypeScript, Python");
    expect(sw).toContain("Summa cum laude, Example University");
  });

  it("puts consecutive degrees from one school under one school line", () => {
    const twoDegrees = parseBank(
      BANK_YAML.replace(
        "education:\n",
        "education:\n  - id: edu-0\n    school: Example University\n    degree: M.Eng., Computer Engineering\n    dates: Expected Jun 2027\n",
      ),
    ).bank;
    const body = resumeBody(twoDegrees, good(), "software_data", templates);
    expect(body).toContain(
      "\\textbf{Example University}\\par\n\\entryline{\\textbf{M.Eng., Computer Engineering}}{Expected Jun 2027}\n" +
        "\\entryline{\\textbf{B.E., Electrical Engineering}}{Expected Jun 2027}",
    );
    expect(body.match(/Example University}/g)).toHaveLength(1);
  });

  it("takes contact details from env only, and requires a name", () => {
    expect(() => contactFromEnv({})).toThrow(/CONTACT_NAME/);
    const tex = renderResume(bank.bank, good(), "software_data", templates, contactFromEnv({ CONTACT_NAME: "Pat Doe", CONTACT_EMAIL: "pat@example.com" }));
    expect(tex).toContain("\\textbf{ Pat Doe }");
    expect(tex).toContain("pat@example.com");
    expect(tex).not.toMatch(/\{\{\w+\}\}/);
  });

  it("leaves unanswerable screening questions for the owner", () => {
    const md = screeningMarkdown(good(), ["Why are you interested in this role?", "Are you authorized to work in the US?"]);
    expect(md).toContain("I build mobile software in TypeScript.\n\n_Sources: skills, exp-app_");
    expect(md).toMatch(/## Are you authorized to work in the US\?\n\n_The bank doesn't answer this one/);
  });

  const hasLatex = spawnSync("pdflatex", ["--version"]).status === 0;
  it.skipIf(!hasLatex)("compiles the real templates to a one-page PDF", () => {
    const dir = mkdtempSync(join(tmpdir(), "tailor-"));
    try {
      const tex = renderResume(bank.bank, good(), "software_data", templates, { name: "Pat Doe", email: "pat@example.com" });
      writeFileSync(join(dir, "resume.tex"), tex);
      const c = compileLatex("pdflatex", dir, "resume");
      expect(existsSync(c.pdf)).toBe(true);
      expect(c.pages).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.skipIf(!hasLatex)("refuses a document with no pages rather than an earlier PDF", () => {
    const dir = mkdtempSync(join(tmpdir(), "tailor-"));
    try {
      writeFileSync(join(dir, "resume.pdf"), "earlier");
      writeFileSync(join(dir, "resume.tex"), "\\documentclass{article}\\begin{document}\\end{document}\n");
      expect(() => compileLatex("pdflatex", dir, "resume")).toThrow(/wrote no PDF/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("anthropicTailor", () => {
  it("sends the bank as a cached system prompt and the posting, questions, and feedback as the request", async () => {
    const calls: Record<string, unknown>[] = [];
    const client = {
      messages: {
        parse: async (params: Record<string, unknown>) => {
          calls.push(params);
          return { parsed_output: good(), usage: { input_tokens: 900, output_tokens: 2500, cache_creation_input_tokens: 6000, cache_read_input_tokens: null } };
        },
      },
    };
    const tailor = anthropicTailor({ apiKey: "k", model: "claude-opus-5-5", bank: bank.bank, profile: { ...realConfig().profile, tailoring_notes: ["Never call the candidate a founder or co-founder."] }, questions: ["Why us?"], maxTokens: 16000, effort: "medium", client: client as never });
    const call = await tailor.generate({
      posting: { ...posting, locations: ["Boston, MA"], description: "Build robots." },
      track: "software_data",
      guidance: "Lead with the app.",
      feedback: ['adds "Rust"'],
    });
    expect(call.usage).toEqual({ input: 900, output: 2500, cacheWrite: 6000, cacheRead: 0 });
    const params = calls[0] as { model: string; max_tokens: number; system: { text: string; cache_control: unknown }[]; messages: { content: string }[] };
    expect(params).toMatchObject({ model: "claude-opus-5-5", max_tokens: 16000, output_config: { effort: "medium" } });
    expect(params.system[0]!.cache_control).toEqual({ type: "ephemeral" });
    expect(params.system[0]!.text).toContain("[exp-nda] Data Intern, Retailer (2025); tracks: software_data; under NDA");
    expect(params.system[0]!.text).toContain("Never call the candidate a founder or co-founder");
    const content = params.messages[0]!.content;
    expect(content).toMatch(/^Track: software_data\nLead with the app\.\n\n<posting>\nCompany: Acme Robotics/);
    expect(content).toContain("Screening questions:\n- Why us?");
    expect(content).toContain('Your previous attempt failed these checks. Fix every one:\n- adds "Rust"');
  });

  it("renders bullet skills so the model knows what each bullet supports", () => {
    expect(renderBankForTailoring(bank.bank)).toContain("  - [exp-app-b2] Built a nightly export pipeline on SQLite. (skills: SQLite)");
  });
});

describe("tailor run", () => {
  let store: Store;
  let out: string;
  let cfg: Config;

  beforeEach(() => {
    store = new Store(":memory:");
    out = mkdtempSync(join(tmpdir(), "tailor-out-"));
    cfg = config;
    store.db
      .prepare(
        `INSERT INTO postings (id, company, title, locations, description, apply_url, status, track, first_seen_at, last_seen_at)
         VALUES ('abc123def456', 'Acme Robotics', 'Software Engineer, New Grad', '["Boston, MA"]', 'Build robots.',
                 'https://acme.example/jobs/1', 'included', 'hardware', 't', 't')`,
      )
      .run();
  });
  afterEach(() => {
    store.close();
    rmSync(out, { recursive: true, force: true });
  });

  function fakeTailor(outputs: TailorOutput[]): Tailor & { requests: Parameters<Tailor["generate"]>[0][] } {
    const requests: Parameters<Tailor["generate"]>[0][] = [];
    return {
      model: "claude-opus-5-5",
      requests,
      async generate(req) {
        requests.push(req);
        return { output: outputs[Math.min(requests.length - 1, outputs.length - 1)]!, usage: { input: 1000, output: 3000, cacheWrite: 6000, cacheRead: 0 } };
      },
    };
  }

  const fetcher = new DescriptionFetcher({ getJson: async () => ({}) } as never);
  const run = (tailor: Tailor, extra: { track?: "software_data" } = {}) =>
    runTailor({
      config: cfg, store, bank, templates, tailor, fetcher,
      contact: { name: "Pat Doe" }, postingId: "abc123def456", outDir: out, compile: null, now: NOW, log: () => {}, ...extra,
    });

  it("retries with the failures, then writes the packet and marks it packet_ready", async () => {
    const bad = good();
    bad.resume.experience[0]!.bullets[0]!.text = "Kept 2,000 tests green.";
    const tailor = fakeTailor([bad, good()]);
    const s = await run(tailor, { track: "software_data" });
    expect(s).toMatchObject({ ok: true, attempts: 2, track: "software_data", problems: [] });
    expect(tailor.requests[1]!.feedback).toEqual([expect.stringMatching(/adds the number "2000"/)]);
    expect(tailor.requests[0]!.guidance).toMatch(/^Lead with the campus software job.*At most 12 bullets in all, each at most 28 words/);
    const dir = join(out, "abc123def456");
    expect(readFileSync(join(dir, "resume.tex"), "utf8")).toContain("Kept 2,150 Jest tests green in GitHub Actions CI.");
    expect(readFileSync(join(dir, "cover_letter.md"), "utf8")).toMatch(/^Pat Doe\n\nOctober 29, 2026\n\nHiring Team\nAcme Robotics\n\nDear Hiring Team,/);
    expect(JSON.parse(readFileSync(join(dir, "packet.json"), "utf8"))).toMatchObject({ track: "software_data", bankHash: bank.hash });
    expect(store.application("abc123def456")?.status).toBe("packet_ready");
    // 2 × (1000 × 4 + 3000 × 20 + 6000 × 5) / 1e6 at Opus 5.5 prices
    expect(s.costUsd).toBeCloseTo(0.188, 10);
    expect(store.monthSpendUsd(NOW)).toBeCloseTo(0.188, 10);
  });

  it("asks for a shorter resume when it compiles past one page", async () => {
    const tailor = fakeTailor([good(), good()]);
    const pages = [2, 1, 1, 1];
    const compiled: string[] = [];
    const s = await runTailor({
      config: cfg, store, bank, templates, tailor, fetcher, contact: { name: "Pat Doe" }, postingId: "abc123def456",
      outDir: out, now: NOW, log: () => {},
      compile: (dir, name) => {
        compiled.push(name);
        return { pdf: join(dir, `${name}.pdf`), pages: name === "resume" ? pages.shift()! : 1 };
      },
    });
    expect(s).toMatchObject({ ok: true, attempts: 2, pages: 1, notes: [] });
    expect(tailor.requests[1]!.feedback).toEqual(["The resume runs to 2 pages and must fit on one. Drop the least relevant bullets or shorten them."]);
    expect(compiled).toEqual(["resume", "resume", "resume", "cover_letter"]);
    expect(existsSync(join(out, "abc123def456", "attempt"))).toBe(false);
  });

  it("leaves an existing packet untouched when a re-tailor stops midway", async () => {
    const dir = join(out, "abc123def456");
    mkdirSync(dir, { recursive: true });
    for (const name of ["resume.tex", "resume.pdf", "packet.json"]) writeFileSync(join(dir, name), "old");
    let calls = 0;
    const tailor: Tailor = {
      model: "claude-opus-5-5",
      async generate() {
        if (++calls > 1) throw new Error("API error");
        return { output: good(), usage: { input: 0, output: 0, cacheWrite: 0, cacheRead: 0 } };
      },
    };
    const compiledIn: string[] = [];
    await expect(
      runTailor({
        config: cfg, store, bank, templates, tailor, fetcher, contact: { name: "Pat Doe" }, postingId: "abc123def456",
        outDir: out, now: NOW, log: () => {},
        compile: (d, name) => {
          compiledIn.push(d);
          writeFileSync(join(d, `${name}.pdf`), "new");
          return { pdf: join(d, `${name}.pdf`), pages: 2 };
        },
      }),
    ).rejects.toThrow(/API error/);
    expect(compiledIn).toEqual([join(dir, "attempt")]);
    for (const name of ["resume.tex", "resume.pdf", "packet.json"]) expect(readFileSync(join(dir, name), "utf8")).toBe("old");
    expect(existsSync(join(dir, "attempt"))).toBe(false);
  });

  it("leaves no earlier PDF beside a re-tailored packet whose PDF doesn't compile", async () => {
    const dir = join(out, "abc123def456");
    mkdirSync(dir, { recursive: true });
    for (const name of ["resume.pdf", "cover_letter.pdf"]) writeFileSync(join(dir, name), "old");
    const s = await runTailor({
      config: cfg, store, bank, templates, tailor: fakeTailor([good()]), fetcher, contact: { name: "Pat Doe" },
      postingId: "abc123def456", outDir: out, now: NOW, log: () => {},
      compile: (d, name) => {
        if (name === "cover_letter") throw new Error("pdflatex failed on cover_letter.tex");
        writeFileSync(join(d, `${name}.pdf`), "new");
        return { pdf: join(d, `${name}.pdf`), pages: 1 };
      },
    });
    expect(s.errors).toEqual([expect.objectContaining({ source: "latex", target: "cover_letter" })]);
    expect(readFileSync(join(dir, "resume.pdf"), "utf8")).toBe("new");
    expect(existsSync(join(dir, "cover_letter.pdf"))).toBe(false);
  });

  it("never moves a status that's further along back to packet_ready", async () => {
    store.setApplicationStatus("abc123def456", "applied", NOW);
    const s = await run(fakeTailor([good()]));
    expect(s.ok).toBe(true);
    expect(s.notes).toContain("The posting is already applied; its status was left unchanged.");
    expect(store.application("abc123def456")?.status).toBe("applied");
  });

  it("keeps a verified packet that's still too long, with a note", async () => {
    const s = await runTailor({
      config: cfg, store, bank, templates, tailor: fakeTailor([good()]), fetcher, contact: { name: "Pat Doe" },
      postingId: "abc123def456", outDir: out, now: NOW, log: () => {},
      compile: (dir, name) => ({ pdf: join(dir, `${name}.pdf`), pages: name === "resume" ? 2 : 1 }),
    });
    expect(s).toMatchObject({ ok: true, attempts: 2, pages: 2, notes: ["The resume runs to 2 pages; trim it in resume.tex."] });
  });

  it("uses the posting's track when there's no score or override", async () => {
    const s = await run(fakeTailor([good()]));
    expect(s.track).toBe("hardware");
  });

  it("writes nothing but the failures when every attempt fails verification", async () => {
    const bad = good();
    bad.cover_letter[0]!.source_ids = [];
    store.setApplicationStatus("abc123def456", "shortlisted", NOW);
    const s = await run(fakeTailor([bad]));
    expect(s).toMatchObject({ ok: false, attempts: 2 });
    const dir = join(out, "abc123def456");
    expect(existsSync(join(dir, "resume.tex"))).toBe(false);
    const failed = readFileSync(join(dir, "verification-failed.txt"), "utf8");
    expect(failed).toMatch(/cites no sources/);
    expect(failed).toContain("--- Last attempt (not used) ---");
    expect(failed).toContain("1. [] I'm applying for the Software Engineer, New Grad role at Acme Robotics.");
    expect(store.application("abc123def456")?.status).toBe("shortlisted");
    const draft = failedDraftSchema.parse(JSON.parse(readFileSync(join(dir, "draft-failed.json"), "utf8")));
    expect(draft).toMatchObject({ track: "hardware", bankHash: bank.hash });
    expect(draft.output.cover_letter[0]!.source_ids).toEqual([]);
    expect(draft.issues).toContainEqual({ kind: "evidence", at: { part: "cover_letter", paragraph: 0 }, message: "cover letter paragraph 1: cites no sources" });
    expect(existsSync(join(dir, "packet.json"))).toBe(false);
  });

  it("keeps a failed draft when a later attempt throws", async () => {
    const bad = good();
    bad.cover_letter[0]!.source_ids = [];
    let calls = 0;
    const tailor: Tailor = {
      model: "claude-opus-5-5",
      async generate() {
        if (++calls > 1) throw new Error("API error");
        return { output: bad, usage: { input: 0, output: 0, cacheWrite: 0, cacheRead: 0 } };
      },
    };
    await expect(run(tailor)).rejects.toThrow(/API error/);
    const dir = join(out, "abc123def456");
    expect(failedDraftSchema.parse(JSON.parse(readFileSync(join(dir, "draft-failed.json"), "utf8"))).output.cover_letter[0]!.source_ids).toEqual([]);
    expect(readFileSync(join(dir, "verification-failed.txt"), "utf8")).toMatch(/cites no sources/);
    expect(existsSync(join(dir, "packet.json"))).toBe(false);
  });

  it("removes a failed draft once a packet passes, and records the .tex hashes", async () => {
    const bad = good();
    bad.cover_letter[0]!.source_ids = [];
    await run(fakeTailor([bad]));
    const dir = join(out, "abc123def456");
    expect(existsSync(join(dir, "draft-failed.json"))).toBe(true);
    expect((await run(fakeTailor([good()]))).ok).toBe(true);
    expect(existsSync(join(dir, "draft-failed.json"))).toBe(false);
    expect(existsSync(join(dir, "verification-failed.txt"))).toBe(false);
    const packet = packetSchema.parse(JSON.parse(readFileSync(join(dir, "packet.json"), "utf8")));
    expect(packet.texHashes).toEqual({
      resume: sha256(readFileSync(join(dir, "resume.tex"), "utf8")),
      cover_letter: sha256(readFileSync(join(dir, "cover_letter.tex"), "utf8")),
    });
    expect(packet.warnings).toEqual([]);
  });

  it("stops at the monthly budget and refuses unpriced models", async () => {
    store.recordUsage({ runId: 0, postingId: "x", model: "m", usage: { input: 0, output: 0, cacheWrite: 0, cacheRead: 0 }, costUsd: 5 }, NOW);
    await expect(run(fakeTailor([good()]))).rejects.toThrow(/Monthly LLM budget of \$5 reached/);
    await expect(run({ ...fakeTailor([good()]), model: "unpriced" })).rejects.toThrow(/no price/);
  });
});

describe("applications in the store", () => {
  let store: Store;
  beforeEach(() => {
    store = new Store(":memory:");
    const insert = store.db.prepare(
      `INSERT INTO postings (id, company, title, locations, apply_url, status, first_seen_at, last_seen_at)
       VALUES (?, 'Co', ?, '[]', ?, 'included', 't', 't')`,
    );
    insert.run("aaaa1111bbbb", "Role A", "https://boards.greenhouse.io/co/jobs/1");
    insert.run("aaaa1111cccc", "Role B", "https://boards.greenhouse.io/co/jobs/2");
    store.db
      .prepare(`INSERT INTO posting_sources VALUES ('aaaa1111bbbb', 'simplify', 's', 'https://boards.greenhouse.io/co/jobs/1?utm_source=simplify', ?, 't', 't')`)
      .run("boards.greenhouse.io/co/jobs/1");
  });
  afterEach(() => store.close());

  it("marks packet_ready only from statuses before it", () => {
    expect(store.markPacketReady("aaaa1111bbbb", NOW)).toBe("packet_ready");
    for (const from of ["new", "skipped", "shortlisted", "packet_ready"] as const) {
      store.setApplicationStatus("aaaa1111cccc", from, NOW);
      expect(store.markPacketReady("aaaa1111cccc", NOW)).toBe("packet_ready");
    }
    for (const from of ["applied", "interview", "rejected", "offer"] as const) {
      store.setApplicationStatus("aaaa1111cccc", from, NOW);
      expect(store.markPacketReady("aaaa1111cccc", NOW)).toBe(from);
      expect(store.application("aaaa1111cccc")?.status).toBe(from);
    }
  });

  it("finds postings by id, id prefix, or apply link", () => {
    expect(store.findPostings("aaaa1111bbbb").map((p) => p.id)).toEqual(["aaaa1111bbbb"]);
    expect(store.findPostings("aaaa1111").map((p) => p.id).sort()).toEqual(["aaaa1111bbbb", "aaaa1111cccc"]);
    expect(store.findPostings("https://boards.greenhouse.io/co/jobs/2").map((p) => p.id)).toEqual(["aaaa1111cccc"]);
    expect(() => store.findPostings("Role A")).toThrow(/neither an apply link nor a posting id/);
  });

  it("carries newer statuses over from another database", () => {
    const dir = mkdtempSync(join(tmpdir(), "carry-"));
    try {
      const old = new Store(join(dir, "old.sqlite"));
      old.db.prepare("INSERT INTO postings (id, company, title, locations, apply_url, status, first_seen_at, last_seen_at) VALUES ('aaaa1111bbbb', 'Co', 'Role A', '[]', 'u', 'included', 't', 't')").run();
      old.db.prepare("INSERT INTO postings (id, company, title, locations, apply_url, status, first_seen_at, last_seen_at) VALUES ('gone', 'Co', 'Gone', '[]', 'u', 'included', 't', 't')").run();
      old.setApplicationStatus("aaaa1111bbbb", "packet_ready", new Date("2026-10-28T00:00:00Z"));
      old.setApplicationStatus("gone", "shortlisted", new Date("2026-10-28T00:00:00Z"));
      old.close();
      store.setApplicationStatus("aaaa1111cccc", "applied", NOW);
      expect(store.copyApplicationsFrom(join(dir, "old.sqlite"))).toBe(1);
      expect(store.application("aaaa1111bbbb")?.status).toBe("packet_ready");
      expect(store.application("aaaa1111cccc")?.status).toBe("applied");
      expect(store.application("gone")).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("carries LLM usage rows over without doubling the ones both databases share", () => {
    const dir = mkdtempSync(join(tmpdir(), "carry-"));
    try {
      const usage = { input: 10, output: 5, cacheWrite: 0, cacheRead: 0 };
      // The daily run's row is in both files (the local one came from an earlier pull); the tailoring row is local only.
      const daily = { runId: 1, postingId: "aaaa1111bbbb", model: "m", usage, costUsd: 0.01 };
      store.recordUsage(daily, new Date("2026-11-01T12:00:00Z"));
      const old = new Store(join(dir, "old.sqlite"));
      old.recordUsage(daily, new Date("2026-11-01T12:00:00Z"));
      old.recordUsage({ runId: 7, postingId: "aaaa1111cccc", model: "m2", usage, costUsd: 0.2 }, new Date("2026-11-02T12:00:00Z"));
      old.close();
      expect(store.copyLlmUsageFrom(join(dir, "old.sqlite"))).toBe(1);
      expect(store.monthSpendUsd(new Date("2026-11-03T00:00:00Z"))).toBeCloseTo(0.21);
      expect(store.copyLlmUsageFrom(join(dir, "old.sqlite"))).toBe(0); // a second pull doesn't double it
      const rows = store.db.prepare<[], { run_id: number | null; cost_usd: number }>("SELECT run_id, cost_usd FROM llm_usage ORDER BY id").all();
      expect(rows).toEqual([{ run_id: 1, cost_usd: 0.01 }, { run_id: null, cost_usd: 0.2 }]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
