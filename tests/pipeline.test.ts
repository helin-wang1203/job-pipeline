import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Config } from "../src/config.js";
import { Store } from "../src/db/store.js";
import { HttpClient } from "../src/http.js";
import { Evaluator } from "../src/filter/evaluate.js";
import { checkWatchlist, evaluateAndMerge, runDigest, runFetch } from "../src/pipeline.js";
import { fixture, posting, realConfig } from "./helpers.js";

const NOW = new Date("2026-08-25T12:00:00Z");
const SIMPLIFY_URL = "https://raw.example/listings.json";

const simplifyListings = [
  {
    // Same role as the SpaceX Greenhouse fixture, reached through a tracking URL.
    id: "s1",
    company_name: "SpaceX",
    title: "New Graduate Engineer, Electrical - '26/'27 (Starlink)",
    url: "https://boards.greenhouse.io/spacex/jobs/8696469002?gh_jid=8696469002&utm_source=Simplify&ref=Simplify",
    category: "Hardware",
    locations: ["Bastrop, TX"],
    active: true,
    is_visible: true,
    date_posted: Date.parse("2026-08-20T00:00:00Z") / 1000,
    sponsorship: "U.S. Citizenship is Required",
    degrees: ["Bachelor's"],
  },
  {
    id: "s2",
    company_name: "Acme Quantum",
    title: "New Grad Quantum Hardware Engineer",
    url: "https://acme.example/jobs/42",
    category: "Hardware",
    locations: ["Boulder, CO"],
    active: true,
    is_visible: true,
    date_posted: Date.parse("2026-08-22T00:00:00Z") / 1000,
    sponsorship: "Other",
    degrees: ["Bachelor's"],
  },
];

function testConfig(): Config {
  const base = realConfig();
  return {
    ...base,
    watchlist: {
      companies: [
        { name: "SpaceX", ats: "greenhouse", token: "spacex", tracks: ["hardware"] },
        { name: "Palantir", ats: "lever", token: "palantir", tracks: ["software_data"] },
        { name: "Ramp", ats: "ashby", token: "ramp", tracks: ["software_data"] },
        { name: "Broken Co", ats: "greenhouse", token: "broken", tracks: ["software_data"] },
      ],
    },
    sources: {
      ...base.sources,
      simplify_newgrad: { ...base.sources.simplify_newgrad, listings_url: SIMPLIFY_URL },
      hn_whoishiring: { ...base.sources.hn_whoishiring, enabled: false }, // covered in hackernews.test.ts
    },
  };
}

function fakeHttp(overrides: Record<string, () => Response> = {}): HttpClient {
  const routes: Record<string, () => Response> = {
    "https://boards-api.greenhouse.io/v1/boards/spacex/jobs?content=true": () => Response.json(fixture("greenhouse-spacex.json")),
    "https://boards-api.greenhouse.io/v1/boards/broken/jobs?content=true": () => new Response("oops", { status: 500 }),
    "https://api.lever.co/v0/postings/palantir?mode=json": () => Response.json(fixture("lever-palantir.json")),
    "https://api.ashbyhq.com/posting-api/job-board/ramp?includeCompensation=true": () => Response.json(fixture("ashby-ramp.json")),
    [SIMPLIFY_URL]: () => Response.json(simplifyListings),
    ...overrides,
  };
  const fetchImpl = (async (input: string | URL | Request) => {
    const route = routes[String(input)];
    return route ? route() : new Response("not found", { status: 404 });
  }) as typeof fetch;
  return new HttpClient({ userAgent: "test", minIntervalMs: 1000, maxRetries: 2, timeoutMs: 1000, fetchImpl, sleep: async () => {} });
}

const SMTP_ENV = {
  SMTP_HOST: "smtp.example",
  SMTP_PORT: "587",
  SMTP_USER: "u",
  SMTP_PASS: "p",
  DIGEST_TO_EMAIL: "to@example.com",
  DIGEST_FROM_EMAIL: "from@example.com",
};

