import { afterAll, beforeAll, expect, test } from "bun:test";
import { auth } from "@sentrello/auth";
import { signUpAsOwner } from "@sentrello/auth/testing";
import { db, eq, schema } from "@sentrello/db";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import shopModule from "@sentrello/mod-shop";
import { registerForTest, secrets } from "@sentrello/module-sdk";
import posModule from "./index";

/**
 * Pairing a card reader to a till.
 *
 * The thing being protected is that the pairing is on the server. A reader is
 * a physical object standing beside one till, and keeping that fact in the
 * tablet's own storage means clearing site data detaches the card machine —
 * the till forgets how to take a card and nothing says why.
 *
 * Stripe is a local fake, so none of this waits on hardware or on a network.
 */

const suffix = crypto.randomUUID().slice(0, 8);
process.env.SENTRELLO_SECRET_KEY ||= `test-secret-${suffix}`;

const app = registerForTest(shopModule);
registerForTest(posModule, app);

let orgId: string;
let userId: string;
let headers: Headers;
let stripe: ReturnType<typeof Bun.serve>;
let previousBase: string | undefined;

const json = async <T>(res: Response): Promise<T> => (await res.json()) as T;
const get = (path: string) =>
  app.request(`http://localhost${path}`, { headers });
const put = (path: string, body: unknown) =>
  app.request(`http://localhost${path}`, {
    method: "PUT",
    headers,
    body: JSON.stringify(body),
  });
const post = (path: string, body: unknown) =>
  app.request(`http://localhost${path}`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });

beforeAll(async () => {
  await runModuleMigrations(
    `${import.meta.dir}/../../mod-shop/drizzle`,
    "__drizzle_migrations_mod_shop",
  );
  await runModuleMigrations(
    `${import.meta.dir}/../drizzle`,
    "__drizzle_migrations_mod_pos",
  );

  stripe = Bun.serve({
    port: 0,
    fetch: () =>
      Response.json({
        data: [
          { id: "tmr_front", label: "Front counter", status: "online" },
          { id: "tmr_van", label: "Van", status: "offline" },
        ],
      }),
  });
  previousBase = process.env.STRIPE_API_BASE;
  process.env.STRIPE_API_BASE = `http://localhost:${stripe.port}`;

  const signUp = await signUpAsOwner({
    email: `readers-${suffix}@example.test`,
    password: "correct-horse-battery-staple",
    name: "Till Owner",
  });
  const cookie = signUp.headers.get("set-cookie");
  if (!cookie) throw new Error("sign-up returned no session cookie");
  userId = signUp.response.user.id;
  headers = new Headers({ cookie, "content-type": "application/json" });

  const org = await auth.api.createOrganization({
    body: { name: `Readers ${suffix}`, slug: `readers-${suffix}` },
    headers,
  });
  if (!org) throw new Error("could not create organization");
  orgId = org.id;
  await auth.api.setActiveOrganization({
    body: { organizationId: org.id },
    headers,
  });
});

afterAll(async () => {
  stripe.stop(true);
  process.env.STRIPE_API_BASE = previousBase;
  await db
    .delete(schema.paymentAccounts)
    .where(eq(schema.paymentAccounts.organizationId, orgId));
  await db.delete(schema.member).where(eq(schema.member.organizationId, orgId));
  await db
    .delete(schema.organizations)
    .where(eq(schema.organizations.id, orgId));
  await db.delete(schema.session).where(eq(schema.session.userId, userId));
  await db.delete(schema.account).where(eq(schema.account.userId, userId));
  await db.delete(schema.user).where(eq(schema.user.id, userId));
});

/** A connected Stripe account, the way Settings would have stored one. */
async function connectStripe() {
  await db.insert(schema.paymentAccounts).values({
    organizationId: orgId,
    provider: "stripe",
    mode: "test",
    publicKey: "pk_test_fake",
    secretKey: secrets.seal("sk_test_fake"),
    enabled: true,
  });
}

test("no card connection is said out loud, not left as an empty list", async () => {
  const answer = await json<{ readers: unknown[]; connected: boolean }>(
    await get("/api/pos/readers"),
  );
  // "No readers" and "no processor" are different problems with different
  // fixes, and a screen that cannot tell them apart sends somebody looking for
  // a reader that was never going to appear.
  expect(answer.readers).toEqual([]);
  expect(answer.connected).toBe(false);
});

test("a connected account lists its readers, offline ones included", async () => {
  await connectStripe();
  const answer = await json<{
    readers: { id: string; label: string; status: string }[];
    connected: boolean;
  }>(await get("/api/pos/readers"));

  expect(answer.connected).toBe(true);
  expect(answer.readers.map((r) => r.id)).toEqual(["tmr_front", "tmr_van"]);
  expect(answer.readers[1]?.status).toBe("offline");
});

test("a till appears the first morning it opens a drawer", async () => {
  // The dead end this closes: a row in pos.terminals only exists once somebody
  // has paired something, so a screen listing only those rows could never show
  // the first till and nobody could pair anything at all.
  const before = await json<{ terminals: { terminalId: string }[] }>(
    await get("/api/pos/terminals"),
  );
  expect(before.terminals).toHaveLength(0);

  await post("/api/pos/drawers", { openingFloatCents: 5000, terminalId: "T1" });

  const after = await json<{ terminals: { terminalId: string }[] }>(
    await get("/api/pos/terminals"),
  );
  expect(after.terminals.map((t) => t.terminalId)).toEqual(["T1"]);
});

test("pairing a reader sticks, and unpairing it sticks too", async () => {
  await put("/api/pos/terminals/T1", { cardReaderId: "tmr_front" });
  let list = await json<{ terminals: { cardReaderId: string | null }[] }>(
    await get("/api/pos/terminals"),
  );
  expect(list.terminals[0]?.cardReaderId).toBe("tmr_front");

  await put("/api/pos/terminals/T1", { cardReaderId: null });
  list = await json<{ terminals: { cardReaderId: string | null }[] }>(
    await get("/api/pos/terminals"),
  );
  expect(list.terminals[0]?.cardReaderId).toBeNull();
});

test("a reader this account does not have is refused at the settings screen", async () => {
  // Stored happily, it would fail at the counter in front of a customer, which
  // is the worst possible moment to find out a setting was a typo.
  const res = await put("/api/pos/terminals/T1", { cardReaderId: "tmr_typo" });
  expect(res.status).toBe(400);
});

test("renaming a till does not quietly detach its card machine", async () => {
  await put("/api/pos/terminals/T1", { cardReaderId: "tmr_front" });
  await put("/api/pos/terminals/T1", { label: "Front counter" });

  const list = await json<{
    terminals: { label: string | null; cardReaderId: string | null }[];
  }>(await get("/api/pos/terminals"));
  // Absent is not null. Collapsing the two is the exact failure that storing
  // this on the server was meant to prevent.
  expect(list.terminals[0]?.label).toBe("Front counter");
  expect(list.terminals[0]?.cardReaderId).toBe("tmr_front");

  // Null clears the name; it used to be skipped with a 200.
  expect((await put("/api/pos/terminals/T1", { label: null })).status).toBe(
    200,
  );
  const cleared = await json<{
    terminals: { label: string | null; cardReaderId: string | null }[];
  }>(await get("/api/pos/terminals"));
  expect(cleared.terminals[0]?.label).toBeNull();
  expect(cleared.terminals[0]?.cardReaderId).toBe("tmr_front");
});
