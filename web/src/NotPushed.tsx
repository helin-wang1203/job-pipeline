import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import { repoStatusSchema } from "../../src/server/schemas.js";
import { getJson, sendJson } from "./api.js";

/**
 * The "not pushed" banner. The daily run reads labels and the bank from main on GitHub, so what counts is
 * what's pushed: uncommitted changes and unpushed commits both show. Opening the view asks the
 * server to fetch origin/main (at most every five minutes), which shows batches the daily run added.
 */
export function NotPushed() {
  const queryClient = useQueryClient();
  const status = useQuery({ queryKey: ["git-status"], queryFn: () => getJson("/api/git/status", repoStatusSchema) });
  const fetchRemote = useMutation({
    mutationFn: () => sendJson("POST", "/api/git/fetch", {}, repoStatusSchema),
    onSuccess: (data) => queryClient.setQueryData(["git-status"], data),
  });
  const { mutate } = fetchRemote;
  useEffect(() => mutate(), [mutate]);

  const s = status.data;
  if (status.error) return <p className="notice">Couldn't read git: {status.error.message}</p>;
  if (!s) return null;
  if (s.error) return <p className="notice">Couldn't read git, so changes that aren't pushed can't be shown: {s.error}</p>;
  const unpushed = s.uncommitted.length > 0 || (s.ahead ?? 0) > 0;
  return (
    <div className="banner">
      {unpushed && (
        <p className="notice">
          <strong>Not pushed.</strong>
          {s.uncommitted.length > 0 && (
            <>
              {" "}
              {s.uncommitted.length === 1 ? "1 file isn't" : `${s.uncommitted.length} files aren't`} committed:{" "}
              {s.uncommitted.map((f, i) => (
                <code key={f}>
                  {i > 0 && ", "}
                  {f}
                </code>
              ))}
              .
            </>
          )}
          {(s.ahead ?? 0) > 0 && <> {s.ahead === 1 ? "1 commit on main isn't" : `${s.ahead} commits on main aren't`} pushed.</>} The daily run
          reads labels and the bank from main on GitHub, and sends a new label batch only when every batch there is labeled.
        </p>
      )}
      {(s.behind ?? 0) > 0 && (
        <p className="notice">
          GitHub's main has {s.behind === 1 ? "1 commit" : `${s.behind} commits`} you don't have
          {s.newBatches.length > 0 && (
            <>
              , with new label {s.newBatches.length === 1 ? "batch" : "batches"} {s.newBatches.map((f) => <code key={f}>{f} </code>)}
            </>
          )}
          . Run <code>git pull --rebase</code> before pushing.
        </p>
      )}
      {s.fetchError && <p className="notice">Couldn't check GitHub, so this may be out of date: {s.fetchError}</p>}
      {!unpushed && !s.behind && !s.fetchError && (
        <p className="muted small">
          Labels and the bank are committed and pushed{s.fetchedAt ? `; checked GitHub at ${new Date(s.fetchedAt).toLocaleTimeString()}` : ""}.
          {fetchRemote.isPending && " Checking GitHub…"}
        </p>
      )}
    </div>
  );
}
