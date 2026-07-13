# rokin-mini-worker

A mini end-to-end worker following the **`sync → store → tool`** pattern. It pulls a
GitHub user's repositories into a local SQLite store (idempotently) and exposes a
read-only tool over MCP so an agent can query what was persisted — without ever
touching the network.

> Built for the AI Automation / Integration Engineer take-home. The goal is a
> small, honest, well-reasoned flow — not a large one.

---

## Quick start (< 5 min)

**Requirements:** Node ≥ 22 (developed on Node 23, which runs TypeScript natively —
no build step). On macOS, installing `better-sqlite3` needs the Xcode Command Line
Tools (`xcode-select --install`); prebuilt binaries cover Node 23 so no compile
is normally needed.

```bash
# 1. Install
npm install

# 2. Configure
cp .env.example .env
#   put a GitHub token in GH_TOKEN (classic PAT, scope "public_repo" is enough)
#   https://github.com/settings/tokens

# 3. Sync (fetch + persist, idempotent)
npm run sync

# 4. Query the store
npm run tool                     # getTopRepos, default limit 10
npm run tool:args getTopRepos --limit 5

# 5. Expose the tool to an agent via MCP (stdio)
npm run mcp

# 6. Tests
npm test
```

That's it. No build, no compiled output, no Docker.

---

## Architecture

```
┌──────────┐   fetch + paginate   ┌─────────┐   upsert (idempotent)   ┌────────┐
│ GitHub   │ ───────────────────► │  sync   │ ──────────────────────► │ SQLite │
│ REST API │   retry 429/5xx      │  (CLI)  │   atomic transaction    │ (store)│
└──────────┘   auth: Bearer       └─────────┘                          └────┬───┘
                                                                            │ read
                                                              ┌─────────────┴──────┐
                                                              │  tool / MCP server │ ◄── agent
                                                              │  getTopRepos()     │
                                                              └────────────────────┘
```

**Three deliberately separated pieces:**

| Piece | What | Why separate |
|-------|------|--------------|
| **sync** (CLI) | Pages GitHub, normalizes, upserts into SQLite. Writes. | Slow, networked, rate-limited — a job you run periodically (or via cron), not on every question. |
| **store** (SQLite) | The single source of truth. | Decouples write cadence from read cadence. |
| **tool / MCP** (stdio) | `getTopRepos({limit?})`, **read-only**. | The agent queries the local store in ms, never burns the API rate limit, never writes. |

> The spec asked for "a tool that **queries only what was persisted**." Sync is
> deliberately **not** exposed as a tool to the agent — that keeps the read/write
> boundary clean and stops an agent from triggering expensive network calls.

### Project layout

```
src/
  config.ts    env validation (zod); loadConfig (needs GH_TOKEN) vs loadReadonlyConfig (tool/mcp)
  types.ts     domain models (Repo, SyncSummary, GetTopReposResult) — not GitHub's payload
  http.ts      fetchJson() with retry/backoff (retries 429/5xx + network; never 401/403/404)
  github.ts    client: Bearer auth, pagination via Link header, normalizeRepo()
  store.ts     better-sqlite3: schema, upsertRepos (atomic + change-detected), getTopRepos, lastSyncAt
  sync.ts      orchestration: paginate → normalize → upsert → structured summary
  tool.ts      getTopRepos with zod-validated input + honest empty/stale cases
  mcp.ts       MCP server (stdio) registering getTopRepos
  index.ts     CLI: sync | mcp | tool
tests/
  http.test.ts       retry policy (retries 429/503/network, not 401/404; honors Retry-After)
  github.test.ts     Link-header pagination, MAX_PAGES cap, empty-page stop
  store.test.ts      idempotency (2nd sync = all unchanged), UPDATE path, atomicity, top-N
  normalize.test.ts  raw payload → domain model (nulls, booleans, snake→camel)
  tool.test.ts       empty/ok results, input validation, defaults
```

---

## How each requirement is satisfied

