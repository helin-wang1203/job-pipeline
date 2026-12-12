import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { lazy, Suspense, useEffect, useRef, useState } from "react";
import {
  bankViewSchema,
  jobStateSchema,
  packetCheckSchema,
  packetSaveResultSchema,
  packetViewSchema,
  previewResultSchema,
  texSaveResultSchema,
  texViewSchema,
  type BankEdit,
  type PacketCheck,
  type PacketView,
  type TexDoc,
} from "../../src/server/schemas.js";
import type { Issue, IssueAt, TailorOutput } from "../../src/tailoring/schemas.js";
import type { Track } from "../../src/types.js";
import { getJson, sendJson, useJob, useJobLog, useTracks } from "./api.js";
import { formatDate, statusLabel } from "./format.js";
import { MOD, useShortcut } from "./keys.js";
import { useUnsavedGuard } from "./nav.js";

// CodeMirror is most of the bundle's size, so it loads only when the LaTeX editor opens.
const CodeEditor = lazy(() => import("./CodeEditor.js").then((m) => ({ default: m.CodeEditor })));

type From = "packet" | "draft";
type Mode = "form" | "latex";
type Preview = { stamp: string; pages: number | null; error: string | null; pending: boolean };
type EntrySection = "experience" | "projects";
type Ctx = {
  out: TailorOutput;
  change: (fn: (o: TailorOutput) => void) => void;
  issues: (match: (at: IssueAt) => boolean) => Issue[];
  bank: BankEdit;
};

/**
 * The packet editor for one posting: the verified output in packet.json as forms, checked against
 * the bank on every change. A save with a claim the bank doesn't support is refused; layout problems
 * are saved as warnings. The owner applies from the posting's own page; nothing here submits.
 */
