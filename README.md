# Job Pipeline

Finds early-career job postings that match your background, filters and ranks them, sends you a daily digest, and drafts a tailored resume, cover letter, and screening answers for the ones you choose. It never applies for you: you review everything and click submit yourself.

It is built for students and new graduates in engineering, computer science, physics, math, and other STEM fields. You run your own copy with your own settings; nothing is hosted, and nobody else sees your data.

- Every line of a tailored resume traces back to an experience bank that only you write. The pipeline rephrases and selects; a deterministic check rejects anything the bank doesn't support.
- It reads public job-board APIs (Greenhouse, Lever, Ashby), the SimplifyJobs new-grad list, and Hacker News "Who is hiring?". It never logs in to a job site, never solves a CAPTCHA, and never creates an account.
- It runs on macOS, Linux, and Windows.

This is a personal project shared as is, with no support promised. See [CLAUDE.md](CLAUDE.md) for the full brief and guardrails, and [docs/pipeline.md](docs/pipeline.md) for a diagrammed walkthrough.

## Set up your own copy

Your copy holds your experience bank and settings, so it must be **private**.

1. On GitHub, create a new **empty** repository and choose **Private** (no README, license, or .gitignore). Don't fork, since a fork of a public repository can't be private, and don't use the template button, since a copy made that way shares no history with this repository and can't pull updates from it.
2. Clone this repository and point it at yours (replace `<you>/<your-repo>`):

   ```sh
   git clone https://github.com/helin-wang1203/job-pipeline.git my-job-pipeline
   cd my-job-pipeline
   git remote rename origin upstream          # this repository, for updates
   git remote add origin https://github.com/<you>/<your-repo>.git
   git push -u origin main
   ```

   Then:

   ```sh
   corepack enable                # installs the pnpm version pinned in package.json (needs Node 22 or newer)
   pnpm install
   pnpm run pipeline init         # creates config/, profile/, and .env from the examples; never overwrites
   pnpm run pipeline doctor       # shows what works now and what each missing piece would add
   ```

3. Make it yours. The examples describe a fictional student; replace all of it.
   - [`config/profile.yaml`](config.example/profile.yaml): who you are, full-time or internship, when you can start, US-only or not.
   - [`config/tracks.yaml`](config.example/tracks.yaml): the 1 to 5 directions you're applying in, each with title keywords. The examples are software, hardware, and quantum. For life sciences, data and statistics, or environmental roles, start from a [starter set](starters/README.md) instead: `pnpm run pipeline init --starter life-sciences`. Or define your own.
   - [`config/watchlist.yaml`](config.example/watchlist.yaml): companies to watch. Then run `pnpm run pipeline check-watchlist`.
   - Your experience bank: run `pnpm run app` and fill in the **Bank** view, or edit `profile/experience_bank.yaml`. [`profile.example/experience_bank.yaml`](profile.example/experience_bank.yaml) shows a filled-in one.
4. Try it: `pnpm run pipeline run` fetches, ranks, and prints a digest.
5. Commit `config/` and `profile/` to your private repository and push. The daily run starts from there.

`.env` is never committed. Your contact details live only there and are added to a resume when it's rendered.

### What you need, in three tiers

Each tier builds on the one before. `pnpm run pipeline doctor` tells you which ones work.

