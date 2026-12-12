import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { serveStatic } from "@hono/node-server/serve-static";
import { Hono, type Context } from "hono";
import { streamSSE } from "hono/streaming";
import type { z } from "zod";
import { trackIds, type Config } from "../config.js";
import type { RunRow } from "../db/store.js";
import { Db, PullingStateError } from "./db.js";
import { checkEdit, fileHash, outCitations, toEdit, writeAtomically } from "./bank-edit.js";
import type { GitRemote } from "./git.js";
import {
  ChangedOnDisk,
  CompileQueue,
  compilePreview,
  compileTexPreview,
  handEdited,
  loadPacket,
  PACKET_FILES,
  packetIds,
  POSTING_ID,
  savePacket,
  saveTex,
  SUPERSEDED,
  type Compile,
  type LoadedPacket,
} from "./packets.js";
import { renderPacket } from "../tailoring/packet.js";
import { compileLatexAsync, contactFromEnv, type Contact } from "../tailoring/render.js";
import type { Packet } from "../tailoring/schemas.js";
import { BankIndex, verifyOutput } from "../tailoring/verify.js";
import { JobBusyError, type JobRunner } from "./jobs.js";
import { LabelConflictError, LabelStore } from "../ranker/labels.js";
import { parseBank, type LoadedBank } from "../scoring/bank.js";
import type { LoadedTemplates } from "../tailoring/types.js";
import { applyLinkKind } from "../text.js";
import type { Reloadable } from "./reloadable.js";
import {
  addRequestSchema,
  addSummarySchema,
  bankEditSchema,
  packetEditSchema,
  packetSaveRequestSchema,
  tailorJobSummarySchema,
  tailorRequestSchema,
  texPreviewRequestSchema,
  texSaveRequestSchema,
  TEX_DOCS,
  bankSaveRequestSchema,
  setLabelRequestSchema,
  statusRequestSchema,
  BOARD_STATUSES,
  type LabelBatch,
  type LabelBatches,
  type AddRequest,
  type BankCheck,
  type BankHash,
  type BankView,
  type PacketEdit,
  type PacketList,
  type PacketView,
  type TexSaveResult,
  type TexView,
  type Board,
  type PipelineView,
  type Budget,
  type Health,
  type PostingDetailView,
  type Rankings,
  type TracksView,
} from "./schemas.js";
import { localOnly } from "./security.js";

export type AppDeps = {
  port: number;
  /** Origins allowed to write besides the server's own: the Vite dev server's, in development. */
  devOrigins?: string[];
  config: Reloadable<Config>;
  templates: Reloadable<LoadedTemplates>;
  bank: Reloadable<LoadedBank>;
  /** The bank file, for its last-modified time and the bank editor; omitted in tests that don't edit it. */
  bankPath?: string;
  /** Where packets are; "out" by default. */
  outDir?: string;
  /** Contact details for rendering packets; from env by default (throws without CONTACT_NAME). */
  contact?: () => Contact;
  /** Compiles a .tex in a directory; config's latex_engine through compileLatexAsync by default. */
  compile?: Compile;
  db: Db;
  jobs: JobRunner;
  /** The repository the labels live in, for the "not pushed" banner. */
  git: GitRemote;
  /** The built UI (web/dist); omitted in tests. */
  uiDir?: string;
};

