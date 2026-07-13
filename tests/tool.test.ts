import { test } from "node:test";
import assert from "node:assert/strict";
import { getTopRepos, GetTopReposInput } from "../src/tool.ts";
import { openStore } from "../src/store.ts";
import type { Repo } from "../src/types.ts";

function repo(id: number, stars: number): Repo {
  return {
    id,
    name: `r${id}`,
    fullName: `u/r${id}`,
    htmlUrl: `https://github.com/u/r${id}`,
    stars,
    forks: 0,
    language: "TS",
    pushedAt: "2024-01-01T00:00:00Z",
    updatedAt: "2024-01-01T00:00:00Z",
    fork: false,
    archived: false,
  };
}

test("empty store returns status=empty with a hint", () => {
  const s = openStore(":memory:");
  const out = getTopRepos(s, {});
  assert.equal(out.status, "empty");
  if (out.status === "empty") {
    assert.match(out.message, /sync/i);
    assert.deepEqual(out.repos, []);
  }
  s.close();
});

test("populated store returns top repos by stars with lastSyncAt", () => {
  const s = openStore(":memory:");
  s.upsertRepos([repo(1, 5), repo(2, 50), repo(3, 20)]);
  s.setLastSyncAt("2024-05-01T00:00:00Z");
  const out = getTopRepos(s, { limit: 2 });
  assert.equal(out.status, "ok");
  if (out.status === "ok") {
    assert.equal(out.lastSyncAt, "2024-05-01T00:00:00Z");
    assert.equal(out.count, 2);
    assert.equal(out.repos[0].fullName, "u/r2"); // 50 stars
    assert.equal(out.repos[1].fullName, "u/r3"); // 20 stars
  }
  s.close();
});

test("limit defaults to 10 when omitted", () => {
  const s = openStore(":memory:");
  const batch = Array.from({ length: 15 }, (_, i) => repo(i + 1, 100 - i));
  s.upsertRepos(batch);
  s.setLastSyncAt("2024-05-01T00:00:00Z");
  const out = getTopRepos(s, {});
  if (out.status === "ok") assert.equal(out.count, 10);
  s.close();
});

test("rejects invalid limit (negative)", () => {
  const s = openStore(":memory:");
  assert.throws(() => getTopRepos(s, { limit: -1 }), /Invalid input/);
  s.close();
});

test("rejects invalid limit (>50)", () => {
  const s = openStore(":memory:");
  assert.throws(() => getTopRepos(s, { limit: 999 }), /Invalid input/);
  s.close();
});

test("rejects non-object input", () => {
  const s = openStore(":memory:");
  assert.throws(() => getTopRepos(s, "five"), /Invalid input/);
  assert.throws(() => getTopRepos(s, null), /Invalid input/);
  s.close();
});

test("sync ran but 0 repos → status=empty with honest message", () => {
  const s = openStore(":memory:");
  s.setLastSyncAt("2024-05-01T00:00:00Z"); // sync ran, but nothing stored
  const out = getTopRepos(s, {});
  assert.equal(out.status, "empty");
  if (out.status === "empty") assert.match(out.message, /stored 0 repos/);
  s.close();
});

test("zod schema default applies for missing limit", () => {
  const parsed = GetTopReposInput.parse({});
  assert.equal(parsed.limit, 10);
});
