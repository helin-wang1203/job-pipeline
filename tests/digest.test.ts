import { describe, expect, it } from "vitest";
import type { DigestRow, RunRow } from "../src/db/store.js";
import { badges, buildDigest } from "../src/digest/build.js";
import { applyLinkKind } from "../src/text.js";
import type { ScoreResult } from "../src/scoring/types.js";
import { realConfig } from "./helpers.js";

const DATE = new Date("2026-10-20T12:00:00Z");
const tracks = realConfig().tracks;

function row(id: string, overrides: Partial<DigestRow> = {}): DigestRow {
  return {
    id,
    company: `Co ${id}`,
    title: `Engineer ${id}`,
    locations: ["Boston, MA"],
    remote: null,
    postedAt: "2026-10-19T00:00:00.000Z",
    applyUrl: `https://co.example/${id}`,
    ats: "greenhouse",
    track: "software_data",
    crossover: false,
    flags: [],
    companySize: null,
    sources: ["greenhouse"],
    similarity: null,
    rankScore: null,
    score: null,
    hasDescription: true,
    pay: null,
    ...overrides,
  };
}

function score(fit: number, overrides: Partial<ScoreResult> = {}): ScoreResult {
  return { track: "software_data", fit, met: ["React Native app", "TypeScript"], missing: ["Kotlin"], red_flags: [], crossover: false, one_line_pitch: "", ...overrides };
}

const run = (counts: Record<string, number> = {}): RunRow => ({ id: 1, command: "score", startedAt: "t", finishedAt: "t", counts, errors: [] });

describe("scored digest", () => {
  it("shows notices under the intro", () => {
    const d = buildDigest({ rows: [row("a")], runs: [], tracks, date: DATE, notes: ["New label batch: profile/labels/batch-2026-10-20.yaml (30 postings)."] });
    expect(d.markdown).toContain("1 new role since the last digest.\n\n> New label batch: profile/labels/batch-2026-10-20.yaml (30 postings).\n");
    expect(d.html).toContain("New label batch: profile/labels/batch-2026-10-20.yaml (30 postings).");
  });

  it("shows pay next to the location when known", () => {
    const d = buildDigest({ rows: [row("paid", { pay: { min: 104_000, max: 155_000 } }), row("unpaid")], runs: [], tracks, date: DATE });
    expect(d.markdown).toContain("Boston, MA · $104K–$155K · posted 2026-10-19");
    expect(d.markdown).toMatch(/Engineer unpaid · Boston, MA · posted/);
  });

  it("orders scored roles by fit, then unscored roles by similarity", () => {
    const d = buildDigest({
      rows: [row("unscored-low", { similarity: 0.2 }), row("fit60", { score: score(60) }), row("unscored-high", { similarity: 0.5 }), row("fit90", { score: score(90) })],
      runs: [],
      tracks,
      date: DATE,
    });
    const order = ["fit90", "fit60", "unscored-high", "unscored-low"].map((id) => d.markdown.indexOf(`Engineer ${id}`));
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(d.markdown).toContain("2 scored; 1 at fit 70+");
    expect(d.subject).toBe("Job digest 2026-10-20: 4 new (1 strong)");
  });

  it("shows fit and a short met/missing line", () => {
    const d = buildDigest({ rows: [row("a", { score: score(82) })], runs: [], tracks, date: DATE });
    expect(d.markdown).toContain("`Fit 82`");
    expect(d.markdown).toContain("  - met: React Native app; TypeScript · missing: Kotlin");
    expect(d.html).toContain("met: React Native app; TypeScript · missing: Kotlin");
  });

  it("files a role under the scorer's track and crossover verdict", () => {
    const d = buildDigest({
      rows: [row("q", { track: "software_data", score: score(75, { track: "quantum_research", crossover: true }) })],
      runs: [],
      tracks,
      date: DATE,
    });
    expect(d.markdown).toMatch(/## Quantum \/ Physics \/ Research \(1\)\n\n- \*\*Co q\*\*/);
    expect(d.markdown).toContain("`Crossover`");
    expect(d.subject).toContain("1 crossover");
  });

  it("marks roles scored without a description", () => {
    const d = buildDigest({ rows: [row("t", { score: score(70), hasDescription: false })], runs: [], tracks, date: DATE });
    expect(d.markdown).toContain("`Title only`");
  });

  it("says so when the monthly budget cut scoring short", () => {
    const d = buildDigest({ rows: [row("a")], runs: [run({ budgetExhausted: 1 })], tracks, date: DATE });
    expect(d.markdown).toContain("monthly LLM budget was reached");
  });

  it("keeps the best score when collapsing one role across locations", () => {
    const d = buildDigest({
      rows: [
        row("ny", { company: "Acme", title: "SWE", locations: ["New York, NY"], score: score(65) }),
        row("sf", { company: "Acme", title: "SWE", locations: ["San Francisco, CA"], score: score(88) }),
      ],
      runs: [],
      tracks,
      date: DATE,
    });
    expect(d.markdown.match(/\*\*Acme\*\*/g)).toHaveLength(1);
    expect(d.markdown).toContain("`Fit 88`");
  });
});

describe("apply links", () => {
  // Real apply links from the database.
  it.each([
    ["https://job-boards.greenhouse.io/blackcanyonconsulting/jobs/5531216003", "job"],
    ["https://jobs.lever.co/zoox/ae2785ae-dfee-484b-8add-3cf32ca2d10e/apply", "job"],
    ["https://careers-sri.icims.com/jobs/6505/job?mobile=true&needsRedirect=false", "job"],
    ["https://apply.workable.com/node/j/2E183FDDB9/apply", "job"],
    ["https://careers.aqr.com/jobs?gh_jid=8284812", "job"],
    ["https://www.fredrin.com/careers/forward-deployed-engineer", "job"],
    ["https://serpapi.com/careers", "careers"],
    ["https://radar.com/jobs#jobs", "careers"],
    ["https://exlabora.com/open-roles.html", "careers"],
    ["https://jobs.ashbyhq.com/sentilink?utm_source=hacker_news", "careers"],
    ["https://www.linkedin.com/company/runplutus/jobs/", "careers"],
    ["https://lumenresearch.co", "careers"],
    ["https://news.ycombinator.com/item?id=49627985", "hn-post"],
  ])("%s is a %s link", (url, kind) => {
    expect(applyLinkKind(url)).toBe(kind);
  });

  it("badges links that don't go to the job itself", () => {
    expect(badges(row("a", { applyUrl: "https://serpapi.com/careers" }))).toContain("Careers page");
    expect(badges(row("b", { applyUrl: "https://news.ycombinator.com/item?id=1" }))).toContain("No apply link");
    expect(badges(row("c", { applyUrl: "https://jobs.lever.co/zoox/ae2785ae-dfee-484b-8add-3cf32ca2d10e" }))).toEqual([]);
  });
});
