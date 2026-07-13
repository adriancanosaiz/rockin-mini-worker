import { test } from "node:test";
import assert from "node:assert/strict";
import { fetchJson, HttpError, backoffMs, type FetchLike } from "../src/http.ts";

/**
 * Build a fake fetch that returns scripted responses in sequence.
 * Lets us assert retry behavior deterministically, without the network.
 */
function scriptedFetch(responses: { status: number; body?: unknown; headers?: Record<string, string> }[]): FetchLike {
  let i = 0;
  return async () => {
    const r = responses[Math.min(i, responses.length - 1)];
    i++;
    return new Response(JSON.stringify(r.body ?? {}), {
      status: r.status,
      headers: r.headers,
    });
  };
}

test("returns JSON on 200 without retrying", async () => {
  const calls: number[] = [];
  const fetchImpl: FetchLike = async () => {
    calls.push(1);
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };
  const out = await fetchJson<{ ok: boolean }>("u", {}, { fetchImpl, maxRetries: 3 });
  assert.equal(out.ok, true);
  assert.equal(calls.length, 1, "should not retry on success");
});

test("retries on 429 then succeeds", async () => {
  const fetchImpl = scriptedFetch([
    { status: 429, body: { message: "rate" }, headers: { "retry-after": "0" } },
    { status: 200, body: { ok: true } },
  ]);
  const out = await fetchJson("u", {}, { fetchImpl, maxRetries: 3 });
  assert.deepEqual(out, { ok: true });
});

test("retries on 503 then succeeds", async () => {
  const fetchImpl = scriptedFetch([
    { status: 503 },
    { status: 503 },
    { status: 200, body: { ok: true } },
  ]);
  const out = await fetchJson("u", {}, { fetchImpl, maxRetries: 3 });
  assert.deepEqual(out, { ok: true });
});

test("does NOT retry on 404 — throws immediately", async () => {
  let calls = 0;
  const fetchImpl: FetchLike = async () => {
    calls++;
    return new Response(JSON.stringify({ message: "Not Found" }), { status: 404 });
  };
  await assert.rejects(
    () => fetchJson("u", {}, { fetchImpl, maxRetries: 3 }),
    (e: unknown) => e instanceof HttpError && (e as HttpError).status === 404,
  );
  assert.equal(calls, 1, "must not retry 404");
});

test("does NOT retry on 401 — throws immediately", async () => {
  let calls = 0;
  const fetchImpl: FetchLike = async () => {
    calls++;
    return new Response(JSON.stringify({ message: "Bad credentials" }), { status: 401 });
  };
  await assert.rejects(
    () => fetchJson("u", {}, { fetchImpl, maxRetries: 3 }),
    (e: unknown) => e instanceof HttpError && (e as HttpError).status === 401,
  );
  assert.equal(calls, 1, "must not retry 401");
});

test("gives up after maxRetries on persistent 429", async () => {
  let calls = 0;
  const fetchImpl: FetchLike = async () => {
    calls++;
    return new Response("{}", { status: 429, headers: { "retry-after": "0" } });
  };
  await assert.rejects(
    () => fetchJson("u", {}, { fetchImpl, maxRetries: 2 }),
    (e: unknown) => e instanceof HttpError && (e as HttpError).status === 429,
  );
  // initial attempt + maxRetries
  assert.equal(calls, 3);
});

test("retries on network error (fetch rejects) then succeeds", async () => {
  let calls = 0;
  const fetchImpl: FetchLike = async () => {
    calls++;
    if (calls === 1) throw new TypeError("fetch failed"); // ECONNRESET-style
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };
  const out = await fetchJson("u", {}, { fetchImpl, maxRetries: 3 });
  assert.deepEqual(out, { ok: true });
  assert.equal(calls, 2);
});

test("onRetry reports attempts and waits", async () => {
  const retried: { attempt: number; status: number | "network" }[] = [];
  const fetchImpl = scriptedFetch([
    { status: 500 },
    { status: 500 },
    { status: 200, body: { ok: true } },
  ]);
  await fetchJson("u", {}, {
    fetchImpl,
    maxRetries: 3,
    onRetry: (i) => retried.push({ attempt: i.attempt, status: i.status }),
  });
  assert.equal(retried.length, 2);
  assert.deepEqual(retried.map((r) => r.status), [500, 500]);
});

test("honors Retry-After header (seconds)", async () => {
  const waits: number[] = [];
  const fetchImpl = scriptedFetch([
    { status: 429, body: {}, headers: { "retry-after": "2" } },
    { status: 200, body: { ok: true } },
  ]);
  await fetchJson("u", {}, {
    fetchImpl,
    maxRetries: 2,
    onRetry: (i) => waits.push(i.waitMs),
  });
  assert.equal(waits[0], 2000, "Retry-After=2s should yield 2000ms");
});

test("backoffMs stays within expected jitter range", () => {
  for (let attempt = 0; attempt < 5; attempt++) {
    const v = backoffMs(attempt);
    const ceiling = 500 * 2 ** attempt;
    assert.ok(v >= 0 && v < ceiling, `attempt ${attempt}: ${v} not in [0,${ceiling})`);
  }
});
