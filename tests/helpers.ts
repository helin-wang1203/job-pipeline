import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";
import { loadConfig, type WatchlistEntry } from "../src/config.js";
import type { NormalizedPosting } from "../src/types.js";

/** The tracks the tests' config defines, in its order. */
export const TRACKS = ["software_data", "hardware", "quantum_research"];

export const NOW = new Date("2026-10-18T12:00:00Z");

export function fixture(name: string): unknown {
  return JSON.parse(readFileSync(join(import.meta.dirname, "fixtures", name), "utf8"));
}

/**
 * The repository's example config (config.example/), which the tests run against, with the rules it
 * ships switched off turned on so they stay tested: US-only, company exclusions, and a banned pattern.
 */
export function realConfig() {
  const config = loadConfig(join(import.meta.dirname, "..", "config.example"));
  const { companies } = parse(readFileSync(join(import.meta.dirname, "fixtures", "exclude-companies.yaml"), "utf8")) as { companies: string[] };
  config.profile.us_only = true;
  config.filters.exclude.companies = companies;
  config.tailoring.banned_patterns = ["co-?founder"];
  return config;
}

/** The example templates and the fictional sample bank (profile.example/). */
export const EXAMPLE_TEMPLATES = join(import.meta.dirname, "..", "profile.example", "templates");
export const SAMPLE_BANK = join(import.meta.dirname, "..", "profile.example", "experience_bank.yaml");

/**
 * The banks the "your own wording must pass" tests run over: the sample, and this copy's own bank
 * when there is one, checked against this copy's own config (a private copy has both; the public repository neither).
 */
export function banksUnderTest(): { name: string; path: string; config: ReturnType<typeof loadConfig> }[] {
  const banks = [{ name: "sample bank", path: SAMPLE_BANK, config: realConfig() }];
  const own = process.env.PIPELINE_BANK_PATH || join(import.meta.dirname, "..", "profile", "experience_bank.yaml");
  const ownConfig = process.env.PIPELINE_CONFIG_DIR ?? join(import.meta.dirname, "..", "config");
  if (existsSync(own) && existsSync(ownConfig)) banks.push({ name: "own bank", path: own, config: loadConfig(ownConfig) });
  return banks;
}

export function entry(overrides: Partial<WatchlistEntry> = {}): WatchlistEntry {
  return { name: "Example Co", ats: "greenhouse", token: "exampleco", tracks: ["software_data"], ...overrides };
}

export function posting(overrides: Partial<NormalizedPosting> = {}): NormalizedPosting {
  return {
    id: "test-id",
    source: "greenhouse",
    sourceUrl: "https://example.com/board",
    applyUrl: "https://example.com/apply/1",
    company: "Example Co",
    title: "Software Engineer, New Grad",
    location: ["Seattle, WA"],
    remote: null,
    postedAt: "2026-10-10T00:00:00.000Z",
    descriptionText: "",
    ats: "greenhouse",
    pay: null,
    raw: {},
    ...overrides,
  };
}
