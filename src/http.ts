export type HttpOptions = {
  userAgent: string;
  minIntervalMs: number;
  maxRetries: number;
  timeoutMs: number;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
};

export class HttpError extends Error {
  constructor(
    readonly url: string,
    readonly status: number,
  ) {
    super(`HTTP ${status} for ${url}`);
  }
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Polite HTTP client: requests to the same host are serialized and spaced at
 * least `minIntervalMs` apart; 429 and 5xx responses are retried with
 * exponential backoff (honoring Retry-After when present).
 */
export class HttpClient {
  private readonly fetchImpl: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => number;
  private readonly hostQueues = new Map<string, Promise<unknown>>();
  private readonly lastRequestAt = new Map<string, number>();

  constructor(private readonly opts: HttpOptions) {
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.sleep = opts.sleep ?? defaultSleep;
    this.now = opts.now ?? Date.now;
  }

  /** `headers` are added to the defaults, e.g. an Authorization header for an API that needs one. */
  async getJson(url: string, headers: Record<string, string> = {}): Promise<unknown> {
    const res = await this.get(url, headers);
    return res.json();
  }

  async get(url: string, headers: Record<string, string> = {}): Promise<Response> {
    return this.enqueue(url, { headers });
  }

  /** POST a form (e.g. an OAuth token request) and parse the JSON reply. Retried like a GET. */
  async postFormJson(url: string, fields: Record<string, string>): Promise<unknown> {
    const res = await this.enqueue(url, { method: "POST", body: new URLSearchParams(fields).toString(), headers: { "Content-Type": "application/x-www-form-urlencoded" } });
    return res.json();
  }

  private enqueue(url: string, req: { method?: string; body?: string; headers: Record<string, string> }): Promise<Response> {
    const host = new URL(url).host;
    const previous = this.hostQueues.get(host) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(() => this.requestWithRetries(host, url, req));
    this.hostQueues.set(host, next);
    return next;
  }

  private async requestWithRetries(host: string, url: string, req: { method?: string; body?: string; headers: Record<string, string> }): Promise<Response> {
    for (let attempt = 0; ; attempt++) {
      await this.waitForSlot(host);
      let res: Response;
      try {
        res = await this.fetchImpl(url, {
          method: req.method ?? "GET",
          body: req.body,
          headers: { "User-Agent": this.opts.userAgent, Accept: "application/json", ...req.headers },
          signal: AbortSignal.timeout(this.opts.timeoutMs),
        });
      } catch (err) {
        if (attempt >= this.opts.maxRetries) throw err;
        await this.sleep(this.backoffMs(attempt));
        continue;
      }
      if (res.ok) return res;
      const retryable = res.status === 429 || res.status >= 500;
      if (!retryable || attempt >= this.opts.maxRetries) throw new HttpError(url, res.status);
      const retryAfter = Number(res.headers.get("retry-after"));
      await this.sleep(retryAfter > 0 ? retryAfter * 1000 : this.backoffMs(attempt));
    }
  }

  private backoffMs(attempt: number): number {
    return this.opts.minIntervalMs * 2 ** (attempt + 1);
  }

  private async waitForSlot(host: string): Promise<void> {
    const last = this.lastRequestAt.get(host);
    if (last !== undefined) {
      const wait = last + this.opts.minIntervalMs - this.now();
      if (wait > 0) await this.sleep(wait);
    }
    this.lastRequestAt.set(host, this.now());
  }
}
