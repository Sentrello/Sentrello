import { expect, test } from "bun:test";
import { registerForTest } from "@sentrello/module-sdk";
import { MODULES as SWEPT } from "./modules";
import { PUBLIC_BY_DESIGN } from "./public-routes";

/**
 * Everything in these modules that answers a stranger.
 *
 * Core has the same property over its own routes, and it is the one that found
 * the four public pages nobody was watching. These modules carry roughly four
 * times Core's anonymous surface — a storefront, a booking page, a published
 * documentation site, a mailing list's subscribe and unsubscribe pages, a
 * shared file — and until now nothing enumerated it. The two real
 * vulnerabilities in the 2026-09-04 security pass were both here.
 *
 * The rule is not "these routes are safe". It is that **the list is complete**:
 * adding a route that answers without a session fails this test until somebody
 * writes down what authenticates it. A reviewer can then argue with the entry
 * instead of having to rediscover the route.
 *
 * 401 means a session was demanded, so those need no entry. Anything else ran
 * its handler for a caller who presented nothing.
 */

const MODULES = SWEPT;

test("no module answers a stranger on a route nobody has reviewed", async () => {
  const unreviewed: string[] = [];
  let checked = 0;

  for (const [name, mod] of Object.entries(MODULES)) {
    const app = registerForTest(mod) as unknown as {
      routes?: { method: string; path: string }[];
      request: (url: string, init?: RequestInit) => Promise<Response>;
    };

    const seen = new Set<string>();
    for (const route of app.routes ?? []) {
      if (route.method === "ALL") continue;
      const key = `${route.method} ${route.path}`;
      if (seen.has(key)) continue;
      seen.add(key);
      checked += 1;
      if (PUBLIC_BY_DESIGN.has(key)) continue;

      const path = route.path
        .replace(/:[A-Za-z]+\{[^}]*\}/g, "nothing")
        .replace(/:[A-Za-z]+/g, "nothing")
        .replace(/\*/g, "nothing");
      const res = await app.request(`http://localhost${path}`, {
        method: route.method,
        // No cookie, no header, nothing. A stranger.
        ...(route.method === "GET" || route.method === "DELETE"
          ? {}
          : { body: "{}", headers: { "content-type": "application/json" } }),
      });
      // 401 is the right answer: it asked for a session.
      if (res.status !== 401)
        unreviewed.push(`${name}: ${key} -> ${res.status}`);
    }
  }

  // So an enumeration that quietly returns nothing cannot pass as "all clear".
  expect(checked).toBeGreaterThan(150);
  // Named rather than counted, so a regression says which door opened.
  expect(unreviewed).toEqual([]);
}, 180_000);
