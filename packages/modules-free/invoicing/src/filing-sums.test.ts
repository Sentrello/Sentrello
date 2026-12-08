import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { auth } from "@sentrello/auth";
import { signUpAsOwner } from "@sentrello/auth/testing";
import { db, schema } from "@sentrello/db";
import { type CaReturns, caReturnsFor } from "@sentrello/db/ca-tax";
import { ledgerRows } from "@sentrello/db/ledger";
import type { SentrelloEnv } from "@sentrello/module-sdk";
import { eq } from "drizzle-orm";
import { Hono } from "hono";
import invoicing from "./index";
import { type UsFilingReport, usFilingReport } from "./us-filing";

/**
 * Every cent of sales tax in the books is on a filing screen exactly once.
 *
 * A screen's figures are three kinds: a line for an authority, a rate with no
 * jurisdiction, and what stands on the shared account. Their sum is the
 * period's sales tax in the ledger, whatever happens to a rate in between.
 * The US screen broke it on a fresh server: an invoice whose only tax was a
 * blank "Austin city 2%" posted $4.00 to the shared account, the rate was
 * then given its jurisdiction, and the $4.00 was on the city's line and in
 * the shared account's warning both. $12.95 on the screen, $8.95 in the books.
 */

const suffix = crypto.randomUUID().slice(0, 8);
const email = `filing-sums-${suffix}@example.test`;
const app = new Hono<SentrelloEnv>();
const year = new Date().getUTCFullYear();
const from = new Date(`${year}-01-01T00:00:00Z`);
const to = new Date(`${year}-12-31T23:59:59Z`);

let headers: Headers;
const orgIds: string[] = [];

beforeAll(async () => {
  invoicing.register({
    app,
    registerNav: () => {},
    registerPermission: () => {},
    registerSummary: () => {},
    registerWidget: () => {},
    registerAccountSection: () => {},
    registerSearch: () => {},
    registerPersonalData: () => {},
    registerOnboarding: () => {},
    registerCrawlable: () => {},
    provide: () => {},
    registerJob: () => {},
  });
  const signUp = await signUpAsOwner({
    email,
    password: "correct-horse-battery-staple",
    name: "Owner",
  });
  const cookie = signUp.headers.get("set-cookie");
  if (!cookie) throw new Error("sign-up returned no session cookie");
  headers = new Headers({ cookie, "content-type": "application/json" });
});

afterAll(async () => {
  for (const id of orgIds) {
    await db
      .delete(schema.organizations)
      .where(eq(schema.organizations.id, id));
  }
  const [u] = await db
    .select({ id: schema.user.id })
    .from(schema.user)
    .where(eq(schema.user.email, email));
  if (u) await db.delete(schema.user).where(eq(schema.user.id, u.id));
});

/** A business of its own, so the sums are the whole of its books. */
async function business(name: string, currency: string) {
  const org = await auth.api.createOrganization({
    body: { name: `${name} ${suffix}`, slug: `${name}-${suffix}` },
    headers,
  });
  if (!org) throw new Error("could not create organization");
  orgIds.push(org.id);
  await auth.api.setActiveOrganization({
    body: { organizationId: org.id },
    headers,
  });
  await db
    .update(schema.organizations)
    .set({ baseCurrency: currency })
    .where(eq(schema.organizations.id, org.id));
  const [contact] = await db
    .insert(schema.contacts)
    .values({ organizationId: org.id, name: "Byrne & Co", email: "x@b.test" })
    .returning();
  if (!contact) throw new Error("could not create test contact");

  const post = async (path: string, body: unknown, method = "POST") => {
    const res = await app.request(`http://localhost${path}`, {
      method,
      headers,
      body: JSON.stringify(body),
    });
    expect(res.status).toBeLessThan(300);
    return res.json() as Promise<Record<string, { id: string }>>;
  };
  return {
    orgId: org.id,
    tax: async (body: Record<string, unknown>) =>
      ((await post("/api/invoicing/taxes", body)).tax as { id: string }).id,
    place: (id: string, jurisdiction: string) =>
      post(`/api/invoicing/taxes/${id}`, { jurisdiction }, "PATCH"),
    invoice: async (unitPrice: number, taxDefinitionIds: string[]) =>
      (
        (
          await post("/api/invoices", {
            contactId: contact.id,
            currency,
            lines: [
              {
                description: "Goods",
                quantity: 1,
                unitPrice,
                taxDefinitionIds,
              },
            ],
          })
        ).invoice as { id: string }
      ).id,
    credit: (invoiceId: string, amountCents?: number) =>
      post(
        `/api/invoices/${invoiceId}/credit`,
        amountCents === undefined ? {} : { amountCents },
      ),
  };
}

