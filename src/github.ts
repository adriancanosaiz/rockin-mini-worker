import type { FetchLike } from "./http.ts";
import { backoffMs, sleep } from "./http.ts";
import type { RawRepo, Repo } from "./types.ts";
import type { Config } from "./config.ts";

/**
 * GitHub REST client.
 *
 * - Auth: Bearer token from env (Config.GH_TOKEN).
 * - Pagination: GitHub signals the next page via the `Link` response header
 *   (`rel="next"`). We follow that chain until there is no next link OR we hit
 *   MAX_PAGES (safety net against runaway loops / rate-limit burn).
 *
 * The retry policy mirrors http.ts: retry on 429 / 5xx and network errors,
 * never on 401/403/404. We duplicate that tiny loop here (rather than routing
 * through fetchJson) because we need the raw Response to read the Link header.
 *
 * `fetchImpl` is injectable for tests; default is the global `fetch`.
 */

export interface Page {
  repos: RawRepo[];
  /** 1-based page index. */
  index: number;
  /** True when this is the last page (no `rel="next"`). */
  last: boolean;
  /** True if the source was NOT exhausted (we stopped because of MAX_PAGES). */
  capped: boolean;
}

export interface RetryInfo {
  attempt: number;
  status: number | "network";
  waitMs: number;
  url: string;
}

export interface FetchDeps {
  fetchImpl?: FetchLike;
  maxRetries: number;
  timeoutMs: number;
  onRetry?: (info: RetryInfo) => void;
  /** Called after every HTTP request (success or retry). Lets the caller count
   * total API calls, including retries — a governance / cost signal. */
  onCall?: (status: number) => void;
}

const RETRYABLE = new Set([429, 500, 502, 503, 504]);

/** Build the URL for the first page with sane defaults. */
export function firstPageUrl(cfg: Config): string {
  const u = new URL(`${cfg.GH_API_BASE}/users/${encodeURIComponent(cfg.GH_USER)}/repos`);
  u.searchParams.set("per_page", String(cfg.PAGE_SIZE));
  // Recently-active repos first — useful for a "top repos" tool.
  u.searchParams.set("sort", "pushed");
  u.searchParams.set("direction", "desc");
  return u.toString();
}

/**
 * Normalize a raw GitHub repo payload into our domain `Repo`.
 * This is the boundary where the API's field names stop mattering: downstream
 * code (store, tool) only ever sees the normalized shape.
 */
export function normalizeRepo(raw: RawRepo): Repo {
  return {
    id: raw.id,
    name: raw.name,
    fullName: raw.full_name,
    htmlUrl: raw.html_url,
    stars: raw.stargazers_count,
    forks: raw.forks_count,
    language: raw.language ?? null,
    pushedAt: raw.pushed_at ?? null,
    updatedAt: raw.updated_at ?? null,
    fork: Boolean(raw.fork),
    archived: Boolean(raw.archived),
  };
}

/**
 * Parse the GitHub `Link` header for the `rel="next"` URL.
 * Example: <https://api.github.com/...?page=2>; rel="next", <...>; rel="last"
 */
export function parseNextLink(linkHeader: string | null): string | null {
  if (!linkHeader) return null;
  const match = linkHeader.match(/<([^>]+)>;\s*rel="next"/);
  return match ? match[1] : null;
}

/**
 * Iterate over all pages of repos for the configured user, following the
 * GitHub `Link` header. Stops when: no next link, an empty page is returned,
 * or MAX_PAGES is reached. When the cap is hit, the last yielded page carries
 * `capped: true` so the caller can report it honestly.
 */
export async function* fetchPages(cfg: Config, deps: FetchDeps): AsyncGenerator<Page> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${cfg.GH_TOKEN}`,
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "rockin-mini-worker",
  };

  let url: string | null = firstPageUrl(cfg);
  let index = 0;

  while (url) {
    index++;
    // If we are about to exceed MAX_PAGES, stop and signal the cap.
    if (index > cfg.MAX_PAGES) {
      // Emit nothing further; the previous page already set last=false, so the
      // caller knows there was more. We surface `capped` via the sync layer
      // by checking index > MAX_PAGES here.
      return;
    }

    const { data, linkHeader } = await fetchOnePage(url, { headers }, deps);

    // An empty page means there is nothing more to fetch.
    if (data.length === 0) {
      yield { repos: data, index, last: true, capped: false };
      return;
    }

    const next = parseNextLink(linkHeader);
    // We are "capped" if there IS a next page but the next index would exceed
    // MAX_PAGES — i.e. the source is not exhausted by our own choice.
    const atCap = Boolean(next) && index + 1 > cfg.MAX_PAGES;
    yield { repos: data, index, last: !next, capped: atCap };
    url = next;
  }
}

/** Fetch a single page with retry/backoff, returning body + Link header. */
async function fetchOnePage(
  url: string,
  init: RequestInit,
  deps: FetchDeps,
): Promise<{ data: RawRepo[]; linkHeader: string | null }> {
  const doFetch = deps.fetchImpl ?? fetch;
  let attempt = 0;

  for (;;) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), deps.timeoutMs);
    try {
      const res = await doFetch(url, { ...init, signal: controller.signal });
      clearTimeout(timer);
      deps.onCall?.(res.status); // count every response, incl. retries

      if (res.ok) {
        const data = (await res.json()) as RawRepo[];
        return { data, linkHeader: res.headers.get("link") };
      }

      // Non-retryable → fail fast.
      if (!RETRYABLE.has(res.status)) {
        let body: unknown = null;
        try {
          body = await res.json();
        } catch {
          /* not JSON */
        }
        const err = new Error(`HTTP ${res.status} for ${url}`) as Error & {
          status: number;
          body: unknown;
        };
        err.status = res.status;
        err.body = body;
        throw err;
      }

      // Retryable but out of attempts → give up.
      if (attempt >= deps.maxRetries) {
        throw new Error(`HTTP ${res.status} after ${attempt + 1} attempts for ${url}`);
      }
      const wait = await retryDelayMs(res, attempt);
      deps.onRetry?.({ attempt: attempt + 1, status: res.status, waitMs: wait, url });
      await sleep(wait);
      attempt++;
    } catch (err) {
      clearTimeout(timer);
      const status = (err as { status?: number })?.status;
      // Network-level failure (timeout, ECONNRESET) — count it as a call too.
      if (typeof status !== "number") deps.onCall?.(0);
      // A thrown HttpError-like failure with a non-retryable status: rethrow.
      if (typeof status === "number" && !RETRYABLE.has(status)) throw err;

      if (attempt >= deps.maxRetries) {
        throw new Error(`Network error after ${attempt + 1} attempts for ${url}: ${String((err as Error).message)}`);
      }
      const wait = backoffMs(attempt);
      deps.onRetry?.({ attempt: attempt + 1, status: "network", waitMs: wait, url });
      await sleep(wait);
      attempt++;
    }
  }
}

/** Honor `Retry-After` (seconds or HTTP-date), else exponential backoff. */
async function retryDelayMs(res: Response, attempt: number): Promise<number> {
  const header = res.headers.get("retry-after");
  if (header) {
    const seconds = Number(header);
    if (Number.isFinite(seconds)) return seconds * 1000;
    const date = Date.parse(header);
    if (Number.isFinite(date)) return Math.max(0, date - Date.now());
  }
  return backoffMs(attempt);
}