| Tier | You need | You get |
|---|---|---|
| 1 | Node 22+, pnpm | Fetching, filtering, ranking by similarity to your bank (a small local model, downloaded once), the digest printed in your terminal, and the local app |
| 2 | An [Anthropic API key](https://console.anthropic.com/) in `.env` (your own cost; capped at $5 a month by default in `config/scoring.yaml`). For PDFs, a LaTeX install: [TinyTeX](https://yihui.org/tinytex/) or MacTeX, or MiKTeX on Windows | A fit score with met and missing requirements for the top postings, and tailored resumes, cover letters, and screening answers |
| 3 | Your private copy pushed to GitHub. Optional: the API key and SMTP settings as Actions secrets | A digest every day at 12:00 UTC without your computer on. Without email settings it's written to the run's summary page in the Actions tab |

### Getting updates

Your copy doesn't follow this repository on its own. To take new versions:

```sh
git pull upstream main
pnpm install
pnpm run pipeline init      # adds any new example config file; your files are left alone
pnpm test
```

This repository never contains `config/` or `profile/`, so a pull doesn't touch your settings or your bank. If an update adds a setting to a config file you already have, the release notes say so, and the pipeline names the missing key when it loads.

### Keeping your data private

- Keep your copy private. `config/` and `profile/` describe you, and `profile/labels/` records which jobs you liked.
- If you send a fix back to this repository, send code only. CI here fails any change that includes `config/`, `profile/`, `out/`, or `.env`.
- Before you do, run `pnpm run pipeline scan` in your copy. It looks through the code for your contact details, your bank's schools and employers, and wording copied from your bank, for example in a test you wrote from a real bullet. Your own extra terms go in `private/scan-terms.txt`.
- The `state` branch in your copy holds public posting data, scores, and token counts. Generated resumes stay in `out/` on your computer and are never committed.

**Status:** discovery and digest, scoring, tailoring, and the local app are built. Job-alert email ingestion is experimental and off by default (Gmail access works; no site's emails are parsed yet). Assisted form-filling is not built.

## Commands

| Command | What it does |
|---|---|
| `pnpm run pipeline fetch` | Pull every source into SQLite (`pipeline.sqlite`, or `$PIPELINE_DB_PATH`) |
| `pnpm run pipeline digest` | Build the digest of postings not yet digested, then email it and write it to the Actions job summary |
| `pnpm run pipeline score` | Rank new postings by similarity to the experience bank and LLM-score the top ones (see [Scoring](#scoring)) |
| `pnpm run pipeline score --backfill N` | Score the top N unscored postings, including ones already digested. One-off; the monthly budget still applies |
| `pnpm run pipeline run` | `fetch`, `score`, then `digest` (this is what cron calls). A scoring failure never blocks the digest |
| `pnpm run pipeline label-batch [--n N]` | Write a YAML file of N postings (default 60) to label for the learned ranker. The daily run does this automatically once the last batch is labeled; see [ranker/README.md](ranker/README.md) |
| `pnpm run pipeline export-training` | Compute features for labeled postings → `ranker/data/` for `ranker/train.py` |
| `pnpm run pipeline check-ranker` | Confirm the exported ONNX model's scores match scikit-learn's |
| `pnpm run pipeline add <job link>` / `add --file <path>` | Add a posting the fetchers can't reach: from its Greenhouse, Lever, or Ashby link, or pasted into a file (see [Adding postings by hand](#adding-postings-by-hand)). `--shortlist` shortlists it at once; `--no-score` skips scoring; `--json` prints a JSON summary on stdout and progress on stderr (the app uses it) |
| `pnpm run pipeline shortlist <posting>` | Mark a posting shortlisted. `<posting>` is its apply link from the digest, or a posting id (8+ characters is enough). With no argument, lists shortlisted and packet-ready postings |
| `pnpm run pipeline tailor [<posting>] [--track T]` | Write a tailored resume, cover letter, and screening answers to `out/<id>/` (see [Tailoring](#tailoring)). With no argument, does every shortlisted posting |
| `pnpm run pipeline gmail-auth` | One-time Google sign-in that prints the refresh token for job-alert emails (see [Job-alert emails](#job-alert-emails)) |
| `pnpm run pipeline check-gmail [--days N] [--save DIR]` | List recent emails in the alert label and what each site's parser finds; `--save` writes them to a git-ignored folder |
| `pnpm run pull-state` | Copy the live database from the `state` branch to `./pipeline.sqlite` (or `PIPELINE_DB_PATH`), keeping your local shortlist and packet statuses. Refuses while the app is open; use its Pull state button instead |
| `pnpm run pipeline check-watchlist` | For each watchlist entry: total postings, how many pass filters, and any errors. Exits 1 if any entry errors or returns zero postings |
| `pnpm run pipeline init` / `doctor` | Create your config from the examples (never overwrites) / report what's set up, by tier |
| `pnpm run pipeline scan [--against <dir>]` | Check that the tracked code holds nothing from your `.env`, bank, or `private/scan-terms.txt`; `--against` names a private copy when run in a clone of the public repository |
| `pnpm test` / `pnpm typecheck` | Vitest suite (network is mocked with fixtures) / `tsc --noEmit` |

## Sources

| Source | Endpoint | Notes |
|---|---|---|
| Greenhouse | `boards-api.greenhouse.io/v1/boards/{token}/jobs?content=true` | One request per watchlist company |
| Lever | `api.lever.co/v0/postings/{company}?mode=json` | Boards on `jobs.eu.lever.co` use `api.eu.lever.co`; set `region: eu` in the watchlist entry |
| Ashby | `api.ashbyhq.com/posting-api/job-board/{org}?includeCompensation=true` | |
| SimplifyJobs New-Grad-Positions | `listings.json` from the repo, path set in `config/sources.yaml` | One ~13 MB download per run; active listings only |
| Hacker News "Who is hiring?" | `hn.algolia.com/api/v1` (HN's public search API) | 1 search + 1 request per thread; latest `months` threads (default 2) |
| Job-alert emails (LinkedIn, Handshake, Indeed, Wellfound) | Gmail API, read-only, one label | See [Job-alert emails](#job-alert-emails). Not active yet: no site's parser is built |

All requests share one HTTP client: at most 1 request/second per host, a descriptive User-Agent, and exponential backoff on 429/5xx. A failing source is logged to the `runs` table and listed in the digest under **Source errors**. It never stops the other sources.

### Where real responses differ from the brief (verified 2026-10-18)

- **Greenhouse** sends `content` as *entity-escaped* HTML (`&lt;p&gt;…`), so it is decoded before tags are stripped. The posted date is `first_published` (falling back to `updated_at`).
- **Lever** sends `createdAt` as epoch milliseconds. The description is spread across `descriptionPlain`, `lists[]`, and `additionalPlain`, and all three are combined. `workplaceType` (`remote` / `onsite` / `hybrid`) sets `remote`, and an `Intern` commitment marks an internship.
- **Ashby** includes `secondaryLocations` (merged into `location`), `isListed` (unlisted jobs are skipped), and `employmentType: "Intern"` (treated as an internship).
- **SimplifyJobs** has a structured file at `.github/scripts/listings.json` on the `dev` branch (no README parsing needed). It has **no descriptions**, so the description-based filters and flags don't apply to Simplify-only postings. It does provide `category` (mapped to tracks in `config/sources.yaml`), `sponsorship` (`"U.S. Citizenship is Required"` raises the citizenship badge), and `active`.

### Hacker News "Who is hiring?"

The monthly thread is the largest public source of early-stage startup jobs. Each top-level comment is a free-form post, usually with a header like `Company | Role(s) | Location | REMOTE | $salary | link`. The parser (`src/sources/hackernews.ts`, keyword lists in `config/sources.yaml`) does the following:

- Takes the header (text before the first paragraph break) and splits it on `|`, or on em/en dashes if the post has no pipes. Each segment is then classified as company, role, location, salary, employment type or link.
- Creates **one posting per role**: "Senior SWE, R&D Engineer" becomes two, so only the senior one is excluded. Qualifiers stay attached ("Software Engineer, Backend" stays one role, and so do parenthesized lists).
- Uses as the apply link the post's first job/careers/apply link (otherwise its first link, otherwise the HN comment). Roles from one post share that link, so HN postings are **never deduped by URL**, only by id.
- Treats posters as `size: startup` (configurable): they skip the early-career keyword check and get the Startup badge. Seniority, years-of-experience and the company exclude list still apply.
- Skips posts whose header names no role, e.g. "Shepherd | ONSITE | San Francisco". On the October 2026 thread that was 68 of 266 posts; their roles are only in the body text, which isn't parsed.

On 2026-10-18 the September and October threads yielded 469 roles; 72 passed the filters. New comments keep arriving during the month, and each daily run picks them up.

### Job-alert emails

LinkedIn, Handshake, Indeed, and Wellfound can't be scraped (CLAUDE.md guardrail), but they all email job alerts. The pipeline reads those emails from one Gmail label and adds each listed job as a posting, with its title, company, location, and link. It never opens the linked pages, so these postings have no description, like most of Simplify's (a scored one gets the **Title only** badge). Your alerts are entry-level searches, so the early-career keyword check is skipped (`early_career` in `config/sources.yaml`).

**Privacy.** Access is read-only (`gmail.readonly`). The email itself is never stored: a posting keeps the site and Gmail message id, nothing else from the message. Postings first seen in an email never get closed by its absence later, since emails only cover the last few days.

**Status.** Gmail access, the source, and the commands below are built and tested against the Gmail API's documented shapes. No site is parsed yet: each parser is written from real alert emails, so the source stays inactive (and makes no Gmail calls) until the first one is built.

**Setup** (once, about 15 minutes):

1. **Gmail.** In the account that receives your alerts, create a label `job-alerts` and a filter that applies it: `from:(linkedin.com OR joinhandshake.com OR indeed.com OR wellfound.com)` plus words like "job" or "alert" if you get other mail from those sites. A different label name goes in `GMAIL_ALERTS_LABEL`.
2. **Google Cloud.** At [console.cloud.google.com](https://console.cloud.google.com), create a project and enable the **Gmail API**.
3. **Consent screen.** Under Google Auth Platform, set up the consent screen as **External** and add your Gmail address as a test user. Google expires refresh tokens after 7 days while an app is in *Testing*. To avoid signing in weekly, set the publishing status to **In production**. You're its only user, so no verification is needed, but sign-in shows an "unverified app" warning (Advanced → continue).
4. **Client.** Create an OAuth client ID of type **Desktop app**, and put its ID and secret in `.env` as `GMAIL_CLIENT_ID` and `GMAIL_CLIENT_SECRET`.
5. **Sign in.** Run `pnpm run pipeline gmail-auth`, open the link it prints, and allow read-only access. Put the refresh token it prints in `.env` as `GMAIL_REFRESH_TOKEN`.
6. **Actions.** Add `GMAIL_CLIENT_ID`, `GMAIL_CLIENT_SECRET`, and `GMAIL_REFRESH_TOKEN` as repository secrets (and `GMAIL_ALERTS_LABEL` as a repository *variable* if you renamed the label).
7. **Check.** `pnpm run pipeline check-gmail --days 30` lists the label's emails, which site each is from, and what its parser finds. `--save private/alert-samples` also saves each email there for building parsers (`private/` is git-ignored; the command refuses folders that aren't).

## How filtering works

All rules are YAML: [`config/filters.yaml`](config.example/filters.yaml) and [`config/tracks.yaml`](config.example/tracks.yaml). In order:

0. **Company:** drop companies listed in `exclude.companies`, from every source. The list ships empty; the example file carries one person's list, commented out (defense and military employers, with dual-use companies as a second group), for you to uncomment or replace. `check-watchlist` flags any watchlist entry the list blocks.
0b. **Location (US only):** drop a posting when none of its locations reads as US (a state code like "Austin, TX", a state name, "USA", "Remote in USA", NYC/SF/LA, "worldwide") and at least one names another country, region, or foreign city ("London, UK", "Remote in Canada", "EMEA", "Bengaluru"). US is checked first, so "Paris, TX" and "REMOTE (US/Canada)" stay. Locations that say nothing either way ("Remote", "ONSITE", none) keep the posting. On 2026-10-21 this would have removed 255 of 1,167 included postings, mostly UK and Canada.
1. **Age:** drop postings older than `max_age_days` (45), except for sources listed in `max_age_exempt_sources` (see the caveat below).
2. **Track:** the title must hit at least one track's keywords. Simplify's curated category counts too. Most hits wins, the runner-up is the secondary track, and watchlist `tracks` break ties.
3. **Internships** (`intern`, `co-op`, `summer 2026`, …) go to a separate `internship` status, shown or hidden by `seeking` in [`config/profile.yaml`](config.example/profile.yaml) (`full_time`, `internship`, or `both`).
4. **Seniority:** exclude titles with senior / sr. / staff / principal / lead / manager / director / head of.
5. **Experience:** exclude descriptions asking for ≥ 3 years ("3+ years …", "5-7 years of … experience", "8 years in …", "3–6 yrs"). Numbers above 20 are ignored, so "for over 60 years, we…" doesn't match.
6. **Early-career signal:** keep only if the title or description says new grad / early career / entry level / 2027 / junior / etc. Two groups skip this check: Simplify listings, because the list is already curated for new grads, and watchlist companies with `size: startup` (set by `include.not_required_for_sizes`). Startups rarely write "new grad", so an unlevelled "Software Engineer" at a startup counts if it passed steps 4–5. Companies named in `include.not_required_for_companies` skip it too, from any source and without a Startup badge: larger employers whose titles carry no level or use their own ladder (Quantinuum, IonQ, PsiQuantum).

**Flags** (shown as badges, never excluding): PhD, Citizenship, Clearance. **Crossover** = title hits both quantum and hardware, or a crossover keyword appears (quantum control, cryo-CMOS, quantum software, …). Watchlist startups get a **Startup** badge. Workday links show a **Manual (Workday)** badge. An apply link that goes to a general careers page or a homepage rather than the job (common in Hacker News posts) gets a **Careers page** badge, and a Hacker News post with no link at all gets **No apply link**.

Small differences from the brief's keyword list:
- `associate` and `engineer i` are matched in **titles only**, because in descriptions they mostly hit "associate's degree" and "engineer in…". `engineer 1` and `recent graduate` were added.
- `staff` doesn't match "Member of Technical Staff", the standard junior-friendly title at AI startups (it's now a software/data keyword).
- Level II/III/IV titles ("Software Engineer II") are excluded.
- A bare season tag like "(Summer 2027)" counts as an internship. Astranis uses it for 12-week "Associate" programs. "(Summer 2027 start)" doesn't count.

### Caveat: the 45-day age rule hides evergreen new-grad postings

Company ATS boards only list *open* roles but report the *original* creation date. Many of the best new-grad postings are evergreen. SpaceX's "New Graduate Engineer, Electrical – '26/'27" postings date from August, for example. With the default config, the 42-company watchlist yields **62** included postings (47 from startups). Adding `[greenhouse, lever, ashby]` to `max_age_exempt_sources` yields **170** (131 from startups), almost all genuine early-career roles. Every fetch re-evaluates every posting, so changing this later surfaces those roles in the next digest.

## Dedupe and "new since last run"

- A posting's `id` is `sha256(company + title + location)`, as specified. Postings are also matched across sources by **normalized apply URL** (tracking params like `utm_*` / `ref` stripped), because Simplify and Greenhouse format locations differently. One role is one row in `postings`, and `posting_sources` keeps every source it came from.
- The digest includes included postings whose `digested_at` is empty, then sets it. If email is configured and sending fails, nothing is marked, so the next run retries.
- The same company and title in several locations (separate ids) is collapsed into one digest line listing all locations.
- **Closed roles.** After each fetch, a posting that no source lists anymore gets `closed_at` set, and it's left out of the digest, label batches, backfill, and pay lookups. It's closed only when every source it came from fetched successfully in that run: a board or listing that errored, or came back empty, closes nothing. If it reappears, it reopens. Hacker News postings close when their thread leaves the `months` window. On 2026-10-23 the first run closed 187 included postings, mostly roles Simplify had dropped. Labels on closed postings still count for training.
- To keep the database small, excluded postings are stored without description or raw payload. The row is only there to record that the posting has been seen.

**The first run digests the whole current backlog.** On 2026-10-18 that was about 1,060 roles, nearly all of them from Simplify (1,102 of 1,121 postings were Simplify-only). Gmail clips emails over ~100 KB, so open the full message or read the Actions job summary for that one. Later digests contain only new postings.

## Scoring

Each `run` scores postings the next digest will show. Settings are in [`config/scoring.yaml`](config.example/scoring.yaml), model names in [`config/models.yaml`](config.example/models.yaml).

1. **Rank.** A local sentence-embedding model (`Xenova/all-MiniLM-L6-v2` via transformers.js; no API key) embeds every unscored posting and every bullet in `profile/experience_bank.yaml`. A posting's similarity to a track is the mean of its 3 closest bullets in that track, and the best track wins. Anthropic has no embeddings API, so the model runs locally; it only decides which postings reach the LLM.
2. **Fill in descriptions.** 87% of postings on the first run came from SimplifyJobs with no description. For the top postings whose apply link is a Greenhouse, Lever, or Ashby job, the description is fetched from that ATS's public API (same rate limits as Phase 1) and saved. Workday and company-site links stay title-only and get a **Title only** badge.
3. **Score.** The top `top_n` (default 30; crossover-flagged postings first) go to the scoring model, which returns `{track, fit, met, missing, red_flags, crossover, one_line_pitch}` as structured output, validated with zod. The bank and instructions form a cached system prompt, and the posting is passed as untrusted data.

**Pay.** Base pay (USD/year) is read from Ashby's and Lever's structured compensation fields, or parsed from the description: "$120,000 to $175,000", "$130-240K + equity", "$1,925 per week", "$45/hr". Non-USD figures, funding rounds ("$125M"), and perks ("$500 per month credit") are skipped, and when a posting lists several ranges (levels, metros) the first wins. A Hacker News post with several roles gives each role its first range. SimplifyJobs states no pay, so most postings show none: on 2026-10-21, 69 of 963 included postings had pay from their source. Pay shows in the digest and label batches and is a ranker feature; there's no minimum-pay filter. Setting `enrich.pay_lookup: true` also looks up every Greenhouse/Lever/Ashby-linked posting (about 240 more, ~4 minutes the first time), not just the top 30, so pay is known regardless of rank. It's off until `ANTHROPIC_API_KEY` is set up, though it makes no LLM calls itself.

**Caching.** Scores are keyed by posting id + a hash of the bank's parsed content, so an unchanged pair is never re-scored. Editing comments or formatting in the bank doesn't invalidate scores; changing its content does, and new postings are then scored against the new bank.

**Budget.** Every call's tokens and cost are logged in `llm_usage`, and the run's totals go into `runs.counts`. Prices are in `scoring.yaml`, and scoring refuses to call a model with no price there. When the month's spend (UTC calendar month) reaches `budget.monthly_usd` (default $5), scoring stops until the next month and the digest says so. At Haiku 5.5 prices (checked 2026-10-20), 30 postings a day costs about a cent.

**Digest.** Scored roles come first in each track, sorted by fit, with a `Fit N` badge and a one-line "met / missing" summary. Pay, when known, follows the location. Unscored roles follow, sorted by similarity. A scored role is filed under the scorer's track and crossover verdict.

**Learned ranker (optional).** A model trained on your own apply / maybe / no labels can replace similarity as the step that picks the top 30. You write it in Python ([ranker/README.md](ranker/README.md)); it's exported to ONNX and run from Node, so the daily run needs no Python. It's off until you enable it in `scoring.yaml`, and the pipeline falls back to similarity if the model can't load.

**Backfill.** The 1,069 postings from the first run were digested before scoring existed. `pnpm run pipeline score --backfill 100` scores the 100 most similar of them once. They don't reappear in the digest, so check the scores with SQLite (`SELECT * FROM scores`) or the next tailoring command.

## Adding postings by hand

For roles found somewhere the fetchers don't cover (a company's own site, a Workday portal, LinkedIn, a newsletter), `add` puts the posting in your local database so it can be scored, shortlisted, and tailored like any other.

```sh
# A Greenhouse, Lever, or Ashby job link: title, location, and description come from the board's public API.
pnpm run pipeline add https://jobs.lever.co/acme/6f1c…-…/apply --company "Acme Robotics" --shortlist

# Anything else: paste the posting into a file (or pipe it in with --file -).
pnpm run pipeline add --file posting.txt
```

A pasted file is a few header lines, a blank line, then the description copied from the page:

```
Company: Acme Robotics
Title: Electrical Engineer, Early Career
URL: https://acme.example/careers/ee-123
Location: Boston, MA; Remote        # optional; several separated by ;
Posted: 2026-10-30                   # optional

We build robots. ... (the posting text, as copied)
```

What happens:

- The filters classify it (track, crossover, PhD/citizenship/clearance flags, pay from the text) but never exclude it: you chose it. If they would have (a senior title, a non-US location), `add` says so and keeps it. A title matching no track needs `--track`.
- Greenhouse states the company name; Lever and Ashby don't, so pass `--company` or the board slug is used ("acme-robotics" → "Acme Robotics").
- It's scored right away against the experience bank (`ANTHROPIC_API_KEY` and the embedding model, like `score`; the usual monthly budget applies). `--no-score` skips this.
- It's stored with source `manual` and marked digested, so it never appears in a digest. If a fetch had already stored the same apply link, the two merge into one row.
- Manual postings live only in your local database. A fetch run never closes them, and `pnpm run pull-state` carries them (with their scores and statuses) into the downloaded database, so they survive a pull.

Then `shortlist` and `tailor` work as below (`--shortlist` does the first step for you).

## Tailoring

Run locally; it never runs in GitHub Actions, and its output stays out of git (`out/` is ignored).

```sh
pnpm run pull-state                                    # latest postings and scores
pnpm run pipeline shortlist https://boards.greenhouse.io/acme/jobs/123
pnpm run pipeline tailor                               # every shortlisted posting
```

**Setup.** `tailor` needs `ANTHROPIC_API_KEY` and your contact details in `.env` (`CONTACT_NAME` is required; `CONTACT_ADDRESS`, `CONTACT_PHONE`, `CONTACT_EMAIL`, `CONTACT_LINKEDIN`, `CONTACT_WEBSITE` are optional and appear in that order). Contact details are read at render time and never stored in the bank or the repo. PDFs need a LaTeX install with `pdflatex` (TinyTeX or MacTeX); without one, set `latex_engine: null` in [`config/tailoring.yaml`](config.example/tailoring.yaml) to get the `.tex` files only.

**What it does.** For one posting, it picks the track (`--track`, else the posting's score, else the filter's), fetches a missing description from a Greenhouse, Lever, or Ashby apply link, and asks the tailoring model (`models.yaml`; default Opus 5.5) to choose entries, bullets, coursework, and skills from `profile/experience_bank.yaml` and rephrase the bullets for this posting. It writes:

| File | |
|---|---|
| `resume.tex`, `resume.pdf` | One page ([`profile/templates/resume.tex`](profile.example/templates/resume.tex)) |
| `cover_letter.tex`, `cover_letter.pdf`, `cover_letter.md` | A draft; the `.md` is the same text for editing |
| `screening_answers.md` | Answers to the questions in `tailoring.yaml`, each with the bank ids it draws on. Questions the bank can't answer are left for you |
| `packet.json` | The model's output after verification, with the bank hash, the model, and a hash of each `.tex` as generated (so a hand edit shows in the app) |

Then the posting's status becomes `packet_ready`, unless you've already moved it further (applied, interview, rejected, offer); re-tailoring never moves a status back, and says so in a note.

**Verification** (required; no packet is written without it). Every resume bullet cites the bank bullet it rephrases, and that bullet must belong to the entry it's listed under. A bullet fails if it adds a number, or a tool or technology, that the cited bullet (with its skills, metrics, and entry header) doesn't contain. Tools are recognized from `technology_terms` in `tailoring.yaml` and by shape (camelCase, ALL-CAPS, or containing `.`, `+`, `#`). An abbreviation listed under `abbreviations` (ML, AI, …) passes when the cited item has its full form ("machine learning"). Coursework and skills must be copied exactly from the bank. Cover-letter paragraphs and screening answers must cite bank ids and are held to the same rule against what they cite (they may also name the company and role). "Co-founder" fails anywhere. Entry headers, dates, GPA, and honors are filled in from the bank, not written by the model. A test runs the check over every bullet in the real bank to make sure your own wording always passes.

**NDA entries** (`nda: true`). Resume bullets are replaced with the bank's text as written, whatever the model wrote. Prose that cites them can't add numbers, tools, or methods beyond that text.

**Retries.** When a check fails, the next attempt (up to `max_attempts`, default 2) is told exactly what failed. The resume is compiled after each passing attempt, in `out/<id>/attempt/` (deleted afterwards) so a run that stops midway leaves an existing packet untouched, and if it runs past one page the next attempt is asked to cut it. A packet that never passes verification isn't written; the failures, followed by the last attempt's text, go to `out/<id>/verification-failed.txt`, and the last attempt itself goes to `draft-failed.json`, which the app's packet editor can open for repair. A packet that passes removes both. A verified packet that's still over a page is kept, with a note.

**Structure per track** is in [`profile/templates/tracks.yaml`](profile.example/templates/tracks.yaml): section order and headings (in the example, hardware and quantum lead with projects), what the resume should lead with, and limits on bullets, bullet length, and coursework. The bank has no locations or project dates, so entry lines show none; add `location:` to an education or experience entry, or `dates:` to a project, and the resume picks it up.

**Cost.** Calls are logged in `llm_usage` and count toward the same monthly budget as scoring. At Opus 5.5 prices a packet costs roughly $0.10–0.25 depending on retries. Local runs log usage to your local database; `pull-state` carries those rows into the downloaded one, so the local cap keeps counting tailoring spend across pulls. The Actions run's own cap still sees only its own spend.

**Statuses** live in the `applications` table of your local `pipeline.sqlite`. `pnpm run pull-state` copies them, any postings added by hand, and your local LLM usage rows into the downloaded database before replacing yours (newer status wins), so they survive a pull.

## Local app

A browser UI for the pipeline, run on your own computer (design and milestones in [docs/app-design.md](docs/app-design.md)):

- **Rankings** lists every open posting the filters kept, plus postings you added by hand. Scored postings come first, by fit, then unscored ones by posted date. Click a row for the score notes, sources, and description. A posting keeps its newest score even after you edit the bank; such scores get a ◷ mark, and a notice counts them. "Scored only" hides unscored postings, and "Show closed" adds postings no source lists anymore. There's no score button: `pnpm run pipeline score --backfill N` scores more. Each row has a status menu (also in the opened row) that sets any status, like editing the database; `shortlist` in the CLI still refuses to move a status backwards.
- **Add posting** does what `pipeline add` does, from a job link or a pasted posting, with the track, shortlist, and score options. It shows this month's LLM spend first. The add runs as `pipeline add --json` in the background, one job at a time; its log streams to the page, and the page picks it up again if you reload. The header shows a job while it runs.
- **Board** has a column per status from shortlisted to rejected (closed postings included), with a status menu on each card.
- **Label** shows the ranker's label batches one posting at a time, with its description as the source supplied it. Keys `a` / `m` / `n` / `s` set apply / maybe / no / skip and move to the next unlabeled posting, `⌫` clears, and `←` / `→` move. Each label is written straight into the batch file in `profile/labels/`, changing only that entry's `label:` line, and a label that disagrees with the same posting's label in another batch is refused. The app never commits or pushes: a banner says when label files aren't committed or commits on `main` aren't pushed, since the daily run reads labels from GitHub. Opening the page runs `git fetch origin main` (at most every five minutes; Pull state also does), so the banner also says when GitHub has commits you don't, such as a new batch, and to `git pull --rebase` before pushing. The fetch updates `origin/main` only; it never merges.
- **Bank** edits `profile/experience_bank.yaml` as a form: education, experience, projects (with their bullets, skills, and metrics), and skill groups. Entries and bullets can be added, reordered, and deleted. Ids can't be edited; a new entry's id is its prefix plus a slug you type, and a new bullet gets its entry's next number, never one a packet in `out/` still cites. Deleting asks first and names any packets citing it. Nothing is written until **Save**, which is refused while anything fails the pipeline's own bank checks (shown at the field), and refused if the file changed on disk since the form loaded (a notice offers Reload). A save edits the file in place, so comments, quoting, and key order stay, and each entry's or bullet's comment moves with it. Before saving, the page says what follows: cached scores go stale, and, only when bullet text, skills, titles, or tracks change, the learned ranker is off until retrained. Each bullet is also run through the tailoring check against its own text; a flag there means `config/tailoring.yaml`'s term lists need a fix (and `pnpm test` fails until then), so it warns without blocking. Turning on **Under NDA** shows what that means for the entry's bullets. The editor has no AI features, and no other page offers to add anything to the bank. The not-pushed banner covers the bank file too.
- **Packets** (`/packet/<id>`, from a board card or an opened Rankings row) edit a posting's packet as forms instead of LaTeX:
  - **Resume:** bullets show their bank source and can be reworded, reordered, removed, or swapped for another bullet of the same entry. Coursework and skills are picked from the bank's lists. NDA bullets are locked to the bank text.
  - **Cover letter and screening answers:** each paragraph and answer has its own text box, with the bank ids it cites.
  - **Checks:** every change runs the same verification as `tailor`, and problems show where they are. A claim the bank doesn't support blocks saving; to use one, add it to the bank first. Layout problems (too many words, too many bullets) can be saved; the packet then gets a warning badge.
  - **Preview:** about a second after you stop typing, both PDFs recompile into `out/<id>/preview/`, never over the saved files.
  - **Save:** writes `packet.json`, the `.tex` and `.md` files, and the PDFs only if both compile. The posting becomes packet ready unless it's further along. Saving a failed draft writes it as the packet.
  - **Changed elsewhere:** a save is refused if the packet's files changed on disk since the page loaded.
  - **LaTeX:** the "LaTeX, not checked" switch opens `resume.tex` or `cover_letter.tex` in a code editor, with the same preview, for layout fixes the form can't make, like trimming a line to fit one page. Nothing typed there is checked against the bank. Saving compiles first and writes only that `.tex` and its PDF; `packet.json` and the status stay as they were.
  - **Hand edits:** a `.tex` that differs from what the packet renders, whether changed in the LaTeX editor or anywhere else, is flagged "Hand-edited, not verified" on the page and its board card. Saving from the form asks first, since it renders the `.tex` again; saving LaTeX that matches the render again clears the flag. Packets from before the hashes are compared by rendering them again, so an older packet may be flagged even when it wasn't edited.
  - **Keys:** `⌘S` saves and `⌘↵` previews, in the form and the LaTeX editor (`⌘S` saves on the Bank page too).
  - **Tailor:** the button runs `tailor <id> --json` in the background, asks before replacing an existing packet, and spends from the monthly budget.
  - **Applying:** the page links to the posting; you apply yourself.
- **Health** has the **Pull state** button, this month's LLM spend, whether the last score run used the learned ranker (or fell back to similarity, and why), the last 20 runs with their errors, and whether the config, templates, and experience bank load. The server reloads those files when you edit them.

The app reads `pipeline.sqlite` (or `PIPELINE_DB_PATH`) and keeps it open, so it holds a lock file beside it (`pipeline.sqlite.app-lock`, git-ignored, with its pid and start time). While the app runs, `pnpm run pull-state` in a terminal refuses and points you to the Pull state button; a lock left by a crash is ignored. The button closes the app's connection, runs the same script, and reopens the new file. It refuses if another process still has the database open, such as a CLI command in another terminal. The lock covers only the app: don't run `pull-state` from a terminal while a CLI command like `score --backfill` is running.

```sh
pnpm run app:build   # build the UI once (again after UI changes)
pnpm run app         # serve it at http://localhost:4319
pnpm run app:dev     # or: work on the UI with hot reload at http://localhost:5173 (starts the API server too)
```

The server listens on 127.0.0.1 only, answers only to `localhost:4319` / `127.0.0.1:4319`, and refuses writes from any other site.

## GitHub Actions

[`.github/workflows/daily.yml`](.github/workflows/daily.yml) runs daily at 12:00 UTC and on manual dispatch. [`ci.yml`](.github/workflows/ci.yml) runs typecheck and tests on push and PR.

**State persistence.** Runners are ephemeral, so the workflow restores `pipeline.sqlite` from an orphan branch named `state`, runs, and force-pushes a single fresh commit containing only that file. The force-push stops a ~15 MB binary from piling up in history. The state branch holds only public posting data, scores, and token-usage logs: no PII, no generated materials, no email addresses. To move to a hosted DB later, replace `src/db/` only.

**Secrets to add** (Settings → Secrets and variables → Actions): `ANTHROPIC_API_KEY`, `DIGEST_TO_EMAIL`, `DIGEST_FROM_EMAIL`, `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS`. For Gmail, use `smtp.gmail.com`, port `465`, and an [app password](https://support.google.com/accounts/answer/185833). The workflow needs `contents: write` (already declared) to push the state branch. The embedding model is cached between runs with `actions/cache`.

## Extending the watchlist

The watchlist is grouped by `size`: **startup** (roughly under 500 people), **growth**, and **large**. The example list, verified on 2026-10-18, has 22 startups (quantum: Rigetti, Atom Computing, Riverlane; hardware/space: Northwood Space, Astranis, Etched, Lumafield; software/data: Supabase, Replit, Modal, PostHog, Cursor, Tailscale, and others), 14 growth-stage companies, and 6 large ones. Sizes are approximate; adjust them if a company has grown.

Add entries to [`config/watchlist.yaml`](config.example/watchlist.yaml) and set `size` (startups benefit most from being on the watchlist, since few appear on Simplify), then run `pnpm run pipeline check-watchlist`. Boards that were verified but not enabled are listed at the bottom of the file. To find a company's token, look at its careers page links: `boards.greenhouse.io/<token>`, `jobs.lever.co/<token>` (or `jobs.eu.lever.co/<token>`, which also needs `region: eu`), or `jobs.ashbyhq.com/<token>`. The token isn't always the company name (QuEra's is `queracomputinginc`). Workday and other account-based portals can't be added. They still reach the digest through Simplify, badged **Manual (Workday)**.

## Layout

```
docs/        pipeline.md: diagrammed overview of the whole pipeline
config/      yours: profile, watchlist, tracks, filters, sources, models, scoring, tailoring (all validated with zod)
profile/     yours: experience_bank.yaml (the source of truth, written only by you); labels/ for the ranker; templates/ for resumes
config.example/, profile.example/   what `init` starts you from, and what the tests run against; the sample bank is fictional
src/sources  greenhouse, lever, ashby, simplify, hackernews, email-alerts (+ Gmail client) → NormalizedPosting
src/filter   pattern compiler + rule evaluation (status, track, flags, crossover)
src/scoring  bank loader, local embeddings, description lookup, LLM scorer, score run
src/tailoring  LLM packet generation, verification against the bank, LaTeX rendering, tailor run
src/ranker   feature vector, label files, batch selection, training export, ONNX model loader
src/server   local app server: Hono routes, Host/Origin checks, file watchers, shared schemas
web/         local app UI: Vite + React
ranker/      Python: data loading, evaluation vs. the similarity baseline, ONNX export, train.py
src/db       SQLite schema/migrations + Store
src/digest   markdown/HTML builder, SMTP sender, Actions job summary
tests/       Vitest; fixtures are trimmed real API responses
```
