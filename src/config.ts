import { z } from "zod";

/**
 * Configuration is loaded from environment variables and validated with zod.
 * Node 23 provides --env-file=.env natively, so no dotenv dependency.
 *
 * `loadConfig()` throws a clear, human-readable error if a required var
 * (currently only GH_TOKEN) is missing or malformed.
 */

const ConfigSchema = z.object({
  GH_TOKEN: z
    .string()
    .min(1, "GH_TOKEN is required. Create one at https://github.com/settings/tokens"),
  GH_USER: z.string().min(1).default("defunkt"),
  GH_API_BASE: z.string().url().default("https://api.github.com"),

  PAGE_SIZE: z.coerce.number().int().min(1).max(100).default(100),
  MAX_PAGES: z.coerce.number().int().min(1).default(50),

  MAX_RETRIES: z.coerce.number().int().min(0).max(10).default(5),
  HTTP_TIMEOUT_MS: z.coerce.number().int().min(1000).default(30000),

  DB_PATH: z.string().min(1).default("./data/repos.db"),
});

export type Config = z.infer<typeof ConfigSchema>;

/**
 * Minimal config for read-only operations (the tool / MCP server).
 * These paths never touch GitHub, so they don't need GH_TOKEN — requiring it
 * would make the tool unusable on a machine that only wants to query the store.
 */
const ReadonlyConfigSchema = z.object({
  DB_PATH: z.string().min(1).default("./data/repos.db"),
});

export type ReadonlyConfig = z.infer<typeof ReadonlyConfigSchema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = ConfigSchema.safeParse(env);
  if (!parsed.success) {
    // Format the first error clearly — env failures are operator mistakes.
    const issues = parsed.error.issues
      .map((i) => `  - ${i.path.join(".")}: ${i.message}`)
      .join("\n");
    throw new Error(`Invalid configuration:\n${issues}`);
  }
  return parsed.data;
}

/** Load only what the read path needs. Doesn't require GH_TOKEN. */
export function loadReadonlyConfig(env: NodeJS.ProcessEnv = process.env): ReadonlyConfig {
  const parsed = ReadonlyConfigSchema.safeParse(env);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((i) => `  - ${i.path.join(".")}: ${i.message}`)
      .join("\n");
    throw new Error(`Invalid configuration:\n${issues}`);
  }
  return parsed.data;
}
