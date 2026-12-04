import { expect, test } from "bun:test";
import { registerForTest } from "@sentrello/module-sdk";
import links from "./index";

/**
 * Everything this module answers a stranger on.
 *
 * Unlike every other module here, most of this one's value *is* public: a
 * short link nobody can follow without signing in is not a short link. Which
 * makes the list below the important thing — not "these are safe", but that
 * the list is complete, so a new anonymous route fails this until somebody
 * writes down what stands in for a session.
 */
const PUBLIC_BY_DESIGN = new Set([
  // The redirect on this instance's own host, under a prefix so it cannot
  // shadow the application. There is nothing to authenticate: following a
  // link is the product.
  "GET /l/:key",
  "POST /l/:key",
  // The same on a domain the business verified. Unverified hosts are not
  // served at all, so this cannot answer for a domain nobody proved they own.
  "GET /:key",
  "POST /:key",
  // The bare custom domain, which somebody types having seen it on a van.
  // Same rule as the two above: only a verified host with an address set
  // gets an answer, and everything else — this instance's own front page
  // first — is handed back untouched.
  "GET /",
  // A business's own back end reporting a signup or a purchase. There is no
  // session — the caller is their server — and a bearer token this instance
  // issued is what authenticates it, compared in constant time against every
  // business so the timing says nothing about which one matched.
  "POST /api/links/track/lead",
  "POST /api/links/track/sale",
]);

test("no route answers a stranger unless it is on the list", async () => {
  const app = registerForTest(links) as unknown as {
    routes?: { method: string; path: string }[];
    request: (url: string, init?: RequestInit) => Promise<Response>;
  };

  const unreviewed: string[] = [];
  const seen = new Set<string>();
  let checked = 0;

  for (const route of app.routes ?? []) {
    if (route.method === "ALL") continue;
    const key = `${route.method} ${route.path}`;
    if (seen.has(key)) continue;
    seen.add(key);
    checked += 1;
    if (PUBLIC_BY_DESIGN.has(key)) continue;

    const path = route.path.replace(/:[A-Za-z]+/g, "nothing");
    const res = await app.request(`http://localhost${path}`, {
      method: route.method,
      // No cookie, no header. A stranger.
      ...(route.method === "GET" || route.method === "DELETE"
        ? {}
        : { body: "{}", headers: { "content-type": "application/json" } }),
    });
    if (res.status !== 401) unreviewed.push(`${key} -> ${res.status}`);
  }

  /**
   * A floor, so an enumeration that quietly returns nothing cannot pass as all
   * clear. Not a count of this module's routes — that would fail the next time
   * somebody deletes one correctly.
   */
  expect(checked).toBeGreaterThan(10);
  expect(unreviewed).toEqual([]);

  /**
   * And every route on the list is real.
   *
   * A list that keeps an entry for a route that no longer exists is a list
   * nobody trusts, and the next person adds to it rather than arguing with it.
   */
  for (const named of PUBLIC_BY_DESIGN) {
    expect(seen.has(named)).toBe(true);
  }
}, 60_000);
