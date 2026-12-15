import { execFile } from "node:child_process";
import { realpathSync } from "node:fs";
import { basename, isAbsolute, relative, resolve } from "node:path";
import { promisify } from "node:util";
import type { RepoStatus } from "./schemas.js";

const exec = promisify(execFile);

/** How often opening a view may fetch; Pull state always does. */
const FETCH_INTERVAL_MS = 5 * 60_000;

/**
 * What the "not pushed" banner needs from git: changes under the owner's paths that aren't
 * committed, commits on `main` that aren't on `origin/main`, and the reverse. Only `git fetch`
 * touches the network, and nothing here merges, commits, or changes the working tree.
 */
export class GitRemote {
  private fetchedAt: Date | null = null;
  private fetchError: string | null = null;
  private lastTry = 0;
  private inFlight: Promise<void> | null = null;

  constructor(
    private readonly cwd: string,
    private readonly branch = "main",
    private readonly remote = "origin",
  ) {}

  /** `git fetch origin main`, at most once every five minutes unless forced. */
  fetch(opts: { force?: boolean; now?: Date } = {}): Promise<void> {
    if (this.inFlight) return this.inFlight;
    const now = (opts.now ?? new Date()).getTime();
    if (!opts.force && now - this.lastTry < FETCH_INTERVAL_MS) return Promise.resolve();
    this.lastTry = now;
    this.inFlight = this.git(["fetch", "--quiet", this.remote, this.branch], 60_000)
      .then(
        () => {
          this.fetchedAt = new Date();
          this.fetchError = null;
        },
        (err: unknown) => {
          this.fetchError = gitError(err);
        },
      )
      .finally(() => (this.inFlight = null));
    return this.inFlight;
  }

  /**
   * The banner's counts for `paths`, with batch files new on the remote under `labelsDir`. A path
   * outside the repository (a `PIPELINE_BANK_PATH` elsewhere on disk) can't be committed, so it's
   * left out rather than making `git status` fail for the rest.
   */
  async status(paths: string[], labelsDir: string): Promise<RepoStatus> {
    const local = this.branch;
    const remote = `${this.remote}/${this.branch}`;
    const base = { fetchedAt: this.fetchedAt?.toISOString() ?? null, fetchError: this.fetchError };
    // Resolved through symlinks on both sides, so /tmp and /private/tmp (macOS) agree, and passed to git relative to the repository.
    const inside = paths
      .map((p) => relative(real(this.cwd), real(resolve(this.cwd, p))))
      .filter((rel) => !rel.startsWith("..") && !isAbsolute(rel));
    try {
      const porcelain = inside.length
        ? await this.git(["status", "--porcelain=v1", "-z", "--untracked-files=all", "--", ...inside])
        : "";
      // On its own first: outside a repository `git diff` fails with a different message than the
      // others, and whichever of three at once failed first would be the error shown.
      const ahead = await this.git(["rev-list", "--count", `${remote}..${local}`]);
      const [behind, added] = await Promise.all([
        this.git(["rev-list", "--count", `${local}..${remote}`]),
        this.git(["diff", "--name-only", "--diff-filter=A", `${local}...${remote}`, "--", labelsDir]),
      ]);
      return {
        ...base,
        uncommitted: statusPaths(porcelain),
        ahead: Number(ahead.trim()),
        behind: Number(behind.trim()),
        newBatches: added
          .split("\n")
          .map((f) => basename(f.trim()))
          .filter((f) => /^batch-.*\.yaml$/.test(f)),
        error: null,
      };
    } catch (err) {
      return { ...base, uncommitted: [], ahead: null, behind: null, newBatches: [], error: gitError(err) };
    }
  }

  private async git(args: string[], timeout = 15_000): Promise<string> {
    const { stdout } = await exec("git", args, {
      cwd: this.cwd,
      timeout,
      // Never wait on a password prompt; a fetch that needs one fails instead.
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    });
    return stdout;
  }
}

/** Paths from `git status --porcelain=v1 -z`; a rename's entry is followed by its old path, which is skipped. */
function statusPaths(out: string): string[] {
  const fields = out.split("\0").filter(Boolean);
  const paths: string[] = [];
  for (let i = 0; i < fields.length; i++) {
    const f = fields[i]!;
    paths.push(f.slice(3));
    if ("RC".includes(f[0]!) || "RC".includes(f[1]!)) i++;
  }
  return paths;
}

function gitError(err: unknown): string {
  const e = err as { stderr?: string; message?: string };
  return (e.stderr?.trim() || e.message || String(err)).split("\n").filter((l) => l.trim()).slice(0, 2).join("\n");
}

/** The path with symlinks resolved, or as given when it doesn't exist yet. */
function real(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}
