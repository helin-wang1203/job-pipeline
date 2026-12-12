import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { GitRemote } from "../src/server/git.js";

let dir: string;
let origin: string;
let local: string;
let other: string;

/** Runs git in `cwd` with a throwaway identity, so no global config is needed. */
function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", ...args], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function commitFile(repo: string, path: string, text: string) {
  mkdirSync(join(repo, path, ".."), { recursive: true });
  writeFileSync(join(repo, path), text);
  git(repo, "add", path);
  git(repo, "commit", "-q", "-m", `add ${path}`);
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "git-"));
  origin = join(dir, "origin.git");
  local = join(dir, "local");
  other = join(dir, "other");
  git(dir, "init", "-q", "--bare", "-b", "main", origin);
  git(dir, "clone", "-q", origin, local);
  git(local, "checkout", "-q", "-b", "main");
  commitFile(local, "profile/labels/batch-2026-10-21.yaml", "- label:\n  id: p1\n");
  git(local, "push", "-q", "origin", "main");
  git(dir, "clone", "-q", origin, other);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

// Each case runs a dozen git commands, which can take a second or more on a busy machine.
describe("not-pushed status", { timeout: 20_000 }, () => {
  it("is clean right after a clone", async () => {
    const status = await new GitRemote(local).status(["profile/labels"], "profile/labels");
    expect(status).toEqual({ uncommitted: [], ahead: 0, behind: 0, newBatches: [], fetchedAt: null, fetchError: null, error: null });
  });

  it("counts uncommitted label files and unpushed commits", async () => {
    writeFileSync(join(local, "profile/labels/batch-2026-10-21.yaml"), "- label: apply\n  id: p1\n");
    writeFileSync(join(local, "profile/labels/new file.yaml"), "");
    writeFileSync(join(local, "README.md"), "outside the watched paths\n");
    const remote = new GitRemote(local);
    expect((await remote.status(["profile/labels"], "profile/labels")).uncommitted.sort()).toEqual([
      "profile/labels/batch-2026-10-21.yaml",
      "profile/labels/new file.yaml",
    ]);
    git(local, "commit", "-q", "-am", "label");
    expect(await remote.status(["profile/labels"], "profile/labels")).toMatchObject({
      uncommitted: ["profile/labels/new file.yaml"],
      ahead: 1,
      behind: 0,
    });
  });

  it("sees new batches on the remote only after a fetch, and never merges them", async () => {
    commitFile(other, "profile/labels/batch-2026-10-25.yaml", "- label:\n  id: p2\n");
    git(other, "push", "-q", "origin", "main");
    const remote = new GitRemote(local);
    expect((await remote.status(["profile/labels"], "profile/labels")).behind).toBe(0);
    await remote.fetch({ now: new Date("2026-11-05T12:00:00Z") });
    const status = await remote.status(["profile/labels"], "profile/labels");
    expect(status).toMatchObject({ behind: 1, ahead: 0, newBatches: ["batch-2026-10-25.yaml"], fetchError: null });
    expect(status.fetchedAt).not.toBeNull();
    expect(git(local, "ls-files", "profile/labels").trim()).toBe("profile/labels/batch-2026-10-21.yaml");
  });

  it("fetches at most once every five minutes unless forced", async () => {
    const remote = new GitRemote(local);
    const t = new Date("2026-11-05T12:00:00Z");
    await remote.fetch({ now: t });
    commitFile(other, "profile/labels/batch-2026-10-25.yaml", "- label:\n  id: p2\n");
    git(other, "push", "-q", "origin", "main");
    await remote.fetch({ now: new Date(t.getTime() + 60_000) });
    expect((await remote.status(["profile/labels"], "profile/labels")).behind).toBe(0);
    await remote.fetch({ now: new Date(t.getTime() + 60_000), force: true });
    expect((await remote.status(["profile/labels"], "profile/labels")).behind).toBe(1);
  });

  it("reports a failed fetch and a repository it can't read", async () => {
    git(local, "remote", "set-url", "origin", join(dir, "missing.git"));
    const remote = new GitRemote(local);
    await remote.fetch();
    const status = await remote.status(["profile/labels"], "profile/labels");
    expect(status.fetchError).toMatch(/missing\.git|does not appear/);
    expect(status.ahead).toBe(0); // the counts still reflect what was last fetched
    // A bank file outside the repository can't be committed, so it's left out rather than failing the rest.
    const outside = await remote.status(["profile/labels", join(dir, "elsewhere", "experience_bank.yaml")], "profile/labels");
    expect(outside.error).toBeNull();
    expect(outside.ahead).toBe(0);
    const nowhere = await new GitRemote(dir).status(["profile/labels"], "profile/labels");
    expect(nowhere).toMatchObject({ ahead: null, behind: null });
    expect(nowhere.error).toMatch(/not a git repository/);
  });
});
