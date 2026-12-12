import type Database from "better-sqlite3";

/** Ordered migrations; index + 1 is the schema version stored in PRAGMA user_version. */
const MIGRATIONS: string[] = [
  `
  CREATE TABLE postings (
    id               TEXT PRIMARY KEY,
    company          TEXT NOT NULL,
    title            TEXT NOT NULL,
    locations        TEXT NOT NULL,          -- JSON string[]
    remote           INTEGER,                -- 1 / 0 / NULL
    posted_at        TEXT,
    description      TEXT,                   -- NULL for excluded postings (keeps the DB small)
    apply_url        TEXT NOT NULL,
    ats              TEXT,
    status           TEXT NOT NULL CHECK (status IN ('included', 'excluded', 'internship')),
    exclude_reason   TEXT,
    track            TEXT,
    secondary_track  TEXT,
    crossover        INTEGER NOT NULL DEFAULT 0,
    flags            TEXT NOT NULL DEFAULT '[]', -- JSON Flag[]
    first_seen_at    TEXT NOT NULL,
    last_seen_at     TEXT NOT NULL,
    first_seen_run   INTEGER,
    digested_at      TEXT,
    raw              TEXT                    -- JSON; NULL for excluded postings
  );
  CREATE INDEX postings_digest ON postings (status, digested_at);

  CREATE TABLE posting_sources (
    posting_id      TEXT NOT NULL REFERENCES postings (id) ON DELETE CASCADE,
    source          TEXT NOT NULL,
    source_url      TEXT NOT NULL,
    apply_url       TEXT NOT NULL,
    apply_url_norm  TEXT NOT NULL,
    first_seen_at   TEXT NOT NULL,
    last_seen_at    TEXT NOT NULL,
    PRIMARY KEY (posting_id, source, apply_url_norm)
  );
  CREATE INDEX posting_sources_url ON posting_sources (apply_url_norm);

  CREATE TABLE scores (
    posting_id  TEXT NOT NULL REFERENCES postings (id) ON DELETE CASCADE,
    bank_hash   TEXT NOT NULL,
    model       TEXT NOT NULL,
    result      TEXT NOT NULL,               -- JSON, validated with zod in Phase 2
    created_at  TEXT NOT NULL,
    PRIMARY KEY (posting_id, bank_hash)
  );

  CREATE TABLE applications (
    posting_id  TEXT PRIMARY KEY REFERENCES postings (id) ON DELETE CASCADE,
    status      TEXT NOT NULL CHECK (status IN
                  ('new', 'shortlisted', 'packet_ready', 'applied', 'interview', 'rejected', 'offer', 'skipped')),
    updated_at  TEXT NOT NULL,
    notes       TEXT
  );

  CREATE TABLE runs (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    command      TEXT NOT NULL,
    started_at   TEXT NOT NULL,
    finished_at  TEXT,
    counts       TEXT NOT NULL DEFAULT '{}', -- JSON
    errors       TEXT NOT NULL DEFAULT '[]'  -- JSON SourceError[]
  );
  `,
  `
  ALTER TABLE postings ADD COLUMN company_size TEXT; -- startup | growth | large; NULL when unknown
  `,
  `
  -- Phase 2: embedding pre-rank, description enrichment, LLM usage + budget.
  ALTER TABLE postings ADD COLUMN similarity REAL;         -- best-track similarity to the experience bank
  ALTER TABLE postings ADD COLUMN similarity_track TEXT;
  ALTER TABLE postings ADD COLUMN enriched_at TEXT;        -- when a missing description was looked up from the apply link

  CREATE TABLE llm_usage (
    id                  INTEGER PRIMARY KEY AUTOINCREMENT,
    run_id              INTEGER,
    posting_id          TEXT,
    model               TEXT NOT NULL,
    input_tokens        INTEGER NOT NULL,
    output_tokens       INTEGER NOT NULL,
    cache_write_tokens  INTEGER NOT NULL DEFAULT 0,
    cache_read_tokens   INTEGER NOT NULL DEFAULT 0,
    cost_usd            REAL NOT NULL,
    created_at          TEXT NOT NULL
  );
  CREATE INDEX llm_usage_created ON llm_usage (created_at);
  `,
  `
  ALTER TABLE postings ADD COLUMN rank_score REAL;         -- trained ranker's score, when the ranker is enabled
  `,
  `
  -- Base pay in USD per year, and where it came from:
  --   source   = the posting as its source supplied it
  --   lookup   = looked up for every ATS-linked posting (enrich.pay_lookup), so it's not rank-dependent
  --   enriched = found in a description fetched for a top-N pick; shown, but never a ranker input
  ALTER TABLE postings ADD COLUMN pay_min INTEGER;
  ALTER TABLE postings ADD COLUMN pay_max INTEGER;
  ALTER TABLE postings ADD COLUMN pay_from TEXT;
  `,
  `
  -- Set when no source lists the posting anymore (the role closed); cleared if it reappears.
  ALTER TABLE postings ADD COLUMN closed_at TEXT;
  `,
];

/** Apply pending migrations, up to `target` (default: latest; lower values are for tests). */
export function migrate(db: Database.Database, target = MIGRATIONS.length): void {
  const current = db.pragma("user_version", { simple: true }) as number;
  for (let v = current; v < target; v++) {
    db.transaction(() => {
      db.exec(MIGRATIONS[v]!);
      db.pragma(`user_version = ${v + 1}`);
    })();
  }
}
