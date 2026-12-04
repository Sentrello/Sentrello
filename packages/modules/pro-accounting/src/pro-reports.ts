import {
  activeOrganizationId,
  requirePermission,
  requireSession,
} from "@sentrello/auth/hono";
import { and, db, eq, inArray, isNull, ne, schema, sql } from "@sentrello/db";
import { toBaseCents } from "@sentrello/db/currency";
import { daysLate } from "@sentrello/db/day";
import {
  type LedgerAmounts,
  cashMovedWithinCash,
  entryDay,
  entryDayWithin,
  isCashAccount,
  isTaxPayableCode,
  ledgerRows,
  ledgerTotals,
  periodFrom,
  totalsByAccount,
} from "@sentrello/db/ledger";
import { centsFromDriver, sumCents } from "@sentrello/db/money";
import { timezoneFor } from "@sentrello/db/timezone";
import { toCsv as sdkToCsv } from "@sentrello/module-sdk";
import type { ModuleContext, RouteContext } from "@sentrello/module-sdk";
import type { ProOnly } from "./helpers";

/**
 * The rest of the report set — the half a licence pays for.
 *
 * Free answers "did we make money" and "what are we worth". These answer the
 * questions that come after: where the cash actually went, what tax is owed,
 * who owes us and how late they are, and whether the books themselves add up.
 *
 * All of them read the journal. None of them recompute anything from invoices
 * or bills, so they cannot disagree with the two statements in Free.
 */

/**
 * What came in and went out through the cash and bank accounts.
 *
 * Read from the movements on those accounts rather than derived from profit,
 * because the difference between the two is the whole point of the report: a
 * profitable month with every invoice unpaid has no cash in it.
 *
 * Which accounts are cash is Core's answer, `isCashAccount`, not a list kept
 * here: this held its own `["1000", "1010"]` and a name test, so a bank a feed
 * brought in as "Chase Checking" was not cash, and card money waiting in
 * Payments in Transit would not have been either. `bankIds` are the accounts
 * the business has marked as banks, which a per-account total does not carry.
 *
 * `withinCash` is money that only moved between two cash accounts — a payout,
 * a transfer — which the per-account totals count once in and once out. It
 * comes off both, so the gross figures say what arrived and what left.
 */
export function cashFlow(
  rows: LedgerAmounts[],
  opts: { bankIds?: ReadonlySet<string>; withinCash?: number } = {},
) {
  let inCents = 0;
  let outCents = 0;
  for (const row of rows) {
    if (!isCashAccount({ ...row, isBank: opts.bankIds?.has(row.accountId) }))
      continue;
    inCents += row.debitCents;
    outCents += row.creditCents;
  }
  const within = opts.withinCash ?? 0;
  inCents -= within;
  outCents -= within;
  return { inCents, outCents, netCents: inCents - outCents };
}

/**
 * What is owed to the tax authority, and what has been paid over.
 *
 * The tax account carries both: charged on sales as a credit, reclaimed on
 * purchases and paid over as a debit. The balance is what would be due if the
 * period closed today.
 */
export function taxSummary(rows: LedgerAmounts[]) {
  /**
   * Every tax account, not only the shared one.
   *
   * A business with more than one authority to answer to carries a liability
   * account per rate — `2200-<definition>` — because the GST/HST, QST and
   * provincial returns each read their own. This matched `2200` exactly, so
   * every Canadian business, and every US business charging more than one
   * jurisdiction, was shown nought charged, nought reclaimed and nought due
   * while genuinely owing its authority money. Nothing about it looks broken:
   * a tax summary of zero is what a business with no tax would see.
   *
   * Core's predicate, not a second copy of it. This report had its own, and a
   * rule spelled out twice is a rule one side will be late to change — the
   * code of the shared account is the platform's to say, and saying it here as
   * a literal is how a reader comes to know about `2200` and not about the
   * accounts the authorities' own figures are actually on.
   */
  const tax = rows.filter(
    (row) => row.type === "liability" && isTaxPayableCode(row.code),
  );
  const chargedCents = tax.reduce((sum, row) => sum + row.creditCents, 0);
  const reclaimedCents = tax.reduce((sum, row) => sum + row.debitCents, 0);
  return {
    chargedCents,
    reclaimedCents,
    dueCents: chargedCents - reclaimedCents,
  };
}

