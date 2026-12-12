import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { labelBatchesSchema, labelBatchSchema, setLabelRequestSchema, type LabelBatch, type LabelEntryView, type LabelValue } from "../../src/server/schemas.js";
import { getJson, sendJson } from "./api.js";
import { formatPay } from "./format.js";
import { NotPushed } from "./NotPushed.js";

const KEYS: { key: string; label: LabelValue; text: string }[] = [
  { key: "a", label: "apply", text: "Apply" },
  { key: "m", label: "maybe", text: "Maybe" },
  { key: "n", label: "no", text: "No" },
  { key: "s", label: "skip", text: "Skip" },
];

const FLAG_BADGES: Record<string, string> = { phd: "PhD", citizenship: "Citizenship", clearance: "Clearance" };

/**
 * Labels the ranker's batches one posting at a time. Only the batches the daily run writes are
 * labeled here, never postings picked from the rankings, so the labels match what the ranker ranks.
 */
export function Label() {
  const batches = useQuery({ queryKey: ["labels"], queryFn: () => getJson("/api/labels", labelBatchesSchema) });
  const [picked, setPicked] = useState<string | null>(null);
  const list = batches.data?.batches ?? [];
  const file = picked ?? (list.find((b) => !b.error && b.labeled < b.total) ?? list.at(-1))?.file ?? null;

  return (
    <section className="labeling">
      <NotPushed />
      {batches.error && <p className="error">Can't load the batches: {batches.error.message}</p>}
      {batches.data && list.length === 0 && <p className="muted">No label batches yet. The daily run writes one when the ranker is set up.</p>}
      {list.length > 0 && (
        <div className="controls">
          <select value={file ?? ""} onChange={(e) => setPicked(e.target.value)} aria-label="Batch">
            {list.map((b) => (
              <option key={b.file} value={b.file}>
                {b.file} — {b.error ? "can't read" : `${b.labeled} of ${b.total} labeled`}
              </option>
            ))}
          </select>
        </div>
      )}
      {list.filter((b) => b.error).map((b) => (
        <p key={b.file} className="error">
          {b.error}
        </p>
      ))}
      {file && !list.find((b) => b.file === file)?.error && <BatchView key={file} file={file} />}
    </section>
  );
}

function BatchView({ file }: { file: string }) {
  const queryClient = useQueryClient();
  const key = ["labels", file];
  const batch = useQuery({ queryKey: key, queryFn: () => getJson(`/api/labels/${encodeURIComponent(file)}`, labelBatchSchema) });
  const entries = batch.data?.entries ?? [];
  const [index, setIndex] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Start at the first unlabeled entry once the batch loads.
  const at = index ?? Math.max(0, entries.findIndex((e) => !e.label));

  const setLabel = useMutation({
    mutationFn: ({ id, label }: { id: string; label: LabelValue | null }) =>
      sendJson("PUT", `/api/labels/${encodeURIComponent(file)}/${encodeURIComponent(id)}`, { label }, setLabelRequestSchema),
    onMutate: ({ id, label }) => {
      setError(null);
      const before = queryClient.getQueryData<LabelBatch>(key);
      queryClient.setQueryData<LabelBatch>(key, (b) => b && { ...b, entries: b.entries.map((e) => (e.id === id ? { ...e, label, invalid: null } : e)) });
      return { before };
    },
    onError: (err, _vars, ctx) => {
      if (ctx?.before) queryClient.setQueryData(key, ctx.before);
      setError(err.message);
    },
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: ["labels"], exact: true });
      void queryClient.invalidateQueries({ queryKey: ["git-status"] });
    },
  });

  // The keyboard handler reads the newest state through a ref, so it's added once.
  const state = useRef({ entries, at });
  state.current = { entries, at };
  const mutate = setLabel.mutate;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.target instanceof HTMLElement && e.target.closest("input, select, textarea")) return;
      const { entries, at } = state.current;
      const entry = entries[at];
      if (!entry) return;
      const choice = KEYS.find((k) => k.key === e.key.toLowerCase());
      if (choice) {
        e.preventDefault();
        mutate({ id: entry.id, label: choice.label });
        setIndex(nextUnlabeled(entries, at, entry.id));
      } else if (e.key === "Backspace") {
        e.preventDefault();
        mutate({ id: entry.id, label: null });
      } else if (e.key === "ArrowLeft" || e.key === "k") {
        setIndex(Math.max(0, at - 1));
      } else if (e.key === "ArrowRight" || e.key === "j") {
        setIndex(Math.min(entries.length - 1, at + 1));
      }
    };
    addEventListener("keydown", onKey);
    return () => removeEventListener("keydown", onKey);
  }, [mutate]);

  if (batch.isPending) return <p className="muted">Loading…</p>;
  if (batch.error) return <p className="error">Can't load {file}: {batch.error.message}</p>;
  const entry = entries[at];
  if (!entry) return <p className="muted">This batch is empty.</p>;
  const labeled = entries.filter((e) => e.label).length;
  const choose = (label: LabelValue | null) => {
    setLabel.mutate({ id: entry.id, label });
    if (label) setIndex(nextUnlabeled(entries, at, entry.id));
  };

  return (
    <div className="batch">
      <p>
        {labeled} of {entries.length} labeled
        {labeled === entries.length && (
          <>
            {" "}
            · <strong>Batch done.</strong> The daily run sends the next one after it's pushed.
          </>
        )}
      </p>
      <div className="strip" role="list">
        {entries.map((e, i) => (
          <button
            key={e.id}
            role="listitem"
            className={`cell ${e.label ?? (e.invalid ? "invalid" : "blank")}${i === at ? " current" : ""}`}
            title={`${i + 1}. ${e.snapshot ? `${e.snapshot.company} — ${e.snapshot.title}` : e.id}: ${e.label ?? "unlabeled"}`}
            aria-label={`Posting ${i + 1}, ${e.label ?? "unlabeled"}`}
            onClick={() => setIndex(i)}
          />
        ))}
      </div>

      <div className="label-card">
        <div className="label-nav">
          <button onClick={() => setIndex(Math.max(0, at - 1))} disabled={at === 0}>
            ← Previous
          </button>
          <span className="muted">
            {at + 1} / {entries.length}
          </span>
          <button onClick={() => setIndex(Math.min(entries.length - 1, at + 1))} disabled={at === entries.length - 1}>
            Next →
          </button>
        </div>
        <Entry entry={entry} />
        <div className="label-buttons">
          {KEYS.map((k) => (
            <button key={k.key} className={entry.label === k.label ? "chosen" : undefined} aria-pressed={entry.label === k.label} onClick={() => choose(k.label)}>
              {k.text} <kbd>{k.key}</kbd>
            </button>
          ))}
          <button onClick={() => choose(null)} disabled={!entry.label}>
            Clear <kbd>⌫</kbd>
          </button>
        </div>
        {entry.invalid && (
          <p className="notice">
            The file has <code>{entry.invalid}</code> here, which isn't a label; choosing one replaces it.
          </p>
        )}
        {error && <p className="error">{error}</p>}
        <p className="muted small">
          Keys: <kbd>a</kbd> apply, <kbd>m</kbd> maybe, <kbd>n</kbd> no, <kbd>s</kbd> skip (can't tell), <kbd>⌫</kbd> clear, <kbd>←</kbd> <kbd>→</kbd> move.
          Labels are saved to <code>{file}</code> as you go.
        </p>
      </div>
    </div>
  );
}

