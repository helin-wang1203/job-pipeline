import { describe, expect, it } from "vitest";
import { HttpClient, HttpError } from "../src/http.js";

function harness(responses: (number | Error)[]) {
  let clock = 0;
  const calls: { url: string; at: number; ua: string | null }[] = [];
  const sleeps: number[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(input), at: clock, ua: new Headers(init?.headers).get("user-agent") });
    const next = responses.shift() ?? 200;
    if (next instanceof Error) throw next;
    return new Response(JSON.stringify({ ok: true }), { status: next });
  }) as typeof fetch;
  const client = new HttpClient({
    userAgent: "test-agent/1.0",
    minIntervalMs: 1000,
    maxRetries: 3,
    timeoutMs: 5000,
    fetchImpl,
    now: () => clock,
    sleep: async (ms) => {
      sleeps.push(ms);
      clock += ms;
    },
  });
  return { client, calls, sleeps };
}

describe("HttpClient", () => {
  it("sends a descriptive User-Agent", async () => {
    const { client, calls } = harness([200]);
    await client.getJson("https://a.example/x");
    expect(calls[0]!.ua).toBe("test-agent/1.0");
  });

  it("spaces requests to the same host at least 1s apart", async () => {
    const { client, calls } = harness([200, 200, 200]);
    await Promise.all([client.get("https://a.example/1"), client.get("https://a.example/2"), client.get("https://a.example/3")]);
    const times = calls.map((c) => c.at);
    expect(times[1]! - times[0]!).toBeGreaterThanOrEqual(1000);
    expect(times[2]! - times[1]!).toBeGreaterThanOrEqual(1000);
  });

  it("does not delay requests to different hosts", async () => {
    const { client, sleeps } = harness([200, 200]);
    await Promise.all([client.get("https://a.example/1"), client.get("https://b.example/1")]);
    expect(sleeps).toEqual([]);
  });

  it("retries 429 and 5xx with exponential backoff", async () => {
    const { client, calls, sleeps } = harness([429, 503, 200]);
    await client.get("https://a.example/x");
    expect(calls).toHaveLength(3);
    // backoff 2s then 4s (the per-host spacing is already satisfied by then)
    expect(sleeps).toEqual([2000, 4000]);
  });

  it("gives up after maxRetries", async () => {
    const { client, calls } = harness([500, 500, 500, 500, 500]);
    await expect(client.get("https://a.example/x")).rejects.toBeInstanceOf(HttpError);
    expect(calls).toHaveLength(4);
  });

  it("does not retry other 4xx", async () => {
    const { client, calls } = harness([404]);
    await expect(client.get("https://a.example/x")).rejects.toThrow("HTTP 404");
    expect(calls).toHaveLength(1);
  });

  it("retries network errors", async () => {
    const { client, calls } = harness([new TypeError("fetch failed"), 200]);
    await client.get("https://a.example/x");
    expect(calls).toHaveLength(2);
  });
});
