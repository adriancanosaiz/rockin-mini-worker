import Database from "better-sqlite3";
import { mkdirSync } from "node:fs";
import type { Repo, RepoView, UpsertResult } from "./types.ts";

/**
 * Persistence layer: SQLite via better-sqlite3.
 *
 * Design choices:
 *  - Natural key = `id` (GitHub's numeric repo id). Stable, unique, global.
 *  - Idempotency via upsert + change detection: a row is only written when one
 *    of its tracked fields actually changed. Running sync twice yields
 *    inserted=0, updated=0, unchanged=N — the proof of idempotency.
 *  - Atomicity: the whole batch goes in one transaction. Crash mid-sync → no
 *    partial writes, no inconsistent state.
 *  - WAL mode for better crash-safety and concurrency with the MCP reader.
 *
 * The Store type returned by `openStore` is the only handle the rest of the
 * app uses. Tests construct a fresh in-file or :memory: DB per case.
 */

export interface Store {
  /** Upsert a batch atomically. Returns insert/update/unchanged counts. */
  upsertRepos(repos: Repo[]): UpsertResult;
  /** Top-N repos by stars, newest-tiebreak. */
  getTopRepos(limit: number): RepoView[];
  /** Count of stored repos (handy for summaries / empty checks). */
  count(): number;
  /** ISO timestamp of the last successful sync, or null if none. */
  getLastSyncAt(): string | null;
  setLastSyncAt(iso: string): void;
  close(): void;
}

const SCHEMA = /* sql */ `
CREATE TABLE IF NOT EXISTS repos (
  id          INTEGER PRIMARY KEY,
  name        TEXT    NOT NULL,
  full_name   TEXT    NOT NULL,
  html_url    TEXT    NOT NULL,
  stars       INTEGER NOT NULL,
  forks       INTEGER NOT NULL,
  language    TEXT,
  pushed_at   TEXT,
  updated_at  TEXT,
  fork        INTEGER NOT NULL,
  archived    INTEGER NOT NULL,
  synced_at   TEXT    NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_repos_stars ON repos (stars DESC);

CREATE TABLE IF NOT EXISTS sync_meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`;

/** Fields compared to decide UPDATE vs unchanged. Order matters for SQL. */
const REPO_COLUMNS = [
  "name",
  "full_name",
  "html_url",
  "stars",
  "forks",
  "language",
  "pushed_at",
  "updated_at",
  "fork",
  "archived",
] as const;

export function openStore(dbPath: string): Store {
  // Ensure the parent directory exists for file-backed DBs.
  ensureDirFor(dbPath);

  const db = new Database(dbPath);
  db.pragma("journal_mode = WAL");
  db.exec(SCHEMA);

  const selectExisting = db.prepare(`SELECT ${REPO_COLUMNS.join(", ")} FROM repos WHERE id = ?`);
  const insertRepo = db.prepare(
    `INSERT INTO repos (id, ${REPO_COLUMNS.join(", ")}, synced_at)
     VALUES (@id, @name, @fullName, @htmlUrl, @stars, @forks, @language, @pushedAt, @updatedAt, @fork, @archived, @syncedAt)`,
  );
  const updateRepo = db.prepare(
    `UPDATE repos SET ${REPO_COLUMNS.map((c) => `${c} = @${toParam(c)}`).join(", ")}, synced_at = @syncedAt WHERE id = @id`,
  );
  const selectTop = db.prepare(
    `SELECT name, full_name AS fullName, stars, forks, language, pushed_at AS pushedAt, html_url AS htmlUrl
     FROM repos ORDER BY stars DESC, full_name ASC LIMIT ?`,
  );
  const countStmt = db.prepare(`SELECT COUNT(*) AS n FROM repos`);
  const getMeta = db.prepare(`SELECT value FROM sync_meta WHERE key = ?`);
  const setMeta = db.prepare(
    `INSERT INTO sync_meta (key, value) VALUES (?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
  );

  const upsertRepos = (repos: Repo[]): UpsertResult => {
    const result: UpsertResult = { inserted: 0, updated: 0, unchanged: 0 };
    const syncedAt = new Date().toISOString();

    const tx = db.transaction((batch: Repo[]) => {
      for (const r of batch) {
        const existing = selectExisting.get(r.id) as Record<string, unknown> | undefined;
        if (!existing) {
          insertRepo.run({ ...r, fork: r.fork ? 1 : 0, archived: r.archived ? 1 : 0, syncedAt });
          result.inserted++;
          continue;
        }
        if (hasChanges(existing, r)) {
          updateRepo.run({ ...r, fork: r.fork ? 1 : 0, archived: r.archived ? 1 : 0, syncedAt });
          result.updated++;
        } else {
          result.unchanged++;
        }
      }
    });
    tx(repos);
    return result;
  };

  return {
    upsertRepos,
    getTopRepos(limit: number): RepoView[] {
      return selectTop.all(Math.max(0, limit)) as RepoView[];
    },
    count(): number {
      return (countStmt.get() as { n: number }).n;
    },
    getLastSyncAt(): string | null {
      const row = getMeta.get("lastSyncAt") as { value: string } | undefined;
      return row?.value ?? null;
    },
    setLastSyncAt(iso: string): void {
      setMeta.run("lastSyncAt", iso);
    },
    close(): void {
      db.close();
    },
  };
}

/** Compare an existing DB row to a normalized repo to decide if UPDATE is needed. */
function hasChanges(existing: Record<string, unknown>, incoming: Repo): boolean {
  const map: Record<string, unknown> = {
    name: incoming.name,
    full_name: incoming.fullName,
    html_url: incoming.htmlUrl,
    stars: incoming.stars,
    forks: incoming.forks,
    language: incoming.language,
    pushed_at: incoming.pushedAt,
    updated_at: incoming.updatedAt,
    // SQLite stores booleans as 0/1.
    fork: incoming.fork ? 1 : 0,
    archived: incoming.archived ? 1 : 0,
  };
  for (const key of Object.keys(map)) {
    if (existing[key] !== map[key]) return true;
  }
  return false;
}

/** Convert a snake_case column name to its camelCase bind parameter. */
function toParam(column: string): string {
  const map: Record<string, string> = {
    name: "name",
    full_name: "fullName",
    html_url: "htmlUrl",
    stars: "stars",
    forks: "forks",
    language: "language",
    pushed_at: "pushedAt",
    updated_at: "updatedAt",
    fork: "fork",
    archived: "archived",
  };
  return map[column];
}

function ensureDirFor(dbPath: string): void {
  if (dbPath === ":memory:") return;
  const slash = dbPath.lastIndexOf("/");
  if (slash <= 0) return; // no dir or relative in cwd
  const dir = dbPath.slice(0, slash);
  mkdirSync(dir, { recursive: true });
}
