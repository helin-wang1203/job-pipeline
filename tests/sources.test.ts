import { describe, expect, it } from "vitest";
import { watchlistSchema } from "../src/config.js";
import { parseAshby } from "../src/sources/ashby.js";
import { parseGreenhouse, splitLocations } from "../src/sources/greenhouse.js";
import { parseLever } from "../src/sources/lever.js";
import { parseSimplify } from "../src/sources/simplify.js";
import { entry, fixture, realConfig } from "./helpers.js";

describe("greenhouse parser", () => {
  const results = parseGreenhouse(fixture("greenhouse-spacex.json"), entry({ name: "SpaceX", token: "spacex", tracks: ["hardware"] }));

  it("normalizes every job", () => {
    expect(results).toHaveLength(4);
    const first = results[0]!;
    expect(first.posting).toMatchObject({
      source: "greenhouse",
      company: "SpaceX",
      title: "New Graduate Engineer, Electrical - '26/'27 (Starlink)",
      ats: "greenhouse",
      sourceUrl: "https://boards-api.greenhouse.io/v1/boards/spacex/jobs?content=true",
    });
    expect(first.posting.applyUrl).toMatch(/^https:\/\//);
    expect(first.posting.postedAt).toBe("2026-08-14T16:18:01.000Z");
    expect(first.posting.id).toMatch(/^[0-9a-f]{64}$/);
    expect(first.hints.tracks).toEqual(["hardware"]);
  });

  it("decodes the entity-escaped HTML content into plain text", () => {
    const text = results[0]!.posting.descriptionText;
    expect(text.length).toBeGreaterThan(200);
    expect(text).not.toMatch(/<\/?[a-z]+[^>]*>/i);
    expect(text).not.toMatch(/&lt;|&amp;|&nbsp;/);
  });

  it("splits multi-location strings without breaking state abbreviations", () => {
    expect(splitLocations("Berkeley, CA or Fremont, CA")).toEqual(["Berkeley, CA", "Fremont, CA"]);
    expect(splitLocations("Portland, OR; Remote")).toEqual(["Portland, OR", "Remote"]);
    expect(splitLocations(null)).toEqual([]);
  });

  it("rejects a malformed payload", () => {
    expect(() => parseGreenhouse({ jobs: [{ title: 1 }] }, entry())).toThrow();
  });
});

describe("lever parser", () => {
  const results = parseLever(fixture("lever-palantir.json"), entry({ name: "Palantir", ats: "lever", token: "palantir" }));

  it("normalizes postings, using epoch-ms createdAt and workplaceType", () => {
    expect(results).toHaveLength(3);
    const p = results[0]!.posting;
    expect(p).toMatchObject({ source: "lever", company: "Palantir", title: "Software Engineer, New Grad", ats: "lever" });
    expect(p.postedAt).toBe(new Date(1727211444233).toISOString());
    expect(p.applyUrl).toMatch(/^https:\/\/jobs\.lever\.co\/palantir\/.+\/apply$/);
    expect(p.location.length).toBeGreaterThan(0);
    expect(typeof p.remote === "boolean" || p.remote === null).toBe(true);
    expect(p.descriptionText.length).toBeGreaterThan(200);
  });
});

describe("lever EU boards", () => {
  const results = parseLever(fixture("lever-eu-quantinuum.json"), entry({ name: "Quantinuum", ats: "lever", token: "quantinuum", region: "eu" }));

  it("records the EU API as the source and keeps the EU apply links", () => {
    expect(results).toHaveLength(3);
    const p = results[0]!.posting;
    expect(p).toMatchObject({ source: "lever", company: "Quantinuum", title: "Advanced AMO Scientist - 733", location: ["US Broomfield, CO"] });
    expect(p.sourceUrl).toBe("https://api.eu.lever.co/v0/postings/quantinuum?mode=json");
    expect(p.applyUrl).toMatch(/^https:\/\/jobs\.eu\.lever\.co\/quantinuum\/.+\/apply$/);
    expect(p.descriptionText.length).toBeGreaterThan(200);
    expect(p.pay).toEqual({ min: 148_000, max: 185_000 });
  });

  it("rejects region on a non-Lever entry", () => {
    expect(() =>
      watchlistSchema.parse({ companies: [{ name: "X", ats: "greenhouse", token: "x", region: "eu" }] }),
    ).toThrow(/only to Lever/);
  });
});

describe("lever pay", () => {
  it("reads the structured salary range, and nothing when there is none", () => {
    const results = parseLever(fixture("lever-lumafield-salary.json"), entry({ name: "Lumafield", ats: "lever", token: "lumafield" }));
    expect(results.map((r) => r.posting.pay)).toEqual([{ min: 110_000, max: 140_000 }, { min: 150_000, max: 170_000 }, null]);
  });
});

describe("ashby parser", () => {
  const results = parseAshby(fixture("ashby-ramp.json"), entry({ name: "Ramp", ats: "ashby", token: "ramp" }));

  it("normalizes postings and merges secondary locations", () => {
    expect(results).toHaveLength(3);
    const multi = results[1]!.posting;
    expect(multi.title).toBe("Security Engineer, Cloud"); // trimmed
    expect(multi.location.length).toBeGreaterThan(1);
    expect(multi.applyUrl).toMatch(/\/application$/);
    expect(results[2]!.posting.remote).toBe(true);
  });

  it("marks Intern employment type as an internship hint", () => {
    expect(results[0]!.hints.internship).toBe(true);
    expect(results[1]!.hints.internship).toBeUndefined();
  });

  it("skips unlisted jobs", () => {
    const payload = fixture("ashby-ramp.json") as { jobs: Record<string, unknown>[] };
    payload.jobs[0]!.isListed = false;
    expect(parseAshby(payload, entry())).toHaveLength(2);
  });
});

describe("ashby pay", () => {
  it("reads the salary component and annualizes monthly pay", () => {
    const results = parseAshby(fixture("ashby-ramp.json"), entry({ name: "Ramp", ats: "ashby", token: "ramp" }));
    const pay = Object.fromEntries(results.map((r) => [r.posting.title, r.posting.pay]));
    expect(pay["Mobile Engineer, Android"]).toEqual({ min: 189_000, max: 330_000 });
    expect(pay["Applied Scientist Intern"]).toEqual({ min: 150_000, max: 150_000 });
  });
});

describe("simplify parser", () => {
  const cfg = realConfig().sources.simplify_newgrad;
  const results = parseSimplify(fixture("simplify-listings.json"), cfg);

  it("keeps active listings in mapped categories only", () => {
    // fixture: Hardware, Quant, Software Engineering (citizenship), Product (unmapped), inactive, Software (Workday)
    expect(results.map((r) => r.posting.company)).toEqual(["Micron Technology", "Fanatics", "Scout AI", "RTX"]);
  });

  it("maps categories to trusted tracks and marks postings as early-career", () => {
    expect(results[0]!.hints).toMatchObject({ trustedTracks: ["hardware"], earlyCareer: true });
    expect(results[1]!.hints.trustedTracks).toEqual(["quantum_research"]);
  });

  it("raises the citizenship flag from the sponsorship field", () => {
    expect(results[2]!.hints.flags).toEqual(["citizenship"]);
    expect(results[0]!.hints.flags).toEqual([]);
  });

  it("converts unix-second dates and detects the ATS from the URL", () => {
    expect(results[0]!.posting.postedAt).toBe(new Date(1772236519 * 1000).toISOString());
    expect(results[3]!.posting.ats).toBe("workday");
    expect(results[0]!.posting.source).toBe("simplify-newgrad");
  });
});
