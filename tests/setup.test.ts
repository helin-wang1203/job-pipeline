import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadConfig, trackIds } from "../src/config.js";
import { parseBank } from "../src/scoring/bank.js";
import { writeBankText } from "../src/scoring/bank-write.js";
import { checkEdit, toEdit } from "../src/server/bank-edit.js";
import { diagnose, formatDiagnosis } from "../src/setup/doctor.js";
import { EMPTY_BANK, runInit, STARTER_FILES, starterNames } from "../src/setup/init.js";
import { loadTemplates } from "../src/tailoring/types.js";

const ROOT = join(import.meta.dirname, "..");
let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "init-"));
  for (const name of ["config.example", "profile.example", ".env.example"]) cpSync(join(ROOT, name), join(dir, name), { recursive: true });
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("init", () => {
  it("creates a working config, templates, an empty bank, and .env from the examples", () => {
    const { created, kept } = runInit(dir);
    expect(kept).toEqual([]);
    expect(created).toContain(join("config", "profile.yaml"));
    expect(created).toContain(join("profile", "experience_bank.yaml"));
    expect(created).toContain(".env");
    const config = loadConfig(join(dir, "config"));
    loadTemplates(join(dir, "profile", "templates"), trackIds(config.tracks));
    expect(readFileSync(join(dir, "profile", "experience_bank.yaml"), "utf8")).toBe(EMPTY_BANK);
    expect(existsSync(join(dir, "profile", "labels", ".gitkeep"))).toBe(true);
    // The sample bank is an example to read, never someone's starting point.
    expect(readFileSync(join(dir, "profile", "experience_bank.yaml"), "utf8")).not.toContain("Example State");
  });

  it("never overwrites a file, and fills in only what's missing", () => {
    runInit(dir);
    const mine = join(dir, "config", "profile.yaml");
    writeFileSync(mine, "about: me\n");
    rmSync(join(dir, "config", "tracks.yaml"));
    const again = runInit(dir);
    expect(again.created).toEqual([join("config", "tracks.yaml")]);
    expect(again.kept).toContain(join("config", "profile.yaml"));
    expect(readFileSync(mine, "utf8")).toBe("about: me\n");
  });

  it("says where it must run from", () => {
    rmSync(join(dir, "config.example"), { recursive: true });
    expect(() => runInit(dir)).toThrow(/config\.example\/ is missing/);
  });
});

