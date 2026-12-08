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
 * Carving a bill into shares.
 *
 * The arithmetic is the whole of it. Cents do not divide: ten ways on 12730 is
 * exact and nine ways is not, and the shares have to sum back to the parent
 * penny for penny however it falls. That allocator already exists in the Shop
 * and already apportions tax on a partial refund, so what these tests protect
 * is that the till uses it rather than a second one of its own.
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
const get = (path: string) =>
  app.request(`http://localhost${path}`, { headers });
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
    email: `split-${suffix}@example.test`,
    password: "correct-horse-battery-staple",
    name: "Till Owner",
  });
  const cookie = signUp.headers.get("set-cookie");
  if (!cookie) throw new Error("sign-up returned no session cookie");
  userId = signUp.response.user.id;
  headers = new Headers({ cookie, "content-type": "application/json" });

  const org = await auth.api.createOrganization({
    body: { name: `Split ${suffix}`, slug: `split-${suffix}` },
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
  }>(await post("/api/shop/products", { name: "Round", priceCents: 1273 }));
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

interface Part {
  id: string;
  position: number;
  label: string | null;
  amountCents: number;
  status: string;
}

/** A bill worth `rounds` drinks at 12.73 each. */
async function aBill(rounds = 1): Promise<string> {
  const ticket = await json<{ ticket: { id: string } }>(
    await post("/api/pos/tickets", { terminalId: "T1" }),
  );
  await post(`/api/pos/tickets/${ticket.ticket.id}/lines`, {
    productId,
    variantId,
    quantity: rounds,
  });
  return ticket.ticket.id;
}

const split = (id: string, body: unknown) =>
  post(`/api/pos/tickets/${id}/split`, body);

test("ten ways on a bill that divides exactly", async () => {
  const id = await aBill(10);
  const { parts } = await json<{ parts: Part[] }>(
    await split(id, { ways: 10 }),
  );

  expect(parts).toHaveLength(10);
  expect(parts.every((p) => p.amountCents === 1273)).toBe(true);
  expect(parts.reduce((sum, p) => sum + p.amountCents, 0)).toBe(12730);
});

test("and on one that does not, the pennies land somewhere and are not lost", async () => {
  const id = await aBill(1);
  const { parts } = await json<{ parts: Part[] }>(await split(id, { ways: 3 }));

  // 1273 three ways is 424.33. Floored, that is 424 each and 1272 collected,
  // so exactly one penny is left over and exactly one share carries it.
  // Sorted numerically — the default sort is lexicographic, which happens to
  // agree for three-digit numbers and would stop agreeing at four.
  expect(parts.map((p) => p.amountCents).sort((a, b) => a - b)).toEqual([
    424, 424, 425,
  ]);
  expect(parts.reduce((sum, p) => sum + p.amountCents, 0)).toBe(1273);

  // And it is the first share that carries it, every time — a bill reprinted
  // next year has to fall the same way it did tonight.
  expect(parts[0]?.amountCents).toBe(425);
});

test("the same bill split the same way twice gives the same shares", async () => {
  // A reprint months later has to reproduce what was actually charged, which
  // starts with the allocation being a function rather than a roll.
  const id = await aBill(1);
  const first = await json<{ parts: Part[] }>(await split(id, { ways: 7 }));
  const again = await json<{ parts: Part[] }>(await split(id, { ways: 7 }));
  expect(again.parts.map((p) => p.amountCents)).toEqual(
    first.parts.map((p) => p.amountCents),
  );
});

test("by what each person had, not by how many people there are", async () => {
  const id = await aBill(4);
  // One steak eater and two who shared a starter: weights, not equal ways.
  const { parts } = await json<{ parts: Part[] }>(
    await split(id, { weights: [3, 1], labels: ["The steak", "The rest"] }),
  );

  expect(parts).toHaveLength(2);
  expect(parts[0]?.label).toBe("The steak");
  expect(parts[0]?.amountCents).toBe(3819);
  expect(parts[1]?.amountCents).toBe(1273);
  expect(parts.reduce((sum, p) => sum + p.amountCents, 0)).toBe(5092);
});

test("a split of one is not a split", async () => {
  const id = await aBill(1);
  expect((await split(id, { ways: 1 })).status).toBe(400);
});

/*
 * A weight of -3 was read as nought and 2.5 as 2, so the bill split, with a
 * 200, into shares nobody had asked for. Refused by name instead.
 */
test("a weight under nought, or in halves, is refused rather than rounded", async () => {
  const id = await aBill(2);
  for (const weights of [
    [3, -1],
    [2.5, 1],
  ]) {
    const res = await split(id, { weights });
    expect(res.status).toBe(400);
    const { error } = await json<{ error: string }>(res);
    expect(error).toContain("weights[");
  }
  expect((await split(id, { ways: -2 })).status).toBe(400);
  // And nothing was split on the way to saying so.
  expect((await split(id, { weights: [3, 1] })).status).toBeLessThan(300);
});

test("a business that does not split bills is obeyed", async () => {
  await app.request("http://localhost/api/pos/settings", {
    method: "PATCH",
    headers,
    body: JSON.stringify({ splitAllowed: false }),
  });

  const id = await aBill(1);
  const refused = await split(id, { ways: 2 });
  expect(refused.status).toBe(409);

  await app.request("http://localhost/api/pos/settings", {
    method: "PATCH",
    headers,
    body: JSON.stringify({ splitAllowed: true }),
  });
});

test("and a business that caps it is obeyed up to the cap", async () => {
  await app.request("http://localhost/api/pos/settings", {
    method: "PATCH",
    headers,
    body: JSON.stringify({ splitMaxWays: 4 }),
  });

  const id = await aBill(5);
  expect((await split(id, { ways: 4 })).status).toBe(200);
  // Five ways is five card fees on one table, and where that stops is the
  // owner's call rather than ours.
  expect((await split(id, { ways: 5 })).status).toBe(409);

  await app.request("http://localhost/api/pos/settings", {
    method: "PATCH",
    headers,
    body: JSON.stringify({ splitMaxWays: null }),
  });
});

test("joining it back up works until somebody has paid", async () => {
  const id = await aBill(2);
  await split(id, { ways: 2 });
  expect((await plan(id)).length).toBe(2);

  const joined = await app.request(
    `http://localhost/api/pos/tickets/${id}/split`,
    { method: "DELETE", headers },
  );
  expect(joined.status).toBe(200);
  expect((await plan(id)).length).toBe(0);
});

const plan = async (id: string): Promise<Part[]> =>
  (await json<{ parts: Part[] }>(await get(`/api/pos/tickets/${id}/parts`)))
    .parts;

test("ten people, some cash and some cards, one sale in the books", async () => {
  // The night James described: a large group at a bar, the bill split ten
  // ways, some paying by card and some with notes.
  await post("/api/pos/drawers", { openingFloatCents: 5000, terminalId: "T1" });
  const id = await aBill(10);
  const { parts } = await json<{ parts: Part[] }>(
    await split(id, { ways: 10 }),
  );
  expect(parts).toHaveLength(10);

  for (const [i, part] of parts.entries()) {
    const payingCash = i % 3 === 0;
    const res = await post(`/api/pos/tickets/${id}/tender`, {
      partId: part.id,
      method: payingCash ? "cash" : "card",
      ...(payingCash ? { tenderedCents: 2000 } : {}),
    });
    expect(res.status).toBe(200);

    // The bill stays open until the last of them has paid, which is the state
    // a part-paid table is actually in.
    const sofar = await plan(id);
    const left = sofar.filter((p) => p.status !== "settled").length;
    expect(left).toBe(9 - i);
  }

  const done = await plan(id);
  expect(done.every((p) => p.status === "settled")).toBe(true);
  // Every share accounted for, and they come to the bill.
  expect(done.reduce((sum, p) => sum + p.amountCents, 0)).toBe(12730);
});

test("a share cannot be paid twice", async () => {
  const id = await aBill(2);
  const { parts } = await json<{ parts: Part[] }>(await split(id, { ways: 2 }));
  const first = parts[0];
  if (!first) throw new Error("no share");

  expect(
    (
      await post(`/api/pos/tickets/${id}/tender`, {
        partId: first.id,
        method: "card",
      })
    ).status,
  ).toBe(200);

  // Taking the same person's money twice for one share is the worst thing a
  // split till can do.
  const again = await post(`/api/pos/tickets/${id}/tender`, {
    partId: first.id,
    method: "card",
  });
  expect(again.status).toBe(409);
});

test("a split bill refuses a payment that does not say which share", async () => {
  const id = await aBill(2);
  await split(id, { ways: 2 });

  // Otherwise the whole bill comes off whoever is standing at the till.
  const res = await post(`/api/pos/tickets/${id}/tender`, { method: "card" });
  expect(res.status).toBe(409);
});

test("a bill that was never split pays in one go, exactly as before", async () => {
  const id = await aBill(1);
  const res = await post(`/api/pos/tickets/${id}/tender`, {
    method: "cash",
    tenderedCents: 2000,
  });
  expect(res.status).toBe(200);
  expect(await plan(id)).toHaveLength(0);
});

/**
 * A part-paid bill is not a sale nobody paid for.
 *
 * The first share through places the order and takes that person's money, and
 * the ticket stays open for the rest of the table. Voiding it then emptied a
 * basket that was already an order, marked the sale voided, and left the paid
 * share's cash in the drawer and the order holding its stock, with nothing in
 * the books and nobody's money given back.
 */
test("a bill that somebody has paid part of cannot be voided", async () => {
  const id = await aBill(2);
  const { parts } = await json<{ parts: Part[] }>(await split(id, { ways: 2 }));
  const first = parts[0];
  if (!first) throw new Error("no share");
  expect(
    (
      await post(`/api/pos/tickets/${id}/tender`, {
        partId: first.id,
        method: "card",
      })
    ).status,
  ).toBe(200);

  const whole = await post(`/api/pos/tickets/${id}/void`, {
    reason: "changed their minds",
  });
  expect(whole.status).toBe(409);

  const after = await json<{ ticket: { status: string } }>(
    await get(`/api/pos/tickets/${id}`),
  );
  expect(after.ticket.status).toBe("open");
});

test("nor discounted or comped once a share is paid", async () => {
  const id = await aBill(2);
  const { parts } = await json<{ parts: Part[] }>(await split(id, { ways: 2 }));
  const first = parts[0];
  if (!first) throw new Error("no share");
  await post(`/api/pos/tickets/${id}/tender`, {
    partId: first.id,
    method: "card",
  });
  for (const kind of ["discount", "comp"]) {
    const res = await post(`/api/pos/tickets/${id}/${kind}`, {
      amountCents: 100,
      reason: "a regular",
    });
    expect(res.status).toBe(409);
  }
});
