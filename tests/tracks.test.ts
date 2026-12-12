import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { candidateLine, loadConfig, trackIds, tracksSchema, wantedStatuses, type Config, type Profile } from "../src/config.js";
import { buildDigest } from "../src/digest/build.js";
import { Evaluator } from "../src/filter/evaluate.js";
import { featureNames } from "../src/ranker/features.js";
import { parseBank } from "../src/scoring/bank.js";
import { scoringInstructions } from "../src/scoring/llm.js";
import { checkEdit } from "../src/server/bank-edit.js";
import { tailoringInstructions } from "../src/tailoring/llm.js";
import { NOW, posting, realConfig } from "./helpers.js";

// Tracks are whatever config/tracks.yaml defines. These tests use a set no code has ever named.
const TRACKS_YAML = `
tracks:
  life_sciences:
    label: Life sciences
    covers: biophysics, biochemistry, wet-lab research
    title_keywords: [research associate, biochemist, biophysics, lab technician]
  data_stats:
    label: Data & statistics
    title_keywords: [statistician, biostatistician, data analyst]
crossover_track_pairs:
  - [life_sciences, data_stats]
crossover_keywords: [computational biology]
crossover_examples: [biostatistics for clinical trials]
`;

const BANK_YAML = `
education: []
experience:
  - id: exp-lab
    org: Example Lab
    role: Research Assistant
    dates: 2026
    tracks: [life_sciences]
    bullets:
      - id: exp-lab-b1
        text: Ran protein assays.
projects: []
skills: {}
`;

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tracks-"));
  cpSync(join(import.meta.dirname, "..", "config.example"), dir, { recursive: true });
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** The repo's config with tracks.yaml replaced, and everything that names the old tracks emptied. */
function customConfig(): Config {
  writeFileSync(join(dir, "tracks.yaml"), TRACKS_YAML);
  writeFileSync(join(dir, "watchlist.yaml"), "companies:\n  - { name: Example Bio, ats: greenhouse, token: examplebio, tracks: [life_sciences] }\n");
  const sources = readFileSync(join(dir, "sources.yaml"), "utf8").replace(/category_tracks:\n(?: {4}.*\n)+/, "category_tracks:\n    Biotech: [life_sciences]\n");
  writeFileSync(join(dir, "sources.yaml"), sources);
  return loadConfig(dir);
}

