import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { HttpClient } from "../http.js";
import { authRequest, exchangeCode } from "./gmail.js";

const TIMEOUT_MS = 5 * 60_000;

/**
 * One-time sign-in for a refresh token (the "installed app" loopback flow):
 * serves a page on 127.0.0.1, prints Google's consent link, and waits for the
 * owner to approve read-only access in their browser. The owner signs in;
 * nothing here sees their password.
 */
export async function signInForRefreshToken(
  http: HttpClient,
  creds: { clientId: string; clientSecret: string },
  log: (msg: string) => void = console.log,
): Promise<string> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const redirectUri = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const req = authRequest(creds.clientId, redirectUri);
  try {
    log("Open this link, sign in with the Gmail account that receives your job alerts, and allow read-only access:\n");
    log(`${req.url}\n`);
    log("Waiting for the sign-in to finish (5 minutes)...");
    const code = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Timed out waiting for the Google sign-in")), TIMEOUT_MS);
      server.on("request", (rq, rs) => {
        const u = new URL(rq.url ?? "/", redirectUri);
        if (u.pathname !== "/") {
          rs.writeHead(404).end();
          return;
        }
        const finish = (status: number, text: string, outcome: () => void) => {
          rs.writeHead(status, { "Content-Type": "text/plain; charset=utf-8" }).end(text);
          clearTimeout(timer);
          outcome();
        };
        const error = u.searchParams.get("error");
        const got = u.searchParams.get("code");
        if (error) finish(400, `Sign-in failed: ${error}. You can close this tab.`, () => reject(new Error(`Google sign-in failed: ${error}`)));
        else if (u.searchParams.get("state") !== req.state || !got) finish(400, "Unexpected request; ignored.", () => reject(new Error("Sign-in response didn't match this request")));
        else finish(200, "Signed in. You can close this tab and go back to the terminal.", () => resolve(got));
      });
    });
    return await exchangeCode(http, { ...creds, code, redirectUri, verifier: req.verifier });
  } finally {
    server.close();
  }
}
