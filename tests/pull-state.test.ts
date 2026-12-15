import Database from "better-sqlite3";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Store } from "../src/db/store.js";
import type { Config } from "../src/config.js";
import type { LoadedBank } from "../src/scoring/bank.js";
import { createApp, pullJob } from "../src/server/app.js";
import { Db } from "../src/server/db.js";
import { GitRemote } from "../src/server/git.js";
import { JobBusyError, JobRunner } from "../src/server/jobs.js";
import { holdLock, lockHolder, lockPath } from "../src/server/lock.js";
import { pullState, type RunGit } from "../src/pull-state.js";
import { Reloadable } from "../src/server/reloadable.js";
import type { LoadedTemplates } from "../src/tailoring/types.js";

// The lock reads a process's start time, which on Windows means starting PowerShell: seconds each
// time on a busy machine, and several times per test.
if (process.platform === "win32") vi.setConfig({ testTimeout: 30_000 });

const ROOT = resolve(import.meta.dirname, "..");
let dir: string;
let dbPath: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "pull-"));
  dbPath = join(dir, "pipeline.sqlite");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** A database file with one run recorded under `command`, to tell databases apart. */
function databaseWithRun(path: string, command: string): void {
  const store = new Store(path);
  store.startRun(command);
  store.close();
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function finished(runner: JobRunner) {
  while (runner.current()?.status === "running") await runner.changed();
  return runner.current()!;
}

describe("Pull state", () => {
  it("closes the database, lets the script replace it, and reopens the new file", async () => {
    databaseWithRun(dbPath, "local");
    const pulled = join(dir, "pulled.sqlite");
    databaseWithRun(pulled, "from-state-branch");
    const db = new Db(dbPath, () => new Store(dbPath));
    expect(db.get().recentRuns(1)[0]!.command).toBe("local");

    // Stands in for the pull-state command: fails unless the app closed the database first.
    const script = `
      const fs = require("node:fs");
      if (fs.existsSync(process.env.PIPELINE_DB_PATH + "-wal")) { console.error("database still open"); process.exit(1); }
      if (process.env.PIPELINE_APP_PULL !== "1") process.exit(1);
      fs.copyFileSync(${JSON.stringify(pulled)}, process.env.PIPELINE_DB_PATH);
      console.log("Copied");`;
    const runner = new JobRunner([]);
    let fetched = 0;
    const started = runner.start({ ...pullJob(db, () => fetched++), command: [process.execPath, "-e", script] });
    expect(started.kind).toBe("pull");
    expect(() => db.get()).toThrow(/Pulling state/);
    const done = await finished(runner);
    expect(done).toMatchObject({ status: "succeeded", error: null });
    expect(runner.linesFrom(0)).toEqual(["Copied"]);
    expect(fetched).toBe(1); // and git fetch origin main, for the not-pushed banner
    expect(db.get().recentRuns(1)[0]!.command).toBe("from-state-branch");
    db.close();
  });

  it("answers 503 while the database is closed", async () => {
    databaseWithRun(dbPath, "local");
    const db = new Db(dbPath, () => new Store(dbPath));
    const app = createApp({
      port: 4319,
      config: new Reloadable(() => ({}) as Config),
      templates: new Reloadable(() => ({}) as LoadedTemplates),
      bank: new Reloadable(() => ({ hash: "h" }) as LoadedBank),
      db,
      jobs: new JobRunner([]),
      git: new GitRemote(tmpdir()),
    });
    expect(db.closeForReplace()).toBe(true);
    const res = await app.request("http://localhost:4319/api/rankings", { headers: { host: "localhost:4319" } });
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: "Pulling state; the database is back in a moment." });
    db.reopen();
    expect((await app.request("http://localhost:4319/api/rankings", { headers: { host: "localhost:4319" } })).status).toBe(200);
    db.close();
  });

  it("says so when the pulled file can't be reopened", async () => {
    databaseWithRun(dbPath, "local");
    let opens = 0;
    const db = new Db(dbPath, () => {
      if (++opens === 2) throw new Error("file is not a database");
      return new Store(dbPath);
    });
    const runner = new JobRunner([]);
    runner.start({ ...pullJob(db), command: [process.execPath, "-e", "process.exit(0)"] });
    const done = await finished(runner);
    expect(done.status).toBe("failed");
    expect(done.error).toMatch(/Afterwards: file is not a database/);
    expect(() => db.get()).toThrow(/couldn't be reopened after the pull: file is not a database/);
    // The next pull closes nothing (there's nothing open) and reopens the file.
    runner.start({ ...pullJob(db), command: [process.execPath, "-e", "process.exit(0)"] });
    expect((await finished(runner)).status).toBe("succeeded");
    expect(db.get().recentRuns(1)[0]!.command).toBe("local");
    db.close();
  });

  it("stops the job's children too", async () => {
    const runner = new JobRunner([]);
    // A command with a child of its own, as a pull has `git show`: stop() must reach the child, not just the parent.
    const parent = `
      const child = require("node:child_process").spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { stdio: "ignore" });
      console.log(child.pid);
      setTimeout(() => {}, 30000);`;
    runner.start({ kind: "pull", label: "x", args: [], command: [process.execPath, "-e", parent] });
    while (!runner.linesFrom(0).length) await runner.changed();
    const sleeper = Number(runner.linesFrom(0)[0]);
    expect(sleeper).toBeGreaterThan(0);
    runner.stop();
    // POSIX signals the process group; Windows ends the process tree, which reports no signal.
    expect((await finished(runner)).error).toMatch(process.platform === "win32" ? /^The command was stopped\.$/ : /stopped \(SIGTERM\)/);
    for (let i = 0; i < 50 && alive(sleeper); i++) await new Promise((r) => setTimeout(r, 20));
    expect(alive(sleeper)).toBe(false);
  });

  it("refuses while another process has the database open, and keeps working", () => {
    databaseWithRun(dbPath, "local");
    const other = new Database(dbPath); // a CLI command in another terminal
    other.pragma("journal_mode = WAL");
    other.prepare("SELECT count(*) FROM runs").get();
    const db = new Db(dbPath, () => new Store(dbPath));
    const runner = new JobRunner([]);
    expect(() => runner.start({ ...pullJob(db), command: [process.execPath, "-e", "process.exit(0)"] })).toThrow(JobBusyError);
    expect(runner.current()).toBeNull();
    expect(db.get().recentRuns(1)[0]!.command).toBe("local");
    other.close();
    db.close();
  });
});

