import { expect, test } from "bun:test";
import {
  createModuleApp,
  defineModule,
  registerForTest,
} from "@sentrello/module-sdk";
import links from "./index";

/**
 * This module claims `/:key` at the root, and must not keep what it catches.
 *
 * A custom domain answers on the bare path — `acme.link/spring` — so the
 * redirect has to be registered at the root of the same instance that serves
 * everything else. That single route matches *every* single-segment path on
 * the host: `/healthz`, `/docs`, and whatever the next module registers.
 *
 * It used to answer `404` when the request was not for a link. That reads as
 * harmless and is not: the host registers `/healthz` before any module loads,
 * and once this module was on our own instance for the first time, `/healthz` began
 * returning 404 to a container health check that had been passing for months.
 * The instance was fine. Docker called it unhealthy, and a deploy script that
 * checks the version through that endpoint refused to believe the deploy had
 * worked.
 *
 * So the rule is: not a verified custom domain, not ours — hand the request
 * back rather than answering it. That needs no list of paths to protect, which
 * matters more than it looks: a list would have to name every root path every
 * other module might ever register, and would be wrong the first time one was
 * added.
 */

/**
 * A stand-in for the host, registered *after* this module — which is the real
 * order and the whole reason the bug existed.
 *
 * `apps/server/src/index.ts` calls `loadModules` at line 74 and registers
 * `/healthz` at line 129. Hono runs every handler that matches, in the order
 * they were added, until one returns a response — so a module's root wildcard
 * is consulted *before* the server's own routes, not after. Writing this test
 * the intuitive way round, host first, made it pass against the bug.
 */
const host = defineModule({
  id: "test-host",
  tier: "free",
  register(ctx) {
    ctx.app.get("/healthz", (c) => c.json({ status: "ok" }));
    // A second one, so the test is about "paths this module does not own"
    // rather than about one special-cased name.
    ctx.app.get("/robots.txt", (c) => c.text("User-agent: *"));
  },
});

test("a path this module does not own is handed back, not answered", async () => {
  // The real order: modules load, then the host adds its own routes.
  const app = registerForTest(links);
  registerForTest(host, app);

  for (const path of ["/healthz", "/robots.txt"]) {
    const res = await app.request(`http://localhost${path}`);
    expect(res.status, `${path} was swallowed by the link redirect`).toBe(200);
  }
});

/**
 * The same property on a lapsed licence, where it is easiest to lose.
 *
 * The rest of the module answers 404 per request the moment the licence
 * goes. Applying that same gate to `/:key` would take every single-segment
 * path on the instance with it — the health check first. A lapse has to make
 * the redirect decline, not answer.
 */
test("a lapsed licence makes the root route decline, not answer", async () => {
  const app = registerForTest(links, createModuleApp(), () => false);
  registerForTest(host, app);

  for (const path of ["/healthz", "/robots.txt"]) {
    const res = await app.request(`http://localhost${path}`);
    expect(res.status, `${path} was swallowed on a lapsed licence`).toBe(200);
  }
});

/**
 * Deliberately not tested here: that `/l/:key` still answers for a real link.
 *
 * That path reaches the database on its first line, and this module's tests
 * have no schema behind them — the assertion would be about a missing table
 * rather than about routing. What this file is for is the root route giving
 * back what is not its own, which needs no database to be true or false.
 */