describe("pipeline run", () => {
  let store: Store;
  const config = testConfig();
  const log = () => {};

  beforeEach(() => {
    store = new Store(":memory:");
  });
  afterEach(() => store.close());

  it("fetches all sources, isolating a failing one", async () => {
    const summary = await runFetch({ config, store, http: fakeHttp(), now: NOW });
    expect(summary.errors).toEqual([
      expect.objectContaining({ source: "greenhouse", target: "Broken Co (broken)", message: expect.stringContaining("HTTP 500") }),
    ]);
    expect(summary.counts).toMatchObject({ "source:greenhouse": 4, "source:lever": 3, "source:ashby": 3, "source:simplify-newgrad": 2 });

    const runs = store.db.prepare("SELECT command, errors FROM runs").all() as { command: string; errors: string }[];
    expect(runs).toHaveLength(1);
    expect(JSON.parse(runs[0]!.errors)).toHaveLength(1);
  });

  describe("closed postings", () => {
    const LATER = new Date("2026-08-26T12:00:00Z");
    const LATEST = new Date("2026-08-27T12:00:00Z");
    const GH_SPACEX = "https://boards-api.greenhouse.io/v1/boards/spacex/jobs?content=true";
    const withoutSimplify = (...ids: string[]) => ({ [SIMPLIFY_URL]: () => Response.json(simplifyListings.filter((l) => !ids.includes(l.id))) });
    const closedTitles = () =>
      (store.db.prepare("SELECT title FROM postings WHERE closed_at IS NOT NULL ORDER BY title").all() as { title: string }[]).map((r) => r.title);

    it("closes a posting no source lists anymore, hides it, and reopens it if it comes back", async () => {
      await runFetch({ config, store, http: fakeHttp(), now: NOW });
      const { counts } = await runFetch({ config, store, http: fakeHttp(withoutSimplify("s2")), now: LATER });
      expect(counts.closed).toBe(1);
      expect(closedTitles()).toEqual(["New Grad Quantum Hardware Engineer"]);
      expect(store.pendingDigest().map((r) => r.title)).not.toContain("New Grad Quantum Hardware Engineer");
      expect(store.postingsWithStatus(["included"]).map((r) => r.title)).not.toContain("New Grad Quantum Hardware Engineer");
      await runFetch({ config, store, http: fakeHttp(), now: LATEST });
      expect(closedTitles()).toEqual([]);
    });

    it("closes nothing from a source that errored or came back empty", async () => {
      await runFetch({ config, store, http: fakeHttp(), now: NOW });
      const broken = { [SIMPLIFY_URL]: () => new Response("oops", { status: 500 }), [GH_SPACEX]: () => Response.json({ jobs: [] }) };
      const { counts } = await runFetch({ config, store, http: fakeHttp(broken), now: LATER });
      expect(counts.closed).toBe(0);
    });

    it("keeps a posting open while any of its sources couldn't be checked", async () => {
      await runFetch({ config, store, http: fakeHttp(), now: NOW });
      // The Starlink role is on SpaceX's board and on Simplify. Simplify drops it, but the board errors.
      const http = fakeHttp({ ...withoutSimplify("s1"), [GH_SPACEX]: () => new Response("oops", { status: 500 }) });
      await runFetch({ config, store, http, now: LATER });
      expect(closedTitles().filter((t) => t.includes("Starlink"))).toEqual([]);
    });
  });

  it("dedupes the same role across sources and keeps every source", async () => {
    await runFetch({ config, store, http: fakeHttp(), now: NOW });
    const rows = store.pendingDigest();
    const electrical = rows.filter((r) => r.title.startsWith("New Graduate Engineer, Electrical"));
    expect(electrical).toHaveLength(1);
    expect(electrical[0]!.sources.sort()).toEqual(["greenhouse", "simplify-newgrad"]);
    expect(electrical[0]!.flags).toContain("citizenship");
  });

  it("emails a digest grouped by track, noting source errors", async () => {
    await runFetch({ config, store, http: fakeHttp(), now: NOW });
    const send = vi.fn(async () => {});
    const { digest, emailed } = await runDigest({ config, store, now: NOW, env: SMTP_ENV, send, log });

    expect(emailed).toBe(true);
    expect(send).toHaveBeenCalledOnce();
    expect(digest.subject).toBe("Job digest 2026-08-25: 3 new (1 crossover) — 1 source error");
    const md = digest.markdown;
    expect(md.indexOf("## Software & Data")).toBeGreaterThan(-1);
    expect(md.indexOf("## Hardware (EE / CompE)")).toBeGreaterThan(-1);
    expect(md).toContain("New Graduate Engineer, Software (Starship)");
    expect(md).toContain("`Crossover`");
    expect(md).toContain("`Citizenship`");
    expect(md).toContain("## Source errors");
    expect(md).toContain("Broken Co (broken)");
    // excluded and internship postings stay out
    expect(md).not.toContain("Senior Manufacturing Engineer");
    expect(md).not.toContain("Internship");
    expect(md).not.toContain("Applied Scientist Intern");
  });

  it("sends no duplicate postings on a second run the same day", async () => {
    const send = vi.fn(async () => {});
    await runFetch({ config, store, http: fakeHttp(), now: NOW });
    const first = await runDigest({ config, store, now: NOW, env: SMTP_ENV, send, log });
    expect(first.digest.postingIds.length).toBeGreaterThan(0);

    await runFetch({ config, store, http: fakeHttp(), now: NOW });
    const second = await runDigest({ config, store, now: NOW, env: SMTP_ENV, send, log });
    expect(second.digest.postingIds).toEqual([]);
    expect(second.digest.markdown).not.toContain("SpaceX");
    // Still reports the source that keeps failing.
    expect(second.digest.errors).toHaveLength(1);
  });

  it("does not mark postings digested if the email fails, so the next run retries", async () => {
    await runFetch({ config, store, http: fakeHttp(), now: NOW });
    const failing = vi.fn(async () => {
      throw new Error("SMTP down");
    });
    await expect(runDigest({ config, store, now: NOW, env: SMTP_ENV, send: failing, log })).rejects.toThrow("SMTP down");
    expect(store.pendingDigest().length).toBeGreaterThan(0);
  });

  it("badges startup postings and surfaces their unlevelled roles", async () => {
    const startupConfig: Config = {
      ...config,
      watchlist: { companies: [{ name: "Ramp", ats: "ashby", token: "ramp", tracks: ["software_data"], size: "startup" }] },
      filters: { ...config.filters, max_age_exempt_sources: ["ashby"] },
      sources: { ...config.sources, simplify_newgrad: { ...config.sources.simplify_newgrad, enabled: false } },
    };
    await runFetch({ config: startupConfig, store, http: fakeHttp(), now: NOW });
    const { digest } = await runDigest({ config: startupConfig, store, now: NOW, env: {}, log });
    // "Mobile Engineer, Android" has no new-grad keyword; the startup rule keeps it.
    expect(digest.markdown).toMatch(/Mobile Engineer, Android.*`Startup`/);
  });

  it("prints instead of emailing when SMTP is not configured", async () => {
    await runFetch({ config, store, http: fakeHttp(), now: NOW });
    const lines: string[] = [];
    const send = vi.fn(async () => {});
    const { emailed } = await runDigest({ config, store, now: NOW, env: {}, send, log: (m) => lines.push(m) });
    expect(emailed).toBe(false);
    expect(send).not.toHaveBeenCalled();
    expect(lines.join("\n")).toContain("# Job digest — 2026-08-25");
  });

  it("collapses one role listed in several locations into one digest line", async () => {
    const http = fakeHttp();
    const many = { ...config, sources: { ...config.sources, simplify_newgrad: { ...config.sources.simplify_newgrad, enabled: false } } };
    await runFetch({ config: many, store, http, now: NOW });
    store.db.prepare("UPDATE postings SET digested_at = 'x'").run();
    const base = store.db.prepare("SELECT * FROM postings LIMIT 1").get() as Record<string, unknown>;
    const insert = store.db.prepare(
      `INSERT INTO postings (id, company, title, locations, apply_url, status, track, first_seen_at, last_seen_at)
       VALUES (?, 'Palantir', 'Software Engineer, New Grad', ?, ?, 'included', 'software_data', ?, ?)`,
    );
    insert.run("a", '["New York, NY"]', "https://x/1", base.first_seen_at, base.first_seen_at);
    insert.run("b", '["Denver, CO"]', "https://x/2", base.first_seen_at, base.first_seen_at);
    const { digest } = await runDigest({ config: many, store, now: NOW, env: {}, log });
    expect(digest.postingIds.sort()).toEqual(["a", "b"]);
    expect(digest.markdown.match(/Software Engineer, New Grad/g)).toHaveLength(1);
    expect(digest.markdown).toContain("New York, NY; Denver, CO");
  });
});