/** The period's sales tax in the books: every tax account, shared and own. */
async function inTheBooks(orgId: string) {
  const rows = await ledgerRows(orgId, { from, to });
  return rows
    .filter((r) => r.code === "2200" || r.code.startsWith("2200-"))
    .reduce((sum, r) => sum + r.creditCents - r.debitCents, 0);
}

const unplaced = (r: { unplacedRates: { collectedCents: number }[] }) =>
  r.unplacedRates.reduce((n, u) => n + u.collectedCents, 0);

async function usSums(orgId: string): Promise<UsFilingReport> {
  const report = await usFilingReport(orgId, from, to);
  const lines = report.jurisdictions.reduce((n, j) => n + j.taxCents, 0);
  expect(lines + unplaced(report) + report.unbandedCents).toBe(
    await inTheBooks(orgId),
  );
  // And each line says what its own account says.
  for (const j of report.jurisdictions) {
    expect(j.taxCents).toBe(j.ledgerTaxCents);
  }
  // What the warning names is part of the warning, never more than it.
  expect(
    report.unbandedRates.reduce((n, u) => n + u.collectedCents, 0),
  ).toBeLessThanOrEqual(report.unbandedCents);
  return report;
}

test("the us screen's figures sum to the ledger, before and after a rate is placed", async () => {
  const b = await business("austin", "USD");
  const state = await b.tax({
    name: "TX state 6.25%",
    ratePpm: 62_500,
    jurisdiction: "US-TX",
  });
  const city = await b.tax({ name: "Austin city 2%", ratePpm: 20_000 });

  // Invoice A has both rates, so each posts to its own account. Invoice B has
  // the blank city rate alone, which posts to the shared one.
  const a = await b.invoice(10_000, [state, city]);
  const lone = await b.invoice(20_000, [city]);
  const loneToo = await b.invoice(5_000, [city]);
  let report = await usSums(b.orgId);
  expect(report.unbandedCents).toBe(400 + 100);
  expect(unplaced(report)).toBe(200);

  // Credit notes, part of one and all of another, before the rate is placed.
  await b.credit(a, 4_330);
  await b.credit(loneToo);
  report = await usSums(b.orgId);
  expect(report.unbandedCents).toBe(400);
  expect(unplaced(report)).toBe(120);

  await b.place(city, "US-TX-Austin");
  report = await usSums(b.orgId);
  const austin = () =>
    report.jurisdictions.find((j) => j.jurisdiction === "US-TX-AUSTIN");
  // The line has what its account has. Invoice B's $4.00 stays where it was
  // posted, in the shared account's figure, and is named there.
  expect(austin()?.taxCents).toBe(120);
  expect(austin()?.taxableCents).toBe(6_000);
  expect(report.unbandedCents).toBe(400);
  expect(report.unbandedRates).toEqual([
    {
      definitionId: city,
      name: "Austin city 2%",
      jurisdiction: "US-TX-AUSTIN",
      collectedCents: 400,
    },
  ]);
  expect(unplaced(report)).toBe(0);

  // After: a lone city invoice now posts to the city's account. A credit
  // note against invoice B comes off the shared account, where invoice B's
  // tax is, and the city's line is not charged for a sale it never held.
  await b.invoice(3_000, [city]);
  report = await usSums(b.orgId);
  expect(austin()?.taxCents).toBe(180);
  await b.credit(lone, 10_200);
  report = await usSums(b.orgId);
  expect(austin()?.taxCents).toBe(180);
  expect(report.unbandedCents).toBe(200);
  expect(report.unbandedRates.map((u) => u.collectedCents)).toEqual([200]);
  // The rest of it, and the shared account owes nothing for invoice B.
  await b.credit(lone, 10_200);
  report = await usSums(b.orgId);
  expect(report.unbandedCents).toBe(0);
  expect(report.unbandedRates).toEqual([]);
  for (const j of report.jurisdictions) {
    expect(j.taxCents).toBeGreaterThanOrEqual(0);
  }
});

