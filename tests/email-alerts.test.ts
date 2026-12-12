import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { Store } from "../src/db/store.js";
import { HttpClient } from "../src/http.js";
import { fetchAll } from "../src/sources/index.js";
import {
  isEmailSource,
  parseAlertMessages,
  parsedSenderDomains,
  siteFor,
  stripTracking,
  type AlertParser,
} from "../src/sources/email-alerts.js";
import { GmailClient, GMAIL_SCOPE, authRequest, decodeMessage, gmailCredentialsFromEnv, labelQuery, type EmailMessage } from "../src/sources/gmail.js";
import { signInForRefreshToken } from "../src/sources/gmail-auth.js";
import { fixture, realConfig } from "./helpers.js";

const config = realConfig();
const alerts = config.sources.email_alerts;
const CREDS = { clientId: "cid", clientSecret: "secret", refreshToken: "refresh" };

/** An HttpClient over a fake fetch that answers by URL and records every request. */
function fakeHttp(respond: (url: string, init: RequestInit) => unknown) {
  const requests: { url: string; method: string; auth: string | null; body: string | null }[] = [];
  const fetchImpl = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = String(input);
    requests.push({ url, method: init.method ?? "GET", auth: new Headers(init.headers).get("authorization"), body: (init.body as string) ?? null });
    return new Response(JSON.stringify(respond(url, init)), { status: 200 });
  }) as typeof fetch;
  const http = new HttpClient({ userAgent: "test", minIntervalMs: 1000, maxRetries: 0, timeoutMs: 1000, fetchImpl, sleep: async () => {} });
  return { http, requests };
}

function email(overrides: Partial<EmailMessage> = {}): EmailMessage {
  return {
    id: "m1",
    from: "LinkedIn Job Alerts <jobalerts-noreply@linkedin.com>",
    subject: "New jobs",
    receivedAt: "2026-10-29T12:00:00.000Z",
    html: "<p>owner@example.com</p>",
    text: null,
    ...overrides,
  };
}

describe("Gmail messages", () => {
  it("decodes headers and the HTML and plain-text bodies (shape from the API reference)", () => {
    const m = decodeMessage(fixture("gmail-message-docs-shape.json"));
    expect(m).toMatchObject({
      id: "18f0000000000001",
      from: "Example Job Alerts <jobalerts-noreply@e.example.com>",
      subject: "New jobs for Software Engineer",
      receivedAt: "2026-10-29T00:00:00.000Z",
    });
    expect(m.html).toContain("Example Robotics · Boston, MA — café");
    expect(m.text).toMatch(/^Software Engineer, New Grad\n/);
  });

  it("builds label searches, with an optional sender filter", () => {
    expect(labelQuery("job-alerts", 3)).toBe("label:job-alerts newer_than:3d");
    expect(labelQuery("Jobs/Alerts 2026", 7, ["linkedin.com", "indeed.com"])).toBe(
      "label:Jobs-Alerts-2026 newer_than:7d from:(linkedin.com OR indeed.com)",
    );
  });

  it("needs all three credentials", () => {
    expect(gmailCredentialsFromEnv({ GMAIL_CLIENT_ID: "a", GMAIL_CLIENT_SECRET: "b" })).toBeNull();
    expect(gmailCredentialsFromEnv({ GMAIL_CLIENT_ID: "a", GMAIL_CLIENT_SECRET: "b", GMAIL_REFRESH_TOKEN: "c" })).toEqual({
      clientId: "a", clientSecret: "b", refreshToken: "c",
    });
  });

  it("refreshes the access token once, sends it on every call, and pages through results", async () => {
    const { http, requests } = fakeHttp((url) => {
      if (url.includes("oauth2.googleapis.com")) return { access_token: "AT", expires_in: 3600 };
      if (url.includes("pageToken=p2")) return { messages: [{ id: "c" }] };
      if (url.includes("/messages?")) return { messages: [{ id: "a" }, { id: "b" }], nextPageToken: "p2" };
      return fixture("gmail-message-docs-shape.json");
    });
    const gmail = new GmailClient(http, CREDS);
    expect(await gmail.listMessageIds("label:job-alerts newer_than:3d", 10)).toEqual(["a", "b", "c"]);
    await gmail.getMessage("a");
    const token = requests.filter((r) => r.url.includes("oauth2"));
    expect(token).toHaveLength(1);
    expect(token[0]).toMatchObject({ method: "POST" });
    expect(new URLSearchParams(token[0]!.body!).get("grant_type")).toBe("refresh_token");
    const api = requests.filter((r) => r.url.includes("gmail.googleapis.com"));
    expect(api.map((r) => r.auth)).toEqual(["Bearer AT", "Bearer AT", "Bearer AT"]);
    expect(api[0]!.url).toContain(`q=${encodeURIComponent("label:job-alerts newer_than:3d").replace(/%20/g, "+")}`);
    expect(api[2]!.url).toMatch(/\/messages\/a\?format=full$/);
  });

  it("stops listing at max", async () => {
    const { http } = fakeHttp((url) =>
      url.includes("oauth2") ? { access_token: "AT", expires_in: 3600 } : { messages: [{ id: "a" }, { id: "b" }], nextPageToken: "more" },
    );
    expect(await new GmailClient(http, CREDS).listMessageIds("q", 2)).toEqual(["a", "b"]);
  });
});

