import { afterAll, beforeAll, expect, test } from "bun:test";
import { auth } from "@sentrello/auth";
import { signUpAsOwner } from "@sentrello/auth/testing";
import { db, eq, inArray, schema, sql } from "@sentrello/db";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import shopModule from "@sentrello/mod-shop";
import { registerForTest, resetRateLimits } from "@sentrello/module-sdk";
import posModule from "./index";
import { defaultRoundingFor, roundCash } from "./rounding";

/**
 * Cash rounding, where the smallest coin has gone.
 *
 * Canada has no penny. A cash total rounds to the nearest five cents and a card
 * total does not, which means the same basket has two correct prices at the same
 * moment — and a till that gets this wrong is not out by a rounding error, it is
 * out by a few cents every cash sale, every day, until the drawer and the books
 * have drifted apart by a figure nobody can account for.
 *
 * Three rules, and every test here exists because breaking one of them is
 * invisible until it has compounded:
 *
 * 1. **Only the cash total rounds.** Not a line, not the tax. The tax is charged
 *    on what the sale was worth.
 * 2. **The difference posts.** Cash in the books has to equal cash in the box.
 * 3. **Card and cash are both right at once**, and a split settles the card's
 *    share exactly and rounds only what is left for coins.
 */

const suffix = crypto.randomUUID().slice(0, 8);
process.env.SENTRELLO_SECRET_KEY ||= `test-secret-${suffix}`;

const app = registerForTest(shopModule);
registerForTest(posModule, app);

let orgId: string;
let ownerId: string;
let owner: Headers;
let taxClassId: string;

const json = async <T>(res: Response): Promise<T> => (await res.json()) as T;
const call = (
  path: string,
  headers: Headers,
  body?: unknown,
  method = "POST",
) =>
  app.request(`http://localhost${path}`, {
    method: body === undefined ? "GET" : method,
    headers,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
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
    email: `rounding-${suffix}@example.test`,
    password: "correct-horse-battery-staple",
    name: "The Owner",
  });
  const cookie = signUp.headers.get("set-cookie");
  if (!cookie) throw new Error("sign-up returned no session cookie");
  ownerId = signUp.response.user.id;
  owner = new Headers({ cookie, "content-type": "application/json" });

  const org = await auth.api.createOrganization({
    body: { name: `Rounding ${suffix}`, slug: `rounding-${suffix}` },
    headers: owner,
  });
  if (!org) throw new Error("could not create organization");
  orgId = org.id;
  await auth.api.setActiveOrganization({
    body: { organizationId: org.id },
    headers: owner,
  });

  // British Columbia: 5% GST and 7% PST as the one combined rate the shop's
  // tax model holds, which is what is actually charged.
  const { taxClass } = await json<{ taxClass: { id: string } }>(
    await call("/api/shop/tax/classes", owner, { name: `Standard ${suffix}` }),
  );
  taxClassId = taxClass.id;
  await call(
    "/api/shop/tax/rates",
    owner,
    { taxClassId, country: "CA", region: "BC", ratePpm: 120_000 },
    "PUT",
  );

  // Where the counter stands. A counter sale is taxed there, and its coins are
  // that market's coins.
  const { warehouses } = await json<{ warehouses: { id: string }[] }>(
    await call("/api/shop/warehouses", owner),
  );
  await call(
    `/api/shop/warehouses/${warehouses[0]?.id}`,
    owner,
    { country: "CA", region: "BC" },
    "PATCH",
  );
});

afterAll(async () => {
  for (const table of [
    "pos.receipt_issues",
    "pos.receipts",
    "pos.adjustments",
    "pos.drawer_events",
    "pos.closures",
    "pos.drawers",
    "pos.operations",
    "pos.ticket_line_modifiers",
    "pos.tickets",
    "pos.settings",
  ]) {
    await db.execute(
      sql`delete from ${sql.raw(table)} where organization_id = ${orgId}`,
    );
  }
  await db.delete(schema.member).where(eq(schema.member.organizationId, orgId));
  await db
    .delete(schema.organizations)
    .where(eq(schema.organizations.id, orgId));
  await db
    .delete(schema.session)
    .where(inArray(schema.session.userId, [ownerId]));
  await db
    .delete(schema.account)
    .where(inArray(schema.account.userId, [ownerId]));
  await db.delete(schema.user).where(inArray(schema.user.id, [ownerId]));
});

