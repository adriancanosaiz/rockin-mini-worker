import { loadConfig, loadReadonlyConfig } from "./config.ts";
import { openStore } from "./store.ts";
import { runSync } from "./sync.ts";
import { runMcpServer } from "./mcp.ts";
import { getTopRepos } from "./tool.ts";

/**
 * CLI entrypoint. Three subcommands:
 *
 *   sync    — fetch pages from GitHub, normalize, upsert atomically. Writes.
 *   mcp     — start the MCP server (stdio) exposing getTopRepos. Read-only.
 *   tool    — run getTopRepos locally and print JSON. Handy for quick demos
 *             without spinning up an MCP client.
 *
 * Flags after a `tool` subcommand are forwarded as its arguments, e.g.
 *   tool getTopRepos --limit 5
 *
 * argv parsing is intentionally minimal — there are only three subcommands.
 */

async function main(): Promise<void> {
  const [cmd, ...rest] = process.argv.slice(2);

  switch (cmd) {
    case "sync":
      return await syncCmd();
    case "mcp":
      return await mcpCmd();
    case "tool":
      return await toolCmd(rest);
    default:
      printUsage();
      process.exitCode = 1;
  }
}

async function syncCmd(): Promise<void> {
  const cfg = loadConfig();
  const store = openStore(cfg.DB_PATH);
  try {
    const summary = await runSync(cfg, { store });
    // Human-readable line on stdout; detailed JSON log went to stderr.
    process.stdout.write(
      `Synced ${summary.fetched} repos for "${summary.user}" across ${summary.pages} page(s) ` +
        `(${summary.apiCalls} API call${summary.apiCalls === 1 ? "" : "s"}): ` +
        `${summary.inserted} inserted, ${summary.updated} updated, ${summary.unchanged} unchanged` +
        (summary.skipped ? `, ${summary.skipped} skipped` : "") +
        ` in ${summary.durationMs} ms.\n`,
    );
    if (summary.capped) {
      process.stdout.write(
        `⚠ Capped at MAX_PAGES=${cfg.MAX_PAGES}: the source had more pages. ` +
          `Increase MAX_PAGES or re-run later.\n`,
      );
    }
  } finally {
    store.close();
  }
}

async function mcpCmd(): Promise<void> {
  // Read-only path: no GH_TOKEN needed to serve the store.
  const cfg = loadReadonlyConfig();
  const store = openStore(cfg.DB_PATH);
  // Keep the process alive until the client disconnects.
  await runMcpServer(store);
}

async function toolCmd(args: string[]): Promise<void> {
  const [toolName, ...flags] = args;
  if (toolName !== "getTopRepos") {
    process.stderr.write(`Unknown tool: ${toolName ?? "(none)"}.\n`);
    printUsage();
    process.exitCode = 1;
    return;
  }
  const input = parseFlags(flags);
  // Read-only path: no GH_TOKEN needed to query the store.
  const cfg = loadReadonlyConfig();
  const store = openStore(cfg.DB_PATH);
  try {
    const result = getTopRepos(store, input);
    process.stdout.write(JSON.stringify(result, null, 2) + "\n");
  } catch (err) {
    process.stderr.write((err instanceof Error ? err.message : String(err)) + "\n");
    process.exitCode = 1;
  } finally {
    store.close();
  }
}

/**
 * Parse `--key value` pairs into an object. Values coerced to number if numeric.
 * Supports negative numbers as values (e.g. `--limit -1`), which naive parsers
 * misread as flags because they start with `-`.
 */
function parseFlags(flags: string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (let i = 0; i < flags.length; i++) {
    const f = flags[i];
    if (f.startsWith("--")) {
      const key = f.slice(2);
      const value = flags[i + 1];
      // Accept any number, including negatives, as the value.
      out[key] = /^-?\d+$/.test(value) ? Number(value) : value;
      i++;
    }
  }
  return out;
}

function printUsage(): void {
  process.stderr.write(
    [
      "Usage:",
      "  npm run sync                                      Fetch & persist repos from GitHub",
      "  npm run mcp                                       Start the MCP server (stdio)",
      "  npm run tool -- getTopRepos --limit 5             Query top repos (limit 1–50)",
      "",
    ].join("\n"),
  );
}

main().catch((err) => {
  process.stderr.write(`Fatal: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exitCode = 1;
});
