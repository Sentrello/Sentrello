import { expect, test } from "bun:test";
import { verifyStripeSignature } from "@sentrello/module-sdk";
import { parseInvoicePayment } from "./stripe-webhook";

const SECRET = "whsec_invoice_secret";
const now = 1_800_000_000_000;
const seconds = Math.floor(now / 1000);

async function sign(raw: string, timestamp: number, secret = SECRET) {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(`${timestamp}.${raw}`),
  );
  const hex = [...new Uint8Array(mac)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  return `t=${timestamp},v1=${hex}`;
}

const INVOICE_ID = "11111111-2222-4333-8444-555555555555";

const session = (over: Record<string, unknown> = {}) =>
  JSON.stringify({
    type: "checkout.session.completed",
    data: {
      object: {
        id: "cs_test_123",
        payment_status: "paid",
        amount_total: 20000,
        metadata: { invoice_id: INVOICE_ID },
        ...over,
      },
    },
  });

test("a correctly signed event verifies", async () => {
  const raw = session();
  expect(
    await verifyStripeSignature(
      raw,
      await sign(raw, seconds),
      SECRET,
      300,
      now,
    ),
  ).toBe(true);
});

test("a tampered amount is refused", async () => {
  // The obvious forgery: take a real signed event and raise the number.
  const raw = session();
  const header = await sign(raw, seconds);
  const tampered = session({ amount_total: 1 });
  expect(await verifyStripeSignature(tampered, header, SECRET, 300, now)).toBe(
    false,
  );
});

test("an old signature cannot be replayed", async () => {
  const raw = session();
  expect(
    await verifyStripeSignature(
      raw,
      await sign(raw, seconds - 3600),
      SECRET,
      300,
      now,
    ),
  ).toBe(false);
});

test("no configured secret refuses everything", async () => {
  const raw = session();
  expect(
    await verifyStripeSignature(raw, await sign(raw, seconds), "", 300, now),
  ).toBe(false);
});

test("a paid session names its invoice, amount and session", () => {
  expect(parseInvoicePayment(session())).toEqual({
    invoiceId: INVOICE_ID,
    amountCents: 20000,
    reference: "cs_test_123",
  });
});

test("a completed but unpaid session is not a payment", () => {
  // Delayed methods complete the session first and settle later. Crediting
  // that is crediting money nobody has.
  expect(parseInvoicePayment(session({ payment_status: "unpaid" }))).toBeNull();
});

test("a session with no invoice on it is ignored", () => {
  expect(parseInvoicePayment(session({ metadata: {} }))).toBeNull();
});

test("an invoice id that is not one of ours never reaches the database", () => {
  // Metadata is whatever the caller put there. Handing a value that is not a
  // UUID to a query is an exception, not a miss — answered 500, and retried by
  // the processor for ever.
  expect(
    parseInvoicePayment(session({ metadata: { invoice_id: "inv-1" } })),
  ).toBeNull();
  expect(
    parseInvoicePayment(
      session({ metadata: { invoice_id: "'; drop table invoices; --" } }),
    ),
  ).toBeNull();
});

test("a zero or missing amount is not a payment", () => {
  expect(parseInvoicePayment(session({ amount_total: 0 }))).toBeNull();
  expect(parseInvoicePayment(session({ amount_total: null }))).toBeNull();
});

test("other Stripe events are noise", () => {
  expect(
    parseInvoicePayment(
      JSON.stringify({ type: "customer.updated", data: { object: {} } }),
    ),
  ).toBeNull();
});
