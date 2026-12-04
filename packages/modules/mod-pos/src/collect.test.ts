import { afterAll, beforeAll, expect, test } from "bun:test";
import { auth } from "@sentrello/auth";
import { signUpAsOwner } from "@sentrello/auth/testing";
import { db, eq, schema } from "@sentrello/db";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import shopModule from "@sentrello/mod-shop";
import { registerForTest, secrets } from "@sentrello/module-sdk";
import posModule from "./index";
import * as posSchema from "./schema";

/**
 * Taking the money on the reader the till drives.
 *
 * Every one of these runs against a fake processor on a local port, so the
 * flow is proved before any hardware exists. What November will add is the
 * part no fake can show: a reader dropping off the network mid-authorisation,
 * and a card that is offline-PIN only.
 *
 * The test that matters most is the last one. A reader that took a different
 * figure from the one the sale is worth must not settle, because posting at
 * whatever the card happened to take is the one thing a double-entry ledger
 * must never be talked into.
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
let stripe: ReturnType<typeof Bun.serve>;
let previousBase: string | undefined;

/** What the fake processor says next. Rewritten per test. */
let readerAction: Record<string, unknown> = {
  status: "in_progress",
  process_payment_intent: { payment_intent: "pi_1" },
};
let confirmAmount = 250;
let confirmPaid = true;
/** Runs while the reader is being told to stop, to land a poll in between. */
let onCancel: (() => Promise<void>) | null = null;
/** Every refund the fake processor was asked for, and the key it came with. */
const refunds: { intent: string; amount: number; key?: string | null }[] = [];

const json = async <T>(res: Response): Promise<T> => (await res.json()) as T;
const get = (path: string) =>
  app.request(`http://localhost${path}`, { headers });
