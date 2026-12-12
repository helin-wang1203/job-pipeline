import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { loadConfig, trackIds, type Config } from "../config.js";
import { smtpFromEnv } from "../digest/send.js";
import { loadBank } from "../scoring/bank.js";
import { loadTemplates } from "../tailoring/types.js";

export type CheckState = "ok" | "off" | "broken";
export type Check = { state: CheckState; what: string; detail: string };
export type Tier = { title: string; adds: string; checks: Check[] };
export type Diagnosis = { tiers: Tier[]; working: number };

const ok = (what: string, detail = ""): Check => ({ state: "ok", what, detail });
const off = (what: string, detail: string): Check => ({ state: "off", what, detail });
const broken = (what: string, detail: string): Check => ({ state: "broken", what, detail });
const message = (err: unknown) => (err instanceof Error ? err.message : String(err)).split("\n").slice(0, 4).join("\n      ");

export type DoctorDeps = {
  root?: string;
  env?: NodeJS.ProcessEnv;
  nodeVersion?: string;
  /** Whether a program runs (`<name> --version`); real by default. */
  hasProgram?: (name: string) => boolean;
};

/**
 * What this copy can do as it stands, in three tiers, each of which builds on the one before:
 * 1. no keys: fetch, filter, rank by similarity, the local app;
 * 2. an Anthropic API key: LLM scoring and tailoring;
 * 3. the daily run in GitHub Actions, with email optional.
 * It reads files and env vars only: no network calls, and nothing is changed.
 */
