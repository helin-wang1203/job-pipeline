import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import type { z } from "zod";
import type { JobKind, JobView } from "./schemas.js";

/** One CLI command for the runner to start, e.g. `add <link> --json`. */
export type JobSpec = {
  kind: JobKind;
  /** What the UI shows while it runs. */
  label: string;
  args: string[];
  stdin?: string;
  /** Runs this instead of the runner's CLI command (tests use it). */
  command?: string[];
  /** Added to the server's environment. */
  env?: Record<string, string>;
  /**
   * Validates the JSON summary the command prints on stdout. Without one, stdout is part of the
   * log, and the job succeeds on exit code 0.
   */
  summary?: z.ZodType;
  /** Runs before the command starts; throwing refuses the job. */
  before?: () => void;
  /** Runs once the command ends, whatever happened. An error it throws fails the job. */
  after?: () => void;
};

/** A job that can't start now: one is already running, or its `before` step refused. */
export class JobBusyError extends Error {}

/** Lines of stderr kept in an error message when a job fails. */
const ERROR_TAIL = 12;

/**
 * Runs long jobs (add, tailor, pull state) as CLI child processes, one at a time. The newest job,
 * running or finished, stays in memory with its stderr lines, so a page that reconnects can replay
 * the log from where it left off.
 */
export class JobRunner {
  private job: JobView | null = null;
  private lines: string[] = [];
  private child: ChildProcess | null = null;
  private stopping: ChildProcess | null = null;
  private waiters: (() => void)[] = [];
  private nextId = 1;

  /** `command` runs the CLI, e.g. [tsx, "src/cli.ts"]; a job's args are appended. */
  constructor(private readonly command: string[]) {}

  current(): JobView | null {
    return this.job && { ...this.job, lines: this.lines.length };
  }

  /** The job's log lines from `from` on. */
  linesFrom(from: number): string[] {
    return this.lines.slice(Math.max(0, from));
  }

  /** Resolves on the job's next log line or its end. */
  changed(): Promise<void> {
    return new Promise((resolve) => this.waiters.push(resolve));
  }

  start(spec: JobSpec, now = new Date()): JobView {
    if (this.job?.status === "running") throw new JobBusyError(`A job is already running: ${this.job.label}`);
    spec.before?.();
    const [cmd, ...base] = spec.command ?? this.command;
    const args = [...base, ...spec.args];
    this.lines = [];
    this.job = {
      id: this.nextId++,
      kind: spec.kind,
      label: spec.label,
      status: "running",
      startedAt: now.toISOString(),
      finishedAt: null,
      exitCode: null,
      lines: 0,
      summary: null,
      error: null,
    };
    const job = this.job;
    // Its own process group, so `stop` can signal the command and everything it spawned (a pull
    // script's `git show` and `carry-applications`), not just the shell that started them.
    const child = spawn(cmd!, args, {
      stdio: ["pipe", "pipe", "pipe"],
      env: spec.env ? { ...process.env, ...spec.env } : undefined,
      detached: process.platform !== "win32",
    });
    this.child = child;
    let stdout = "";
    const partial = { out: "", err: "" };
    const toLog = (stream: "out" | "err") => (d: string) => {
      const parts = (partial[stream] + d).split(/\r?\n/);
      partial[stream] = parts.pop()!;
      this.push(parts);
    };
    if (spec.summary) child.stdout!.setEncoding("utf8").on("data", (d: string) => (stdout += d));
    else child.stdout!.setEncoding("utf8").on("data", toLog("out"));
    child.stderr!.setEncoding("utf8").on("data", toLog("err"));
    child.stdin!.on("error", () => {}); // a command that exits before reading stdin
    child.stdin!.end(spec.stdin ?? "");

    let done = false;
    const finish = (exitCode: number | null, error: string | null) => {
      if (done) return;
      done = true;
      this.push([partial.out, partial.err].filter(Boolean));
      if (error === null && exitCode === 0) {
        if (spec.summary) {
          const parsed = parseSummary(stdout, spec.summary);
          if (parsed.ok) job.summary = parsed.value;
          else error = parsed.error;
        }
      } else if (error === null) {
        const tail = this.lines.slice(-ERROR_TAIL).join("\n");
        error = `The command exited with code ${exitCode}${tail ? `:\n${tail}` : "."}`;
      }
      try {
        spec.after?.();
      } catch (err) {
        error = [error, `Afterwards: ${err instanceof Error ? err.message : err}`].filter(Boolean).join("\n");
      }
      job.status = error === null ? "succeeded" : "failed";
      job.error = error;
      job.exitCode = exitCode;
      job.finishedAt = new Date().toISOString();
      this.child = null;
      this.wake();
    };
    child.on("error", (err) => finish(null, `Couldn't start the command: ${err.message}`));
    child.on("close", (code, signal) => {
      // taskkill ends a command with an exit code and no signal, so a stop is remembered too.
      const stopped = signal ? `The command was stopped (${signal}).` : this.stopping === child ? "The command was stopped." : null;
      finish(code, stopped);
    });
    return this.current()!;
  }

  /** Stops a running job and its children, e.g. when the server shuts down. */
  stop(): void {
    const child = this.child;
    if (!child) return;
    this.stopping = child;
    if (child.pid && process.platform !== "win32") {
      try {
        process.kill(-child.pid, "SIGTERM"); // the whole process group
        return;
      } catch {
        // The group is already gone, or this platform can't signal one; fall through.
      }
    }
    if (child.pid && process.platform === "win32") {
      // Windows has no process groups to signal: end the command's whole tree. It can't clean up
      // after itself there, so `pull-state` removes a half-written copy when it next starts.
      const killed = spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" });
      if (killed.status === 0) return;
    }
    child.kill("SIGTERM");
  }

  private push(lines: string[]): void {
    if (!lines.length) return;
    this.lines.push(...lines);
    this.wake();
  }

  private wake(): void {
    for (const w of this.waiters.splice(0)) w();
  }
}

function parseSummary(stdout: string, schema: z.ZodType): { ok: true; value: unknown } | { ok: false; error: string } {
  const last = stdout.trim().split("\n").pop() ?? "";
  try {
    const parsed = schema.safeParse(JSON.parse(last));
    if (parsed.success) return { ok: true, value: parsed.data };
    return { ok: false, error: `The command's summary didn't match what the app expects: ${parsed.error.message}` };
  } catch {
    return { ok: false, error: "The command finished but printed no summary." };
  }
}