describe("sign-in", () => {
  it("asks only for read-only access, with PKCE", () => {
    const req = authRequest("cid", "http://127.0.0.1:5555");
    const u = new URL(req.url);
    expect(u.searchParams.get("scope")).toBe(GMAIL_SCOPE);
    expect(GMAIL_SCOPE).toBe("https://www.googleapis.com/auth/gmail.readonly");
    expect(u.searchParams.get("access_type")).toBe("offline");
    expect(u.searchParams.get("code_challenge")).toBe(createHash("sha256").update(req.verifier).digest("base64url"));
    expect(u.searchParams.get("state")).toBe(req.state);
  });

  it("waits for the browser redirect, checks state, and exchanges the code", async () => {
    const { http, requests } = fakeHttp(() => ({ access_token: "AT", expires_in: 3600, refresh_token: "RT" }));
    const logs: string[] = [];
    let link = "";
    const done = signInForRefreshToken(http, { clientId: "cid", clientSecret: "secret" }, (msg) => {
      logs.push(msg);
      if (msg.startsWith("https://accounts.google.com/")) link = msg.trim();
    });
    await new Promise((r) => setTimeout(r, 50));
    const u = new URL(link);
    const redirect = u.searchParams.get("redirect_uri")!;
    // A request with the wrong state is refused, and fails the sign-in.
    const refused = expect(done).rejects.toThrow(/didn't match/);
    const bad = await fetch(`${redirect}/?code=evil&state=wrong`);
    expect(bad.status).toBe(400);
    await refused;

    const second = signInForRefreshToken(http, { clientId: "cid", clientSecret: "secret" }, (msg) => {
      if (msg.startsWith("https://accounts.google.com/")) link = msg.trim();
    });
    await new Promise((r) => setTimeout(r, 50));
    const u2 = new URL(link);
    const ok = await fetch(`${u2.searchParams.get("redirect_uri")}/?code=good&state=${u2.searchParams.get("state")}`);
    expect(ok.status).toBe(200);
    expect(await second).toBe("RT");
    const exchange = new URLSearchParams(requests.at(-1)!.body!);
    expect(exchange.get("grant_type")).toBe("authorization_code");
    expect(exchange.get("code")).toBe("good");
    expect(exchange.get("code_verifier")).toBeTruthy();
  });
});

describe("alert emails", () => {
  it("matches senders by domain, including subdomains", () => {
    expect(siteFor("LinkedIn <jobalerts-noreply@linkedin.com>", alerts.senders)).toBe("linkedin");
    expect(siteFor("Indeed <alert@match.indeed.com>", alerts.senders)).toBe("indeed");
    expect(siteFor("handshake@mail.joinhandshake.com", alerts.senders)).toBe("handshake");
    expect(siteFor("Phish <alerts@linkedin.com.evil.example>", alerts.senders)).toBeNull();
    expect(siteFor("Friend <friend@example.com>", alerts.senders)).toBeNull();
  });

  it("strips utm tracking from links", () => {
    expect(stripTracking("https://jobs.example.com/view/1?utm_source=alert&utm_medium=email&ref=x")).toBe("https://jobs.example.com/view/1?ref=x");
  });

  it("turns parsed jobs into postings that keep nothing from the email itself", () => {
    const parser: AlertParser = () => [
      { title: " Software Engineer ", company: "Example Robotics", location: ["Boston, MA", " "], url: "https://jobs.example.com/1?utm_source=x" },
      { title: "Data Analyst", company: "Acme", location: ["Remote"], url: "https://boards.greenhouse.io/acme/jobs/2" },
    ];
    const r = parseAlertMessages(
      [email(), email({ id: "m2", from: "Indeed <alert@indeed.com>" }), email({ id: "m3", from: "someone@example.com" })],
      alerts,
      { linkedin: parser },
    );
    expect(r.awaitingParser).toEqual({ indeed: 1 });
    expect(r.unknownSender).toBe(1);
    expect(r.postings).toHaveLength(2);
    const [a, b] = r.postings;
    expect(a!.posting).toMatchObject({
      source: "email-linkedin",
      sourceUrl: "https://mail.google.com/mail/#all/m1",
      applyUrl: "https://jobs.example.com/1",
      title: "Software Engineer",
      location: ["Boston, MA"],
      postedAt: "2026-10-29T12:00:00.000Z",
      descriptionText: "",
      raw: { site: "linkedin", messageId: "m1" },
    });
    expect(a!.hints).toEqual({ earlyCareer: true });
    expect(b!.posting).toMatchObject({ remote: true, ats: "greenhouse" });
    expect(JSON.stringify(r.postings)).not.toContain("owner@example.com");
    expect(isEmailSource(a!.posting.source)).toBe(true);
  });

  it("fetches nothing without credentials or before any site has a parser", async () => {
    const { http, requests } = fakeHttp(() => ({}));
    const quiet = { ...config, watchlist: { companies: [] }, sources: { ...config.sources, simplify_newgrad: { ...config.sources.simplify_newgrad, enabled: false }, hn_whoishiring: { ...config.sources.hn_whoishiring, enabled: false } } };
    const env = { GMAIL_CLIENT_ID: "a", GMAIL_CLIENT_SECRET: "b", GMAIL_REFRESH_TOKEN: "c" };
    expect(parsedSenderDomains(alerts)).toEqual([]);
    await fetchAll(http, quiet, env);
    await fetchAll(http, quiet, {});
    expect(requests).toEqual([]);
    expect(parsedSenderDomains(alerts, { indeed: () => [] })).toEqual(["indeed.com"]);
  });
});

describe("closing postings seen in alert emails", () => {
  it("ignores email sources: they neither close a posting nor keep it open", () => {
    const store = new Store(":memory:");
    try {
      const insert = store.db.prepare(
        `INSERT INTO postings (id, company, title, locations, apply_url, status, first_seen_at, last_seen_at)
         VALUES (?, 'Co', ?, '[]', 'u', 'included', '2026-10-20T00:00:00.000Z', '2026-10-20T00:00:00.000Z')`,
      );
      const source = store.db.prepare("INSERT INTO posting_sources VALUES (?, ?, ?, 'u', ?, 't0', 't0')");
      insert.run("email-only", "A");
      source.run("email-only", "email-linkedin", "https://mail.google.com/mail/#all/m1", "n1");
      insert.run("both", "B");
      source.run("both", "email-linkedin", "https://mail.google.com/mail/#all/m1", "n2");
      source.run("both", "simplify-newgrad", "repo", "n3");
      const fetched = [{ source: "simplify-newgrad", sourceUrl: null, count: 10 }];
      expect(store.closeUnseen(fetched, new Date("2026-10-30T00:00:00Z"), isEmailSource)).toBe(1);
      const closed = store.db.prepare("SELECT id FROM postings WHERE closed_at IS NOT NULL").all();
      expect(closed).toEqual([{ id: "both" }]);
    } finally {
      store.close();
    }
  });
});