/**
 * Every account with its debits and its credits, and whether they agree.
 *
 * The oldest check in bookkeeping and still the useful one: a trial balance
 * that does not balance means something reached the ledger unbalanced, which
 * `postJournalEntry` should have made impossible. Running it is how you find
 * out that it did not.
 */
export function trialBalance(rows: LedgerAmounts[]) {
  const byAccount = new Map<
    string,
    {
      code: string;
      name: string;
      type: string;
      debitCents: number;
      creditCents: number;
    }
  >();
  for (const row of rows) {
    const found = byAccount.get(row.accountId);
    if (found) {
      found.debitCents += row.debitCents;
      found.creditCents += row.creditCents;
    } else {
      byAccount.set(row.accountId, {
        code: row.code,
        name: row.name,
        type: row.type,
        debitCents: row.debitCents,
        creditCents: row.creditCents,
      });
    }
  }
  const accounts = [...byAccount.values()]
    .sort((a, b) => a.code.localeCompare(b.code))
    // `netCents` is what the Pro reports screen reads, and that bundle is
    // already on every Pro instance's disk.
    .map((account) => ({
      ...account,
      netCents: account.debitCents - account.creditCents,
    }));
  const debitCents = accounts.reduce((sum, a) => sum + a.debitCents, 0);
  const creditCents = accounts.reduce((sum, a) => sum + a.creditCents, 0);
  return {
    accounts,
    rows: accounts,
    debitCents,
    creditCents,
    netCents: debitCents - creditCents,
    balanced: debitCents === creditCents,
  };
}

/**
 * What is still owed on a document, from everything that settles one.
 *
 * Never below zero: an overpayment is the business holding somebody's money,
 * not a negative debt, and an aging bucket that went negative would quietly
 * cancel out a real debt sitting beside it.
 */
function owed(
  totalCents: number,
  paidCents: number,
  creditedCents: number,
): number {
  return Math.max(0, totalCents - paidCents - creditedCents);
}

/**
 * What is still owed on a document, in the currency the books are kept in.
 *
 * At the rate the document was recorded at, and as what the ledger still
 * carries — the whole converted less what has been cleared converted — so a
 * report's total agrees with the receivable or payable account to the cent.
 * Each row keeps its own figure in its own currency; this is the figure that
 * can be added to another.
 */
function owedInBase(
  totalCents: number,
  dueCents: number,
  rateMicro: number,
): number {
  return (
    toBaseCents(totalCents, rateMicro) -
    toBaseCents(totalCents - dueCents, rateMicro)
  );
}

/**
 * How many days past its date a document is, or nought if it has none.
 *
 * Days as the business counts them: an invoice due today is nought days old,
 * not one. Read as the difference between two instants it was a day out from
 * the evening before, because a due date is stored as midnight UTC.
 */
function ageOf(dueDate: Date | null, zone: string | null): number {
  if (!dueDate) return 0;
  return daysLate(dueDate, new Date(), zone);
}

/**
 * How many rows of an aging report to answer with, and from where.
 *
 * Two hundred by default and a thousand at most. Five years of trading is
 * six thousand open invoices, and every one of them was being serialised into
 * a single response: a megaminute-and-a-half of JSON for a panel that shows
 * twelve names. The query was never the slow part.
 */
function pageOf(c: RouteContext): { limit: number; offset: number } {
  const whole = (name: string, fallback: number, max: number) => {
    const raw = Number(c.req.query(name));
    if (!Number.isInteger(raw) || raw < 0) return fallback;
    return Math.min(raw, max);
  };
  return {
    limit: Math.max(1, whole("limit", 200, 1000)),
    offset: whole("offset", 0, Number.MAX_SAFE_INTEGER),
  };
}

/**
 * The aging report both sides share: oldest first, bucketed, and a total.
 *
 * One function because the two reports are the same report about opposite
 * directions of money, and two copies of the bucketing is two chances for the
 * buckets to stop adding up to the total printed beside them.
 *
 * **The buckets and the total are the whole ledger; the list is a page of it.**
 * That order matters. An aging report whose figures moved when somebody turned
 * a page would be worse than a slow one, so the arithmetic is done over every
 * outstanding document and only the rows are cut.
 *
 * And the cut is said out loud, in a sentence, because a flag nobody renders
 * is a cap nobody knows about: `/api/contacts` was capped at a thousand with an
 * honest `truncated: true` and no screen read it, so a picker quietly offered
 * the first thousand customers and looked complete.
 */
