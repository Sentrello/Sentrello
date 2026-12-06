import { afterAll, beforeAll, expect, test } from "bun:test";
import { db, eq, schema } from "@sentrello/db";
import { baseUrl } from "@sentrello/db/base-url";
import { dropOrganization } from "@sentrello/db/testing";
import { Hono } from "hono";
import { newApiKey } from "./api-keys";
import { type AppEnv, requirePermission, requireSession } from "./hono";
import { auth } from "./index";
import { signUpAsOwner } from "./testing";

/**
 * A write made with the session cookie has to come from this instance.
 *
 * `SameSite=Lax` was the only thing between a signed-in browser and a page on
 * a sibling subdomain posting on its behalf. The cases below are the ones that
 * must stay true: the forged post is refused, the app's own post is not, and
 * neither a key nor a route with no session is asked the question at all.
 */

const suffix = crypto.randomUUID().slice(0, 8);
const home = new URL(baseUrl()).origin;

const app = new Hono<AppEnv>();
app.post("/api/probe", requireSession(), (c) => c.json({ ok: true }));
app.get("/api/probe", requireSession(), (c) => c.json({ ok: true }));
// A key may only call a route that names a permission, so one that does.
app.post(
  "/api/probe/keyed",
  requireSession(),
  requirePermission({ settings: ["read"] }),
  (c) => c.json({ ok: true }),
);
// What a webhook receiver or a public form is: a write no session guards.
app.post("/api/probe/open", (c) => c.json({ ok: true }));

let orgId: string;
let cookie: string;
let key: string;

beforeAll(async () => {
  const signUp = await signUpAsOwner({
    email: `write-origin-${suffix}@example.test`,
    password: "correct-horse-battery-staple",
    name: "Owner",
  });
  cookie = signUp.headers.get("set-cookie") ?? "";
  const headers = new Headers({ cookie });
  const org = await auth.api.createOrganization({
    body: { name: `Origin ${suffix}`, slug: `write-origin-${suffix}` },
    headers,
  });
  if (!org) throw new Error("could not create organization");
  orgId = org.id;
  await auth.api.setActiveOrganization({
    body: { organizationId: orgId },
    headers,
  });

  const made = newApiKey();
  key = made.key;
  await db.insert(schema.apiKeys).values({
    organizationId: orgId,
    name: "probe",
    prefix: made.prefix,
    tokenHash: made.hash,
    permissions: { settings: ["read"] },
    createdBy: signUp.response.user.id,
  });
});

afterAll(async () => {
  await db
    .delete(schema.apiKeys)
    .where(eq(schema.apiKeys.organizationId, orgId));
  await dropOrganization(orgId);
});

const post = (headers: Record<string, string>, path = "/api/probe") =>
  app.request(path, { method: "POST", headers });

test("a post from another origin is refused, and told which setting decides", async () => {
  const res = await post({ cookie, origin: "https://blog.example.test" });
  expect(res.status).toBe(403);
  const body = (await res.json()) as { error: string; code: string };
  expect(body.code).toBe("INVALID_ORIGIN");
  expect(body.error).toContain("SENTRELLO_BASE_URL");
  expect(body.error).toContain("https://blog.example.test");
});

test("a sandboxed frame's null origin is another origin", async () => {
  expect((await post({ cookie, origin: "null" })).status).toBe(403);
});

test("with no origin, the browser's own word that it is cross-site is enough", async () => {
  const res = await post({ cookie, "sec-fetch-site": "cross-site" });
  expect(res.status).toBe(403);
});

test("with no origin, a sibling subdomain's same-site is refused too", async () => {
  const res = await post({ cookie, "sec-fetch-site": "same-site" });
  expect(res.status).toBe(403);
});

test("the app's own post passes", async () => {
  expect((await post({ cookie, origin: home })).status).toBe(200);
  const told = await post({ cookie, "sec-fetch-site": "same-origin" });
  expect(told.status).toBe(200);
  // Typed into the address bar or followed from a bookmark.
  expect((await post({ cookie, "sec-fetch-site": "none" })).status).toBe(200);
  // curl, a test, an older browser: neither header, and nothing to refuse on.
  expect((await post({ cookie })).status).toBe(200);
});

test("a read is never asked", async () => {
  const res = await app.request("/api/probe", {
    headers: { cookie, origin: "https://blog.example.test" },
  });
  expect(res.status).toBe(200);
});

test("a key is its own credential, wherever the script runs", async () => {
  const res = await post(
    {
      authorization: `Bearer ${key}`,
      origin: "https://blog.example.test",
      "sec-fetch-site": "cross-site",
    },
    "/api/probe/keyed",
  );
  expect(res.status).toBe(200);
});

test("a route with no session is left to its own rule", async () => {
  const res = await post(
    { origin: "https://blog.example.test", "sec-fetch-site": "cross-site" },
    "/api/probe/open",
  );
  expect(res.status).toBe(200);
});