test("an invoice credited in parts gives back the tax it charged, to the cent", async () => {
  const b = await business("parts", "USD");
  const state = await b.tax({
    name: "TX state 6.25%",
    ratePpm: 62_500,
    jurisdiction: "US-TX",
  });
  const city = await b.tax({
    name: "Austin city 2%",
    ratePpm: 20_000,
    jurisdiction: "US-TX-Austin",
  });
  // $99.99 at 2% is $2.00 of tax on $101.99, and a third of it rounds up
  // every time: three notes each rounded alone give back $2.01.
  const lone = await b.invoice(9_999, [city]);
  const both = await b.invoice(9_999, [state, city]);
  for (const [id, total] of [
    [lone, 10_199],
    [both, 10_824],
  ] as const) {
    const part = Math.ceil(total / 3);
    await b.credit(id, part);
    await b.credit(id, part);
    await b.credit(id, total - 2 * part);
  }
  const report = await usSums(b.orgId);
  expect(await inTheBooks(b.orgId)).toBe(0);
  expect(report.jurisdictions.map((j) => j.taxCents)).toEqual([0, 0]);
});

async function caSums(orgId: string): Promise<CaReturns> {
  const out = await caReturnsFor(orgId, { from, to });
  const lines = [
    ...(out.gstHst?.taxes ?? []),
    ...(out.qst?.taxes ?? []),
    ...out.pst.flatMap((p) => p.taxes),
  ];
  expect(
    lines.reduce((n, l) => n + l.collectedCents - l.paidOnPurchasesCents, 0) +
      unplaced(out) +
      out.unbandedCents,
  ).toBe(await inTheBooks(orgId));
  // A row's two columns are one figure read two ways.
  for (const l of lines) expect(l.documentTaxCents).toBe(l.collectedCents);
  expect(
    out.unbandedRates.reduce((n, u) => n + u.collectedCents, 0),
  ).toBeLessThanOrEqual(out.unbandedCents);
  return out;
}

test("the canadian screen's figures sum to the ledger, and a row agrees with itself", async () => {
  const b = await business("montreal", "CAD");
  const gst = await b.tax({ name: "GST", ratePpm: 50_000, jurisdiction: "CA" });
  const tvq = await b.tax({ name: "TVQ 9,975 %", ratePpm: 99_750 });

  const both = await b.invoice(40_000, [gst, tvq]);
  const lone = await b.invoice(20_000, [tvq]);
  const loneToo = await b.invoice(10_000, [tvq]);
  let out = await caSums(b.orgId);
  expect(out.unbandedCents).toBe(1_995 + 998);
  expect(unplaced(out)).toBe(3_990);

  await b.credit(both, 11_498);
  await b.credit(loneToo);
  out = await caSums(b.orgId);
  expect(out.unbandedCents).toBe(1_995);

  await b.place(tvq, "CA-QC");
  out = await caSums(b.orgId);
  const row = () => out.qst?.taxes.find((t) => t.definitionId === tvq);
  // $39.90 less the credit note's share, in both columns. The lone invoice's
  // $19.95 is in the shared account's figure, and named there.
  expect(row()?.collectedCents).toBe(3_990 - 998);
  expect(row()?.documentTaxCents).toBe(3_990 - 998);
  expect(out.unbandedCents).toBe(1_995);
  expect(out.unbandedRates).toEqual([
    { definitionId: tvq, name: "TVQ 9,975 %", collectedCents: 1_995 },
  ]);
  expect(unplaced(out)).toBe(0);

  // A credit note against the lone invoice comes off the shared account,
  // where that invoice's tax was posted, and not off the QST row.
  await b.invoice(3_000, [tvq]);
  await b.credit(lone, 10_998);
  out = await caSums(b.orgId);
  expect(out.unbandedCents).toBe(1_995 - 998);
  expect(row()?.collectedCents).toBe(3_990 - 998 + 299);
  expect(out.unbandedRates.map((u) => u.collectedCents)).toEqual([997]);
});