export function Packet({ id }: { id: string }) {
  const queryClient = useQueryClient();
  // Polled, so a tailor run or an edit made elsewhere shows up as "changed on disk".
  const view = useQuery({ queryKey: ["packet", id], queryFn: () => getJson(`/api/packets/${id}`, packetViewSchema), refetchInterval: 5000 });
  const bank = useQuery({ queryKey: ["bank"], queryFn: () => getJson("/api/bank", bankViewSchema) });
  const [from, setFrom] = useState<From | null>(null);
  const [base, setBase] = useState<PacketView | null>(null);
  const [out, setOut] = useState<TailorOutput | null>(null);
  const [check, setCheck] = useState<PacketCheck | null>(null);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [doc, setDoc] = useState<TexDoc>("resume");
  const [mode, setMode] = useState<Mode>("form");
  // Whether the LaTeX editor has unsaved text, so switching file or mode can ask first.
  const [rawDirty, setRawDirty] = useState(false);
  const [saveError, setSaveError] = useState<{ message: string; issues: Issue[] } | null>(null);
  const [saved, setSaved] = useState<string | null>(null);

  const data = view.data;
  const source: From | null = data ? (from ?? (data.packet ? "packet" : data.draft ? "draft" : null)) : null;
  const pick = (v: PacketView | null) => (v && source ? (source === "packet" ? v.packet : v.draft) : null);
  const baseOutput = pick(base)?.output ?? null;
  const dirty = out !== null && baseOutput !== null && JSON.stringify(out) !== JSON.stringify(baseOutput);
  const changedOnDisk = Boolean(data && base && JSON.stringify(data.hashes) !== JSON.stringify(base.hashes));
  useUnsavedGuard(dirty || rawDirty);

  // Load the packet (or draft) when the editor opens or switches source, and again when it changes
  // on disk while nothing here is unsaved; unsaved edits are never replaced without asking.
  useEffect(() => {
    const loaded = pick(data ?? null);
    if (!data || !loaded) return;
    if (out === null || (!dirty && changedOnDisk)) {
      setBase(data);
      setOut(structuredClone(loaded.output));
      setCheck(null);
    }
  });

  // Verify on every change (cheap), and recompile the preview a second after the last one (not cheap).
  const verifySeq = useRef(0);
  useEffect(() => {
    if (!out || !source) return;
    const n = ++verifySeq.current;
    const timer = setTimeout(() => {
      sendJson("POST", `/api/packets/${id}/verify`, { from: source, output: out }, packetCheckSchema).then(
        (c) => n === verifySeq.current && setCheck(c),
        () => {},
      );
    }, 200);
    return () => clearTimeout(timer);
  }, [out, source, id]);

  const runPreview = () => {
    if (!out || !source) return;
    setPreview((p) => ({ stamp: p?.stamp ?? "", pages: p?.pages ?? null, error: null, pending: true }));
    sendJson("POST", `/api/packets/${id}/preview`, { from: source, output: out }, previewResultSchema).then(
      // A compile that failed leaves the last one that worked (or the saved file) in the frame.
      (r) => r.done && setPreview((p) => (r.error ? { stamp: p?.stamp ?? "", pages: p?.pages ?? null, error: r.error, pending: false } : { stamp: r.stamp, pages: r.pages, error: null, pending: false })),
      (err: Error) => setPreview((p) => ({ stamp: p?.stamp ?? "", pages: null, error: err.message, pending: false })),
    );
  };
  useEffect(() => {
    if (!dirty || data?.cantRender) return;
    const timer = setTimeout(runPreview, 1000);
    return () => clearTimeout(timer);
  }, [out, dirty]);

  const save = useMutation({
    mutationFn: async (sent: TailorOutput) => {
      const res = await fetch(`/api/packets/${id}`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ from: source, output: sent, base: base!.hashes }),
      });
      const body = (await res.json()) as { error?: string; issues?: Issue[] };
      if (!res.ok) throw Object.assign(new Error(body.error ?? `${res.status}`), { issues: body.issues ?? [] });
      return packetSaveResultSchema.parse(body);
    },
    onMutate: () => {
      setSaveError(null);
      setSaved(null);
    },
    onError: (err: Error & { issues?: Issue[] }) => {
      setSaveError({ message: err.message, issues: err.issues ?? [] });
      // A save waiting for the compile queue can outlast a preview it made redundant.
      setPreview((p) => (p?.pending ? { ...p, pending: false } : p));
    },
    onSuccess: async (r, sent) => {
      setSaved(
        `Saved${r.pages ? `; the resume is ${r.pages} page${r.pages > 1 ? "s" : ""}` : ""}. Status: ${statusLabel(r.status)}.` +
          (r.warnings.length ? ` Saved with ${r.warnings.length} warning${r.warnings.length > 1 ? "s" : ""}.` : ""),
      );
      const fresh = await queryClient.fetchQuery({ queryKey: ["packet", id], queryFn: () => getJson(`/api/packets/${id}`, packetViewSchema) });
      setFrom("packet");
      setBase(fresh);
      // Edits typed while the save compiled are kept, and stay unsaved.
      setOut((o) => (JSON.stringify(o) === JSON.stringify(sent) ? structuredClone(fresh.packet!.output) : o));
      setPreview(null);
      for (const key of ["packets", "board", "rankings"]) void queryClient.invalidateQueries({ queryKey: [key] });
    },
  });

  // ⌘S saves and ⌘↵ previews; set below, once the page knows whether either is possible.
  const keys = useRef({ save: () => {}, preview: () => {} });
  useShortcut("s", () => keys.current.save(), mode === "form");
  useShortcut("Enter", () => keys.current.preview(), mode === "form");

  if (view.error) return <p className="error">{view.error.message}</p>;
  if (!data || !bank.data) return <p className="muted">Loading…</p>;
  const posting = data.posting;
  const handEdited = data.handEdited.resume || data.handEdited.cover_letter;
  const issues = check?.issues ?? [];
  const evidence = issues.filter((i) => i.kind === "evidence");
  const ctx: Ctx | null = out
    ? {
        out,
        change: (fn) => {
          setSaved(null);
          setOut((o) => {
            const next = structuredClone(o!);
            fn(next);
            return next;
          });
        },
        issues: (match) => issues.filter((i) => match(i.at)),
        bank: bank.data.bank,
      }
    : null;
  const reload = () => {
    setBase(null);
    setOut(null);
    void view.refetch();
  };
  const onSave = () => {
    if (handEdited && !confirm("The .tex files were edited by hand. Saving from this form renders them again and overwrites those edits. Save anyway?")) return;
    save.mutate(out!);
  };
  const canSave = dirty && evidence.length === 0 && !save.isPending && !changedOnDisk && !data.cantRender;
  keys.current = { save: () => canSave && onSave(), preview: () => !data.cantRender && !preview?.pending && runPreview() };
  const hasTex = data.files.includes("resume.tex") || data.files.includes("cover_letter.tex");
  const switchMode = (to: Mode) => {
    if (to === mode) return;
    if (mode === "form" && dirty && !confirm("Discard your unsaved edits in the form?")) return;
    if (mode === "latex" && rawDirty && !confirm("Discard your unsaved LaTeX?")) return;
    if (mode === "form" && dirty) reload();
    setRawDirty(false);
    setPreview(null);
    setMode(to);
  };
  const chooseDoc = (to: TexDoc) => {
    if (to === doc || (mode === "latex" && rawDirty && !confirm("Discard your unsaved LaTeX?"))) return;
    setRawDirty(false);
    setDoc(to);
  };

  return (
    <section className="packet">
      <h2>
        {posting ? `${posting.company} — ${posting.title}` : id.slice(0, 12)}{" "}
        {posting?.status && <span className="badge status">{statusLabel(posting.status)}</span>}{" "}
        {(data.handEdited.resume || data.handEdited.cover_letter) && <span className="badge">Hand-edited, not verified</span>}
      </h2>
      {posting && (
        <p>
          <a href={posting.applyUrl} target="_blank" rel="noopener noreferrer">
            Open the posting to apply ↗
          </a>{" "}
          <span className="muted small">You submit the application yourself.</span>
        </p>
      )}

      {posting ? (
        <TailorPanel id={id} view={data} defaultTrack={data.packet?.track ?? posting?.track ?? null} />
      ) : (
        <p className="notice">There's no posting with this id in the database, so it can't be tailored here. If you just pulled state, it may have been dropped.</p>
      )}

      {data.packetError && <p className="error">{data.packetError}</p>}
      {data.packet && data.draft && (
        <p className="notice">
          The last re-tailor ({formatDate(data.draft.createdAt)}) failed verification; this page shows the working packet.{" "}
          {source === "packet" ? (
            <button onClick={() => (dirty && !confirm("Discard your unsaved edits?") ? null : (setFrom("draft"), setBase(null), setOut(null)))}>
              Open the last failed attempt to repair it
            </button>
          ) : (
            <button onClick={() => (dirty && !confirm("Discard your unsaved edits?") ? null : (setFrom("packet"), setBase(null), setOut(null)))}>
              Back to the working packet
            </button>
          )}
        </p>
      )}
      {source === "draft" && (
        <p className="notice">
          Editing a draft that failed verification. Fix what's marked below; saving writes it as the packet and removes the failed draft.
        </p>
      )}
      {handEdited && (
        <p className="notice">
          <strong>Hand-edited, not verified:</strong> {[data.handEdited.resume && "resume.tex", data.handEdited.cover_letter && "cover_letter.tex"].filter(Boolean).join(" and ")}{" "}
          {data.handEdited.resume && data.handEdited.cover_letter ? "differ" : "differs"} from what this packet renders. Saving from this form overwrites those edits.
        </p>
      )}
      {source && data.bankStale[source] && (
        <p className="notice">
          This {source === "packet" ? "packet" : "draft"} was verified against an earlier version of the bank. Checks and the bullet lists below use today's bank, so a bullet may be marked that
          was fine before.
        </p>
      )}
      {changedOnDisk && (
        <p className="notice">
          The packet's files changed on disk{dirty ? " while you have unsaved edits" : ""}. <button onClick={reload}>Reload{dirty ? " and discard my edits" : ""}</button>
        </p>
      )}
      {data.cantRender && <p className="notice">Previews and saves can't render: {data.cantRender}</p>}

      {hasTex && (
        <div className="tabs mode" role="group" aria-label="Editor">
          <button aria-pressed={mode === "form"} onClick={() => switchMode("form")}>
            Form, checked against the bank
          </button>
          <button aria-pressed={mode === "latex"} onClick={() => switchMode("latex")}>
            LaTeX, not checked
          </button>
        </div>
      )}

      {mode === "latex" ? (
        <RawTex key={doc} id={id} view={data} doc={doc} chooseDoc={chooseDoc} onDirty={setRawDirty} />
      ) : !ctx ? (
        <p className="muted">
          {data.draft || data.packet ? "Loading…" : posting ? "No packet yet. Tailor one above; it shows up here when the job finishes." : "No packet for this posting."}
        </p>
      ) : (
        <>
          <div className="bank-bar">
            <button onClick={onSave} disabled={!canSave} title={`${MOD}S`}>
              {save.isPending ? "Saving…" : source === "draft" ? "Save as the packet" : "Save"}
            </button>
            <button onClick={reload} disabled={!dirty}>
              Discard changes
            </button>
            <button onClick={runPreview} disabled={Boolean(data.cantRender) || preview?.pending} title={`${MOD}↵`}>
              {preview?.pending ? "Compiling…" : "Preview"}
            </button>
            <span className="muted small">
              {evidence.length
                ? `${evidence.length} claim${evidence.length > 1 ? "s" : ""} the bank doesn't support; fix before saving.`
                : issues.length
                  ? `${issues.length} warning${issues.length > 1 ? "s" : ""}; you can save with them.`
                  : dirty
                    ? "Unsaved changes."
                    : "No unsaved changes."}{" "}
              {MOD}S saves, {MOD}↵ previews.
            </span>
          </div>
          {saveError && (
            <div className="error">
              <p>{saveError.message}</p>
              {saveError.issues.length > 0 && (
                <ul>
                  {saveError.issues.map((i, k) => (
                    <li key={k}>{i.message}</li>
                  ))}
                </ul>
              )}
            </div>
          )}
          {saved && <p className="muted">{saved}</p>}
          <IssueList issues={ctx.issues((at) => at.part === "resume")} />
          {check && check.notes.length > 0 && (
            <ul className="muted small">
              {check.notes.map((n, i) => (
                <li key={i}>{n}</li>
              ))}
            </ul>
          )}

          <div className="packet-layout">
            <div className="packet-form">
              <ResumeEntries ctx={ctx} section="experience" />
              <ResumeEntries ctx={ctx} section="projects" />
              <Coursework ctx={ctx} />
              <Skills ctx={ctx} />
              <CoverLetter ctx={ctx} />
              <Screening ctx={ctx} />
            </div>
            <PdfPane id={id} view={data} doc={doc} chooseDoc={chooseDoc} preview={preview} />
          </div>
        </>
      )}
    </section>
  );
}

