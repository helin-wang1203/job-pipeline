import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState, type MouseEvent } from "react";
import { Add } from "./Add.js";
import { useJob } from "./api.js";
import { Bank } from "./Bank.js";
import { Board } from "./Board.js";
import { Health } from "./Health.js";
import { Label } from "./Label.js";
import { confirmLeave } from "./nav.js";
import { Packet } from "./Packet.js";
import { Rankings } from "./Rankings.js";

const VIEWS = [
  { path: "/", label: "Rankings", view: Rankings },
  { path: "/board", label: "Board", view: Board },
  { path: "/label", label: "Label", view: Label },
  { path: "/bank", label: "Bank", view: Bank },
  { path: "/add", label: "Add posting", view: Add },
  { path: "/health", label: "Health", view: Health },
] as const;

/** A few views don't need a router: the path picks one, and the server serves the UI for any path. */
export function App() {
  const [path, setPath] = useState(location.pathname);
  useEffect(() => {
    const onPop = () => setPath(location.pathname);
    addEventListener("popstate", onPop);
    return () => removeEventListener("popstate", onPop);
  }, []);
  const go = (e: MouseEvent, to: string) => {
    e.preventDefault();
    if (!confirmLeave()) return;
    history.pushState(null, "", to);
    setPath(to);
  };
  const job = useJob().data?.job;
  // When a job ends, anything may have changed (a pull replaces the whole database), so refetch every view.
  const queryClient = useQueryClient();
  const wasRunning = useRef<number | null>(null);
  useEffect(() => {
    if (job?.status === "running") wasRunning.current = job.id;
    else if (wasRunning.current !== null) {
      wasRunning.current = null;
      void queryClient.invalidateQueries();
    }
  }, [job?.id, job?.status, queryClient]);
  // /packet/<posting id> opens one posting's packet; it has no nav entry of its own.
  const packetId = /^\/packet\/([0-9a-f]{8,64})$/.exec(path)?.[1] ?? null;
  const current = packetId ? null : (VIEWS.find((v) => v.path === path) ?? VIEWS[0]);
  const View = current?.view ?? null;
  return (
    <main>
      <header className="top">
        <h1>Job Pipeline</h1>
        <nav>
          {VIEWS.map((v) => (
            <a key={v.path} href={v.path} aria-current={v === current ? "page" : undefined} onClick={(e) => go(e, v.path)}>
              {v.label}
            </a>
          ))}
        </nav>
        {job?.status === "running" && (
          <span className="running" role="status">
            Running: {job.label}
          </span>
        )}
      </header>
      {packetId ? <Packet key={packetId} id={packetId} /> : View && <View />}
    </main>
  );
}
