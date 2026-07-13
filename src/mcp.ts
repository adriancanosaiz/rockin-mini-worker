import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { Store } from "./store.ts";
import { getTopRepos, GetTopReposInput } from "./tool.ts";

/**
 * MCP server exposing the read-only `getTopRepos` tool over stdio.
 *
 * This is how an agent (Claude Desktop, Cline, etc.) consumes our store: it
 * connects to this process via stdio and calls the tool. The tool only reads;
 * syncing is a separate CLI job (`npm run sync`), never reachable from the
 * agent — that separation is deliberate.
 *
 * Why stdio and not HTTP/SSE: stdio is the simplest MCP transport, has no port
 * to manage, and is what local clients expect. It keeps the dependency surface
 * minimal.
 */

export function createServer(store: Store): McpServer {
  const server = new McpServer(
    { name: "rockin-mini-worker", version: "1.0.0" },
    { capabilities: { tools: {} } },
  );

  // `registerTool` takes a ZodRawShape (object of zod fields), not a ZodObject.
  server.registerTool(
    "getTopRepos",
    {
      description:
        "Return the top N GitHub repositories by star count from the local store. " +
        "Reads only persisted data; does NOT call the network. " +
        "If no data is available, returns status 'empty' with a hint to run a sync first. " +
        "Each repo includes: name, fullName, stars, forks, language, pushedAt, htmlUrl. " +
        "The response also includes lastSyncAt (when the store was last refreshed).",
      inputSchema: GetTopReposInput.shape,
      annotations: {
        readOnlyHint: true,
        openWorldHint: false,
      },
    },
    async (args) => {
      try {
        const result = getTopRepos(store, args);
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(result),
            },
          ],
          structuredContent: result,
          isError: false,
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          content: [{ type: "text", text: message }],
          isError: true,
        };
      }
    },
  );

  return server;
}

/** Run the MCP server over stdio until the client disconnects / stdin closes. */
export async function runMcpServer(store: Store): Promise<void> {
  const server = createServer(store);
  const transport = new StdioServerTransport();
  await server.connect(transport);
}
