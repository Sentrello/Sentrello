import { afterAll, beforeAll, expect, test } from "bun:test";
import { and, db, eq, schema } from "@sentrello/db";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import { dropOrganization, makeOrganization } from "@sentrello/db/testing";
import { runSubscriptionBilling } from "./billing";
import { subscriberTax } from "./tax";

/**
 * The tax on a subscription comes from where the subscriber is.
 *
 * One rate per plan billed a New York customer of a Texas business at Texas's
 * rate, and an Ontario customer of a Vancouver business GST and PST instead of
 * HST. These pin the rules the resolver applies: the business's own rates with
 * a jurisdiction on them are where it is registered, and the subscription's own
 * rate stands only where nothing else can say.
 */

const suffix = crypto.randomUUID().slice(0, 8);
const TX = `subtax-tx-${suffix}`;
const PLAIN_US = `subtax-us-${suffix}`;
const BC = `subtax-bc-${suffix}`;
const DE = `subtax-de-${suffix}`;

beforeAll(async () => {
  await runModuleMigrations(
    `${import.meta.dir}/../drizzle`,
    "__drizzle_migrations_subscriptions",
  );
  for (const [id, country] of [
    [TX, "US"],
    [PLAIN_US, "US"],
    [BC, "CA"],
    [DE, "DE"],
  ] as const) {
    await makeOrganization(id);
    await db
      .update(schema.organizations)
      .set({ countryCode: country })
      .where(eq(schema.organizations.id, id));
  }
});

afterAll(async () => {
  await dropOrganization(TX, PLAIN_US, BC, DE);
});

async function rate(
  orgId: string,
  values: {
    name: string;
    ratePpm: number;
    jurisdiction?: string;
    regime?: string;
    categoryCode?: string;
  },
): Promise<string> {
  const [row] = await db
    .insert(schema.taxDefinitions)
    .values({
      organizationId: orgId,
      rateBp: Math.round(values.ratePpm / 100),
      appliesTo: "sales",
      ...values,
    })
    .returning({ id: schema.taxDefinitions.id });
  if (!row) throw new Error("no tax definition");
  return row.id;
}

/** A customer at a company, which is where the platform keeps an address. */
async function customer(
  orgId: string,
  where: {
    country: string;
    state?: string;
    city?: string;
    taxIdentifier?: string;
    taxIdentifierValid?: boolean;
  },
): Promise<string> {
  const [company] = await db
    .insert(schema.companies)
    .values({ organizationId: orgId, name: `Co ${where.country}`, ...where })
    .returning({ id: schema.companies.id });
  const [contact] = await db
    .insert(schema.contacts)
    .values({
      organizationId: orgId,
      name: "Subscriber",
      kind: "customer",
      companyId: company?.id,
    })
    .returning({ id: schema.contacts.id });
  if (!contact) throw new Error("no contact");
  return contact.id;
}

async function definition(id: string | null) {
  const [row] = await db
    .select()
    .from(schema.taxDefinitions)
    .where(eq(schema.taxDefinitions.id, id ?? ""));
  return row;
}

test("a Texas business taxes Texas, its cities, and not New York", async () => {
  const texas = await rate(TX, {
    name: "Texas",
    ratePpm: 62_500,
    jurisdiction: "US-TX",
    regime: "us",
  });
  await rate(TX, {
    name: "Austin",
    ratePpm: 20_000,
    jurisdiction: "US-TX-AUSTIN",
    regime: "us",
  });
  const agreed = { taxRatePpm: 62_500, taxDefinitionId: texas };

  const dallas = await customer(TX, {
    country: "US",
    state: "TX",
    city: "Dallas",
  });
  expect(await subscriberTax(TX, dallas, agreed)).toEqual(agreed);

  // Not registered in New York: the honest charge is nothing.
  const albany = await customer(TX, { country: "United States", state: "NY" });
  expect(await subscriberTax(TX, albany, agreed)).toEqual({
    taxRatePpm: 0,
    taxDefinitionId: null,
  });

  // State and city stacked: two named taxes, each its own authority's.
  const austin = await customer(TX, {
    country: "US",
    state: "tx",
    city: "Austin",
  });
  const stacked = await subscriberTax(TX, austin, agreed);
  expect(stacked.taxRatePpm).toBe(82_500);
  expect((await definition(stacked.taxDefinitionId))?.jurisdiction).toBe(
    "US-TX",
  );
  expect(stacked.taxes?.map((t) => t.ratePpm)).toEqual([62_500, 20_000]);

  // Abroad: nothing, rather than Texas tax on a Canadian.
  const toronto = await customer(TX, { country: "CA", state: "ON" });
  expect((await subscriberTax(TX, toronto, agreed)).taxRatePpm).toBe(0);
});

