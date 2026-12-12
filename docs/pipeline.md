# Job Pipeline: How It Works

As of Oct 25, 2026, with later changes noted in the README. Diagrams are in Mermaid. The tracks, companies, and exclusions named here are the example config's; yours are whatever your `config/` says.

## Overview

The pipeline finds new-grad job postings that match your background, filters and ranks them, and emails you a daily digest. Later phases tailor application materials and pre-fill forms, but you always click the final submit.

Three principles shape every step:

- **Quality over volume.** A few well-matched applications beat hundreds of generic ones.
- **No invention.** Every claim in a generated resume must trace to `profile/experience_bank.yaml`.
- **Official sources first.** Public ATS APIs and curated lists, never logged-in scraping.

| Phase | What it adds | Status (Oct 25, 2026) |
| --- | --- | --- |
| 1. Discovery + digest | 5 sources, YAML filters, SQLite store, daily email via GitHub Actions | Built and running |
| 2. Scoring | Embedding pre-rank, optional learned ranker, LLM fit score per posting | Built; LLM scoring waits on the API key, and the ranker on enough labels |
| 3. Tailoring + email alerts | Resume and cover letter from the experience bank; job-alert emails as a source | Not started |
| 4. Assisted form-fill | Playwright fills Greenhouse, Lever and Ashby forms, stops at review | Not started |

## End-to-end flow

Solid boxes are built (Phases 1 and 2). Dashed boxes are planned (Phases 3 and 4). Highlighted boxes are the places you act.

```mermaid
flowchart TD
    GH["Greenhouse<br/><small>watchlist boards</small>"] --> N
    LV["Lever<br/><small>watchlist boards</small>"] --> N
    AB["Ashby<br/><small>watchlist boards</small>"] --> N
    SJ["SimplifyJobs<br/><small>new-grad list</small>"] --> N
    HN["Hacker News<br/><small>Who is hiring?</small>"] --> N
    GM["Gmail job alerts<br/><small>Phase 3</small>"]:::planned --> N

    N["Normalize<br/><small>every source mapped to one NormalizedPosting shape</small>"] --> F
    F["Filter<br/><small>drop excluded companies, senior and 3+ years roles, and (if set) non-US</small>"] --> S
    F --> X["Not emailed<br/><small>excluded + interns</small>"]
    S["Dedupe and store<br/><small>merge duplicates by id or apply URL; close roles no source lists anymore</small>"] <--> ST["state branch<br/><small>DB between runs</small>"]
    S --> SC["Score<br/><small>rank by similarity or the learned ranker, then LLM fit 0–100 for top 30</small>"]
    EB --> SC
    S --> LB["You label batches<br/><small>apply / maybe / no</small>"]:::you
    LB --> RK["Learned ranker<br/><small>trained offline in Python, run via ONNX</small>"]
    RK --> SC
    SC --> D["Daily digest<br/><small>new postings by track, sorted by fit; email at 12:00 UTC</small>"]
    D --> R["You review the digest<br/><small>pick roles to shortlist</small>"]:::you
    R --> T["Tailor a packet (Phase 3)<br/><small>resume, cover letter, answers from the bank only</small>"]:::planned
    EB["Experience bank<br/><small>you maintain it</small>"] --> T
    T --> P["Assisted form-fill (Phase 4)<br/><small>Playwright fills the form, stops at the review page</small>"]:::planned
    P --> U["You click submit<br/><small>always a human; Workday stays manual</small>"]:::you

    classDef planned stroke-dasharray: 5 4
    classDef you fill:#e3eefb,stroke:#2f7bd9,stroke-width:2px,color:#000
```

## Sources

Five public sources feed the pipeline, and each module in `src/sources/` converts its payload into one shared `NormalizedPosting` shape. A failing source is logged to the `runs` table and noted in the digest; it never stops the others.