export function createApp(deps: AppDeps): Hono {
  const app = new Hono();
  const labelsDir = () => {
    if (!deps.config.value) throw new Error("The config didn't load; see Health.");
    return deps.config.value.scoring.ranker.labels_dir;
  };
  const labelStore = () => new LabelStore(labelsDir());
  app.use("*", localOnly({ port: deps.port, devOrigins: deps.devOrigins }));
  app.onError((err, c) => {
    if (err instanceof PullingStateError) return c.json({ error: err.message }, 503);
    console.error(err);
    return c.json({ error: err.message }, 500);
  });

  app.get("/api/health", (c) =>
    c.json({
      config: deps.config.state(),
      templates: deps.templates.state(),
      bank: { ...deps.bank.state(), hash: deps.bank.value?.hash ?? null },
    } satisfies Health),
  );

  app.get("/api/tracks", (c) => {
    const tracks = deps.config.value?.tracks;
    return c.json({ tracks: tracks ? trackIds(tracks).map((id) => ({ id, label: tracks.tracks[id]!.label })) : [] } satisfies TracksView);
  });

  /** A request's track, refused unless config/tracks.yaml defines it. */
  const unknownTrack = (track: string | null): string | null => {
    const tracks = deps.config.value?.tracks;
    return track && !(tracks && Object.hasOwn(tracks.tracks, track)) ? `Unknown track "${track}"; config/tracks.yaml defines: ${tracks ? trackIds(tracks).join(", ") : "none (the config didn't load)"}` : null;
  };

  app.get("/api/rankings", (c) => {
    const rows = deps.db.get().rankings({ includeClosed: c.req.query("closed") === "1" });
    return c.json({
      bankHash: deps.bank.value?.hash ?? null,
      bankEditedAt: deps.bankPath && existsSync(deps.bankPath) ? statSync(deps.bankPath).mtime.toISOString() : null,
      rows: rows.map((r) => ({ ...r, linkKind: applyLinkKind(r.applyUrl) })),
    } satisfies Rankings);
  });

  app.get("/api/postings/:id", (c) => {
    const detail = deps.db.get().postingDetail(c.req.param("id"));
    return detail ? c.json(detail satisfies PostingDetailView) : c.json({ error: "No such posting" }, 404);
  });

  app.put("/api/postings/:id/status", async (c) => {
    const body = await parseBody(c, statusRequestSchema);
    if (!body.ok) return body.response;
    const id = c.req.param("id");
    if (!deps.db.get().application(id)) return c.json({ error: "No such posting" }, 404);
    deps.db.get().setApplicationStatus(id, body.value.status);
    return c.json({ status: body.value.status });
  });

  app.get("/api/budget", (c) => {
    const capUsd = deps.config.value?.scoring.budget.monthly_usd ?? null;
    return c.json({ spentUsd: deps.db.get().monthSpendUsd(), capUsd } satisfies Budget);
  });

  app.get("/api/board", (c) => c.json({ rows: deps.db.get().board(BOARD_STATUSES) } satisfies Board));

  app.get("/api/pipeline", (c) => {
    const runs = deps.db.get().recentRuns(20);
    return c.json({ runs, ranker: rankerStatus(runs, deps.config.value?.scoring.ranker.enabled ?? null) } satisfies PipelineView);
  });

  app.post("/api/jobs/pull", (c) => {
    try {
      return c.json({ job: deps.jobs.start(pullJob(deps.db, () => void deps.git.fetch({ force: true }))) }, 202);
    } catch (err) {
      if (err instanceof JobBusyError) return c.json({ error: err.message }, 409);
      throw err;
    }
  });

  app.get("/api/labels", (c) => {
    const store = labelStore();
    const batches = store.batchFiles().map((file) => {
      try {
        const entries = store.batch(file);
        return { file, total: entries.length, labeled: entries.filter((e) => e.label).length, error: null };
      } catch (err) {
        return { file, total: 0, labeled: 0, error: err instanceof Error ? err.message : String(err) };
      }
    });
    return c.json({ batches } satisfies LabelBatches);
  });

  app.get("/api/labels/:file", (c) => {
    const store = labelStore();
    const file = c.req.param("file");
    if (!store.batchFiles().includes(file)) return c.json({ error: "No such batch" }, 404);
    const snaps = store.snapshots();
    const entries = store.batch(file).map((e) => {
      const s = snaps.get(e.id);
      return {
        ...e,
        snapshot: s
          ? {
              company: s.company,
              title: s.title,
              locations: s.locations,
              remote: s.remote,
              description: s.description,
              flags: s.flags,
              crossover: s.crossover,
              companySize: s.companySize,
              applyUrl: s.applyUrl,
              pay: s.pay ?? null,
              linkKind: applyLinkKind(s.applyUrl),
            }
          : null,
      };
    });
    return c.json({ file, entries } satisfies LabelBatch);
  });

  app.put("/api/labels/:file/:id", async (c) => {
    const body = await parseBody(c, setLabelRequestSchema);
    if (!body.ok) return body.response;
    const store = labelStore();
    const file = c.req.param("file");
    const id = c.req.param("id");
    if (!store.batchFiles().includes(file) || !store.batch(file).some((e) => e.id === id)) {
      return c.json({ error: "No such entry" }, 404);
    }
    try {
      store.setLabel(file, id, body.value.label);
    } catch (err) {
      if (err instanceof LabelConflictError) return c.json({ error: err.message }, 409);
      throw err;
    }
    return c.json({ label: body.value.label });
  });

  // The "not pushed" banner. Fetching is a POST, since it changes refs, and is rate-limited; it answers with the status.
  const repoStatus = () => {
    const dir = labelsDir();
    return deps.git.status(deps.bankPath ? [dir, deps.bankPath] : [dir], dir);
  };
  app.post("/api/git/fetch", async (c) => {
    await deps.git.fetch();
    return c.json(await repoStatus());
  });
  app.get("/api/git/status", async (c) => c.json(await repoStatus()));

  // The bank editor. The file is read fresh for every request, so an edit made outside the app
  // is never written over: a save names the file hash it started from, and a different one is refused.
  const outDir = deps.outDir ?? "out";
  const tailoring = () => deps.config.value?.tailoring ?? null;
  const knownTracks = () => (deps.config.value ? trackIds(deps.config.value.tracks) : null);
  const bankText = () => {
    if (!deps.bankPath) throw new Error("The app has no bank file to edit.");
    return readFileSync(deps.bankPath, "utf8");
  };

  app.get("/api/bank", (c) => {
    const text = bankText();
    let bank;
    try {
      bank = parseBank(text, undefined, { allowEmpty: true }).bank;
    } catch (err) {
      return c.json({ error: `${err instanceof Error ? err.message : err}\nFix it in the YAML file; the editor opens once it loads.` }, 422);
    }
    const store = deps.db.get();
    const citations: BankView["citations"] = {};
    for (const [id, postingIds] of outCitations(outDir)) {
      citations[id] = postingIds.map((postingId) => {
        const p = store.application(postingId);
        return { postingId, company: p?.company ?? null, title: p?.title ?? null };
      });
    }
    return c.json({ fileHash: fileHash(text), bank: toEdit(bank), citations } satisfies BankView);
  });

  // The editor polls this for the changed-on-disk notice: a hash of the file, without parsing it or scanning out/.
  app.get("/api/bank/hash", (c) => c.json({ fileHash: fileHash(bankText()) } satisfies BankHash));

  app.post("/api/bank/check", async (c) => {
    const body = await parseBody(c, bankEditSchema);
    if (!body.ok) return body.response;
    const { text: _text, loaded: _loaded, ...check } = checkEdit(body.value, bankText(), outCitations(outDir).keys(), tailoring(), knownTracks());
    return c.json(check satisfies BankCheck);
  });

  app.put("/api/bank", async (c) => {
    const body = await parseBody(c, bankSaveRequestSchema);
    if (!body.ok) return body.response;
    const current = bankText();
    if (fileHash(current) !== body.value.baseFileHash) {
      return c.json({ error: "The bank file changed on disk since the editor loaded it. Reload to see the change; your edits here weren't saved." }, 409);
    }
    const { text, loaded, ...check } = checkEdit(body.value.bank, current, outCitations(outDir).keys(), tailoring(), knownTracks());
    if (!text || !loaded) return c.json({ error: "The bank has problems; nothing was saved.", errors: check.errors }, 400);
    writeAtomically(deps.bankPath!, text);
    deps.bank.reload();
    return c.json({ fileHash: fileHash(text), ...check } satisfies BankCheck & { fileHash: string });
  });

  // Packets. Ids are checked against the hex pattern, and files are served by name from a fixed list.
  const compiles = new CompileQueue();
  const contact = () => (deps.contact ?? contactFromEnv)();
  const compile: Compile =
    deps.compile ??
    ((dir, name) => {
      const engine = deps.config.value?.tailoring.latex_engine;
      if (!engine) throw new Error("No latex_engine in config/tailoring.yaml, so packets can't be compiled.");
      return compileLatexAsync(engine, dir, name);
    });
  const ready = () => {
    const { config, bank, templates } = deps;
    if (!config.value || !bank.value || !templates.value) throw new Error("The config, bank, or templates didn't load; see Health.");
    return { config: config.value, bank: bank.value, templates: templates.value };
  };
  const renderFor = (packet: Packet) => {
    try {
      const { config, bank, templates } = ready();
      return renderPacket({
        bank: bank.bank, output: packet.output, track: packet.track, templates, contact: contact(),
        company: packet.posting.company, date: new Date(packet.createdAt), questions: config.tailoring.screening_questions,
      });
    } catch {
      return null;
    }
  };
  const packetId = (c: Context) => {
    const id = c.req.param("id") ?? "";
    return POSTING_ID.test(id) ? id : null;
  };
  /** What an edit is checked against: the packet's or failed draft's posting and track. */
  const editBase = (loaded: LoadedPacket, from: PacketEdit["from"]) => (from === "draft" ? loaded.draft : loaded.packet);
  const check = (base: NonNullable<ReturnType<typeof editBase>>, output: PacketEdit["output"]) => {
    const { config, bank, templates } = ready();
    return verifyOutput(new BankIndex(bank.bank), output, { track: base.track, templates, posting: base.posting, config: config.tailoring });
  };

  app.get("/api/packets", (c) => {
    const packets = packetIds(outDir).map((id) => {
      const loaded = loadPacket(outDir, id);
      const edited = handEdited(loaded, renderFor);
      return {
        id,
        hasPacket: loaded.packet !== null,
        hasDraft: loaded.draft !== null,
        warnings: loaded.packet?.warnings.length ?? 0,
        handEdited: edited.resume || edited.cover_letter,
        editedAt: loaded.packet?.editedAt ?? null,
      };
    });
    return c.json({ packets } satisfies PacketList);
  });

  app.get("/api/packets/:id", (c) => {
    const id = packetId(c);
    if (!id) return c.json({ error: "Not a posting id" }, 400);
    const loaded = loadPacket(outDir, id);
    const row = deps.db.get().application(id);
    let cantRender: string | null = null;
    try {
      contact();
      if (!deps.config.value?.tailoring.latex_engine && !deps.compile) cantRender = "No latex_engine in config/tailoring.yaml.";
    } catch (err) {
      cantRender = err instanceof Error ? err.message : String(err);
    }
    const bankHash = deps.bank.value?.hash ?? null;
    const stale = (verifiedAgainst: string | undefined) => Boolean(bankHash && verifiedAgainst && verifiedAgainst !== bankHash);
    return c.json({
      id,
      posting: row ? { company: row.company, title: row.title, applyUrl: row.applyUrl, status: row.status, track: row.track } : null,
      packet: loaded.packet,
      packetError: loaded.packetError,
      draft: loaded.draft,
      hashes: loaded.hashes,
      handEdited: handEdited(loaded, renderFor),
      bankStale: { packet: stale(loaded.packet?.bankHash), draft: stale(loaded.draft?.bankHash) },
      files: Object.keys(PACKET_FILES).filter((name) => existsSync(join(loaded.dir, PACKET_FILES[name]!.path))),
      cantRender,
    } satisfies PacketView);
  });

  app.post("/api/packets/:id/verify", async (c) => {
    const id = packetId(c);
    const body = await parseBody(c, packetEditSchema);
    if (!body.ok) return body.response;
    const base = id && editBase(loadPacket(outDir, id), body.value.from);
    if (!base) return c.json({ error: "No such packet" }, 404);
    const v = check(base, body.value.output);
    return c.json({ output: v.output, issues: v.issues, notes: v.notes });
  });

  app.post("/api/packets/:id/preview", async (c) => {
    const id = packetId(c);
    const body = await parseBody(c, packetEditSchema);
    if (!body.ok) return body.response;
    const loaded = id ? loadPacket(outDir, id) : null;
    const base = loaded && editBase(loaded, body.value.from);
    if (!loaded || !base) return c.json({ error: "No such packet" }, 404);
    const stamp = String(Date.now());
    try {
      // Previews render the normalized copy, as a save would, so an NDA bullet shows the bank's text.
      const { output } = check(base, body.value.output);
      const files = renderFor({ ...(base as Packet), output, warnings: [], notes: [] });
      if (!files) return c.json({ done: true, pages: null, error: "Can't render: the config, bank, templates, or CONTACT_NAME is missing.", stamp });
      const result = await compiles.run(id!, () => compilePreview(loaded.dir, files, compile));
      if (result === SUPERSEDED) return c.json({ done: false, pages: null, error: null, stamp });
      return c.json({ done: true, pages: result.pages, error: null, stamp });
    } catch (err) {
      return c.json({ done: true, pages: null, error: err instanceof Error ? err.message : String(err), stamp });
    }
  });

  app.put("/api/packets/:id", async (c) => {
    const id = packetId(c);
    const body = await parseBody(c, packetSaveRequestSchema);
    if (!body.ok) return body.response;
    if (!id) return c.json({ error: "Not a posting id" }, 400);
    const result = await compiles.run(id, async () => {
      const loaded = loadPacket(outDir, id);
      const base = editBase(loaded, body.value.from);
      if (!base) return c.json({ error: "No such packet" }, 404);
      if (JSON.stringify(loaded.hashes) !== JSON.stringify(body.value.base)) {
        return c.json({ error: "The packet's files changed on disk since the editor loaded them (a tailor run, or an edit elsewhere). Reload to see them; nothing was saved." }, 409);
      }
      const v = check(base, body.value.output);
      const evidence = v.issues.filter((i) => i.kind === "evidence");
      if (evidence.length) {
        return c.json({ error: "Some claims don't trace to the bank, so nothing was saved. Fix them, or add the fact to the bank first.", issues: evidence }, 400);
      }
      const { config, bank, templates } = ready();
      try {
        const saved = await savePacket({
          dir: loaded.dir,
          base: { posting: base.posting, track: base.track, model: base.model, createdAt: base.createdAt },
          output: v.output,
          notes: v.notes,
          warnings: v.issues.map((i) => i.message),
          bank: bank.bank,
          bankHash: bank.hash,
          templates,
          contact: contact(),
          questions: config.tailoring.screening_questions,
          compile,
          now: new Date(),
          unchanged: () => JSON.stringify(loadPacket(outDir, id).hashes) === JSON.stringify(body.value.base),
        });
        // The same rule as tailor: packet_ready, unless the posting is further along.
        const status = deps.db.get().markPacketReady(id);
        return c.json({ pages: saved.pages, status, warnings: saved.packet.warnings });
      } catch (err) {
        if (err instanceof ChangedOnDisk) return c.json({ error: err.message }, 409);
        return c.json({ error: `The packet didn't compile, so nothing was saved:\n${err instanceof Error ? err.message : err}` }, 422);
      }
    }, "save");
    return result === SUPERSEDED ? c.json({ error: "A newer save replaced this one; try again." }, 409) : result;
  });

  // The raw LaTeX editor: the owner's own typing, compiled but never verified (see saveTex).
  const texDoc = (c: Context) => TEX_DOCS.find((d) => d === c.req.param("doc")) ?? null;

  app.get("/api/packets/:id/tex/:doc", (c) => {
    const id = packetId(c);
    const doc = texDoc(c);
    if (!id || !doc) return c.json({ error: "Not found" }, 404);
    const loaded = loadPacket(outDir, id);
    const text = loaded.tex[doc];
    if (text === null) return c.json({ error: `This packet has no ${doc}.tex yet.` }, 404);
    c.header("Cache-Control", "no-store");
    return c.json({ text, hash: loaded.hashes[doc]! } satisfies TexView);
  });

  app.post("/api/packets/:id/tex/:doc/preview", async (c) => {
    const id = packetId(c);
    const doc = texDoc(c);
    const body = await parseBody(c, texPreviewRequestSchema);
    if (!body.ok) return body.response;
    if (!id || !doc) return c.json({ error: "Not found" }, 404);
    const loaded = loadPacket(outDir, id);
    if (loaded.tex[doc] === null) return c.json({ error: `This packet has no ${doc}.tex yet.` }, 404);
    const stamp = String(Date.now());
    try {
      const result = await compiles.run(id, () => compileTexPreview(loaded.dir, doc, body.value.text, compile));
      if (result === SUPERSEDED) return c.json({ done: false, pages: null, error: null, stamp });
      return c.json({ done: true, pages: result.pages, error: null, stamp });
    } catch (err) {
      return c.json({ done: true, pages: null, error: err instanceof Error ? err.message : String(err), stamp });
    }
  });

  app.put("/api/packets/:id/tex/:doc", async (c) => {
    const id = packetId(c);
    const doc = texDoc(c);
    const body = await parseBody(c, texSaveRequestSchema);
    if (!body.ok) return body.response;
    if (!id || !doc) return c.json({ error: "Not found" }, 404);
    const result = await compiles.run(id, async () => {
      const loaded = loadPacket(outDir, id);
      if (loaded.tex[doc] === null) return c.json({ error: `This packet has no ${doc}.tex yet.` }, 404);
      if (loaded.hashes[doc] !== body.value.base) {
        return c.json({ error: `${doc}.tex changed on disk since the editor loaded it (a tailor run, or an edit elsewhere). Reload to see it; nothing was saved.` }, 409);
      }
      try {
        const { pages } = await saveTex(loaded.dir, doc, body.value.text, compile, () => loadPacket(outDir, id).hashes[doc] === body.value.base);
        const after = loadPacket(outDir, id);
        // With no packet.json to compare against, the file can't be shown to match a render.
        return c.json({ pages, hash: after.hashes[doc]!, handEdited: !after.packet || handEdited(after, renderFor)[doc] } satisfies TexSaveResult);
      } catch (err) {
        if (err instanceof ChangedOnDisk) return c.json({ error: err.message }, 409);
        return c.json({ error: `${doc}.tex didn't compile, so nothing was saved:\n${err instanceof Error ? err.message : err}` }, 422);
      }
    }, "save");
    return result === SUPERSEDED ? c.json({ error: "A newer save replaced this one; try again." }, 409) : result;
  });

  app.get("/api/packets/:id/files/:name", (c) => {
    const id = packetId(c);
    const name = c.req.param("name");
    const file = Object.hasOwn(PACKET_FILES, name) ? PACKET_FILES[name] : undefined;
    if (!id || !file) return c.json({ error: "Not found" }, 404);
    const path = join(outDir, id, file.path);
    if (!existsSync(path)) return c.json({ error: "Not found" }, 404);
    // Readable by this app only: no other site may embed or frame a resume from localhost.
    c.header("Cross-Origin-Resource-Policy", "same-origin");
    c.header("Content-Security-Policy", "frame-ancestors 'self'");
    c.header("Cache-Control", "no-store");
    c.header("Content-Type", file.type);
    return c.body(readFileSync(path));
  });

  app.post("/api/jobs/tailor", async (c) => {
    const body = await parseBody(c, tailorRequestSchema);
    if (!body.ok) return body.response;
    const { id, track } = body.value;
    const badTrack = unknownTrack(track);
    if (badTrack) return c.json({ error: badTrack }, 400);
    const row = deps.db.get().application(id);
    if (!row) return c.json({ error: "No such posting" }, 404);
    try {
      const args = ["tailor", id, ...(track ? ["--track", track] : []), "--json"];
      return c.json({ job: deps.jobs.start({ kind: "tailor", label: `Tailor ${row.company} — ${row.title}`, args, summary: tailorJobSummarySchema }) }, 202);
    } catch (err) {
      if (err instanceof JobBusyError) return c.json({ error: err.message }, 409);
      throw err;
    }
  });

  app.get("/api/job", (c) => c.json({ job: deps.jobs.current() }));

  // The job's log as server-sent events: "line" events (id = line number), then one "done" with the job.
  // A reconnecting EventSource sends Last-Event-ID, so it resumes after the last line it got.
  app.get("/api/job/:id/log", (c) =>
    streamSSE(c, async (stream) => {
      const id = Number(c.req.param("id"));
      const lastSeen = c.req.header("Last-Event-ID");
      let next = lastSeen !== undefined ? Number(lastSeen) + 1 : Number(c.req.query("from") ?? 0) || 0;
      let aborted = false;
      const abort = new Promise<void>((resolve) =>
        stream.onAbort(() => {
          aborted = true;
          resolve();
        }),
      );
      while (!aborted) {
        const job = deps.jobs.current();
        if (!job || job.id !== id) {
          await stream.writeSSE({ event: "gone", data: "" });
          return;
        }
        const changed = deps.jobs.changed();
        for (const line of deps.jobs.linesFrom(next)) {
          await stream.writeSSE({ event: "line", id: String(next++), data: JSON.stringify(line) });
        }
        if (job.status !== "running" && next >= job.lines) {
          await stream.writeSSE({ event: "done", data: JSON.stringify(job) });
          return;
        }
        await Promise.race([changed, abort]);
      }
    }),
  );

  app.post("/api/jobs/add", async (c) => {
    const body = await parseBody(c, addRequestSchema);
    if (!body.ok) return body.response;
    const badTrack = unknownTrack(body.value.track);
    if (badTrack) return c.json({ error: badTrack }, 400);
    try {
      return c.json({ job: deps.jobs.start(addJob(body.value)) }, 202);
    } catch (err) {
      if (err instanceof JobBusyError) return c.json({ error: err.message }, 409);
      throw err;
    }
  });

  app.all("/api/*", (c) => c.json({ error: "Not found" }, 404));

  if (deps.uiDir) {
    const index = join(deps.uiDir, "index.html");
    if (existsSync(index)) {
      app.use("*", serveStatic({ root: deps.uiDir }));
      // Any other path is a client-side route.
      app.get("*", serveStatic({ path: index }));
    } else {
      app.get("*", (c) => c.text("The UI isn't built. Run `pnpm run app:build`, or use `pnpm run app:dev`.", 503));
    }
  }
  return app;
}

