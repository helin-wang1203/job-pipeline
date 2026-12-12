import "dotenv/config";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadConfig, trackIds, wantedStatuses, type Config } from "./config.js";
import { carryApplications, pullState } from "./pull-state.js";
import { diagnose, formatDiagnosis } from "./setup/doctor.js";
import { formatScan, scan } from "./setup/scan.js";
import { NEXT_STEPS, runInit } from "./setup/init.js";
import { Store, type ApplicationRow } from "./db/store.js";
import { HttpClient } from "./http.js";
import { addManualPosting, checkWatchlist, runDigest, runFetch, type FetchSummary } from "./pipeline.js";
import { loadBank, renderBank, type LoadedBank } from "./scoring/bank.js";
import { localEmbedder } from "./scoring/embed.js";
import { anthropicScorer } from "./scoring/llm.js";
import { runScore, type ScoreSummary } from "./scoring/run.js";
import { autoLabelBatch, exportTraining, labelBatch } from "./ranker/commands.js";
import { LabelStore } from "./ranker/labels.js";
import { checkParity, loadOnnxRanker } from "./ranker/model.js";
import { DescriptionFetcher } from "./scoring/enrich.js";
import { ALERT_PARSERS, parseAlertMessages, readAlertEmails, siteFor } from "./sources/email-alerts.js";
import { gmailCredentialsFromEnv } from "./sources/gmail.js";
import { signInForRefreshToken } from "./sources/gmail-auth.js";
import { MANUAL_SOURCE, fetchManualJob, manualPosting, parseManualFile } from "./sources/manual.js";
import { anthropicTailor } from "./tailoring/llm.js";
import { contactFromEnv } from "./tailoring/render.js";
import { runTailor, type TailorSummary } from "./tailoring/run.js";
import { loadTemplates } from "./tailoring/types.js";
import type { AddSummary, TailorJobSummary } from "./server/schemas.js";

const USAGE = `Usage: pnpm run pipeline <command>

Setup:
  init [--starter <name>]
                         create config/, profile/, and .env from the examples (never overwrites a file);
                         --starter uses a set from starters/ (life-sciences, data-statistics, environmental)
  doctor                 report what's set up and what each missing piece would add (reads only; no network)
  scan [--against <dir>] look through the tracked files for anything from a private copy (contact details,
                         the bank's schools, employers, and wording) before publishing code; reads only
  pull-state             replace the local database with the daily run's (the state branch), keeping
                         your application statuses and hand-added postings; also: pnpm run pull-state

Commands:
  fetch                  pull all sources into SQLite
  score                  rank new postings against the experience bank and LLM-score the top ones
  score --backfill <N>   score the top N unscored postings, including ones already digested
  digest                 build + send digest of new postings
  run                    fetch, score, then digest (what cron calls)
  check-watchlist        report watchlist entries that error or return zero postings

Tailoring (Phase 3; <posting> is an apply link from the digest or a posting id):
  add <job link> [--company <name>] [--track <track>] [--shortlist] [--no-score] [--json]
                         add a posting the fetchers missed, from its Greenhouse, Lever, or Ashby link
  add --file <path> [--track <track>] [--shortlist] [--no-score] [--json]
                         add a pasted posting (header lines, blank line, description; "-" reads stdin)
                         --json: progress goes to stderr, and stdout is one JSON summary (for the app)
  shortlist [<posting>]  mark a posting shortlisted; with no argument, list shortlisted and packet-ready postings
  tailor [<posting>] [--track <track>] [--json]
                         write a resume, cover letter, and screening answers to out/<id>/
                         (no argument: every shortlisted posting; --json needs one posting)

Job-alert emails (Phase 3; see the README for Gmail setup):
  gmail-auth             sign in once and print the refresh token for GMAIL_REFRESH_TOKEN
  check-gmail [--days N] [--save <dir>]
                         list recent emails in the alert label and what each parser finds;
                         --save writes each email to <dir> (must be git-ignored, e.g. private/)

Learned ranker (see ranker/README.md):
  label-batch [--n <N>]  write a YAML file of N postings (default 60) to label in profile/labels/
  export-training        compute features for labeled postings → ranker/data/ for ranker/train.py
  check-ranker           confirm the exported ONNX model matches scikit-learn's scores

Internal:
  carry-applications <from.sqlite> <to.sqlite>
                         copy application statuses between databases (what pull-state does after downloading)`;