const pdfUrl = (id: string, name: string) => `/api/packets/${id}/files/${name}`;

/** The PDF beside either editor: the newest preview if there is one, else the saved file. */
function PdfPane({ id, view, doc, chooseDoc, preview }: { id: string; view: PacketView; doc: TexDoc; chooseDoc: (d: TexDoc) => void; preview: Preview | null }) {
  const shown = preview?.stamp
    ? `${pdfUrl(id, `preview-${doc}.pdf`)}?t=${preview.stamp}`
    : view.files.includes(`${doc}.pdf`)
      ? `${pdfUrl(id, `${doc}.pdf`)}?t=${view.hashes[doc] ?? view.hashes.packet}`
      : null;
  return (
    <div className="packet-preview">
      <div className="tabs">
        <button aria-pressed={doc === "resume"} onClick={() => chooseDoc("resume")}>
          Resume
        </button>
        <button aria-pressed={doc === "cover_letter"} onClick={() => chooseDoc("cover_letter")}>
          Cover letter
        </button>
        <span className="muted small">
          {preview?.pending
            ? "Compiling…"
            : preview?.error
              ? `Didn't compile; showing the ${preview.stamp ? "last preview that did" : "saved version"}`
              : preview?.stamp
              ? `Preview, not saved${doc === "resume" && preview.pages ? ` · ${preview.pages} page${preview.pages > 1 ? "s" : ""}` : ""}`
              : "Saved version"}
        </span>
      </div>
      {preview?.error && <pre className="error small">{preview.error}</pre>}
      {shown ? <iframe title={`${doc} PDF`} src={shown} /> : <p className="muted">No PDF yet. Preview to compile one.</p>}
      <p className="small">
        Files:{" "}
        {["resume.pdf", "cover_letter.pdf", "cover_letter.md", "screening_answers.md"]
          .filter((f) => view.files.includes(f))
          .map((f) => (
            <a key={f} href={pdfUrl(id, f)} target="_blank" rel="noopener noreferrer">
              {f}{" "}
            </a>
          ))}
      </p>
    </div>
  );
}