| Source | What it covers | Endpoint | Notes |
| --- | --- | --- | --- |
| Greenhouse | Watchlist companies on Greenhouse | `boards-api.greenhouse.io/v1/boards/{token}/jobs?content=true` | Full descriptions |
| Lever | Watchlist companies on Lever | `api.lever.co/v0/postings/{company}?mode=json` | Full descriptions; structured salary range on most postings |
| Ashby | Watchlist companies on Ashby | `api.ashbyhq.com/posting-api/job-board/{org}?includeCompensation=true` | Includes structured compensation |
| SimplifyJobs | Curated new-grad list across many companies | `listings.json` on the repo's `dev` branch (path in `config/sources.yaml`) | Already new-grad, so skips the early-career keyword check. No description or pay |
| Hacker News | Monthly "Ask HN: Who is hiring?" threads, last 2 months | `hn.algolia.com/api/v1` | One post is split into one posting per role; those share an apply link and are never deduped by URL. The link is often a careers page, not the role |

The watchlist (`config/watchlist.yaml`) holds 42 companies: 22 startups, 14 growth-stage and 6 large. Run `pnpm run pipeline check-watchlist` to see which entries error or return nothing.

Every request goes through one HTTP client: at most 1 request per second per host, a descriptive User-Agent, a 60-second timeout and up to 4 retries with exponential backoff on 429 and 5xx.

```ts
type NormalizedPosting = {
  id: string;              // sha256 of company + title + location
  source: string;          // "greenhouse" | "lever" | "ashby" | "simplify-newgrad" | ...
  sourceUrl: string;       // where we found it
  applyUrl: string;        // where you apply
  company: string;
  title: string;
  location: string[];
  remote: boolean | null;
  postedAt: string | null; // ISO date
  descriptionText: string; // HTML stripped
  ats: "greenhouse" | "lever" | "ashby" | "workday" | "other" | null;
  pay: { min: number; max: number } | null; // base pay, USD per year
  raw: unknown;            // original payload, for debugging
};
```

## Filtering and dedupe

Every posting gets one of three statuses, `included`, `excluded` or `internship`, before any LLM call. All rules live in `config/filters.yaml` and `config/tracks.yaml`; no keyword lists are hard-coded in TypeScript.

| Rule | Outcome | Example |
| --- | --- | --- |
| Company on your exclude list (empty by default) | Excluded, from every source | Whatever `exclude.companies` in `filters.yaml` lists |
| No US location, and at least one elsewhere | Excluded | "London, UK", "Remote in Canada", "EMEA"; "Remote" alone is kept |
| Seniority title | Excluded | senior, sr., staff, principal, lead, manager, director, head of, II/III/IV |
| Description asks for 3+ years of experience | Excluded | "5+ years of experience", "3-6 yrs" |
| No early-career keyword in title or description | Excluded, except startups and SimplifyJobs | Needs "new grad", "entry level", "2027", "junior", "Engineer I" and similar |
| No track keyword in the title | Excluded | A sales role with no software, hardware or quantum terms |
| Intern, co-op, Summer 2026, or a season tag like "(Summer 2027)" | Moved to `internship`, kept out of the digest | "Hardware Engineering Intern" |
| Posted more than 45 days ago | Dropped | |
| PhD, US citizenship or clearance mentioned | Kept, shown as a badge | "PhD preferred", "TS/SCI" |

Startups skip the early-career check because they rarely write "new grad", so an unlevelled "Software Engineer" counts. Seniority and years-of-experience rules still apply to them. Dual-use companies such as Boeing, Honeywell and SpaceX are listed in the config but commented out; only you decide whether to enable them.

**US only.** A posting is excluded when none of its locations reads as US (a state code like "Austin, TX", a state name, "USA", NYC/SF/LA, "worldwide") and at least one names another country, region or foreign city. US is checked first, so "Paris, TX" and "REMOTE (US/Canada)" stay. Locations that say neither ("Remote", "Onsite", none) keep the posting. The lists are in the `location` section of `config/filters.yaml`.

**Dedupe.** A posting's id is a hash of normalized company, title and location. Within a run, two postings are the same role if they share that id or a normalized apply URL. The merged record keeps every source, takes the richer description, keeps pay from whichever record states it, and takes the most permissive status: if SimplifyJobs lists a role as new-grad, it stays included even when the company's own board lacks the keyword.