/** The `add --json` command for a request from the add form. */
export function addJob(req: AddRequest) {
  const args = ["add"];
  let stdin: string | undefined;
  if (req.input.kind === "link") {
    args.push(req.input.link);
    if (req.input.company) args.push("--company", req.input.company);
  } else {
    args.push("--file", "-");
    stdin = req.input.text;
  }
  if (req.track) args.push("--track", req.track);
  if (req.shortlist) args.push("--shortlist");
  if (!req.score) args.push("--no-score");
  args.push("--json");
  const label = req.input.kind === "link" ? `Add ${req.input.link}` : "Add a pasted posting";
  return { kind: "add" as const, label, args, stdin, summary: addSummarySchema };
}

async function parseBody<T>(c: Context, schema: z.ZodType<T>): Promise<{ ok: true; value: T } | { ok: false; response: Response }> {
  let json: unknown;
  try {
    json = await c.req.json();
  } catch {
    return { ok: false, response: c.json({ error: "The request body isn't JSON." }, 400) };
  }
  const parsed = schema.safeParse(json);
  if (!parsed.success) return { ok: false, response: c.json({ error: parsed.error.message }, 400) };
  return { ok: true, value: parsed.data };
}

/**
 * Pull state: close the database, refuse if another process still has it open (its WAL is left),
 * run the CLI's `pull-state` past its lock check, and reopen whatever the pull left in place.
 */
export function pullJob(db: Db, afterPull?: () => void) {
  return {
    kind: "pull" as const,
    label: "Pull state",
    args: ["pull-state"],
    env: { PIPELINE_APP_PULL: "1", PIPELINE_DB_PATH: db.path },
    before: () => {
      if (!db.closeForReplace()) {
        throw new JobBusyError(
          `Another process has ${db.path} open (a CLI command in another terminal?). Let it finish, then pull again.`,
        );
      }
    },
    after: () => {
      db.reopen();
      afterPull?.();
    },
  };
}

/** How the newest score run ranked: by the learned ranker, by similarity after it failed, or by similarity alone. */
export function rankerStatus(runs: RunRow[], enabledNow: boolean | null): PipelineView["ranker"] {
  const run = runs.find((r) => r.command === "score" && r.finishedAt);
  const failed = run?.errors.find((e) => e.source === "ranker");
  return {
    used: !run ? null : failed ? "fallback" : run.counts.rankedByModel !== undefined ? "model" : "similarity",
    reason: failed?.message ?? null,
    runId: run?.id ?? null,
    runAt: run?.startedAt ?? null,
    enabledNow,
  };
}