export function diagnose(deps: DoctorDeps = {}): Diagnosis {
  const root = deps.root ?? ".";
  const env = deps.env ?? process.env;
  const hasProgram = deps.hasProgram ?? ((name) => spawnSync(name, ["--version"], { stdio: "ignore", shell: process.platform === "win32" }).status === 0);
  const at = (...p: string[]) => join(root, ...p);

  // Tier 1.
  const one: Check[] = [];
  const node = deps.nodeVersion ?? process.versions.node;
  one.push(Number(node.split(".")[0]) >= 22 ? ok(`Node ${node}`) : broken(`Node ${node}`, "Node 22 or newer is needed."));

  let config: Config | null = null;
  const configDir = env.PIPELINE_CONFIG_DIR ?? at("config");
  if (!existsSync(configDir)) one.push(broken("config/", "Not found. Run: pnpm run pipeline init"));
  else {
    try {
      config = loadConfig(configDir);
      one.push(ok("config/", `${trackIds(config.tracks).length} track(s): ${trackIds(config.tracks).join(", ")}; ${config.watchlist.companies.length} watchlist companies`));
    } catch (err) {
      one.push(broken("config/", message(err)));
    }
  }
  const tracks = config ? trackIds(config.tracks) : undefined;
  let bankOk = false;
  const bankPath = env.PIPELINE_BANK_PATH || at("profile", "experience_bank.yaml");
  if (!existsSync(bankPath)) one.push(broken("experience bank", `${bankPath} not found. Run: pnpm run pipeline init`));
  else {
    try {
      const { bank } = loadBank(bankPath, tracks);
      const bullets = [...bank.experience, ...bank.projects].reduce((n, e) => n + e.bullets.length, 0);
      one.push(ok("experience bank", `${bank.experience.length} experience, ${bank.projects.length} projects, ${bullets} bullets`));
      bankOk = true;
    } catch (err) {
      // Without a bank the fetch, filters, and digest still work; postings just aren't ranked.
      one.push(off("experience bank", `${message(err)}\n      Until then postings are listed by date, not ranked.`));
    }
  }
  const tierOne = one.every((c) => c.state !== "broken");

  // Tier 2.
  const two: Check[] = [];
  const key = Boolean(env.ANTHROPIC_API_KEY?.trim());
  two.push(key ? ok("ANTHROPIC_API_KEY") : off("ANTHROPIC_API_KEY", "Not set. Add it to .env for LLM scoring and tailoring (your own key and cost)."));
  if (config) {
    const { prices, monthly_usd } = config.scoring.budget;
    const unpriced = [config.models.scoring, config.models.tailoring].filter((m) => !prices[m]);
    two.push(
      unpriced.length
        ? broken("model prices", `No price in config/scoring.yaml for: ${unpriced.join(", ")}. A model without a price is never called.`)
        : ok("budget", `$${monthly_usd}/month cap; scoring with ${config.models.scoring}, tailoring with ${config.models.tailoring}`),
    );
    try {
      loadTemplates(env.PIPELINE_TEMPLATES_DIR || at("profile", "templates"), tracks);
      two.push(ok("resume templates"));
    } catch (err) {
      two.push(broken("resume templates", message(err)));
    }
    const engine = config.tailoring.latex_engine;
    if (!engine) two.push(off("LaTeX", "latex_engine is null in config/tailoring.yaml: tailoring writes .tex files but no PDFs."));
    else two.push(hasProgram(engine) ? ok(`LaTeX (${engine})`) : off(`LaTeX (${engine})`, `${engine} isn't installed, so tailoring can't make PDFs. Install TinyTeX or MacTeX (MiKTeX on Windows).`));
  }
  two.push(env.CONTACT_NAME?.trim() ? ok("CONTACT_NAME") : off("CONTACT_NAME", "Not set. Tailoring needs your name for the resume header; add CONTACT_* to .env."));
  if (!bankOk) two.push(off("experience bank", "Scoring and tailoring need a filled-in bank (see above)."));
  const tierTwo = tierOne && two.every((c) => c.state === "ok" || c.what.startsWith("LaTeX"));

  // Tier 3.
  const three: Check[] = [];
  three.push(
    existsSync(at(".github", "workflows", "daily.yml"))
      ? ok("daily workflow", "Runs at 12:00 UTC in your private GitHub copy once config/ and profile/ are committed and pushed there.")
      : broken("daily workflow", ".github/workflows/daily.yml is missing."),
  );
  three.push(off("Actions secrets", "Can't be checked from here. In the repository's Settings → Secrets and variables → Actions, add ANTHROPIC_API_KEY (optional) and the email settings below (optional)."));
  const smtpVars = ["SMTP_HOST", "SMTP_USER", "SMTP_PASS", "DIGEST_TO_EMAIL", "DIGEST_FROM_EMAIL"];
  const missing = smtpVars.filter((v) => !env[v]?.trim());
  if (smtpFromEnv(env)) three.push(ok("email (local)", "The digest is emailed from this machine too."));
  else if (missing.length === smtpVars.length) three.push(off("email", "Not set up, which is fine: the digest is printed locally and written to the Actions run summary."));
  else three.push(off("email", `Partly set: ${missing.join(", ")} missing, so the digest is printed instead of emailed.`));
  if (config) {
    const r = config.scoring.ranker;
    three.push(
      !r.enabled
        ? off("learned ranker", "Off (the default). Postings are ranked by similarity to your bank. See ranker/README.md once you've labeled a few batches.")
        : existsSync(at(r.model_dir, "ranker.onnx"))
          ? ok("learned ranker")
          : off("learned ranker", `Enabled, but no model in ${r.model_dir}/; ranking falls back to similarity.`),
    );
    if (config.sources.email_alerts.enabled) {
      const gmail = ["GMAIL_CLIENT_ID", "GMAIL_CLIENT_SECRET", "GMAIL_REFRESH_TOKEN"].every((v) => env[v]?.trim());
      three.push(gmail ? ok("job-alert emails (experimental)") : off("job-alert emails (experimental)", "Enabled in config/sources.yaml but the GMAIL_* variables aren't set; the source is skipped."));
    }
  }

  return {
    tiers: [
      { title: "1. No keys needed", adds: "fetch postings, filter them, rank by similarity to your bank, and use the local app", checks: one },
      { title: "2. With an Anthropic API key", adds: "LLM fit scores in the digest, and tailored resumes, cover letters, and screening answers", checks: two },
      { title: "3. Daily run in GitHub Actions", adds: "a digest every day without your computer on; email is optional", checks: three },
    ],
    working: tierTwo ? 2 : tierOne ? 1 : 0,
  };
}

const MARK: Record<CheckState, string> = { ok: "✓", off: "–", broken: "✗" };

export function formatDiagnosis(d: Diagnosis): string {
  const out: string[] = [];
  for (const tier of d.tiers) {
    out.push(`${tier.title}: ${tier.adds}`);
    for (const c of tier.checks) out.push(`  ${MARK[c.state]} ${c.what}${c.detail ? `\n      ${c.detail}` : ""}`);
    out.push("");
  }
  out.push(
    d.working === 0
      ? "Not working yet: fix the ✗ lines under tier 1."
      : d.working === 1
        ? "Tier 1 works. The – lines under tier 2 say what LLM scoring and tailoring still need."
        : "Tiers 1 and 2 work here. Tier 3 runs in GitHub once your private copy is pushed.",
  );
  return out.join("\n");
}
