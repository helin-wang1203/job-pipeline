import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { budgetSchema, jobStateSchema, pipelineSchema, type PipelineView, type RunView } from "../../src/server/schemas.js";
import { getJson, sendJson, useJob, useJobLog } from "./api.js";
import { Files } from "./Files.js";
import { formatDate } from "./format.js";

export function Health() {
  const queryClient = useQueryClient();
  const pipeline = useQuery({ queryKey: ["pipeline"], queryFn: () => getJson("/api/pipeline", pipelineSchema) });
  const budget = useQuery({ queryKey: ["budget"], queryFn: () => getJson("/api/budget", budgetSchema) });
  const job = useJob().data?.job ?? null;
  const running = job?.status === "running";
  const pullId = job?.kind === "pull" ? job.id : null;
  const log = useJobLog(pullId);
  const pull = useMutation({
    mutationFn: () => sendJson("POST", "/api/jobs/pull", {}, jobStateSchema),
    onSuccess: (data) => queryClient.setQueryData(["job"], data),
  });
  const shown = log.done ?? (job?.kind === "pull" ? job : null);

  return (
    <section className="health">
      <h2>Pull state</h2>
      <p className="muted">
        Replaces the local database with the daily run's copy from the <code>state</code> branch, keeping your statuses and the postings you added
        by hand.
      </p>
      <button onClick={() => pull.mutate()} disabled={running || pull.isPending}>
        {running ? (job?.kind === "pull" ? "Pulling…" : "A job is running…") : "Pull state"}
      </button>
      {pull.error && <p className="error">{pull.error.message}</p>}
      {shown && (
        <div className="job">
          <p>
            {shown.label}: <span className={`badge ${shown.status === "failed" ? "closed" : "status"}`}>{shown.status}</span>{" "}
            {shown.finishedAt && <span className="muted">{new Date(shown.finishedAt).toLocaleTimeString()}</span>}
          </p>
          {shown.error && <pre className="error">{shown.error}</pre>}
          {log.lines.length > 0 && <pre className="log">{log.lines.join("\n")}</pre>}
        </div>
      )}

      <h2>LLM budget</h2>
      {budget.data && (
        <p>
          ${budget.data.spentUsd.toFixed(2)} used this month (UTC)
          {budget.data.capUsd !== null && <> of ${budget.data.capUsd.toFixed(2)}</>}, by this database's log. A pull carries local tailoring and
          add spend into the daily run's log, so the cap counts both.
        </p>
      )}

      {pipeline.error && <p className="error">{pipeline.error.message}</p>}
      {pipeline.data && (
        <>
          <h2>Ranker</h2>
          <RankerStatus ranker={pipeline.data.ranker} />
          <h2>Recent runs</h2>
          <Runs runs={pipeline.data.runs} />
        </>
      )}

      <Files />
    </section>
  );
}

function RankerStatus({ ranker }: { ranker: PipelineView["ranker"] }) {
  const enabled = ranker.enabledNow === null ? "" : ranker.enabledNow ? " The ranker is enabled in config/scoring.yaml." : " The ranker is off in config/scoring.yaml.";
  if (!ranker.used) return <p className="muted">No score run yet.{enabled}</p>;
  const when = `Score run #${ranker.runId}, ${formatDate(ranker.runAt)}`;
  if (ranker.used === "model") return <p>{when}: ranked by the learned ranker.{enabled}</p>;
  if (ranker.used === "similarity") return <p>{when}: ranked by similarity; the ranker wasn't enabled.{enabled}</p>;
  return (
    <>
      <p className="notice">{when}: the learned ranker failed, so similarity ranked instead.{enabled}</p>
      <pre className="error">{ranker.reason}</pre>
    </>
  );
}

/** Counts worth a glance per command; the rest stay in the row's details. */
const KEY_COUNTS: Record<string, string[]> = {
  fetch: ["fetched", "inserted", "included", "closed", "sourceErrors"],
  score: ["candidates", "scored", "scoreErrors", "costUsd"],
  digest: ["postings", "emailed"],
  tailor: ["attempts", "ok", "costUsd"],
};

function Runs({ runs }: { runs: RunView[] }) {
  if (!runs.length) return <p className="muted">No runs recorded.</p>;
  return (
    <div className="table-wrap">
      <table className="runs">
        <thead>
          <tr>
            <th>Run</th>
            <th>Started</th>
            <th>Took</th>
            <th>Counts</th>
            <th>Errors</th>
          </tr>
        </thead>
        <tbody>
          {runs.map((r) => (
            <tr key={r.id}>
              <td>
                #{r.id} {r.command}
              </td>
              <td className="num">{new Date(r.startedAt).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}</td>
              <td className="num">{r.finishedAt ? duration(r.startedAt, r.finishedAt) : <span className="notice">unfinished</span>}</td>
              <td>
                {(KEY_COUNTS[r.command] ?? Object.keys(r.counts))
                  .filter((k) => r.counts[k] !== undefined)
                  .map((k) => `${k} ${k === "costUsd" ? `$${r.counts[k]!.toFixed(3)}` : r.counts[k]}`)
                  .join(" · ")}
              </td>
              <td>
                {r.errors.length === 0 ? (
                  <span className="muted">none</span>
                ) : (
                  <details>
                    <summary className="error">
                      {r.errors.length} error{r.errors.length > 1 ? "s" : ""}
                    </summary>
                    <ul className="small">
                      {r.errors.map((e, i) => (
                        <li key={i}>
                          <strong>{e.source}</strong> {e.target}: {e.message}
                        </li>
                      ))}
                    </ul>
                  </details>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function duration(from: string, to: string): string {
  const s = Math.round((Date.parse(to) - Date.parse(from)) / 1000);
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`;
}
