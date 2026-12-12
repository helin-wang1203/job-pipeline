import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Store, type PayFrom } from "../src/db/store.js";
import { HttpClient } from "../src/http.js";
import { autoLabelBatch, exportTraining, labelBatch, seededRandom, selectForLabeling } from "../src/ranker/commands.js";
import { FEATURE_VERSION, featureNames, featureVector } from "../src/ranker/features.js";
import { LabelConflictError, LabelStore, type PostingSnapshot } from "../src/ranker/labels.js";
import { checkParity, loadOnnxRanker, type Ranker } from "../src/ranker/model.js";
import { parseBank } from "../src/scoring/bank.js";
import type { Embedder } from "../src/scoring/embed.js";
import { runScore } from "../src/scoring/run.js";
import type { Scorer } from "../src/scoring/types.js";
import { realConfig, TRACKS } from "./helpers.js";

const NOW = new Date("2026-10-21T12:00:00Z");
const FIXTURE_MODEL = join(import.meta.dirname, "fixtures", "ranker");
const EMBEDDING_MODEL = "Xenova/all-MiniLM-L6-v2";
/** What the fixture model's meta.json was exported against. */
const FIXTURE_EXPECT = { embeddingModel: EMBEDDING_MODEL, bankChunksHash: "synthetic", tracks: TRACKS };

const bank = parseBank(`
education: []
experience:
  - id: exp-a
    org: Startup
    role: Software Engineer
    dates: "2026"
    tracks: [software_data]
    bullets:
      - { id: exp-a-b1, text: Built a software mobile app. }
projects:
  - id: proj-h
    name: FPGA scope
    tracks: [hardware]
    bullets:
      - { id: proj-h-b1, text: Built a hardware FPGA oscilloscope. }
skills: {}
`);

/** 3-dimensional stand-in for the local model. */
const embedder: Embedder = {
  async embed(texts) {
    return texts.map((t) => {
      const v = [/software|mobile/i, /hardware|fpga/i, /quantum/i].map((k) => (k.test(t) ? 1 : 0) + 0.01);
      const n = Math.hypot(...v);
      return v.map((x) => x / n);
    });
  },
};

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ranker-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function snap(id: string, overrides: Partial<PostingSnapshot> = {}): PostingSnapshot {
  return {
    id,
    company: "Acme, Inc.",
    title: `Engineer ${id}`,
    locations: ["Boston, MA"],
    remote: null,
    description: null,
    flags: [],
    crossover: false,
    companySize: null,
    applyUrl: `https://acme.example/${id}`,
    snapshotAt: NOW.toISOString(),
    ...overrides,
  };
}