describe("the empty bank", () => {
  it("is refused for scoring and tailoring, with what to do about it", () => {
    expect(() => parseBank(EMPTY_BANK)).toThrow(/no experience or projects yet\. Fill it in with the app's Bank view/);
  });

  it("opens in the bank editor, takes a first entry, and keeps its comments", () => {
    const empty = parseBank(EMPTY_BANK, undefined, { allowEmpty: true });
    expect(writeBankText(EMPTY_BANK, empty.bank)).toBe(EMPTY_BANK);
    const edit = toEdit(empty.bank);
    edit.projects.push({ id: "proj-first", isNew: true, name: "First project", dates: "", tracks: ["hardware"], bullets: [{ id: null, text: "Built it.", skills: [], metrics: [] }] });
    const check = checkEdit(edit, EMPTY_BANK, [], null, ["hardware"]);
    expect(check.errors).toEqual([]);
    expect(check.newIds).toEqual([{ path: ["projects", 0, "bullets", 0], id: "proj-first-b1" }]);
    expect(check.text).toContain("# Your experience bank:");
    expect(parseBank(check.text!, ["hardware"]).bank.projects[0]!.bullets[0]!.text).toBe("Built it.");
  });
});

describe("doctor", () => {
  const state = (d: ReturnType<typeof diagnose>, tier: number, what: RegExp) => d.tiers[tier]!.checks.find((c) => what.test(c.what))?.state;
  const run = (env: NodeJS.ProcessEnv = {}, hasProgram = () => true) => diagnose({ root: dir, env, nodeVersion: "22.20.0", hasProgram });

  it("says to run init when there's no config", () => {
    const d = run();
    expect(d.working).toBe(0);
    expect(d.tiers[0]!.checks.find((c) => c.what === "config/")).toMatchObject({ state: "broken", detail: expect.stringContaining("pipeline init") });
    expect(formatDiagnosis(d)).toContain("Not working yet");
  });

  it("works without keys or a filled-in bank, and says what each missing piece adds", () => {
    runInit(dir);
    const d = run();
    expect(d.working).toBe(1);
    expect(state(d, 0, /^config/)).toBe("ok");
    expect(state(d, 0, /experience bank/)).toBe("off");
    expect(state(d, 1, /ANTHROPIC_API_KEY/)).toBe("off");
    expect(state(d, 2, /^email/)).toBe("off");
    expect(formatDiagnosis(d)).toContain("Tier 1 works.");
    expect(diagnose({ root: dir, env: {}, nodeVersion: "20.11.0" }).working).toBe(0);
  });

  it("reaches tier 2 with a bank, a key, and a name; a missing LaTeX engine only costs the PDFs", () => {
    runInit(dir);
    cpSync(join(dir, "profile.example", "experience_bank.yaml"), join(dir, "profile", "experience_bank.yaml"));
    const env = { ANTHROPIC_API_KEY: "k", CONTACT_NAME: "Pat Doe", SMTP_HOST: "smtp.example.com" };
    const d = run(env, () => false);
    expect(d.working).toBe(2);
    expect(state(d, 1, /LaTeX/)).toBe("off");
    expect(d.tiers[2]!.checks.find((c) => c.what === "email")?.detail).toMatch(/Partly set: SMTP_USER, SMTP_PASS, DIGEST_TO_EMAIL, DIGEST_FROM_EMAIL missing/);
    expect(run({ ...env, CONTACT_NAME: "" }).working).toBe(1);
  });

  it("reports a bank that names an undefined track", () => {
    runInit(dir);
    writeFileSync(join(dir, "profile", "experience_bank.yaml"), readFileSync(join(dir, "profile.example", "experience_bank.yaml"), "utf8").replace("tracks: [hardware]", "tracks: [chemistry]"));
    expect(run().tiers[0]!.checks.find((c) => c.what === "experience bank")?.detail).toMatch(/names track "chemistry"/);
  });
});

describe("starter sets", () => {
  const names = starterNames(ROOT);

  it("are the ones the docs name", () => {
    expect(names).toEqual(["data-statistics", "environmental", "life-sciences"]);
    const readme = readFileSync(join(ROOT, "starters", "README.md"), "utf8");
    for (const name of names) expect(readme).toContain(`\`${name}\``);
  });

  it.each(names)("%s: init gives a config and templates that load together", (name) => {
    cpSync(join(ROOT, "starters"), join(dir, "starters"), { recursive: true });
    const { created } = runInit(dir, { starter: name });
    for (const [, to] of STARTER_FILES) expect(created).toContain(to);
    expect(readFileSync(join(dir, "config", "tracks.yaml"), "utf8")).toBe(readFileSync(join(ROOT, "starters", name, "tracks.yaml"), "utf8"));
    const config = loadConfig(join(dir, "config"));
    const tracks = trackIds(config.tracks);
    expect(tracks.length).toBeGreaterThan(1);
    expect(config.watchlist.companies.length).toBeGreaterThan(3);
    // Every track has keywords, a description for the scoring prompt, and a resume structure.
    for (const t of tracks) {
      expect(config.tracks.tracks[t]!.title_keywords.length).toBeGreaterThan(3);
      expect(config.tracks.tracks[t]!.covers).not.toBe("");
    }
    const templates = loadTemplates(join(dir, "profile", "templates"), tracks);
    expect(Object.keys(templates.tracks).sort()).toEqual([...tracks].sort());
    // Simplify categories named by the starter's tracks reach the source's map.
    for (const list of Object.values(config.sources.simplify_newgrad.category_tracks)) for (const t of list) expect(tracks).toContain(t);
    // A starter's watchlist doesn't name the same board twice.
    const boards = config.watchlist.companies.map((c) => `${c.ats}:${c.token}`);
    expect(new Set(boards).size).toBe(boards.length);
  });

  it("refuses a starter that doesn't exist, naming the ones that do", () => {
    cpSync(join(ROOT, "starters"), join(dir, "starters"), { recursive: true });
    expect(() => runInit(dir, { starter: "astrology" })).toThrow(/No starter named "astrology"\. Available: data-statistics, environmental, life-sciences/);
    expect(existsSync(join(dir, "config"))).toBe(false);
  });
});
