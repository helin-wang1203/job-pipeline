import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState, type FormEvent } from "react";
import { addSummarySchema, budgetSchema, jobStateSchema, type AddRequest, type JobView } from "../../src/server/schemas.js";
import type { Track } from "../../src/types.js";
import { getJson, sendJson, useJob, useJobLog, useTracks } from "./api.js";

const PASTE_HINT = `company: Example Co
title: Hardware Engineer, New Grad
url: https://example.com/careers/123
location: Boston, MA; Remote
posted: 2026-11-01

(the description, copied from the page)`;

export function Add() {
  const tracks = useTracks();
  const queryClient = useQueryClient();
  const [kind, setKind] = useState<"link" | "paste">("link");
  const [link, setLink] = useState("");
  const [company, setCompany] = useState("");
  const [text, setText] = useState("");
  const [track, setTrack] = useState<Track | "">("");
  const [shortlist, setShortlist] = useState(false);
  const [score, setScore] = useState(true);

  const job = useJob();
  const budget = useQuery({ queryKey: ["budget"], queryFn: () => getJson("/api/budget", budgetSchema) });
  const current = job.data?.job ?? null;
  const running = current?.status === "running";
  // Show the newest add job, including one started before this page opened.
  const shownId = current?.kind === "add" ? current.id : null;
  const log = useJobLog(shownId);

  const start = useMutation({
    mutationFn: (req: AddRequest) => sendJson("POST", "/api/jobs/add", req, jobStateSchema),
    onSuccess: (data) => queryClient.setQueryData(["job"], data),
  });

  useEffect(() => {
    if (!log.done) return;
    void queryClient.invalidateQueries({ queryKey: ["job"] });
    void queryClient.invalidateQueries({ queryKey: ["rankings"] });
    void queryClient.invalidateQueries({ queryKey: ["budget"] });
  }, [log.done, queryClient]);

  const submit = (e: FormEvent) => {
    e.preventDefault();
    const input = kind === "link" ? { kind, link: link.trim(), company: company.trim() || undefined } : { kind, text };
    start.mutate({ input, track: track || null, shortlist, score });
  };

  const spent = budget.data;
  const overBudget = spent?.capUsd != null && spent.spentUsd >= spent.capUsd;

  return (
    <section className="add">
      <h2>Add a posting</h2>
      <p className="muted">For roles the daily run missed. The filters set its track and badges but never leave it out; it's scored right away unless you untick that.</p>
      <form onSubmit={submit}>
        <div className="tabs" role="radiogroup" aria-label="Source">
          <label>
            <input type="radio" checked={kind === "link"} onChange={() => setKind("link")} /> Job link (Greenhouse, Lever, Ashby)
          </label>
          <label>
            <input type="radio" checked={kind === "paste"} onChange={() => setKind("paste")} /> Paste the posting
          </label>
        </div>
        {kind === "link" ? (
          <>
            <label className="field">
              Job link
              <input type="url" required placeholder="https://jobs.ashbyhq.com/…" value={link} onChange={(e) => setLink(e.target.value)} />
            </label>
            <label className="field">
              Company <span className="muted">(optional; Lever and Ashby links don't name it)</span>
              <input value={company} onChange={(e) => setCompany(e.target.value)} />
            </label>
          </>
        ) : (
          <label className="field">
            Posting <span className="muted">(header lines, a blank line, then the description)</span>
            <textarea required rows={12} placeholder={PASTE_HINT} value={text} onChange={(e) => setText(e.target.value)} />
          </label>
        )}
        <div className="controls">
          <select value={track} onChange={(e) => setTrack(e.target.value as Track | "")} aria-label="Track">
            <option value="">Track: from keywords</option>
            {tracks.ids.map((t) => (
              <option key={t} value={t}>
                {tracks.label(t)}
              </option>
            ))}
          </select>
          <label>
            <input type="checkbox" checked={shortlist} onChange={(e) => setShortlist(e.target.checked)} /> Shortlist it
          </label>
          <label>
            <input type="checkbox" checked={score} onChange={(e) => setScore(e.target.checked)} /> Score it
          </label>
        </div>
        {spent && (
          <p className={overBudget ? "notice" : "muted"}>
            LLM budget this month: ${spent.spentUsd.toFixed(2)}
            {spent.capUsd !== null && <> of ${spent.capUsd.toFixed(2)}</>}
            {score && overBudget ? ". The cap is reached, so it won't be scored." : "."}
          </p>
        )}
        <button type="submit" disabled={running || start.isPending}>
          {running ? "A job is running…" : "Add"}
        </button>
        {start.error && <p className="error">{start.error.message}</p>}
      </form>

      {shownId !== null && current && <JobPanel job={log.done ?? current} lines={log.lines} />}
    </section>
  );
}

function JobPanel({ job, lines }: { job: JobView; lines: string[] }) {
  const tracks = useTracks();
  const summary = job.status === "succeeded" ? addSummarySchema.safeParse(job.summary) : null;
  const s = summary?.success ? summary.data : null;
  return (
    <div className="job">
      <h3>
        {job.label} <span className={`badge ${job.status === "failed" ? "closed" : "status"}`}>{job.status}</span>
      </h3>
      {s && (
        <div className="result">
          <p>
            <strong>
              {s.merged ? "Updated" : "Added"}: {s.company} — {s.title}
            </strong>{" "}
            <span className="muted">({s.locations.join("; ") || "no location"})</span>
          </p>
          <p>
            {tracks.label(s.track)}
            {s.crossover && " · crossover"}
            {s.flags.length > 0 && ` · ${s.flags.join(", ")}`}
            {s.status && ` · ${s.status.replace("_", " ")}`}
          </p>
          {s.wouldExclude && <p className="notice">The filters would have left this out ({s.wouldExclude}); it was added because you chose it.</p>}
          {s.score ? (
            <p>
              <strong>Fit {s.score.fit}</strong>: {s.score.one_line_pitch}
            </p>
          ) : (
            <p className="muted">Not scored.</p>
          )}
          {s.notes.map((n, i) => (
            <p key={i} className="muted">
              Note: {n}
            </p>
          ))}
          <p>
            <a href="/">See it in Rankings</a>
          </p>
        </div>
      )}
      {job.error && <pre className="error">{job.error}</pre>}
      {lines.length > 0 && (
        <details open={job.status === "running"}>
          <summary className="muted">Log ({lines.length} lines)</summary>
          <pre className="log">{lines.join("\n")}</pre>
        </details>
      )}
    </div>
  );
}
