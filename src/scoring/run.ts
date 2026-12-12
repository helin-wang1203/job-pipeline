import { trackIds, wantedStatuses, type Config } from "../config.js";
import type { ScoringCandidate, Store } from "../db/store.js";
import type { HttpClient } from "../http.js";
import { asSourced, embedPostings, features } from "../ranker/compute.js";
import type { Ranker } from "../ranker/model.js";
import type { PostingStatus, SourceError } from "../types.js";
import type { LoadedBank } from "./bank.js";
import { bestTrack, type Embedder } from "./embed.js";
import { DescriptionFetcher, parseAtsJobUrl } from "./enrich.js";
import { costUsd, type Scorer, type TokenUsage } from "./types.js";

export type ScoreSummary = { runId: number; counts: Record<string, number>; errors: SourceError[] };

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

/**
 * Crossover-flagged postings first (high priority for the owner), then by the
 * trained ranker's score when there is one, else by similarity.
 */
function byPriority(a: ScoringCandidate, b: ScoringCandidate): number {
  if (a.crossover !== b.crossover) return a.crossover ? -1 : 1;
  if (a.rankScore !== b.rankScore) return (b.rankScore ?? -Infinity) - (a.rankScore ?? -Infinity);
  return (b.similarity ?? -Infinity) - (a.similarity ?? -Infinity);
}

/**
 * Phase 2 scoring run:
 * 0. with `enrich.pay_lookup`, look up every included ATS-linked posting that
 *    has no description yet, so its pay is known before ranking;
 * 1. embed unscored postings and rank them: by the trained ranker when one is
 *    enabled, else by similarity to the bank;
 * 2. for the top `limit`, look up missing descriptions from the apply link;
 * 3. score those with the LLM, stopping at the monthly budget.
 * Each failure is recorded and the rest carries on; nothing here should keep
 * the digest from going out.
 */