const post = (path: string, body: unknown) =>
  app.request(`http://localhost${path}`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
const del = (path: string) =>
  app.request(`http://localhost${path}`, { method: "DELETE", headers });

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
    async fetch(req) {
      const url = new URL(req.url);
      const path = url.pathname;
      if (path.endsWith("/terminal/readers") && req.method === "GET") {
        return Response.json({
          data: [{ id: "tmr_front", label: "Front", status: "online" }],
        });
      }
      if (path.endsWith("/refunds") && req.method === "POST") {
        const asked = new URLSearchParams(await req.text());
        const amount = Number(asked.get("amount"));
        refunds.push({
          intent: asked.get("payment_intent") ?? "",
          amount,
          key: req.headers.get("idempotency-key"),
        });
        return Response.json({ id: `re_${refunds.length}`, amount });
      }
      if (path.endsWith("/payment_intents") && req.method === "POST") {
        return Response.json({ id: "pi_1" });
      }
      if (path.includes("/process_payment_intent")) {
        return Response.json({ id: "tmr_front", action: readerAction });
      }
      if (path.includes("/cancel_action")) {
        await onCancel?.();
        return Response.json({ id: "tmr_front", action: null });
      }
      if (path.startsWith("/payment_intents/pi_other")) {
        return Response.json({
          id: "pi_other",
          status: "succeeded",
          amount_received: 999,
          currency: "usd",
        });
      }
      if (path.startsWith("/payment_intents/")) {
        return Response.json({
          id: "pi_1",
          status: confirmPaid ? "succeeded" : "requires_payment_method",
          amount_received: confirmAmount,
          currency: "usd",
        });
      }
      return Response.json({ id: "tmr_front", action: readerAction });
    },
  });
  previousBase = process.env.STRIPE_API_BASE;
  process.env.STRIPE_API_BASE = `http://localhost:${stripe.port}`;

  const signUp = await signUpAsOwner({
    email: `collect-${suffix}@example.test`,
    password: "correct-horse-battery-staple",
    name: "Till Owner",
  });
  const cookie = signUp.headers.get("set-cookie");
  if (!cookie) throw new Error("sign-up returned no session cookie");
  userId = signUp.response.user.id;
  headers = new Headers({ cookie, "content-type": "application/json" });

  const org = await auth.api.createOrganization({
    body: { name: `Collect ${suffix}`, slug: `collect-${suffix}` },
    headers,
  });
  if (!org) throw new Error("could not create organization");
  orgId = org.id;
  await auth.api.setActiveOrganization({
    body: { organizationId: org.id },
    headers,
  });

  await db.insert(schema.paymentAccounts).values({
    organizationId: orgId,
    provider: "stripe",
    mode: "test",
    publicKey: "pk_test_fake",
    secretKey: secrets.seal("sk_test_fake"),
    enabled: true,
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

  await post("/api/pos/drawers", { openingFloatCents: 5000, terminalId: "T1" });
  await app.request("http://localhost/api/pos/terminals/T1", {
    method: "PUT",
    headers,
    body: JSON.stringify({ cardReaderId: "tmr_front" }),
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

/** A ticket with one bun on it, on the till paired to the reader. */
async function aTicketWithABun() {
  const ticket = await json<{ ticket: { id: string } }>(
    await post("/api/pos/tickets", { terminalId: "T1" }),
  );
  await post(`/api/pos/tickets/${ticket.ticket.id}/lines`, {
    productId,
    variantId,
    quantity: 1,
  });
  return ticket.ticket.id;
}

interface Attempt {
  id: string;
  status: string;
  amountCents: number;
  reference: string | null;
  message: string | null;
}

test("the reader is asked for exactly what the sale is worth", async () => {
  readerAction = {
    status: "in_progress",
    process_payment_intent: { payment_intent: "pi_1" },
  };
  const ticketId = await aTicketWithABun();

  const started = await json<{ collection: Attempt }>(
    await post(`/api/pos/tickets/${ticketId}/collect`, {}),
  );
  expect(started.collection.status).toBe("waiting");
  expect(started.collection.amountCents).toBe(250);
  expect(started.collection.reference).toBe("pi_1");

  await del(`/api/pos/tickets/${ticketId}/collect`);
});

test("pressing twice is one authorisation, not two", async () => {
  const ticketId = await aTicketWithABun();
  const first = await json<{ collection: Attempt }>(
    await post(`/api/pos/tickets/${ticketId}/collect`, {}),
  );
  // A cashier pressing twice, or a screen that reloaded. The right answer to
  // both is the attempt already running.
  const second = await json<{ collection: Attempt }>(
    await post(`/api/pos/tickets/${ticketId}/collect`, {}),
  );
  expect(second.collection.id).toBe(first.collection.id);

  await del(`/api/pos/tickets/${ticketId}/collect`);
});

test("nothing can be rung onto a sale the reader is holding", async () => {
  const ticketId = await aTicketWithABun();
  await post(`/api/pos/tickets/${ticketId}/collect`, {});

  // This is how the two figures come apart, so it is refused here rather than
  // discovered at the tender when the money has already moved.
  const res = await post(`/api/pos/tickets/${ticketId}/lines`, {
    productId,
    variantId,
    quantity: 1,
  });
  expect(res.status).toBeGreaterThanOrEqual(400);

  await del(`/api/pos/tickets/${ticketId}/collect`);
  // And once it is cancelled the sale is a sale again.
  const after = await post(`/api/pos/tickets/${ticketId}/lines`, {
    productId,
    variantId,
    quantity: 1,
  });
  expect(after.status).toBe(200);
});

test("a tap is believed only after the processor confirms it", async () => {
  const ticketId = await aTicketWithABun();
  await post(`/api/pos/tickets/${ticketId}/collect`, {});

  readerAction = {
    status: "succeeded",
    process_payment_intent: { payment_intent: "pi_1" },
  };
  confirmPaid = true;
  confirmAmount = 250;

  const polled = await json<{ collection: Attempt }>(
    await get(`/api/pos/tickets/${ticketId}/collect`),
  );
  expect(polled.collection.status).toBe("paid");

  const tender = await post(`/api/pos/tickets/${ticketId}/tender`, {
    method: "card",
  });
  expect(tender.status).toBe(200);
});

test("a reader saying yes while the processor says no does not settle", async () => {
  const ticketId = await aTicketWithABun();
  await post(`/api/pos/tickets/${ticketId}/collect`, {});

  // The device saying so is not the money being there. This is the one place a
  // till could have been talked into skipping the question.
  readerAction = {
    status: "succeeded",
    process_payment_intent: { payment_intent: "pi_1" },
  };
  confirmPaid = false;

  const polled = await json<{ collection: Attempt }>(
    await get(`/api/pos/tickets/${ticketId}/collect`),
  );
  expect(polled.collection.status).toBe("failed");
  confirmPaid = true;
});

test("a reader that took a different figure refuses to settle", async () => {
  const ticketId = await aTicketWithABun();
  await post(`/api/pos/tickets/${ticketId}/collect`, {});

  readerAction = {
    status: "succeeded",
    process_payment_intent: { payment_intent: "pi_1" },
  };
  confirmPaid = true;
  // The processor says it took 300 for a sale worth 250.
  confirmAmount = 300;

  await get(`/api/pos/tickets/${ticketId}/collect`);

  const tender = await post(`/api/pos/tickets/${ticketId}/tender`, {
    method: "card",
  });
  // Nothing posts. The payment exists, the sale does not, and the cashier is
  // told both figures — rather than the books being told the sale was worth
  // whatever the card happened to take.
  expect(tender.status).toBe(409);
  const body = (await tender.json()) as { error?: string };
  expect(body.error).toContain("300");
  expect(body.error).toContain("250");

  confirmAmount = 250;
});

/**
 * A reader is shared, and reports whatever it last did.
 *
 * Another till's tap on the same reader came back as this sale's payment —
 * its intent recorded, its figure taken — because the reader's own reference
 * was preferred to the one this attempt opened.
 */
test("a reader reporting somebody else's payment does not settle this sale", async () => {
  const ticketId = await aTicketWithABun();
  await post(`/api/pos/tickets/${ticketId}/collect`, {});

  readerAction = {
    status: "succeeded",
    process_payment_intent: { payment_intent: "pi_other" },
  };
  confirmPaid = false;
  try {
    const polled = await json<{ collection: Attempt }>(
      await get(`/api/pos/tickets/${ticketId}/collect`),
    );
    expect(polled.collection.status).toBe("waiting");
    expect(polled.collection.reference).toBe("pi_1");
    expect(polled.collection.amountCents).toBe(250);
  } finally {
    confirmPaid = true;
    await del(`/api/pos/tickets/${ticketId}/collect`);
    readerAction = {
      status: "in_progress",
      process_payment_intent: { payment_intent: "pi_1" },
    };
  }
});

/**
 * The one thing a rehearsal cannot pretend.
 *
 * A card machine charges whatever card is presented: the money is the
 * processor's affair, not ours. So practising on a *live* reader would take real
 * money from a real card and post nothing against it — which is the worst
 * outcome this product has, reached by somebody who believed the screen.
 *
 * Refused, and told what to do instead. The processor has its own test mode and
 * that is what makes a reader safe to practise on, which is why a test-keys
 * account is left alone.
 */
test("a rehearsal is refused on a live reader and allowed on a test one", async () => {
  await app.request("http://localhost/api/pos/sandbox", {
    method: "POST",
    headers,
    body: JSON.stringify({ on: true }),
  });
  const ticketId = await aTicketWithABun();

  // The account above is in test mode, so this reader is safe to rehearse on.
  readerAction = {
    status: "in_progress",
    process_payment_intent: { payment_intent: "pi_rehearsal" },
  };
  const onTest = await post(`/api/pos/tickets/${ticketId}/collect`, {});
  expect(onTest.status).toBe(200);

  // The same till with the processor switched to live is refused.
  await db
    .update(schema.paymentAccounts)
    .set({ mode: "live" })
    .where(eq(schema.paymentAccounts.organizationId, orgId));
  const live = await aTicketWithABun();
  const refused = await post(`/api/pos/tickets/${live}/collect`, {});
  expect(refused.status).toBe(409);
  expect(await json<{ error: string }>(refused)).toEqual({
    error:
      "this till is rehearsing and the card reader is live — put the processor in test mode first, or take this one as cash",
  });

  await db
    .update(schema.paymentAccounts)
    .set({ mode: "test" })
    .where(eq(schema.paymentAccounts.organizationId, orgId));
  await app.request("http://localhost/api/pos/sandbox", {
    method: "POST",
    headers,
    body: JSON.stringify({ on: false }),
  });
});

test("a till with no reader is told so, and the one with a reader is too", async () => {
  // The till hides "Take it on the reader" on this answer, so a shop that
  // reads slips off a machine never sees a button that can only refuse.
  const paired = await json<{ reader: boolean }>(
    await get(`/api/pos/tickets/${await aTicketWithABun()}/collect`),
  );
  expect(paired.reader).toBe(true);

  const elsewhere = await json<{ ticket: { id: string } }>(
    await post("/api/pos/tickets", { terminalId: "T-no-reader" }),
  );
  const bare = await json<{ reader: boolean }>(
    await get(`/api/pos/tickets/${elsewhere.ticket.id}/collect`),
  );
  expect(bare.reader).toBe(false);
});

/*
 * Money the till took off a card it drove goes back to that card.
 *
 * The refund posted the card's share out of Payments in Transit and told the
 * cashier it was done, and nothing asked the processor for anything: the
 * books said the customer had their money back and the card said otherwise.
 * A slip read off a standalone machine is refunded on that machine; a reader
 * the till drove is refunded the way it was charged.
 */
test("a sale taken on the reader is refunded to the card, part by part", async () => {
  const ticketId = await aTicketWithABun();
  // The reader is handed this sale's own intent, and later reports it paid.
  readerAction = {
    status: "in_progress",
    process_payment_intent: { payment_intent: "pi_refunded" },
  };
  await post(`/api/pos/tickets/${ticketId}/collect`, {});
  readerAction = {
    status: "succeeded",
    process_payment_intent: { payment_intent: "pi_refunded" },
  };
  confirmPaid = true;
  confirmAmount = 250;
  await get(`/api/pos/tickets/${ticketId}/collect`);
  expect(
    (await post(`/api/pos/tickets/${ticketId}/tender`, { method: "card" }))
      .status,
  ).toBe(200);

  refunds.length = 0;
  const part = await post(`/api/pos/tickets/${ticketId}/refund`, {
    reason: "half a bun",
    amountCents: 100,
  });
  expect(part.status).toBe(200);
  const rest = await post(`/api/pos/tickets/${ticketId}/refund`, {
    reason: "the other half",
  });
  expect(rest.status).toBe(200);
  // Each part named by where it starts on the payment, so a retry of one is
  // that one, and the two parts are never mistaken for each other.
  expect(refunds).toEqual([
    { intent: "pi_refunded", amount: 100, key: expect.stringMatching(/:0$/) },
    { intent: "pi_refunded", amount: 150, key: expect.stringMatching(/:100$/) },
  ]);
});

test("a cancel that lands after the card was taken leaves it taken", async () => {
  const ticketId = await aTicketWithABun();
  const started = await json<{ collection: Attempt }>(
    await post(`/api/pos/tickets/${ticketId}/collect`, {}),
  );

  // The poll hears "paid" while the cancel is talking to the reader.
  onCancel = async () => {
    await db
      .update(posSchema.collections)
      .set({ status: "paid", settledAt: new Date() })
      .where(eq(posSchema.collections.id, started.collection.id));
  };
  try {
    const cancelled = await json<{ collection: Attempt }>(
      await del(`/api/pos/tickets/${ticketId}/collect`),
    );
    expect(cancelled.collection.status).toBe("paid");
  } finally {
    onCancel = null;
  }
  const [row] = await db
    .select({ status: posSchema.collections.status })
    .from(posSchema.collections)
    .where(eq(posSchema.collections.id, started.collection.id));
  expect(row?.status).toBe("paid");
});
