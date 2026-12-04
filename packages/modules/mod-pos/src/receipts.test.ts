import { afterAll, beforeAll, expect, test } from "bun:test";
import { auth } from "@sentrello/auth";
import { memberWith, signUpAsOwner } from "@sentrello/auth/testing";
import { db, eq, inArray, schema, sql } from "@sentrello/db";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import shopModule from "@sentrello/mod-shop";
import {
  createModuleApp,
  registerForTest,
  resetRateLimits,
} from "@sentrello/module-sdk";
import posModule from "./index";
import type { ReceiptDocument } from "./receipts";

/**
 * The receipt, market by market.
 *
 * Not decoration. A receipt is the document a customer files, an inspector
 * asks for and an accountant claims tax back with, and three of this product's
 * four markets prescribe what it carries: the UK's simplified VAT invoice wants
 * the seller's registration number, Canada's input-tax-credit rules want the
 * GST/HST number and the tax itself, the EU wants a sequential number that
 * uniquely identifies the document. Each of these tests is one of those rules.
 *
 * The one that matters most is the Canadian pair. The shop holds one combined
 * rate per province because that is what is charged; the customer expects GST
 * and PST on two lines. **The split is presentation and the posting is
 * untouched, and the two have to agree to the cent** — a receipt that adds up
 * to a penny more than the ledger is a business and its accountant holding two
 * different documents.
 */

const suffix = crypto.randomUUID().slice(0, 8);
process.env.SENTRELLO_SECRET_KEY ||= `test-secret-${suffix}`;

const app = registerForTest(shopModule);
registerForTest(posModule, app);

let orgId: string;
let ownerId: string;
let owner: Headers;
let taxClassId: string;
let warehouseId: string;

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
    email: `receipts-${suffix}@example.test`,
    password: "correct-horse-battery-staple",
    name: "Ada on the counter",
  });
  const cookie = signUp.headers.get("set-cookie");
  if (!cookie) throw new Error("sign-up returned no session cookie");
  ownerId = signUp.response.user.id;
  owner = new Headers({ cookie, "content-type": "application/json" });

  const org = await auth.api.createOrganization({
    body: { name: `Receipts ${suffix}`, slug: `receipts-${suffix}` },
    headers: owner,
  });
  if (!org) throw new Error("could not create organization");
  orgId = org.id;
  await auth.api.setActiveOrganization({
    body: { organizationId: org.id },
    headers: owner,
  });

  /*
   * The real combined rates a business types: the UK's 20% VAT, British
   * Columbia's 5% GST with 7% PST beside it, Quebec's 5% with QST at 9.975%,
   * and New York City's 8.875%.
   */
  const { taxClass } = await json<{ taxClass: { id: string } }>(
    await call("/api/shop/tax/classes", owner, { name: `Standard ${suffix}` }),
  );
  taxClassId = taxClass.id;
  for (const rate of [
    { country: "GB", region: null, ratePpm: 200_000 },
    { country: "CA", region: "BC", ratePpm: 120_000 },
    { country: "CA", region: "QC", ratePpm: 149_750 },
    { country: "CA", region: "ON", ratePpm: 130_000 },
    { country: "US", region: "NY", ratePpm: 88_750 },
  ]) {
    await call("/api/shop/tax/rates", owner, { taxClassId, ...rate }, "PUT");
  }

  const { warehouses } = await json<{ warehouses: { id: string }[] }>(
    await call("/api/shop/warehouses", owner),
  );
  warehouseId = warehouses[0]?.id ?? "";
  await call("/api/pos/drawers", owner, { openingFloatCents: 0 });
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

/** Where the counter stands today. */
async function shopStandsIn(country: string, region: string | null) {
  await call(
    `/api/shop/warehouses/${warehouseId}`,
    owner,
    { country, region: region ?? "" },
    "PATCH",
  );
}

/** Who the business says it is, on every document a customer keeps. */
async function businessSays(fields: {
  address?: string | null;
  taxId?: string | null;
  taxIdLabel?: string | null;
}) {
  await db
    .update(schema.organizations)
    .set(fields)
    .where(eq(schema.organizations.id, orgId));
}

