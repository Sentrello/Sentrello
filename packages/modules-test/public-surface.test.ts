import { expect, test } from "bun:test";
import { createModuleApp, registerForTest } from "@sentrello/module-sdk";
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

/**
 * A lapsed licence leaves every one of those pages answering as before.
 *
 * The per-request entitlement gates in `licence-lapse.test.ts` take the
 * working side of each module away the moment its licence goes. This is the
 * other half of that decision: the storefront and its checkout, the booking
 * pages, the published documentation site, the unsubscribe links, the shared
 * files and reports belong to the business's own customers, and a billing
 * lapse must not become an outage for them. Same request, same stranger, one
 * entitled instance and one lapsed — every public route must give the same
 * answer on both. A gate that crept onto one of these routes turns its
 * answer into 404 on the lapsed side, and this names the door that closed.
 *
 * mod-links' redirect is the one deliberate exception in behaviour, not in
 * status: on a lapse it declines via `next()` rather than answering, which on
 * a bare app is the same status a stranger with an unknown key sees anyway —
 * and `mod-links/src/root-route.test.ts` pins the handing-back itself.
 *
 * The till's customer display is the one exception in *status*, and it is the
 * other side of the same argument. A storefront, a booking page and a receipt
 * belong to the business's customers, who did not choose the licence and must
 * not be the ones an outage lands on. A second screen on a counter belongs to
 * the business: it is till equipment, it shows a bill the till can no longer
 * ring up, and an unlicensed instance serving its sales to anybody holding an
 * address would be the gate failing open. It is listed below rather than left
 * out, and the closure is asserted rather than skipped — see
 * [[the-guard-that-spares-one-thing]].
 */
const LAPSE_MAY_CLOSE = new Set([
  "GET /api/pos/display/:token",
  "GET /pos/display/:token",
  /*
   * And the printer, for the same reason as the display and more plainly: a
   * receipt printer is till equipment. An instance whose licence has lapsed
   * cannot ring up a sale, so there is no receipt for it to print, and going on
   * handing paper to anything holding an address would be the gate failing open.
   */
  "POST /api/pos/cloudprnt/:token",
  "GET /api/pos/cloudprnt/:token",
  "DELETE /api/pos/cloudprnt/:token",
]);

test("a lapsed licence changes no answer on the public surface", async () => {
  const changed: string[] = [];
  const closed: string[] = [];
  let checked = 0;

  for (const [name, mod] of Object.entries(MODULES)) {
    const entitled = registerForTest(mod) as unknown as {
      routes?: { method: string; path: string }[];
      request: (url: string, init?: RequestInit) => Promise<Response>;
    };
    const lapsed = registerForTest(mod, createModuleApp(), () => false);

    const seen = new Set<string>();
    for (const route of entitled.routes ?? []) {
      const key = `${route.method} ${route.path}`;
      if (!PUBLIC_BY_DESIGN.has(key) || seen.has(key)) continue;
      seen.add(key);
      checked += 1;

      const path = route.path
        .replace(/:[A-Za-z]+\{[^}]*\}/g, "nothing")
        .replace(/:[A-Za-z]+/g, "nothing")
        .replace(/\*/g, "nothing");
      const init: RequestInit = {
        method: route.method,
        ...(route.method === "GET" || route.method === "DELETE"
          ? {}
          : { body: "{}", headers: { "content-type": "application/json" } }),
      };
      const before = await entitled.request(`http://localhost${path}`, init);
      const after = await lapsed.request(`http://localhost${path}`, init);
      if (LAPSE_MAY_CLOSE.has(key)) {
        // Named, and pinned: a door that is *meant* to close has to be seen
        // closing, or the exception quietly covers it opening as well.
        closed.push(`${name}: ${key} -> ${after.status}`);
        continue;
      }
      if (after.status !== before.status) {
        changed.push(
          `${name}: ${key} -> ${before.status} became ${after.status}`,
        );
      }
    }
  }

  // Most of the public list, allowing for routes seen once per spelling.
  expect(checked).toBeGreaterThan(50);
  expect(changed).toEqual([]);
  // And every exception actually took the answer away.
  expect(closed.sort()).toEqual([
    "pos: DELETE /api/pos/cloudprnt/:token -> 404",
    /*
     * The fetch is 404 licensed as well, because a stranger's address has no job
     * waiting — so this is the one line here that does not demonstrate anything
     * on its own. The poll and the confirmation are what prove the gate took the
     * answer away; this is listed so the set is the whole set.
     */
    "pos: GET /api/pos/cloudprnt/:token -> 404",
    "pos: GET /api/pos/display/:token -> 404",
    "pos: GET /pos/display/:token -> 404",
    "pos: POST /api/pos/cloudprnt/:token -> 404",
  ]);
}, 180_000);
