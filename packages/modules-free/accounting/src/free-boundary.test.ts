import { afterAll, beforeAll, expect, test } from "bun:test";
import { auth } from "@sentrello/auth";
import { signUpAsOwner } from "@sentrello/auth/testing";
import { db, eq, schema } from "@sentrello/db";
import { registerForTest } from "@sentrello/module-sdk";
import accounting from "./index";

/**
 * What this package answers with nothing else installed.
 *
 * The other half of Accounting is `pro-accounting`, a package in another
 * repository, and nothing here can prove it still answers. What this package
 * can and must prove is its own half: with no other module loaded at all, a
 * business still has its accounts, its money in and out, its journal and its
 * two statements — and is not offered the manual journal entry, whose route
 * is not here.
 */
const suffix = crypto.randomUUID().slice(0, 8);
const app = registerForTest(accounting);

let orgId: string;
let headers: Headers;
const email = `accounting-free-${suffix}@example.test`;

beforeAll(async () => {
  const signUp = await signUpAsOwner({
    email,
    password: "correct-horse-battery-staple",
    name: "Owner",
  });
  const cookie = signUp.headers.get("set-cookie");
  if (!cookie) throw new Error("sign-up returned no session cookie");
  headers = new Headers({ cookie, "content-type": "application/json" });

  const org = await auth.api.createOrganization({
    body: { name: `Accounting Free ${suffix}`, slug: `acc-free-${suffix}` },
    headers,
  });
  if (!org) throw new Error("could not create organization");
  orgId = org.id;
  await auth.api.setActiveOrganization({
    body: { organizationId: orgId },
    headers,
  });
});

afterAll(async () => {
  await db.delete(schema.member).where(eq(schema.member.organizationId, orgId));
  await db
    .delete(schema.organizations)
    .where(eq(schema.organizations.id, orgId));
  const [user] = await db
    .select({ id: schema.user.id })
    .from(schema.user)
    .where(eq(schema.user.email, email));
  if (user) {
    await db.delete(schema.session).where(eq(schema.session.userId, user.id));
    await db.delete(schema.account).where(eq(schema.account.userId, user.id));
    await db.delete(schema.user).where(eq(schema.user.id, user.id));
  }
});

test("this half answers on its own", async () => {
  for (const path of [
    "/api/accounts",
    "/api/transactions",
    "/api/journal",
    "/api/reports/profit-and-loss",
    "/api/reports/balance-sheet",
  ]) {
    const res = await app.request(`http://localhost${path}`, { headers });
    expect(res.status).toBe(200);
  }
});

/**
 * The journal says whether to draw "post an entry by hand", and the answer is
 * whether the route that takes one is registered — an owner may create, so
 * the permission is not what decides it here.
 */
test("posting by hand is offered only where its route is", async () => {
  const mayPost = async (to: typeof app) =>
    (
      (await (
        await to.request("http://localhost/api/journal", { headers })
      ).json()) as { mayPost: boolean }
    ).mayPost;

  expect(await mayPost(app)).toBe(false);

  // What `pro-accounting` registers, stood in for by a route of the same
  // method and path on a second app.
  const withEntries = registerForTest(accounting);
  withEntries.post("/api/journal/entries", (c) => c.json({}));
  expect(await mayPost(withEntries)).toBe(true);
});