/**
 * The escape hatch: one .tex file in CodeMirror, compiled to the same preview and saved over the
 * packet's file. Nothing typed here is checked against the bank, so a save marks the packet
 * "hand-edited, not verified", and a later save from the form renders over it (after asking).
 */
function RawTex({ id, view, doc, chooseDoc, onDirty }: { id: string; view: PacketView; doc: TexDoc; chooseDoc: (d: TexDoc) => void; onDirty: (dirty: boolean) => void }) {
  const queryClient = useQueryClient();
  const exists = view.files.includes(`${doc}.tex`);
  const [base, setBase] = useState<{ text: string; hash: string } | null>(null);
  const [text, setText] = useState<string | null>(null);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [saved, setSaved] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);

  const load = () =>
    getJson(`/api/packets/${id}/tex/${doc}`, texViewSchema).then(
      (t) => {
        setBase(t);
        setText(t.text);
        setPreview(null);
        setLoadError(null);
      },
      (err: Error) => setLoadError(err.message),
    );
  useEffect(() => {
    if (exists) void load();
  }, []);

  const dirty = base !== null && text !== null && text !== base.text;
  const changedOnDisk = base !== null && view.hashes[doc] !== base.hash;
  useEffect(() => onDirty(dirty), [dirty]);

  const runPreview = () => {
    if (text === null) return;
    setPreview((p) => ({ stamp: p?.stamp ?? "", pages: p?.pages ?? null, error: null, pending: true }));
    sendJson("POST", `/api/packets/${id}/tex/${doc}/preview`, { text }, previewResultSchema).then(
      // A compile that failed leaves the last one that worked (or the saved file) in the frame.
      (r) => r.done && setPreview((p) => (r.error ? { stamp: p?.stamp ?? "", pages: p?.pages ?? null, error: r.error, pending: false } : { stamp: r.stamp, pages: r.pages, error: null, pending: false })),
      (err: Error) => setPreview((p) => ({ stamp: p?.stamp ?? "", pages: null, error: err.message, pending: false })),
    );
  };
  useEffect(() => {
    if (!dirty) return;
    const timer = setTimeout(runPreview, 1000);
    return () => clearTimeout(timer);
  }, [text, dirty]);

  const save = useMutation({
    mutationFn: (sent: string) => sendJson("PUT", `/api/packets/${id}/tex/${doc}`, { text: sent, base: base!.hash }, texSaveResultSchema),
    onMutate: () => setSaved(null),
    onError: () => setPreview((p) => (p?.pending ? { ...p, pending: false } : p)),
    // The text that was sent, not the newest: anything typed while it compiled stays unsaved.
    onSuccess: (r, sent) => {
      setBase({ text: sent, hash: r.hash });
      // The view's hashes are stale until it refetches; without this the changed-on-disk notice flashes.
      queryClient.setQueryData(["packet", id], (v: PacketView | undefined) => v && { ...v, hashes: { ...v.hashes, [doc]: r.hash } });
      setPreview(null);
      setSaved(
        `Saved ${doc}.tex${r.pages ? ` (${r.pages} page${r.pages > 1 ? "s" : ""})` : ""}. ` +
          (r.handEdited ? "The packet is marked hand-edited, not verified." : "It matches what the form renders again, so it's no longer marked hand-edited."),
      );
      for (const key of [["packet", id], ["packets"]]) void queryClient.invalidateQueries({ queryKey: key });
    },
  });
  const canSave = dirty && !save.isPending && !changedOnDisk;
  useShortcut("s", () => canSave && save.mutate(text!));
  useShortcut("Enter", () => !preview?.pending && runPreview());

  return (
    <>
      <p className="notice">
        What you type here isn't checked against the experience bank, and a save marks the packet "hand-edited, not verified". Use it for layout fixes the
        form can't make, like trimming a line to fit one page. A later save from the form renders the file again and replaces these edits; it asks first.
      </p>
      {changedOnDisk && (
        <p className="notice">
          {doc}.tex changed on disk{dirty ? " while you have unsaved edits" : ""}. <button onClick={() => void load()}>Reload{dirty ? " and discard my edits" : ""}</button>
        </p>
      )}
      <div className="bank-bar">
        <button onClick={() => save.mutate(text!)} disabled={!canSave} title={`${MOD}S`}>
          {save.isPending ? "Saving…" : `Save ${doc}.tex`}
        </button>
        <button onClick={() => base && setText(base.text)} disabled={!dirty}>
          Discard changes
        </button>
        <button onClick={runPreview} disabled={text === null || preview?.pending} title={`${MOD}↵`}>
          {preview?.pending ? "Compiling…" : "Preview"}
        </button>
        <span className="muted small">
          {dirty ? "Unsaved changes." : "No unsaved changes."} {MOD}S saves, {MOD}↵ previews.
        </span>
      </div>
      {save.error && <pre className="error small">{save.error.message}</pre>}
      {saved && <p className="muted">{saved}</p>}
      <div className="packet-layout">
        <div className="packet-form">
          {!exists ? (
            <p className="muted">This packet has no {doc}.tex. Tailor it, or save it from the form, to make one.</p>
          ) : loadError ? (
            <p className="error">{loadError}</p>
          ) : text === null ? (
            <p className="muted">Loading…</p>
          ) : (
            <Suspense fallback={<p className="muted">Loading the editor…</p>}>
              <CodeEditor value={text} onChange={setText} label={`${doc}.tex`} />
            </Suspense>
          )}
        </div>
        <PdfPane id={id} view={view} doc={doc} chooseDoc={chooseDoc} preview={preview} />
      </div>
    </>
  );
}