**Closed roles.** After each fetch, a posting that no source lists anymore gets `closed_at` set and is left out of the digest, label batches, backfill and pay lookups. It closes only when every source it came from fetched successfully, and returned at least one posting, in that run, so a broken source closes nothing. It reopens if it reappears. Hacker News postings close when their thread leaves the 2-month window.

## Storage and data model

Everything lives in one SQLite file, `pipeline.sqlite`, opened with better-sqlite3 and upgraded by numbered migrations in `src/db/schema.ts`. Excluded postings keep only their metadata (no description or raw payload) so the file stays small.

| Table | One row per | Key columns | Used from |
| --- | --- | --- | --- |
| `postings` | Unique role | status, track, secondary track, crossover, flags, company size, first seen, digested at, closed at; Phase 2 adds similarity, rank score, enriched at, pay (min, max, and where it came from) | Phase 1 |
| `posting_sources` | Role × source × apply URL | source, source URL, normalized apply URL | Phase 1 |
| `runs` | Command run | command, start and finish time, counts, errors | Phase 1 |
| `scores` | Role × experience-bank hash | model, result JSON | Phase 2 |
| `llm_usage` | Scoring call | model, tokens, cost in USD | Phase 2 |
| `applications` | Role you act on | status, notes | Phase 3 |

`digested_at` is what prevents duplicates: the digest only picks up included postings where it is empty, then stamps them. A second run on the same day sends nothing new.

The pipeline sets `new` and `packet_ready`; you set every other status. Tailoring never moves a status back: re-tailoring a posting you've marked applied or later leaves its status alone.

```mermaid
stateDiagram-v2
    direction LR
    new: new (fetch adds)
    shortlisted: shortlisted (you shortlist)
    packet_ready: packet_ready (tailor writes)
    applied: applied (you submit)
    interview: interview (you update)
    offer: offer (you update)
    skipped: skipped (you pass)
    rejected: rejected (you update)

    [*] --> new
    new --> shortlisted
    shortlisted --> packet_ready
    packet_ready --> applied
    applied --> interview
    interview --> offer
    new --> skipped
    shortlisted --> skipped
    applied --> rejected
    interview --> rejected
```

The `applications` table tracks roles you act on, starting in Phase 3. Only two moves are automatic; everything after you shortlist a role is your call.

## Tracks and scoring

Tracks are yours to define in `config/tracks.yaml` (1 to 5). Each included posting gets one primary track and an optional secondary from title keyword hits. Once a posting is LLM-scored, the digest files it under the scorer's track instead.

The example config's three:

| Track | Covers | Resume leads with |
| --- | --- | --- |
| Software & Data | SWE, mobile, backend, data analysis, data engineering, ML-adjacent | Software jobs, software projects, data work |
| Hardware (EE / CompE) | Electrical, computer, embedded, RF, FPGA, test and validation | Engineering capstone, circuits, RF and embedded coursework |
| Quantum / Physics / Research | Quantum computing, physics, applied math, quantitative research | Physics coursework, quantum projects, research |

The track with the most title hits wins; watchlist track hints break ties. SimplifyJobs categories map straight to tracks.

**Crossover** postings bridge tracks and are your highest priority. In the example, a posting is crossover when its title hits both quantum and hardware, or when the title or description mentions a bridge term such as "quantum control", "qubit control", "cryo-CMOS" or "photonic integrated".

**Phase 2 scoring.**

1. Embed each new posting and each bullet in the experience bank with a local model (no API key). A posting's similarity to a track is the mean of its 3 closest bullets there; rank by the best track.
2. If the learned ranker is enabled, it re-ranks the postings instead (crossover still first). If it can't load, similarity is used and the digest says why.
3. For the top postings with no description, fetch it from Greenhouse, Lever, or Ashby when the apply link points there.
4. Send the top 30 per run (configurable, crossover first) to the scoring model, currently `claude-haiku-5-5` in `config/models.yaml`. Without `ANTHROPIC_API_KEY`, postings are ranked but not scored.
5. Validate the JSON reply with zod: track, fit 0–100, met, missing, red flags, crossover, one-line pitch.
6. Cache by posting id + experience-bank hash, so an unchanged pair is never re-scored.
7. Log every call's tokens and cost, and stop LLM calls once the $5 monthly cap is hit.

