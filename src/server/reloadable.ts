import { watch } from "node:fs";
import type { LoadState } from "./schemas.js";

/**
 * A value loaded from files on disk that the server keeps current. A load that throws keeps the
 * previous value and records the error, so a half-saved YAML file never takes the app down.
 */
export class Reloadable<T> {
  value: T | null = null;
  private loadedAt: string | null = null;
  private error: string | null = null;

  constructor(private readonly load: () => T) {
    this.reload();
  }

  reload(now = new Date()): void {
    try {
      this.value = this.load();
      this.loadedAt = now.toISOString();
      this.error = null;
    } catch (err) {
      this.error = err instanceof Error ? err.message : String(err);
    }
  }

  state(): LoadState {
    return { loadedAt: this.loadedAt, error: this.error };
  }
}

/**
 * Reloads `target` when something in `dir` changes, or only `file` when given. The directory is
 * watched rather than the file, so editors that save by writing a new file and renaming it are
 * covered. Changes within `debounceMs` of each other cause one reload.
 */
export function watchDir(dir: string, target: { reload(): void }, opts: { file?: string; debounceMs?: number } = {}): { close(): void } {
  const listener = changeListener(target, opts);
  const watcher = watch(dir, (_event, name) => listener.onChange(name));
  return {
    close() {
      listener.cancel();
      watcher.close();
    },
  };
}

/** The filtering and debouncing behind `watchDir`, apart from the file system so it can be tested. */
export function changeListener(target: { reload(): void }, opts: { file?: string; debounceMs?: number } = {}) {
  let timer: NodeJS.Timeout | undefined;
  return {
    /** `name` is the changed file's name, or null when the platform doesn't say. */
    onChange(name: string | null): void {
      if (opts.file && name !== null && name !== opts.file) return;
      clearTimeout(timer);
      timer = setTimeout(() => target.reload(), opts.debounceMs ?? 100);
    },
    cancel(): void {
      clearTimeout(timer);
    },
  };
}
