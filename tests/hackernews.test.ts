import { describe, expect, it } from "vitest";
import { Store } from "../src/db/store.js";
import { Evaluator } from "../src/filter/evaluate.js";
import { PatternSet } from "../src/filter/patterns.js";
import { HttpClient } from "../src/http.js";
import { evaluateAndMerge } from "../src/pipeline.js";
import { parseHeader, parseHnSearch, parseHnThread, splitRoles } from "../src/sources/hackernews.js";
import { fetchAll } from "../src/sources/index.js";
import { fixture, realConfig } from "./helpers.js";

const config = realConfig();
const cfg = config.sources.hn_whoishiring;
const NOW = new Date("2026-10-18T12:00:00Z");

describe("HN header parsing", () => {
  const role = new PatternSet(cfg.role_keywords);

  it("splits several roles, gluing qualifiers back onto their role", () => {
    expect(splitRoles("Senior SWE, R&D Engineer, Intelligence Engineer", role)).toEqual([
      "Senior SWE",
      "R&D Engineer",
      "Intelligence Engineer",
    ]);
    expect(splitRoles("Software Engineer, Backend", role)).toEqual(["Software Engineer, Backend"]);
    expect(splitRoles("Product Engineer (Design) & Platform Engineer", role)).toEqual(["Product Engineer (Design)", "Platform Engineer"]);
    expect(splitRoles("Software Engineers (Backend, Infra, Product)", role)).toEqual(["Software Engineers (Backend, Infra, Product)"]);
  });

  it("classifies segments: company, roles, location, salary, employment, link", () => {
    expect(
      parseHeader("Acme (YC W24) | Junior Software Engineer | San Francisco, CA | ONSITE | $120k-$150k + equity | Full-time | https://acme.dev/jobs", cfg),
    ).toEqual({
      company: "Acme",
      roles: ["Junior Software Engineer"],
      locations: ["San Francisco, CA", "ONSITE"],
      remote: false,
      internship: false,
    });
  });

  it("never reads a salary that names a country as a location", () => {
    // Real header (SerpApi, 2026-10): "for US" matches the location keyword "us".
    const header = parseHeader(
      "SerpApi | https://serpapi.com | Junior to Senior Fullstack Engineer multiple positions | Based in Austin, TX but remote-first structure | Full-time | ONSITE or FULLY REMOTE | $150K - 180K a year 1099 for US or local avg + 20% for outside the US",
      cfg,
    );
    expect(header?.locations).toEqual(["Based in Austin, TX but remote-first structure", "ONSITE or FULLY REMOTE"]);
  });

  it("accepts em-dash separators and takes a location from the company parenthetical", () => {
    expect(parseHeader("PrairieLearn (Remote US) — Full-Stack Software Engineer — TypeScript / Postgres", cfg)).toMatchObject({
      company: "PrairieLearn",
      roles: ["Full-Stack Software Engineer"],
      locations: ["Remote US"],
      remote: true,
    });
  });

  it("marks internships from the employment segment", () => {
    expect(parseHeader("Acme | Software Engineer | Remote | Internship", cfg)?.internship).toBe(true);
  });

  it("returns null for posts without a header or without any role", () => {
    expect(parseHeader("We are hiring engineers in Berlin, reach out!", cfg)).toBeNull();
    expect(parseHeader("Shepherd (Series B) | ONSITE | San Francisco, CA", cfg)).toBeNull();
  });
});

describe("HN thread parser (real October 2026 posts)", () => {
  const items = parseHnThread(fixture("hn-thread.json"), cfg);
  const byCompany = (c: string) => items.filter((i) => i.posting.company === c);

  it("produces one posting per role and skips posts with no role in the header", () => {
    expect(byCompany("Sidekick Labs").map((i) => i.posting.title)).toEqual(["Senior SWE", "R&D Engineer", "Intelligence Engineer"]);
    expect(byCompany("Planlab.ai").map((i) => i.posting.title)).toEqual(["Product Engineer (Design)", "Platform Engineer"]);
    expect(byCompany("Shepherd")).toEqual([]);
  });

  it("falls back to the first unclassified segment when no segment names a role", () => {
    expect(byCompany("Thunder Compute")[0]!.posting.title).toBe("C++ Systems, Infrastructure, BizOps");
  });

  it("fills the normalized fields", () => {
    const p = byCompany("Flexibits")[0]!.posting;
    expect(p).toMatchObject({
      source: "hn-whoishiring",
      title: "Android Software Engineer",
      remote: true,
      postedAt: "2026-10-01T15:15:38.000Z",
      sourceUrl: "https://news.ycombinator.com/item?id=49922803",
      applyUrl: "https://flexibits.com/jobs",
    });
    expect(p.descriptionText).toContain("Fantastical");
    expect(p.descriptionText).not.toMatch(/<[a-z]|&#x/i);
  });

  it("prefers a job/apply link over other links", () => {
    expect(byCompany("PrairieLearn")[0]!.posting.applyUrl).toMatch(/jobs/);
  });

  it("treats posters as startups and marks the apply link as shared", () => {
    expect(items[0]!.hints).toMatchObject({ size: "startup", sharedApplyUrl: true });
  });

  it("does not merge different roles from one post just because they share a link", () => {
    const evaluator = new Evaluator(config.filters, config.tracks, config.profile);
    const merged = evaluateAndMerge(byCompany("Planlab.ai"), evaluator, NOW);
    expect(merged).toHaveLength(2);
    const store = new Store(":memory:");
    store.upsertPostings(merged, 1, NOW);
    expect((store.db.prepare("SELECT count(*) n FROM postings").get() as { n: number }).n).toBe(2);
    store.close();
  });
});

describe("HN thread discovery", () => {
  it("picks the latest N 'Who is hiring?' threads, not 'Who wants to be hired?'", () => {
    expect(parseHnSearch(fixture("hn-search.json"), cfg)).toEqual(["49922569", "49522897"]);
    expect(parseHnSearch(fixture("hn-search.json"), { ...cfg, months: 1 })).toEqual(["49922569"]);
  });

  it("fetches the threads through the shared HTTP client", async () => {
    const requested: string[] = [];
    const fetchImpl = (async (input: string | URL | Request) => {
      const url = String(input);
      requested.push(url);
      if (url === cfg.search_url) return Response.json(fixture("hn-search.json"));
      if (url.startsWith("https://hn.algolia.com/api/v1/items/")) return Response.json(fixture("hn-thread.json"));
      return new Response("not found", { status: 404 });
    }) as typeof fetch;
    const http = new HttpClient({ userAgent: "t", minIntervalMs: 1000, maxRetries: 0, timeoutMs: 1000, fetchImpl, sleep: async () => {} });
    const onlyHn = {
      ...config,
      watchlist: { companies: [] },
      sources: { ...config.sources, simplify_newgrad: { ...config.sources.simplify_newgrad, enabled: false } },
    };
    const result = await fetchAll(http, onlyHn);
    expect(result.errors).toEqual([]);
    expect(requested).toEqual([
      cfg.search_url,
      "https://hn.algolia.com/api/v1/items/49922569",
      "https://hn.algolia.com/api/v1/items/49522897",
    ]);
    expect(result.perTarget).toEqual([{ source: "hn-whoishiring", sourceUrl: null, target: "Ask HN: Who is hiring?", count: result.postings.length }]);
  });
});
