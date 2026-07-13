import { z } from "zod";
import type { Store } from "./store.ts";
import type { GetTopReposResult } from "./types.ts";

/**
 * The single tool exposed to the agent: `getTopRepos`.
 *
 * Design rules for an agent-facing tool:
 *  - Input MUST be validated. Agents pass arbitrary JSON; zod rejects garbage
 *    with a clear message instead of a confusing SQL/TypeError.
 *  - Output MUST be small and predictable. We return a fixed shape with a few
 *    selected fields, never the raw DB row.
 *  - Be honest about the empty/stale case: if there is no data yet, say so and
 *    tell the agent what to do (run sync). This stops the model from inventing
 *    answers from thin air.
 *
 * This tool only READS the store. It never writes — that's the sync job's
 * responsibility, by design.
 */

export const GetTopReposInput = z.object({
  /** Number of repos to return, ordered by stars desc. Default 10, max 50. */
  limit: z.number().int().min(1).max(50).default(10),
});

export type GetTopReposInput = z.infer<typeof GetTopReposInput>;

/**
 * JSON Schema for the MCP inputSchema field. Hand-written rather than derived
 * from zod to avoid a `zod-to-json-schema` dependency — the schema is one
 * optional integer, so deriving it would cost more than it saves.
 */
export const getTopReposInputSchema = {
  type: "object",
  properties: {
    limit: {
      type: "integer",
      minimum: 1,
      maximum: 50,
      default: 10,
      description: "Number of repos to return, ordered by stars descending.",
    },
  },
  required: [],
} as const;

export function getTopRepos(store: Store, raw: unknown): GetTopReposResult {
  const parsed = GetTopReposInput.safeParse(raw);
  if (!parsed.success) {
    // Surface the first issue as a clear, model-readable error.
    const issue = parsed.error.issues[0];
    const err = new Error(`Invalid input for getTopRepos: ${issue.path.join(".")} ${issue.message}`) as Error & {
      isInputError: true;
    };
    err.isInputError = true;
    throw err;
  }

  const { limit } = parsed.data;
  const lastSyncAt = store.getLastSyncAt();

  // Honest empty case: no sync has ever completed.
  if (!lastSyncAt) {
    return {
      status: "empty",
      message: "No data yet. Run a sync first: `npm run sync`.",
      repos: [],
    };
  }

  const repos = store.getTopRepos(limit);
  // Also honest: a sync ran but the user has zero repos.
  if (repos.length === 0) {
    return {
      status: "empty",
      message: `A sync ran at ${lastSyncAt} but stored 0 repos. Check GH_USER or run sync again.`,
      repos: [],
    };
  }

  return {
    status: "ok",
    lastSyncAt,
    count: repos.length,
    repos,
  };
}