function TailorPanel({ id, view, defaultTrack }: { id: string; view: PacketView; defaultTrack: Track | null }) {
  const tracks = useTracks();
  const queryClient = useQueryClient();
  const job = useJob().data?.job ?? null;
  const [track, setTrack] = useState<Track | "">(defaultTrack ?? "");
  const p = view.posting;
  const mine = job?.kind === "tailor" && p && job.label === `Tailor ${p.company} — ${p.title}` ? job : null;
  const log = useJobLog(mine?.id ?? null);
  const start = useMutation({
    mutationFn: () => sendJson("POST", "/api/jobs/tailor", { id, track: track || null }, jobStateSchema),
    onSuccess: (data) => queryClient.setQueryData(["job"], data),
  });
  const running = job?.status === "running";
  const onTailor = () => {
    if (view.packet) {
      const edited = view.handEdited.resume || view.handEdited.cover_letter;
      const warning = edited
        ? "This packet's LaTeX was edited by hand, and re-tailoring overwrites it. Those edits will be lost."
        : view.packet.editedAt
          ? `This packet was edited and saved here on ${formatDate(view.packet.editedAt)}, and re-tailoring replaces those edits.`
          : "Re-tailoring replaces this packet.";
      if (!confirm(`${warning}\n\nIt calls the model, which counts toward this month's budget. Tailor again?`)) return;
    }
    start.mutate();
  };
  return (
    <div className="tailor-panel">
      <select value={track} onChange={(e) => setTrack(e.target.value as Track | "")} aria-label="Track">
        <option value="">Track: the score's or the posting's</option>
        {tracks.ids.map((t) => (
          <option key={t} value={t}>
            {tracks.label(t)}
          </option>
        ))}
      </select>{" "}
      <button onClick={onTailor} disabled={running || start.isPending}>
        {running ? (mine ? "Tailoring…" : "A job is running…") : view.packet ? "Tailor again" : "Tailor"}
      </button>
      {start.error && <p className="error">{start.error.message}</p>}
      {mine && (log.lines.length > 0 || mine.error) && (
        <div className="job">
          {mine.error && <pre className="error">{mine.error}</pre>}
          {log.lines.length > 0 && <pre className="log">{log.lines.join("\n")}</pre>}
        </div>
      )}
    </div>
  );
}

