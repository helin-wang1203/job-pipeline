import { mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Config } from "../src/config.js";
import { Store } from "../src/db/store.js";
import { loadBank, type LoadedBank } from "../src/scoring/bank.js";
import { addJob, createApp, rankerStatus, type AppDeps } from "../src/server/app.js";
import { Db } from "../src/server/db.js";
import { GitRemote } from "../src/server/git.js";
import { LabelStore } from "../src/ranker/labels.js";
import { JobBusyError, JobRunner } from "../src/server/jobs.js";
import { changeListener, Reloadable, watchDir } from "../src/server/reloadable.js";
import type { ScoreResult } from "../src/scoring/types.js";
import {
  addSummarySchema,
  BOARD_STATUSES,
  boardSchema,
  bankCheckSchema,
  bankHashSchema,
  bankViewSchema,
  budgetSchema,
  healthSchema,
  jobStateSchema,
  jobViewSchema,
  labelBatchesSchema,
  labelBatchSchema,
  pipelineSchema,
  postingDetailSchema,
  rankingsSchema,
  repoStatusSchema,
  type AddSummary,
  type JobView,
} from "../src/server/schemas.js";
import type { LoadedTemplates } from "../src/tailoring/types.js";
import type { Evaluation, PostingStatus } from "../src/types.js";
import { NOW, posting, realConfig } from "./helpers.js";

const PORT = 4319;
/** A stand-in for the CLI: `node -e <script> -- <args...>`; each test passes its script as the first arg. */
const STUB = [process.execPath, "-e"];
const SRC = resolve(import.meta.dirname, "..", "src");