/**
 * A business with both regimes: each screen adds up to the tax accounts.
 *
 * GST and a blank "TVQ" on one invoice, a New York rate on another. The
 * Canadian screen came to $14.98, the US one to $21.98, and the tax accounts
 * held $26.98. Each left the other's rate out, which is right, and neither
 * said so; and the blank rate's $9.98 was on both, with nothing saying it is
 * one amount. Found on a fresh server running 2.0.9.
 */
describe("a business that files in two countries", () => {
  const elsewhere = (r: { otherScreens: { cents: number }[] }) =>
    r.otherScreens.reduce((n, o) => n + o.cents, 0);

  test("each screen's figures, with the other screen's tax, sum to the accounts", async () => {
    const b = await business("both", "CAD");
    const gst = await b.tax({
      name: "TPS 5 %",
      ratePpm: 50_000,
      jurisdiction: "CA",
    });
    const tvq = await b.tax({ name: "TVQ 9,975 %", ratePpm: 99_750 });
    const ny = await b.tax({
      name: "NY state 4%",
      ratePpm: 40_000,
      jurisdiction: "US-NY",
    });
    await b.invoice(10_000, [gst, tvq]);
    const american = await b.invoice(30_000, [ny]);
    const books = await inTheBooks(b.orgId);
    expect(books).toBe(500 + 998 + 1_200);

    const ca = await caReturnsFor(b.orgId, { from, to });
    const caLines = (ca.gstHst?.taxes ?? []).reduce(
      (n, l) => n + l.collectedCents - l.paidOnPurchasesCents,
      0,
    );
    expect(caLines).toBe(500);
    expect(ca.otherScreens).toEqual([{ screen: "us", cents: 1_200 }]);
    expect(ca.taxAccountsCents).toBe(books);
    expect(caLines + unplaced(ca) + ca.unbandedCents + elsewhere(ca)).toBe(
      books,
    );
    // The blank rate is on both lists, and each says so.
    expect(ca.unplacedRates).toEqual([
      {
        definitionId: tvq,
        name: "TVQ 9,975 %",
        collectedCents: 998,
        alsoOn: "us",
      },
    ]);

    const us = await usFilingReport(b.orgId, from, to);
    const usLines = us.jurisdictions.reduce((n, j) => n + j.taxCents, 0);
    expect(usLines).toBe(1_200);
    expect(us.otherScreens).toEqual([{ screen: "ca", cents: 500 }]);
    expect(us.taxAccountsCents).toBe(books);
    expect(usLines + unplaced(us) + us.unbandedCents + elsewhere(us)).toBe(
      books,
    );
    expect(us.unplacedRates).toEqual([
      {
        definitionId: tvq,
        name: "TVQ 9,975 %",
        collectedCents: 998,
        alsoOn: "ca",
      },
    ]);

    // A credit note against the American sale comes off the other screen's
    // figure on the Canadian one, and both still close.
    await b.credit(american, 10_400);
    const after = await caReturnsFor(b.orgId, { from, to });
    expect(after.otherScreens).toEqual([{ screen: "us", cents: 800 }]);
    expect(500 + unplaced(after) + after.unbandedCents + elsewhere(after)).toBe(
      await inTheBooks(b.orgId),
    );

    // Placed, the rate is one screen's alone: a line here, the other's there.
    await b.place(tvq, "CA-QC");
    const placed = await usFilingReport(b.orgId, from, to);
    expect(placed.unplacedRates).toEqual([]);
    expect(placed.otherScreens).toEqual([{ screen: "ca", cents: 1_498 }]);
  });

  /**
   * The shared account, split by what each document's rate says today.
   *
   * An invoice whose only tax is a rate with no jurisdiction posts to the
   * shared account, and both screens showed that account whole. Once the
   * rates were placed, the Canadian screen called Austin's tax "the rest"
   * and gave Canadian causes for it, and the two screens' own figures came
   * to more than the books held.
   */
  test("the shared account's tax is on the screen its rate belongs to, and counted once", async () => {
    const b = await business("shared", "CAD");
    const gst = await b.tax({
      name: "GST 5%",
      ratePpm: 50_000,
      jurisdiction: "CA",
    });
    const state = await b.tax({
      name: "TX state 6.25%",
      ratePpm: 62_500,
      jurisdiction: "US-TX",
    });
    const tvq = await b.tax({ name: "TVQ 9,975 %", ratePpm: 99_750 });
    const austin = await b.tax({ name: "Austin city 2%", ratePpm: 20_000 });
    const nobody = await b.tax({ name: "Levy 1%", ratePpm: 10_000 });
    await b.invoice(10_000, [gst, tvq]);
    await b.invoice(10_000, [state, austin]);
    // Each alone on its invoice: these three post to the shared account.
    const quebec = await b.invoice(5_000, [tvq]);
    await b.invoice(30_000, [austin]);
    await b.invoice(20_000, [nobody]);
    // $10.00 back, tax included: 91 cents of it is the tax.
    await b.credit(quebec, 1_000);
    const books = await inTheBooks(b.orgId);

    const screens = async () => {
      const ca = await caReturnsFor(b.orgId, { from, to });
      const us = await usFilingReport(b.orgId, from, to);
      const caOwn =
        [...(ca.gstHst?.taxes ?? []), ...(ca.qst?.taxes ?? [])].reduce(
          (n, l) => n + l.collectedCents - l.paidOnPurchasesCents,
          0,
        ) +
        unplaced(ca) +
        ca.unbandedCents;
      const usOwn =
        us.jurisdictions.reduce((n, j) => n + j.taxCents, 0) +
        unplaced(us) +
        us.unbandedCents;
      // Each screen, with what it says of the others, is the accounts.
      expect(caOwn + elsewhere(ca)).toBe(books);
      expect(usOwn + elsewhere(us)).toBe(books);
      expect(ca.taxAccountsCents).toBe(books);
      expect(us.taxAccountsCents).toBe(books);
      return { ca, us, caOwn, usOwn };
    };

    // Before anything is placed no rate says whose it is: on both, in full,
    // and each screen says the other shows it too.
    const before = await screens();
    const shared = 499 - 91 + 600 + 200;
    expect(before.ca.unbandedCents).toBe(shared);
    expect(before.us.unbandedCents).toBe(shared);
    expect(before.ca.unbandedAlsoOn).toEqual({ screen: "us", cents: shared });
    expect(before.us.unbandedAlsoOn).toEqual({ screen: "ca", cents: shared });

    await b.place(tvq, "CA-QC");
    await b.place(austin, "US-TX");
    const { ca, us, caOwn, usOwn } = await screens();
    // Quebec's lone tax is the Canadian screen's, Austin's the US one's,
    // and what no rate claims is still on both.
    expect(ca.unbandedCents).toBe(408 + 200);
    expect(us.unbandedCents).toBe(600 + 200);
    expect(ca.unbandedRates.map((r) => r.collectedCents)).toEqual([408]);
    expect(us.unbandedRates.map((r) => r.collectedCents)).toEqual([600]);
    expect(ca.unbandedAlsoOn).toEqual({ screen: "us", cents: 200 });
    expect(us.unbandedAlsoOn).toEqual({ screen: "ca", cents: 200 });
    // The other country's lone tax is in what is said of the other screen.
    expect(ca.otherScreens).toEqual([{ screen: "us", cents: 625 + 200 + 600 }]);
    expect(us.otherScreens).toEqual([{ screen: "ca", cents: 500 + 998 + 408 }]);
    // And the two screens' own figures, the amount both show counted once,
    // are the accounts: no cent on two returns.
    expect(caOwn + usOwn - (ca.unbandedAlsoOn?.cents ?? 0)).toBe(books);
  });

  test("a business in one country is told of no other screen", async () => {
    const b = await business("alone", "USD");
    const city = await b.tax({ name: "Austin city 2%", ratePpm: 20_000 });
    const state = await b.tax({
      name: "TX state 6.25%",
      ratePpm: 62_500,
      jurisdiction: "US-TX",
    });
    await b.invoice(10_000, [state, city]);
    const us = await usFilingReport(b.orgId, from, to);
    expect(us.otherScreens).toEqual([]);
    expect(us.unplacedRates[0]?.alsoOn).toBeUndefined();
    expect(us.unbandedAlsoOn).toBeUndefined();
  });
});