function IssueList({ issues }: { issues: Issue[] }) {
  if (!issues.length) return null;
  return (
    <ul className="issues">
      {issues.map((i, k) => (
        <li key={k} className={i.kind === "evidence" ? "error" : "warn"}>
          {i.kind === "evidence" ? "Not supported by the bank: " : "Warning: "}
          {i.message}
        </li>
      ))}
    </ul>
  );
}

/** Moves item `i` of `list` by `by` places. */
function move<T>(list: T[], i: number, by: number): void {
  const [item] = list.splice(i, 1);
  list.splice(i + by, 0, item!);
}

function ResumeEntries({ ctx, section }: { ctx: Ctx; section: EntrySection }) {
  const entries = ctx.out.resume[section];
  const bankEntries = ctx.bank[section];
  const unused = bankEntries.filter((b) => !entries.some((e) => e.id === b.id));
  const title = (id: string) => {
    const e = bankEntries.find((b) => b.id === id);
    if (!e) return id;
    return "role" in e ? `${e.role}, ${e.org}` : e.name;
  };
  return (
    <>
      <h3>{section === "experience" ? "Experience" : "Projects"}</h3>
      {entries.map((entry, e) => {
        const bankEntry = bankEntries.find((b) => b.id === entry.id);
        const nda = Boolean(bankEntry && "nda" in bankEntry && bankEntry.nda);
        const usedIds = new Set(entry.bullets.map((b) => b.source_id));
        const spare = bankEntry?.bullets.filter((b) => b.id && !usedIds.has(b.id)) ?? [];
        return (
          <div key={`${entry.id}-${e}`} className="entry-card">
            <div className="bullet-head">
              <span>
                <strong>{title(entry.id)}</strong> <span className="muted small">{entry.id}</span>
                {nda && <span className="badge">NDA: bank text only</span>}
              </span>
              <span>
                <button disabled={e === 0} onClick={() => ctx.change((o) => move(o.resume[section], e, -1))} aria-label="Move entry up">
                  ↑
                </button>
                <button disabled={e === entries.length - 1} onClick={() => ctx.change((o) => move(o.resume[section], e, 1))} aria-label="Move entry down">
                  ↓
                </button>
                <button onClick={() => ctx.change((o) => void o.resume[section].splice(e, 1))}>Remove</button>
              </span>
            </div>
            <IssueList issues={ctx.issues((at) => at.part === "entry" && at.section === section && at.entry === e)} />
            {entry.bullets.map((b, j) => {
              const bankBullet = bankEntry?.bullets.find((x) => x.id === b.source_id);
              const swaps = bankEntry?.bullets.filter((x) => x.id && (x.id === b.source_id || !usedIds.has(x.id))) ?? [];
              return (
                <div key={`${b.source_id}-${j}`} className="bullet">
                  <div className="bullet-head">
                    <select
                      value={b.source_id}
                      aria-label="Source bullet"
                      onChange={(ev) =>
                        ctx.change((o) => {
                          const next = bankEntry?.bullets.find((x) => x.id === ev.target.value);
                          const bullet = o.resume[section][e]!.bullets[j]!;
                          bullet.source_id = ev.target.value;
                          if (next) bullet.text = next.text;
                        })
                      }
                    >
                      {!bankBullet && <option value={b.source_id}>{b.source_id} (not in the bank)</option>}
                      {swaps.map((x) => (
                        <option key={x.id} value={x.id!}>
                          {x.id}: {x.text.slice(0, 70)}
                          {x.text.length > 70 ? "…" : ""}
                        </option>
                      ))}
                    </select>
                    <span>
                      <button disabled={j === 0} onClick={() => ctx.change((o) => move(o.resume[section][e]!.bullets, j, -1))} aria-label="Move bullet up">
                        ↑
                      </button>
                      <button
                        disabled={j === entry.bullets.length - 1}
                        onClick={() => ctx.change((o) => move(o.resume[section][e]!.bullets, j, 1))}
                        aria-label="Move bullet down"
                      >
                        ↓
                      </button>
                      <button onClick={() => ctx.change((o) => void o.resume[section][e]!.bullets.splice(j, 1))}>Remove</button>
                    </span>
                  </div>
                  {nda ? (
                    <p className="locked">{bankBullet?.text ?? b.text}</p>
                  ) : (
                    <textarea
                      value={b.text}
                      aria-label="Bullet text"
                      onChange={(ev) => ctx.change((o) => void (o.resume[section][e]!.bullets[j]!.text = ev.target.value))}
                    />
                  )}
                  {bankBullet && !nda && bankBullet.text !== b.text && <p className="muted small">Bank: {bankBullet.text}</p>}
                  <IssueList issues={ctx.issues((at) => at.part === "bullet" && at.section === section && at.entry === e && at.bullet === j)} />
                </div>
              );
            })}
            {spare.length > 0 && (
              <select
                value=""
                aria-label="Add a bullet"
                onChange={(ev) =>
                  ctx.change((o) => {
                    const x = spare.find((s) => s.id === ev.target.value);
                    if (x) o.resume[section][e]!.bullets.push({ source_id: x.id!, text: x.text });
                  })
                }
              >
                <option value="">Add a bullet from this entry…</option>
                {spare.map((x) => (
                  <option key={x.id} value={x.id!}>
                    {x.id}: {x.text.slice(0, 70)}
                    {x.text.length > 70 ? "…" : ""}
                  </option>
                ))}
              </select>
            )}
          </div>
        );
      })}
      {unused.length > 0 && (
        <select
          value=""
          aria-label={`Add ${section}`}
          onChange={(ev) =>
            ctx.change((o) => {
              const x = bankEntries.find((b) => b.id === ev.target.value);
              const first = x?.bullets[0];
              if (x) o.resume[section].push({ id: x.id, bullets: first?.id ? [{ source_id: first.id, text: first.text }] : [] });
            })
          }
        >
          <option value="">Add {section === "experience" ? "an experience entry" : "a project"} from the bank…</option>
          {unused.map((b) => (
            <option key={b.id} value={b.id}>
              {title(b.id)}
            </option>
          ))}
        </select>
      )}
    </>
  );
}

