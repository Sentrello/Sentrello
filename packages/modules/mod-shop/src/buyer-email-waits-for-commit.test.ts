import { afterEach, expect, test } from "bun:test";
import { db } from "@sentrello/db";
import { tellTheBuyer } from "./orders";

/**
 * The buyer is emailed once the payment has committed, never from inside it.
 *
 * Sent inside, a slow mail server held the order and its discount code for as
 * long as it took, and a payment that then rolled back had already told the
 * buyer it was paid — and told them again when the processor retried.
 */
const saved = { key: process.env.RESEND_API_KEY, fetch: globalThis.fetch };

afterEach(() => {
  if (saved.key === undefined) delete process.env.RESEND_API_KEY;
  else process.env.RESEND_API_KEY = saved.key;
  globalThis.fetch = saved.fetch;
});

function mailbox(): string[] {
  process.env.RESEND_API_KEY = "re_test";
  const sent: string[] = [];
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    sent.push(String(init?.body));
    return Response.json({ id: "1" });
  }) as typeof fetch;
  return sent;
}

const order = { number: "S-1", email: "ines@example.test", token: "t" };
const paid = () => ({ subject: "Paid", html: "<p>Paid</p>" });

test("an email asked for inside a transaction goes once it commits", async () => {
  const sent = mailbox();
  await db.transaction(async () => {
    await tellTheBuyer(order, paid);
    expect(sent).toHaveLength(0);
  });
  expect(sent).toHaveLength(1);
});

test("an email asked for inside a transaction that rolls back never goes", async () => {
  const sent = mailbox();
  await db
    .transaction(async () => {
      await tellTheBuyer(order, paid);
      throw new Error("the payment failed after the email was asked for");
    })
    .catch(() => {});
  expect(sent).toHaveLength(0);
});