| Requirement | How | Verify |
|-------------|-----|--------|
| **Auth via env vars** | `GH_TOKEN` read by `loadConfig()`, sent as `Authorization: Bearer`. | `npm run sync` fails clearly without it. |
| **Full pagination** | `fetchPages()` follows GitHub's `Link: rel="next"` header until exhausted or `MAX_PAGES`. | sync log shows `pages: 2` for a user with >100 repos. |
| **Honest error handling** | Retry 429/500/502/503/504 + network errors with exponential backoff + jitter; honor `Retry-After`. **Never retry** 401/403/404. | `tests/http.test.ts`. |
| **Idempotent persistence** | `upsertRepos()` keyed on GitHub's numeric `id` (natural key). A row is written **only if a tracked field changed**; the whole batch runs in one transaction. | Run `npm run sync` twice → 2nd run reports `0 inserted, 0 updated, N unchanged`. |
| **Reproducible UPDATE path** | See below. | `updated: 1` after mutating a row. |
| **Tool input validated** | `zod`: `limit` is integer 1–50, default 10. Garbage → clear error. | `npm run tool:args getTopRepos --limit 999` → rejected. |
| **Bounded JSON output** | `getTopRepos` returns a fixed shape: `{status, lastSyncAt, count, repos:[{name,fullName,stars,forks,language,pushedAt,htmlUrl}]}`. | `npm run tool`. |
| **`lastSyncAt`** | Stored in `sync_meta`, returned on every tool call with `status:"ok"`. | tool output. |
| **Honest empty case** | No sync yet → `{status:"empty", message:"...run sync...", repos:[]}`. | `rm -rf data && npm run tool`. |

### Demonstrating the UPDATE path

```bash
npm run sync                                       # 107 inserted, 0 updated, 0 unchanged
node -e "const D=require('better-sqlite3');const db=new D('./data/repos.db');\
const r=db.prepare('SELECT id FROM repos ORDER BY id LIMIT 1').get();\
db.prepare('UPDATE repos SET stars=999999 WHERE id=?').run(r.id);console.log('mutated',r.id)"
npm run sync                                       # 0 inserted, 1 updated, 106 unchanged
```

The second sync detects that one row differs from GitHub and writes it back;
everything else is untouched.

---

## Decisions & trade-offs

**Why GitHub repos?** Reproducible with any token, no PII (commits/issues carry
emails), real pagination via the `Link` header, and observable rate limits. The
`id` is a clean natural key; `stargazers_count` gives an obvious "top" metric.

**Why `better-sqlite3` over JSON or `node:sqlite`?** A single transaction gives
atomicity / crash-safety almost for free — which is exactly what idempotency
needs. JSON files would require a temp-file + rename dance and are where subtle
bugs creep in. `node:sqlite` exists but is still experimental in Node 23 and
requires a flag; `better-sqlite3` is mature, synchronous (no async noise), and
has prebuilt binaries for Node 23.

**Why Node-native TypeScript (no build)?** Node 22+ strips TypeScript types at
runtime. That removes `tsx`, `ts-node`, a compile step, and source maps — fewer
moving parts. The trade-off: only "erasable" TypeScript syntax is allowed (no
parameter properties like `constructor(public x)`), which we follow.

**Why inject `fetch` in tests?** Deterministic retry tests without touching the
network or a mock server. The same policy object powers both the test stubs and
production.

**Why a hand-written JSON schema for the tool input?** The schema is one optional
integer. Deriving it from zod would add a `zod-to-json-schema` dependency for
zero practical benefit here.

**Why split `loadConfig` vs `loadReadonlyConfig`?** The tool/MCP path never calls
GitHub, so it shouldn't require `GH_TOKEN`. Forcing it would make the MCP server
unusable on a machine that only wants to read the store.

### What I deliberately left out

- **Incremental sync (watermark)** — documented, not implemented. For the data
  volumes here a full re-sync is cheap and simpler to reason about.
- **HTTP/SSE MCP transport** — stdio is what local clients expect and needs no
  port management.
- **ORM** — one table; raw SQL is clearer than a model layer.

---

## Connect the MCP tool to a client (Claude Desktop)

Add to `claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "rokin-mini-worker": {
      "command": "node",
      "args": ["--env-file=.env", "--no-warnings", "src/index.ts", "mcp"],
      "cwd": "/absolute/path/to/rokin-prueba-tecnica"
    }
  }
}
```

Then ask Claude: *"What are the top 5 repos by stars for the synced user?"* — it
will call `getTopRepos` and answer from the local store.

---

## npm scripts

| Script | Action |
|--------|--------|
| `npm run sync` | Fetch + persist repos (idempotent). |
| `npm run mcp` | Start MCP server over stdio. |
| `npm run tool` | Run `getTopRepos` locally (limit 10), print JSON. |
| `npm run tool:args ...` | Run a tool with custom args. |
| `npm test` | Run all tests (`node:test`). |