describe("the app's lock file", () => {
  it("names the running app until released", () => {
    const release = holdLock(dbPath);
    expect(lockHolder(lockPath(dbPath))).toBe(process.pid);
    release();
    expect(existsSync(lockPath(dbPath))).toBe(false);
  });

  it("stops a second app, but not a lock left by a crash", () => {
    const release = holdLock(dbPath, process.ppid);
    expect(() => holdLock(dbPath)).toThrow(/already running/);
    release();
    writeFileSync(lockPath(dbPath), "999999\nMon Jan  1 00:00:00 2024\n");
    expect(lockHolder(lockPath(dbPath))).toBeNull();
    holdLock(dbPath)();
  });
});

describe("pull-state", () => {
  const noGit: RunGit = async () => 1; // git pointed nowhere: getting past the lock means failing at git
  function pull(over: Partial<Parameters<typeof pullState>[0]> = {}) {
    const out: string[] = [];
    const err: string[] = [];
    return pullState({ dbPath, appPull: false, git: noGit, log: (m) => out.push(m), error: (m) => err.push(m), ...over }).then((code) => ({ code, out: out.join("\n"), err: err.join("\n") }));
  }

  it("refuses while the app holds the lock", async () => {
    databaseWithRun(dbPath, "local");
    const before = readFileSync(dbPath);
    const release = holdLock(dbPath);
    const res = await pull();
    expect(res.code).toBe(1);
    expect(res.err).toMatch(/The app \(pid \d+\) has .* open/);
    expect(readFileSync(dbPath)).toEqual(before);
    release();
  });

  it("goes ahead for the app's own pull and for a stale lock, leaving the database alone when the pull fails", async () => {
    databaseWithRun(dbPath, "local");
    copyFileSync(dbPath, join(dir, "before.sqlite"));
    const release = holdLock(dbPath);
    const own = await pull({ appPull: true });
    expect(own.err).not.toMatch(/has .* open/);
    expect(own.err).toMatch(/pull-state failed; .* is unchanged/);
    release();

    writeFileSync(lockPath(dbPath), "999999\nMon Jan  1 00:00:00 2024\n");
    const stale = await pull();
    expect(stale.err).toMatch(/pull-state failed/);
    expect(readFileSync(dbPath)).toEqual(readFileSync(join(dir, "before.sqlite")));
    expect(existsSync(`${dbPath}-pull`)).toBe(false);
  });

  it("replaces the database with the state branch's, keeping local application statuses", async () => {
    const local = new Store(dbPath);
    local.startRun("local");
    local.close();
    const state = join(dir, "state.sqlite");
    databaseWithRun(state, "from-state-branch");
    const calls: string[][] = [];
    const git: RunGit = async (args, { outFile }) => {
      calls.push(args);
      if (outFile) copyFileSync(state, outFile);
      return 0;
    };
    const res = await pull({ git });
    expect(res).toMatchObject({ code: 0, out: expect.stringContaining("Copied the state branch database") });
    expect(calls).toEqual([["fetch", "-q", "origin", "state"], ["show", "origin/state:pipeline.sqlite"]]);
    const pulled = new Store(dbPath);
    expect(pulled.recentRuns(1)[0]!.command).toBe("from-state-branch");
    pulled.close();
    expect(existsSync(`${dbPath}-pull`)).toBe(false);
  });

  it("removes its half-written copy when stopped midway, and one left by a pull that was killed", async () => {
    databaseWithRun(dbPath, "local");
    const before = readFileSync(dbPath);
    writeFileSync(`${dbPath}-pull-wal`, "left by a killed pull");
    const stop = new AbortController();
    // A stand-in `git show` that starts writing the copy, then hangs until stopped, as a slow one would.
    const git: RunGit = (_args, { outFile, signal }) =>
      new Promise((resolve) => {
        if (!outFile) return resolve(0);
        expect(existsSync(`${dbPath}-pull-wal`)).toBe(false);
        writeFileSync(outFile, "partial");
        signal.addEventListener("abort", () => resolve(null));
        stop.abort();
      });
    const res = await pull({ appPull: true, git, signal: stop.signal });
    expect(res.code).toBe(143);
    expect(res.err).toMatch(/pull-state stopped; .* is unchanged/);
    expect(existsSync(`${dbPath}-pull`)).toBe(false);
    expect(readFileSync(dbPath)).toEqual(before);
  });

  it("downloads the real state branch with git, byte for byte", async () => {
    const git = (cwd: string, ...args: string[]) =>
      execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", ...args], { cwd, stdio: ["ignore", "pipe", "pipe"] });
    const origin = join(dir, "origin.git");
    const seed = join(dir, "seed");
    const clone = join(dir, "clone");
    git(dir, "init", "-q", "--bare", "-b", "main", origin);
    git(dir, "init", "-q", "-b", "state", seed);
    databaseWithRun(join(seed, "pipeline.sqlite"), "from-state-branch");
    const committed = readFileSync(join(seed, "pipeline.sqlite"));
    git(seed, "add", "pipeline.sqlite");
    git(seed, "commit", "-q", "-m", "state");
    git(seed, "push", "-q", origin, "state");
    git(dir, "clone", "-q", origin, clone);

    const res = await pull({ git: undefined, cwd: clone });
    expect(res).toMatchObject({ code: 0, err: "" });
    expect(readFileSync(dbPath)).toEqual(committed);
  });

  it("runs from the CLI without a config", async () => {
    databaseWithRun(dbPath, "local");
    const release = holdLock(dbPath);
    const env = { ...process.env, PIPELINE_DB_PATH: dbPath, PIPELINE_APP_PULL: "", PIPELINE_CONFIG_DIR: join(dir, "no-config") };
    const res = spawnSync(process.execPath, ["--import", "tsx", "src/cli.ts", "pull-state"], { cwd: ROOT, encoding: "utf8", env });
    expect(res.status).toBe(1);
    expect(res.stderr).toMatch(/The app \(pid \d+\) has .* open/);
    release();
  });
});
