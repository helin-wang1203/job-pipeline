import { useQuery } from "@tanstack/react-query";
import { healthSchema, type LoadState } from "../../src/server/schemas.js";
import { getJson } from "./api.js";

const FILES = [
  ["config", "Config (config/*.yaml)"],
  ["templates", "Templates (profile/templates/)"],
  ["bank", "Experience bank"],
] as const;

export function Files() {
  const health = useQuery({ queryKey: ["health"], queryFn: () => getJson("/api/health", healthSchema), refetchInterval: 5000 });
  return (
    <section>
      <h2>Watched files</h2>
      {health.isPending && <p className="muted">Loading…</p>}
      {health.error && <p className="error">Can't reach the server: {health.error.message}</p>}
      {health.data && (
        <ul className="files">
          {FILES.map(([key, label]) => (
            <FileRow key={key} label={label} state={health.data[key]} />
          ))}
        </ul>
      )}
    </section>
  );
}

function FileRow({ label, state }: { label: string; state: LoadState }) {
  const loaded = state.loadedAt ? `loaded ${new Date(state.loadedAt).toLocaleTimeString()}` : "never loaded";
  return (
    <li>
      <span className={state.error ? "dot bad" : "dot ok"} aria-hidden />
      <strong>{label}</strong> <span className="muted">{loaded}</span>
      {state.error && (
        <>
          <p className="muted">The latest reload failed{state.loadedAt ? "; still using the copy loaded before" : ""}:</p>
          <pre className="error">{state.error}</pre>
        </>
      )}
    </li>
  );
}