/** Every module `file` reaches through relative imports, and the bare (package) imports among them. */
function importGraph(file: string): { modules: string[]; bare: Map<string, string> } {
  const seen = new Set<string>();
  const bare = new Map<string, string>();
  const visit = (f: string) => {
    if (seen.has(f)) return;
    seen.add(f);
    const text = readFileSync(f, "utf8");
    for (const m of text.matchAll(/^\s*(?:import|export)\s(?:[^'"]*?\sfrom\s)?["']([^"']+)["']/gm)) {
      const spec = m[1]!;
      if (spec.startsWith(".")) visit(resolve(dirname(f), spec.replace(/\.js$/, ".ts")));
      else bare.set(spec, f);
    }
  };
  visit(file);
  return { modules: [...seen], bare };
}

describe("shared schemas", () => {
  it("reach no Node-only module, so the UI can bundle them", () => {
    const { modules, bare } = importGraph(join(SRC, "server", "schemas.ts"));
    expect(modules.length).toBeGreaterThan(0);
    for (const [spec, from] of bare) expect(spec, `${from} imports ${spec}`).toBe("zod");
  });

  it("include the tailoring schemas, which stay Node-free", () => {
    const { bare } = importGraph(join(SRC, "tailoring", "schemas.ts"));
    expect([...bare.keys()]).toEqual(["zod"]);
  });

  it("catch a Node import further down the graph", () => {
    const { bare } = importGraph(join(SRC, "tailoring", "types.ts"));
    expect([...bare.keys()]).toContain("node:fs");
  });
});

describe("Reloadable", () => {
  it("keeps the last good value and reports the failed reload", () => {
    let next: () => number = () => 1;
    const r = new Reloadable(() => next());
    expect(r.value).toBe(1);
    next = () => {
      throw new Error("bad YAML");
    };
    r.reload();
    expect(r.value).toBe(1);
    expect(r.state()).toMatchObject({ error: "bad YAML", loadedAt: expect.any(String) });
    next = () => 2;
    r.reload();
    expect(r.value).toBe(2);
    expect(r.state().error).toBeNull();
  });

  it("starts with no value when the first load fails", () => {
    const r = new Reloadable<number>(() => {
      throw new Error("missing");
    });
    expect(r.value).toBeNull();
    expect(r.state()).toEqual({ loadedAt: null, error: "missing" });
  });
});

describe("watching files", () => {
  afterEach(() => vi.useRealTimers());

  it("reloads once per burst of changes to the watched file", () => {
    vi.useFakeTimers();
    const reload = vi.fn();
    const l = changeListener({ reload }, { file: "bank.yaml", debounceMs: 100 });
    l.onChange("bank.yaml");
    l.onChange("bank.yaml");
    vi.advanceTimersByTime(99);
    l.onChange(null); // some platforms don't name the file; reload to be safe
    vi.advanceTimersByTime(100);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("ignores other files in the directory when given one", () => {
    vi.useFakeTimers();
    const reload = vi.fn();
    const l = changeListener({ reload }, { file: "bank.yaml", debounceMs: 10 });
    l.onChange("bank.yaml.tmp");
    l.onChange("other.yaml");
    vi.advanceTimersByTime(50);
    expect(reload).not.toHaveBeenCalled();
  });

  it("drops a pending reload when closed", () => {
    vi.useFakeTimers();
    const reload = vi.fn();
    const l = changeListener({ reload }, { debounceMs: 10 });
    l.onChange("tracks.yaml");
    l.cancel();
    vi.advanceTimersByTime(50);
    expect(reload).not.toHaveBeenCalled();
  });

  it("sees a save by rename on the real file system", async () => {
    const dir = mkdtempSync(join(tmpdir(), "watch-"));
    writeFileSync(join(dir, "bank.yaml"), "a");
    const r = new Reloadable(() => readFileSync(join(dir, "bank.yaml"), "utf8"));
    const w = watchDir(dir, r, { file: "bank.yaml", debounceMs: 10 });
    try {
      // macOS can take a moment to start delivering events, so keep saving until one lands.
      await vi.waitFor(
        () => {
          writeFileSync(join(dir, "bank.yaml.tmp"), "b");
          renameSync(join(dir, "bank.yaml.tmp"), join(dir, "bank.yaml"));
          expect(r.value).toBe("b");
        },
        { timeout: 10_000, interval: 200 },
      );
    } finally {
      w.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

const tmpDirs: string[] = [];
const tmpStores: Store[] = [];
afterEach(() => {
  // Windows won't delete a database that is still open.
  for (const s of tmpStores.splice(0)) if (s.db.open) s.close();
  for (const d of tmpDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function tempStore(): Store {
  const dir = mkdtempSync(join(tmpdir(), "app-db-"));
  tmpDirs.push(dir);
  const store = new Store(join(dir, "pipeline.sqlite"));
  tmpStores.push(store);
  return store;
}

/** A holder for a store the test made; tests that close and reopen it use a real path instead. */
function testDb(store: Store): Db {
  return new Db(store.db.name, () => store);
}

function evaluation(status: PostingStatus = "included"): Evaluation {
  return { status, reason: status === "included" ? null : "test", track: "hardware", secondaryTrack: null, crossover: false, flags: ["phd"], companySize: "startup" };
}

function score(fit: number): ScoreResult {
  return { track: "hardware", fit, met: ["RF"], missing: ["FPGA"], red_flags: [], crossover: false, one_line_pitch: "pitch" };
}

/** A store with postings a–e: a scored twice (old and current bank), b scored on an old bank, c unscored, d closed, e excluded. */
function seededStore(): Store {
  const store = tempStore();
  const add = (id: string, status: PostingStatus = "included", overrides = {}) =>
    store.upsertPostings(
      [{ posting: posting({ id, title: `Role ${id}`, applyUrl: `https://boards.greenhouse.io/x/jobs/${id.charCodeAt(0)}`, descriptionText: `About ${id}`, ...overrides }), evaluation: evaluation(status), sources: [{ source: "greenhouse", sourceUrl: "https://example.com/board", applyUrl: `https://boards.greenhouse.io/x/jobs/${id.charCodeAt(0)}` }], matchByUrl: true }],
      1,
      NOW,
    );
  for (const id of ["a", "b", "c", "d"]) add(id);
  add("e", "excluded");
  store.saveScore("a", "old", "m", score(40), new Date("2026-10-01T00:00:00Z"));
  store.saveScore("a", "current", "m", score(80), new Date("2026-10-02T00:00:00Z"));
  store.saveScore("b", "old", "m", score(60), new Date("2026-10-01T00:00:00Z"));
  store.db.prepare("UPDATE postings SET closed_at = ? WHERE id = 'd'").run(NOW.toISOString());
  store.setApplicationStatus("b", "applied", NOW);
  return store;
}

describe("Store.rankings", () => {
  it("lists open included postings with each one's newest score of any bank", () => {
    const store = seededStore();
    const rows = store.rankings();
    expect(rows.map((r) => r.id).sort()).toEqual(["a", "b", "c"]);
    const byId = Object.fromEntries(rows.map((r) => [r.id, r]));
    expect(byId.a).toMatchObject({ scoreBankHash: "current", score: { fit: 80 }, status: null, flags: ["phd"], companySize: "startup", hasDescription: true });
    expect(byId.b).toMatchObject({ scoreBankHash: "old", score: { fit: 60 }, status: "applied", scoredAt: "2026-10-01T00:00:00.000Z" });
    expect(byId.c).toMatchObject({ score: null, scoreBankHash: null, scoredAt: null });
    store.close();
  });

  it("shows closed postings only when asked", () => {
    const store = seededStore();
    const rows = store.rankings({ includeClosed: true });
    expect(rows.map((r) => r.id).sort()).toEqual(["a", "b", "c", "d"]);
    expect(rows.find((r) => r.id === "d")?.closedAt).toBe(NOW.toISOString());
    store.close();
  });

  it("gives a posting's description and sources for the detail view", () => {
    const store = seededStore();
    expect(store.postingDetail("a")).toEqual({
      id: "a",
      description: "About a",
      secondaryTrack: null,
      firstSeenAt: NOW.toISOString(),
      sources: [{ source: "greenhouse", sourceUrl: "https://example.com/board" }],
    });
    expect(store.postingDetail("nope")).toBeNull();
    store.close();
  });
});

describe("server", () => {
  const app = createApp({
    port: PORT,
    devOrigins: ["http://localhost:5173"],
    config: new Reloadable(() => ({}) as Config),
    templates: new Reloadable<LoadedTemplates>(() => {
      throw new Error("Invalid templates profile/templates/tracks.yaml");
    }),
    bank: new Reloadable(() => ({ hash: "abc123" }) as LoadedBank),
    db: testDb(tempStore()),
    jobs: new JobRunner(STUB),
    git: new GitRemote(tmpdir()),
  });
  const req = (path: string, init: { method?: string; headers?: Record<string, string> } = {}) =>
    app.request(`http://localhost:${PORT}${path}`, init);

  it("reports each file's load state", async () => {
    const res = await req("/api/health", { headers: { host: `localhost:${PORT}` } });
    expect(res.status).toBe(200);
    const body = healthSchema.parse(await res.json());
    expect(body.config).toMatchObject({ error: null, loadedAt: expect.any(String) });
    expect(body.templates).toEqual({ loadedAt: null, error: "Invalid templates profile/templates/tracks.yaml" });
    expect(body.bank.hash).toBe("abc123");
  });

  it("answers only to its own Host, which blocks DNS rebinding", async () => {
    expect((await req("/api/health", { headers: { host: `127.0.0.1:${PORT}` } })).status).toBe(200);
    for (const host of ["evil.example", `evil.example:${PORT}`, "localhost:5173", "localhost"]) {
      expect((await req("/api/health", { headers: { host } })).status, host).toBe(403);
    }
    expect((await req("/api/health")).status).toBe(403);
  });

  it("refuses writes without an allowed Origin", async () => {
    const host = `localhost:${PORT}`;
    const write = (origin?: string) => req("/api/anything", { method: "POST", headers: origin ? { host, origin } : { host } });
    expect((await write()).status).toBe(403);
    expect((await write("https://evil.example")).status).toBe(403);
    expect((await write("null")).status).toBe(403);
    // Allowed origins get through to routing (this route doesn't exist).
    expect((await write(`http://localhost:${PORT}`)).status).toBe(404);
    expect((await write(`http://127.0.0.1:${PORT}`)).status).toBe(404);
    expect((await write("http://localhost:5173")).status).toBe(404);
  });

  it("answers unknown API routes with 404 JSON", async () => {
    const res = await req("/api/nope", { headers: { host: `localhost:${PORT}` } });
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "Not found" });
  });

  it("says when the UI isn't built", async () => {
    const empty = mkdtempSync(join(tmpdir(), "ui-"));
    try {
      const withUi = createApp({
        port: PORT,
        config: new Reloadable(() => ({}) as Config),
        templates: new Reloadable(() => ({}) as LoadedTemplates),
        bank: new Reloadable(() => ({ hash: "x" }) as LoadedBank),
        db: testDb(tempStore()),
        jobs: new JobRunner(STUB),
        git: new GitRemote(tmpdir()),
        uiDir: empty,
      });
      const res = await withUi.request(`http://localhost:${PORT}/`, { headers: { host: `localhost:${PORT}` } });
      expect(res.status).toBe(503);
      expect(await res.text()).toMatch(/pnpm run app:build/);
    } finally {
      rmSync(empty, { recursive: true, force: true });
    }
  });

  it("lists rankings, with closed postings on request", async () => {
    const store = seededStore();
    const ranked = createApp({
      port: PORT,
      config: new Reloadable(() => ({}) as Config),
      templates: new Reloadable(() => ({}) as LoadedTemplates),
      bank: new Reloadable(() => ({ hash: "current" }) as LoadedBank),
      db: testDb(store),
      jobs: new JobRunner(STUB),
      git: new GitRemote(tmpdir()),
    });
    const get = async (path: string) => {
      const res = await ranked.request(`http://localhost:${PORT}${path}`, { headers: { host: `localhost:${PORT}` } });
      return { status: res.status, body: await res.json() };
    };
    const open = rankingsSchema.parse((await get("/api/rankings")).body);
    expect(open.bankHash).toBe("current");
    expect(open.rows).toHaveLength(3);
    expect(open.rows.every((r) => r.linkKind === "job")).toBe(true);
    expect(rankingsSchema.parse((await get("/api/rankings?closed=1")).body).rows).toHaveLength(4);

    const detail = await get("/api/postings/a");
    expect(postingDetailSchema.parse(detail.body).description).toBe("About a");
    expect((await get("/api/postings/nope")).status).toBe(404);
    store.close();
  });
});

const SUMMARY: AddSummary = {
  id: "a",
  merged: false,
  company: "Acme",
  title: "Engineer",
  locations: [],
  track: "hardware",
  crossover: false,
  flags: [],
  wouldExclude: null,
  notes: [],
  score: null,
  status: null,
};

/** Runs `script` as the job's command; its args follow, so process.argv.slice(1) are the job's args. */
function job(script: string, args: string[] = [], stdin?: string) {
  return { kind: "add" as const, label: "test job", args: [script, "--", ...args], stdin, summary: addSummarySchema };
}

async function finished(runner: JobRunner): Promise<JobView> {
  while (runner.current()?.status === "running") await runner.changed();
  return runner.current()!;
}

describe("JobRunner", () => {
  it("keeps the command's stderr as log lines and validates its JSON summary", async () => {
    const runner = new JobRunner(STUB);
    const script = `
      let input = ""; process.stdin.on("data", (d) => (input += d)).on("end", () => {
        console.error("fetching"); console.error("scoring " + process.argv.slice(1).join(" ") + " " + input.trim());
        console.log(JSON.stringify(${JSON.stringify(SUMMARY)}));
      });`;
    const started = runner.start(job(script, ["--json"], "pasted"));
    expect(started).toMatchObject({ id: 1, status: "running", lines: 0 });
    const done = await finished(runner);
    expect(done).toMatchObject({ status: "succeeded", exitCode: 0, error: null, lines: 2, summary: SUMMARY });
    expect(runner.linesFrom(0)).toEqual(["fetching", "scoring --json pasted"]);
    expect(runner.linesFrom(1)).toEqual(["scoring --json pasted"]);
  });

  it("fails with the tail of stderr when the command exits non-zero", async () => {
    const runner = new JobRunner(STUB);
    runner.start(job(`console.error("No posting matches that link"); process.exit(1)`));
    expect(await finished(runner)).toMatchObject({ status: "failed", exitCode: 1, error: "The command exited with code 1:\nNo posting matches that link" });
  });

  it("fails when the summary is missing or malformed", async () => {
    const runner = new JobRunner(STUB);
    runner.start(job(`console.log("not json")`));
    expect((await finished(runner)).error).toMatch(/printed no summary/);
    runner.start(job(`console.log(JSON.stringify({ id: 1 }))`));
    expect((await finished(runner)).error).toMatch(/didn't match/);
  });

  it("runs one job at a time and can stop it", async () => {
    const runner = new JobRunner(STUB);
    runner.start(job(`setTimeout(() => {}, 60000)`));
    expect(() => runner.start(job(""))).toThrow(JobBusyError);
    runner.stop();
    expect(await finished(runner)).toMatchObject({ status: "failed", error: expect.stringMatching(/^The command was stopped( \(SIGTERM\))?\.$/) });
    runner.start(job(`console.log(JSON.stringify(${JSON.stringify(SUMMARY)}))`));
    expect(await finished(runner)).toMatchObject({ id: 2, status: "succeeded" });
  });

  it("reports a command that can't start", async () => {
    const runner = new JobRunner(["/no/such/command"]);
    runner.start(job(""));
    expect(await finished(runner)).toMatchObject({ status: "failed", error: expect.stringMatching(/Couldn't start/) });
  });
});

describe("add requests", () => {
  it("become add --json commands", () => {
    expect(addJob({ input: { kind: "link", link: "https://jobs.lever.co/x/1", company: "X Co" }, track: "hardware", shortlist: true, score: false })).toMatchObject({
      args: ["add", "https://jobs.lever.co/x/1", "--company", "X Co", "--track", "hardware", "--shortlist", "--no-score", "--json"],
      stdin: undefined,
    });
    expect(addJob({ input: { kind: "paste", text: "company: X" }, track: null, shortlist: false, score: true })).toMatchObject({
      args: ["add", "--file", "-", "--json"],
      stdin: "company: X",
    });
  });
});

describe("server writes and jobs", () => {
  const ORIGIN = `http://localhost:${PORT}`;
  function testApp(overrides: Partial<AppDeps> = {}) {
    const deps: AppDeps = {
      port: PORT,
      config: new Reloadable(() => ({ scoring: { budget: { monthly_usd: 5 } } }) as Config),
      templates: new Reloadable(() => ({}) as LoadedTemplates),
      bank: new Reloadable(() => ({ hash: "current" }) as LoadedBank),
      db: testDb(seededStore()),
      jobs: new JobRunner(STUB),
      git: new GitRemote(tmpdir()),
      ...overrides,
    };
    const app = createApp(deps);
    const send = (path: string, method = "GET", body?: unknown, headers: Record<string, string> = { origin: ORIGIN }) =>
      app.request(`http://localhost:${PORT}${path}`, {
        method,
        headers: { host: `localhost:${PORT}`, "content-type": "application/json", ...headers },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    return { deps, send };
  }

  it("changes a posting's status to any status", async () => {
    const { deps, send } = testApp();
    expect((await send("/api/postings/a/status", "PUT", { status: "interview" })).status).toBe(200);
    expect(deps.db.get().application("a")?.status).toBe("interview");
    expect((await send("/api/postings/a/status", "PUT", { status: "new" })).status).toBe(200);
    expect(deps.db.get().application("a")?.status).toBe("new");
    expect((await send("/api/postings/a/status", "PUT", { status: "hired" })).status).toBe(400);
    expect((await send("/api/postings/nope/status", "PUT", { status: "applied" })).status).toBe(404);
    expect((await send("/api/postings/a/status", "PUT", { status: "applied" }, {})).status).toBe(403);
    expect(deps.db.get().application("a")?.status).toBe("new");
  });

  it("reports this month's LLM spend against the cap", async () => {
    const { deps, send } = testApp();
    deps.db.get().recordUsage({ runId: 1, postingId: "a", model: "m", usage: { input: 1, output: 1, cacheWrite: 0, cacheRead: 0 }, costUsd: 0.25 });
    expect(budgetSchema.parse(await (await send("/api/budget")).json())).toEqual({ spentUsd: 0.25, capUsd: 5 });
  });

  it("lists label batches, serves one with its snapshots, and sets labels in the file", async () => {
    const dir = mkdtempSync(join(tmpdir(), "labels-"));
    const labels = new LabelStore(dir);
    const snap = (id: string, company: string) => ({
      id,
      company,
      title: "Engineer",
      locations: ["Boston, MA"],
      remote: null,
      description: id === "p1" ? "Build radios." : null,
      flags: [],
      crossover: false,
      companySize: null,
      applyUrl: "https://boards.greenhouse.io/acme/jobs/1",
      snapshotAt: NOW.toISOString(),
    });
    const older = labels.writeBatch([snap("p1", "Acme")], NOW);
    labels.setLabel(older, "p1", "apply");
    const file = labels.writeBatch([snap("p1", "Acme"), snap("p2", "Beta")], NOW);
    const { send } = testApp({ config: new Reloadable(() => ({ scoring: { ranker: { labels_dir: dir } } }) as Config) });

    expect(labelBatchesSchema.parse(await (await send("/api/labels")).json()).batches).toEqual([
      { file: older, total: 1, labeled: 1, error: null },
      { file, total: 2, labeled: 0, error: null },
    ]);
    const batch = labelBatchSchema.parse(await (await send(`/api/labels/${file}`)).json());
    expect(batch.entries[0]).toMatchObject({ id: "p1", label: null, snapshot: { company: "Acme", description: "Build radios.", linkKind: "job", pay: null } });

    expect((await send(`/api/labels/${file}/p2`, "PUT", { label: "maybe" })).status).toBe(200);
    expect(labels.batch(file)[1]).toEqual({ id: "p2", label: "maybe", invalid: null });
    expect((await send(`/api/labels/${file}/p2`, "PUT", { label: null })).status).toBe(200);
    expect(labels.batch(file)[1]!.label).toBeNull();
    // Labeled "apply" in the older batch, so "no" here conflicts and nothing is written.
    const conflict = await send(`/api/labels/${file}/p1`, "PUT", { label: "no" });
    expect(conflict.status).toBe(409);
    expect(((await conflict.json()) as { error: string }).error).toContain(older);
    expect(labels.batch(file)[0]!.label).toBeNull();

    expect((await send(`/api/labels/${file}/p2`, "PUT", { label: "yes" })).status).toBe(400);
    expect((await send(`/api/labels/${file}/p9`, "PUT", { label: "no" })).status).toBe(404);
    expect((await send(`/api/labels/..%2Fpostings.jsonl/p1`, "PUT", { label: "no" })).status).toBe(404);
    expect((await send(`/api/labels/${file}/p2`, "PUT", { label: "no" }, {})).status).toBe(403);
    expect(labels.batch(file)[1]!.label).toBeNull();
    rmSync(dir, { recursive: true, force: true });
  });

  it("loads, checks, and saves the bank, refusing an invalid save and one after an outside edit", async () => {
    const dir = mkdtempSync(join(tmpdir(), "bank-"));
    const bankPath = join(dir, "experience_bank.yaml");
    const text = `# header comment
contact: {}
education: []
experience:
  - id: exp-a
    org: Acme
    role: Engineer
    dates: "2026"
    tracks: [hardware]
    bullets:
      - id: exp-a-b1
        text: Tested boards.
projects: []
skills: {}
`;
    writeFileSync(bankPath, text);
    let reloads = 0;
    const bank = new Reloadable(() => {
      reloads++;
      return loadBank(bankPath);
    });
    const { send } = testApp({ bankPath, bank, outDir: join(dir, "out"), config: new Reloadable(() => realConfig()) });

    const view = bankViewSchema.parse(await (await send("/api/bank")).json());
    expect(view.bank.experience[0]!.bullets[0]).toEqual({ id: "exp-a-b1", text: "Tested boards.", skills: [], metrics: [] });
    expect(bankHashSchema.parse(await (await send("/api/bank/hash")).json())).toEqual({ fileHash: view.fileHash });
    const edited = structuredClone(view.bank);
    edited.experience[0]!.bullets.push({ id: null, text: "Logged results.", skills: [], metrics: [] });

    const check = bankCheckSchema.parse(await (await send("/api/bank/check", "POST", edited)).json());
    expect(check).toMatchObject({ errors: [], hashChanged: true, chunksChanged: true, newIds: [{ id: "exp-a-b2" }] });
    expect(readFileSync(bankPath, "utf8")).toBe(text); // a check writes nothing

    const invalid = structuredClone(edited);
    invalid.experience[0]!.tracks = [];
    const refused = await send("/api/bank", "PUT", { baseFileHash: view.fileHash, bank: invalid });
    expect(refused.status).toBe(400);
    expect(((await refused.json()) as { errors: { path: unknown[] }[] }).errors[0]!.path).toEqual(["experience", 0, "tracks"]);
    expect((await send("/api/bank", "PUT", { baseFileHash: view.fileHash, bank: edited }, {})).status).toBe(403);
    expect(readFileSync(bankPath, "utf8")).toBe(text);

    const before = reloads;
    const saved = await send("/api/bank", "PUT", { baseFileHash: view.fileHash, bank: edited });
    expect(saved.status).toBe(200);
    expect(readFileSync(bankPath, "utf8")).toBe(text.replace("        text: Tested boards.\n", "        text: Tested boards.\n      - id: exp-a-b2\n        text: Logged results.\n        skills: []\n        metrics: []\n"));
    expect(reloads).toBe(before + 1);

    // An edit made outside the app since the editor loaded: the old hash no longer matches.
    writeFileSync(bankPath, readFileSync(bankPath, "utf8").replace("Acme", "Acme Corp"));
    const stale = await send("/api/bank", "PUT", { baseFileHash: view.fileHash, bank: edited });
    expect(stale.status).toBe(409);
    expect(readFileSync(bankPath, "utf8")).toContain("Acme Corp");

    writeFileSync(bankPath, "experience: [");
    expect((await send("/api/bank")).status).toBe(422);
    rmSync(dir, { recursive: true, force: true });
  });

  it("reports git status, and a repository it can't read, in the banner's shape", async () => {
    const { send } = testApp({ config: new Reloadable(() => ({ scoring: { ranker: { labels_dir: "profile/labels" } } }) as Config) });
    expect((await send("/api/git/fetch", "POST", undefined, {})).status).toBe(403);
    const status = repoStatusSchema.parse(await (await send("/api/git/status")).json());
    // Checked on its own first, so a failure shows what git said.
    expect(status.error).toMatch(/not a git repository/);
    expect(status).toMatchObject({ ahead: null, behind: null, error: expect.stringMatching(/not a git repository/) });
  });

  it("starts an add job, streams its log, and refuses a second while it runs", async () => {
    const script = `
      console.error("args: " + process.argv.slice(1).join(" "));
      setTimeout(() => { console.error("scored"); console.log(JSON.stringify(${JSON.stringify(SUMMARY)})); }, 300);`;
    const jobs = new JobRunner([process.execPath, "-e", script, "--"]);
    const { send } = testApp({ jobs });
    const body = { input: { kind: "link", link: "https://jobs.lever.co/x/1" }, track: null, shortlist: false, score: true };
    expect((await send("/api/jobs/add", "POST", body, {})).status).toBe(403);
    expect((await send("/api/jobs/add", "POST", { ...body, input: { kind: "link", link: "file:///etc/passwd" } })).status).toBe(400);

    const res = await send("/api/jobs/add", "POST", body);
    expect(res.status).toBe(202);
    const started = jobViewSchema.parse(((await res.json()) as { job: unknown }).job);
    expect((await send("/api/jobs/add", "POST", body)).status).toBe(409);

    const log = await (await send(`/api/job/${started.id}/log`)).text();
    expect(log).toContain(`event: line\ndata: ${JSON.stringify("args: add https://jobs.lever.co/x/1 --json")}\nid: 0`);
    expect(log).toContain(`data: ${JSON.stringify("scored")}\nid: 1`);
    expect(log).toMatch(/event: done\ndata: .*"status":"succeeded"/);

    // A reconnect replays from after the last line it saw.
    const replay = await (await send(`/api/job/${started.id}/log`, "GET", undefined, { "last-event-id": "0" })).text();
    expect(replay).not.toContain("args:");
    expect(replay).toContain(JSON.stringify("scored"));

    const state = jobStateSchema.parse(await (await send("/api/job")).json());
    expect(state.job).toMatchObject({ id: started.id, status: "succeeded", summary: SUMMARY });
    expect(await (await send("/api/job/999/log")).text()).toContain("event: gone");
  });
});

describe("board and pipeline health", () => {
  it("lists postings by board status, closed ones too, newest change first, with their latest fit", () => {
    const store = seededStore(); // b is applied
    store.setApplicationStatus("d", "interview", new Date("2026-10-20T00:00:00Z")); // d is closed
    store.setApplicationStatus("a", "skipped", NOW);
    const rows = store.board(BOARD_STATUSES);
    expect(rows.map((r) => [r.id, r.status, r.fit])).toEqual([
      ["d", "interview", null],
      ["b", "applied", 60],
    ]);
    expect(rows[0]!.closedAt).not.toBeNull();
    store.close();
  });

  it("tells how the newest score run ranked", () => {
    const run = (id: number, command: string, counts: Record<string, number>, errors: { source: string; target: string; message: string }[] = []) => ({
      id,
      command,
      startedAt: "t",
      finishedAt: "t",
      counts,
      errors,
    });
    const fetch = run(9, "fetch", {});
    expect(rankerStatus([fetch], true).used).toBeNull();
    expect(rankerStatus([fetch, run(8, "score", { rankedByModel: 30 })], true)).toMatchObject({ used: "model", runId: 8, enabledNow: true });
    expect(rankerStatus([run(8, "score", {}, [{ source: "ranker", target: "model", message: "trained on another bank; ranked by similarity instead" }])], true)).toMatchObject({
      used: "fallback",
      reason: "trained on another bank; ranked by similarity instead",
    });
    expect(rankerStatus([run(8, "score", { ranked: 30 })], false)).toMatchObject({ used: "similarity", reason: null, enabledNow: false });
  });

  it("serves the board and recent runs", async () => {
    const store = seededStore();
    store.finishRun(store.startRun("score", NOW), { candidates: 3, rankedByModel: 3 }, [], NOW);
    const app = createApp({
      port: PORT,
      config: new Reloadable(() => ({ scoring: { ranker: { enabled: true } } }) as Config),
      templates: new Reloadable(() => ({}) as LoadedTemplates),
      bank: new Reloadable(() => ({ hash: "current" }) as LoadedBank),
      db: testDb(store),
      jobs: new JobRunner(STUB),
      git: new GitRemote(tmpdir()),
    });
    const get = async (path: string) => (await app.request(`http://localhost:${PORT}${path}`, { headers: { host: `localhost:${PORT}` } })).json();
    expect(boardSchema.parse(await get("/api/board")).rows.map((r) => r.id)).toEqual(["b"]);
    const pipeline = pipelineSchema.parse(await get("/api/pipeline"));
    expect(pipeline.runs[0]).toMatchObject({ command: "score", counts: { rankedByModel: 3 } });
    expect(pipeline.ranker).toMatchObject({ used: "model", enabledNow: true });
    store.close();
  });
});
