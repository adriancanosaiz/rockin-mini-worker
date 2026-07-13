import { test } from "node:test";
import assert from "node:assert/strict";
import { normalizeRepo } from "../src/github.ts";
import type { RawRepo } from "../src/types.ts";

function rawRepo(over: Partial<RawRepo> = {}): RawRepo {
  return {
    id: 42,
    name: "hello",
    full_name: "someone/hello",
    html_url: "https://github.com/someone/hello",
    stargazers_count: 10,
    forks_count: 2,
    language: "TypeScript",
    pushed_at: "2024-01-01T00:00:00Z",
    updated_at: "2024-01-02T00:00:00Z",
    fork: false,
    archived: false,
    ...over,
  };
}

test("normalizes snake_case payload to camelCase domain model", () => {
  const r = normalizeRepo(rawRepo());
  assert.equal(r.id, 42);
  assert.equal(r.fullName, "someone/hello");
  assert.equal(r.htmlUrl, "https://github.com/someone/hello");
  assert.equal(r.stars, 10);
  assert.equal(r.forks, 2);
  assert.equal(r.pushedAt, "2024-01-01T00:00:00Z");
});

test("coerces fork/archived to real booleans", () => {
  assert.equal(normalizeRepo(rawRepo({ fork: true })).fork, true);
  assert.equal(normalizeRepo(rawRepo({ archived: true })).archived, true);
  assert.equal(normalizeRepo(rawRepo({ fork: 0 as unknown as boolean })).fork, false);
});

test("null language and null dates are preserved as null", () => {
  const r = normalizeRepo(rawRepo({ language: null, pushed_at: null, updated_at: null }));
  assert.equal(r.language, null);
  assert.equal(r.pushedAt, null);
  assert.equal(r.updatedAt, null);
});

test("undefined fields fall back to null (defensive)", () => {
  const partial = { ...rawRepo(), language: undefined, pushed_at: undefined } as unknown as RawRepo;
  const r = normalizeRepo(partial);
  assert.equal(r.language, null);
  assert.equal(r.pushedAt, null);
});