/** A product at a given net price, published and ready to ring up. */
async function priced(cents: number): Promise<{
  productId: string;
  variantId: string;
}> {
  const made = await json<{
    product: { id: string };
    variant: { id: string };
  }>(
    await call("/api/shop/products", owner, {
      name: `Thing ${cents} ${suffix}`,
      priceCents: cents,
      taxClassId,
    }),
  );
  await call(
    `/api/shop/products/${made.product.id}`,
    owner,
    { status: "published" },
    "PATCH",
  );
  return { productId: made.product.id, variantId: made.variant.id };
}

/** One of something on a fresh ticket. */
async function ring(variant: { productId: string; variantId: string }) {
  await resetRateLimits();
  const { ticket } = await json<{ ticket: { id: string; number: string } }>(
    await call("/api/pos/tickets", owner, {
      orderType: "takeaway",
      terminalId: "T1",
    }),
  );
  await call(`/api/pos/tickets/${ticket.id}/lines`, owner, {
    productId: variant.productId,
    variantId: variant.variantId,
    quantity: 1,
  });
  return ticket;
}

interface Tendered {
  dueCents: number;
  cashCents: number;
  cardCents: number;
  roundingCents: number;
  payableCents: number;
  changeCents: number;
  method: string;
}

/** What one account is standing at, across everything posted so far. */
/**
 * Every tax account together: the shared one and each named tax's own.
 *
 * A Canadian sale's tax goes to GST and the province's tax separately now, so
 * "the tax posted" is the sum of all of them.
 */
async function taxOwed(): Promise<number> {
  const rows = (await db.execute(
    sql`select coalesce(sum(jl.debit_cents - jl.credit_cents), 0)::int as net
        from journal_lines jl
        join journal_entries je on je.id = jl.entry_id
        join accounts a on a.id = jl.account_id
        where je.organization_id = ${orgId}
          and (a.code = '2200' or a.code like '2200-%')`,
  )) as unknown as { net: number }[];
  return rows[0]?.net ?? 0;
}

async function balance(code: string): Promise<number> {
  const rows = (await db.execute(
    sql`select coalesce(sum(jl.debit_cents - jl.credit_cents), 0)::int as net
        from journal_lines jl
        join journal_entries je on je.id = jl.entry_id
        join accounts a on a.id = jl.account_id
        where je.organization_id = ${orgId} and a.code = ${code}`,
  )) as unknown as { net: number }[];
  return rows[0]?.net ?? 0;
}

/** Every debit and credit on one journal source. */
async function entry(source: string) {
  const rows = (await db.execute(
    sql`select a.code, sum(jl.debit_cents)::int as debits,
               sum(jl.credit_cents)::int as credits
        from journal_lines jl
        join journal_entries je on je.id = jl.entry_id
        join accounts a on a.id = jl.account_id
        where je.organization_id = ${orgId} and je.source = ${source}
        group by a.code order by a.code`,
  )) as unknown as { code: string; debits: number; credits: number }[];
  return rows;
}

async function booksBalance() {
  const rows = (await db.execute(
    sql`select sum(jl.debit_cents)::int as debits, sum(jl.credit_cents)::int as credits
        from journal_lines jl
        join journal_entries je on je.id = jl.entry_id
        where je.organization_id = ${orgId}`,
  )) as unknown as { debits: number; credits: number }[];
  expect(rows[0]?.debits ?? 0).toBe(rows[0]?.credits ?? 0);
}

test("the arithmetic itself: 1 and 2 down, 3 and 4 up, and nowhere else", () => {
  expect(
    [100, 101, 102, 103, 104, 105, 106, 107, 108, 109].map((n) =>
      roundCash(n, 5),
    ),
  ).toEqual([100, 100, 100, 105, 105, 105, 105, 105, 110, 110]);

  // An increment of one is the absence of rounding, and is not a special case
  // anybody has to remember.
  expect(roundCash(557, 1)).toBe(557);
  expect(roundCash(557, 0)).toBe(557);

  // And the markets that answer for themselves when nobody has configured
  // anything: Canada and the seven euro states that dropped their small coins.
  expect(defaultRoundingFor("CA")).toBe(5);
  expect(defaultRoundingFor("IE")).toBe(5);
  expect(defaultRoundingFor("NL")).toBe(5);
  // Not the United States. The penny has stopped being made and no rule says a
  // merchant must round, so the till does not decide that for a business.
  expect(defaultRoundingFor("US")).toBe(0);
  expect(defaultRoundingFor("GB")).toBe(0);
  expect(defaultRoundingFor(null)).toBe(0);
});