describe("label files", () => {
  const store2 = () => new LabelStore(join(dir, "other"));
  // Types a label onto each entry's "- label:" line, as the owner would.
  function fill(store: LabelStore, file: string, labels: Record<string, string>) {
    const path = join(store.dir, file);
    const entries = readFileSync(path, "utf8").split(/^(?=- label:)/m);
    const filled = entries.map((e) => {
      const id = /^  id: (.+)$/m.exec(e)?.[1];
      return id && labels[id] ? e.replace("- label:", `- label: ${labels[id]}`) : e;
    });
    writeFileSync(path, filled.join(""));
  }

  it("writes a readable YAML batch with an empty label line per posting", () => {
    const store = new LabelStore(dir);
    const file = store.writeBatch([snap("p1", { title: 'Engineer: "RF", Quantum', flags: ["phd", "clearance"] })], NOW);
    const text = readFileSync(join(dir, file), "utf8");
    expect(text).toContain("- label:\n  company: Acme, Inc.\n");
    expect(text).toContain("  flags: phd clearance\n");
    expect(text).not.toContain("  link:");
    const careers = store2();
    expect(readFileSync(join(careers.dir, careers.writeBatch([snap("p2", { applyUrl: "https://serpapi.com/careers" })], NOW)), "utf8")).toContain(
      "  apply_url: https://serpapi.com/careers\n  link: careers page, not this job\n",
    );
    fill(store, file, { p1: "a" });
    expect(store.labeled()[0]).toMatchObject({ label: "apply", snapshot: { title: 'Engineer: "RF", Quantum' } });
  });

  it("writes a batch, then reads back filled-in labels with aliases", () => {
    const store = new LabelStore(dir);
    const file = store.writeBatch([snap("p1"), snap("p2"), snap("p3")], NOW);
    expect(file).toBe("batch-2026-10-21.yaml");
    fill(store, file, { p1: "apply", p2: "M", p3: "" });
    expect(store.labeled().map((l) => [l.snapshot.id, l.label])).toEqual([["p1", "apply"], ["p2", "maybe"]]);
    // A second batch the same day gets its own file; known snapshots aren't duplicated.
    expect(store.writeBatch([snap("p3"), snap("p4")], NOW)).toBe("batch-2026-10-21-2.yaml");
    expect([...store.snapshots().keys()]).toEqual(["p1", "p2", "p3", "p4"]);
  });

  it("points at the file and line of a bad label", () => {
    const store = new LabelStore(dir);
    const file = store.writeBatch([snap("p1"), snap("p2")], NOW);
    fill(store, file, { p2: "yes" });
    expect(() => store.labeled()).toThrow('batch-2026-10-21.yaml line 12: label "yes" isn\'t one of apply / maybe / no');
  });

  it("treats skip as labeled but leaves it out of training, and reports batches with blanks", () => {
    const store = new LabelStore(dir);
    const file = store.writeBatch([snap("p1"), snap("p2"), snap("p3")], NOW);
    fill(store, file, { p1: "apply", p2: "s" });
    expect(store.openBatches()).toEqual([file]); // p3 is blank
    fill(store, file, { p3: "skip" });
    expect(store.openBatches()).toEqual([]);
    expect(store.labeled().map((l) => l.snapshot.id)).toEqual(["p1"]);
  });

  it("rejects one posting labeled two ways", () => {
    const store = new LabelStore(dir);
    const a = store.writeBatch([snap("p1")], NOW);
    const b = store.writeBatch([snap("p1")], NOW);
    fill(store, a, { p1: "apply" });
    fill(store, b, { p1: "no" });
    expect(() => store.labeled()).toThrow(/already labeled "apply"/);
  });

  it("sets one label in place, keeping comments and every other line", () => {
    const store = new LabelStore(dir);
    const file = store.writeBatch([snap("p1"), snap("p2"), snap("p3")], NOW);
    const path = join(dir, file);
    const before = readFileSync(path, "utf8").replace("- label:\n  company: Acme, Inc.\n  title: Engineer p2", "- label: # not sure yet\n  company: Acme, Inc.\n  title: Engineer p2");
    writeFileSync(path, before);
    store.setLabel(file, "p2", "maybe");
    store.setLabel(file, "p3", "skip");
    store.setLabel(file, "p1", "apply");
    store.setLabel(file, "p1", "no"); // relabeling in the same batch is fine
    const after = readFileSync(path, "utf8");
    expect(after).toBe(
      before
        .replace("- label: # not sure yet", "- label: maybe # not sure yet")
        .replace(/- label:\n(  company: Acme, Inc.\n  title: Engineer p1)/, "- label: no\n$1")
        .replace(/- label:\n(  company: Acme, Inc.\n  title: Engineer p3)/, "- label: skip\n$1"),
    );
    expect(store.batch(file)).toEqual([
      { id: "p1", label: "no", invalid: null },
      { id: "p2", label: "maybe", invalid: null },
      { id: "p3", label: "skip", invalid: null },
    ]);
    store.setLabel(file, "p2", null);
    expect(readFileSync(path, "utf8")).toContain("- label: # not sure yet\n");
    expect(store.openBatches()).toEqual([file]);
  });

  it("refuses a label that conflicts with another batch, an unknown file, or an unknown id", () => {
    const store = new LabelStore(dir);
    const a = store.writeBatch([snap("p1")], NOW);
    const b = store.writeBatch([snap("p1"), snap("p2")], NOW);
    store.setLabel(a, "p1", "apply");
    const untouched = readFileSync(join(dir, b), "utf8");
    expect(() => store.setLabel(b, "p1", "no")).toThrow(LabelConflictError);
    expect(readFileSync(join(dir, b), "utf8")).toBe(untouched);
    store.setLabel(b, "p1", "apply"); // the same label agrees
    store.setLabel(b, "p1", "skip"); // and skip never conflicts
    expect(() => store.setLabel("../batch-x.yaml", "p1", "no")).toThrow(/No batch file/);
    expect(() => store.setLabel(b, "p9", "no")).toThrow(/has no posting p9/);
    expect(store.labeled().map((l) => [l.snapshot.id, l.label])).toEqual([["p1", "apply"]]);
  });

  it("shows a value that isn't a label as invalid and unlabeled", () => {
    const store = new LabelStore(dir);
    const file = store.writeBatch([snap("p1")], NOW);
    fill(store, file, { p1: "yes" });
    expect(store.batch(file)).toEqual([{ id: "p1", label: null, invalid: "yes" }]);
    store.setLabel(file, "p1", "apply");
    expect(store.batch(file)[0]!.label).toBe("apply");
  });
});

