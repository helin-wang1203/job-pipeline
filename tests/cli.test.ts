import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Store } from "../src/db/store.js";
import { addSummarySchema } from "../src/server/schemas.js";

const ROOT = resolve(import.meta.dirname, "..");

describe("add --json", () => {
  let dir: string;
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  function add(args: string[], stdin: string) {
    dir = mkdtempSync(join(tmpdir(), "cli-"));
    const db = join(dir, "pipeline.sqlite");
    const res = spawnSync(process.execPath, ["--import", "tsx", "src/cli.ts", "add", ...args], {
      cwd: ROOT,
      input: stdin,
      encoding: "utf8",
      // The example config, so this passes where there is no config/ (the public repository).
      env: { ...process.env, PIPELINE_DB_PATH: db, PIPELINE_CONFIG_DIR: join(ROOT, "config.example"), ANTHROPIC_API_KEY: "" },
      timeout: 60_000,
    });
    return { ...res, db };
  }

  it("prints only the JSON summary on stdout, with progress on stderr", () => {
    const posting = "company: Acme Quantum\ntitle: Quantum Engineer\nurl: https://acme.example/jobs/1\nlocation: Boston, MA\n\nSenior staff role, 8+ years.\n";
    const res = add(["--file", "-", "--track", "quantum_research", "--shortlist", "--no-score", "--json"], posting);
    expect(res.status, res.stderr).toBe(0);
    const lines = res.stdout.trim().split("\n");
    expect(lines).toHaveLength(1);
    const summary = addSummarySchema.parse(JSON.parse(lines[0]!));
    expect(summary).toMatchObject({ company: "Acme Quantum", track: "quantum_research", merged: false, status: "shortlisted", score: null });
    expect(summary.wouldExclude).toBeTruthy();
    expect(res.stderr).toContain("Added (manual): Acme Quantum");

    const store = new Store(res.db);
    expect(store.application(summary.id)?.status).toBe("shortlisted");
    store.close();
  }, 60_000);

  it("exits non-zero with the reason on stderr and nothing on stdout", () => {
    const res = add(["--file", "-", "--json", "--no-score"], "title: No company\n\nText\n");
    expect(res.status).toBe(1);
    expect(res.stdout).toBe("");
    expect(res.stderr).toMatch(/company/i);
  }, 60_000);
});
