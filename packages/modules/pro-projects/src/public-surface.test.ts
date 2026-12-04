import { expect, test } from "bun:test";
import { registerForTest, resetRateLimits } from "@sentrello/module-sdk";
import projects from "./index";

/**
 * Every route this package answers a stranger with is on the list below.
 *
 * `pro-core` and `pro-links` have had this since the security pass; this
 * package never got one, and it serves a genuinely anonymous page — the share
 * link a customer opens to look at their job. So a second anonymous route
 * could have been added here and no test anywhere would have noticed, which is
 * the exact failure this shape of property exists to prevent.
 *
 * The list is not "these are safe". It is that the list is **complete**: a new
 * anonymous route fails this until somebody writes down what stands in for a
 * session.
 */
const PUBLIC_BY_DESIGN = new Set([
  // The page a customer opens to see a job. No session and no permission: the
  // token is the credential, 192 bits of it, and the route sits one segment
  // deep under its own prefix so it cannot shadow anything else.
  "GET /p/:token",
]);

test("no route answers a stranger unless it is on the list", async () => {
  const app = registerForTest(projects) as unknown as {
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

    const path = route.path
      .replace(/:[A-Za-z]+\{[^}]*\}/g, "nothing")
      .replace(/:[A-Za-z]+/g, "nothing")
      .replace(/\*/g, "nothing");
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

  /**
   * A floor, so an enumeration that quietly returns nothing cannot pass as all
   * clear. Not a count of this package's routes — that would fail the next
   * time somebody deletes one correctly.
   */
  expect(checked).toBeGreaterThan(20);
  expect(unreviewed).toEqual([]);

  /**
   * And every route on the list is real.
   *
   * A list keeping an entry for a route that no longer exists is a list nobody
   * trusts, and the next person adds to it rather than arguing with it.
   */
  for (const named of PUBLIC_BY_DESIGN) {
    expect(seen.has(named)).toBe(true);
  }
}, 60_000);

/**
 * The share page is limited per caller, like every other token page.
 *
 * Guessing is not the worry — the token is 192 bits. The worry is a public
 * address that reads three tables and writes one on every hit, with nothing
 * between it and a loop, on the smallest box the business could rent.
 */
test("a caller hammering share links is made to wait", async () => {
  resetRateLimits();
  const app = registerForTest(projects);
  let refused = false;
  for (let i = 0; i < 80 && !refused; i++) {
    const res = await app.request(
      `http://localhost/p/${crypto.randomUUID().replaceAll("-", "")}`,
    );
    refused = res.status === 429;
  }
  expect(refused).toBe(true);
  resetRateLimits();
});