export function aged<
  T extends {
    balanceDue: number;
    baseDue: number;
    ageDays: number;
    invoiceId?: string;
    billId?: string;
  },
>(
  rows: T[],
  key: "invoices" | "bills",
  page: { limit: number; offset: number },
) {
  /*
   * Added up in the books' currency. Summed as they stood, a euro bill and a
   * dollar bill made one figure in neither, printed as dollars.
   */
  const aging = { current: 0, days30: 0, days60: 0, days90plus: 0 };
  for (const row of rows) aging[ageBucket(row.ageDays)] += row.baseDue;
  /*
   * Oldest first: the money most at risk is the money to chase today. Then
   * by id, because a month's invoices fall due on the same day and the query
   * hands them back in no order of its own: sorted on the age alone, one
   * request's page two overlapped the last one's page one, and an invoice
   * the report was counting was on neither.
   */
  const idOf = (row: T) => row.invoiceId ?? row.billId ?? "";
  const sorted = [...rows].sort(
    (a, b) =>
      b.ageDays - a.ageDays ||
      (idOf(a) < idOf(b) ? -1 : idOf(a) > idOf(b) ? 1 : 0),
  );
  const shown = sorted.slice(page.offset, page.offset + page.limit);
  const truncated = shown.length < rows.length;
  const noun = key === "invoices" ? "invoices owed to you" : "bills to pay";
  return {
    [key]: shown,
    aging,
    totalCents: rows.reduce((sum, row) => sum + row.baseDue, 0),
    /** Every outstanding document, not just the ones in this page. */
    total: rows.length,
    limit: page.limit,
    offset: page.offset,
    truncated,
    /**
     * Something a screen can print without composing it. A number a reader has
     * to interpret gets left out of the markup; a sentence gets rendered.
     */
    notice: truncated
      ? `Showing ${shown.length} of ${rows.length} ${noun}, oldest first. The figures above cover all ${rows.length}.`
      : null,
  };
}

/** How old a debt is, in the buckets every accountant reads. */
export function ageBucket(
  ageDays: number,
): "current" | "days30" | "days60" | "days90plus" {
  if (ageDays <= 0) return "current";
  if (ageDays <= 30) return "days30";
  if (ageDays <= 60) return "days60";
  return "days90plus";
}

/**
 * A comma-separated file, quoted the way a spreadsheet expects.
 *
 * The SDK's, not a second one. This was a copy, and a copy is a second set
 * of rules to get right: it wrote bare newlines, which Excel reads as part
 * of a field on some platforms so the file opens as one long row, and it had
 * no guard against a cell beginning `=` — which a spreadsheet runs rather
 * than reads, and which reaches the ledger through a customer name or an
 * invoice description that came from a public form.
 *
 * Kept as a wrapper because the shape here is one array with the headings as
 * its first row, and nine call sites and a test read it that way.
 */
export function toCsv(rows: (string | number | null)[][]): string {
  const [headers = [], ...body] = rows;
  return sdkToCsv(
    headers.map((h) => String(h ?? "")),
    body,
  );
}