describe("user-defined tracks", () => {
  it("classifies, flags crossover, and orders digest sections by the configured tracks", () => {
    const config = customConfig();
    expect(trackIds(config.tracks)).toEqual(["life_sciences", "data_stats"]);
    const evaluator = new Evaluator(config.filters, config.tracks, config.profile);
    const lab = evaluator.evaluate(posting({ title: "Entry-Level Research Associate" }), {}, NOW);
    expect(lab).toMatchObject({ status: "included", track: "life_sciences", crossover: false });
    const both = evaluator.evaluate(posting({ title: "Junior Biostatistician, Biophysics" }), {}, NOW);
    expect(both).toMatchObject({ track: "life_sciences", secondaryTrack: "data_stats", crossover: true });
    expect(evaluator.evaluate(posting({ title: "Software Engineer, New Grad" }), {}, NOW)).toMatchObject({ status: "excluded", reason: "title matches no track" });

    const row = (id: string, track: string) => ({
      id, company: `Co ${id}`, title: "Role", locations: [], applyUrl: `https://example.com/${id}`, postedAt: null, track, crossover: false, flags: [],
      companySize: null, ats: null, sources: ["greenhouse"], score: null, similarity: null, rankScore: null, hasDescription: false, pay: null,
    });
    const digest = buildDigest({ rows: [row("a", "data_stats"), row("b", "life_sciences")] as never, runs: [], tracks: config.tracks, date: NOW });
    expect(digest.markdown.indexOf("Life sciences")).toBeGreaterThan(-1);
    expect(digest.markdown.indexOf("Life sciences")).toBeLessThan(digest.markdown.indexOf("Data & statistics"));
  });

  it("names the ranker's similarity features and the scoring prompt's tracks from config", () => {
    const { tracks, profile } = customConfig();
    expect(featureNames(2, trackIds(tracks)).slice(0, 5)).toEqual(["emb_0", "emb_1", "sim_life_sciences", "sim_data_stats", "sim_max_bullet"]);
    const prompt = scoringInstructions(tracks, profile);
    expect(prompt).toContain("- life_sciences: biophysics, biochemistry, wet-lab research\n- data_stats: Data & statistics\n");
    expect(prompt).toContain("e.g. biostatistics for clinical trials.");
    expect(prompt).not.toMatch(/software_data|hardware|quantum_research/);
  });

  it("refuses a watchlist or source mapping that names an undefined track", () => {
    customConfig();
    writeFileSync(join(dir, "watchlist.yaml"), "companies:\n  - { name: Example Bio, ats: greenhouse, token: examplebio, tracks: [hardware] }\n");
    expect(() => loadConfig(dir)).toThrow(/watchlist\.yaml names a track not defined in tracks\.yaml: hardware \(defined: life_sciences, data_stats\)/);
  });

  it("refuses no tracks, too many, bad ids, and crossover pairs of undefined tracks", () => {
    const one = { label: "X", title_keywords: [] };
    const parse = (tracks: Record<string, unknown>, extra = {}) => tracksSchema.safeParse({ tracks, crossover_keywords: [], ...extra }).success;
    expect(parse({ a: one })).toBe(true);
    expect(parse({})).toBe(false);
    expect(parse({ a: one, b: one, c: one, d: one, e: one, f: one })).toBe(false);
    expect(parse({ "Life Sciences": one })).toBe(false);
    expect(parse({ a: one }, { crossover_track_pairs: [["a", "b"]] })).toBe(false);
  });

  it("refuses a bank entry on an undefined track, at load and in the bank editor", () => {
    expect(parseBank(BANK_YAML, ["life_sciences"]).bank.experience[0]!.tracks).toEqual(["life_sciences"]);
    expect(() => parseBank(BANK_YAML, ["data_stats"])).toThrow(/exp-lab names track "life_sciences"\. config\/tracks\.yaml defines: data_stats/);
    const edit = { education: [], experience: [{ id: "exp-lab", org: "Example Lab", role: "Research Assistant", dates: "2026", location: "", tracks: ["life_sciences"], nda: false, bullets: [{ id: "exp-lab-b1", text: "Ran protein assays.", skills: [], metrics: [] }] }], projects: [], skills: [], publications: [] };
    const check = checkEdit(edit as never, BANK_YAML, [], null, ["data_stats"]);
    expect(check.text).toBeNull();
    expect(check.errors).toEqual([{ path: ["experience", 0, "tracks"], message: expect.stringContaining(`"life_sciences" isn't a track`) }]);
  });

  it("keeps the repo's own config valid", () => {
    expect(trackIds(realConfig().tracks).length).toBeGreaterThan(0);
  });
});

describe("profile settings", () => {
  const profile: Profile = {
    about: "a senior in biochemistry graduating May 2028",
    seeking: "internship",
    start: "",
    target_fields: ["biochemistry", "biostatistics"],
    us_only: false,
    red_flags: ["animal research"],
    tailoring_notes: ["Call the lab role Research Assistant."],
  };

  it("describes the candidate in both prompts from profile.yaml, with nothing built in", () => {
    const { tracks } = realConfig();
    const scoring = scoringInstructions(tracks, profile);
    expect(scoring).toContain("The candidate is a senior in biochemistry graduating May 2028, looking for internships or co-ops. Target fields: biochemistry, biostatistics.");
    expect(scoring).toContain("US citizenship or clearance, full-time rather than an internship or co-op, animal research. Add");
    const tailoring = tailoringInstructions(profile);
    expect(tailoring).toContain("looking for internships or co-ops. Target fields: biochemistry, biostatistics. Call the lab role Research Assistant.\n");
    for (const prompt of [scoring, tailoring]) expect(prompt).not.toMatch(/2027|founder|defense|engineering student/);
    expect(candidateLine({ ...profile, seeking: "full_time", start: "mid-2028", target_fields: [] })).toBe(
      "The candidate is a senior in biochemistry graduating May 2028, looking for full-time new-grad or early-career roles starting mid-2028.",
    );
  });

  it("shows full-time roles, internships, or both, per `seeking`", () => {
    expect(wantedStatuses({ ...profile, seeking: "full_time" })).toEqual(["included"]);
    expect(wantedStatuses(profile)).toEqual(["internship"]);
    expect(wantedStatuses({ ...profile, seeking: "both" })).toEqual(["included", "internship"]);
  });

  it("keeps postings abroad unless us_only is set", () => {
    const config = realConfig();
    const abroad = posting({ location: ["Berlin, Germany"] });
    expect(new Evaluator(config.filters, config.tracks, { us_only: true }).evaluate(abroad, {}, NOW)).toMatchObject({ status: "excluded", reason: "location: Berlin, Germany" });
    expect(new Evaluator(config.filters, config.tracks, { us_only: false }).evaluate(abroad, {}, NOW).status).toBe("included");
  });
});
