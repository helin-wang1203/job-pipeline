import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Config } from "../src/config.js";
import { Store } from "../src/db/store.js";
import { Evaluator } from "../src/filter/evaluate.js";
import { HttpClient } from "../src/http.js";
import { addManualPosting, evaluateAndMerge } from "../src/pipeline.js";
import { parseBank } from "../src/scoring/bank.js";
import type { Embedder } from "../src/scoring/embed.js";
import { runScore } from "../src/scoring/run.js";
import type { Scorer } from "../src/scoring/types.js";
import { isEmailSource } from "../src/sources/email-alerts.js";
import { MANUAL_SOURCE, companyFromSlug, fetchManualJob, isManualSource, manualPosting, parseManualFile } from "../src/sources/manual.js";
import { fixture, posting, realConfig } from "./helpers.js";

const NOW = new Date("2026-11-03T12:00:00Z");

const PASTED = `Company: Acme Robotics
Title: Electrical Engineer, Early Career
URL: https://acme.example/careers/ee-123
Location: Boston, MA; Remote
Posted: 2026-10-30

We build robots.
Salary: $95,000 - $120,000 per year.
Requirements: BS in EE.
`;

function fakeHttp(routes: Record<string, () => Response> = {}): HttpClient {
  const fetchImpl = (async (input: string | URL | Request) => {
    const route = routes[String(input)];
    return route ? route() : new Response("not found", { status: 404 });
  }) as typeof fetch;
  return new HttpClient({ userAgent: "test", minIntervalMs: 1000, maxRetries: 0, timeoutMs: 1000, fetchImpl, sleep: async () => {} });
}