The digest sorts scored roles by fit and shows met and missing requirements briefly; unscored roles follow by ranker score, then similarity.

**Pay.** Base pay (USD per year) comes from Ashby's and Lever's structured fields, or is parsed from description text ("$120,000 to $175,000", "$130-240K + equity", "$1,925 per week"). Other currencies, funding amounts ("$125M") and perks ("$500 per month credit") are skipped. SimplifyJobs states no pay, so most postings have none. Pay is shown in the digest and label batches and is a ranker feature; there is no minimum-pay filter. `enrich.pay_lookup` in `config/scoring.yaml` would look up every Greenhouse/Lever/Ashby-linked posting so pay is known regardless of rank. It is off until the API key is set up.

## Learned ranker

A model trained on your own labels can replace similarity as the step that picks which postings reach the LLM. It is off until you enable it in `config/scoring.yaml`.

```mermaid
flowchart LR
    LB["Daily run writes a batch<br/><small>YAML in profile/labels/, once the last one is labeled</small>"] --> YOU["You label<br/><small>apply / maybe / no</small>"]:::you
    YOU --> EX["export-training<br/><small>features + labels to ranker/data/</small>"]
    EX --> TR["train.py<br/><small>your scikit-learn model, cross-validated vs. similarity</small>"]
    TR --> ON["ranker/model/<br/><small>ONNX + meta.json</small>"]
    ON --> CK["check-ranker<br/><small>Node matches scikit-learn</small>"]
    CK --> EN["enable in scoring.yaml"]
    classDef you fill:#e3eefb,stroke:#2f7bd9,stroke-width:2px,color:#000
```

- **Labeling.** `label-batch` writes `profile/labels/batch-<date>.yaml`: one block per posting with company, title, locations, flags, pay, the apply link, and a `link:` note when that link is a careers page rather than the job. You fill in `label:` with apply, maybe, no, or skip. Once every entry has a label and you've pushed, the next daily run writes a new batch of 30 and commits it to main, and the digest says so; there's never more than one open batch. Batches draw 30% from the top 15% of the similarity ranking, 30% from the next 35% and 40% from the bottom half, so the model sees plenty of clear negatives. Labels are committed to git, because the daily run overwrites the database.
- **Features (version 2, 400 numbers).** 384 from the posting's text embedding; similarity to each track and to the closest single bullet; PhD, citizenship and clearance flags; crossover; company size; has description, description length, remote; pay known and pay midpoint. They are computed in `src/ranker/features.ts`, for both training and the daily run, so the two can't drift.
- **No leaks.** Descriptions and pay that the pipeline fetched only for past top-30 picks are hidden from the ranker and from label snapshots. Otherwise "has a description" would mean "was picked before".
- **Safety.** The pipeline refuses a model trained on another feature version, embedding model or experience bank, and falls back to similarity. Editing the bank's content means retraining.
- **Your part.** You write the model itself (`build_model()` in `ranker/train.py`); see `ranker/README.md`. As of Oct 25, one batch of 45 is labeled (19 apply, 18 maybe, 8 no).

## Daily digest and scheduling

A GitHub Actions workflow runs `pnpm run pipeline run` every day at 12:00 UTC (8:00 a.m. Eastern in summer), and you can also trigger it by hand.

1. Check out the repo and install dependencies on Node 22.
2. Restore `pipeline.sqlite` from the `state` branch, or start empty on the first run.
3. Fetch all sources, filter, dedupe and write to SQLite.
4. Rank and score new postings (the embedding model is cached between runs).
5. Build the digest from postings not yet digested, grouped by track and sorted by fit.
6. Email it over SMTP and write it to the Actions job summary.
7. Force-push the updated database to `state` as a single commit, even if the digest step failed.

