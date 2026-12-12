// Entry point for `pnpm run app`: the local web app's server, on 127.0.0.1 only. See docs/app-design.md.
import "dotenv/config";
import { basename, dirname } from "node:path";
import { serve } from "@hono/node-server";
import { loadConfig, trackIds } from "../config.js";
import { Store } from "../db/store.js";
import { loadBank } from "../scoring/bank.js";
import { loadTemplates } from "../tailoring/types.js";
import { createApp } from "./app.js";
import { Db } from "./db.js";
import { GitRemote } from "./git.js";
import { JobRunner } from "./jobs.js";
import { clearPreviews } from "./packets.js";
import { holdLock } from "./lock.js";
import { APP_PORT, DEV_UI_PORT } from "./ports.js";
import { Reloadable, watchDir } from "./reloadable.js";

const dev = process.argv.includes("--dev");
const configDir = process.env.PIPELINE_CONFIG_DIR ?? "config";
const templatesDir = process.env.PIPELINE_TEMPLATES_DIR || "profile/templates";
const bankPath = process.env.PIPELINE_BANK_PATH || "profile/experience_bank.yaml";

const config = new Reloadable(() => loadConfig(configDir));
// Checked against the tracks config defines when they load; if the config didn't load, they load unchecked.
const tracks = () => (config.value ? trackIds(config.value.tracks) : undefined);
const templates = new Reloadable(() => loadTemplates(templatesDir, tracks()));
const bank = new Reloadable(() => loadBank(bankPath, tracks()));
for (const [name, r] of Object.entries({ config, templates, bank })) {
  const { error } = r.state();
  if (error) console.error(`${name} failed to load; see the health view:\n${error}`);
}

const watchers = [
  watchDir(configDir, config),
  watchDir(templatesDir, templates),
  watchDir(dirname(bankPath), bank, { file: basename(bankPath) }),
];

const dbPath = process.env.PIPELINE_DB_PATH || "pipeline.sqlite";
// The lock keeps a terminal pull-state from replacing the database under the app; it goes first, so a
// second copy of the app stops here instead of taking over the first one's lock.
let releaseLock: () => void;
try {
  releaseLock = holdLock(dbPath);
} catch (err) {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
}
process.on("exit", releaseLock);
const db = new Db(dbPath, () => new Store(dbPath));
// Previews carry contact details and are only for an open editor; one left from an earlier run is stale.
clearPreviews("out");
// Jobs run the CLI with the same environment, so they use the same database and config.
// One node process with tsx's loader, rather than the tsx launcher (a .cmd file on Windows, and a
// second process that a stop would have to reach through).
const jobs = new JobRunner([process.execPath, "--import", "tsx", "src/cli.ts"]);

const app = createApp({
  port: APP_PORT,
  devOrigins: dev ? [`http://localhost:${DEV_UI_PORT}`, `http://127.0.0.1:${DEV_UI_PORT}`] : [],
  config,
  templates,
  bank,
  bankPath,
  db,
  jobs,
  git: new GitRemote(process.cwd()),
  uiDir: dev ? undefined : "web/dist",
});

const server = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: APP_PORT }, () => {
  console.log(dev ? `API server on 127.0.0.1:${APP_PORT}` : `Job Pipeline app: http://localhost:${APP_PORT}`);
});

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    for (const w of watchers) w.close();
    jobs.stop();
    // Open log streams would hold close() forever.
    if ("closeAllConnections" in server) server.closeAllConnections();
    server.close(() => {
      db.close();
      process.exit(0);
    });
  });
}
