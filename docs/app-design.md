# Job Pipeline App — Design Plan

Nov 3, 2026 · Helin Wang

## Summary

Build a local web app: a small TypeScript server on the owner's own computer, opened at `localhost` in a browser. It replaces the CLI and YAML hand-editing for the daily work of adding postings, reviewing rankings, labeling for the ranker, editing the experience bank, and editing application packets.

The app adds a UI, not a second implementation: the server imports the pipeline's existing modules for interactive views, and runs long jobs (tailor, add, pull state) by spawning the existing CLI commands. The daily GitHub Actions run is unchanged. A hosted site and a desktop app were both considered and rejected for now; the app can be wrapped in a desktop shell later without a rewrite.

## Goals and non-goals

Goals:

- Add custom postings from a job link or pasted text.
- Browse and filter ranked postings, and change application status from the list.
- Label postings for the learned ranker with keyboard shortcuts.
- Edit the experience bank in the app, with schema validation and the same self-check the tests run.
- Edit tailored resumes and cover letters in the app, with live verification and PDF preview.
- See the pipeline's health: run errors, LLM budget used this month, application funnel.

Non-goals:

- Hosting the app or making it multi-user.
- Replacing the daily GitHub Actions run, the email digest, or the CLI. The CLI stays, and the app runs its commands for long jobs.
- Any bank content the owner didn't type: no LLM-suggested bullets, and no "add this missing skill" shortcut from a posting (see the bank editor section).
- Phase 4 form-filling. The app may later get a button that starts it, but the design is out of scope here.
- Any guardrail change: no auto-submit, no logged-in scraping, no CAPTCHA handling.

## Options considered

The local web app wins because the pipeline's data and secrets already live on the owner's machine, and it reuses the Node code as is.

| Option | For | Against | Decision |
| --- | --- | --- | --- |
| Hosted website | Reachable from any device | Contact details and packets would leave the machine; needs login and hosting; tailoring is local-only by design; LaTeX on a server | Rejected |
| Desktop app (Electron) | Dock icon, native windows | Native modules (`better-sqlite3`, `onnxruntime-node`) must be rebuilt for Electron's Node; macOS code signing; more build tooling | Deferred; can wrap the local app later |
| Desktop app (Tauri) | Small bundle | Adds Rust plus a bundled Node process to run the existing code | Rejected |
| Local web app | Imports existing modules directly; one language; no hosting; data stays local | Must be started from a terminal; browser tab, not a window | Chosen |

## Architecture

The app adds two parts, a browser UI and a local server; everything below them already exists.

```mermaid
flowchart TB
  subgraph new["New in this plan"]
    UI["Browser UI<br/>React + Vite<br/>views and editors"]
    SRV["Local server<br/>Hono on 127.0.0.1<br/>imports src/ modules<br/>Host + Origin checks"]
  end
  UI <-->|HTTP + SSE| SRV
  SRV -->|spawns for long jobs| CLI["CLI child process<br/>tailor, add, pull-state<br/>(existing commands)"]
  SRV -->|reads| ENV[".env secrets<br/>API key, SMTP, contact details"]
  SRV -->|reads and writes| OUT["out/ packets<br/>packet.json, .tex, .pdf (git-ignored)"]
  SRV -->|reads and writes| DB["pipeline.sqlite<br/>postings, scores, statuses, usage"]
  SRV -->|reads and writes| LBL["profile/labels/<br/>batch YAML, committed to git"]
  SRV -->|reads and writes, owner saves only| BANK["profile/experience_bank.yaml<br/>committed to git"]
  CLI -->|writes| OUT
  CLI -->|writes| DB
  GHA["GitHub Actions, daily<br/>fetch, score, digest (unchanged)"]
  GHA -->|reads from main| BANK
  GHA -->|state branch, via pull-state| DB
  GHA -->|git commits| LBL
```

The daily run still writes the `state` branch, and the app works on the local database that `pull-state` refreshes.