function Coursework({ ctx }: { ctx: Ctx }) {
  const list = ctx.out.resume.coursework;
  const toggle = (eduId: string, course: string, on: boolean) =>
    ctx.change((o) => {
      let c = o.resume.coursework.find((x) => x.education_id === eduId);
      if (!c) o.resume.coursework.push((c = { education_id: eduId, courses: [] }));
      c.courses = on ? [...c.courses, course] : c.courses.filter((x) => x !== course);
      o.resume.coursework = o.resume.coursework.filter((x) => x.courses.length);
    });
  return (
    <>
      <h3>Coursework</h3>
      <p className="muted small">Picked from the bank, since courses must be copied exactly. Checked order is the order on the resume.</p>
      <IssueList issues={ctx.issues((at) => at.part === "coursework")} />
      {ctx.bank.education
        .filter((e) => e.coursework.length)
        .map((e) => {
          const chosen = list.find((c) => c.education_id === e.id)?.courses ?? [];
          return (
            <fieldset key={e.id} className="picks">
              <legend>
                {e.degree}, {e.school}
              </legend>
              {e.coursework.map((course) => (
                <label key={course}>
                  <input type="checkbox" checked={chosen.includes(course)} onChange={(ev) => toggle(e.id, course, ev.target.checked)} /> {course}
                </label>
              ))}
            </fieldset>
          );
        })}
    </>
  );
}

