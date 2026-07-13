import { test } from "node:test";
import assert from "node:assert/strict";
import { parseNextLink, firstPageUrl, fetchPages } from "../src/github.ts";
import type { Config } from "../src/config.ts";
import type { FetchLike } from "../src/http.ts";

function cfg(over: Partial<Config> = {}): Config {
  return {
    GH_TOKEN: "t",
    GH_USER: "defunkt",
    GH_API_BASE: "https://api.github.com",
    PAGE_SIZE: 100,
    MAX_PAGES: 50,
    MAX_RETRIES: 5,
    HTTP_TIMEOUT_MS: 30000,
    DB_PATH: "./data/repos.db",
    ...over,
  };
}

test("parseNextLink returns the next URL", () => {
  const h =
    '<https://api.github.com/user/repos?page=2>; rel="next", <https://api.github.com/user/repos?page=5>; rel="last"';
  assert.equal(parseNextLink(h), "https://api.github.com/user/repos?page=2");
});

test("parseNextLink returns null when no next", () => {
  const h = '<https://api.github.com/user/repos?page=5>; rel="last"';
  assert.equal(parseNextLink(h), null);
});

test("parseNextLink returns null for empty header", () => {
  assert.equal(parseNextLink(null), null);
  assert.equal(parseNextLink(""), null);
});

test("firstPageUrl encodes user and sets defaults", () => {
  const u = new URL(firstPageUrl(cfg({ GH_USER: "a/b" })));
  // slash in user is encoded in path
  assert.match(u.pathname, /users\/a%2Fb\/repos/);
  assert.equal(u.searchParams.get("per_page"), "100");
  assert.equal(u.searchParams.get("sort"), "pushed");
});

test("fetchPages follows Link rel=next across pages then stops", async () => {
  // Page 1 says "next" → page 2; page 2 says "last" → stop.
  const calls: string[] = [];
  const fetchImpl: FetchLike = async (input) => {
    const url = String(input);
    calls.push(url);
    const isPage1 = !url.includes("page=2");
    const body = [{ id: isPage1 ? 1 : 2 }];
    const headers = isPage1
      ? { link: `<${url.split("?")[0]}?page=2>; rel="next"` }
      : { link: `<${url.split("?")[0]}?page=2>; rel="last"` };
    return new Response(JSON.stringify(body), { status: 200, headers });
  };

  const pages = [];
  for await (const p of fetchPages(cfg(), { fetchImpl, maxRetries: 0, timeoutMs: 1000 })) {
    pages.push(p);
  }
  assert.equal(pages.length, 2);
  assert.equal(pages[0].index, 1);
  assert.equal(pages[0].last, false);
  assert.equal(pages[1].index, 2);
  assert.equal(pages[1].last, true);
  assert.equal(calls.length, 2);
});

test("fetchPages stops on empty page", async () => {
  const fetchImpl: FetchLike = async () => new Response("[]", { status: 200 });
  const pages = [];
  for await (const p of fetchPages(cfg(), { fetchImpl, maxRetries: 0, timeoutMs: 1000 })) {
    pages.push(p);
  }
  assert.equal(pages.length, 1);
  assert.equal(pages[0].repos.length, 0);
  assert.equal(pages[0].last, true);
});

test("fetchPages honors MAX_PAGES cap", async () => {
  // Every page points to "next" — would loop forever without the cap.
  const fetchImpl: FetchLike = async (input) => {
    const url = String(input);
    const body = [{ id: 1 }];
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: { link: `<${url}>; rel="next"` },
    });
  };
  const pages = [];
  for await (const p of fetchPages(cfg({ MAX_PAGES: 3 }), { fetchImpl, maxRetries: 0, timeoutMs: 1000 })) {
    pages.push(p);
  }
  assert.equal(pages.length, 3, "should stop at MAX_PAGES");
});