function httpFor(config: Config): HttpClient {
  const h = config.sources.http;
  return new HttpClient({
    userAgent: h.user_agent,
    minIntervalMs: h.min_interval_ms,
    maxRetries: h.max_retries,
    timeoutMs: h.timeout_ms,
  });
}

function openStore(): Store {
  return new Store(process.env.PIPELINE_DB_PATH || "pipeline.sqlite");
}

function printFetch(summary: FetchSummary): void {
  console.log(`Fetch run #${summary.runId}:`, summary.counts);
  for (const e of summary.errors) console.error(`  source error — ${e.source} ${e.target}: ${e.message}`);
}

function printScore(summary: ScoreSummary): void {
  console.log(`Score run #${summary.runId}:`, summary.counts);
  for (const e of summary.errors) console.error(`  ${e.source} error — ${e.target}: ${e.message}`);
}

async function score(config: Config, store: Store, bank: LoadedBank, backfill?: number, only?: string[]): Promise<ScoreSummary> {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  return runScore({
    config,
    store,
    http: httpFor(config),
    bank,
    embedder: () => embedderFor(config),
    scorer: apiKey ? anthropicScorer({
          apiKey,
          model: config.models.scoring,
          bankText: renderBank(bank.bank),
          tracks: config.tracks,
          profile: config.profile,
          maxTokens: config.scoring.max_output_tokens,
          effort: config.scoring.effort,
        }) : null,
    ranker: config.scoring.ranker.enabled
      ? () => loadOnnxRanker(config.scoring.ranker.model_dir, { embeddingModel: config.models.embedding, bankChunksHash: bank.chunksHash, tracks: trackIds(config.tracks) })
      : undefined,
    backfill,
    only,
  });
}

/** The --track flag's value, checked against config/tracks.yaml. */
function trackFlagFor(config: Config, flag: string | undefined): string | undefined {
  if (flag && !Object.hasOwn(config.tracks.tracks, flag)) throw new Error(`--track must be one of: ${trackIds(config.tracks).join(", ")}`);
  return flag;
}

function embedderFor(config: Config) {
  return localEmbedder(config.models.embedding, config.scoring.embedding.cache_dir);
}

/** The one posting `ref` names; throws listing the matches if there are several. */
function resolvePosting(store: Store, ref: string): ApplicationRow {
  const found = store.findPostings(ref);
  if (!found.length) throw new Error(`No posting matches ${ref}`);
  if (found.length > 1) {
    const list = found.map((p) => `  ${p.id.slice(0, 12)}  ${p.company} — ${p.title} (${p.locations.join("; ")})`).join("\n");
    throw new Error(`${ref} matches ${found.length} postings; pass one of these ids instead:\n${list}`);
  }
  return found[0]!;
}

function printApplication(p: ApplicationRow): void {
  console.log(`  ${p.id.slice(0, 12)}  ${(p.status ?? "new").padEnd(12)}  ${p.company} — ${p.title}`);
}

function printTailor(s: TailorSummary): void {
  const cost = `$${s.costUsd.toFixed(4)}, ${s.attempts} attempt(s)`;
  if (s.ok) {
    console.log(`✓ Packet ready in ${s.dir}/ (${s.track}; ${cost}${s.pages ? `; resume ${s.pages} page(s)` : ""})`);
  } else {
    console.error(`✗ Verification failed (${cost}); nothing was written except ${s.dir}/verification-failed.txt:`);
    for (const p of s.problems) console.error(`    - ${p}`);
  }
  for (const n of s.notes) console.log(`  note: ${n}`);
  for (const e of s.errors) if (e.source !== "tailor") console.error(`  ${e.source} error — ${e.target}: ${e.message}`);
}

/** The value after `flag`, or undefined if the flag is absent. */
function stringFlag(args: string[], flag: string): string | undefined {
  const i = args.indexOf(flag);
  if (i === -1) return undefined;
  const v = args[i + 1];
  if (!v || v.startsWith("--")) throw new Error(`${flag} needs a value`);
  return v;
}

/** Arguments that aren't flags or flag values. */
function positional(args: string[], flagsWithValues: string[]): string[] {
  return args.filter((a, i) => !a.startsWith("--") && !flagsWithValues.includes(args[i - 1] ?? ""));
}

