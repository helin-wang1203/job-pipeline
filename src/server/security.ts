import type { MiddlewareHandler } from "hono";

const READS = new Set(["GET", "HEAD", "OPTIONS"]);

/**
 * Keeps other websites out of the local server.
 * - The Host header must name this server (`localhost:<port>` or `127.0.0.1:<port>`), which blocks
 *   DNS rebinding: a page on another domain that resolves to 127.0.0.1 still sends its own Host.
 * - Every write must carry an Origin from the allowlist: this server's own origins plus, in
 *   development, the Vite dev server's (`devOrigins`). That blocks cross-site forms and fetches.
 * Reads have no side effects (see docs/app-design.md), and a cross-site page can't read their responses.
 */
export function localOnly(opts: { port: number; devOrigins?: string[] }): MiddlewareHandler {
  const hosts = new Set([`localhost:${opts.port}`, `127.0.0.1:${opts.port}`]);
  const origins = new Set([...[...hosts].map((h) => `http://${h}`), ...(opts.devOrigins ?? [])]);
  return async (c, next) => {
    if (!hosts.has(c.req.header("host") ?? "")) return c.text("Unknown host", 403);
    if (!READS.has(c.req.method) && !origins.has(c.req.header("origin") ?? "")) {
      return c.text("Cross-site request refused", 403);
    }
    await next();
  };
}