Each digest line shows company, title, location, pay when known, badges and the apply link, plus a met/missing line for scored roles. Badges: **Fit N**, **Crossover**, **Startup**, **PhD**, **Citizenship**, **Clearance**, **Manual (Workday)** for account-based portals, **Title only** for roles scored without a description, **Careers page** when the apply link is a general careers page or homepage rather than the job, and **No apply link** for Hacker News posts that gave none. Source errors from the fetch are listed at the bottom.

If there are no new postings and no errors, no email is sent. If sending fails, nothing is marked digested, so the next run retries the same postings. The `state` branch holds only public posting data and scores, never personal data or generated materials. SMTP credentials and the Anthropic API key come from GitHub Actions secrets.

## Tailoring, email alerts and form-fill (planned)

Phases 3 and 4 turn a posting you pick into a ready-to-review application. You stay in control at both ends: you choose what to shortlist, and you click submit.

**Tailoring (Phase 3).** You mark a posting with `pnpm run pipeline shortlist <id>`. The tailoring model (`claude-opus-5-5` in config) picks the track template and selects and rephrases bullets only from `experience_bank.yaml`. A verification step then fails the whole generation if any bullet lacks a valid bank entry id, or adds a number, tool or technology not in that entry. Output goes to `out/<posting-id>/`, which git ignores: a resume PDF, a cover letter draft and answers to common screening questions. The application status becomes `packet_ready`.

**Email-alert ingestion (Phase 3).** LinkedIn, Handshake, Indeed and Wellfound are never scraped. Instead, their job-alert emails land in a dedicated Gmail label (`job-alerts`), and the Gmail API reads titles and links from them as one more source. Linked pages behind a login are not fetched.

**Assisted form-fill (Phase 4).** Playwright opens a Greenhouse, Lever or Ashby application, fills it from the packet, uploads the resume and stops at the review page with the browser open. Unknown required fields are left blank and listed for you. A CAPTCHA, login wall or unexpected page stops it and hands control back. Workday and other account-based portals stay manual.

## Guardrails and commands

These rules hold in every phase:

- Never auto-submit an application; you click submit.
- Never scrape LinkedIn, Indeed, Glassdoor or Handshake, and never use your accounts.
- Never bypass a CAPTCHA or bot check, and never create accounts (such as Workday) for you.
- Never put a fact in generated materials that is not in the experience bank, and never edit the bank to fit a job.
- Never commit secrets or personal data: `.env`, generated resumes and cover letters, phone, address and email stay out of git.
- At most 1 request per second per host, with backoff on 429 and 5xx.

| Command | What it does | Available |
| --- | --- | --- |
| `pnpm run pipeline fetch` | Pull all sources into SQLite | Now |
| `pnpm run pipeline score` | Rank new postings and LLM-score the top 30 | Now |
| `pnpm run pipeline score --backfill N` | Score the top N unscored postings, including already-digested ones (one-off) | Now |
| `pnpm run pipeline digest` | Build and send the digest of new postings | Now |
| `pnpm run pipeline run` | Fetch, score, then digest (what the daily cron calls); a scoring failure never blocks the digest | Now |
| `pnpm run pipeline check-watchlist` | Report watchlist entries that error, return nothing, or hit the exclude list | Now |
| `pnpm run pull-state` | Copy the live database from the `state` branch to `pipeline.sqlite` | Now |
| `pnpm run pipeline label-batch [--n N]` | Write a YAML batch of N postings (default 60) by hand; the daily run does this automatically | Now |
| `pnpm run pipeline export-training` | Turn your labels into training data in `ranker/data/` | Now |
| `pnpm run pipeline check-ranker` | Confirm the exported ONNX model matches scikit-learn in Node | Now |
| `pnpm run pipeline shortlist <id>` | Mark a posting for tailoring | Phase 3 |
| `pnpm test` / `pnpm typecheck` | Run the Vitest suite against recorded fixtures / check types | Now |

To change what the pipeline finds, edit `config/watchlist.yaml`, `config/filters.yaml` or `config/tracks.yaml`; to change scoring, `config/scoring.yaml` and `config/models.yaml`. No code changes needed.