/** A sale of one thing at a net price, rung up and paid for. */
async function sell(
  cents: number,
  opts: {
    method?: string;
    discountPercent?: number;
    discountCents?: number;
  } = {},
): Promise<{ ticketId: string }> {
  await resetRateLimits();
  const made = await json<{
    product: { id: string };
    variant: { id: string };
  }>(
    await call("/api/shop/products", owner, {
      name: `Flat white ${cents} ${crypto.randomUUID().slice(0, 6)}`,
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

  const { ticket } = await json<{ ticket: { id: string } }>(
    await call("/api/pos/tickets", owner, {
      orderType: "takeaway",
      terminalId: "T1",
    }),
  );
  await call(`/api/pos/tickets/${ticket.id}/lines`, owner, {
    productId: made.product.id,
    variantId: made.variant.id,
    quantity: 1,
  });
  if (opts.discountPercent) {
    await call(`/api/pos/tickets/${ticket.id}/discount`, owner, {
      percent: opts.discountPercent,
      reason: "regular",
    });
  }
  if (opts.discountCents) {
    await call(`/api/pos/tickets/${ticket.id}/discount`, owner, {
      amountCents: opts.discountCents,
      reason: "regular",
    });
  }
  const tendered = await call(`/api/pos/tickets/${ticket.id}/tender`, owner, {
    method: opts.method ?? "card",
  });
  expect(tendered.status).toBe(200);
  return { ticketId: ticket.id };
}

interface Issued {
  receipt: {
    number: string;
    kind: string;
    token: string;
    copyNumber: number;
    reprint: boolean;
  };
  document: ReceiptDocument;
  text: string;
}

async function receipt(
  ticketId: string,
  body: Record<string, unknown> = {},
): Promise<Issued> {
  const res = await call(`/api/pos/tickets/${ticketId}/receipt`, owner, {
    channel: "print",
    ...body,
  });
  expect(res.status).toBe(200);
  return json<Issued>(res);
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

test("a UK receipt is a VAT invoice, and says so when it cannot be", async () => {
  await shopStandsIn("GB", null);
  await businessSays({ address: null, taxId: null, taxIdLabel: null });

  const sale = await sell(1000);
  const bare = await receipt(sale.ticketId);

  /*
   * Regulation 16A of the VAT Regulations 1995: a simplified invoice carries
   * the supplier's name, address and VAT registration number. A till that
   * quietly printed neither would be handing out documents its customers
   * cannot use and its owner does not know are invalid.
   */
  expect(bare.document.warnings).toEqual([
    "a VAT receipt must carry the seller's address",
    "a VAT receipt must carry the seller's VAT registration number",
  ]);

  await businessSays({
    address: "14 Cross Street\nManchester M2 1NL",
    taxId: "GB 123 4567 89",
    taxIdLabel: "VAT number",
  });
  const good = await sell(1000);
  const out = await receipt(good.ticketId);
  expect(out.document.warnings).toEqual([]);

  // Name, address, registration number, the rate, the VAT in money and the
  // total. Everything regulation 16A asks for, on the paper.
  expect(out.text).toContain("Manchester M2 1NL");
  expect(out.text).toContain("VAT number GB 123 4567 89");
  expect(out.text).toContain("VAT 20.00%");
  expect(out.document.taxes).toEqual([
    { label: "VAT", ratePpm: 200_000, netCents: 1000, taxCents: 200 },
  ]);
  expect(out.document.totalCents).toBe(1200);
});

test("a Canadian receipt shows GST and PST, adding to the posted cent", async () => {
  await shopStandsIn("CA", "BC");
  await businessSays({
    address: "88 Water Street\nVancouver BC V6B 1A1",
    taxId: "80012 3456 RT0001",
    taxIdLabel: "GST/HST number",
  });

  const before = await taxOwed();
  // $13.05 at British Columbia's 12%: $1.57 of tax, which is the interesting
  // case — five twelfths of 157 is not a whole number of cents.
  const sale = await sell(1305);
  const posted = before - (await taxOwed());
  expect(posted).toBe(157);

  const out = await receipt(sale.ticketId);
  expect(out.document.taxes).toEqual([
    { label: "GST", ratePpm: 50_000, netCents: 1305, taxCents: 65 },
    { label: "PST", ratePpm: 70_000, netCents: 1305, taxCents: 92 },
  ]);

  /*
   * The whole point. The customer sees two lines because that is what every
   * Canadian till prints and what an input tax credit needs; the ledger holds
   * one figure at one rate; and the two add up to the same cent. The odd penny
   * goes to the larger component rather than being dropped.
   */
  expect(out.document.taxes.reduce((n, t) => n + t.taxCents, 0)).toBe(posted);
  expect(out.document.taxCents).toBe(posted);

  // And the books split it the same way, onto each tax's own account — the
  // accounts the GST/HST and PST returns read. The shared 2200 is untouched.
  const named = (await db.execute(
    sql`select a.name, sum(jl.credit_cents - jl.debit_cents)::int as cents
        from journal_lines jl
        join journal_entries je on je.id = jl.entry_id
        join accounts a on a.id = jl.account_id
        where je.organization_id = ${orgId}
          and je.source = 'shop-order:' || (
            select order_id::text from pos.tickets where id = ${sale.ticketId})
          and a.code like '2200%'
        group by a.name order by a.name`,
  )) as unknown as { name: string; cents: number }[];
  expect(named).toEqual([
    { name: "Tax Payable — GST", cents: 65 },
    { name: "Tax Payable — PST BC", cents: 92 },
  ]);
  expect(out.document.totalCents).toBe(1305 + 157);
  expect(out.text).toContain("GST 5.00%");
  expect(out.text).toContain("PST 7.00%");
  expect(out.text).toContain("GST/HST number 80012 3456 RT0001");
});

test("Quebec's QST is its own line at 9.975%, not a rounded share", async () => {
  await shopStandsIn("CA", "QC");
  const before = await taxOwed();
  const sale = await sell(1305);
  const posted = before - (await taxOwed());
  // 14.975% of $13.05 is $1.9542..., which is $1.95.
  expect(posted).toBe(195);

  const out = await receipt(sale.ticketId);
  expect(out.document.taxes).toEqual([
    { label: "GST", ratePpm: 50_000, netCents: 1305, taxCents: 65 },
    { label: "QST", ratePpm: 99_750, netCents: 1305, taxCents: 130 },
  ]);
  expect(out.document.taxes.reduce((n, t) => n + t.taxCents, 0)).toBe(posted);
  expect(out.text).toContain("QST 9.975%");
});

test("an Ontario receipt is one line, because HST is one tax", async () => {
  await shopStandsIn("CA", "ON");
  const sale = await sell(1000);
  const out = await receipt(sale.ticketId);

  // Harmonised means harmonised: there is no federal half to show separately,
  // and a till that split 13% into 5 and 8 would be inventing a provincial tax
  // Ontario does not levy.
  expect(out.document.taxes).toEqual([
    { label: "HST", ratePpm: 130_000, netCents: 1000, taxCents: 130 },
  ]);
  expect(out.text).toContain("HST 13.00%");
});

test("a Canadian shop with no rate set up is told, on the receipt", async () => {
  // Alberta has no rate configured here, so the sale rings up untaxed. The
  // receipt says so plainly rather than implying a GST nobody was charged —
  // the person holding it is the one who can fix it.
  await shopStandsIn("CA", "AB");
  const sale = await sell(1000);
  const out = await receipt(sale.ticketId);
  expect(out.document.taxCents).toBe(0);
  expect(out.document.warnings).toContain(
    "no tax was charged, so this receipt says nothing about GST/HST — check the shop's tax rates",
  );
});

test("a US receipt states the sales tax separately, and carries no card number", async () => {
  await shopStandsIn("US", "NY");
  await businessSays({ taxId: null, taxIdLabel: null });

  const sale = await sell(2000, { method: "card" });
  const out = await receipt(sale.ticketId);

  // 8.875% of $20.00. Stated separately, which is what the states that speak
  // at all require.
  expect(out.document.taxes).toEqual([
    { label: "Sales Tax", ratePpm: 88_750, netCents: 2000, taxCents: 178 },
  ]);
  // No federal rule says what a receipt carries. One says what it must not:
  // FACTA forbids the card number and its expiry. This till never had either.
  expect(out.text).toMatch(/card/);
  expect(out.text).not.toMatch(/\d{4}[ -]?\d{4}[ -]?\d{4}/);
  expect(out.document.warnings).toEqual([]);
});

test("a discount takes its tax with it, on the paper as in the books", async () => {
  await shopStandsIn("CA", "BC");
  const before = await taxOwed();
  const sale = await sell(1305, { method: "cash", discountPercent: 10 });
  const posted = before - (await taxOwed());

  const out = await receipt(sale.ticketId);
  // $14.62 with tax, 10% off is $1.46, and 16 cents of that was tax the
  // business no longer owes. The ledger already knows; the receipt shows the
  // tax that was actually accounted for rather than tax on a price nobody paid.
  // Shown net of its tax, like the subtotal and the tax beside it, so the
  // receipt adds up: 1305 − 130 + 141 = 1316.
  expect(out.document.discountCents).toBe(130);
  expect(
    out.document.subtotalCents -
      out.document.discountCents +
      out.document.taxCents,
  ).toBe(out.document.totalCents);
  expect(posted).toBe(141);
  expect(out.document.taxes).toEqual([
    { label: "GST", ratePpm: 50_000, netCents: 1175, taxCents: 58 },
    { label: "PST", ratePpm: 70_000, netCents: 1175, taxCents: 83 },
  ]);
  expect(out.document.taxCents).toBe(posted);
  expect(out.document.subtotalCents).toBe(1305);
  expect(out.document.totalCents).toBe(1316);

  // And the discount's tax came off GST and PST, not the shared account, so
  // each return sees what is actually owed on this sale.
  const net = (await db.execute(
    sql`select a.name, sum(jl.credit_cents - jl.debit_cents)::int as cents
        from journal_lines jl
        join journal_entries je on je.id = jl.entry_id
        join accounts a on a.id = jl.account_id
        where je.organization_id = ${orgId}
          and a.code like '2200%'
          and (je.source = 'shop-order:' || (
                 select order_id::text from pos.tickets where id = ${sale.ticketId})
               or je.source = ${`pos-discount:${sale.ticketId}`})
        group by a.name order by a.name`,
  )) as unknown as { name: string; cents: number }[];
  expect(net).toEqual([
    { name: "Tax Payable — GST", cents: 58 },
    { name: "Tax Payable — PST BC", cents: 83 },
  ]);
});

/**
 * Whatever the discount, the receipt and the books split its tax the same way.
 *
 * The books took the discount's tax back in proportion and the receipt split
 * what was left by rate, and the two disagreed by a cent on most amounts — a
 * receipt saying GST 36 beside books saying 37.
 */
test("on every discount, the receipt's GST and PST are the books' to the cent", async () => {
  await shopStandsIn("CA", "BC");
  // 50, 250 and 300 cents off a 9.99 sale are three of the amounts that
  // disagreed.
  for (const off of [50, 120, 250, 300, 333]) {
    const sale = await sell(999, { method: "cash", discountCents: off });
    const out = await receipt(sale.ticketId);
    const books = (await db.execute(
      sql`select a.name, sum(jl.credit_cents - jl.debit_cents)::int as cents
          from journal_lines jl
          join journal_entries je on je.id = jl.entry_id
          join accounts a on a.id = jl.account_id
          where je.organization_id = ${orgId}
            and a.code like '2200-%'
            and (je.source = 'shop-order:' || (
                   select order_id::text from pos.tickets where id = ${sale.ticketId})
                 or je.source = ${`pos-discount:${sale.ticketId}`})
          group by a.name order by a.name`,
    )) as unknown as { name: string; cents: number }[];
    const printed = Object.fromEntries(
      out.document.taxes.map((t) => [t.label, t.taxCents]),
    );
    expect({ off, books }).toEqual({
      off,
      books: [
        { name: "Tax Payable — GST", cents: printed.GST as number },
        { name: "Tax Payable — PST BC", cents: printed.PST as number },
      ],
    });
  }
});

/**
 * A receipt says where the sale was made, not where the shop is now.
 *
 * It read the shop's current location, so a Quebec sale reprinted after the
 * location moved to BC lost its QST line and named the wrong province.
 */
test("a reprint after the shop moves still splits the tax where it was charged", async () => {
  await shopStandsIn("CA", "QC");
  const sale = await sell(1000, { method: "cash" });
  await shopStandsIn("CA", "BC");
  const out = await receipt(sale.ticketId);
  expect(out.document.taxes.map((t) => t.label)).toEqual(["GST", "QST"]);
  expect(out.document.seller.region).toBe("QC");
});

/**
 * And the Shop's automatic discount is on it, so it adds up.
 *
 * Only the till's own discount was printed: the goods, tax on the discounted
 * price and a total, which did not add up to one another.
 */
test("an automatic discount is printed, and the receipt adds up", async () => {
  await shopStandsIn("CA", "BC");
  const made = await json<{ discount: { id: string } }>(
    await call("/api/shop/discounts", owner, {
      code: null,
      kind: "percent",
      value: 1_000,
      minSubtotalCents: 2_400,
    }),
  );
  try {
    const sale = await sell(2_500, { method: "cash" });
    const out = await receipt(sale.ticketId);
    expect(out.document.discountCents).toBe(250);
    expect(out.document.taxes.map((t) => t.netCents)).toEqual([2_250, 2_250]);
    expect(
      out.document.subtotalCents -
        out.document.discountCents +
        out.document.taxCents,
    ).toBe(out.document.totalCents);
  } finally {
    await call(`/api/shop/discounts/${made.discount.id}`, owner, {}, "DELETE");
  }
});

test("a reprint is visibly a reprint, and every copy is logged", async () => {
  await shopStandsIn("CA", "BC");
  const sale = await sell(1000, { method: "cash" });

  const first = await receipt(sale.ticketId);
  expect(first.receipt.copyNumber).toBe(1);
  expect(first.receipt.reprint).toBe(false);
  expect(first.text).not.toContain("REPRINT");

  const again = await receipt(sale.ticketId);
  // The same document and the same number — a reprint is not a second sale —
  // but it does not pretend to be the original.
  expect(again.receipt.number).toBe(first.receipt.number);
  expect(again.receipt.copyNumber).toBe(2);
  expect(again.receipt.reprint).toBe(true);
  expect(again.text).toContain("*** REPRINT ***");
  expect(again.text).toContain(`copy 2 of ${first.receipt.number}`);

  /*
   * And the log, which is the control rather than the convenience: the
   * reference keeps the same one because somebody reprinting one sale six times
   * at the end of a shift is a pattern worth being able to see.
   */
  const issues = (await db.execute(
    sql`select copy_number, channel, user_id from pos.receipt_issues
        where organization_id = ${orgId}
          and receipt_id = (select id from pos.receipts
                            where organization_id = ${orgId}
                              and number = ${first.receipt.number})
        order by copy_number`,
  )) as unknown as { copy_number: number; user_id: string }[];
  expect(issues.map((i) => i.copy_number)).toEqual([1, 2]);
  expect(issues[1]?.user_id).toBe(ownerId);
});

test("a refund receipt names the sale it reverses", async () => {
  await shopStandsIn("CA", "BC");
  const sale = await sell(1305, { method: "cash" });
  const original = await receipt(sale.ticketId);

  // There is nothing to credit until money has actually gone back.
  const early = await call(`/api/pos/tickets/${sale.ticketId}/receipt`, owner, {
    kind: "refund",
  });
  expect(early.status).toBe(409);

  await call(`/api/pos/tickets/${sale.ticketId}/refund`, owner, {
    reason: "wrong order",
  });
  const credit = await receipt(sale.ticketId, { kind: "refund" });

  // Its own number, and a specific and unambiguous reference to the document
  // it amends — which is what Article 226b of the VAT Directive asks a credit
  // note for, and what stops a refund slip being a piece of paper claiming
  // money left the till for no reason.
  expect(credit.receipt.kind).toBe("refund");
  expect(credit.receipt.number).not.toBe(original.receipt.number);
  expect(credit.document.reverses?.number).toBe(original.receipt.number);
  expect(credit.text).toContain("REFUND");
  expect(credit.text).toContain(`of receipt ${original.receipt.number}`);

  // Every figure the other way up, including the tax: a credit note that
  // showed positive amounts would be a second sale.
  expect(credit.document.taxCents).toBe(-157);
  expect(credit.document.totalCents).toBe(-1462);
  expect(credit.document.taxes).toEqual([
    { label: "GST", ratePpm: 50_000, netCents: -1305, taxCents: -65 },
    { label: "PST", ratePpm: 70_000, netCents: -1305, taxCents: -92 },
  ]);
});

test("receipt numbers are sequential and gapless, which a ticket number is not", async () => {
  await shopStandsIn("CA", "BC");
  const one = await receipt((await sell(1000, { method: "cash" })).ticketId);
  const two = await receipt((await sell(1000, { method: "cash" })).ticketId);

  const seq = (number: string) => Number(number.replace("R-", ""));
  expect(seq(two.receipt.number)).toBe(seq(one.receipt.number) + 1);
  expect(one.receipt.number).toMatch(/^R-\d{6}$/);

  // Article 226(2) of the VAT Directive: a sequential number, based on one or
  // more series, which uniquely identifies the invoice. The ticket number
  // beside it is per terminal, per day, and allowed to skip — which is exactly
  // why the receipt could not borrow it.
  const rows = (await db.execute(
    sql`select sequence from pos.receipts
        where organization_id = ${orgId} order by sequence`,
  )) as unknown as { sequence: number }[];
  const numbers = rows.map((r) => r.sequence);
  expect(numbers).toEqual(
    Array.from({ length: numbers.length }, (_, i) => i + 1),
  );
});

test("the customer can read it from a code, with no account anywhere", async () => {
  await shopStandsIn("CA", "BC");
  const sale = await sell(1000, { method: "cash" });
  const out = await receipt(sale.ticketId, { channel: "screen" });

  // No session, no cookie: the token is the whole authorisation, which is the
  // same bargain handing somebody a piece of paper makes.
  const seen = await app.request(
    `http://localhost/api/pos/r/${out.receipt.token}`,
  );
  expect(seen.status).toBe(200);
  const text = await seen.text();
  expect(text).toContain(out.receipt.number);
  expect(text).toContain("GST 5.00%");

  // And a name nobody was given is not a receipt anybody can read.
  expect(
    (await app.request("http://localhost/api/pos/r/nonsense")).status,
  ).toBe(404);
});

/**
 * A receipt link outlives the licence.
 *
 * The customer holding it chose neither the licence nor its lapse, and a link
 * already handed out stays open — the rule the documents share page and the
 * SEO client report follow. The till itself closes; the paper it gave out
 * does not.
 */
test("a receipt link still answers after the licence lapses", async () => {
  await shopStandsIn("CA", "BC");
  const sale = await sell(1000, { method: "cash" });
  const out = await receipt(sale.ticketId, { channel: "screen" });

  const lapsed = registerForTest(posModule, createModuleApp(), () => false);
  const seen = await lapsed.request(
    `http://localhost/api/pos/r/${out.receipt.token}`,
  );
  expect(seen.status, "a lapsed licence took a customer's receipt away").toBe(
    200,
  );
  expect(await seen.text()).toContain(out.receipt.number);

  // While the till's own doors are shut.
  expect(
    (
      await lapsed.request("http://localhost/api/pos/receipts", {
        headers: owner,
      })
    ).status,
  ).toBe(404);
});

test("there is no receipt for a sale nobody has paid for", async () => {
  await resetRateLimits();
  const { ticket } = await json<{ ticket: { id: string } }>(
    await call("/api/pos/tickets", owner, { orderType: "takeaway" }),
  );
  const res = await call(`/api/pos/tickets/${ticket.id}/receipt`, owner, {});
  expect(res.status).toBe(409);
});

/**
 * Emailing a receipt is not reading one.
 *
 * The route asked for `pos: ["read"]` for all three channels, and the email one
 * sends what a customer bought and what they paid to whatever address the caller
 * types, over the business's name. So a read-only till role could mail any sale
 * to anybody.
 *
 * `sell` is the line, not something stronger: the person who serves is the
 * person who hands over a receipt, and the seeded `till` policy carries it — so
 * nothing a cashier does changes. Paper and the screen stay at read, because
 * both reach whoever is standing at the counter.
 */
test("a read-only till may print a receipt but not email one", async () => {
  const sale = await sell(1200);
  const reader = await memberWith({
    organizationId: orgId,
    ownerHeaders: owner,
    permission: { dashboard: ["read"], pos: ["read"] },
    email: `receipt-reader-${suffix}@example.test`,
  });

  const printed = await call(
    `/api/pos/tickets/${sale.ticketId}/receipt`,
    reader.headers,
    { channel: "print" },
  );
  expect(printed.status).toBe(200);

  const mailed = await call(
    `/api/pos/tickets/${sale.ticketId}/receipt`,
    reader.headers,
    { channel: "email", email: "somebody@example.test" },
  );
  expect(mailed.status).toBe(403);
  expect((await json<{ error: string }>(mailed)).error).toContain("pos: sell");
});

test("and whoever is serving may email it", async () => {
  const sale = await sell(1200);
  const cashier = await memberWith({
    organizationId: orgId,
    ownerHeaders: owner,
    permission: { dashboard: ["read"], pos: ["read", "sell"] },
    email: `receipt-cashier-${suffix}@example.test`,
  });

  const mailed = await call(
    `/api/pos/tickets/${sale.ticketId}/receipt`,
    cashier.headers,
    { channel: "email", email: "somebody@example.test" },
  );
  // Not 403. Whether a mail server is connected is a different question, and
  // this instance has none — what matters is that the permission is not the
  // thing standing in the way.
  expect(mailed.status).not.toBe(403);

  /*
   * And a message that never went out is not a copy. The route numbered and
   * logged the copy before asking whether there was any mail to send it by,
   * so the first receipt anybody printed afterwards said "copy 2".
   */
  expect(mailed.status).toBe(409);
  const printed = await receipt(sale.ticketId);
  expect(printed.receipt.copyNumber).toBe(1);
});