describe("check-watchlist", () => {
  it("reports errors and per-entry counts", async () => {
    const results = await checkWatchlist({ config: testConfig(), http: fakeHttp(), now: NOW });
    expect(results.find((r) => r.token === "broken")).toMatchObject({ ok: false, error: expect.stringContaining("HTTP 500") });
    expect(results.find((r) => r.token === "spacex")).toMatchObject({ ok: true, total: 4, included: 2 });
  });

  it("points out a watchlist entry blocked by the company exclude list", async () => {
    const results = await checkWatchlist({ config: testConfig(), http: fakeHttp(), now: NOW });
    expect(results.find((r) => r.token === "palantir")).toMatchObject({ excludedBy: "palantir", included: 0 });
    expect(results.find((r) => r.token === "spacex")!.excludedBy).toBeUndefined();
  });
});

describe("merging duplicates", () => {
  it("keeps the richer record's description and whichever record states pay", () => {
    const config = realConfig();
    const evaluator = new Evaluator(config.filters, config.tracks, config.profile);
    const board = posting({ source: "greenhouse", descriptionText: "Full description.", pay: null });
    const listing = posting({ source: "ashby", descriptionText: "", pay: { min: 100_000, max: 120_000 } });
    const [merged] = evaluateAndMerge([{ posting: listing, hints: {} }, { posting: board, hints: {} }], evaluator, NOW);
    expect(merged!.posting).toMatchObject({ descriptionText: "Full description.", pay: { min: 100_000, max: 120_000 } });
  });
});