test("a business that has named no states keeps the plan's rate at home", async () => {
  const plain = await rate(PLAIN_US, { name: "Sales tax", ratePpm: 70_000 });
  const agreed = { taxRatePpm: 70_000, taxDefinitionId: plain };
  const ohio = await customer(PLAIN_US, { country: "US", state: "OH" });
  expect(await subscriberTax(PLAIN_US, ohio, agreed)).toEqual(agreed);

  // And nobody's address at all: the subscription's own rate.
  const [loose] = await db
    .insert(schema.contacts)
    .values({ organizationId: PLAIN_US, name: "No company", kind: "customer" })
    .returning({ id: schema.contacts.id });
  expect(await subscriberTax(PLAIN_US, loose?.id ?? null, agreed)).toEqual(
    agreed,
  );
});

test("a Canadian business charges HST in Ontario, GST alone where it holds no provincial rate", async () => {
  const gst = await rate(BC, {
    name: "GST",
    ratePpm: 50_000,
    jurisdiction: "CA",
    regime: "ca",
  });
  const agreed = { taxRatePpm: 50_000, taxDefinitionId: gst };

  const ottawa = await customer(BC, { country: "CA", state: "ON" });
  const hst = await subscriberTax(BC, ottawa, agreed);
  expect(hst.taxRatePpm).toBe(130_000);
  const named = await definition(hst.taxDefinitionId);
  expect(named?.jurisdiction).toBe("CA-ON");
  expect(named?.name).toContain("HST");

  // Not registered for Manitoba's RST: GST, the business's own.
  const winnipeg = await customer(BC, { country: "Canada", state: "MB" });
  expect(await subscriberTax(BC, winnipeg, agreed)).toEqual(agreed);

  // Registered for QST too: both, 14.975%, to the cent.
  await rate(BC, {
    name: "QST",
    ratePpm: 99_750,
    jurisdiction: "CA-QC",
    regime: "ca",
  });
  const montreal = await customer(BC, { country: "CA", state: "QC" });
  const both = await subscriberTax(BC, montreal, agreed);
  expect(both.taxRatePpm).toBe(149_750);
  expect(both.taxes?.map((t) => t.ratePpm)).toEqual([50_000, 99_750]);
});

test("an EU business: home VAT at home, reverse charge for a registered business abroad, OSS for a consumer", async () => {
  const ust = await rate(DE, { name: "USt 19%", ratePpm: 190_000 });
  const agreed = { taxRatePpm: 190_000, taxDefinitionId: ust };

  const berlin = await customer(DE, { country: "DE" });
  expect(await subscriberTax(DE, berlin, agreed)).toEqual(agreed);

  const paris = await customer(DE, {
    country: "FR",
    taxIdentifier: "FR40303265045",
    taxIdentifierValid: true,
  });
  const reversed = await subscriberTax(DE, paris, agreed);
  expect(reversed.taxRatePpm).toBe(0);
  expect((await definition(reversed.taxDefinitionId))?.categoryCode).toBe("AE");

  // A consumer in France, and the business holds France's rate: OSS.
  const tva = await rate(DE, {
    name: "TVA 20%",
    ratePpm: 200_000,
    jurisdiction: "FR",
  });
  const lyon = await customer(DE, { country: "FR" });
  expect(await subscriberTax(DE, lyon, agreed)).toEqual({
    taxRatePpm: 200_000,
    taxDefinitionId: tva,
  });

  // A number VIES refused is a consumer; with no Italian rate, home VAT.
  const milan = await customer(DE, {
    country: "IT",
    taxIdentifier: "IT00000000000",
    taxIdentifierValid: false,
  });
  expect(await subscriberTax(DE, milan, agreed)).toEqual(agreed);

  // Outside the EU altogether: no German VAT on an American.
  const boston = await customer(DE, { country: "US", state: "MA" });
  expect((await subscriberTax(DE, boston, agreed)).taxRatePpm).toBe(0);
});

/** Where an invoice's tax was credited, account by account. */
async function taxCredits(invoiceId: string | undefined) {
  const rows = await db
    .select({
      code: schema.accounts.code,
      creditCents: schema.journalLines.creditCents,
    })
    .from(schema.journalLines)
    .innerJoin(
      schema.journalEntries,
      eq(schema.journalLines.entryId, schema.journalEntries.id),
    )
    .innerJoin(
      schema.accounts,
      eq(schema.journalLines.accountId, schema.accounts.id),
    )
    .where(eq(schema.journalEntries.source, `invoice:${invoiceId}`));
  return rows.filter((r) => r.code.startsWith("2200"));
}

