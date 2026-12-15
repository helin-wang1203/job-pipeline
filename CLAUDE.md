# Job Pipeline — Project Brief for Coding Agents

This file is the source of truth for anyone (human or AI agent) working in this repo. Read it fully before making changes. If a request conflicts with the Guardrails section, stop and ask the owner.

## What this is

A pipeline each person runs for themselves. It finds job postings that match their background, ranks them, generates tailored application materials, and helps (but does not replace) them in submitting applications. It is built for early-career applicants in engineering, computer science, physics, math, and other STEM fields.

## Public code, private copies

This is a public repository (MIT) that holds only code, examples, and docs. Each person uses it through their own **private** copy, a clone pushed to a private repository of their own (not a template copy, which shares no history and so can't pull updates), which adds their `config/`, `profile/` (experience bank, templates, labels), `.env`, and the `state` branch.

- `config/`, `profile/`, `out/`, `private/`, `.env`, and any database never go in the public repository. CI fails a public repository that contains them. The public repository carries `config.example/` and `profile.example/` instead.
- Changes to the code are made against the examples and the fictional sample bank, so they can be published. A private copy takes them by pulling from the public repository; since the public one never touches `config/` or `profile/`, the pull doesn't conflict with personal files.
- Nothing in the code, tests, docs, or examples may describe or name a real person, their employers, or their preferences. Personal settings are data in `config/profile.yaml`.
- `pnpm run pipeline scan` (`src/setup/scan.ts`) looks through the tracked files outside those folders for a private copy's contact details (`.env`), the bank's schools and employers, wording copied from the bank (five words in a row), and the owner's own terms in `private/scan-terms.txt`. Run it in a private copy, or in a public clone with `--against <private copy>`, before code leaves for the public repository. A test runs it wherever a bank is present, so a fixture written from a real bank fails. When it flags a test or example, rewrite the text; allow something in the terms file only when it is meant to be public.

## Who "the owner" is

Throughout this file, "the owner" is whoever runs the copy you are working in. What describes them is in `config/profile.yaml`. A private copy may also have `profile/OWNER.md`, with background and standing decisions for agents: if it exists, read it before working, and treat it like the rest of this brief. Never copy anything from it, the bank, or the config into code, tests, examples, or commit messages meant for the public repository.

Dated notes below such as "owner's choice, 2026-10-21" record decisions made while the pipeline was first built. They explain why the defaults are what they are; a copy's own owner may choose differently in their config.

## Design principles

- Quality over volume. A few well-matched applications beat hundreds of generic ones.
- Every claim in a generated resume must trace to the experience bank. No invention.
- A human clicks the final submit. Always.
- Prefer official/public data sources over scraping.

## Guardrails (non-negotiable)

- Never auto-submit an application. Form-filling may stop at the review step; the owner submits.
- Never scrape LinkedIn, Indeed, Glassdoor, or Handshake while logged in, and never with the owner's accounts. Use their email alerts instead (see Phase 3).
- Never bypass or solve CAPTCHAs or other bot-detection. If one appears, stop and hand off to the owner.
- Never create accounts (e.g., Workday) on the owner's behalf.
- Never add facts to generated materials that are not in `profile/experience_bank.yaml`. Do not edit the experience bank to make a job fit; only the owner edits it.
- Never commit secrets or personal data: `.env`, API keys, generated resumes/cover letters, and anything containing phone number, address, or email stay out of git. Use GitHub Actions secrets.
- Never put `config/`, `profile/`, or anything that describes a real person into the public repository (see "Public code, private copies").
- Respect rate limits: at most 1 request/second per host, with a descriptive User-Agent, and exponential backoff on 429/5xx.

## Tech stack

- Language: TypeScript on Node 22+ (owner's primary language). ESM, strict mode. (Node 20 is end-of-life, and current better-sqlite3 and Vitest require 22.)
- Package manager: pnpm.
- Storage: SQLite via better-sqlite3.
- LLM: Anthropic API via `@anthropic-ai/sdk`. Model names come from config, never hard-coded. Default: a small/fast model for scoring, a stronger model for tailoring.
- Embeddings: a local sentence-embedding model via `@huggingface/transformers` (owner's choice, 2026-10-20; Anthropic has no embeddings API). No API key; the model is downloaded once and cached.
- Learned ranker: trained offline in Python (scikit-learn, in `ranker/`; owner's choice, 2026-10-21), exported to ONNX, and run from Node with `onnxruntime-node`. The daily pipeline stays TypeScript-only. The owner writes the model itself (`ranker/train.py`); agents maintain the harness around it, not the model.
- Browser automation (Phase 4 only): Playwright.
- Local app (see "Local app" below): Hono server on 127.0.0.1, Vite + React UI.
- Scheduling: GitHub Actions cron (see "State persistence" below).
- Testing: Vitest. Network calls are mocked with recorded fixtures in `tests/fixtures/`.
- Validation: zod for all config files and all external API responses.

If you think a different choice is clearly better, propose it to the owner before switching.

## Repo layout

```
job-pipeline/
  CLAUDE.md                  this file
  README.md                  quick start for humans
  config.example/            example config, copied to config/ by `pnpm run pipeline init`; the tests run against it
  profile.example/           example templates and a fictional sample bank (never copied over a real bank)
  starters/                  tracks, watchlist, and resume structure for other fields; `init --starter <name>`
  config/
    profile.yaml             who is applying: about, seeking, start, target fields, us_only, red flags, tailoring notes
    watchlist.yaml           companies + their ATS type and board token
    tracks.yaml              the tracks (user-defined) and their keywords
    filters.yaml             include/exclude rules
    models.yaml              which LLM/embedding model to use for each step
    sources.yaml             source-level settings (e.g. SimplifyJobs listings path)
    scoring.yaml             Phase 2: top N, description enrichment, budget + prices
    tailoring.yaml           Phase 3: attempts, screening questions, verification term lists
  profile/
    experience_bank.yaml     owner-maintained source of truth (committed)
    labels/                  owner's apply/maybe/no labels for the learned ranker (committed)
    templates/               resume + cover letter LaTeX layouts; tracks.yaml for per-track structure
  src/
    sources/                 one module per source, all returning NormalizedPosting
    filter/                  hard filters, dedupe
    scoring/                 embedding + LLM scoring
    tailoring/               resume/cover letter generation + verification
    digest/                  daily digest builder + sender
    db/                      schema, migrations, queries
    server/                  local app server (Hono); schemas.ts is shared with web/
    setup/                   `init` (copy the examples into place), `doctor` (what's set up, by tier), `scan` (nothing personal in the code)
    pull-state.ts            replace the local database with the state branch's
    cli.ts                   entry point: `pnpm run pipeline <command>`
  web/                       local app UI (Vite + React)
  ranker/                    Python: offline training of the learned ranker (owner writes train.py)
  tests/
  .github/workflows/daily.yml
  .env.example               lists required env vars, no values
```

`.gitignore` must include: `.env`, `out/`, `web/dist/`, `*.sqlite`, `*.app-lock`, `*.db`, `node_modules/`, `playwright/.auth/`.

## Core data model

Every source normalizes to this shape:

```ts
type NormalizedPosting = {
  id: string;              // sha256 of normalized(company) + normalized(title) + normalized(location)
  source: string;          // "greenhouse" | "lever" | "ashby" | "simplify-newgrad" | ...
  sourceUrl: string;       // where we found it
  applyUrl: string;        // where the owner applies
  company: string;
  title: string;
  location: string[];      // may include "Remote"
  remote: boolean | null;
  postedAt: string | null; // ISO date
  descriptionText: string; // HTML stripped
  ats: "greenhouse" | "lever" | "ashby" | "workday" | "other" | null;
  pay: { min: number; max: number } | null; // base pay, USD/year (added 2026-10-21)
  raw: unknown;            // original payload, stored for debugging
};
```

SQLite tables (minimum): `postings`, `scores`, `applications` (status: `new | shortlisted | packet_ready | applied | interview | rejected | offer | skipped`), `runs` (timestamp, counts, errors).

Dedupe on `id`. The same role appearing on multiple sources is one row; keep the list of sources.

A posting no source lists anymore is marked closed (`postings.closed_at`, added 2026-10-23 at the owner's request) and kept out of the digest, labeling, backfill, and lookups. It's closed only when every source it came from fetched successfully, and non-empty, in that run, and reopens if it reappears.

## Tracks

Tracks are user-defined (2026-12-11): `config/tracks.yaml` defines 1 to 5, each with an id, a label, what it covers (for the scoring prompt), and title keywords. Code never names a track; it reads the ids from config (`trackIds`), in the file's order. The watchlist, `sources.yaml` category mapping, the experience bank, `profile/templates/tracks.yaml`, `--track`, and the app's requests are each checked against that file, and the app gets the list from `GET /api/tracks`. The ranker has one `sim_<track>` feature per track, so changing the track set means retraining.

Each posting is assigned exactly one primary track (and optionally a secondary). The example config's three:

| Track | Covers | Resume leads with |
|---|---|---|
| `software_data` | SWE, mobile, backend, data analysis, data engineering, ML-adjacent | Software jobs, software projects, data work |
| `hardware` | Electrical, computer, embedded, RF, FPGA, test/validation | Engineering capstone, circuits/RF/embedded coursework |
| `quantum_research` | Quantum computing, physics, applied math, quantitative research | Physics coursework, quantum projects, research |

Postings that bridge tracks (the config's `crossover_track_pairs`, `crossover_keywords`, and `crossover_examples`) should be flagged `crossover: true` in scoring output; these are high-priority for the owner.

## Filters (`config/filters.yaml`)

Applied before any LLM call:

- Include if title or description matches any of: new grad, new graduate, university grad, early career, entry level, entry-level, 2027, engineer i, associate, junior, 0-2 years, 0–2 years.
- Exclude companies on `exclude.companies`: employers the owner never wants to see. This applies to every source. The example ships the list empty, with one person's list (defense and military employers, and dual-use companies) commented out; only the owner decides what to enable. Don't add a company on this list to the watchlist.
- Exclude titles matching: senior, sr., staff, principal, lead, manager, director, head of.
- Exclude descriptions requiring 3+ years, 5+ years, etc. (regex on number ≥ 3 followed by "years").
- Separate, don't merge: postings with intern, internship, co-op, summer 2026 go to a separate `internship` status. Whether those are shown, alone or beside full-time roles, is `seeking` in `config/profile.yaml`.
- Flag, don't exclude: PhD required / PhD preferred, US citizenship required, clearance. The digest shows these as badges.
- Drop postings older than 45 days.
- US only, when `us_only` is set in `config/profile.yaml`: exclude postings where no location reads as US and at least one names another country, region, or foreign city. Locations that say neither ("Remote", none listed) are kept.

All rules are data in YAML; no keyword lists hard-coded in TypeScript.

`config/profile.yaml` (2026-12-11) holds what describes the person: the prompts' opening sentence (`candidateLine`), `seeking` (`full_time | internship | both`, which statuses the digest, scoring, and labeling show: `wantedStatuses`), `us_only` (whether the US-only rule applies), extra red flags for scoring, and standing notes for tailoring. No prompt or filter in the code describes a person; when adding one, read it from the profile.

## Build phases

Work one phase at a time. Each phase ends with passing tests and an updated README.

### Phase 1 — Discovery + digest (build first; time-sensitive)

Goal: a daily email listing new, filtered, matching postings.

Sources to implement:

- Greenhouse — `GET https://boards-api.greenhouse.io/v1/boards/{board_token}/jobs?content=true`
- Lever — `GET https://api.lever.co/v0/postings/{company}?mode=json`
- Ashby — `GET https://api.ashbyhq.com/posting-api/job-board/{org}?includeCompensation=true`
- SimplifyJobs New-Grad-Positions (GitHub repo `SimplifyJobs/New-Grad-Positions`). Prefer a structured listings JSON file if the repo has one; otherwise parse the README table. Verify the current file path before implementing and record it in config, since the repo's layout may change.

- Hacker News "Ask HN: Who is hiring?" monthly threads via the public Algolia API (`hn.algolia.com/api/v1`), added at the owner's request to cover early-stage startups. Posts are free-form; the header parser splits one post into one posting per role, and those postings share an apply link, so they are marked `sharedApplyUrl` and never deduped by URL.

Verify each endpoint's current response shape against a live call before writing the parser, and save a trimmed real response as a test fixture.

`config/watchlist.yaml` format:

```yaml
companies:
  - name: Example Co
    ats: greenhouse        # greenhouse | lever | ashby
    token: exampleco       # board token / company slug
    region: eu             # Lever only, for boards on jobs.eu.lever.co (optional)
    tracks: [software_data]
    size: startup          # startup | growth | large (optional)
    notes: optional
```

Smaller companies and startups matter as much as big names. Startups skip the early-career keyword check (`include.not_required_for_sizes` in `config/filters.yaml`), because they rarely label roles "new grad", and they get a Startup badge in the digest. When extending the watchlist, include startups and set `size`.

Start the watchlist with ~10 real companies the agent has verified return valid responses, then leave it for the owner to extend. A helper command `pnpm run pipeline check-watchlist` should report which entries return errors or zero postings.

Digest:

- Includes only postings first seen since the last run.
- Grouped by track, sorted by posted date (Phase 2 sorts by fit, then similarity).
- Each line: company, title, location, badges (PhD / citizenship / clearance / crossover), apply link.
- Sent by email (SMTP or Resend; credentials via env vars) and also written to the GitHub Actions job summary.

Commands:

```
pnpm run pipeline fetch          # pull all sources into SQLite
pnpm run pipeline digest         # build + send digest of new postings
pnpm run pipeline run            # fetch then digest (what cron calls)
pnpm run pipeline check-watchlist
```

Phase 1 done when: `pnpm run pipeline run` works locally and in Actions, a second run on the same day sends no duplicate postings, one source failing does not stop the others (errors are logged to `runs` and noted in the digest), and tests cover each source parser and the filter rules.

### Phase 2 — Scoring

- Embedding similarity between posting text and a per-track summary derived from the experience bank, used to pre-rank.
- LLM scoring for the top N per run (N in config, default 30). Structured JSON output validated with zod:
  ```json
  { "track": "hardware", "fit": 0-100, "met": ["..."], "missing": ["..."],
    "red_flags": ["..."], "crossover": false, "one_line_pitch": "..." }
  ```
- Digest sorts by fit and shows met/missing briefly.
- Cache scores by posting id + experience bank hash; never re-score unchanged pairs.
- Log token usage per run; add a monthly budget cap in config that halts LLM calls when exceeded.

As built (2026-10-20):

- Pre-ranking compares a posting with each bullet in the bank, not one summary per track: a track's similarity is the mean of the posting's 3 closest bullets in that track. The embedding model truncates long input, so a single long summary would lose most of the bank.
- Most postings from SimplifyJobs have no description. For postings about to be scored whose apply link is a Greenhouse, Lever, or Ashby job, the description is fetched from that ATS's public API and saved. Workday and company sites stay title-only.
- The bank hash is computed on the parsed content, so comment and formatting edits don't invalidate scores.
- Budget: $5/month (owner's choice), UTC calendar month. Prices per model live in `scoring.yaml`, and scoring refuses to call an unpriced model. Every call is logged in `llm_usage`.
- `score --backfill N` scores already-digested postings once (owner's choice for the first run's backlog).
- A scoring failure (bad bank, model download, API error) never blocks the digest.
- Pay (added 2026-10-21): base pay in USD/year, from Ashby's and Lever's structured fields or parsed from description text (`src/pay.ts`; non-USD, funding amounts, and perks are skipped). Shown in the digest and label batches, and a ranker feature. SimplifyJobs states no pay, so it's unknown for most postings. `enrich.pay_lookup` looks up every ATS-linked posting, not just the top N, so pay doesn't leak rank; it's off until the owner sets up the API key (owner's choice). No minimum-pay filter (owner's choice).
- Learned ranker (added 2026-10-21): when `scoring.ranker.enabled`, a model trained on the owner's labels replaces similarity for picking the top N (crossover still first). Features are computed only in `src/ranker/features.ts`, for both training export and ranking, so the two can't drift. Changing them means bumping `FEATURE_VERSION`, and the pipeline refuses a model trained on another version, feature list, embedding model, or set of bank bullets, falling back to similarity. The bank check compares a hash of `bankChunks` output (bullet text, skills, entry titles, tracks; `LoadedBank.chunksHash`, owner's choice 2026-11-04), so edits to education, skill groups, dates, ids, or NDA flags don't turn the ranker off. Rank scores only count for the run that computed them. Both the ranker and labeling see descriptions only as the source supplied them: fetched descriptions are dropped, since only past top-N picks have them. Labels live in `profile/labels/` (committed), not in SQLite, because the daily run overwrites the database. The daily run writes a new batch of 30 once every existing batch is fully labeled (a `skip` label counts), and the workflow commits it to main (owner's choice, 2026-10-25).

### Phase 3 — Tailoring + email-alert ingestion

Tailoring:

- Owner marks a posting shortlisted (via CLI command, e.g., `pnpm run pipeline shortlist <id>`).
- Generator selects and rephrases bullets only from `experience_bank.yaml`, choosing the track template.
- Verification step (required): each output bullet must reference the bank entry id it came from; a check fails the generation if any bullet lacks a valid source id or introduces a number, tool, or technology not present in that entry.
- NDA entries: an experience with `nda: true` is covered by a non-disclosure agreement. Use its bullet text as written, with no added methodology, metrics, or results, in resumes, cover letters, and screening-question answers alike. The verification step applies to screening answers that draw on such an entry, too.
- Output to `out/<posting-id>/`: resume (PDF via Typst or LaTeX template), cover letter draft, and answers to common screening questions. Status becomes `packet_ready`.

As built (2026-10-29):

- `shortlist <posting>` takes the apply link from the digest (the digest shows no ids) or an id prefix of 8+ characters. `tailor` runs locally only, never in Actions.
- The model picks entries, bullets, coursework, and skills and rephrases bullets; entry headers, dates, GPA, and honors come straight from the bank at render time. Coursework and skills must be copied exactly.
- Verification is deterministic code (`src/tailoring/verify.ts`), no LLM. A bullet's source is its cited bank bullet plus that bullet's skills, metrics, and entry header. Tools are recognized from `tailoring.yaml`'s `technology_terms` and by shape (camelCase, ALL-CAPS, `.`/`+`/`#`). Prose cites bank ids and is checked against what it cites, plus the posting's company and title. A test runs the check over every real bank bullet, so the owner's own wording must always pass; if a bank edit breaks that test, fix the check, not the bank.
- NDA resume bullets are replaced with the bank text verbatim, whatever the model wrote.
- A failed check is retried with the failures as feedback (`max_attempts`, default 2). The resume PDF is compiled after each passing attempt, in `out/<id>/attempt/` so a run that stops midway leaves an existing packet untouched, and a resume over one page is retried too. Tailoring sets `packet_ready` only from no status, `new`, `skipped`, `shortlisted`, or `packet_ready` (`Store.markPacketReady`), never back from a later status. Nothing but `verification-failed.txt` is written for a packet that never passes.
- Layout follows the owner's earlier Word resumes (Times, underlined caps headings, "Role, Org | Place" with dates flush right); LaTeX via pdflatex. Structure per track is in `profile/templates/tracks.yaml`.
- Contact details come from `CONTACT_*` env vars at render time. The bank schema gained optional `location` (education, experience) and `dates` (projects), which the owner may fill in.
- `verifyOutput` (2026-11-05, for the app's packet editor) gives each problem a kind, `evidence` (a claim, source, or copied list that doesn't trace to the bank) or `limit` (lengths, counts, repeats, empties), and its place in the output; banned patterns are checked per bullet, paragraph, and answer. `problems` still holds the messages for the CLI and retry feedback. A failed run also writes its last draft as `draft-failed.json` (with its problems), removed when a packet passes; `packet.json` records `texHashes` (sha256 of each generated `.tex`) so hand edits can be detected. `tailor <posting> --json` prints one JSON summary on stdout for the app.
- Tailoring calls share scoring's monthly budget and price list. Application statuses and local LLM usage rows live in the local database; `pull-state` carries both into the downloaded one (`copyApplicationsFrom`, `copyLlmUsageFrom`; usage rows matched by content, so an earlier pull's rows aren't doubled).

- Manual postings (added 2026-11-03): `add <job link>` fetches one Greenhouse, Lever, or Ashby job; `add --file <path>` takes a pasted posting (header lines, blank line, description). Source `manual`, stored included whatever the filters say (the reason is reported), marked digested, scored at once by id (`runScore`'s `only`), never closed by a fetch, and carried across `pull-state` with scores and statuses (`copyManualPostingsFrom`). Local database only.

Email-alert ingestion:

- Read job-alert emails (LinkedIn, Handshake, Indeed, Wellfound) from a dedicated label via the Gmail API, extract posting links and titles, and feed them in as a source. Do not fetch the linked pages if they require login.

As built so far (2026-11-03):

- Gmail access uses `fetch` through the shared `HttpClient`, not Google's SDK: refresh-token auth, `users.messages.list` and `get` (format=full), read-only scope. `pnpm run pipeline gmail-auth` gets the refresh token with a loopback sign-in (PKCE). The response shapes come from the API reference; replace `tests/fixtures/gmail-message-docs-shape.json` with a trimmed real response on the first run with credentials.
- Each site has its own parser in `ALERT_PARSERS` (`src/sources/email-alerts.ts`), written from real sample emails with de-identified fixtures. None exist yet, so the source is experimental and off in the example config; samples are collected into `private/` (git-ignored). Until a site has a parser, its emails aren't fetched on daily runs.
- Postings keep only the site and message id in `raw`; nothing from the email body or headers (it holds the owner's address) reaches the database or the state branch.
- Email sources are ignored when closing postings: an email covers only the last `lookback_days`, so it can't show a role has closed.
- Senders map to sites by domain in `config/sources.yaml` (`email_alerts.senders`). Alert searches are the owner's own entry-level searches, so `early_career: true` skips the keyword include check.

### Phase 4 — Assisted form-fill (only after Phases 1–3 are solid)

- Playwright fills Greenhouse, Lever, and Ashby application forms from the packet, uploads the resume, then stops at the review page and leaves the browser open for the owner.
- Unknown required fields are left blank and listed for the owner, never guessed.
- Workday and other account-based portals: out of scope. Mark them `manual` in the digest.
- Any CAPTCHA, login wall, or unexpected page: stop and report.

## Local app

A web UI over the pipeline for the owner's daily work, run on the owner's own computer: `pnpm run app` serves it at `http://localhost:4319`. The design and its milestones are in `docs/app-design.md`; build it one milestone at a time, as with the phases above.

- It adds a UI, not a second implementation. The server (`src/server/`) imports the pipeline's modules for interactive work and runs long jobs (tailor, add, pull state) as CLI child processes (`src/server/jobs.ts`, one at a time; a command run this way takes `--json` and prints one JSON summary on stdout, with progress on stderr), so the app and the CLI share one code path. The daily Actions run, the digest, and the CLI are unchanged.
- Local only. The server binds to `127.0.0.1`, answers only to its own `Host`, and refuses any write whose `Origin` isn't on its allowlist. `GET` routes never change anything. Never bind to `0.0.0.0` or host the app.
- `src/server/schemas.ts` holds the zod schemas for every route and is imported by the UI, so it may import only zod, `src/types.ts`, and other Node-free schema modules (such as `src/tailoring/schemas.ts` and `src/scoring/schemas.ts`). A test enforces this.
- The server reloads config, templates, and the bank when they change on disk; a reload that fails keeps the previous copy and shows the error in the UI.
- The app writes `profile/experience_bank.yaml` only from the bank editor's Save, with what the owner typed, and refuses a save if the file changed on disk since the editor loaded it. Bullet ids are never reused: a new bullet gets one past the highest `<entry-id>-bN` in the bank or cited by any packet in `out/`. Follow the same rule when adding bullets by hand in the YAML.
- The packet editor saves only output with no `evidence` problems (the rule above, deterministic, no LLM), renders and compiles through the same code as `tailor` (`src/tailoring/packet.ts`), and writes the packet only once both PDFs compile. Its raw LaTeX editor is the one unverified path, and it's never hidden: a save there compiles first, writes only that `.tex` and its PDF (never `packet.json` or the status), and the changed hash marks the packet "hand-edited, not verified" until a form save renders it again. Packet files are served by posting id (hex) and a fixed list of names, never a client path, with `Cross-Origin-Resource-Policy: same-origin` and `frame-ancestors 'self'`.
- The app never commits, pushes, or merges. Its only git write is `git fetch origin main` for the "not pushed" banner (`src/server/git.ts`), from a `POST` at most every five minutes and after Pull state. A bank file outside the repository (`PIPELINE_BANK_PATH`) is left out of the banner rather than breaking it.
- Jobs run in their own process group, so stopping the server stops a pull's `git show` too, and `pull-state` (`src/pull-state.ts`, a CLI command since 2026-12-11; it was a bash script) removes its half-written copy when stopped. On Windows, which has no process groups, the job's process tree is ended with `taskkill`, and the next pull removes any copy left behind. If the pulled file can't be reopened, routes answer 503 saying so until the next pull or restart.
- Every guardrail above applies to the app: no auto-submit, and no bank content the owner didn't type.

## Examples and setup

`config.example/` and `profile.example/` are what a new copy starts from (2026-12-11). `pnpm run pipeline init` copies the config and templates into `config/` and `profile/templates/`, writes an empty bank, and creates `.env`; it never overwrites a file. The sample bank (`profile.example/experience_bank.yaml`) is a fictional student, there to read and to test against. It is never copied into `profile/`.

`starters/<name>/` holds the same three per-field files for other fields (`tracks.yaml`, `watchlist.yaml`, `templates-tracks.yaml`); `init --starter <name>` uses them in place of the defaults, and a test loads each one. A track's SimplifyJobs categories are `simplify_categories` in `tracks.yaml`, folded into the source's category map at load, so a track set is self-contained (`category_tracks` in `sources.yaml` still works for older configs). Watchlist entries in a starter must be verified live with `check-watchlist` before they're added.

Tests load `config.example/` (`realConfig()` in `tests/helpers.ts`, which also turns on the rules the example ships off: US-only, company exclusions, a banned pattern) and the sample bank. The "own wording must pass" tests also run over `profile/experience_bank.yaml` with `config/` when both exist. When a config key is added, add it to `config.example/` too, since that is what the tests and every new copy get.

## Experience bank schema

The owner fills this in. Agents may create the file with placeholder structure but must not populate it with invented content.

```yaml
contact: {}               # loaded from env at render time, not stored here
education:
  - id: edu-1
    school: ""
    degree: ""
    dates: ""
    location: ""          # optional; shown after the school
    gpa: ""               # optional; empty means omit
    honors: []
    coursework: []
experience:
  - id: exp-1
    org: ""
    role: ""
    dates: ""
    location: ""          # optional
    tracks: [software_data]
    nda: false            # true = under NDA: no added methods, metrics, or results
    bullets:
      - id: exp-1-b1
        text: ""
        skills: []
        metrics: []       # only real numbers the owner supplies
projects:
  - id: proj-1
    name: ""
    dates: ""             # optional
    tracks: [hardware]
    bullets: []
skills:                   # group names are the owner's own (e.g. "lab techniques")
  languages: []
  tools: []
publications:             # optional (2026-12-11): publications, presentations, posters
  - id: pub-1
    text: ""              # the citation as it should read; used exactly as written
    tracks: []            # the tracks whose resume lists it; empty for all
```

Publications are never rephrased or picked by the model: a track whose template lists a `publications` section shows every one for that track, in the bank's order, straight from the bank (like honors). Prose may cite a publication id. A bank with none hashes as it did before the field existed.

## State persistence in GitHub Actions

Actions runners are ephemeral, so the SQLite file needs a home between runs. Default approach: the workflow checks out an orphan branch named `state`, reads `pipeline.sqlite` from it, runs, and commits the updated file back. The `state` branch contains only posting data and scores (public information), never PII or generated materials. Document this in the README. If the owner later prefers a hosted DB, swap the `db/` adapter only.

Cron: once daily at 12:00 UTC, plus `workflow_dispatch` for manual runs.

## Environment variables (`.env.example`)

```
ANTHROPIC_API_KEY=
DIGEST_TO_EMAIL=
DIGEST_FROM_EMAIL=
SMTP_HOST=
SMTP_PORT=
SMTP_USER=
SMTP_PASS=
# Phase 3
CONTACT_NAME=
CONTACT_ADDRESS=
CONTACT_PHONE=
CONTACT_EMAIL=
CONTACT_LINKEDIN=
CONTACT_WEBSITE=
GMAIL_CLIENT_ID=
GMAIL_CLIENT_SECRET=
GMAIL_REFRESH_TOKEN=
GMAIL_ALERTS_LABEL=job-alerts
```

## Working conventions for agents

- Small, reviewable commits with clear messages. One feature per PR.
- Run `pnpm test` and `pnpm typecheck` before declaring a task done.
- When an external API's real response differs from what this file says, trust the real response, update the parser and fixture, and note the change in the README.
- When unsure whether something violates a guardrail, ask instead of proceeding.
- macOS, Linux, and Windows are all supported (2026-12-11), and CI runs the tests on each. No shell scripts, no POSIX-only commands without a Windows branch, paths through `node:path`, and child processes started as `process.execPath` with arguments rather than through a `.bin` launcher.
- Keep this file current: if you change architecture, update the relevant section in the same PR.