- **Server:** Hono (with `@hono/node-server`) in `src/server/`, started with `pnpm run app`, which serves the built UI. It loads `.env` once and opens `Store` on `pipeline.sqlite` (already in WAL mode, so CLI commands, the app's own child processes included, can write alongside it; `pull-state` is the exception, see Pipeline health). Two writers rarely collide, and when they do, better-sqlite3's default busy timeout (5 seconds) makes the second wait rather than fail; nothing in the plan holds a write transaction that long. It watches `config/*.yaml`, `profile/templates/`, and `profile/experience_bank.yaml` and reloads each on change, so live verification, the bullet picker, and the bank form always see the files on disk, including edits made in another editor. A reload that fails validation keeps the previous version and shows the error in the health view.
- **Two kinds of work.** Interactive work runs in the server: reads, status changes, label writes, bank saves, live verification, and preview compiles. Long jobs run as CLI child processes (see Jobs). Nothing slow runs on the server's own thread: `compileLatex` uses `spawnSync`, which would freeze every route, the SSE log included, for a second or more, so previews use an async variant (`compileLatexAsync`, same arguments, built on `spawn`) added beside it.
- **Jobs:** tailor, add, and pull state are spawned as child processes, one at a time: `tsx src/cli.ts tailor <id> --json`, `tsx src/cli.ts add <link> --json` (pasted text goes to `add --file - --json` on stdin), and `pnpm run pull-state`. With `--json`, a command sends its progress lines to stderr and prints one JSON summary on stdout, which the server validates with zod. Running the CLI rather than calling its internals has four effects:
  - Tailor's PDF compiles and add's local embedding never block the server, without a worker thread or an async `runTailor`.
  - Each job loads config and the bank fresh, so nothing in the server can hand a job a stale copy.
  - The app and the CLI run the same tested code path, with no orchestration duplicated in the server.
  - A crash in LaTeX or onnx ends the job, not the server; the job reports the exit code and the tail of stderr.

  The cost is one to two seconds of `tsx` start-up per job, plus loading the embedding model (already cached on disk) for each add. Both are small next to an LLM call. A job outlives the browser tab: its log lines are kept in memory, the SSE route replays them from a client-supplied offset on reconnect, and `GET /api/job` reports the running job so every view can disable the Tailor, Add, and Pull state buttons while one runs.
- **Frontend:** Vite + React + TypeScript in `web/`, using TanStack Query for data, a plain sortable table for rankings (TanStack Table only if the plain one proves too limited), CodeMirror for the LaTeX editor, and the browser's built-in PDF viewer for previews. `pnpm run app:dev` runs the Vite dev server with a proxy to the API; the frontend has its own `tsconfig.json` (DOM lib, JSX), and `pnpm typecheck` runs `tsc` on the root project and on `web/`, so both are covered without mixing Node and browser types. `app:dev` starts the API server itself (with `tsx watch`) and stops it on exit.
- **Shared types:** zod schemas for every route and every job summary in `src/server/schemas.ts`, imported by both sides, matching the repo's "zod for all external data" rule. That file imports only zod, `src/types.ts`, and Node-free schema modules, never `src/db/` or anything else Node-only, or Vite would try to bundle `better-sqlite3`. The packet routes need `tailorOutputSchema`, which today sits in `src/tailoring/types.ts` beside file loaders that import `node:fs` and `yaml`, so the pure zod schemas move to `src/tailoring/schemas.ts` (zod and `src/types.ts` only) and `types.ts` re-exports them. A test fails if any module `schemas.ts` reaches imports a `node:` module.
- **Tests:** Vitest for routes against a temporary database and fixture packets, like the existing tests. The job runner is tested with a stub command in place of the CLI; each command's `--json` output has its own CLI test.

## Features

Most features are a UI over functions or commands that already exist; the new code is mainly views and API routes.

| Feature | Reuses | New work |
| --- | --- | --- |
| Add custom posting | The `add` command (`fetchManualJob`, `parseManualFile`, `addManualPosting`) | A form with a link field or a paste box, track and shortlist options, run as an `add --json` job. Shows the filter reason and the score once ready. The score is an LLM call, so the job goes through the one-job queue and shows the budget first |
| Rankings | `postings`, `scores`, `applications` tables via `Store` | See the rankings section below |
| Status changes | `applications` statuses | Change status from the table or the detail view to any status; duplicates the `shortlist` command, which stays |
| Labeling | `LabelStore` (`src/ranker/labels.ts`), batch YAML in `profile/labels/` | See the labeling section below |
| Tailoring | The `tailor` command (`runTailor`) | A Tailor button running a `tailor --json` job, with its progress streamed as server-sent events through the job log, and the result: packet ready, or the verification failures |
| Experience bank editor | `parseBank`, `bankSchema` (`src/scoring/bank.ts`), `unsupportedClaims` (`src/tailoring/verify.ts`) | See the bank editor section below |
| Packet editor | `verifyOutput`, `renderResume`, `renderCoverLetter`, `compileLatex` | See the packet editor section below |
| Application board | `applications` statuses | Columns for shortlisted, packet ready, applied, interview, offer, rejected |
| Pipeline health | `runs`, `llm_usage`, the `pull-state` script | See the pipeline health section below |

## Rankings

A sortable, filterable table: fit, track, badges, met/missing, pay, posted date. Closed postings are hidden by default, with a toggle to show them (manual postings never close). Row detail shows the description and scoring notes.

**Which score to show.** Scores are keyed by bank hash, and `Store` only looks them up one posting at a time for the current bank (`scoreFor`, `pendingDigest`). A new `rankings()` query lists every open posting with status `included` (manual postings are stored that way whatever the filters say; `excluded` and `internship` postings stay out, as they do in the digest) with its latest score of any bank hash, "latest" meaning newest `scores.created_at`. A score from an earlier bank is kept rather than hidden; otherwise a bank edit would blank the table until the daily run rescores its top N.

**Stale scores.** Any bank edit changes the hash, so after even a one-word fix nearly every score is from an earlier bank. A marker on every row would be noise, so the table shows one header notice ("N of M scores are from an earlier bank, last edited <date>") and a small stale icon in the fit cell.

**Fit only.** The view shows LLM fit, not ranker scores, which count only for the run that computed them.

**Unscored postings.** Only each run's top N get an LLM score, so most open postings have none. Scored rows come first, sorted by fit; unscored rows follow, sorted by posted date, with "not scored" in the fit cell. A "Scored only" toggle (off by default) hides them, and the header shows how many are unscored. The view has no score button: scoring spends budget, and `score --backfill N` remains the way to score more.

## Labeling

One posting at a time, with keys `a` / `m` / `n` / `s` and progress through the batch. Labels are written to the batch YAML in `profile/labels/`, not to SQLite.

**Set-label method.** `LabelStore` can create batches and read labels but has no method to set one label in an existing batch, so one is added: a YAML round-trip edit that keeps the file's comments and snapshot lines (the reader already uses `parseDocument`). It follows the reader's rules: it refuses to relabel an id that already carries a different label in another batch, and never touches id lines.

**Labels stay inside batches.** No labeling from the rankings view. The ranker's training distribution is the daily top picks, and hand-picked labels from the rankings view would skew it toward postings the owner already noticed. The owner writes `train.py` and can revisit this if the model needs more data.

**Commits and pushes.** The app never commits or pushes. The daily workflow writes a new batch only once every batch on `main` is fully labeled, and reads the bank from `main`, so what matters is that the owner pushes. The labeling and bank views show a "not pushed" banner until they do. `git status` alone misses changes that are committed but not pushed, so the banner counts both: uncommitted changes under `profile/labels/` or to `profile/experience_bank.yaml`, and commits on `main` ahead of `origin/main`.

**Seeing the remote.** The daily workflow commits new batches to `main`, and the app can only know that after a fetch. So the server runs `git fetch origin main` (a fetch only; it never merges or touches the working tree) when the labeling or bank view opens, at most once every five minutes, and as part of Pull state. The view requests it with a `POST`, like every other route with a side effect (see Guardrails), and reads the banner with a separate `GET`. When `origin/main` has commits that local `main` lacks, the banner says so, names any new label batches among them, and reminds the owner to pull with rebase before pushing. If the fetch fails (offline, say), the banner says the remote couldn't be checked rather than showing stale counts.

## Pipeline health

The health view shows the last runs and their source errors, the budget used this month against the cap, config reload errors, whether the last scoring run used the learned ranker or fell back to similarity (and why, from that run's `ranker` error), and a Pull state button.

**Pull state and the open database.** `pull-state` replaces `pipeline.sqlite` with `mv`, which a live SQLite handle does not survive: the old `-wal` and `-shm` files stay beside the new file, and SQLite can apply the old WAL to it. So a Pull state job runs in this order:

1. Close the server's `Store`, which checkpoints and removes the WAL if no other connection is open. Requests that need the database get a "pulling state" response until step 4.
2. If `pipeline.sqlite-wal` still exists, another process (a CLI command in another terminal) holds the database: reopen `Store` and refuse the pull, saying so. Otherwise spawn `pnpm run pull-state`, unchanged in what it does.
3. Run `git fetch origin main` for the not-pushed banner (see Labeling).
4. Reopen `Store`. The UI then invalidates every query, since ids and scores may have changed. If the pulled file can't be opened, the job reports it and requests keep getting a 503 that says the reopen failed (not "back in a moment") until the next pull or a restart.

The job runs in its own process group, so stopping the server (which sends SIGTERM to the running job) also stops the script's `git show` and `carry-applications`, and the script removes its half-written `pipeline.sqlite-pull` on the way out. The script also carries the local `llm_usage` rows (matched by content, so an earlier pull's daily-run rows aren't doubled), keeping the monthly cap honest across pulls.

**Lock file.** A pull from the terminal while the app is open would hit the same WAL problem. So while the server has the database open, it holds a lock file, `pipeline.sqlite.app-lock` (its pid and process start time, git-ignored), and the `pull-state` script refuses to run while the lock names a live process with that start time (so a lock left by a crash doesn't block forever, even if the pid has been reused), pointing the owner to the app's Pull state button. The server's own pull passes `PIPELINE_APP_PULL=1`, which lets the script skip the check; the server keeps the lock throughout, so no terminal pull can start in the middle. With the check, the script outgrows a one-line `package.json` entry and moves to `pull-state` (`src/pull-state.ts`), with `pnpm run pull-state` still its entry point.

The lock covers only the app. A CLI command left running in another terminal (a `score --backfill`, say) holds the database too. The app's Pull state catches that through the leftover WAL (step 2), but a terminal pull during it has the same WAL problem it has today; the README notes not to pull while a CLI command runs.

## Experience bank editor

The bank editor is a form over `profile/experience_bank.yaml` that writes the file only when the owner presses Save. The bank stays the owner's source of truth, and the app is just another way for the owner to edit it, alongside editing the YAML directly.

**What it edits.** Education (school, degree, dates, location, GPA, honors, coursework), experience (org, role, dates, location, tracks, NDA flag, bullets), projects (name, dates, tracks, bullets), and skill groups. Each bullet has its text, skills, and metrics. Entries and bullets can be added, reordered, and deleted. The `contact` block is not shown and is always written back as `{}`; contact details stay in `.env`.

**Only the owner's words.** The editor has no LLM features and no shortcuts from other views. The rankings and packet views never offer to add a skill or bullet to the bank, even when a posting lists it as missing. This keeps the CLAUDE.md rule that the bank is never edited to make a job fit: every change starts in this view, typed by the owner.

**Ids.** Ids are shown but not editable, since packets cite them. A new entry's id is `edu-`, `exp-`, or `proj-` plus a slug the owner types once, checked for uniqueness. A new bullet gets the next `<entry-id>-bN` number, and numbers are never reused after a delete, so an old packet can't end up citing a different bullet. The bank keeps no counter, so "next" is one past the highest number found in the bank or cited by any `packet.json` or `draft-failed.json` in `out/`; a deleted bullet nothing cited is the only one whose number can come back, which is harmless. Since `out/` is the only record, deleting a packet from `out/` (or the whole directory) also frees the numbers only it cited; that is harmless too, since nothing is left to misread them. New entry slugs are checked against `out/` citations the same way. Bullets added by hand in the YAML skip this rule; the CLAUDE.md App section notes it so the owner can follow it there too. Deleting an entry or bullet lists the packets in `out/` that cite it first.

**Validation on save.** The server builds the new file text and runs it through `parseBank`, the same schema, duplicate-id, and non-empty checks the pipeline uses. A failing save is refused and the errors are shown next to their fields. Coursework and skills are free text here, since this is where they are defined.

**Self-check.** The test suite runs every real bank bullet through `unsupportedClaims` against its own source, and fails if the owner's own wording would be flagged. The editor runs the same check live on each bullet. A flag means the check is wrong, not the bullet (CLAUDE.md: fix the check, not the bank), so it doesn't block saving. It shows as a warning naming the flagged word, with a pointer to `technology_terms` and the other term lists in `config/tailoring.yaml`, and a note that `pnpm test` will fail until the check is fixed.

**NDA entries.** Turning on `nda` shows a reminder that the entry's bullet text is used verbatim everywhere, with no added methods, metrics, or results. The editor does not judge what the NDA covers; the owner does.

**Comments and formatting.** The file's header comments must survive. Saves go through `parseDocument` and edit the YAML document in place, as the set-label method does for batches, so comments and key order are kept. The `yaml` library doesn't keep every comment with its item, though: the comment above the first item of a list belongs to the list, so it stays at the top when that item is deleted or moved and ends up above a different bullet. The writer handles this by moving each item's leading comment along with it, and by dropping the comment when its item is deleted. The guarantee is: the file's header comment and each entry's or bullet's own comment survive and stay with their item; a deleted item's comment goes with it. The write is atomic: a temporary file, then a rename.

**Edits made outside the app.** The owner may still edit the YAML in an editor. The server's file watcher reloads the bank on change, and an open form with unsaved edits shows a "changed on disk" notice with a Reload button instead of silently replacing what the owner typed. The server also keeps the content hash of the file as the form loaded it, and a save is refused if the file on disk has changed since.

**Saving during a job.** Allowed. A running tailor or add job read the bank when it started, in its own process, and its packet records that bank's hash, so the packet editor's stale-bank warning covers the result.

**What a save changes.** The bank hash is computed from the parsed content, so any content change, but not a comment edit, changes it. Before saving, the view says what follows from that:

- Cached scores become stale. The rankings view counts them in its header notice, and the daily run rescores its top N against the new bank. Nothing rescores on save, to protect the budget; `score --backfill N` remains the CLI way to rescore more.
- The learned ranker may need retraining. Today it refuses any model trained on another bank hash, so even a GPA or date fix would send daily picks back to similarity. Its only bank-dependent inputs are the similarity features, which come from `bankChunks` (experience and project titles, bullet text, skills, and tracks). So the ranker's check changes to a hash of `bankChunks` output (see Prerequisites), and the notice names the ranker only when the save changes that hash: "This changes bullet text the ranker compares against; the ranker is off until you retrain it." The health view shows when the ranker has fallen back.
- Packets built from the old bank get the packet editor's stale-bank warning.
- Live verification and later jobs use the new bank: the watcher reloads it in the server, and each job reads it fresh.

**Getting it to the daily run.** The daily workflow reads the bank from `main`, so a saved change reaches it only after the owner commits and pushes. The app never commits. The "not pushed" banner from the labeling view also covers `profile/experience_bank.yaml`, and the bank view shows it too.

## Packet editor: resumes and cover letters

The editor works on the structured output in `packet.json`, not on the LaTeX, so every edit can be checked against the experience bank. A raw LaTeX editor is kept as an escape hatch.

**Structured editor (primary).** Each packet in `out/<posting-id>/` keeps the model's output in `packet.json` (`output.resume`, `output.cover_letter`, `output.screening_answers`). The editor shows it as forms:

- Resume bullets, each showing the bank entry and bullet id it came from. Bullets can be reworded, reordered, removed, or swapped for another bullet from the same bank entry.
- Coursework and skills, picked from the bank's lists, since they must be copied exactly.
- Cover letter paragraphs and screening answers as text fields, with their cited bank ids.
- NDA bullets shown locked to the bank text.

On each change, the server runs `verifyOutput` and shows any problems next to the bullet or paragraph they belong to. `verifyOutput` returns a normalized copy of the output, with NDA bullets replaced by the bank text; the editor and the renderer always use that copy, never the raw form state. The copy is not filtered: a bullet with an unknown source id or an unsupported claim stays in it, and the renderer prints any bullet under a known entry. Verification is deterministic and cheap, so it runs on every keystroke.

**Two kinds of problem.** Today `verifyOutput` returns problems as plain strings. It changes to return each with a kind and a location (section, entry, bullet or paragraph index), so the editor can place it and the save rule below can tell them apart:

- **Evidence problems:** an unknown or mismatched source id, a number, tool, or technology the cited source doesn't support, a banned pattern, prose that cites nothing, or coursework or skills not copied from the bank. These are the checks behind the CLAUDE.md rule that every claim traces to the bank.
- **Limit problems:** everything else, such as too many words in a bullet, too many bullets, an empty bullet, an entry with no bullets, or an entry or bullet used twice. Layout, not a claim.

Banned patterns are matched today against the whole packet's text joined together, so they have no single location; the check changes to run on each bullet, paragraph, and answer separately, which finds the same matches and can place them.

**Preview.** Compiling is not cheap: pdflatex takes a second or more per document. So the preview recompiles on a debounce (about a second after the last change) or on a Preview button, with `compileLatexAsync`, into a scratch directory under `out/<posting-id>/preview/`, never over the saved files. The PDFs there carry the contact details, like the saved ones; each compile overwrites the directory, a save deletes it, and the server clears any left-over `preview/` directories when it starts (it can't reliably tell when a browser tab closes). Only one compile per posting runs at a time, since two in the same directory would overwrite each other's `.aux` and `.pdf`: a request that arrives while one runs replaces any queued request, so at most one waits and it always has the newest text. The preview shows the PDF beside the form with the page count.

**Saving.** Saving writes `packet.json` and the `.tex` / `.pdf` files. Because the renderer prints whatever bullets the copy holds, an unverified claim would go straight into `resume.pdf`, so:

- A save with any evidence problem is refused, with the problems listed. To use a claim the bank doesn't support, the owner adds it to the bank in the bank editor first, then cites it.
- A save with only limit problems is allowed, since layout is the owner's call; the packet is marked "has warnings" and the board shows the badge on the card.

A save compiles with `compileLatexAsync` through the same one-compile-per-posting queue as the preview, into the scratch directory. Only when both documents compile are `packet.json`, the `.tex`, and the `.pdf` files moved into `out/<posting-id>/`; if LaTeX fails, the save is refused with the tail of the LaTeX log and the saved files stay as they were, so a packet's `packet.json`, `.tex`, and `.pdf` always match.

**Status after a save.** Any save that goes through, with or without warnings, sets the posting to `packet_ready`, through the same rule `runTailor` uses (see Prerequisites): never from a status further along, such as `applied`. Evidence problems can't be saved, so a saved packet's claims all trace to the bank, and the warning badge carries the limit problems. Leaving a warned packet at `shortlisted` would be worse: a bare `pnpm run pipeline tailor` regenerates every shortlisted posting, so it would overwrite the owner's edits and spend budget doing it.

**Re-tailoring overwrites.** `runTailor` writes its files whether or not a packet exists. The Tailor button on a posting that already has a `packet.json` asks first, and says so more firmly when the packet is hand-edited (`texHashes`) or was saved from the editor (`editedAt`). `tailor <id>` from the CLI keeps overwriting without asking, as it does today; a bare `tailor` only picks `shortlisted` postings, so it leaves saved packets alone.

**Failed packets.** `runTailor` writes `packet.json` only when verification passes; a failed run leaves `verification-failed.txt` with the draft as plain text, which the editor can't load. Milestone 7 changes `runTailor` to also write the last failed draft as `draft-failed.json`, with its problems. The name is distinct from `packet.json` so nothing else in the pipeline mistakes a failed draft for a finished packet. The editor opens it for repair, and a save with no evidence problems (the save rule above) writes `packet.json` and removes `draft-failed.json` and `verification-failed.txt`. A successful `runTailor` removes both files too, as it already removes `verification-failed.txt`. A failed re-tailor of a posting that already has a packet leaves both `packet.json` and `draft-failed.json`; the editor opens `packet.json`, the working packet, and offers the failed draft as "last failed attempt", which the owner can open to repair in its place. This is the most useful case for the editor.

**Attempts compile in a scratch directory.** Today `runTailor` writes `resume.tex` and compiles `resume.pdf` into `out/<id>/` during the attempt loop, to check the page count, before the final files are written. If a later attempt then throws (the budget runs out, or the API errors), a re-tailored posting is left with a new `resume.tex` and `resume.pdf` beside the old `packet.json`, and `texHashes` would mark it hand-edited. So the attempt loop compiles in `out/<id>/attempt/`, which it deletes when it finishes, and only the final step writes into `out/<id>/`. This is a CLI bug fix too, and ships with the status fix (see Prerequisites).

**Edits made outside the editor.** A CLI `tailor` run or an editor outside the app may change a packet while it is open. As with the bank, the server keeps the content hashes of `packet.json` and the `.tex` files as it loaded them, and a save is refused if any changed on disk since; the view reloads and shows the newer version.

**Stale bank.** `packet.json` records `bankHash`. The editor compares it with the current bank and warns when they differ, since verification and the bullet picker both assume the packet's bank.

The structured editor shows no contact details. They reach the browser only inside the rendered packet files, the PDFs and the `.tex` that the raw editor opens, all served from `localhost`.

**Raw LaTeX editor (escape hatch).** A CodeMirror editor on `resume.tex` and `cover_letter.tex`, with recompile and preview. Text typed here is never verified, so this is the one way around the evidence check; it is the owner's own typing, and it is never hidden. Once the `.tex` is hand-edited, the packet is marked "hand-edited, not verified" (shown as a badge on the board card and on the posting), and the structured editor warns that saving from it would overwrite the LaTeX edits. Detection doesn't depend on edits going through CodeMirror: every render records the sha256 of each generated `.tex` in `packet.json` (`texHashes`), and on load a file whose hash differs counts as hand-edited, whichever editor changed it. Packets from before this field have no hashes, and the CLI has been telling the owner to trim an over-long resume in `resume.tex`, so they can't be assumed unedited. For them, the server renders `packet.json`'s output again (with the packet's `createdAt` as the cover letter date) and compares; any difference counts as hand-edited. A changed bank or contact detail also makes the render differ, so an old packet can be flagged when it wasn't edited, which errs on the side of not overwriting the owner's work.

## Guardrails, security and privacy

The app keeps every existing guardrail and adds protections against other websites reaching the local server.

- **Local only.** The server binds to `127.0.0.1`, never `0.0.0.0`, and rejects requests whose `Host` header, host and port together, isn't the address it listens on (`localhost:<port>` or `127.0.0.1:<port>`). This blocks DNS-rebinding attacks from pages open in the same browser.
- **No side effects on `GET`.** Every route that changes anything, including the rate-limited `git fetch`, is a `POST`, `PUT`, or `DELETE`, so the write checks below cover it. A cross-site page can send a no-cors `GET` but can't read the response, so `GET` routes only read.
- **Origin check on writes.** Every write request must carry an `Origin` header from an explicit allowlist: the server's own origin and, in development, the Vite dev server's origin (its port differs, so a plain "matches my own origin" check would reject every write in dev). With the Host check, this blocks cross-site forms. In development the Vite proxy is set to `changeOrigin: true`, so it forwards requests with the API server's own `Host`; by default it would pass on `localhost:<vite port>`, and the Host check would reject every request. The `Origin` header still names the Vite origin, which the allowlist covers. A startup token was considered and dropped: for a same-origin UI it adds a copy step without adding protection.
- **Files from `out/` by id, never by path.** Routes that serve or write a packet's files take a posting id, validated against the hex id pattern, and a file name from a fixed list (`packet.json`, `resume.pdf`, ...). No client-supplied path ever reaches the filesystem.
- **No embedding by other sites.** The Origin check guards writes, not reads, so file routes also send `Cross-Origin-Resource-Policy: same-origin` and `Content-Security-Policy: frame-ancestors 'self'`. Another page can't frame or embed a resume PDF from `localhost`, while the app's own preview frame still works (in development the PDF comes through the Vite proxy, so it is same-origin there too). `X-Frame-Options: DENY` would block that preview, so it isn't used.
- **Secrets stay on the server.** `.env` values (API key, SMTP, `CONTACT_*`, Gmail) are read by the server and passed to job processes through their environment. No route sends them to the browser as values; contact details appear there only inside a packet's rendered `.tex` and PDF, which is what those files are for.
- **No new personal data in git.** Packets stay in `out/` (git-ignored). Any app settings files and the database lock file go in git-ignored paths.
- **One job at a time.** Tailoring and scoring calls (including the add form's immediate score) share the $5/month budget; the server runs one job at a time and shows the budget before starting. The queue covers only jobs the app starts: a CLI `tailor` or `add` in another terminal still shares the monthly cap through `llm_usage`, but neither side sees the other's in-flight spend, so a tight month can overshoot by one job. The on-disk hash checks keep such a run from being overwritten by an open editor. Acceptable for a single owner.
- **Evidence rule.** Generated material still passes `verifyOutput`. A structured edit that fails an evidence check can't be saved; one that only breaks a length limit is saved and flagged. Raw LaTeX edits are unverified and flagged "hand-edited" (see the packet editor section). The app writes `experience_bank.yaml` only from the bank editor's Save, with content the owner typed; no LLM output and no posting-driven shortcut ever reaches it.
- **No auto-submit.** Apply links open the posting in a new tab; the owner applies.

## Prerequisites and decisions

Six changes to existing code come first; the decisions that were open are settled below.

**Status never moves backwards.** `setApplicationStatus` is a plain upsert. `shortlist` and `add --shortlist` already refuse to change a status past `new` or `skipped`, but `tailor <id>` accepts a posting in any status and `runTailor` then sets `packet_ready` unconditionally, so re-tailoring a posting marked `applied` resets it today, without the app. A Store method sets `packet_ready` only from no status yet (no `applications` row), `new`, `skipped`, `shortlisted`, or `packet_ready`, and otherwise leaves the status alone and says so; `runTailor` and the packet editor both use it. This is a CLI bug fix, so it ships, with the scratch-directory fix below, as its own PR before milestone 1. Explicit status changes from the app's table stay free to set any status.

**Tailor attempts in a scratch directory.** The attempt loop compiles in `out/<id>/attempt/`, so a run that throws midway leaves an existing packet untouched (see the packet editor section). Also a CLI bug fix, in the same PR as the status fix.

**Ranker keyed on the bank's chunks.** The ranker model's metadata records a hash of `bankChunks` output instead of the whole bank's hash, and `loadOnnxRanker` compares that, so bank edits that don't touch the similarity features (education, the skill groups, dates, locations, metrics, NDA flags) no longer turn the ranker off. This is harness code, not `train.py`; the exported metadata changes, so the current model needs one retrain after it lands, and the CLAUDE.md ranker paragraph is updated in the same PR. Needed by milestone 6.

**Problem kinds in `verifyOutput`.** Each problem gets a kind (evidence or limit) and a location, and banned patterns are checked per piece of text, as described in the packet editor section. The CLI's output and `runTailor`'s retry feedback keep using the message text, so they don't change. Needed by milestone 7.

**`--json` on `add` and `tailor`.** With the flag, progress lines go to stderr and stdout carries one JSON summary: the `AddOutcome` plus the score for `add`, the `TailorSummary` for `tailor`. Output without the flag is unchanged. The summary schemas live in `src/server/schemas.ts`.

**Node-free tailoring schemas.** The pure zod schemas move out of `src/tailoring/types.ts` into `src/tailoring/schemas.ts`, re-exported from `types.ts` so existing imports keep working (see Architecture).

An earlier draft moved the `add`, `shortlist`, and `tailor` orchestration out of `src/cli.ts` so the server could call it. With jobs run as CLI processes, the server doesn't need it, so that refactor is dropped from this plan; it can still be done later for readability.

**Also needed:**

- An "App" section in `CLAUDE.md` (stack, layout, local-only rule, jobs run as CLI processes), added with the first app PR. With the bank editor PR it also states that the app writes the bank only on the owner's Save and that bullet numbers are never reused (see the bank editor section), and the bank file's header comment ("Only the owner edits this file") stays as is, since the app is the owner's tool.
- New dependencies: `hono`, `@hono/node-server`, `vite`, `react`, `react-dom`, `@tanstack/react-query`, CodeMirror; scripts `app`, `app:dev`, `app:build`; a frontend `tsconfig.json` (see Architecture).
- The job runner: child-process spawn, log with offset replay, `GET /api/job` (see Architecture).
- File watchers for config, templates, and the bank (see Architecture).
- `compileLatexAsync` beside `compileLatex`, for previews (see Architecture).
- A `rankings()` query on `Store` (see Rankings).
- A set-label method on `LabelStore`, and the `git fetch` for the not-pushed banner (see Labeling).
- `pull-state` (`src/pull-state.ts`) with the lock check (pid and start time), the `pipeline.sqlite.app-lock` file and its `.gitignore` entry, and the close-and-reopen of `Store` around a pull with the leftover-WAL check (see Pipeline health).
- A YAML round-trip writer for the bank that keeps comments, with an atomic write and the on-disk hash check (see the bank editor section).
- Packet metadata in `packet.json`: "has warnings", `editedAt` (set by an editor save, for the re-tailor prompt), and `texHashes` for detecting hand edits (written by `runTailor` too).
- `draft-failed.json` from `runTailor` for the last failed draft (see the packet editor section).

**Decisions:**

- **Labeling stays inside batches** (see Labeling).
- **Ranker keyed on the bank's chunks** (owner's choice, 2026-11-04; see Prerequisites), so only edits to bullet text, skills, titles, or tracks require a retrain.
- **Long jobs run as CLI processes** (see Architecture), chosen over in-process calls with a worker thread and an async `runTailor`.
- **React.** It matches the owner's React Native work, and nothing in the plan depends on the choice.

Milestones 1 and 2 are read-only by design, so the app can be tried before it can change anything.

## Milestones

Eight milestones, each one or more small PRs that end with `pnpm test` and `pnpm typecheck` passing and the README updated. The status fix and the tailor scratch directory (see Prerequisites) land first, in one PR.

1. **Server skeleton.** Move the tailoring zod schemas into `src/tailoring/schemas.ts`; add the server with the Host and Origin allowlist checks (and the dev proxy's `changeOrigin`), the config, template, and bank watchers, the Node-free shared schemas with their no-`node:`-imports test, and the frontend tsconfig and scripts; a first page showing whether each watched file loaded. The server opens the database from milestone 2, the first view that needs it.
2. **Rankings view.** The `rankings()` query and the rankings view with posting details, the stale-score notice, unscored rows and the "Scored only" toggle, and the closed-postings toggle. The server opens `Store` here. As built: `GET /api/rankings` and `GET /api/postings/:id` (the description and sources, fetched when a row opens); the score schema moved to the Node-free `src/scoring/schemas.ts` and the status list to `src/types.ts`, so the UI can share them; the notice's "last edited" is the bank file's modified time.
3. **Jobs and status changes.** The child-process job runner with log replay and `GET /api/job`; `--json` on `add`; the add-posting form; status changes from the table and detail view. As built: `POST /api/jobs/add`, `GET /api/job/:id/log` (SSE; a reconnect resumes from `Last-Event-ID`), `GET /api/budget`, and `PUT /api/postings/:id/status`; the runner starts `node_modules/.bin/tsx src/cli.ts`, keeps only the newest job, and stops a running one when the server shuts down. `add --json` sends everything but the summary to stderr by pointing `console.log` there.
4. **Board and health.** The application board; the pipeline health view with the ranker status; the Pull state job closing and reopening the database, with the leftover-WAL check, and invalidating the UI's queries; the database lock file and `pull-state` (`src/pull-state.ts`) with its lock check, which land here rather than in milestone 1 because the script's refusal points the owner to the Pull state button. Until then, the README says to stop the app before pulling from the terminal. As built: `GET /api/board`, `GET /api/pipeline` (the last 20 runs, and the ranker's use from the newest score run's `rankedByModel` count or `ranker` error), and `POST /api/jobs/pull`; the server's connection sits in a `Db` holder (`src/server/db.ts`) that routes reach through, so they answer 503 while a pull has it closed; the lock's start time is `ps -o lstart=` output, compared the same way by the script; the server takes the lock before opening the database and exits if another live app holds it; the script honors `PIPELINE_DB_PATH`; the Files page became part of a Health page.
5. **Labeling.** The set-label method on `LabelStore`, the batch labeling view, and the "not pushed" banner (uncommitted plus unpushed, with the rate-limited `git fetch`, which also joins the Pull state job as its step 3). As built: `LabelStore.setLabel` splices only the text from the `label` key to the end of its value (found by the parsed document's ranges), so everything else in the file, an end-of-line comment included, is byte-for-byte unchanged, and replaces the file by a rename; `LabelStore.batch` reads one batch for the view. Routes: `GET /api/labels`, `GET /api/labels/:file` (entries with their snapshots from `postings.jsonl`), `PUT /api/labels/:file/:id` (409 on a conflict with another batch; null clears), `POST /api/git/fetch` (answers with the status), and `GET /api/git/status`. `GitRemote` (`src/server/git.ts`) runs git asynchronously with `GIT_TERMINAL_PROMPT=0`; "not pushed" compares `main` with `origin/main` whatever branch is checked out, and new batches are files the remote added under the labels directory since the merge base. Pull state starts the fetch after reopening the database rather than as a step inside the job. The banner covers `profile/labels/` only; milestone 6 adds the bank file.
6. **Experience bank editor.** The ranker keyed on the chunks hash (see Prerequisites); the round-trip writer with comment preservation, atomic write, and on-disk hash check; the bank form with id rules, `parseBank` validation, the live self-check, NDA reminder, the changed-on-disk notice, and the save-consequences notice; the banner extended to the bank file; the CLAUDE.md App section note. Tests cover comments surviving a save and staying with their items when bullets are reordered or deleted (the first bullet included), a refused invalid save, a refused save after an outside edit, and bullet numbers never reused, including a deleted bullet that a packet in `out/` still cites. As built: `LoadedBank.chunksHash` hashes `bankChunks` text and tracks, sorted, so reordering doesn't count; `meta.json` and `features.json` carry it as `bank_chunks_hash` (`ranker/export.py` updated; no model had been trained yet, so nothing needed retraining). The bank schema moved to the Node-free `src/scoring/bank-schema.ts`. `writeBankText` (`src/scoring/bank-write.ts`) edits the parsed document, matching entries and bullets by id and keeping each unchanged value's node, and prints with `lineWidth: 0`, which reproduces the real bank byte for byte (a test checks this); it keeps keys the schema doesn't know, and doesn't add default-valued fields (`nda: false`, empty lists) the file leaves out, except on new items. The editor's model is `bankEditSchema` (optional fields as "", skill groups as a list, new bullets with a null id). Routes: `GET /api/bank` (the edit, the file's sha256, and which packets cite each id, from every bank-id-shaped string in `packet.json` and `draft-failed.json`), `POST /api/bank/check` (errors with field paths, the self-check, what changes, and new bullet ids; writes nothing), and `PUT /api/bank` (409 when the file's hash differs from the one the form loaded, 400 with the errors when invalid). A bullet deleted and a new one added in the same save don't share a number, since the deleted one is still in the file the save starts from. The form polls `GET /api/bank/hash` (the file's hash alone, no parse or `out/` scan) every 5 seconds for the changed-on-disk notice, fetching the full view only when the hash differs, and checks the draft 400 ms after each change.
7. **Packet editor.** `--json` on `tailor` and the Tailor button with live progress and the overwrite prompt; `draft-failed.json`, its removal on success, and the "last failed attempt" link when a packet also exists; `texHashes` in `packet.json`; problem kinds and locations in `verifyOutput`; id-validated file routes with the embedding headers; `compileLatexAsync`; structured editor on the verified copy with live `verifyOutput`, debounced preview compile into the scratch directory (one per posting, newest request wins, deleted on save and at server start), the save rule (evidence problems refused, limit problems flagged), the on-disk hash check on save, page count, NDA locking, the stale-bank warning, and the status rule on save. Tests cover a refused save with an unsupported claim, and a flagged save over the word limit that still sets `packet_ready`. As built: `Issue` and `IssueAt` (in the Node-free `src/tailoring/schemas.ts`) give each problem its kind and place (entry, bullet, coursework or skills group, cover-letter paragraph, screening answer, or the resume as a whole); the banned-pattern message now names where it matched. `packetSchema` and `failedDraftSchema` describe `packet.json` (which gained `texHashes`, `editedAt`, and `warnings`, the limit problems it was saved with) and `draft-failed.json`. `renderPacket` (`src/tailoring/packet.ts`) renders every file from an output, for `runTailor` and the editor alike; the cover letter is dated with the packet's `createdAt`, so an unedited packet renders identically. Routes: `GET /api/packets` (per posting: packet, failed draft, warnings, hand-edited; the board's badges), `GET /api/packets/:id`, `POST /api/packets/:id/verify`, `POST /api/packets/:id/preview`, `PUT /api/packets/:id` (400 with the evidence problems, 409 when any of `packet.json`, `draft-failed.json`, or the two `.tex` files changed since the page loaded, 422 with LaTeX's error), `GET /api/packets/:id/files/:name`, and `POST /api/jobs/tailor`. A save runs in the compile queue (`CompileQueue` in `src/server/packets.ts`), where a preview never replaces a waiting save, compiles in `preview/`, then moves the `.tex` and `.pdf` files into place and writes the rest. The editor polls the packet every 5 seconds for the changed-on-disk notice. A posting's packet page is `/packet/<id>`, linked from board cards (with "Hand-edited", warning, and "Last re-tailor failed" badges) and the opened row in Rankings. Old packets are compared by rendering them again with today's bank and contact details, so the owner's existing packet shows as hand-edited (its `.tex` was trimmed by hand, too).
8. **Raw LaTeX editor and polish.** The CodeMirror escape hatch with the hand-edited flag from `texHashes` and its badge, plus keyboard shortcuts and empty states. As built: a switch on the packet page between the form ("checked against the bank") and LaTeX ("not checked"), sharing the PDF pane and its Resume / Cover letter tabs; switching mode or file with unsaved text asks first, and so do the app's links and closing the tab while the packet or bank editor has unsaved edits (`useUnsavedGuard`, `web/src/nav.ts`; the browser's Back button doesn't ask). Routes: `GET /api/packets/:id/tex/:doc` (the text and its sha256; `doc` is `resume` or `cover_letter`, from a fixed list), `POST /api/packets/:id/tex/:doc/preview`, and `PUT /api/packets/:id/tex/:doc` (409 when the file's hash differs from the one the editor loaded, 422 with LaTeX's error). Both run in the same compile queue, in `preview/`; a save moves only that `.tex` and its `.pdf` into place (`saveTex`) and leaves `packet.json` and the status alone, so `texHashes` flags the edit, and LaTeX that matches the render again clears it. The reply says which. The page header shows the hand-edited badge too. CodeMirror (with the legacy `stex` mode) loads as its own chunk, only when the LaTeX editor opens. Keys: `⌘S` (Ctrl+S elsewhere) saves and `⌘↵` previews, in both editors, and `⌘S` saves the bank; `useShortcut` (`web/src/keys.ts`) works inside text fields and replaces the browser's own Save. A failed preview compile now keeps the last good preview (or the saved PDF) in the frame and says it didn't compile, in the form too. Empty states: Rankings and the Board say how postings get there, a bank section with no entries says to add one, and a packet page for an id the database doesn't have says so instead of offering Tailor.

After milestone 8, wrapping the app in Electron can be reconsidered if a dock icon is worth the native-module rebuild.
