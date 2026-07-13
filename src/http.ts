/**
 * Thin HTTP wrapper with retry/backoff.
 *
 * Retry policy (the spec calls this out explicitly):
 *   - RETRY on 429 and 5xx (500/502/503/504) and network errors (ECONNRESET etc.)
 *   - DO NOT retry on 401/403/404 — nothing will change by trying again
 *
 * Backoff is exponential with full jitter; if the server sends a `Retry-After`
 * header (seconds or HTTP-date), we honor it instead of our own estimate.
 *
 * `fetchImpl` is injectable so tests can stub responses without touching the
 * network. Default is the global `fetch`.
 */

export class HttpError extends Error {
  readonly status: number;
  readonly url: string;
  readonly body: unknown;
  constructor(status: number, url: string, message: string, body: unknown) {
    super(message);
    this.name = "HttpError";
    this.status = status;
    this.url = url;
    this.body = body;
  }
}

/** Statuses that are worth retrying: rate-limit + transient server errors. */
const RETRYABLE = new Set([429, 500, 502, 503, 504]);

export type FetchLike = (
  input: string,
  init?: RequestInit,
) => Promise<Response>;

export interface FetchOptions {
  maxRetries?: number;
  timeoutMs?: number;
  fetchImpl?: FetchLike;
  /** Called on every retry; useful for logs/tests. */
  onRetry?: (info: {
    attempt: number;
    status: number | "network";
    waitMs: number;
    url: string;
  }) => void;
}

export async function fetchJson<T>(
  url: string,
  init: RequestInit = {},
  opts: FetchOptions = {},
): Promise<T> {
  const maxRetries = opts.maxRetries ?? 5;
  const timeoutMs = opts.timeoutMs ?? 30000;
  const doFetch = opts.fetchImpl ?? fetch;

  let attempt = 0;
  // One extra iteration = the initial attempt, then up to maxRetries retries.
  for (attempt = 0; attempt <= maxRetries; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await doFetch(url, { ...init, signal: controller.signal });
      if (res.ok) {
        return (await res.json()) as T;
      }

      // Non-retryable HTTP error → surface immediately, no retry.
      if (!RETRYABLE.has(res.status)) {
        let body: unknown = null;
        try {
          body = await res.json();
        } catch {
          /* not JSON; leave null */
        }
        throw new HttpError(res.status, url, `HTTP ${res.status} for ${url}`, body);
      }

      // Retryable HTTP error. If this was the last attempt, give up.
      if (attempt === maxRetries) {
        throw new HttpError(res.status, url, `HTTP ${res.status} after ${attempt + 1} attempts`, null);
      }
      const waitMs = await retryDelayMs(res, attempt);
      opts.onRetry?.({ attempt: attempt + 1, status: res.status, waitMs, url });
      await sleep(waitMs);
    } catch (err) {
      clearTimeout(timer);
      // HttpError is a deliberate, non-retryable terminal failure → rethrow.
      if (err instanceof HttpError) throw err;

      // AbortError (timeout) or TypeError (network) → retry as transient.
      if (attempt === maxRetries) {
        throw new HttpError(0, url, `Network error after ${attempt + 1} attempts: ${String(err)}`, null);
      }
      const waitMs = backoffMs(attempt);
      opts.onRetry?.({ attempt: attempt + 1, status: "network", waitMs, url });
      await sleep(waitMs);
      continue;
    }
    clearTimeout(timer);
  }
  // Unreachable: loop returns or throws.
  throw new Error(`unreachable: exhausted retries for ${url}`);
}

/** Exponential backoff with full jitter: [0, base * 2^attempt) ms. */
export function backoffMs(attempt: number, base = 500): number {
  const ceiling = base * 2 ** attempt;
  return Math.floor(Math.random() * ceiling);
}

/**
 * Compute the delay before the next retry. Honors `Retry-After` when present
 * (seconds or HTTP-date), otherwise falls back to our own backoff.
 */
async function retryDelayMs(res: Response, attempt: number): Promise<number> {
  const header = res.headers.get("retry-after");
  if (header) {
    const seconds = Number(header);
    if (Number.isFinite(seconds)) return seconds * 1000;
    // HTTP-date form
    const date = Date.parse(header);
    if (Number.isFinite(date)) {
      return Math.max(0, date - Date.now());
    }
  }
  return backoffMs(attempt);
}

export function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
