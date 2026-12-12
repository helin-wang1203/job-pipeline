import { useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import type { z } from "zod";
import { jobStateSchema, jobViewSchema, tracksViewSchema, type JobView } from "../../src/server/schemas.js";

/** GETs an API route and validates the response with the schema the server shares. */
export async function getJson<T>(path: string, schema: z.ZodType<T>): Promise<T> {
  const res = await fetch(path);
  if (!res.ok) throw new Error(await errorText(res));
  return schema.parse(await res.json());
}

/** Sends a write (the browser adds the Origin header the server checks) and validates the reply. */
export async function sendJson<T>(method: "POST" | "PUT" | "DELETE", path: string, body: unknown, schema: z.ZodType<T>): Promise<T> {
  const res = await fetch(path, { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  if (!res.ok) throw new Error(await errorText(res));
  return schema.parse(await res.json());
}

async function errorText(res: Response): Promise<string> {
  const text = await res.text();
  try {
    const { error } = JSON.parse(text) as { error?: string };
    if (error) return error;
  } catch {
    // not JSON
  }
  return `${res.status} ${text}`;
}

/** The tracks this copy's config defines: ids in config order, and a label for any id (the id itself if it's no longer defined). */
export function useTracks(): { ids: string[]; label: (id: string) => string } {
  const { data } = useQuery({ queryKey: ["tracks"], queryFn: () => getJson("/api/tracks", tracksViewSchema) });
  const tracks = data?.tracks ?? [];
  return { ids: tracks.map((t) => t.id), label: (id) => tracks.find((t) => t.id === id)?.label ?? id };
}

/** The running job, or the last one to finish; polled faster while one runs. */
export function useJob() {
  return useQuery({
    queryKey: ["job"],
    queryFn: () => getJson("/api/job", jobStateSchema),
    refetchInterval: (q) => (q.state.data?.job?.status === "running" ? 1000 : 5000),
  });
}

/** A job's log, streamed as it runs and replayed from the start when the page opens mid-job. */
export function useJobLog(id: number | null): { lines: string[]; done: JobView | null } {
  const [lines, setLines] = useState<string[]>([]);
  const [done, setDone] = useState<JobView | null>(null);
  useEffect(() => {
    setLines([]);
    setDone(null);
    if (id === null) return;
    const source = new EventSource(`/api/job/${id}/log`);
    source.addEventListener("line", (e) => setLines((l) => [...l, JSON.parse(e.data) as string]));
    source.addEventListener("done", (e) => {
      setDone(jobViewSchema.parse(JSON.parse(e.data)));
      source.close();
    });
    source.addEventListener("gone", () => source.close());
    return () => source.close();
  }, [id]);
  return { lines, done };
}
