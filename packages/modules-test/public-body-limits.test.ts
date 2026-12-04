import { expect, test } from "bun:test";
import { registerForTest } from "@sentrello/module-sdk";
import { MODULES } from "./modules";
import { PUBLIC_BY_DESIGN } from "./public-routes";

/**
 * Every public door says how much it will take.
 *
 * The server's own ceiling is sized for the one feature that legitimately wants
 * half a gigabyte: reading an archive back in, behind a session and a permission.
 * Everything a stranger can post to is a form — a checkout, a booking, a
 * subscribe box, a password on a share page — and the gap between a few hundred
 * bytes and that ceiling is a gap anybody on the internet can stand in. Before
 * the ceiling was set explicitly, Bun's own 128MB default was standing in for a
 * decision nobody had made, which is not better.
 *
 * `publicBodyLimit` is Hono's body limit under a name and a number of ours. It
 * compares `content-length` when there is one and counts the stream when there is
 * not, so a sender cannot talk its way past by lying or by saying nothing.
 *
 * The list of public routes is `public-surface.test.ts`'s job; this asks only
 * that each one which takes a body has a limit registered over it. Adding a
 * public POST fails here until it does, which is the point — the one that goes
 * unnoticed is the one added a year from now.
 */

/** A route that carries a body. GET and DELETE do not. */
const TAKES_A_BODY = new Set(["POST", "PUT", "PATCH"]);

/**
 * Hono's own name for the middleware, which is what a route table shows.
 *
 * Matched on the function's name rather than on identity because the table holds
 * whatever `app.use` was given, and `bodyLimit` returns a fresh closure per
 * registration.
 */
const IS_A_LIMIT = /^bodyLimit/;

/** Does a registered middleware path cover this route's path? */
function covers(pattern: string, path: string): boolean {
  if (pattern === path) return true;
  if (pattern === "*" || pattern === "/*") return true;
  if (pattern.endsWith("/*")) return path.startsWith(pattern.slice(0, -1));
  // `/:key` and the like: one segment, which matches any single segment.
  const theirs = pattern.split("/");
  const ours = path.split("/");
  if (theirs.length !== ours.length) return false;
  return theirs.every(
    (part, i) => part === ours[i] || part.startsWith(":") || part === "*",
  );
}

test("every public route that takes a body says how much it takes", () => {
  const uncapped: string[] = [];
  // Deduplicated: the route table holds a row per registration, so a route with
  // middleware on it appears more than once and would inflate the floor below.
  const checkedKeys = new Set<string>();

  for (const [name, mod] of Object.entries(MODULES)) {
    const app = registerForTest(mod) as unknown as {
      routes?: { method: string; path: string; handler: { name?: string } }[];
    };
    const routes = app.routes ?? [];
    const limits = routes
      .filter((r) => IS_A_LIMIT.test(r.handler?.name ?? ""))
      .map((r) => r.path);

    for (const route of routes) {
      if (!TAKES_A_BODY.has(route.method)) continue;
      const key = `${route.method} ${route.path}`;
      if (!PUBLIC_BY_DESIGN.has(key) || checkedKeys.has(key)) continue;
      checkedKeys.add(key);
      if (!limits.some((pattern) => covers(pattern, route.path))) {
        uncapped.push(`${name}: ${route.method} ${route.path}`);
      }
    }
  }

  // So a sweep that found no public writes at all cannot pass as a clean one.
  expect(checkedKeys.size).toBeGreaterThan(15);
  expect(uncapped).toEqual([]);
});

/**
 * And asked, not only read.
 *
 * The sweep above compares a route's path with the paths the limits were
 * registered on, which means it contains my own reading of how Hono matches a
 * pattern. Two copies of one rule: if that reading is wrong, the sweep passes and
 * nothing is capped. So one representative door per module is actually posted to,
 * with more than it takes.
 *
 * No fixtures: the limit answers before the handler runs, which is the point of
 * it. A route that is not capped answers whatever it answers to an empty-ish
 * body — a 400, a 404, a 302 — and never 413.
 */
const TOO_MUCH = "x".repeat(2 * 1024 * 1024);

const DOORS: [string, string][] = [
  ["scheduling", "/api/booking"],
  ["scheduling", "/book/not-a-real-service"],
  ["newsletter", "/newsletter/subscribe"],
  ["shop", "/api/shop/storefront/checkout"],
  ["shop", "/api/shop/account/sign-in"],
  ["documents", "/documents/shared/not-a-real-token"],
  ["subscriptions", "/portal/not-a-real-token/subscriptions/nothing"],
];

test("an oversized body is refused at every public door, by the door", async () => {
  for (const [name, path] of DOORS) {
    const mod = MODULES[name as keyof typeof MODULES];
    expect(mod, `no module called ${name}`).toBeDefined();
    const app = registerForTest(mod) as unknown as {
      request: (url: string, init?: RequestInit) => Promise<Response>;
    };
    const res = await app.request(`http://localhost${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ padding: TOO_MUCH }),
    });
    expect(res.status, `${name}: ${path} took two megabytes`).toBe(413);
  }
});