describe("batch selection", () => {
  const ranked = Array.from({ length: 200 }, (_, i) => ({ id: `p${i}`, rank: i, crossover: i === 150 }));

  it("oversamples the top but draws most from below it, with no repeats", () => {
    const picked = selectForLabeling(ranked, 40, seededRandom(1));
    expect(picked).toHaveLength(40);
    expect(new Set(picked).size).toBe(40);
    expect(picked.filter((p) => p.rank < 30)).toHaveLength(12); // top 15% → 30% of the batch
    expect(picked.filter((p) => p.rank >= 100)).toHaveLength(16); // bottom half → 40%, plus the crossover posting
    expect(picked.some((p) => p.rank >= 100)).toBe(true);
    expect(picked.some((p) => p.crossover)).toBe(true);
  });

  it("returns the whole pool when it is smaller than the batch", () => {
    expect(selectForLabeling(ranked.slice(0, 5), 40, seededRandom(1))).toHaveLength(5);
  });
});

describe("features", () => {
  it("lines up with the feature names", () => {
    const v = featureVector(
      { description: "x".repeat(99), flags: ["citizenship"], crossover: true, companySize: "startup", remote: true, pay: { min: 100_000, max: 140_000 } },
      [0.1, 0.2, 0.3],
      { perTrack: { hardware: 0.4 }, maxChunk: 0.5 },
      TRACKS,
    );
    const named = Object.fromEntries(featureNames(3, TRACKS).map((n, i) => [n, v[i]]));
    expect(v).toHaveLength(featureNames(3, TRACKS).length);
    expect(named).toMatchObject({
      emb_2: 0.3, sim_software_data: 0, sim_hardware: 0.4, sim_max_bullet: 0.5, flag_citizenship: 1, flag_phd: 0,
      crossover_keyword: 1, size_startup: 1, size_large: 0, has_description: 1, remote: 1,
    });
    expect(named.description_length).toBeCloseTo(Math.log1p(99) / 10);
  });
});

describe("ONNX ranker", () => {
  it("matches scikit-learn's scores on the fixture model", async () => {
    const { maxDiff, rows } = await checkParity(FIXTURE_MODEL, FIXTURE_EXPECT);
    expect(rows).toBe(4);
    expect(maxDiff).toBeLessThan(1e-5);
  });

  it("refuses a model trained on another embedding model, feature version, or experience bank", async () => {
    await expect(loadOnnxRanker(FIXTURE_MODEL, { ...FIXTURE_EXPECT, embeddingModel: "some/other-model" })).rejects.toThrow(
      /trained on Xenova\/all-MiniLM-L6-v2 embeddings/,
    );
    await expect(loadOnnxRanker(FIXTURE_MODEL, { ...FIXTURE_EXPECT, bankChunksHash: bank.chunksHash })).rejects.toThrow(/different bank bullets/);
    cpSync(FIXTURE_MODEL, dir, { recursive: true });
    const meta = JSON.parse(readFileSync(join(dir, "meta.json"), "utf8"));
    writeFileSync(join(dir, "meta.json"), JSON.stringify({ ...meta, feature_version: 999 }));
    await expect(loadOnnxRanker(dir, FIXTURE_EXPECT)).rejects.toThrow(/feature version 999/);
  });

  it("explains what's missing when no model has been trained", async () => {
    await expect(loadOnnxRanker(dir, FIXTURE_EXPECT)).rejects.toThrow(/no trained model/);
  });

  it("rejects a parity file whose scores don't line up with its rows", async () => {
    cpSync(FIXTURE_MODEL, dir, { recursive: true });
    const parity = JSON.parse(readFileSync(join(dir, "parity.json"), "utf8"));
    writeFileSync(join(dir, "parity.json"), JSON.stringify({ ...parity, scores: parity.scores.slice(1) }));
    await expect(checkParity(dir, FIXTURE_EXPECT)).rejects.toThrow(/one score per row/);
  });
});

