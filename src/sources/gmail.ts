import { randomBytes, createHash } from "node:crypto";
import { z } from "zod";
import type { HttpClient } from "../http.js";

/** Read-only: the pipeline can list and read messages, never send, change, or delete them. */
export const GMAIL_SCOPE = "https://www.googleapis.com/auth/gmail.readonly";

const TOKEN_URL = "https://oauth2.googleapis.com/token";
const AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const API = "https://gmail.googleapis.com/gmail/v1/users/me";

export type GmailCredentials = { clientId: string; clientSecret: string; refreshToken: string };

/** Credentials from env, or null when any is missing (the source is then skipped). */
export function gmailCredentialsFromEnv(env: NodeJS.ProcessEnv = process.env): GmailCredentials | null {
  const clientId = env.GMAIL_CLIENT_ID?.trim();
  const clientSecret = env.GMAIL_CLIENT_SECRET?.trim();
  const refreshToken = env.GMAIL_REFRESH_TOKEN?.trim();
  return clientId && clientSecret && refreshToken ? { clientId, clientSecret, refreshToken } : null;
}

// Shapes from the Gmail API reference (users.messages.list / users.messages.get,
// format=full) and Google's OAuth token endpoint. Not yet checked against a
// live call: replace tests/fixtures/gmail-*.json with trimmed real responses
// on the first run with credentials.
const tokenSchema = z.looseObject({ access_token: z.string(), expires_in: z.number() });
const listSchema = z.looseObject({
  messages: z.array(z.looseObject({ id: z.string() })).default([]),
  nextPageToken: z.string().optional(),
});
type Part = {
  mimeType: string;
  headers?: { name: string; value: string }[];
  body?: { data?: string };
  parts?: Part[];
};
const partSchema: z.ZodType<Part> = z.lazy(() =>
  z.looseObject({
    mimeType: z.string(),
    headers: z.array(z.looseObject({ name: z.string(), value: z.string() })).optional(),
    body: z.looseObject({ data: z.string().optional() }).optional(),
    parts: z.array(partSchema).optional(),
  }),
);
export const gmailMessageSchema = z.looseObject({ id: z.string(), internalDate: z.string(), payload: partSchema });

/** One decoded email. Kept in memory only; never written to the database. */
export type EmailMessage = {
  id: string;
  from: string;
  subject: string;
  receivedAt: string;
  html: string | null;
  text: string | null;
};

/** Decodes a users.messages.get (format=full) response: headers plus the first HTML and plain-text bodies. */
export function decodeMessage(payload: unknown): EmailMessage {
  const m = gmailMessageSchema.parse(payload);
  const header = (name: string) => m.payload.headers?.find((h) => h.name.toLowerCase() === name)?.value ?? "";
  const bodies: Record<string, string | null> = { "text/html": null, "text/plain": null };
  const walk = (p: Part) => {
    if (p.mimeType in bodies && bodies[p.mimeType] === null && p.body?.data) {
      bodies[p.mimeType] = Buffer.from(p.body.data, "base64url").toString("utf8");
    }
    p.parts?.forEach(walk);
  };
  walk(m.payload);
  return {
    id: m.id,
    from: header("from"),
    subject: header("subject"),
    receivedAt: new Date(Number(m.internalDate)).toISOString(),
    html: bodies["text/html"]!,
    text: bodies["text/plain"]!,
  };
}

/**
 * Gmail search for a label's messages from the last `days` days, optionally
 * only from some sender domains. Spaces and slashes in label names become
 * dashes, as Gmail search expects.
 */
export function labelQuery(label: string, days: number, fromDomains: string[] = []): string {
  const q = `label:${label.trim().replace(/[\s/]+/g, "-")} newer_than:${days}d`;
  return fromDomains.length ? `${q} from:(${fromDomains.join(" OR ")})` : q;
}

/** Minimal Gmail API client: exchanges the refresh token for an access token, then lists and reads messages. */
export class GmailClient {
  private token: { value: string; expiresAt: number } | null = null;

  constructor(
    private readonly http: HttpClient,
    private readonly creds: GmailCredentials,
    private readonly now: () => number = Date.now,
  ) {}

  private async auth(): Promise<Record<string, string>> {
    if (!this.token || this.token.expiresAt <= this.now() + 60_000) {
      const t = tokenSchema.parse(
        await this.http.postFormJson(TOKEN_URL, {
          client_id: this.creds.clientId,
          client_secret: this.creds.clientSecret,
          refresh_token: this.creds.refreshToken,
          grant_type: "refresh_token",
        }),
      );
      this.token = { value: t.access_token, expiresAt: this.now() + t.expires_in * 1000 };
    }
    return { Authorization: `Bearer ${this.token.value}` };
  }

  /** Ids of messages matching `query`, newest first, up to `max`. */
  async listMessageIds(query: string, max: number): Promise<string[]> {
    const ids: string[] = [];
    let pageToken: string | undefined;
    do {
      const params = new URLSearchParams({ q: query, maxResults: String(Math.min(max - ids.length, 100)) });
      if (pageToken) params.set("pageToken", pageToken);
      const page = listSchema.parse(await this.http.getJson(`${API}/messages?${params}`, await this.auth()));
      ids.push(...page.messages.map((m) => m.id));
      pageToken = page.nextPageToken;
    } while (pageToken && ids.length < max);
    return ids.slice(0, max);
  }

  async getMessage(id: string): Promise<EmailMessage> {
    return decodeMessage(await this.http.getJson(`${API}/messages/${encodeURIComponent(id)}?format=full`, await this.auth()));
  }
}

/** The pieces of a loopback OAuth sign-in (`pnpm run pipeline gmail-auth`), with PKCE. */
export function authRequest(clientId: string, redirectUri: string): { url: string; state: string; verifier: string } {
  const state = randomBytes(16).toString("hex");
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const params = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: "code",
    scope: GMAIL_SCOPE,
    // offline + consent: Google returns a refresh token every time, not just the first.
    access_type: "offline",
    prompt: "consent",
    state,
    code_challenge: challenge,
    code_challenge_method: "S256",
  });
  return { url: `${AUTH_URL}?${params}`, state, verifier };
}

/** Exchanges the sign-in's authorization code for a refresh token. */
export async function exchangeCode(
  http: HttpClient,
  req: { clientId: string; clientSecret: string; code: string; redirectUri: string; verifier: string },
): Promise<string> {
  const t = z.looseObject({ refresh_token: z.string().optional() }).parse(
    await http.postFormJson(TOKEN_URL, {
      client_id: req.clientId,
      client_secret: req.clientSecret,
      code: req.code,
      redirect_uri: req.redirectUri,
      code_verifier: req.verifier,
      grant_type: "authorization_code",
    }),
  );
  if (!t.refresh_token) throw new Error("Google returned no refresh token; run gmail-auth again");
  return t.refresh_token;
}