function Entry({ entry }: { entry: LabelEntryView }) {
  const s = entry.snapshot;
  if (!s) return <p className="error">No snapshot for {entry.id} in postings.jsonl, so there's nothing to show. Its id line may have been edited.</p>;
  const badges = [
    ...(s.crossover ? ["Crossover"] : []),
    ...(s.companySize === "startup" ? ["Startup"] : []),
    ...s.flags.map((f) => FLAG_BADGES[f] ?? f),
    ...(s.linkKind === "careers" ? ["Careers page, not this job"] : []),
    ...(s.linkKind === "hn-post" ? ["Hacker News post; no apply link"] : []),
  ];
  return (
    <div className="entry">
      <p className="muted">{s.company}</p>
      <h3>{s.title}</h3>
      <p>
        {s.locations.join("; ") || (s.remote ? "Remote" : "No location listed")}
        {s.pay && <> · {formatPay(s.pay)}</>}
        {" · "}
        <a href={s.applyUrl} target="_blank" rel="noopener noreferrer">
          Open the posting ↗
        </a>
      </p>
      {badges.length > 0 && (
        <p>
          {badges.map((b) => (
            <span key={b} className="badge">
              {b}
            </span>
          ))}
        </p>
      )}
      {s.description ? (
        <div className="description">{s.description}</div>
      ) : (
        <p className="muted">No description; the source lists only the title, as the ranker sees it.</p>
      )}
    </div>
  );
}

/** The next unlabeled entry after `at`, wrapping around, not counting `justLabeled`; `at` if there's none. */
function nextUnlabeled(entries: LabelEntryView[], at: number, justLabeled: string): number {
  for (let step = 1; step < entries.length; step++) {
    const i = (at + step) % entries.length;
    if (!entries[i]!.label && entries[i]!.id !== justLabeled) return i;
  }
  return at;
}