/** The positive whole number after `flag`, or undefined if the flag is absent. */
function numberFlag(args: string[], flag: string): number | undefined {
  const i = args.indexOf(flag);
  if (i === -1) return undefined;
  const n = Number(args[i + 1]);
  if (!Number.isInteger(n) || n <= 0) throw new Error(`${flag} needs a positive whole number, e.g. ${flag} 100`);
  return n;
}

async function main(argv: string[]): Promise<number> {
  const command = argv[0];
  if (!command || command === "help" || command === "--help") {
    console.log(USAGE);
    return command ? 0 : 1;
  }
  if (command === "init") {
    const { created, kept } = runInit(".", { starter: stringFlag(argv.slice(1), "--starter") });
    for (const f of created) console.log(`created  ${f}`);
    if (kept.length) console.log(`kept     ${kept.length} file${kept.length === 1 ? "" : "s"} that already existed`);
    console.log(`\n${NEXT_STEPS}`);
    return 0;
  }
  if (command === "doctor") {
    const diagnosis = diagnose();
    console.log(formatDiagnosis(diagnosis));
    return diagnosis.working === 0 ? 1 : 0;
  }
  if (command === "scan") {
    const result = scan(".", stringFlag(argv.slice(1), "--against") ?? ".");
    console.log(formatScan(result));
    return result.hits.length || !result.sources.length ? 1 : 0;
  }
  if (command === "pull-state") {
    // Stopped midway (the app shutting down, Ctrl+C): the pull removes its half-written copy and exits 143.
    const stop = new AbortController();
    for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"] as const) process.on(sig, () => stop.abort());
    return pullState({ dbPath: process.env.PIPELINE_DB_PATH || "pipeline.sqlite", appPull: Boolean(process.env.PIPELINE_APP_PULL), signal: stop.signal });
  }
  const configDir = process.env.PIPELINE_CONFIG_DIR ?? "config";
  if (!existsSync(configDir)) throw new Error(`No ${configDir}/ here. Run \`pnpm run pipeline init\` to create your config from the examples.`);
  const config = loadConfig();

  switch (command) {
    case "fetch":
    case "digest":
    case "run": {
      const store = openStore();
      try {
        if (command !== "digest") printFetch(await runFetch({ config, store, http: httpFor(config) }));
        // A broken bank or scoring failure must never block the digest.
        let bank: LoadedBank | null = null;
        if (command !== "fetch") {
          try {
            bank = loadBank(undefined, trackIds(config.tracks));
          } catch (err) {
            console.error(`Skipping scoring: ${err instanceof Error ? err.message : err}`);
          }
        }
        if (command === "run" && bank) {
          try {
            printScore(await score(config, store, bank));
          } catch (err) {
            console.error("Scoring failed; sending the digest unscored.", err);
          }
        }
        // Like scoring, a failed label batch never blocks the digest.
        const notes: string[] = [];
        if (command === "run" && bank && config.scoring.ranker.auto_batch.enabled) {
          try {
            const labels = new LabelStore(config.scoring.ranker.labels_dir);
            const r = await autoLabelBatch({ store, bank, embedder: () => embedderFor(config), labels, statuses: wantedStatuses(config.profile), n: config.scoring.ranker.auto_batch.size });
            if (r.file) {
              console.log(`Wrote label batch ${labels.dir}/${r.file} (${r.count} postings).`);
              notes.push(`New label batch: ${labels.dir}/${r.file} (${r.count} postings). Run git pull to get it.`);
            } else if (r.open.length) {
              console.log(`No new label batch: ${r.open.join(", ")} still has unlabeled entries.`);
            }
          } catch (err) {
            console.error("Label batch failed.", err);
          }
        }
        if (command !== "fetch") await runDigest({ config, store, bankHash: bank?.hash ?? null, notes });
      } finally {
        store.close();
      }
      return 0;
    }
    case "score": {
      const backfill = numberFlag(argv.slice(1), "--backfill");
      const bank = loadBank(undefined, trackIds(config.tracks));
      const store = openStore();
      try {
        const summary = await score(config, store, bank, backfill);
        printScore(summary);
        return summary.errors.length ? 1 : 0;
      } finally {
        store.close();
      }
    }
    case "check-watchlist": {
      const results = await checkWatchlist({ config, http: httpFor(config) });
      for (const r of results) {
        const status = r.error
          ? `ERROR ${r.error}`
          : r.total === 0
            ? "ZERO POSTINGS"
            : r.excludedBy
              ? `EXCLUDED by company filter "${r.excludedBy}" (remove from watchlist)`
              : "ok";
        console.log(
          `${r.ok ? "✓" : "✗"} ${r.name.padEnd(22)} ${r.ats.padEnd(10)} ${r.token.padEnd(20)} ` +
            `${String(r.total).padStart(5)} postings, ${String(r.included).padStart(3)} pass filters  ${status}`,
        );
      }
      return results.every((r) => r.ok) ? 0 : 1;
    }
    case "label-batch": {
      const store = openStore();
      try {
        const labels = new LabelStore(config.scoring.ranker.labels_dir);
        const n = numberFlag(argv.slice(1), "--n") ?? 60;
        const r = await labelBatch({ store, bank: loadBank(undefined, trackIds(config.tracks)), embedder: () => embedderFor(config), labels, statuses: wantedStatuses(config.profile), n });
        if (!r.file) {
          console.log("No unlabeled postings in the database. Run `pnpm run pull-state` to get the latest one.");
          return 1;
        }
        console.log(`Wrote ${r.count} postings (from ${r.pool} unlabeled) to ${labels.dir}/${r.file}.`);
        console.log("After each 'label:', type apply / maybe / no / skip (or a / m / n / s), then run `pnpm run pipeline export-training`.");
        return 0;
      } finally {
        store.close();
      }
    }
    case "export-training": {
      const counts = await exportTraining({
        bank: loadBank(undefined, trackIds(config.tracks)),
        tracks: trackIds(config.tracks),
        embedder: await embedderFor(config),
        embeddingModel: config.models.embedding,
        labels: new LabelStore(config.scoring.ranker.labels_dir),
        outDir: "ranker/data",
      });
      console.log(`Exported ${counts.rows} labeled postings to ranker/data/ (apply ${counts.apply}, maybe ${counts.maybe}, no ${counts.no}).`);
      return counts.rows ? 0 : 1;
    }
    case "add": {
      const args = argv.slice(1);
      const json = args.includes("--json");
      // With --json, stdout carries only the summary; everything else, scoring's progress included, goes to stderr.
      const say = console.log;
      if (json) console.log = console.error;
      const file = stringFlag(args, "--file");
      const company = stringFlag(args, "--company");
      const trackFlag = stringFlag(args, "--track");
      const track = trackFlagFor(config, trackFlag);
      const [link] = positional(args, ["--file", "--company", "--track"]);
      if (!file === !link) throw new Error("Pass either a job link or --file <path> (see `pnpm run pipeline help`)");

      let sourced;
      const notes: string[] = [];
      if (file) {
        const text = file === "-" ? readFileSync(0, "utf8") : readFileSync(file, "utf8");
        const input = parseManualFile(text);
        if (company) input.company = company;
        if (!input.description) notes.push("The file has no description after the header; scoring and tailoring will use the title only.");
        sourced = manualPosting(input);
      } else {
        const fetched = await fetchManualJob(httpFor(config), link!, company);
        sourced = fetched.sourced;
        if (fetched.companyGuessed) {
          notes.push(`${fetched.ref.ats} boards don't state the company name; "${sourced.posting.company}" is from the link. Pass --company to set it.`);
        }
      }

      const store = openStore();
      try {
        const added = addManualPosting({ config, store, sourced, track });
        const p = store.application(added.id)!;
        console.log(`${added.merged ? "Updated" : "Added"} (${MANUAL_SOURCE}): ${p.company} — ${p.title} (${p.locations.join("; ") || "no location"})`);
        console.log(`  track ${added.evaluation.track}${added.evaluation.crossover ? ", crossover" : ""}${added.evaluation.flags.length ? `, flags: ${added.evaluation.flags.join(", ")}` : ""}`);
        if (added.wouldExclude) notes.push(`The filters would have left this out (${added.wouldExclude}); added anyway because you chose it.`);
        for (const n of notes) console.log(`  note: ${n}`);

        let fit: AddSummary["score"] = null;
        const scoreNotes: string[] = [];
        if (!args.includes("--no-score")) {
          try {
            const bank = loadBank(undefined, trackIds(config.tracks));
            const summary = await score(config, store, bank, undefined, [added.id]);
            fit = store.scoreFor(added.id, bank.hash);
            if (fit) console.log(`  fit ${fit.fit} (${fit.track}): ${fit.one_line_pitch}`);
            else if (summary.counts.candidates === 0) console.log("  already scored against the current bank.");
            for (const e of summary.errors) {
              console.error(`  ${e.source} error — ${e.target}: ${e.message}`);
              scoreNotes.push(`${e.source} error: ${e.message}`);
            }
          } catch (err) {
            console.error(`  scoring skipped: ${err instanceof Error ? err.message : err}`);
            scoreNotes.push(`Scoring skipped: ${err instanceof Error ? err.message : err}`);
          }
        }
        if (args.includes("--shortlist")) {
          if (p.status && p.status !== "new" && p.status !== "skipped") console.log(`  already ${p.status}; left unchanged.`);
          else store.setApplicationStatus(added.id, "shortlisted");
        }
        const final = store.application(added.id)!;
        if (json) {
          const summary: AddSummary = {
            id: added.id,
            merged: added.merged,
            company: final.company,
            title: final.title,
            locations: final.locations,
            track: added.evaluation.track!,
            crossover: added.evaluation.crossover,
            flags: added.evaluation.flags,
            wouldExclude: added.wouldExclude,
            notes: [...notes, ...scoreNotes],
            // A merged posting may have a score from an earlier bank; show it when this run made none.
            score: fit ?? store.latestScore(added.id),
            status: final.status,
          };
          say(JSON.stringify(summary));
          return 0;
        }
        printApplication(final);
        if (final.status === "shortlisted") console.log("Run `pnpm run pipeline tailor` to build its packet.");
        else if (!final.status || final.status === "skipped") console.log(`Run \`pnpm run pipeline shortlist ${added.id.slice(0, 12)}\` to shortlist it.`);
        return 0;
      } finally {
        store.close();
      }
    }
    case "shortlist": {
      const [ref] = positional(argv.slice(1), []);
      const store = openStore();
      try {
        if (!ref) {
          const rows = [...store.applicationsWithStatus("shortlisted"), ...store.applicationsWithStatus("packet_ready")];
          if (!rows.length) console.log("Nothing shortlisted. Run `pnpm run pipeline shortlist <apply link>` to add a posting.");
          rows.forEach(printApplication);
          return 0;
        }
        const p = resolvePosting(store, ref);
        if (p.status && p.status !== "new" && p.status !== "skipped") {
          console.log(`Already ${p.status}; left unchanged.`);
        } else {
          store.setApplicationStatus(p.id, "shortlisted");
          console.log("Shortlisted. Run `pnpm run pipeline tailor` to build its packet.");
        }
        printApplication(store.application(p.id)!);
        return 0;
      } finally {
        store.close();
      }
    }
    case "tailor": {
      const args = argv.slice(1);
      const json = args.includes("--json");
      // With --json, stdout carries only the summary, as for add.
      const say = console.log;
      if (json) console.log = console.error;
      const trackFlag = stringFlag(args, "--track");
      const track = trackFlagFor(config, trackFlag);
      const [ref] = positional(args, ["--track"]);
      if (json && !ref) throw new Error("tailor --json needs one posting");
      const apiKey = process.env.ANTHROPIC_API_KEY;
      if (!apiKey) throw new Error("ANTHROPIC_API_KEY is not set; tailoring needs it");
      const contact = contactFromEnv();
      const bank = loadBank(undefined, trackIds(config.tracks));
      const templates = loadTemplates(undefined, trackIds(config.tracks));
      const store = openStore();
      try {
        const postings = ref ? [resolvePosting(store, ref)] : store.applicationsWithStatus("shortlisted");
        if (!postings.length) {
          console.log("Nothing shortlisted. Run `pnpm run pipeline shortlist <apply link>` first.");
          return 1;
        }
        const tailor = anthropicTailor({
          apiKey,
          model: config.models.tailoring,
          bank: bank.bank,
          profile: config.profile,
          questions: config.tailoring.screening_questions,
          maxTokens: config.tailoring.max_output_tokens,
          effort: config.tailoring.effort,
        });
        const fetcher = new DescriptionFetcher(httpFor(config));
        let failed = 0;
        for (const p of postings) {
          console.log(`${p.company} — ${p.title}`);
          try {
            const s = await runTailor({ config, store, bank, templates, tailor, contact, fetcher, postingId: p.id, track });
            printTailor(s);
            if (json) say(JSON.stringify({ ...s, status: store.application(p.id)?.status ?? null } satisfies TailorJobSummary));
            if (!s.ok) failed++;
          } catch (err) {
            console.error(`✗ ${err instanceof Error ? err.message : err}`);
            failed++;
          }
        }
        console.log(`Month-to-date LLM spend: $${store.monthSpendUsd().toFixed(4)} of $${config.scoring.budget.monthly_usd}.`);
        return failed ? 1 : 0;
      } finally {
        store.close();
      }
    }
    case "gmail-auth": {
      const clientId = process.env.GMAIL_CLIENT_ID?.trim();
      const clientSecret = process.env.GMAIL_CLIENT_SECRET?.trim();
      if (!clientId || !clientSecret) throw new Error("Set GMAIL_CLIENT_ID and GMAIL_CLIENT_SECRET in .env first (README → Job-alert emails)");
      const token = await signInForRefreshToken(httpFor(config), { clientId, clientSecret });
      console.log(`\nRefresh token (treat it like a password):\n\n${token}\n`);
      console.log("Add it to .env as GMAIL_REFRESH_TOKEN, and as the GitHub Actions secret of the same name.");
      return 0;
    }
    case "check-gmail": {
      const args = argv.slice(1);
      const alerts = config.sources.email_alerts;
      const creds = gmailCredentialsFromEnv();
      if (!creds) throw new Error("GMAIL_CLIENT_ID, GMAIL_CLIENT_SECRET, and GMAIL_REFRESH_TOKEN must all be set (run gmail-auth for the token)");
      const saveDir = stringFlag(args, "--save");
      if (saveDir && spawnSync("git", ["check-ignore", "-q", saveDir]).status !== 0) {
        throw new Error(`${saveDir} isn't git-ignored; saved emails contain personal data. Use private/ (ignored) or add the folder to .gitignore.`);
      }
      const label = process.env.GMAIL_ALERTS_LABEL?.trim() || alerts.label;
      const days = numberFlag(args, "--days") ?? alerts.lookback_days;
      const messages = await readAlertEmails(httpFor(config), alerts, creds, { label, days });
      console.log(`${messages.length} email(s) in label "${label}" from the last ${days} day(s).`);
      if (saveDir) mkdirSync(saveDir, { recursive: true });
      for (const m of messages) {
        const site = siteFor(m.from, alerts.senders);
        const parsed = parseAlertMessages([m], alerts).postings.length;
        const status = !site ? "unknown sender" : ALERT_PARSERS[site] ? `${parsed} job(s)` : "no parser yet";
        console.log(`  ${m.receivedAt.slice(0, 10)}  ${(site ?? "-").padEnd(9)}  ${status.padEnd(14)}  ${m.subject}`);
        if (saveDir) {
          const base = join(saveDir, `${m.receivedAt.slice(0, 10)}-${site ?? "unknown"}-${m.id}`);
          writeFileSync(`${base}.json`, `${JSON.stringify({ id: m.id, from: m.from, subject: m.subject, receivedAt: m.receivedAt }, null, 2)}\n`);
          if (m.html) writeFileSync(`${base}.html`, m.html);
          if (m.text) writeFileSync(`${base}.txt`, m.text);
        }
      }
      if (saveDir) console.log(`Saved to ${saveDir}/. These files contain personal data; keep them out of git.`);
      return 0;
    }
    case "carry-applications": {
      const [from, to] = positional(argv.slice(1), []);
      if (!from || !to) throw new Error("Usage: carry-applications <from.sqlite> <to.sqlite>");
      carryApplications(from, to);
      return 0;
    }
    case "check-ranker": {
      const expect = { embeddingModel: config.models.embedding, bankChunksHash: loadBank(undefined, trackIds(config.tracks)).chunksHash, tracks: trackIds(config.tracks) };
      const { maxDiff, rows } = await checkParity(config.scoring.ranker.model_dir, expect);
      const ok = maxDiff < 1e-4;
      console.log(`${ok ? "✓" : "✗"} ONNX vs scikit-learn on ${rows} rows: max difference ${maxDiff.toExponential(2)}`);
      return ok ? 0 : 1;
    }
    default:
      console.error(`Unknown command: ${command}\n\n${USAGE}`);
      return 1;
  }
}

main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (err) => {
    console.error(err);
    process.exit(1);
  },
);
