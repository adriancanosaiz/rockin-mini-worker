/**
 * Domain types.
 *
 * `RawRepo` mirrors only the fields of GitHub's repository payload that we
 * actually read. It is intentionally minimal rather than a full copy of the
 * API types — we pull what we need, nothing more.
 *
 * `Repo` is our normalized model: stable, small, and independent of how
 * GitHub happens to name its fields. The store and the tool speak `Repo`,
 * never `RawRepo`. That decoupling is the whole point of the normalize step.
 */

/** Subset of GitHub's repository JSON that we consume. */
export interface RawRepo {
  id: number;
  name: string;
  full_name: string;
  html_url: string;
  stargazers_count: number;
  forks_count: number;
  language: string | null;
  pushed_at: string | null; // ISO 8601
  updated_at: string | null; // ISO 8601
  fork: boolean;
  archived: boolean;
}

/** Normalized entity we persist and serve. */
export interface Repo {
  id: number; // GitHub's numeric id — the natural key (stable, global)
  name: string;
  fullName: string;
  htmlUrl: string;
  stars: number;
  forks: number;
  language: string | null;
  pushedAt: string | null; // ISO 8601 or null
  updatedAt: string | null; // ISO 8601 or null
  fork: boolean;
  archived: boolean;
}

/** Breakdown of what the last upsert did. Powers the sync summary. */
export interface UpsertResult {
  inserted: number;
  updated: number;
  unchanged: number;
}

/**
 * Structured result of a full sync run. Logged and printed.
 *
 * Field set mirrors the take-home spec's canonical summary:
 *   fetched · inserted · updated · skipped · errors · apiCalls · durationMs · capped
 */
export interface SyncSummary {
  user: string;
  pages: number;
  /** Total HTTP requests made, including retries (governance / cost signal). */
  apiCalls: number;
  /** Total raw repos seen across pages. */
  fetched: number;
  inserted: number;
  updated: number;
  unchanged: number;
  /** Repos skipped during normalization (invalid / filtered out). */
  skipped: number;
  /** Non-fatal errors encountered (a repo failed but the sync continued). */
  errors: number;
  /** True if MAX_PAGES was reached before the source was exhausted. */
  capped: boolean;
  startedAt: string; // ISO 8601
  finishedAt: string; // ISO 8601
  durationMs: number;
}

/** A single repo as exposed to the agent. Trimmed, no internal ids. */
export interface RepoView {
  name: string;
  fullName: string;
  stars: number;
  forks: number;
  language: string | null;
  pushedAt: string | null;
  htmlUrl: string;
}

/** Tool output contract. Discriminated by `status`. */
export type GetTopReposResult =
  | {
      status: "ok";
      lastSyncAt: string;
      count: number;
      repos: RepoView[];
    }
  | {
      status: "empty";
      message: string;
      repos: [];
    };