describe("pipeline integration", () => {
  let store: Store;
  beforeEach(() => {
    store = new Store(":memory:");
  });
  afterEach(() => store.close());

  type InsertOpts = { digested?: boolean; rankScore?: number; description?: string; enrichedAt?: string; applyUrl?: string; pay?: [number, number, PayFrom] };
  function insert(id: string, title: string, opts: InsertOpts = {}) {
    store.db
      .prepare(
        `INSERT INTO postings (id, company, title, locations, description, apply_url, status, track, first_seen_at, last_seen_at,
           digested_at, rank_score, enriched_at, pay_min, pay_max, pay_from)
         VALUES (?, 'Co', ?, '[]', ?, ?, 'included', 'software_data', 't', 't', ?, ?, ?, ?, ?, ?)`,
      )
      .run(id, title, opts.description ?? "", opts.applyUrl ?? `https://co.example/${id}`, opts.digested ? "t" : null, opts.rankScore ?? null,
        opts.enrichedAt ?? null, opts.pay?.[0] ?? null, opts.pay?.[1] ?? null, opts.pay?.[2] ?? null);
  }
  const rankScore = (id: string) => (store.db.prepare("SELECT rank_score FROM postings WHERE id = ?").get(id) as { rank_score: number | null }).rank_score;

  const http = new HttpClient({ userAgent: "t", minIntervalMs: 1000, maxRetries: 0, timeoutMs: 1000, fetchImpl: (async () => new Response("", { status: 404 })) as typeof fetch, sleep: async () => {} });
  const scorer = (): Scorer & { titles: string[] } => {
    const titles: string[] = [];
    return {
      model: "claude-haiku-5-5",
      titles,
      async score(p) {
        titles.push(p.title);
        return { result: { track: "software_data", fit: 70, met: [], missing: [], red_flags: [], crossover: false, one_line_pitch: "" }, usage: { input: 1, output: 1, cacheWrite: 0, cacheRead: 0 } };
      },
    };
  };
  const base = realConfig();
  const config = { ...base, scoring: { ...base.scoring, top_n: 1 } };

  it("lets the trained ranker pick which postings reach the LLM", async () => {
    insert("sim", "Software mobile engineer"); // the similarity favorite
    insert("model", "Office manager"); // the model's favorite
    const ranker: Ranker = { score: async (rows) => rows.map((r) => 1 - r[3]!) }; // r[3] = sim_software_data
    const s = scorer();
    const { counts } = await runScore({ config, store, http, bank, embedder: async () => embedder, scorer: s, ranker: async () => ranker, now: NOW, log: () => {} });
    expect(s.titles).toEqual(["Office manager"]);
    expect(counts.rankedByModel).toBe(2);
    expect(store.db.prepare("SELECT rank_score FROM postings WHERE id = 'model'").get()).toEqual({ rank_score: expect.any(Number) });
  });

  it("falls back to similarity when the ranker can't load", async () => {
    insert("sim", "Software mobile engineer");
    insert("other", "Office manager");
    const s = scorer();
    const { errors } = await runScore({
      config, store, http, bank, embedder: async () => embedder, scorer: s, now: NOW, log: () => {},
      ranker: () => loadOnnxRanker(dir, FIXTURE_EXPECT),
    });
    expect(s.titles).toEqual(["Software mobile engineer"]);
    expect(errors[0]).toMatchObject({ source: "ranker", message: expect.stringMatching(/no trained model.*ranked by similarity instead/) });
  });

  it("ignores and clears rank scores left by an earlier run when this run has no ranker", async () => {
    insert("sim", "Software mobile engineer");
    insert("stale", "Office manager", { rankScore: 0.99 });
    const s = scorer();
    await runScore({ config, store, http, bank, embedder: async () => embedder, scorer: s, now: NOW, log: () => {} });
    expect(s.titles).toEqual(["Software mobile engineer"]);
    expect(rankScore("stale")).toBeNull();
  });

  it("clears rank scores when the ranker fails to load", async () => {
    insert("sim", "Software mobile engineer");
    insert("stale", "Office manager", { rankScore: 0.99 });
    const s = scorer();
    await runScore({ config, store, http, bank, embedder: async () => embedder, scorer: s, now: NOW, log: () => {}, ranker: async () => { throw new Error("boom"); } });
    expect(s.titles).toEqual(["Software mobile engineer"]);
    expect(rankScore("stale")).toBeNull();
  });

  it("hides fetched descriptions from the ranker, keeping source-supplied ones", async () => {
    insert("fetched", "Engineer", { description: "Fetched after a past top-N pick.", enrichedAt: "2026-10-20T12:00:00.000Z" });
    insert("sourced", "Engineer", { description: "From the job board itself." });
    const seen: number[][] = [];
    const ranker: Ranker = { score: async (rows) => (seen.push(...rows), rows.map(() => 0)) };
    await runScore({ config, store, http, bank, embedder: async () => embedder, scorer: null, ranker: async () => ranker, now: NOW, log: () => {} });
    const hasDescription = featureNames(3, TRACKS).indexOf("has_description");
    expect(seen.map((r) => r[hasDescription])).toEqual([0, 1]);
  });

  it("hides pay found by top-N enrichment from the ranker, keeping source and pay-lookup pay", async () => {
    insert("source", "Engineer", { pay: [100_000, 140_000, "source"] });
    insert("lookup", "Engineer", { pay: [150_000, 150_000, "lookup"], enrichedAt: "2026-10-20T12:00:00.000Z" });
    insert("enriched", "Engineer", { pay: [200_000, 200_000, "enriched"], enrichedAt: "2026-10-20T12:00:00.000Z" });
    const seen: number[][] = [];
    const ranker: Ranker = { score: async (rows) => (seen.push(...rows), rows.map(() => 0)) };
    await runScore({ config, store, http, bank, embedder: async () => embedder, scorer: null, ranker: async () => ranker, now: NOW, log: () => {} });
    const [known, mid] = ["pay_known", "pay_mid_100k"].map((n) => featureNames(3, TRACKS).indexOf(n));
    expect(seen.map((r) => [r[known!], r[mid!]])).toEqual([[1, 1.2], [1, 1.5], [0, 0]]);
  });

  it("pay lookup fetches every ATS-linked posting before ranking, only when enabled", async () => {
    const url = "https://job-boards.greenhouse.io/acme/jobs/123";
    insert("gh", "Engineer", { applyUrl: url, digested: true });
    insert("workday", "Engineer", { applyUrl: "https://acme.wd1.myworkdayjobs.com/x/job/1" });
    const requested: string[] = [];
    const ghHttp = new HttpClient({
      userAgent: "t", minIntervalMs: 1000, maxRetries: 0, timeoutMs: 1000, sleep: async () => {},
      fetchImpl: (async (u: string) => (requested.push(u), Response.json({ id: 123, title: "Engineer", absolute_url: url, content: "&lt;p&gt;Base salary: $120,000 - $150,000&lt;/p&gt;" }))) as typeof fetch,
    });
    await runScore({ config, store, http: ghHttp, bank, embedder: async () => embedder, scorer: null, now: NOW, log: () => {} });
    expect(requested).toEqual([]); // off by default
    const on = { ...config, scoring: { ...config.scoring, enrich: { ...config.scoring.enrich, pay_lookup: true } } };
    const { counts } = await runScore({ config: on, store, http: ghHttp, bank, embedder: async () => embedder, scorer: null, now: NOW, log: () => {} });
    expect(requested).toEqual(["https://boards-api.greenhouse.io/v1/boards/acme/jobs/123"]);
    expect(counts).toMatchObject({ lookedUp: 1, payFound: 1 });
    expect(store.db.prepare("SELECT pay_min, pay_max, pay_from FROM postings WHERE id = 'gh'").get()).toEqual({ pay_min: 120_000, pay_max: 150_000, pay_from: "lookup" });
  });

  it("label-batch shows pay the ranker can see", async () => {
    insert("paid", "Software engineer", { pay: [100_000, 140_000, "source"] });
    insert("hidden", "Software engineer", { pay: [200_000, 200_000, "enriched"], enrichedAt: "2026-10-20T12:00:00.000Z" });
    const labels = new LabelStore(dir);
    const { file } = await labelBatch({ store, bank, embedder: async () => embedder, labels, n: 5, now: NOW });
    const text = readFileSync(join(dir, file!), "utf8");
    expect(text).toContain("  pay: $100K–$140K\n");
    expect(text).not.toContain("$200K");
    expect(labels.snapshots().get("hidden")!.pay).toBeNull();
  });

  it("label-batch draws from every included posting, digested or not, and never repeats one", async () => {
    insert("a", "Software engineer", { digested: true });
    insert("b", "Hardware engineer");
    insert("c", "Barista");
    const labels = new LabelStore(dir);
    let loads = 0;
    const lazy = async () => (loads++, embedder);
    const first = await labelBatch({ store, bank, embedder: lazy, labels, n: 2, now: NOW });
    expect(first).toMatchObject({ file: "batch-2026-10-21.yaml", count: 2, pool: 3 });
    const second = await labelBatch({ store, bank, embedder: lazy, labels, n: 5, now: NOW });
    expect(second).toMatchObject({ count: 1, pool: 1 });
    expect((await labelBatch({ store, bank, embedder: lazy, labels, n: 5, now: NOW })).file).toBeNull();
    expect(loads).toBe(2); // nothing left to label → the model never loads
  });

  it("auto batches wait until every open batch is fully labeled", async () => {
    for (const id of ["a", "b", "c", "d"]) insert(id, "Software engineer");
    const labels = new LabelStore(dir);
    const deps = { store, bank, embedder: async () => embedder, labels, n: 2, now: NOW };
    const first = await autoLabelBatch(deps);
    expect(first).toMatchObject({ file: "batch-2026-10-21.yaml", count: 2 });
    expect(await autoLabelBatch(deps)).toEqual({ file: null, count: 0, open: ["batch-2026-10-21.yaml"] });
    const path = join(dir, first.file!);
    writeFileSync(path, readFileSync(path, "utf8").replaceAll("- label:\n", "- label: n\n"));
    expect(await autoLabelBatch(deps)).toMatchObject({ file: "batch-2026-10-21-2.yaml", count: 2 });
  });

  it("label-batch snapshots keep source descriptions and drop fetched ones", async () => {
    insert("fetched", "Engineer", { description: "Fetched.", enrichedAt: "2026-10-20T12:00:00.000Z" });
    insert("sourced", "Engineer", { description: "From the board." });
    const labels = new LabelStore(dir);
    await labelBatch({ store, bank, embedder: async () => embedder, labels, n: 5, now: NOW });
    const snaps = labels.snapshots();
    expect(snaps.get("fetched")!.description).toBeNull();
    expect(snaps.get("sourced")!.description).toBe("From the board.");
  });

  it("export-training writes features, labels, and the baseline score", async () => {
    const labels = new LabelStore(dir);
    const file = labels.writeBatch([snap("p1", { title: "Software engineer" }), snap("p2", { title: "Barista" })], NOW);
    const path = join(dir, file);
    writeFileSync(path, readFileSync(path, "utf8").replace("- label:\n", "- label: apply\n").replace("- label:\n", "- label: no\n"));
    const out = join(dir, "out");
    const counts = await exportTraining({ bank, tracks: TRACKS, embedder, embeddingModel: EMBEDDING_MODEL, labels, outDir: out, now: NOW });
    expect(counts).toEqual({ rows: 2, apply: 1, maybe: 0, no: 1 });
    const rows = readFileSync(join(out, "train.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(rows.map((r) => [r.id, r.label, r.y])).toEqual([["p1", "apply", 2], ["p2", "no", 0]]);
    expect(rows[0].features).toHaveLength(featureNames(3, TRACKS).length);
    expect(rows[0].baseline).toBeGreaterThan(rows[1].baseline);
    const meta = JSON.parse(readFileSync(join(out, "features.json"), "utf8"));
    expect(meta).toMatchObject({ feature_version: FEATURE_VERSION, embedding_model: EMBEDDING_MODEL, bank_chunks_hash: bank.chunksHash, n_rows: 2 });
  });
});