export function registerProReports(ctx: ModuleContext, proOnly: ProOnly) {
  /**
   * The period asked for, placed in the business's own days.
   *
   * A bare day reads the same with or without a zone, but a bound sent with
   * a time is an instant, and without the zone it was read as its UTC day:
   * 03:00 UTC on 1 November, which is 23:00 on 31 October in New York, took
   * in the whole of 1 November.
   */
  const period = async (c: RouteContext) =>
    periodFrom(
      (name) => c.req.query(name),
      await timezoneFor(activeOrganizationId(c.get("session"))),
    );

  ctx.app.get(
    "/api/reports/cash-flow",
    requireSession(),
    requirePermission({ reports: ["read"] }),
    proOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const asked = await period(c);
      const [rows, withinCash, banks] = await Promise.all([
        ledgerTotals(orgId, asked),
        cashMovedWithinCash(orgId, asked),
        db
          .select({ id: schema.accounts.id })
          .from(schema.accounts)
          .where(
            and(
              eq(schema.accounts.organizationId, orgId),
              eq(schema.accounts.isBank, true),
            ),
          ),
      ]);
      return c.json(
        cashFlow(rows, {
          bankIds: new Set(banks.map((b) => b.id)),
          withinCash,
        }),
      );
    },
  );

  ctx.app.get(
    "/api/reports/tax-summary",
    requireSession(),
    requirePermission({ reports: ["read"] }),
    proOnly,
    async (c: RouteContext) =>
      c.json(
        taxSummary(
          await ledgerTotals(
            activeOrganizationId(c.get("session")),
            await period(c),
          ),
        ),
      ),
  );

  /**
   * The nine boxes of a UK VAT return, for the period asked for.
   *
   * Separate from the tax summary beside it, which answers "what is owed" in
   * three figures. A return is a legal declaration with a specific shape, and a
   * business filling one in wants to see the boxes it is going to attest to —
   * before anything is submitted anywhere, and in a form it can disagree with.
   *
   * **Answered by the accounting module's own return route, in-process.** The
   * scheme a business elected with HMRC — flat rate, cash accounting, both —
   * changes the arithmetic, and the election, the cash-basis read and the
   * flat-rate refusal-without-a-sector-percentage all live with the module
   * that owns the ledger settings. This route used to compute the standard
   * accrual return itself, whatever the election, so a flat-rate business saw
   * one set of figures here and a different, correct set on the filing
   * screen — and two disagreeing returns is how somebody files the wrong one.
   * Delegating is the same shape `pro-projects` uses to raise an invoice:
   * the caller's own headers go with the request, so the figures, the
   * refusals and the permission to see the books are decided once, by the
   * module that owns them. `requires: ["money"]` guarantees the route is
   * registered before this one can be.
   *
   * Computing is not filing. Filing is Making Tax Digital, needs an authorised
   * connection to HMRC, and is deliberately a later step: a number that appears
   * for the first time on a submission screen is a number nobody has checked.
   */
  ctx.app.get(
    "/api/reports/vat-return",
    requireSession(),
    requirePermission({ reports: ["read"] }),
    proOnly,
    (c: RouteContext) => {
      const { search } = new URL(c.req.url);
      return ctx.app.request(
        `http://localhost/api/accounting/vat-return${search}`,
        { headers: c.req.raw.headers },
      );
    },
  );

  ctx.app.get(
    "/api/reports/trial-balance",
    requireSession(),
    requirePermission({ reports: ["read"] }),
    proOnly,
    async (c: RouteContext) =>
      c.json(
        trialBalance(
          await ledgerTotals(
            activeOrganizationId(c.get("session")),
            await period(c),
          ),
        ),
      ),
  );

  /**
   * Income and expenses by category, which is the report a business actually
   * plans from — "what do we spend on software" is not answerable from a total.
   */
  ctx.app.get(
    "/api/reports/by-category",
    requireSession(),
    requirePermission({ reports: ["read"] }),
    proOnly,
    async (c: RouteContext) => {
      const rows = await ledgerTotals(
        activeOrganizationId(c.get("session")),
        await period(c),
      );
      return c.json({
        income: totalsByAccount(rows, "income"),
        expenses: totalsByAccount(rows, "expense"),
      });
    },
  );
  /**
   * Who owes this business, and how long they have owed it.
   *
   * **One query, and everything that settles a debt in it.** It used to read
   * every open invoice, every payment the business has ever taken and every
   * contact, and intersect the three in JavaScript — invoices × payments ×
   * contacts, which at five years of trading is 1.2 billion comparisons and
   * six seconds. It also worked the balance out from payments alone, so an
   * invoice part-settled by a credit note, or discounted for being paid
   * early, was chased here for money the invoice list said was not owed.
   * Both were the same mistake: a second opinion about a figure that already
   * has an owner.
   */
  ctx.app.get(
    "/api/reports/accounts-receivable",
    requireSession(),
    requirePermission({ reports: ["read"] }),
    proOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));

      /**
       * Grouped by the database, one row per invoice.
       *
       * Sub-selects rather than joining the detail tables directly: an
       * invoice with two payments and two credit notes would fan out to four
       * rows and count both sums twice — the classic way a join changes a
       * total without anybody editing the arithmetic.
       *
       * `sumCents` inside, `coalesce(..., 0)::bigint` decoded by
       * `centsFromDriver` outside: 64 bits so a lifetime of billing cannot
       * overflow the cast, and the decode so what comes back is a number that
       * was checked rather than a string that concatenates.
       */
      const paid = db
        .select({
          invoiceId: schema.payments.invoiceId,
          total: sumCents(schema.payments.amountCents).as("paid_total"),
        })
        .from(schema.payments)
        .where(eq(schema.payments.organizationId, orgId))
        .groupBy(schema.payments.invoiceId)
        .as("paid");

      // The same definition of "credited" the invoice list uses, spelled as
      // a sub-select so it joins: a void or deleted credit note settles
      // nothing.
      const credited = db
        .select({
          invoiceId: schema.invoices.referenceInvoiceId,
          total: sumCents(schema.invoices.totalCents).as("credited_total"),
        })
        .from(schema.invoices)
        .where(
          and(
            eq(schema.invoices.organizationId, orgId),
            eq(schema.invoices.kind, "credit_note"),
            isNull(schema.invoices.deletedAt),
            ne(schema.invoices.status, "void"),
          ),
        )
        .groupBy(schema.invoices.referenceInvoiceId)
        .as("credited");

      const zone = await timezoneFor(orgId);
      const rows = (
        await db
          .select({
            invoiceId: schema.invoices.id,
            number: schema.invoices.number,
            customerName: schema.contacts.name,
            currency: schema.invoices.currency,
            rateMicro: schema.invoices.rateMicro,
            dueDate: schema.invoices.dueDate,
            totalCents: schema.invoices.totalCents,
            forgivenCents: schema.invoices.earlyDiscountTakenCents,
            paidCents: sql`coalesce(${paid.total}, 0)::bigint`.mapWith(
              centsFromDriver,
            ),
            creditedCents: sql`coalesce(${credited.total}, 0)::bigint`.mapWith(
              centsFromDriver,
            ),
          })
          .from(schema.invoices)
          .leftJoin(
            schema.contacts,
            and(
              eq(schema.contacts.id, schema.invoices.contactId),
              // Scoped on the join as well as on the row: `journal_lines` has
              // no organization of its own and neither has a join condition,
              // and a name from another business's book on this report would
              // be a disclosure nobody would ever notice.
              eq(schema.contacts.organizationId, orgId),
            ),
          )
          .leftJoin(paid, eq(paid.invoiceId, schema.invoices.id))
          .leftJoin(credited, eq(credited.invoiceId, schema.invoices.id))
          .where(
            and(
              eq(schema.invoices.organizationId, orgId),
              isNull(schema.invoices.deletedAt),
              inArray(schema.invoices.status, ["open", "partial"]),
            ),
          )
      ).map((row) => {
        const totalCents = row.totalCents - (row.forgivenCents ?? 0);
        const balanceDue = owed(totalCents, row.paidCents, row.creditedCents);
        return {
          invoiceId: row.invoiceId,
          number: row.number,
          customerName: row.customerName,
          currency: row.currency,
          dueDate: row.dueDate,
          balanceDue,
          baseDue: owedInBase(totalCents, balanceDue, row.rateMicro),
          ageDays: ageOf(row.dueDate, zone),
        };
      });

      return c.json(aged(rows, "invoices", pageOf(c)));
    },
  );

  /**
   * What this business owes, and how long it has owed it.
   *
   * A supplier credit settles a bill as finally as money does — which is the
   * sentence `vendor-credits.ts` was written around, and which this report
   * then contradicted by counting only the payments. A bill part-credited was
   * shown here at its full amount, on the one report a business decides what
   * to pay next from.
   */
  ctx.app.get(
    "/api/reports/accounts-payable",
    requireSession(),
    requirePermission({ reports: ["read"] }),
    proOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));

      const paid = db
        .select({
          billId: schema.billPayments.billId,
          total: sumCents(schema.billPayments.amountCents).as("paid_total"),
        })
        .from(schema.billPayments)
        .where(eq(schema.billPayments.organizationId, orgId))
        .groupBy(schema.billPayments.billId)
        .as("paid");

      const credited = db
        .select({
          billId: schema.vendorCreditApplications.billId,
          total: sumCents(schema.vendorCreditApplications.amountCents).as(
            "credited_total",
          ),
        })
        .from(schema.vendorCreditApplications)
        .where(eq(schema.vendorCreditApplications.organizationId, orgId))
        .groupBy(schema.vendorCreditApplications.billId)
        .as("credited");

      const zone = await timezoneFor(orgId);
      const rows = (
        await db
          .select({
            billId: schema.bills.id,
            number: schema.bills.number,
            vendorName: schema.contacts.name,
            currency: schema.bills.currency,
            rateMicro: schema.bills.rateMicro,
            dueDate: schema.bills.dueDate,
            totalCents: schema.bills.totalCents,
            paidCents: sql`coalesce(${paid.total}, 0)::bigint`.mapWith(
              centsFromDriver,
            ),
            creditedCents: sql`coalesce(${credited.total}, 0)::bigint`.mapWith(
              centsFromDriver,
            ),
          })
          .from(schema.bills)
          .leftJoin(
            schema.contacts,
            and(
              eq(schema.contacts.id, schema.bills.vendorId),
              eq(schema.contacts.organizationId, orgId),
            ),
          )
          .leftJoin(paid, eq(paid.billId, schema.bills.id))
          .leftJoin(credited, eq(credited.billId, schema.bills.id))
          .where(
            and(
              eq(schema.bills.organizationId, orgId),
              isNull(schema.bills.deletedAt),
              inArray(schema.bills.status, ["open", "partial"]),
            ),
          )
      ).map((row) => ({
        billId: row.billId,
        number: row.number,
        vendorName: row.vendorName,
        currency: row.currency,
        dueDate: row.dueDate,
        balanceDue: owed(row.totalCents, row.paidCents, row.creditedCents),
        baseDue: owedInBase(
          row.totalCents,
          owed(row.totalCents, row.paidCents, row.creditedCents),
          row.rateMicro,
        ),
        ageDays: ageOf(row.dueDate, zone),
      }));

      return c.json(aged(rows, "bills", pageOf(c)));
    },
  );

  /**
   * The whole ledger as a file, because at some point an accountant asks for
   * it and the answer cannot be "log in to our thing".
   */
  ctx.app.get(
    "/api/reports/export.csv",
    requireSession(),
    requirePermission({ reports: ["read"] }),
    proOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const zone = await timezoneFor(orgId);
      const asked = periodFrom((name) => c.req.query(name), zone);
      /*
       * Each line printed on its entry's day, where the business is.
       *
       * The raw `posted_at` printed a bill dated the 1st as midnight UTC, and
       * an accountant in New York sorting the file by date saw it on the 31st
       * of the month before. The days come from the same rule every report
       * reads (`entryDay`), over the same period, so the file and the
       * statements agree about which month a line is in.
       */
      const [rows, days] = await Promise.all([
        ledgerRows(orgId, asked),
        db
          .select({
            id: schema.journalEntries.id,
            // Text, so the driver cannot turn a day back into an instant.
            day: sql<string>`to_char(${entryDay(zone)}, 'YYYY-MM-DD')`,
          })
          .from(schema.journalEntries)
          .where(
            and(
              eq(schema.journalEntries.organizationId, orgId),
              entryDayWithin(asked, zone),
            ),
          ),
      ]);
      const dayOf = new Map(days.map((d) => [d.id, d.day]));
      const csv = toCsv([
        [
          "date",
          "account_code",
          "account_name",
          "type",
          // Money as money: "1234.56", not a count of cents that every
          // other export in the product writes the other way.
          "debit",
          "credit",
        ],
        ...rows
          .map((row) => ({ row, day: dayOf.get(row.entryId) ?? "" }))
          .sort(
            (a, b) =>
              a.day.localeCompare(b.day) ||
              a.row.postedAt.getTime() - b.row.postedAt.getTime(),
          )
          .map(({ row, day }) => [
            day,
            row.code,
            row.name,
            row.type,
            (row.debitCents / 100).toFixed(2),
            (row.creditCents / 100).toFixed(2),
          ]),
      ]);
      return new Response(csv, {
        headers: {
          "content-type": "text/csv; charset=utf-8",
          "content-disposition": 'attachment; filename="sentrello-ledger.csv"',
        },
      });
    },
  );
}
