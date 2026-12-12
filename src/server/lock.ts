import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";

/** The lock file the app holds beside the database; `pull-state` reads it (src/pull-state.ts). */
export const lockPath = (dbPath: string) => `${dbPath}.app-lock`;

/**
 * A process's start time, so a lock whose pid was reused after a crash doesn't count: as `ps`
 * prints it, or on Windows (which has no `ps`) as PowerShell's Get-Process reports it.
 */
export function processStartTime(pid: number): string | null {
  try {
    const [cmd, args] =
      process.platform === "win32"
        ? (["powershell", ["-NoProfile", "-NonInteractive", "-Command", `(Get-Process -Id ${pid}).StartTime.ToFileTimeUtc()`]] as const)
        : (["ps", ["-o", "lstart=", "-p", String(pid)]] as const);
    return execFileSync(cmd, [...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim() || null;
  } catch {
    return null; // no such process
  }
}

/** The pid in the lock at `path` if that process is still running, the same check the script makes. */
export function lockHolder(path: string): number | null {
  if (!existsSync(path)) return null;
  const [pid, started] = readFileSync(path, "utf8").split("\n");
  if (!pid || !/^\d+$/.test(pid)) return null;
  return started && processStartTime(Number(pid)) === started ? Number(pid) : null;
}

/**
 * Writes the lock (pid, then start time, one per line) while the app has the database open, so a
 * terminal `pnpm run pull-state` refuses to replace the file under it. Returns the release function.
 */
export function holdLock(dbPath: string, pid = process.pid): () => void {
  const path = lockPath(dbPath);
  const holder = lockHolder(path);
  if (holder !== null && holder !== pid) throw new Error(`The app is already running (pid ${holder}) with ${dbPath} open.`);
  const content = `${pid}\n${processStartTime(pid)}\n`;
  writeFileSync(path, content);
  return () => {
    try {
      // Only remove our own lock, not one a later app wrote.
      if (readFileSync(path, "utf8") === content) rmSync(path);
    } catch {
      // already gone
    }
  };
}
