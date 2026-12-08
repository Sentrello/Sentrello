import { afterAll, beforeAll, expect, test } from "bun:test";
import { and, db, eq, schema, sql } from "@sentrello/db";
import { raiseInvoice } from "./documents";
import {
  postCreditNoteIssued,
  postInvoiceIssued,
  reverseJournalEntries,
} from "./ledger";
import { dropOrganization, makeOrganization } from "./testing";

/**
 * A credit note takes its tax off the accounts the sale put it on.
 *
 * Where a sale's tax goes is decided the day it is posted: a lone rate with
 * no jurisdiction goes to the shared 2200, a US or Canadian rate to the
 * authority's own account. The credit note asked the same question again on
 * its own day, of the rate as it then stood — so a rate given its
 * jurisdiction between the two sent the reversal to an account the sale had
 * never credited. The authority's account went into debit, and the shared
 * account kept tax that had been handed back.
 */
const orgId = `cn-accounts-${crypto.randomUUID().slice(0, 8)}`;

beforeAll(async () => {
  await makeOrganization(orgId);
});

afterAll(async () => {
  await dropOrganization(orgId);
});

async function rate(name: string, ratePpm: number, regime?: "us") {
  const [made] = await db
    .insert(schema.taxDefinitions)
    .values({
      organizationId: orgId,
      name,
      rateBp: Math.round(ratePpm / 100),
      ratePpm,
      regime,
    })
    .returning();
  if (!made) throw new Error("no tax definition");
  return made.id;
}

async function sale(lines: [cents: number, ppm: number, definition: string][]) {
  const invoice = await raiseInvoice(orgId, {
    contactId: null,
    lines: lines.map(([unitPriceCents, taxRatePpm, taxDefinitionId]) => ({
      description: "Goods",
      quantity: 1,
      unitPriceCents,
      taxRatePpm,
      taxDefinitionId,
    })),
  });
  if (!invoice) throw new Error("no invoice");
  return invoice;
}

/** A credit note against a sale, written the way the invoicing route does. */
async function credit(
  invoice: { id: string; currency: string },
  totalCents: number,
  bands: [definition: string, taxCents: number][],
) {
  const taxCents = bands.reduce((sum, [, cents]) => sum + cents, 0);
  const [note] = await db
    .insert(schema.invoices)
    .values({
      organizationId: orgId,
      currency: invoice.currency,
      kind: "credit_note",
      referenceInvoiceId: invoice.id,
      number: `CN-${crypto.randomUUID().slice(0, 8)}`,
      status: "open",
      subtotalCents: totalCents - taxCents,
      taxCents,
      totalCents,
    })
    .returning();
  if (!note) throw new Error("no credit note");
  await db.insert(schema.documentTaxes).values(
    bands.map(([taxDefinitionId, cents]) => ({
      organizationId: orgId,
      documentType: "invoice",
      documentId: note.id,
      taxDefinitionId,
      name: "Tax",
      rateBp: 0,
      taxCents: cents,
    })),
  );
  await postCreditNoteIssued(orgId, note);
}

/** Every tax account's balance, by code: what each still owes. */
async function owed() {
  const rows = await db
    .select({
      code: schema.accounts.code,
      cents: sql<number>`sum(${schema.journalLines.creditCents} - ${schema.journalLines.debitCents})::int`,
    })
    .from(schema.journalLines)
    .innerJoin(
      schema.accounts,
      eq(schema.accounts.id, schema.journalLines.accountId),
    )
    .where(
      and(
        eq(schema.accounts.organizationId, orgId),
        sql`${schema.accounts.code} like '2200%'`,
      ),
    )
    .groupBy(schema.accounts.code);
  return Object.fromEntries(rows.map((r) => [r.code, r.cents]));
}

const own = (definition: string) => `2200-${definition.slice(0, 8)}`;

test("a rate placed after the sale does not move the credit note's tax", async () => {
  const city = await rate("City 2%", 20_000);
  const invoice = await sale([[9_999, 20_000, city]]);
  expect(invoice.taxCents).toBe(200);
  expect(await owed()).toEqual({ "2200": 200 });

  await db
    .update(schema.taxDefinitions)
    .set({ regime: "us", jurisdiction: "US-TX-AUSTIN" })
    .where(eq(schema.taxDefinitions.id, city));

  // In three parts, the way a sale is handed back a return at a time.
  await credit(invoice, 3_400, [[city, 67]]);
  expect(await owed()).toEqual({ "2200": 133 });
  await credit(invoice, 3_400, [[city, 67]]);
  await credit(invoice, 3_399, [[city, 66]]);
  // Nothing left on the shared account, and no account in debit beside it.
  expect(await owed()).toEqual({ "2200": 0 });
});

test("a sale split across two authorities is credited across the same two", async () => {
  const before = await owed();
  const gst = await rate("GST", 50_000);
  const pst = await rate("PST", 70_000);
  const invoice = await sale([
    [10_000, 50_000, gst],
    [10_000, 70_000, pst],
  ]);
  await credit(invoice, 10_600, [
    [gst, 250],
    [pst, 350],
  ]);
  expect(await owed()).toEqual({
    ...before,
    [own(gst)]: 250,
    [own(pst)]: 350,
  });
});

test("a sale corrected off an authority's account is credited where it now stands", async () => {
  const before = await owed();
  const county = await rate("County 1%", 10_000, "us");
  const invoice = await sale([[10_000, 10_000, county]]);
  expect(await owed()).toEqual({ ...before, [own(county)]: 100 });

  // The rate loses its authority, and the entry is undone and posted again
  // as a correction does: same source, now on the shared account. The first
  // entry's credit is still in the books beside its reversal, and is not
  // where the sale's tax stands.
  await db
    .update(schema.taxDefinitions)
    .set({ regime: null })
    .where(eq(schema.taxDefinitions.id, county));
  await reverseJournalEntries(orgId, `invoice:${invoice.id}`, "Correction");
  await postInvoiceIssued(orgId, invoice);
  const shared = (before["2200"] ?? 0) + 100;
  expect(await owed()).toEqual({ ...before, "2200": shared, [own(county)]: 0 });

  await credit(invoice, 10_100, [[county, 100]]);
  expect(await owed()).toEqual({
    ...before,
    "2200": shared - 100,
    [own(county)]: 0,
  });
});
