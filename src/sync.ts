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
  const batch = [];

  for await (const page of fetchPages(cfg, {
    maxRetries: cfg.MAX_RETRIES,
    timeoutMs: cfg.HTTP_TIMEOUT_MS,
    onRetry: (info) =>
      log({ event: "retry", page: pages, attempt: info.attempt, status: info.status, waitMs: info.waitMs }),
    ...deps.fetchDeps,
  })) {
    pages++;
    fetched += page.repos.length;
    for (const raw of page.repos) batch.push(normalizeRepo(raw));
    log({
      event: "page",
      index: page.index,
      last: page.last,
      pageSize: page.repos.length,
      fetchedSoFar: fetched,
    });
  }

  const upsert = deps.store.upsertRepos(batch);
  const finishedAt = new Date();
  const lastSyncAt = finishedAt.toISOString();
  deps.store.setLastSyncAt(lastSyncAt);

  const summary: SyncSummary = {
    user: cfg.GH_USER,
    pages,
    fetched,
    inserted: upsert.inserted,
    updated: upsert.updated,
    unchanged: upsert.unchanged,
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