test("a Canadian cash total rounds up, and the extra cent posts", async () => {
  await call("/api/pos/drawers", owner, { openingFloatCents: 10_000 });
  const variant = await priced(499);
  const ticket = await ring(variant);

  const taxBefore = await taxOwed();
  const paid = await json<Tendered>(
    await call(`/api/pos/tickets/${ticket.id}/tender`, owner, {
      method: "cash",
      tenderedCents: 1000,
    }),
  );

  // $4.99 plus 12% is $5.59, and there is no coin for the nine.
  expect(paid.dueCents).toBe(559);
  expect(paid.cashCents).toBe(560);
  expect(paid.roundingCents).toBe(1);
  expect(paid.changeCents).toBe(440);

  // The tax was charged on the sale, not on the rounded figure: 12% of $4.99
  // is 59.88 cents, which is 60 — before and after the coins had their say.
  expect(taxBefore - (await taxOwed())).toBe(60);

  // And the cent is in the books rather than lost.
  expect(await entry(`pos-rounding:${ticket.id}`)).toEqual([
    { code: "1000", debits: 1, credits: 0 },
    { code: "6920", debits: 0, credits: 1 },
  ]);
  await booksBalance();
});

test("and down, and the two cents post the other way", async () => {
  const variant = await priced(497);
  const ticket = await ring(variant);

  const paid = await json<Tendered>(
    await call(`/api/pos/tickets/${ticket.id}/tender`, owner, {
      method: "cash",
      tenderedCents: 600,
    }),
  );

  // $4.97 plus 12% is $5.57, and seven rounds down.
  expect(paid.dueCents).toBe(557);
  expect(paid.cashCents).toBe(555);
  expect(paid.roundingCents).toBe(-2);
  expect(paid.changeCents).toBe(45);

  expect(await entry(`pos-rounding:${ticket.id}`)).toEqual([
    { code: "1000", debits: 0, credits: 2 },
    { code: "6920", debits: 2, credits: 0 },
  ]);
  await booksBalance();
});

test("the same basket on a card is not rounded at all", async () => {
  const variant = await priced(497);
  const ticket = await ring(variant);

  const taxBefore = await taxOwed();
  const paid = await json<Tendered>(
    await call(`/api/pos/tickets/${ticket.id}/tender`, owner, {
      method: "card",
    }),
  );

  // The identical basket, to the cent, and the customer pays two cents more
  // than the one who paid in coins. Both are correct simultaneously: rounding
  // is a fact about coins, not about the price.
  expect(paid.dueCents).toBe(557);
  expect(paid.cardCents).toBe(557);
  expect(paid.cashCents).toBe(0);
  expect(paid.roundingCents).toBe(0);
  expect(paid.changeCents).toBe(0);

  // Same tax as the cash sale of the same basket. This is the assertion the
  // whole feature stands on.
  expect(taxBefore - (await taxOwed())).toBe(60);
  expect(await entry(`pos-rounding:${ticket.id}`)).toEqual([]);
  await booksBalance();
});

test("a split settles the card exactly and rounds only the coins", async () => {
  const variant = await priced(497);
  const ticket = await ring(variant);

  const taxBefore = await taxOwed();
  const paid = await json<Tendered>(
    await call(`/api/pos/tickets/${ticket.id}/tender`, owner, {
      method: "cash",
      cardCents: 300,
      tenderedCents: 500,
    }),
  );

  /*
   * $3.00 on the machine, exactly, and $2.57 left for coins — which is $2.55.
   * This is the case that catches an implementation that rounded the total and
   * then split it: that one would have taken $5.55 and put $2.55 on a card that
   * had already been charged $3.00.
   */
  expect(paid.method).toBe("split");
  expect(paid.dueCents).toBe(557);
  expect(paid.cardCents).toBe(300);
  expect(paid.cashCents).toBe(255);
  expect(paid.roundingCents).toBe(-2);
  expect(paid.payableCents).toBe(555);
  expect(paid.changeCents).toBe(245);

  // And the tax is the same third time. Cash, card, split: one basket, one tax.
  expect(taxBefore - (await taxOwed())).toBe(60);
  await booksBalance();
});

