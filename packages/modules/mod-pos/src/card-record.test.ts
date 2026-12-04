import { afterAll, beforeAll, expect, test } from "bun:test";
import { auth } from "@sentrello/auth";
import { signUpAsOwner } from "@sentrello/auth/testing";
import { and, db, eq, schema } from "@sentrello/db";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import shopModule from "@sentrello/mod-shop";
import { registerForTest } from "@sentrello/module-sdk";
import posModule from "./index";
import { cardPayments } from "./schema";

/**
 * What the card machine said, kept so a day can be reconciled.
 *
 * The till has always known a sale went on a card and for how much. What it
 * could not do is tell somebody holding the acquirer's batch report which line
 * is which — and that reading of two lists against each other is the actual
 * daily job of running a terminal beside a till.
 */

const suffix = crypto.randomUUID().slice(0, 8);
process.env.SENTRELLO_SECRET_KEY ||= `test-secret-${suffix}`;

const app = registerForTest(shopModule);
registerForTest(posModule, app);

let orgId: string;
let userId: string;
let headers: Headers;
let productId: string;
let variantId: string;

const json = async <T>(res: Response): Promise<T> => (await res.json()) as T;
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

  const signUp = await signUpAsOwner({
    email: `card-record-${suffix}@example.test`,
    password: "correct-horse-battery-staple",
    name: "Till Owner",
  });
  const cookie = signUp.headers.get("set-cookie");
  if (!cookie) throw new Error("sign-up returned no session cookie");
  userId = signUp.response.user.id;
  headers = new Headers({ cookie, "content-type": "application/json" });

  const org = await auth.api.createOrganization({
    body: { name: `Card record ${suffix}`, slug: `card-record-${suffix}` },
    headers,
  });
  if (!org) throw new Error("could not create organization");
  orgId = org.id;
  await auth.api.setActiveOrganization({
    body: { organizationId: org.id },
    headers,
  });

  const made = await json<{
    product: { id: string };
    variant: { id: string };
  }>(await post("/api/shop/products", { name: "Bun", priceCents: 250 }));
  productId = made.product.id;
  variantId = made.variant.id;
  await app.request(`http://localhost/api/shop/products/${productId}`, {
    method: "PATCH",
    headers,
    body: JSON.stringify({ status: "published" }),
  });
});

afterAll(async () => {
  await db.delete(schema.member).where(eq(schema.member.organizationId, orgId));
  await db
    .delete(schema.organizations)
    .where(eq(schema.organizations.id, orgId));
  await db.delete(schema.session).where(eq(schema.session.userId, userId));
  await db.delete(schema.account).where(eq(schema.account.userId, userId));
  await db.delete(schema.user).where(eq(schema.user.id, userId));
});

/** Ring one bun and settle it, with whatever the machine printed. */
async function sellOnCard(
  card?: Record<string, unknown>,
  operationId?: string,
) {
  const ticket = await json<{ ticket: { id: string } }>(
    await post("/api/pos/tickets", { terminalId: "T1" }),
  );
  await post(`/api/pos/tickets/${ticket.ticket.id}/lines`, {
    productId,
    variantId,
    quantity: 1,
  });
  const res = await post(`/api/pos/tickets/${ticket.ticket.id}/tender`, {
    method: "card",
    card,
    ...(operationId ? { operationId } : {}),
  });
  return { ticketId: ticket.ticket.id, res };
}

const recordsFor = (ticketId: string) =>
  db
    .select()
    .from(cardPayments)
    .where(
      and(
        eq(cardPayments.organizationId, orgId),
        eq(cardPayments.ticketId, ticketId),
      ),
    );

test("what the machine printed is kept beside the sale", async () => {
  const { ticketId, res } = await sellOnCard({
    reference: "ch_abc123",
    brand: "Visa",
    lastFour: "4242",
    authCode: "A1B2C3",
    tipCents: 50,
  });
  expect(res.status).toBe(200);

  const [row] = await recordsFor(ticketId);
  expect(row?.reference).toBe("ch_abc123");
  expect(row?.brand).toBe("Visa");
  expect(row?.lastFour).toBe("4242");
  expect(row?.authCode).toBe("A1B2C3");
  expect(row?.amountCents).toBe(250);
  // A tip is money the business owes somebody rather than money it earned, so
  // it is its own column and not folded into the amount.
  expect(row?.tipCents).toBe(50);
  expect(row?.source).toBe("terminal");
});

test("a sale still completes when nobody typed the slip in", async () => {
  // The whole point: a till that refused a sale over a missing authorisation
  // code would be a till that stops a queue to do bookkeeping.
  const { ticketId, res } = await sellOnCard();
  expect(res.status).toBe(200);
  expect(await recordsFor(ticketId)).toHaveLength(0);
});

test("half a card number is kept as none at all", async () => {
  const { ticketId } = await sellOnCard({
    reference: "ch_six",
    lastFour: "123456",
  });
  const [row] = await recordsFor(ticketId);
  // A machine printing six digits is not giving us the last four, and half a
  // number on a receipt is worse than no number.
  expect(row?.lastFour).toBeNull();
  expect(row?.reference).toBe("ch_six");
});

test("the same authorisation is never written down twice", async () => {
  const first = await sellOnCard({ reference: "ch_replay", brand: "Visa" });
  expect(first.res.status).toBe(200);

  // A second sale, same authorisation — a terminal draining its queue after an
  // outage, or somebody keying the slip in twice. One payment happened.
  const second = await sellOnCard({ reference: "ch_replay", brand: "Visa" });
  expect(second.res.status).toBe(200);

  const all = await db
    .select()
    .from(cardPayments)
    .where(
      and(
        eq(cardPayments.organizationId, orgId),
        eq(cardPayments.reference, "ch_replay"),
      ),
    );
  expect(all).toHaveLength(1);
  // And it is the first sale that holds it, not the last one to ask.
  expect(all[0]?.ticketId).toBe(first.ticketId);
});

test("a cash sale writes nothing, whatever it is handed", async () => {
  const ticket = await json<{ ticket: { id: string } }>(
    await post("/api/pos/tickets", { terminalId: "T1" }),
  );
  await post(`/api/pos/tickets/${ticket.ticket.id}/lines`, {
    productId,
    variantId,
    quantity: 1,
  });
  await post(`/api/pos/tickets/${ticket.ticket.id}/tender`, {
    method: "cash",
    tenderedCents: 500,
    // Sent in error by a screen that keeps the field around. No card money
    // moved, so there is nothing to reconcile and nothing to keep.
    card: { reference: "ch_should_not_exist" },
  });

  expect(await recordsFor(ticket.ticket.id)).toHaveLength(0);
});
