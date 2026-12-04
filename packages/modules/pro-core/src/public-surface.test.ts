import { expect, test } from "bun:test";
import { registerForTest, resetRateLimits } from "@sentrello/module-sdk";
import proCore from "./index";

/**
 * Everything Pro answers a stranger on.
 *
 * Core and Modules each have this property; Pro is the paid half and had
 * neither. Its anonymous surface is small, and money runs through it: the
 * button a customer presses to pay an invoice, and the address an outside
 * system starts an automation on. One more appearing unnoticed is the failure
 * this exists to prevent.
 *
 * The Stripe webhook used to be on this list. It is not a route here any more
 * — the platform owns one address per processor and this module declares that
 * it listens, so the signature check, the verification against the
 * connection's own secret and the de-duplication all happen before anything
 * of ours is called.
 *
 * The rule is not "these are safe". It is that **the list is complete**: a new
 * route that answers without a session fails this until somebody writes down
 * what stands in for one, and a reviewer can then argue with the entry instead
 * of having to find the route.
 */

/** Reachable without a session on purpose, and what authenticates each. */
const PUBLIC_BY_DESIGN = new Set([
  // A customer paying their own invoice from the portal link they were sent.
  // The 32-byte token is the whole credential, compared in constant time, and
  // it is checked against *that* invoice — a valid token cannot pay somebody
  // else's. Rate-limited per caller, which it was not until 2026-09-28:
  // every other portal-token route in Core limits before it reads anything,
  // and this one does more work than any of them.
  "POST /portal/:token/pay/:invoiceId",
  // An outside system starting a webhook-triggered automation. The secret in
  // the URL is the whole credential, compared in constant time; wrong id,
  // wrong secret, paused and missing all answer the same 404, and the route
  // is rate-limited per caller and per automation before anything is read.
  "POST /api/workflows/hooks/:id/:secret",
]);

test("no Pro route answers a stranger unless it is on the list", async () => {
  const app = registerForTest(proCore) as unknown as {
    routes?: { method: string; path: string }[];
    request: (url: string, init?: RequestInit) => Promise<Response>;
  };

  const unreviewed: string[] = [];
  let checked = 0;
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
      .replace(/:[A-Za-z]+/g, "nothing");
    const res = await app.request(`http://localhost${path}`, {
      method: route.method,
      // No cookie, no header. A stranger.
      ...(route.method === "GET" || route.method === "DELETE"
        ? {}
        : { body: "{}", headers: { "content-type": "application/json" } }),
    });
    // 401 is the right answer: it asked for a session.
    if (res.status !== 401) unreviewed.push(`${key} -> ${res.status}`);
  }

  /*
   * So an enumeration that quietly returns nothing cannot pass as all clear.
   *
   * A floor rather than a count: it exists to catch `app.routes` coming back
   * empty, not to pin how many routes this module has. It was 5, and four
   * duplicate routes were deleted on 2026-09-05 — leaving no margin at all,
   * which is a test that fails the next time somebody removes something
   * correctly.
   */
  expect(checked).toBeGreaterThan(2);
  expect(unreviewed).toEqual([]);
}, 60_000);

/**
 * And the payment route refuses a caller who will not stop.
 *
 * The limit is not against guessing the token — 32 random bytes compared in
 * constant time is not guessable. It is against a public path that reads an
 * invoice and then reaches a payment provider, on a box that is often the
 * smallest one the customer could rent. Every sibling portal route in Core
 * has carried one for months; this route had none until 2026-09-28.
 *
 * A made-up token is enough to prove it, because the limit is applied
 * before the token is resolved — which is the order that matters.
 */
test("the portal payment route rate-limits a caller", async () => {
  resetRateLimits();
  const app = registerForTest(proCore);
  const hit = () =>
    app.request("http://localhost/portal/not-a-real-token/pay/nope", {
      method: "POST",
    });

  let sawLimit = false;
  for (let i = 0; i < 40; i += 1) {
    const res = await hit();
    if (res.status === 429) {
      expect(res.headers.get("retry-after")).toBeTruthy();
      sawLimit = true;
      break;
    }
  }
  expect(sawLimit, "forty attempts and never a 429").toBe(true);
  resetRateLimits();
});

/**
 * And each of them says how much it will take.
 *
 * The server's own ceiling is sized for the one feature that legitimately wants
 * half a gigabyte: reading an archive back in, behind a session and a permission.
 * Paying an invoice is a few bytes and a webhook naming a run is not much more,
 * so everything between the two was a gap anybody holding one of these links
 * could stand in. `publicBodyLimit` compares `content-length` when there is one
 * and counts the stream when there is not, because a declared length is a claim
 * by the sender and a chunked request makes none.
 *
 * Matched on the middleware's name in the route table rather than on identity:
 * Hono's `bodyLimit` returns a fresh closure per registration.
 */
test("every public route that takes a body says how much it takes", () => {
  const app = registerForTest(proCore) as unknown as {
    routes?: { method: string; path: string; handler: { name?: string } }[];
  };
  const routes = app.routes ?? [];
  const limits = routes
    .filter((r) => /^bodyLimit/.test(r.handler?.name ?? ""))
    .map((r) => r.path);

  const covered = (pattern: string, path: string) =>
    pattern === path ||
    pattern === "*" ||
    pattern === "/*" ||
    (pattern.endsWith("/*") && path.startsWith(pattern.slice(0, -1)));

  const uncapped: string[] = [];
  // Deduplicated, because the table holds a row per registration and a route
  // with middleware on it appears more than once.
  const checkedKeys = new Set<string>();
  for (const route of routes) {
    if (!["POST", "PUT", "PATCH"].includes(route.method)) continue;
    const key = `${route.method} ${route.path}`;
    if (!PUBLIC_BY_DESIGN.has(key) || checkedKeys.has(key)) continue;
    checkedKeys.add(key);
    if (!limits.some((pattern) => covered(pattern, route.path))) {
      uncapped.push(`${route.method} ${route.path}`);
    }
  }

  // So a sweep that found no public writes cannot pass as a clean one.
  expect(checkedKeys.size).toBe(2);
  expect(uncapped).toEqual([]);
});

/**
 * And asked, not only read.
 *
 * The sweep above compares a route's path with the paths the limits were
 * registered on, which contains this file's own reading of how Hono matches a
 * pattern — two copies of one rule. So each door is posted to with more than it
 * takes. No fixtures: the limit answers before the handler runs.
 */
test("an oversized body is refused at both public doors, by the door", async () => {
  const app = registerForTest(proCore) as unknown as {
    request: (url: string, init?: RequestInit) => Promise<Response>;
  };
  for (const path of [
    "/portal/nothing/pay/nothing",
    "/api/workflows/hooks/nothing/nothing",
  ]) {
    const res = await app.request(`http://localhost${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: `{"padding":"${"x".repeat(2 * 1024 * 1024)}"}`,
    });
    expect(res.status, `${path} took two megabytes`).toBe(413);
  }
});