function Skills({ ctx }: { ctx: Ctx }) {
  const toggle = (group: string, item: string, on: boolean) =>
    ctx.change((o) => {
      let s = o.resume.skills.find((x) => x.group === group);
      if (!s) o.resume.skills.push((s = { group, items: [] }));
      s.items = on ? [...s.items, item] : s.items.filter((x) => x !== item);
      o.resume.skills = o.resume.skills.filter((x) => x.items.length);
    });
  return (
    <>
      <h3>Skills</h3>
      <IssueList issues={ctx.issues((at) => at.part === "skills")} />
      {ctx.bank.skills.map((g) => {
        const chosen = ctx.out.resume.skills.find((s) => s.group === g.group)?.items ?? [];
        return (
          <fieldset key={g.group} className="picks">
            <legend>{g.group}</legend>
            {g.items.map((item) => (
              <label key={item}>
                <input type="checkbox" checked={chosen.includes(item)} onChange={(ev) => toggle(g.group, item, ev.target.checked)} /> {item}
              </label>
            ))}
          </fieldset>
        );
      })}
    </>
  );
}

/** Bank ids a paragraph or answer may cite, comma-separated. */
function Sources({ ids, onChange, bank }: { ids: string[]; onChange: (ids: string[]) => void; bank: BankEdit }) {
  const [text, setText] = useState(ids.join(", "));
  const parse = (t: string) => t.split(",").map((s) => s.trim()).filter(Boolean);
  useEffect(() => {
    setText((t) => (JSON.stringify(parse(t)) === JSON.stringify(ids) ? t : ids.join(", ")));
  }, [ids]);
  const known = [
    ...bank.education.map((e) => e.id),
    ...[...bank.experience, ...bank.projects].flatMap((e) => [e.id, ...e.bullets.flatMap((b) => (b.id ? [b.id] : []))]),
    "skills",
  ];
  return (
    <label className="field small">
      <span>Cites (bank ids, comma-separated)</span>
      <input
        list="bank-ids"
        value={text}
        onChange={(e) => {
          setText(e.target.value);
          onChange(parse(e.target.value));
        }}
      />
      <datalist id="bank-ids">
        {known.map((id) => (
          <option key={id} value={id} />
        ))}
      </datalist>
    </label>
  );
}

function CoverLetter({ ctx }: { ctx: Ctx }) {
  const paras = ctx.out.cover_letter;
  return (
    <>
      <h3>Cover letter</h3>
      {paras.map((p, i) => (
        <div key={i} className="bullet">
          <div className="bullet-head">
            <span className="muted small">Paragraph {i + 1}</span>
            <span>
              <button disabled={i === 0} onClick={() => ctx.change((o) => move(o.cover_letter, i, -1))} aria-label="Move paragraph up">
                ↑
              </button>
              <button disabled={i === paras.length - 1} onClick={() => ctx.change((o) => move(o.cover_letter, i, 1))} aria-label="Move paragraph down">
                ↓
              </button>
              <button onClick={() => ctx.change((o) => void o.cover_letter.splice(i, 1))}>Remove</button>
            </span>
          </div>
          <textarea value={p.text} aria-label={`Paragraph ${i + 1}`} onChange={(e) => ctx.change((o) => void (o.cover_letter[i]!.text = e.target.value))} />
          <Sources ids={p.source_ids} bank={ctx.bank} onChange={(ids) => ctx.change((o) => void (o.cover_letter[i]!.source_ids = ids))} />
          <IssueList issues={ctx.issues((at) => at.part === "cover_letter" && at.paragraph === i)} />
        </div>
      ))}
      <button onClick={() => ctx.change((o) => void o.cover_letter.push({ text: "", source_ids: [] }))}>Add paragraph</button>
    </>
  );
}

function Screening({ ctx }: { ctx: Ctx }) {
  const answers = ctx.out.screening_answers;
  if (!answers.length) return null;
  return (
    <>
      <h3>Screening answers</h3>
      {answers.map((a, i) => (
        <div key={i} className="bullet">
          <p>
            <strong>{a.question}</strong>
          </p>
          <textarea value={a.answer} aria-label={a.question} onChange={(e) => ctx.change((o) => void (o.screening_answers[i]!.answer = e.target.value))} />
          <Sources ids={a.source_ids} bank={ctx.bank} onChange={(ids) => ctx.change((o) => void (o.screening_answers[i]!.source_ids = ids))} />
          <IssueList issues={ctx.issues((at) => at.part === "screening" && at.answer === i)} />
        </div>
      ))}
    </>
  );
}
