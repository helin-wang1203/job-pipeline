import { spawn } from "node:child_process";
import { createWriteStream, existsSync, renameSync, rmSync } from "node:fs";
import { MANUAL_SOURCE } from "./sources/manual.js";
import { Store } from "./db/store.js";
import { lockHolder, lockPath } from "./server/lock.js";

/** Carries what exists only locally into a freshly pulled database: hand-added postings, application statuses, LLM usage. */
export function carryApplications(from: string, to: string, log: (msg: string) => void = console.log): void {
  if (!existsSync(from)) return;
  const store = new Store(to);
  try {
    const manual = store.copyManualPostingsFrom(from, MANUAL_SOURCE);
    if (manual) log(`Kept ${manual} posting(s) added by hand from ${from}.`);
    const n = store.copyApplicationsFrom(from);
    if (n) log(`Kept ${n} application status(es) from ${from}.`);
    const usage = store.copyLlmUsageFrom(from);
    if (usage) log(`Kept ${usage} LLM usage row(s) from ${from}, so local spend still counts toward the budget.`);
  } finally {
    store.close();
  }
}

/** Runs git with `args`; `outFile` receives its stdout. Resolves with the exit code (null if it was killed). */
export type RunGit = (args: string[], opts: { outFile?: string; signal: AbortSignal; cwd?: string }) => Promise<number | null>;

const realGit: RunGit = (args, { outFile, signal, cwd }) =>
  new Promise((resolve) => {
    const child = spawn("git", args, { stdio: ["ignore", outFile ? "pipe" : "inherit", "inherit"], signal, cwd });
    let closed: Promise<void> = Promise.resolve();
    if (outFile) {
      const out = createWriteStream(outFile);
      closed = new Promise((done) => out.on("close", () => done()));
      child.stdout!.pipe(out);
    }
    child.on("error", () => void closed.then(() => resolve(null)));
    child.on("close", (code) => void closed.then(() => resolve(code)));
  });

/**
 * `pnpm run pull-state`: replace the local database with the state branch's, carrying over local
 * application statuses and postings added by hand. Refuses while the app has the database open,
 * unless the app itself is running the pull (`appPull`, after closing its connection).
 *
 * The database is only ever replaced by the final rename, so it's intact whenever this fails or is
 * stopped (`signal`), and the half-written copy is removed. Returns the exit code.
 */
export async function pullState(deps: {
  dbPath: string;
  appPull: boolean;
  /** The repository to pull in; the working directory by default. */
  cwd?: string;
  signal?: AbortSignal;
  git?: RunGit;
  log?: (msg: string) => void;
  error?: (msg: string) => void;
}): Promise<number> {
  const { dbPath: db } = deps;
  const log = deps.log ?? console.log;
  const error = deps.error ?? console.error;
  const git = deps.git ?? realGit;
  const signal = deps.signal ?? new AbortController().signal;

  if (!deps.appPull) {
    // A lock left by a crash names a pid that is gone or was reused; `lockHolder` ignores it.
    const pid = lockHolder(lockPath(db));
    if (pid !== null) {
      error(`The app (pid ${pid}) has ${db} open. Use Pull state on its Health page, or stop the app and run this again.`);
      return 1;
    }
  }

  const pull = `${db}-pull`;
  const cleanup = () => {
    for (const f of [pull, `${pull}-wal`, `${pull}-shm`]) rmSync(f, { force: true });
  };
  cleanup(); // a copy left by a pull that was killed outright
  const stopped = () => {
    cleanup();
    error(`pull-state stopped; ${db} is unchanged`);
    return 143;
  };
  try {
    const ok =
      (await git(["fetch", "-q", "origin", "state"], { signal, cwd: deps.cwd })) === 0 &&
      (await git(["show", "origin/state:pipeline.sqlite"], { outFile: pull, signal, cwd: deps.cwd })) === 0;
    if (signal.aborted) return stopped();
    if (!ok) throw new Error("git couldn't fetch the state branch's database");
    carryApplications(db, pull, log);
    if (signal.aborted) return stopped();
    renameSync(pull, db);
    log(`Copied the state branch database to ${db}`);
    return 0;
  } catch (err) {
    if (signal.aborted) return stopped();
    cleanup();
    error(`pull-state failed; ${db} is unchanged (${err instanceof Error ? err.message : err})`);
    return 1;
  }
}
