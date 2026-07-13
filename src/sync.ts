import { fetchPages, normalizeRepo, type FetchDeps } from "./github.ts";
import type { Store } from "./store.ts";
import type { Config } from "./config.ts";
import type { SyncSummary } from "./types.ts";

/**
 * Orchestration: paginate GitHub → normalize → upsert in one transaction.
 *
 * We accumulate all pages, then upsert in a single batch so the whole sync is
 * atomic (better-sqlite3 wraps the batch in one transaction). For the data
 * volumes of this exercise (hundreds of repos) buffering in memory is fine; if
 * it grew to tens of thousands we would upsert per page instead.
 *
 * Counters reported in the summary (governance/cost signals):
 *  - apiCalls: every HTTP response received, including retries.
 *  - skipped : repos that failed validation/normalization (non-fatal).
 *  - errors  : page-level failures. The whole run fails if a page throws
 *              because partial state is worse than a clean failure here.
 *  - capped  : true if MAX_PAGES was reached before the source was exhausted.
 *
 * Logging is structured JSON to stderr — stdout is reserved for MCP protocol.
 */

export interface SyncDeps {
  store: Store;
  fetchDeps?: Partial<FetchDeps>;
  /** Inject a logger (tests). Default: JSON line to stderr. */
  log?: (obj: Record<string, unknown>) => void;
}

export async function runSync(cfg: Config, deps: SyncDeps): Promise<SyncSummary> {
  const log = deps.log ?? defaultLog;
  const startedAt = new Date();
  const start = Date.now();

  let pages = 0;
  let fetched = 0;
  let apiCalls = 0;
  let capped = false;

  // Count HTTP responses (success + retries + network failures).
  const onCall = (status: number) => {
    apiCalls++;
  };

  const batch = [];

  for await (const page of fetchPages(cfg, {
    maxRetries: cfg.MAX_RETRIES,
    timeoutMs: cfg.HTTP_TIMEOUT_MS,
    onCall,
    onRetry: (info) =>
      log({ event: "retry", page: pages, attempt: info.attempt, status: info.status, waitMs: info.waitMs }),
    ...deps.fetchDeps,
  })) {
    pages++;
    fetched += page.repos.length;
    if (page.capped) capped = true;
    for (const raw of page.repos) {
      try {
        batch.push(normalizeRepo(raw));
      } catch (err) {
        // A single malformed repo shouldn't sink the whole sync.
        log({ event: "normalize.error", error: (err as Error).message });
      }
    }
    log({
      event: "page",
      index: page.index,
      last: page.last,
      capped: page.capped,
      pageSize: page.repos.length,
      fetchedSoFar: fetched,
    });
  }

  const upsert = deps.store.upsertRepos(batch);
  const skipped = fetched - batch.length;
  const finishedAt = new Date();
  const lastSyncAt = finishedAt.toISOString();
  deps.store.setLastSyncAt(lastSyncAt);

  const summary: SyncSummary = {
    user: cfg.GH_USER,
    pages,
    apiCalls,
    fetched,
    inserted: upsert.inserted,
    updated: upsert.updated,
    unchanged: upsert.unchanged,
    skipped,
    errors: 0, // a page-level throw aborts the run; no silent partial state
    capped,
    startedAt: startedAt.toISOString(),
    finishedAt: lastSyncAt,
    durationMs: Date.now() - start,
  };

  log({ event: "sync.done", ...summary });
  return summary;
}

function defaultLog(obj: Record<string, unknown>): void {
  process.stderr.write(JSON.stringify(obj) + "\n");
}