test("the drawer holds the coins, and the books hold the money", async () => {
  const drawer = await json<{ expectedCents: number }>(
    await call("/api/pos/drawers/current", owner),
  );

  // The float, plus what actually went in the box across four sales: 560 and
  // 555 in cash, nothing from the card sale, and 255 from the split.
  expect(drawer.expectedCents).toBe(10_000 + 560 + 555 + 255);

  /*
   * And Cash in the ledger is the same coins: 560, 555 and the split's 255.
   * It held the card takings too until card money went to Payments in
   * Transit, which is where the card sale's 557 and the split's 300 wait for
   * the processor's payout.
   */
  expect(await balance("1000")).toBe(560 + 555 + 255);
  expect(await balance("1080")).toBe(557 + 300);

  // Three cents given back, one taken: Cash Rounding stands at the net.
  expect(await balance("6920")).toBe(-1 + 2 + 2);
  await booksBalance();
});

test("a refund gives back the coins that were taken, and unwinds the rounding", async () => {
  const variant = await priced(497);
  const ticket = await ring(variant);
  await call(`/api/pos/tickets/${ticket.id}/tender`, owner, {
    method: "cash",
    tenderedCents: 555,
  });

  const cashBefore = await balance("1000");
  const drawerBefore = await json<{ expectedCents: number }>(
    await call("/api/pos/drawers/current", owner),
  );

  const back = await json<{ refundedCents: number; cashRefundedCents: number }>(
    await call(`/api/pos/tickets/${ticket.id}/refund`, owner, {
      reason: "the milk was off",
    }),
  );
  expect(back.refundedCents).toBe(557);
  // What left the box is what went into it: the rounded figure, not the sale.
  expect(back.cashRefundedCents).toBe(555);

  const drawerAfter = await json<{ expectedCents: number }>(
    await call("/api/pos/drawers/current", owner),
  );
  expect(drawerBefore.expectedCents - drawerAfter.expectedCents).toBe(555);

  // The two cents the coins took come back out of Cash Rounding, so the pair of
  // entries nets to nothing and Cash ends where the drawer ended.
  expect(await entry(`pos-rounding-reversed:${ticket.id}`)).toEqual([
    { code: "1000", debits: 2, credits: 0 },
    { code: "6920", debits: 0, credits: 2 },
  ]);
  expect(cashBefore - (await balance("1000"))).toBe(555);
  await booksBalance();
});

test("a business that keeps a jar of pennies is obeyed", async () => {
  // Null in the column is "whatever this market does"; zero is somebody saying
  // no, and the two are deliberately not the same value.
  await call("/api/pos/settings", owner, { cashRoundingCents: 0 }, "PATCH");
  const settings = await json<{ cashRoundingCents: number }>(
    await call("/api/pos/settings", owner),
  );
  expect(settings.cashRoundingCents).toBe(0);

  const variant = await priced(497);
  const ticket = await ring(variant);
  const paid = await json<Tendered>(
    await call(`/api/pos/tickets/${ticket.id}/tender`, owner, {
      method: "cash",
      tenderedCents: 557,
    }),
  );
  expect(paid.cashCents).toBe(557);
  expect(paid.roundingCents).toBe(0);
  expect(await entry(`pos-rounding:${ticket.id}`)).toEqual([]);

  await call("/api/pos/settings", owner, { cashRoundingCents: 5 }, "PATCH");
  await booksBalance();
});

/**
 * The screen and the slip write the same total the same way.
 *
 * The till runs in a browser and asked that browser how to write a number,
 * so a Canadian counter with an American laptop showed `CA$12.79` — the form
 * you use when you are *not* in Canada — while the receipt it printed a
 * second later said `$12.79`. The receipt was right, because that side knew
 * where the counter stood. The screen now asks the same question of the same
 * place, and the answer travels with the currency it already sends.
 */
test("the screen is told how this counter writes a number", async () => {
  const settings = await json<{ locale: string; currency: string }>(
    await call("/api/pos/settings", owner),
  );
  expect(settings.locale).toBe("en-CA");

  const written = new Intl.NumberFormat(settings.locale, {
    style: "currency",
    currency: "CAD",
  })
    .format(12.79)
    .replace(/\p{Zs}/gu, " ");
  expect(written).toBe("$12.79");
});
