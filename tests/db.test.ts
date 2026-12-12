import Database from "better-sqlite3";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { migrate } from "../src/db/schema.js";
import { Store } from "../src/db/store.js";
import type { Evaluation, Pay } from "../src/types.js";
import { NOW, posting } from "./helpers.js";

describe("migrations", () => {
  let dir: string;
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  function databaseAt(version: number): string {
    dir = mkdtempSync(join(tmpdir(), "pipeline-db-"));
    const path = join(dir, "pipeline.sqlite");
    const raw = new Database(path);
    migrate(raw, version);
    raw.exec(`INSERT INTO postings (id, company, title, locations, apply_url, status, first_seen_at, last_seen_at)
              VALUES ('p1', 'Acme', 'Engineer', '[]', 'https://x', 'included', 't', 't')`);
    raw.close();
    return path;
  }

  it("upgrades a v1 database in place, keeping its rows", () => {
    const store = new Store(databaseAt(1));
    expect(store.db.pragma("user_version", { simple: true })).toBe(6);
    expect(store.pendingDigest()).toEqual([expect.objectContaining({ id: "p1", companySize: null })]);
    store.close();
  });

  it("upgrades a v2 database (the state branch before Phase 2) to add scoring columns", () => {
    const store = new Store(databaseAt(2));
    expect(store.db.pragma("user_version", { simple: true })).toBe(6);
    expect(store.pendingDigest()).toEqual([
      expect.objectContaining({ id: "p1", similarity: null, score: null, hasDescription: false }),
    ]);
    expect(store.monthSpendUsd()).toBe(0);
    store.close();
  });

  it("upgrades a v3 database (the state branch with Phase 2) to add the ranker score", () => {
    const store = new Store(databaseAt(3));
    expect(store.db.pragma("user_version", { simple: true })).toBe(6);
    expect(store.pendingDigest()).toEqual([expect.objectContaining({ id: "p1", rankScore: null })]);
    store.close();
  });
});

describe("pay", () => {
  const evaluation: Evaluation = { status: "included", reason: null, track: "software_data", secondaryTrack: null, crossover: false, flags: [], companySize: null };
  const save = (store: Store, pay: Pay | null) =>
    store.upsertPostings([{ posting: posting({ id: "p1", pay }), evaluation, sources: [{ source: "greenhouse", sourceUrl: "s", applyUrl: "a" }], matchByUrl: true }], 1, NOW);
  const payOf = (store: Store) => store.db.prepare("SELECT pay_min, pay_max, pay_from FROM postings WHERE id = 'p1'").get();

  it("keeps looked-up pay until the source states its own", () => {
    const store = new Store(":memory:");
    save(store, null);
    store.setEnriched("p1", { description: "d", pay: { min: 90_000, max: 100_000 } }, "lookup", NOW);
    save(store, null); // a later fetch without pay doesn't erase it
    expect(payOf(store)).toEqual({ pay_min: 90_000, pay_max: 100_000, pay_from: "lookup" });
    save(store, { min: 120_000, max: 150_000 });
    expect(payOf(store)).toEqual({ pay_min: 120_000, pay_max: 150_000, pay_from: "source" });
    store.setEnriched("p1", { description: "d", pay: { min: 1, max: 2 } }, "enriched", NOW); // never overrides the source
    expect(payOf(store)).toEqual({ pay_min: 120_000, pay_max: 150_000, pay_from: "source" });
    expect(store.pendingDigest()[0]!.pay).toEqual({ min: 120_000, max: 150_000 });
    store.close();
  });
});