export async function runScore(deps: {
  config: Config;
  store: Store;
  http: HttpClient;
  bank: LoadedBank;
  /** Lazy so an empty run never loads the model. */
  embedder: () => Promise<Embedder>;
  /** Null when no API key is configured: postings are ranked but not scored. */
  scorer: Scorer | null;
  /** The trained ranker, when enabled in config. Lazy, like the embedder. */
  ranker?: () => Promise<Ranker>;
  /** Score up to this many postings from the whole backlog, digested or not. */
  backfill?: number;
  /** Score exactly these postings (digested or not, no top-N cut), e.g. ones just added by hand. */
  only?: string[];
  now?: Date;
  log?: (msg: string) => void;
}): Promise<ScoreSummary> {
  const { config, store, bank, scorer } = deps;
  const now = deps.now ?? new Date();
  const log = deps.log ?? console.log;
  const cfg = config.scoring;
  const runId = store.startRun("score", now);
  const errors: SourceError[] = [];
  const counts: Record<string, number> = { candidates: 0, ranked: 0, enriched: 0, enrichMissing: 0, scored: 0, scoreErrors: 0 };
  const usage = { input: 0, output: 0, cacheWrite: 0, cacheRead: 0, cost: 0 };

  const statuses: PostingStatus[] = wantedStatuses(config.profile);
  const fetcher = new DescriptionFetcher(deps.http);

  // 0. Look up pay for every ATS-linked posting, picked or not, so it can be a ranking feature.
  if (cfg.enrich.enabled && cfg.enrich.pay_lookup && !deps.only) {
    const pending = store
      .postingsWithStatus(statuses)
      .filter((p) => !p.description && !p.enrichedAt && parseAtsJobUrl(p.applyUrl))
      .slice(0, cfg.enrich.pay_lookup_max_per_run);
    counts.lookedUp = 0;
    counts.payFound = 0;
    for (const p of pending) {
      try {
        const found = await fetcher.fetch(parseAtsJobUrl(p.applyUrl)!);
        store.setEnriched(p.id, found, "lookup", now);
        counts.lookedUp++;
        if (found?.pay) counts.payFound++;
      } catch (err) {
        errors.push({ source: "pay-lookup", target: p.applyUrl, message: message(err) });
      }
    }
  }

  const candidates = store.scoringCandidates(bank.hash, {
    pendingOnly: deps.backfill === undefined && !deps.only,
    statuses,
    ids: deps.only,
  });
  counts.candidates = candidates.length;

  if (candidates.length) {
    // 1. Rank. Scores from an earlier run's model don't count: only a model
    // that loads and scores in this run may override similarity.
    for (const c of candidates) c.rankScore = null;
    try {
      const sourced = candidates.map(asSourced);
      const embedded = await embedPostings(bank.bank, await deps.embedder(), sourced);
      const sims = candidates.flatMap((c, i) => {
        const sim = bestTrack(embedded[i]!.sims);
        if (!sim) return [];
        c.similarity = sim.score;
        return [{ id: c.id, ...sim }];
      });
      store.setSimilarities(sims);
      counts.ranked = sims.length;
      // A ranker failure falls back to similarity; it never stops the run.
      if (deps.ranker) {
        try {
          const ranker = await deps.ranker();
          const scores = await ranker.score(features(sourced, embedded, trackIds(config.tracks)));
          candidates.forEach((c, i) => (c.rankScore = scores[i]!));
          counts.rankedByModel = candidates.length;
        } catch (err) {
          for (const c of candidates) c.rankScore = null;
          errors.push({ source: "ranker", target: "model", message: `${message(err)}; ranked by similarity instead` });
        }
      }
    } catch (err) {
      errors.push({ source: "scoring", target: "embedding", message: message(err) });
    }
    // Persist this run's scores, or clear stale ones, so the digest orders by the same thing.
    store.setRankScores(candidates.map((c) => ({ id: c.id, score: c.rankScore })));
    const picked = [...candidates].sort(byPriority).slice(0, deps.only ? candidates.length : (deps.backfill ?? cfg.top_n));

    // 2. Enrich.
    if (cfg.enrich.enabled) {
      for (const c of picked) {
        if (c.description || c.enrichedAt) continue;
        const ref = parseAtsJobUrl(c.applyUrl);
        if (!ref) continue;
        try {
          const found = await fetcher.fetch(ref);
          store.setEnriched(c.id, found, "enriched", now);
          if (found?.description) {
            c.description = found.description;
            counts.enriched!++;
          } else {
            counts.enrichMissing!++;
          }
        } catch (err) {
          errors.push({ source: "enrich", target: c.applyUrl, message: message(err) });
        }
      }
    }

    // 3. Score.
    const price = scorer ? cfg.budget.prices[scorer.model] : undefined;
    if (!scorer) {
      log("ANTHROPIC_API_KEY is not set; postings were ranked but not scored.");
    } else if (!price) {
      errors.push({ source: "scoring", target: scorer.model, message: "no price in config/scoring.yaml; refusing to call an unpriced model" });
    } else {
      for (const c of picked) {
        if (store.monthSpendUsd(now) >= cfg.budget.monthly_usd) {
          counts.budgetExhausted = 1;
          log(`Monthly LLM budget of $${cfg.budget.monthly_usd} reached; scoring paused until next month.`);
          break;
        }
        const posting = {
          company: c.company,
          title: c.title,
          locations: c.locations,
          remote: c.remote,
          companySize: c.companySize,
          flags: c.flags,
          description: c.description ? c.description.slice(0, cfg.max_description_chars) : null,
        };
        try {
          const call = await scorer.score(posting);
          const cost = costUsd(call.usage, price);
          store.recordUsage({ runId, postingId: c.id, model: scorer.model, usage: call.usage, costUsd: cost }, now);
          store.saveScore(c.id, bank.hash, scorer.model, call.result, now);
          Object.assign(usage, {
            input: usage.input + call.usage.input,
            output: usage.output + call.usage.output,
            cacheWrite: usage.cacheWrite + call.usage.cacheWrite,
            cacheRead: usage.cacheRead + call.usage.cacheRead,
            cost: usage.cost + cost,
          });
          counts.scored!++;
        } catch (err) {
          // A call that returned unusable output still cost tokens.
          const spent = (err as { usage?: TokenUsage }).usage;
          if (spent) {
            const cost = costUsd(spent, price);
            store.recordUsage({ runId, postingId: c.id, model: scorer.model, usage: spent, costUsd: cost }, now);
            usage.cost += cost;
          }
          counts.scoreErrors!++;
          errors.push({ source: "scoring", target: `${c.company} — ${c.title}`, message: message(err) });
        }
      }
    }
  }

  Object.assign(counts, {
    inputTokens: usage.input,
    outputTokens: usage.output,
    cacheWriteTokens: usage.cacheWrite,
    cacheReadTokens: usage.cacheRead,
    costUsd: Math.round(usage.cost * 1e6) / 1e6,
    monthSpendUsd: Math.round(store.monthSpendUsd(now) * 1e6) / 1e6,
  });
  store.finishRun(runId, counts, errors, now);
  return { runId, counts, errors };
}