async function rateIn(orgId: string, jurisdiction: string, ratePpm: number) {
  const [row] = await db
    .select({ id: schema.taxDefinitions.id })
    .from(schema.taxDefinitions)
    .where(
      and(
        eq(schema.taxDefinitions.organizationId, orgId),
        eq(schema.taxDefinitions.jurisdiction, jurisdiction),
        eq(schema.taxDefinitions.ratePpm, ratePpm),
      ),
    );
  if (!row) throw new Error(`no ${jurisdiction} rate from the tests above`);
  return row.id;
}

async function subscribe(
  orgId: string,
  contactId: string,
  agreed: { taxRatePpm: number; taxDefinitionId: string },
) {
  const [profile] = await db
    .insert(schema.recurringProfiles)
    .values({
      organizationId: orgId,
      kind: "subscription",
      contactId,
      name: "Plan",
      quantity: 1,
      unitPriceCents: 10_000,
      ...agreed,
      interval: "monthly",
      intervalCount: 1,
      nextRunAt: new Date("2026-03-01"),
      status: "active",
    })
    .returning();
  if (!profile) throw new Error("no profile");
  return profile;
}

async function invoiceOf(profileId: string) {
  const [period] = await db
    .select({ invoiceId: schema.recurringPeriods.invoiceId })
    .from(schema.recurringPeriods)
    .where(eq(schema.recurringPeriods.profileId, profileId));
  const [invoice] = await db
    .select()
    .from(schema.invoices)
    .where(eq(schema.invoices.id, period?.invoiceId ?? ""));
  return invoice;
}

/**
 * And the run charges it, and posts each tax where its return reads it.
 */
test("the run bills each subscriber's own tax, onto each tax's own account", async () => {
  const texas = await rateIn(TX, "US-TX", 62_500);
  const austinRate = await rateIn(TX, "US-TX-AUSTIN", 20_000);
  const agreed = { taxRatePpm: 62_500, taxDefinitionId: texas };

  const inHouston = await subscribe(
    TX,
    await customer(TX, { country: "US", state: "TX", city: "Houston" }),
    agreed,
  );
  const inAustin = await subscribe(
    TX,
    await customer(TX, { country: "US", state: "TX", city: "Austin" }),
    agreed,
  );
  const inNewYork = await subscribe(
    TX,
    await customer(TX, { country: "US", state: "NY" }),
    agreed,
  );

  const run = await runSubscriptionBilling(new Date("2026-03-02"), {
    organizationId: TX,
  });
  expect(run.issued).toBe(3);

  const houston = await invoiceOf(inHouston.id);
  expect(houston?.taxCents).toBe(625);
  expect(await taxCredits(houston?.id)).toEqual([
    { code: `2200-${texas.slice(0, 8)}`, creditCents: 625 },
  ]);
  expect((await invoiceOf(inNewYork.id))?.taxCents).toBe(0);

  // Texas's share to Texas, Austin's to Austin: not one figure for both.
  const austin = await invoiceOf(inAustin.id);
  expect(austin?.taxCents).toBe(825);
  expect(await taxCredits(austin?.id)).toEqual(
    expect.arrayContaining([
      { code: `2200-${texas.slice(0, 8)}`, creditCents: 625 },
      { code: `2200-${austinRate.slice(0, 8)}`, creditCents: 200 },
    ]),
  );
});

test("a Quebec subscriber's GST and QST post to two accounts", async () => {
  const gst = await rateIn(BC, "CA", 50_000);
  const qst = await rateIn(BC, "CA-QC", 99_750);
  const profile = await subscribe(
    BC,
    await customer(BC, { country: "CA", state: "QC" }),
    { taxRatePpm: 50_000, taxDefinitionId: gst },
  );

  await runSubscriptionBilling(new Date("2026-03-02"), { organizationId: BC });

  const invoice = await invoiceOf(profile.id);
  expect(invoice?.taxCents).toBe(500 + 998);
  expect(await taxCredits(invoice?.id)).toEqual(
    expect.arrayContaining([
      { code: `2200-${gst.slice(0, 8)}`, creditCents: 500 },
      { code: `2200-${qst.slice(0, 8)}`, creditCents: 998 },
    ]),
  );
});