describe("pasted posting files", () => {
  it("parses the header and keeps the description as pasted", () => {
    const input = parseManualFile(PASTED);
    expect(input).toMatchObject({
      company: "Acme Robotics",
      title: "Electrical Engineer, Early Career",
      applyUrl: "https://acme.example/careers/ee-123",
      location: ["Boston, MA", "Remote"],
      postedAt: "2026-10-30T00:00:00.000Z",
    });
    expect(input.description).toBe("We build robots.\nSalary: $95,000 - $120,000 per year.\nRequirements: BS in EE.");
  });

  it("accepts a header only, in any order and case, with Windows line endings", () => {
    const input = parseManualFile("url: https://x.example/j/1\r\ntitle: Quantum Engineer\r\ncompany: X\r\n");
    expect(input).toMatchObject({ company: "X", title: "Quantum Engineer", location: [], postedAt: null, description: "" });
  });

  it("rejects missing fields, unknown lines, bad links, and bad dates", () => {
    expect(() => parseManualFile("Company: X\n\nbody")).toThrow(/missing: title, url/);
    expect(() => parseManualFile("Company: X\nWe build robots.\n")).toThrow(/Line 2 isn't a header line/);
    expect(() => parseManualFile("Company: X\nTitle: Y\nURL: acme.example/j\n")).toThrow(/must start with http/);
    expect(() => parseManualFile("Company: X\nTitle: Y\nURL: https://a.example\nPosted: soon\n")).toThrow(/posted isn't a date/);
  });

  it("normalizes a pasted posting with source manual, pay from the text, and the early-career check waived", () => {
    const { posting: p, hints } = manualPosting(parseManualFile(PASTED));
    expect(p).toMatchObject({
      source: MANUAL_SOURCE,
      sourceUrl: "https://acme.example/careers/ee-123",
      applyUrl: "https://acme.example/careers/ee-123",
      company: "Acme Robotics",
      remote: true,
      ats: "other",
      pay: { min: 95000, max: 120000 },
    });
    expect(p.id).toMatch(/^[0-9a-f]{64}$/);
    expect(hints).toEqual({ earlyCareer: true });
    expect(isManualSource(p.source)).toBe(true);
    expect(isManualSource("greenhouse")).toBe(false);
  });
});

const GH_JOB = "https://boards-api.greenhouse.io/v1/boards/garnerhealth/jobs/6174210004";
const LEVER_EU_JOB = "https://api.eu.lever.co/v0/postings/cirrus/12cd627f-7c7c-4737-b1e9-22edc752e35e";
const ASHBY_BOARD = "https://api.ashbyhq.com/posting-api/job-board/makai-labs?includeCompensation=true";

describe("adding from an ATS job link", () => {
  const http = () =>
    fakeHttp({
      [GH_JOB]: () => Response.json(fixture("greenhouse-job-garnerhealth.json")),
      [LEVER_EU_JOB]: () => Response.json(fixture("lever-job-cirrus.json")),
      [ASHBY_BOARD]: () => Response.json(fixture("ashby-board-makai-labs.json")),
    });

  it("fetches a Greenhouse job, with the company name the board states", async () => {
    const link = "https://job-boards.greenhouse.io/garnerhealth/jobs/6174210004?gh_src=abc";
    const { sourced, companyGuessed } = await fetchManualJob(http(), link);
    expect(companyGuessed).toBe(false);
    expect(sourced.posting).toMatchObject({
      source: MANUAL_SOURCE,
      sourceUrl: link,
      applyUrl: "https://job-boards.greenhouse.io/garnerhealth/jobs/6174210004",
      company: "Garner Health",
      title: "Associate Software Engineer",
      location: ["New York City, New York"],
      ats: "greenhouse",
    });
    expect(sourced.posting.descriptionText).toContain("What you’ll be part of");
    expect(sourced.hints.earlyCareer).toBe(true);
  });

  it("fetches a Lever EU job and guesses the company from the slug unless told", async () => {
    const link = "https://jobs.eu.lever.co/cirrus/12cd627f-7c7c-4737-b1e9-22edc752e35e/apply";
    const guessed = await fetchManualJob(http(), link);
    expect(guessed.companyGuessed).toBe(true);
    expect(guessed.sourced.posting).toMatchObject({ company: "Cirrus", title: "Product Test Engineer - New College Graduate", location: ["Austin, Texas"] });
    const named = await fetchManualJob(http(), link, "Cirrus Logic");
    expect(named.companyGuessed).toBe(false);
    expect(named.sourced.posting.company).toBe("Cirrus Logic");
    expect(named.sourced.posting.id).not.toBe(guessed.sourced.posting.id);
  });

  it("finds an Ashby job on its board", async () => {
    const { sourced } = await fetchManualJob(http(), "https://jobs.ashbyhq.com/makai-labs/3d4373e8-e09a-4034-a8e0-d511cef44fc7", "Makai Labs");
    expect(sourced.posting).toMatchObject({ company: "Makai Labs", title: "Forward Deployed AI Analyst", ats: "ashby" });
    await expect(fetchManualJob(http(), "https://jobs.ashbyhq.com/makai-labs/00000000-0000-0000-0000-000000000000")).rejects.toThrow(/no longer exists/);
  });

  it("explains a 404 and a link it can't fetch", async () => {
    await expect(fetchManualJob(http(), "https://boards.greenhouse.io/gone/jobs/1")).rejects.toThrow(/no longer exists/);
    await expect(fetchManualJob(http(), "https://acme.wd5.myworkdayjobs.com/en-US/careers/job/123")).rejects.toThrow(/--file/);
  });

  it("title-cases a board slug", () => {
    expect(companyFromSlug("acme-robotics")).toBe("Acme Robotics");
    expect(companyFromSlug("queracomputinginc")).toBe("Queracomputinginc");
  });
});

describe("storing a manual posting", () => {
  let store: Store;
  let config: Config;
  beforeEach(() => {
    store = new Store(":memory:");
    config = realConfig();
  });
  afterEach(() => store.close());

  const add = (overrides: Partial<ReturnType<typeof parseManualFile>> = {}, track?: "software_data" | "hardware" | "quantum_research") =>
    addManualPosting({ config, store, sourced: manualPosting({ ...parseManualFile(PASTED), ...overrides }), track, now: NOW });

  it("stores it included, digested, and classified, and runs the pipeline's lookups", () => {
    const added = add();
    expect(added).toMatchObject({ merged: false, wouldExclude: null, evaluation: { status: "included", track: "hardware", flags: [] } });
    const row = store.application(added.id)!;
    expect(row).toMatchObject({ company: "Acme Robotics", track: "hardware", status: null });
    expect(row.description).toContain("We build robots.");
    expect(store.pendingDigest()).toEqual([]);
    expect(store.findPostings("https://acme.example/careers/ee-123").map((p) => p.id)).toEqual([added.id]);
    expect(store.scoringCandidates("bank", { pendingOnly: false, statuses: ["included"], ids: [added.id] })).toHaveLength(1);
    expect(store.scoringCandidates("bank", { pendingOnly: false, statuses: ["included"], ids: [] })).toHaveLength(0);
  });

  it("keeps a posting the filters would exclude, and says why", () => {
    const added = add({ title: "Senior Electrical Engineer" });
    expect(added.wouldExclude).toBe("excluded: title: senior");
    expect(store.application(added.id)?.track).toBe("hardware");
    const abroad = add({ title: "RF Engineer", location: ["London, UK"] });
    expect(abroad.wouldExclude).toMatch(/location: London/);
  });

  it("needs a track when the title matches none, and --track overrides the filter's pick", () => {
    expect(() => add({ title: "Barista" })).toThrow(/pass --track/);
    const forced = add({ title: "Barista" }, "quantum_research");
    expect(forced.evaluation.track).toBe("quantum_research");
    const overridden = add({ title: "Electrical Engineer" }, "software_data");
    expect(overridden.evaluation).toMatchObject({ track: "software_data", secondaryTrack: "hardware" });
  });

  it("merges into a posting a fetch already stored, by apply link", () => {
    const evaluator = new Evaluator(config.filters, config.tracks, config.profile);
    const fetched = posting({ id: "fetched-id", applyUrl: "https://acme.example/careers/ee-123?utm_source=x", title: "EE", company: "Acme" });
    store.upsertPostings(evaluateAndMerge([{ posting: fetched, hints: {} }], evaluator, NOW), 1, NOW);
    const added = add();
    expect(added).toMatchObject({ id: "fetched-id", merged: true });
    expect(store.application("fetched-id")?.description).toContain("We build robots.");
    const sources = store.db.prepare("SELECT source FROM posting_sources WHERE posting_id = 'fetched-id' ORDER BY source").all();
    expect(sources).toEqual([{ source: "greenhouse" }, { source: "manual" }]);
  });

  it("is never closed by a fetch run that doesn't see it", () => {
    const added = add();
    const later = new Date("2026-11-04T12:00:00Z");
    const ignore = (s: string) => isEmailSource(s) || isManualSource(s);
    expect(store.closeUnseen([{ source: "greenhouse", sourceUrl: "https://b", count: 5 }], later, ignore)).toBe(0);
    expect(store.application(added.id)?.closedAt).toBeNull();
  });

  it("is carried into another database with its source row and score", () => {
    const dir = mkdtempSync(join(tmpdir(), "manual-"));
    try {
      const added = add();
      store.saveScore(added.id, "bankhash", "m", { track: "hardware", fit: 70, met: [], missing: [], red_flags: [], crossover: false, one_line_pitch: "ok" }, NOW);
      store.db.prepare("INSERT INTO postings (id, company, title, locations, apply_url, status, first_seen_at, last_seen_at) VALUES ('fetched', 'Co', 'Role', '[]', 'u', 'included', 't', 't')").run();
      store.db.prepare("INSERT INTO posting_sources VALUES ('fetched', 'greenhouse', 'b', 'u', 'u', 't', 't')").run();
      store.setApplicationStatus(added.id, "shortlisted", NOW);
      const localPath = join(dir, "local.sqlite");
      store.db.exec(`VACUUM INTO '${localPath}'`);

      const pulled = new Store(join(dir, "pulled.sqlite"));
      expect(pulled.copyManualPostingsFrom(localPath, MANUAL_SOURCE)).toBe(1);
      expect(pulled.copyApplicationsFrom(localPath)).toBe(1);
      expect(pulled.application(added.id)).toMatchObject({ company: "Acme Robotics", status: "shortlisted" });
      expect(pulled.scoreFor(added.id, "bankhash")?.fit).toBe(70);
      expect(pulled.application("fetched")).toBeNull();
      // A second pull copies nothing new.
      expect(pulled.copyManualPostingsFrom(localPath, MANUAL_SOURCE)).toBe(0);
      pulled.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("scoring just the added posting", () => {
  const bank = parseBank(`
contact: {}
education: []
experience: []
projects:
  - id: proj-fpga
    name: FPGA scope
    tracks: [hardware]
    bullets:
      - id: proj-fpga-b1
        text: Built a hardware FPGA oscilloscope.
skills: {}
`);
  const embedder: Embedder = {
    async embed(texts: string[]) {
      return texts.map((t) => (/hardware|robot|electrical/i.test(t) ? [1, 0] : [0, 1]));
    },
  };

  it("scores a digested manual posting by id and nothing else", async () => {
    const store = new Store(":memory:");
    const config = realConfig();
    try {
      store.db
        .prepare("INSERT INTO postings (id, company, title, locations, description, apply_url, status, track, first_seen_at, last_seen_at) VALUES ('other', 'Co', 'Hardware Engineer', '[]', '', 'u', 'included', 'hardware', 't', 't')")
        .run();
      const added = addManualPosting({ config, store, sourced: manualPosting(parseManualFile(PASTED)), now: NOW });
      const seen: string[] = [];
      const scorer: Scorer = {
        model: "claude-haiku-5-5",
        async score(p) {
          seen.push(p.title);
          return { result: { track: "hardware", fit: 88, met: [], missing: [], red_flags: [], crossover: false, one_line_pitch: "Robots." }, usage: { input: 10, output: 5, cacheWrite: 0, cacheRead: 0 } };
        },
      };
      const summary = await runScore({ config, store, http: fakeHttp(), bank, embedder: async () => embedder, scorer, only: [added.id], now: NOW, log: () => {} });
      expect(summary.counts).toMatchObject({ candidates: 1, scored: 1 });
      expect(seen).toEqual(["Electrical Engineer, Early Career"]);
      expect(store.scoreFor(added.id, bank.hash)?.fit).toBe(88);
      // Already scored: a second targeted run finds nothing to do.
      expect((await runScore({ config, store, http: fakeHttp(), bank, embedder: async () => embedder, scorer, only: [added.id], now: NOW, log: () => {} })).counts.candidates).toBe(0);
    } finally {
      store.close();
    }
  });
});
