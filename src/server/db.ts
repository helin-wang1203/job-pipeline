import { existsSync } from "node:fs";
import type { Store } from "../db/store.js";

/**
 * Thrown by `Db.get` while a pull has the database closed, or after the pulled file couldn't be
 * opened; the server answers 503 with the message.
 */
export class PullingStateError extends Error {
  constructor(reopenError: string | null = null) {
    super(
      reopenError
        ? `The database couldn't be reopened after the pull: ${reopenError}. Pull state again, or restart the app.`
        : "Pulling state; the database is back in a moment.",
    );
  }
}

/**
 * The server's database connection, which a Pull state job closes and reopens around replacing the
 * file (docs/app-design.md, Pipeline health).
 */
export class Db {
  private store: Store | null;
  /** Why the last `reopen` failed, so routes say so instead of "back in a moment". */
  private reopenError: string | null = null;

  /** `open` opens the database at `path` (a function, so tests can seed it). */
  constructor(
    readonly path: string,
    private readonly open: () => Store,
  ) {
    this.store = open();
  }

  get(): Store {
    if (!this.store) throw new PullingStateError(this.reopenError);
    return this.store;
  }

  /**
   * Closes the connection, which checkpoints and removes the WAL when no other connection has the
   * database open. Returns false, with the connection reopened, if the WAL is still there: some other
   * process (a CLI command in another terminal) has it open, and replacing the file under it isn't safe.
   */
  closeForReplace(): boolean {
    this.store?.close();
    this.store = null;
    this.reopenError = null;
    if (existsSync(`${this.path}-wal`)) {
      this.reopen();
      return false;
    }
    return true;
  }

  /** Reopens the file. An open that fails (a corrupt or incompatible pull) is remembered and rethrown. */
  reopen(): void {
    if (this.store) return;
    try {
      this.store = this.open();
      this.reopenError = null;
    } catch (err) {
      this.reopenError = err instanceof Error ? err.message : String(err);
      throw err;
    }
  }

  close(): void {
    this.store?.close();
    this.store = null;
  }
}
