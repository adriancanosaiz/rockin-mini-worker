# AI_USAGE

How AI was used in this project, and — more importantly — what was genuinely
human judgment.

## TL;DR

AI accelerated the **typing** (boilerplate, test cases, doc prose). The
**decisions** — what to build, what to cut, what the natural key is, why the
sync is not a tool — were mine. AI is the typewriter here, not the architect.

## What AI did

- **Initial scaffolding**: generated `package.json`, `tsconfig.json`, and the
  basic file layout after I described the target architecture.
- **Test cases**: wrote the bulk of `tests/*.test.ts` (the retry matrix, the
  idempotency assertions, the normalization edge cases) from a spec I provided.
- **Boilerplate**: the zod schemas, the JSON-schema-for-input object, the CLI
  flag parser, and the README copy.
- **Mechanical fixes**: caught a couple of issues on review — e.g. Node 23's
  type-stripping rejects TypeScript *parameter properties* (`constructor(public x)`),
  which I refactored to explicit fields; and a `require()` call that doesn't work
  in ESM, replaced with an `import`.

## What was human (the part that actually matters)

These are the calls AI did **not** make. I made them, and I'm ready to defend
them in the review:

1. **Choice of source and entity.** GitHub + repositories, not Shopify/commits.
   Reasoning: reproducible with any token, no PII, real pagination via `Link`,
   and a clean natural key (`id`) + obvious metric (`stargazers_count`).
2. **`better-sqlite3` over JSON / `node:sqlite`.** JSON would need temp+rename
   and is where idempotency bugs hide; `node:sqlite` is still flagged
   experimental in Node 23. A single transaction = atomicity for free.
3. **Node-native TypeScript, no build step.** Conscious choice to lean on
   Node 23's type-stripping and drop `tsx`/`ts-node`/`dotenv`/`axios`. Trade-off
   accepted: only erasable TS syntax is allowed.
4. **Sync is a CLI job, not an MCP tool.** The spec says the tool should *query
   only what was persisted*. Exposing sync to the agent would blur the read/write
   boundary and let the agent trigger rate-limited network calls. Kept separate
   on purpose.
5. **Idempotency via change detection, not blind upsert.** `INSERT … ON
   CONFLICT DO UPDATE` would be correct but silent. Comparing fields first lets
   the summary distinguish `inserted / updated / unchanged`, which is what makes
   the idempotency *visible* and the UPDATE path demonstrable.
6. **`loadConfig` vs `loadReadonlyConfig`.** The tool/MCP path doesn't need
   `GH_TOKEN`; requiring it would make the store unreadable on a query-only
   machine. Split deliberately.
7. **Scope cuts.** No incremental watermark sync, no HTTP/SSE transport, no ORM.
   Each is documented in the README with the reason, not silently omitted.
8. **Verification of every claim.** Ran the real sync three times (insert →
   idempotent → forced UPDATE) and handshook the MCP server end-to-end. Nothing
   here is "should work" — it ran.

## How I worked with the AI

- I described the architecture and constraints first, then had the AI generate
  code against that spec.
- I reviewed every generated file before keeping it, and rejected/refactored
  where it overreached (e.g. it proposed two parallel pagination implementations;
  I collapsed them into one).
- Tests were written alongside the code, not after, and run constantly.
