import {
  activeOrganizationId,
  requirePermission,
  requireSession,
} from "@sentrello/auth/hono";
import {
  type DbTx,
  and,
  db,
  desc,
  eq,
  inArray,
  isNull,
  ne,
  notInArray,
  schema,
  sql,
} from "@sentrello/db";
import { caTaxAccountCode } from "@sentrello/db/ca-tax";
import {
  RATE_SCALE,
  baseCurrency,
  clearedInBase,
  rateOn,
  toBaseCents,
} from "@sentrello/db/currency";
import { dayIn } from "@sentrello/db/day";
import {
  CORE_ACCOUNTS,
  accountingValues,
  ensureAccount,
  exchangeAccount,
  moneyAccount,
  ownedAccount,
  ownedContact,
  postJournalEntry,
  reverseJournalEntries,
  taggingFrom,
} from "@sentrello/db/ledger";
import type { ListSpec } from "@sentrello/db/list-query";
import {
  allConditions,
  countExpression,
  listParams,
  orderByWith,
  pageWindow,
  searchCondition,
} from "@sentrello/db/list-query";
import {
  bpToPpm,
  centsFromDriver,
  documentTotals,
  invoiceStatus,
  lineAmountCents,
  sumCents,
} from "@sentrello/db/money";
import {
  asIdOrNothing,
  asTextOrNothing,
  asWholeNumber,
} from "@sentrello/db/request-values";
import { asText } from "@sentrello/db/text-columns";
import { demandDate, timezoneFor } from "@sentrello/db/timezone";
import {
  AttachmentError,
  RECEIPTS_FOLDER as FOLDER,
  attachmentFile,
  attachmentHeaders,
  packAttachmentKey as packKey,
  storeAttachment,
  unpackAttachmentKey as unpackKey,
  uploadBodyLimit,
} from "@sentrello/module-sdk";
import type { ModuleContext, RouteContext } from "@sentrello/module-sdk";
import { archivedRefusal, asDayOrNothing, isUuid, namesADay } from "./helpers";
import { type ProOnly, fits } from "./helpers";

/**
 * Bills — somebody asking this business for money.
 *
 * The mirror of invoicing, and deliberately a separate document rather than an
 * invoice with the sign flipped: a bill arrives with the supplier's own number
 * on it, ages into a different report, and is settled from a bank account
 * rather than into one. One table with a direction flag would put a supplier's
 * demand one wrong query away from a customer's statement.
 *
 * A vendor is a CRM contact of kind `supplier`. Nothing here keeps a second
 * list of the people a business buys from.
 *
 * `accountingValues` came from a narrowed local copy until custom fields
 * moved into this bundle — the same position `credentialsFor` was in before
 * banking resolved it. Imported from `@sentrello/db/ledger` now, the real
 * thing rather than a copy of it.
 */

/** What a bill's lines come to, using the same arithmetic invoices use. */
export function billTotals(
  lines: {
    quantityMilli: number;
    unitPriceCents: number;
    taxRatePpm?: number | null;
    taxRateBp?: number | null;
  }[],
) {
  return documentTotals(
    lines.map((line) => ({
      quantity: line.quantityMilli / 1000,
      unitPrice: line.unitPriceCents,
      taxRatePpm: line.taxRatePpm,
      taxRateBp: line.taxRateBp,
    })),
  );
}

/**
 * How much of a bill is still owed.
 *
 * Shares `invoiceStatus` with the sales side: "paid when the payments reach the
 * total, partial when they are between" is the same rule whichever direction
 * the money goes, and two implementations of it would eventually disagree.
 */
export function billStatus(totalCents: number, paidCents: number) {
  return invoiceStatus(totalCents, paidCents);
}

/**
 * A payment against a bill, in the currency the books are kept in.
 *
 * The amount is in the bill's currency. The debt is cleared at the rate the
 * bill was recorded at, as the converted running total less what the
 * payments before this one cleared: each payment converted on its own rounds
 * on its own, and three of them need not add up to the bill converted once —
 * 1.01 at 1.5 is a payable of 1.52, and 0.33 + 0.33 + 0.35 converted
 * separately took 1.53 off it. The money left at `paidRate`, and the gap
 * between the two is the exchange difference.
 *
 * Every writer that pays a bill posts through this — the bill's own payment
 * route and a bank payment alike — so a euro bill is never cleared with a
 * figure in euros.
 */
export function billPaymentAmounts(
  billRateMicro: number,
  /** What settled the bill before this payment, in the bill's currency. */
  settledCents: number,
  amountCents: number,
  withheldCents: number,
  paidRate: number,
) {
  const leftCents = toBaseCents(amountCents - withheldCents, paidRate);
  const withheldBaseCents = toBaseCents(withheldCents, paidRate);
  const clearedCents = clearedInBase(billRateMicro, settledCents, amountCents);
  return {
    clearedCents,
    leftCents,
    withheldBaseCents,
    difference: clearedCents - leftCents - withheldBaseCents,
  };
}

/** A line as it will be stored, once what arrived has been checked. */
export type StoredLine = {
  description: string;
  quantityMilli: number;
  unitPriceCents: number;
  /** Millionths: 99,750 is 9.975%; null on a row written before the finer unit. */
  taxRatePpm: number | null;
  /** @deprecated Basis points, kept for the legacy column; read `taxRatePpm`. */
  taxRateBp: number;
  accountId: string | null;
  taxDefinitionId: string | null;
  /** Which part of the business this line is for, if any. */
  classId: string | null;
  locationId: string | null;
};

/**
 * Lines as they will be stored, or the reason they cannot be.
 *
 * Every figure is checked here rather than at the database: a quantity that
 * arrives as "2" and a price that arrives as 19.99 both look fine until the
 * total is a fraction of a cent, and money in this product is whole cents or
 * it is refused.
 */
/** A whole number as sent, or NaN for anything that only coerces into one. */
function whole(value: unknown, fallback?: number): number {
  try {
    return asWholeNumber(value, "line", fallback);
  } catch {
    return Number.NaN;
  }
}

export function readLines(
  input: unknown,
): { lines: StoredLine[] } | { error: string } {
  if (!Array.isArray(input) || input.length === 0) {
    return { error: "a bill needs at least one line" };
  }
  const lines: StoredLine[] = [];
  for (const [i, raw] of input.entries()) {
    /*
     * Read, never coerced. `Number(["500"])` is 500 and `String({})` is the
     * words "[object Object]", so a line sent with its price in a list was a
     * $5 bill that every guard below called whole cents.
     */
    const at = `lines[${i}]`;
    const description = (
      asTextOrNothing(raw?.description, `${at}.description`) ?? ""
    ).trim();
    if (!description) return { error: `line ${i + 1}: a description` };
    const quantityMilli = whole(raw?.quantityMilli, 1000);
    const unitPriceCents = whole(raw?.unitPriceCents);
    /**
     * Millionths, with the deprecated basis-point field honoured at ×100 so
     * a caller that predates the finer unit still charges what it always did.
     */
    const taxRatePpm =
      raw?.taxRatePpm !== undefined
        ? whole(raw.taxRatePpm)
        : whole(raw?.taxRateBp, 0) * 100;
    if (!Number.isInteger(quantityMilli) || quantityMilli <= 0) {
      return { error: `line ${i + 1}: quantity` };
    }
    if (!Number.isInteger(unitPriceCents) || unitPriceCents < 0) {
      return { error: `line ${i + 1}: unitPriceCents must be whole cents` };
    }
    if (!Number.isInteger(taxRatePpm) || taxRatePpm < 0) {
      return { error: `line ${i + 1}: taxRatePpm must be whole millionths` };
    }
    fits(quantityMilli, `${at}.quantityMilli`);
    fits(unitPriceCents, `${at}.unitPriceCents`);
    lines.push({
      description,
      quantityMilli,
      unitPriceCents,
      taxRatePpm,
      // Both columns written: millionths are the truth, and the basis-point
      // column keeps the nearest whole figure for anything still reading it.
      taxRateBp: Math.round(taxRatePpm / 100),
      // Ids or a 400 naming them: `String({})` was an id of "[object Object]".
      accountId: asIdOrNothing(raw?.accountId, `${at}.accountId`),
      taxDefinitionId: asIdOrNothing(
        raw?.taxDefinitionId,
        `${at}.taxDefinitionId`,
      ),
      classId: asIdOrNothing(raw?.classId, `${at}.classId`),
      locationId: asIdOrNothing(raw?.locationId, `${at}.locationId`),
    });
  }
  return { lines };
}

/**
 * How much of a bill's tax the business gets back, and how much it does not.
 *
 * The recoverable side comes back in two pieces, because Canada reads its
 * input tax credits off a different account than everyone else. The GST/HST
 * and QST returns compute ITCs and ITRs from purchase debits on each
 * definition's own liability account (`2200-<defid>`), so Canadian
 * recoverable tax is returned per definition in `caCredits` and everything
 * else — a UK or EU VAT reclaim — in `recoverableCents`, bound for the
 * shared Tax Payable account the VAT return reads. PST and RST never come
 * back and stay in `sunkCents`, whatever province they belong to.
 */
export async function splitTax(
  orgId: string,
  lines: StoredLine[],
): Promise<{
  recoverableCents: number;
  sunkCents: number;
  caCredits: { definitionId: string; name: string; cents: number }[];
}> {
  const ids = [
    ...new Set(
      lines.map((l) => l.taxDefinitionId).filter((id): id is string => !!id),
    ),
  ];
  const definitions = ids.length
    ? await db
        .select({
          id: schema.taxDefinitions.id,
          name: schema.taxDefinitions.name,
          recoverable: schema.taxDefinitions.recoverable,
          regime: schema.taxDefinitions.regime,
        })
        .from(schema.taxDefinitions)
        .where(
          and(
            eq(schema.taxDefinitions.organizationId, orgId),
            inArray(schema.taxDefinitions.id, ids),
          ),
        )
    : [];
  const byId = new Map(definitions.map((d) => [d.id, d] as const));

  let recoverableCents = 0;
  let sunkCents = 0;
  const caById = new Map<string, { name: string; cents: number }>();
  for (const line of lines) {
    const net = lineAmountCents(line.quantityMilli, line.unitPriceCents);
    const tax = Math.round(
      (net * (line.taxRatePpm ?? bpToPpm(line.taxRateBp))) / 1_000_000,
    );
    if (tax === 0) continue;
    /**
     * A line with no named rate is treated as recoverable, because every
     * regime that lets a rate be typed without naming it — VAT, GST — is one
     * where the tax comes back. US sales tax is picked from a definition, and
     * that definition says it does not.
     */
    const def = line.taxDefinitionId ? byId.get(line.taxDefinitionId) : null;
    const recoverable = line.taxDefinitionId
      ? (def?.recoverable ?? true)
      : true;
    if (!recoverable) {
      sunkCents += tax;
    } else if (def && def.regime === "ca") {
      const credit = caById.get(def.id) ?? { name: def.name, cents: 0 };
      credit.cents += tax;
      caById.set(def.id, credit);
    } else {
      recoverableCents += tax;
    }
  }
  return {
    recoverableCents,
    sunkCents,
    caCredits: [...caById.entries()].map(([definitionId, c]) => ({
      definitionId,
      name: c.name,
      cents: c.cents,
    })),
  };
}

/**
 * The entry a bill makes when it is approved.
 *
 * Dr each line's expense account with what it cost, Dr tax that comes back, and
 * credit Accounts Payable with the whole of it — because until it is paid, the
 * total is a debt the business owes.
 */
async function postBill(
  orgId: string,
  bill: { id: string; number: string | null; totalCents: number },
  lines: StoredLine[],
  billDate: Date,
  rateMicro: number,
  /**
   * The transition that makes this bill's entry this request's to post, run
   * first inside the posting's own transaction. False means another request
   * claimed it, and nothing is posted.
   */
  claim: (tx: DbTx) => Promise<boolean>,
): Promise<boolean> {
  const { recoverableCents, sunkCents, caCredits } = await splitTax(
    orgId,
    lines,
  );
  const payable = await ensureAccount(orgId, CORE_ACCOUNTS.accountsPayable);
  const fallbackExpense = await ensureAccount(
    orgId,
    CORE_ACCOUNTS.generalExpense,
  );
  const taxAccount = await ensureAccount(orgId, CORE_ACCOUNTS.taxPayable);

  /**
   * Net per account, in the currency the books are kept in.
   *
   * Converted line by line and then reconciled to the document's converted
   * total below, because a bill in euros is a debt of euros: the total is what
   * the supplier will chase for, and the lines have to add up to it.
   */
  /**
   * Keyed by account *and* by what the line was for.
   *
   * Two lines on one bill against the same expense account but two different
   * jobs are two postings, not one: collapsing them by account alone would
   * lose exactly the split the business added the classes to see.
   */
  const byAccount = new Map<string, number>();
  const netTotal = lines.reduce(
    (sum, line) =>
      sum + lineAmountCents(line.quantityMilli, line.unitPriceCents),
    0,
  );
  for (const line of lines) {
    const key = postingKey(
      line.accountId ?? fallbackExpense,
      line.classId ?? null,
      line.locationId ?? null,
    );
    const net = lineAmountCents(line.quantityMilli, line.unitPriceCents);
    byAccount.set(key, (byAccount.get(key) ?? 0) + net);
  }
  if (sunkCents > 0) {
    /**
     * Sales tax that cannot be reclaimed is part of what the thing cost.
     *
     * Given to the largest line's account rather than spread, so the cents
     * always add up to the bill: a spread that rounds is a journal entry that
     * does not balance, and `postJournalEntry` would refuse it — correctly.
     */
    let biggest = postingKey(fallbackExpense, null, null);
    let most = -1;
    for (const [key, net] of byAccount) {
      if (net > most) {
        most = net;
        biggest = key;
      }
    }
    byAccount.set(biggest, (byAccount.get(biggest) ?? 0) + sunkCents);
  }

  const caCents = caCredits.reduce((sum, credit) => sum + credit.cents, 0);
  const debits = netTotal + sunkCents + recoverableCents + caCents;
  if (debits !== bill.totalCents) {
    throw new Error(
      `bill ${bill.id}: lines come to ${debits} and the total says ${bill.totalCents}`,
    );
  }

  const postings = [...byAccount.entries()].map(([key, amount]) => ({
    ...readPostingKey(key),
    debitCents: toBaseCents(amount, rateMicro),
  }));
  if (recoverableCents > 0) {
    postings.push({
      accountId: taxAccount,
      debitCents: toBaseCents(recoverableCents, rateMicro),
      // Reclaimable tax belongs to the business, not to a job: it comes back
      // whichever part of the business incurred it.
      classId: null,
      locationId: null,
    });
  }
  /**
   * Canadian input tax credits, one debit per definition.
   *
   * The GST/HST and QST returns read ITCs and ITRs off each definition's own
   * liability account — the same `2200-<defid>` account the sales side
   * credits, made the same way so the two halves of the return meet on one
   * account. A debit parked on the shared Tax Payable instead would simply
   * fall out of the return, and the business would be shown more tax owing
   * than it owes.
   */
  for (const credit of caCredits) {
    postings.push({
      accountId: await ensureAccount(orgId, {
        code: caTaxAccountCode(credit.definitionId),
        name: `Tax Payable — ${credit.name}`,
        type: "liability",
      }),
      debitCents: toBaseCents(credit.cents, rateMicro),
      classId: null,
      locationId: null,
    });
  }

  /**
   * The rounding, given to the largest line.
   *
   * Each converted line rounds on its own, so their sum can be a cent or two
   * away from the converted total. The credit has to be the converted total —
   * that is the debt — so the difference goes somewhere rather than being left
   * to make the entry unbalanced, which `postJournalEntry` would refuse.
   */
  const credit = toBaseCents(bill.totalCents, rateMicro);
  const debited = postings.reduce(
    (sum, posting) => sum + posting.debitCents,
    0,
  );
  if (debited !== credit && postings.length > 0) {
    let biggest = 0;
    for (let i = 1; i < postings.length; i += 1) {
      if (
        (postings[i]?.debitCents ?? 0) > (postings[biggest]?.debitCents ?? 0)
      ) {
        biggest = i;
      }
    }
    const target = postings[biggest];
    if (target) target.debitCents += credit - debited;
  }

  /*
   * Everything above reads on its own connection, so it is done before the
   * transaction opens: a transaction holding a claimed row while it waits for
   * a second connection is a pool of ten deadlocking at ten requests.
   */
  return db.transaction(async (tx) => {
    if (!(await claim(tx))) return false;
    await postJournalEntry(
      orgId,
      `Bill ${bill.number ?? bill.id.slice(0, 8)}`,
      `bill:${bill.id}`,
      [...postings, { accountId: payable, creditCents: credit }],
      billDate,
      { tx, day: true },
    );
    return true;
  });
}

/**
 * One posting is an account and what the spending was for.
 *
 * A composite key rather than nested maps: this is only ever built and read
 * back a few lines apart, and the pipe cannot appear in a uuid.
 */
function postingKey(
  accountId: string,
  classId: string | null,
  locationId: string | null,
): string {
  return `${accountId}|${classId ?? ""}|${locationId ?? ""}`;
}

function readPostingKey(key: string): {
  accountId: string;
  classId: string | null;
  locationId: string | null;
} {
  const [accountId = "", classId = "", locationId = ""] = key.split("|");
  return {
    accountId,
    classId: classId || null,
    locationId: locationId || null,
  };
}

async function ownedBill(orgId: string, id: string) {
  if (!isUuid(id)) return null;
  const [row] = await db
    .select()
    .from(schema.bills)
    .where(
      and(
        eq(schema.bills.id, id),
        eq(schema.bills.organizationId, orgId),
        isNull(schema.bills.deletedAt),
      ),
    )
    .limit(1);
  return row ?? null;
}

/**
 * What has settled a bill, by any means.
 *
 * Money paid, and credits the supplier gave. A credit is not a payment — no
 * money moved and the bank statement will never show it — but it settles the
 * bill just as finally, and counting only the payments leaves a liability on
 * the balance sheet that will never be cleared and an aged-payables report
 * saying the business is behind on a bill it does not owe.
 *
 * One helper, because every caller that asks "how much is left" has to get the
 * same answer: the over-payment guard, the list, and the bill itself.
 */
export async function settledOn(
  billId: string,
  /** The caller's transaction, when it has just written one of these rows. */
  conn: DbTx | typeof db = db,
): Promise<number> {
  const [payments, credits] = await Promise.all([
    conn
      .select({ amountCents: schema.billPayments.amountCents })
      .from(schema.billPayments)
      .where(eq(schema.billPayments.billId, billId)),
    conn
      .select({ amountCents: schema.vendorCreditApplications.amountCents })
      .from(schema.vendorCreditApplications)
      .where(eq(schema.vendorCreditApplications.billId, billId)),
  ]);
  return [...payments, ...credits].reduce(
    (sum, row) => sum + row.amountCents,
    0,
  );
}

/**
 * What has settled a bill, read with the bill's row locked inside `tx`.
 *
 * Every writer that settles a bill — a payment, a matched statement line, a
 * bank payment, a supplier credit — asks this before it writes, so two of
 * them arriving together answer one after the other rather than both reading
 * the same balance and both paying it.
 */
export async function lockedSettlement(
  tx: DbTx,
  billId: string,
): Promise<{ settled: number; inFlight: number; status: string | null }> {
  const [row] = await tx
    .select({
      status: schema.bills.status,
      organizationId: schema.bills.organizationId,
    })
    .from(schema.bills)
    .where(eq(schema.bills.id, billId))
    .for("update");
  /*
   * And the bank payments to it that are on their way: written, not refused,
   * and not yet in the books. They are not settlement yet, but they will be
   * whatever happens to the bill meanwhile — the bank has the instruction —
   * so a writer deciding what is left, or whether the bill can be voided,
   * has to count them. Asked under the same lock the sending route takes, so
   * a payment and a void or a second payment answer one after the other.
   */
  const inFlight = !row
    ? 0
    : (
        await tx
          .select({ amountCents: schema.bankPayments.amountCents })
          .from(schema.bankPayments)
          .where(
            and(
              eq(schema.bankPayments.organizationId, row.organizationId),
              eq(schema.bankPayments.billId, billId),
              isNull(schema.bankPayments.entryId),
              notInArray(schema.bankPayments.status, ["failed", "cancelled"]),
            ),
          )
      ).reduce((sum, r) => sum + r.amountCents, 0);
  return {
    settled: await settledOn(billId, tx),
    inFlight,
    status: row?.status ?? null,
  };
}

/**
 * What the bills list can be asked for.
 *
 * It answered one thing — `status` — and returned every bill the business had
 * ever recorded, in one response, ordered by date. That is the same shape the
 * journal was in before it was paged, and it fails the same way: a business
 * five years in has thousands of them, and the screen renders the lot.
 *
 * Searching looks at the supplier's own reference and the note kept against
 * it, which is what somebody has in front of them when they go looking — a
 * piece of paper with the supplier's number on it.
 *
 * **Paging stays opt-in.** A caller that names no page still gets everything,
 * which is what `pageWindow` returning null means and what every existing
 * caller of this route expects.
 */
const BILLS: ListSpec = {
  search: [schema.bills.number, schema.bills.notes],
  sortable: {
    billDate: schema.bills.billDate,
    dueDate: schema.bills.dueDate,
    number: schema.bills.number,
    totalCents: schema.bills.totalCents,
    status: schema.bills.status,
  },
  defaultSort: { field: "billDate", order: "desc" },
};

export function registerPurchases(ctx: ModuleContext, proOnly: ProOnly) {
  /** Suppliers, which is the CRM's contacts seen from the buying side. */
  ctx.app.get(
    "/api/bills/vendors",
    requireSession(),
    requirePermission({ bookkeeping: ["read"] }),
    proOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const rows = await db
        .select({
          id: schema.contacts.id,
          name: schema.contacts.name,
          email: schema.contacts.email,
          companyId: schema.contacts.companyId,
        })
        .from(schema.contacts)
        .where(
          and(
            eq(schema.contacts.organizationId, orgId),
            eq(schema.contacts.kind, "supplier"),
          ),
        )
        .orderBy(schema.contacts.name);
      return c.json({ vendors: rows });
    },
  );

  ctx.app.get(
    "/api/bills",
    requireSession(),
    requirePermission({ bookkeeping: ["read"] }),
    proOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const status = c.req.query("status");
      const params = listParams(c.req.query());
      const vendorId = c.req.query("vendorId")?.trim();
      /**
       * Added up by the database, one row per bill.
       *
       * This used to read every bill, then every payment and every supplier
       * credit the business had ever recorded, and filter both lists again
       * for each bill — bills x payments, which is fine on a fixture of three
       * and six seconds at five years of trading. Grouped sub-selects rather
       * than joins onto the two tables, so a bill with two payments and two
       * credits does not fan out to four rows and count both sums twice.
       */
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

      const where = allConditions([
        eq(schema.bills.organizationId, orgId),
        isNull(schema.bills.deletedAt),
        status ? eq(schema.bills.status, status) : undefined,
        vendorId ? eq(schema.bills.vendorId, vendorId) : undefined,
        searchCondition(BILLS, params.q),
      ]);

      const listing = db
        .select({
          bill: schema.bills,
          paidCents: sql`coalesce(${paid.total}, 0)::bigint`.mapWith(
            centsFromDriver,
          ),
          creditedCents: sql`coalesce(${credited.total}, 0)::bigint`.mapWith(
            centsFromDriver,
          ),
        })
        .from(schema.bills)
        .leftJoin(paid, eq(paid.billId, schema.bills.id))
        .leftJoin(credited, eq(credited.billId, schema.bills.id))
        .where(where)
        .orderBy(...orderByWith(BILLS, params, schema.bills.id))
        .$dynamic();

      const window = pageWindow(params);
      const [rows, [counted]] = await Promise.all([
        window ? listing.limit(window.limit).offset(window.offset) : listing,
        db.select({ total: countExpression }).from(schema.bills).where(where),
      ]);

      return c.json({
        total: counted?.total ?? 0,
        ...(params.page === null ? {} : { page: params.page }),
        bills: rows.map((row) => {
          // A credit settles a bill as finally as money does.
          const settledCents = row.paidCents + row.creditedCents;
          return {
            ...row.bill,
            paidCents: row.paidCents,
            settledCents,
            balanceDue: billStatus(row.bill.totalCents, settledCents)
              .balanceDue,
          };
        }),
      });
    },
  );

  ctx.app.get(
    "/api/bills/:id",
    requireSession(),
    requirePermission({ bookkeeping: ["read"] }),
    proOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const bill = await ownedBill(orgId, c.req.param("id") ?? "");
      if (!bill) return c.json({ error: "not found" }, 404);
      const [lines, payments] = await Promise.all([
        db
          .select()
          .from(schema.billLines)
          .where(eq(schema.billLines.billId, bill.id))
          .orderBy(schema.billLines.sortOrder),
        db
          .select()
          .from(schema.billPayments)
          .where(eq(schema.billPayments.billId, bill.id)),
      ]);
      const paidCents = payments.reduce((sum, p) => sum + p.amountCents, 0);
      // Credits settle it too, and the balance has to say so.
      const settledCents = await settledOn(bill.id);
      return c.json({
        bill: {
          ...bill,
          paidCents,
          settledCents,
          balanceDue: billStatus(bill.totalCents, settledCents).balanceDue,
        },
        lines,
        payments,
      });
    },
  );

  ctx.app.post(
    "/api/bills",
    requireSession(),
    requirePermission({ bookkeeping: ["create"] }),
    proOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const body = await c.req.json();
      const read = readLines(body.lines);
      if ("error" in read) return c.json({ error: read.error }, 400);
      const { lines } = read;

      for (const line of lines) {
        // A new bill is new money, so an archived account is closed to it.
        if (
          line.accountId &&
          !(await ownedAccount(orgId, line.accountId, {}))
        ) {
          return c.json(
            {
              error:
                (await archivedRefusal(orgId, [line.accountId])) ??
                "That account is not one of yours.",
            },
            400,
          );
        }
        // Tags too: another business's class or location reached the ledger
        // lines as given, and its reports counted this bill.
        const tagging = await taggingFrom(orgId, line);
        if ("error" in tagging) return c.json({ error: tagging.error }, 400);
        // Read as reclaimable when it matched nothing, so a rate from another
        // business — or no rate at all — took tax off what this one owes.
        if (line.taxDefinitionId) {
          const [found] = !isUuid(line.taxDefinitionId)
            ? []
            : await db
                .select({ id: schema.taxDefinitions.id })
                .from(schema.taxDefinitions)
                .where(
                  and(
                    eq(schema.taxDefinitions.id, line.taxDefinitionId),
                    eq(schema.taxDefinitions.organizationId, orgId),
                  ),
                )
                .limit(1);
          if (!found) {
            return c.json({ error: "that tax rate does not exist" }, 400);
          }
        }
      }

      const currency = asText(body.currency, "currency").trim().toUpperCase();
      if (currency && !/^[A-Z]{3}$/.test(currency)) {
        return c.json({ error: "a three-letter currency code" }, 400);
      }

      const totals = billTotals(lines);
      // Each line fitting is not the bill fitting: the total has a column too.
      fits(totals.total, "lines");
      fits(totals.subtotal, "lines");
      /*
       * A bill's date is a day — the day it is booked under. Both halves were
       * instants: `new Date` for what arrived, and the moment of the request
       * when nothing did, which posts a purchase entered at seven in the evening
       * in New York into the next day, and at a month end into the next month.
       */
      const billDate =
        asDayOrNothing(body.billDate, "billDate") ??
        dayIn(new Date(), await timezoneFor(orgId));
      // Read for what it is: unread, `dueDate: "next month"` was a bill with
      // no due date, and `notes: {}` the words "[object Object]".
      const dueDate = asDayOrNothing(body.dueDate, "dueDate");

      // A named supplier has to be this organization's own contact, not an
      // id pointed at another business's book.
      const vendorId = asIdOrNothing(body.vendorId, "vendorId");
      if (vendorId && !(await ownedContact(orgId, vendorId))) {
        return c.json({ error: "no such supplier" }, 404);
      }

      const bill = await db.transaction(async (tx) => {
        const [created] = await tx
          .insert(schema.bills)
          .values({
            organizationId: orgId,
            vendorId,
            number: asTextOrNothing(body.number, "number"),
            currency: currency || (await baseCurrency(orgId)),
            billDate,
            dueDate,
            subtotalCents: totals.subtotal,
            taxCents: totals.tax,
            totalCents: totals.total,
            notes: asTextOrNothing(body.notes, "notes"),
            // Never from the body: the key names a file on disk, and a typed
            // one could name another business's. Only the upload route sets it.
            receiptFileKey: null,
            // Only against fields this business defined; anything else is
            // dropped rather than written onto the record for ever.
            customValues: await accountingValues(orgId, "bill", body.custom),
          })
          .returning();
        if (!created) throw new Error("bill insert returned no row");
        await tx.insert(schema.billLines).values(
          lines.map((line, i) => ({
            billId: created.id,
            description: line.description,
            quantityMilli: line.quantityMilli,
            unitPriceCents: line.unitPriceCents,
            accountId: line.accountId,
            taxDefinitionId: line.taxDefinitionId,
            taxRateBp: line.taxRateBp,
            taxRatePpm: line.taxRatePpm,
            classId: line.classId,
            locationId: line.locationId,
            sortOrder: i,
          })),
        );
        return created;
      });

      return c.json({ bill }, 201);
    },
  );

  /**
   * Approving a bill is what puts it in the books.
   *
   * A draft is somebody typing; an approved bill is a debt the business admits
   * to, which is the moment it belongs in Accounts Payable and in the expense
   * accounts. Nothing posts before that, so a mistyped draft costs nothing to
   * throw away.
   */
  ctx.app.post(
    "/api/bills/:id/approve",
    requireSession(),
    requirePermission({ bookkeeping: ["update"] }),
    proOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const bill = await ownedBill(orgId, c.req.param("id") ?? "");
      if (!bill) return c.json({ error: "not found" }, 404);
      if (bill.status !== "draft") {
        return c.json({ error: "this bill is already in the books" }, 409);
      }

      const lines = (await db
        .select()
        .from(schema.billLines)
        .where(eq(schema.billLines.billId, bill.id))) as StoredLine[];
      if (lines.length === 0) {
        return c.json({ error: "a bill needs at least one line" }, 400);
      }
      /*
       * Approval is the bill's first posting, so an account archived since
       * the draft was written is closed to it. A draft posts nothing, which
       * leaves it nothing to keep: a schedule's copy of last year's rent, or
       * a draft that sat while the chart was tidied, is refused by the name
       * of the account rather than posted somewhere the chart has hidden.
       */
      const closed = await archivedRefusal(
        orgId,
        lines.map((line) => line.accountId),
      );
      if (closed) return c.json({ error: closed }, 409);

      /**
       * What the currency was worth on the day of the bill.
       *
       * Refused rather than assumed when the business has never recorded a
       * rate: posting a foreign bill at 1:1 would put a plausible and wrong
       * number in the books, and nothing downstream would question it.
       */
      const rateMicro = await rateOn(orgId, bill.currency, bill.billDate);
      if (rateMicro === null) {
        return c.json(
          {
            error: `no exchange rate recorded for ${bill.currency} on or before that date`,
          },
          400,
        );
      }

      /*
       * The transition is the gate, not the check above it.
       *
       * Read as draft, then posted, then written on `id` alone: ten presses of
       * Approve arriving together all passed the check and all posted, so one
       * bill was ten debts in Accounts Payable. Claimed with `status = 'draft'`
       * in the posting's own transaction, so exactly one request posts and the
       * rest post nothing.
       */
      let updated: typeof schema.bills.$inferSelect | undefined;
      const posted = await postBill(
        orgId,
        bill,
        lines,
        bill.billDate,
        rateMicro,
        async (tx) => {
          [updated] = await tx
            .update(schema.bills)
            .set({ status: "open", rateMicro, updatedAt: new Date() })
            .where(
              and(
                eq(schema.bills.id, bill.id),
                eq(schema.bills.organizationId, orgId),
                eq(schema.bills.status, "draft"),
              ),
            )
            .returning();
          return Boolean(updated);
        },
      );
      if (!posted) {
        return c.json({ error: "this bill is already in the books" }, 409);
      }
      return c.json({ bill: updated });
    },
  );

  /**
   * Paying one, in full or in part.
   *
   * Dr Accounts Payable with what the supplier is no longer owed, Cr the
   * account the money left. Where tax is withheld, the supplier receives less
   * and the difference is credited to the tax account instead — the debt is
   * settled either way, which is why the debit is the full amount.
   */
  ctx.app.post(
    "/api/bills/:id/payments",
    requireSession(),
    requirePermission({ bookkeeping: ["create"] }),
    proOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const bill = await ownedBill(orgId, c.req.param("id") ?? "");
      if (!bill) return c.json({ error: "not found" }, 404);
      if (bill.status === "draft") {
        return c.json({ error: "approve the bill before paying it" }, 409);
      }
      if (bill.status === "void") {
        return c.json({ error: "this bill was voided" }, 409);
      }

      const body = await c.req.json();
      const amountCents = body.amountCents;
      const withheldCents = body.withheldCents ?? 0;
      if (!Number.isInteger(amountCents) || amountCents <= 0) {
        return c.json(
          { error: "amountCents must be a positive whole number of cents" },
          400,
        );
      }
      if (!Number.isInteger(withheldCents) || withheldCents < 0) {
        return c.json({ error: "withheldCents must be whole cents" }, 400);
      }
      fits(amountCents, "amountCents");
      if (withheldCents > amountCents) {
        return c.json(
          { error: "more cannot be withheld than is being paid" },
          400,
        );
      }
      /**
       * Paying more than is owed is a typo, not generosity. Left as an error
       * rather than capped: the business has to decide whether the extra was a
       * different bill or a wrong figure.
       */
      const paidAlready = await settledOn(bill.id);
      if (paidAlready + amountCents > bill.totalCents) {
        return c.json(
          {
            error: `this bill has ${bill.totalCents - paidAlready} cents left to pay`,
          },
          400,
        );
      }
      // A payment is a new posting: the money cannot leave an archived account.
      const paidThroughAccountId = asIdOrNothing(
        body.paidThroughAccountId,
        "paidThroughAccountId",
      );
      if (
        paidThroughAccountId &&
        !(await ownedAccount(orgId, paidThroughAccountId, {}))
      ) {
        return c.json(
          {
            error:
              (await archivedRefusal(orgId, [paidThroughAccountId])) ??
              "That account is not one of yours.",
          },
          400,
        );
      }
      const method = asTextOrNothing(body.method, "method");
      const reference = asTextOrNothing(body.reference, "reference");

      /*
       * `demandDate` rather than `new Date`, which said nothing and checked
       * nothing. It refuses the 30th of February through `app.onError` instead of
       * letting `new Date` roll it into the 2nd of March — and this is a field
       * that decides which period a figure lands in, so a day that rolls puts
       * money in a month nobody chose and passes every check after it.
       *
       * A moment, as it was: no screen posts this field today, so nothing is
       * typing a bare day into it. The day it gains a date picker it should become
       * `demandDay`.
       */
      const paidAt = body.paidAt ? demandDate(body.paidAt) : new Date();

      const [payable, cash, taxAccount] = await Promise.all([
        ensureAccount(orgId, CORE_ACCOUNTS.accountsPayable),
        paidThroughAccountId
          ? Promise.resolve(paidThroughAccountId)
          : // Through the bank unless it says cash: a bill is a supplier's
            // invoice, and very few are paid out of the till.
            moneyAccount(orgId, { method }),
        ensureAccount(orgId, CORE_ACCOUNTS.taxPayable),
      ]);

      /**
       * Two rates, and the difference between them.
       *
       * The liability was recorded at the rate on the day of the bill, so that
       * is the rate the debt is cleared at. The money actually left at today's
       * rate. The gap is neither a cost the business chose nor income it
       * earned — the rate moved — so it lands in its own account, and without
       * it the entry would simply not balance.
       */
      const paidRate =
        (await rateOn(orgId, bill.currency, paidAt)) ?? bill.rateMicro;
      /*
       * What is cleared depends on what was settled before, which is only
       * known under the bill's lock below, so the account a difference would
       * land in is found now for any bill not in the books' own currency: a
       * transaction asking the pool for a second connection deadlocks.
       */
      const exchange =
        bill.rateMicro !== RATE_SCALE || paidRate !== RATE_SCALE
          ? await exchangeAccount(orgId)
          : null;

      /**
       * The payment, the entry and the bill's status, in one commit.
       *
       * These were three. A payment dated inside a closed period is refused by
       * the ledger — correctly — but the payment row had already been written
       * and committed, so the money showed as paid on the bill, the supplier
       * showed as settled, and nothing came out of the bank account in the
       * books. The same gap in the other direction left a bill still saying
       * `open` with its payment posted. Money leaving the business and the
       * entry that records it live or die together.
       */
      /*
       * And the amount is checked again under the bill's lock, in the same
       * commit as the payment. The check above read on its own: ten payments
       * of the whole balance arriving together all passed it, and a bill of
       * £100 was paid £1,000 with the payable £900 below nothing.
       */
      const paid = await db.transaction(async (tx) => {
        const {
          settled,
          inFlight,
          status: now,
        } = await lockedSettlement(tx, bill.id);
        if (now === "void") return { voided: true } as const;
        // Counting a bank payment already sent to it: recorded by hand as
        // well, the bill was paid twice the day the bank's one landed.
        if (settled + inFlight + amountCents > bill.totalCents) {
          return {
            left: Math.max(bill.totalCents - settled - inFlight, 0),
          } as const;
        }
        const paidCents = settled + amountCents;
        const { status } = billStatus(bill.totalCents, paidCents);
        const { clearedCents, leftCents, withheldBaseCents, difference } =
          billPaymentAmounts(
            bill.rateMicro,
            settled,
            amountCents,
            withheldCents,
            paidRate,
          );
        const [made] = await tx
          .insert(schema.billPayments)
          .values({
            organizationId: orgId,
            billId: bill.id,
            amountCents,
            withheldCents,
            paidAt,
            method,
            reference,
            paidThroughAccountId,
          })
          .returning();
        if (!made) throw new Error("bill payment insert returned no row");

        await postJournalEntry(
          orgId,
          `Paid bill ${bill.number ?? bill.id.slice(0, 8)}`,
          `bill-payment:${made.id}`,
          [
            { accountId: payable, debitCents: clearedCents },
            { accountId: cash, creditCents: leftCents },
            ...(withheldBaseCents > 0
              ? [{ accountId: taxAccount, creditCents: withheldBaseCents }]
              : []),
            ...(exchange && difference !== 0
              ? [
                  difference > 0
                    ? { accountId: exchange, creditCents: difference }
                    : { accountId: exchange, debitCents: -difference },
                ]
              : []),
          ],
          paidAt,
          { tx, day: namesADay(body.paidAt) },
        );

        await tx
          .update(schema.bills)
          .set({ status, updatedAt: new Date() })
          .where(eq(schema.bills.id, bill.id));

        return { payment: made, status, paidCents } as const;
      });
      if ("voided" in paid) {
        return c.json({ error: "this bill was voided" }, 409);
      }
      if ("left" in paid) {
        return c.json(
          { error: `this bill has ${paid.left} cents left to pay` },
          400,
        );
      }

      return c.json(paid, 201);
    },
  );

  /**
   * Voiding one, which reverses whatever it put in the books.
   *
   * A bill that was never approved is only a draft, so there is nothing to
   * reverse and it is simply filed away.
   */
  ctx.app.post(
    "/api/bills/:id/void",
    requireSession(),
    requirePermission({ bookkeeping: ["delete"] }),
    proOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const bill = await ownedBill(orgId, c.req.param("id") ?? "");
      if (!bill) return c.json({ error: "not found" }, 404);
      if (bill.status === "void") return c.json({ bill });

      /*
       * Claimed under the bill's lock, then reversed by the one request that
       * claimed it.
       *
       * Checked and then written, two presses both reversed the bill's entry,
       * and a payment landing between the check and the write left a voided
       * bill with money against it. The lock is the one every settling writer
       * takes, so a payment either lands first and this refuses, or finds the
       * bill void.
       */
      const claimed = await db.transaction(async (tx) => {
        const { settled, inFlight } = await lockedSettlement(tx, bill.id);
        if (settled > 0) return { paid: true } as const;
        /*
         * And refused while a bank payment to it is on its way. Voided then,
         * the payable was reversed here, and the payment's posting debited it
         * again when the bank accepted — the supplier owed back money nobody
         * had overpaid. The money cannot be called back from here, so the
         * bill waits for the bank's answer: refused, and it can be voided;
         * accepted, and it is paid.
         */
        if (inFlight > 0) return { sending: true } as const;
        const [row] = await tx
          .update(schema.bills)
          .set({ status: "void", updatedAt: new Date() })
          .where(
            and(
              eq(schema.bills.id, bill.id),
              eq(schema.bills.organizationId, orgId),
              ne(schema.bills.status, "void"),
            ),
          )
          .returning();
        /*
         * Reversed in the claiming commit. Posted after it, a reversal the
         * ledger refused — the books closed through today — left a void bill
         * whose payable was still in the books, and every later press found
         * it void and reversed nothing. A draft's source has no entry, and an
         * entry already reversed is skipped, so this reverses only what is
         * still standing.
         */
        if (row) {
          await reverseJournalEntries(
            orgId,
            `bill:${bill.id}`,
            `Voided bill ${bill.number ?? bill.id.slice(0, 8)}`,
            undefined,
            { tx },
          );
        }
        return { row } as const;
      });
      if ("sending" in claimed) {
        return c.json(
          {
            error:
              "a bank payment to this bill is on its way — once the bank has refused it, the bill can be voided",
          },
          409,
        );
      }
      if ("paid" in claimed) {
        return c.json(
          // Said as what can be done. It used to say "undo the payment
          // first", and nothing anywhere undoes a bill payment; a supplier
          // credit can be taken back off, so that is the one named.
          {
            error:
              "money has settled this bill — a supplier credit can be taken off it, but a paid bill is not voided",
          },
          409,
        );
      }
      // Somebody else voided it first; theirs is the reversal in the books.
      if (!claimed.row) return c.json({ bill: { ...bill, status: "void" } });
      return c.json({ bill: claimed.row });
    },
  );

  /**
   * The paper behind a bill — the scan of what the supplier actually sent.
   *
   * The Free half has the same idea for a transaction, in its own
   * `receipts.ts`, but `bills` is a Pro-only table, so a bill's receipt is
   * handled here, beside the rest of what this file already does to `bills`,
   * rather than in the Free file that cannot see the table it would need to
   * query. `FOLDER`, `packKey` and `unpackKey` come from
   * `@sentrello/module-sdk` so the files land in the same place and the
   * stored key means the same thing everywhere it appears.
   */
  ctx.app.post(
    "/api/bills/:id/receipt",
    requireSession(),
    requirePermission({ bookkeeping: ["update"] }),
    proOnly,
    /*
     * Counted on the way in. `storeAttachment` refuses a file over the limit,
     * but only once `formData()` has read every byte of it into memory — so
     * a phone video picked by mistake was held whole before being turned
     * away.
     */
    uploadBodyLimit(),
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const id = c.req.param("id") ?? "";
      if (!(await ownedBill(orgId, id))) {
        return c.json({ error: "not found" }, 404);
      }

      const form = await c.req.formData().catch(() => null);
      const file = form?.get("file");
      if (!(file instanceof File)) {
        return c.json({ error: "Choose a file to upload." }, 400);
      }

      try {
        const stored = await storeAttachment(orgId, file, FOLDER);
        await db
          .update(schema.bills)
          .set({
            receiptFileKey: packKey(stored.path, stored.name),
            updatedAt: new Date(),
          })
          .where(
            and(
              eq(schema.bills.id, id),
              eq(schema.bills.organizationId, orgId),
            ),
          );
        return c.json(
          { receipt: { name: stored.name, size: stored.size } },
          201,
        );
      } catch (err) {
        if (err instanceof AttachmentError) {
          return c.json({ error: err.message }, 400);
        }
        throw err;
      }
    },
  );

  ctx.app.get(
    "/api/bills/:id/receipt",
    requireSession(),
    // Read, not update: whoever may see the books may see what is behind a
    // figure in them. The check is on the record, because the file has no
    // owner of its own.
    requirePermission({ bookkeeping: ["read"] }),
    proOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const bill = await ownedBill(orgId, c.req.param("id") ?? "");
      if (!bill?.receiptFileKey) return c.json({ error: "not found" }, 404);

      const { path, name } = unpackKey(bill.receiptFileKey);
      const file = attachmentFile(path, FOLDER);
      if (!file || !(await file.exists())) {
        return c.json({ error: "not found" }, 404);
      }
      return new Response(file, { headers: attachmentHeaders(name) });
    },
  );

  ctx.app.delete(
    "/api/bills/:id/receipt",
    requireSession(),
    requirePermission({ bookkeeping: ["update"] }),
    proOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const id = c.req.param("id") ?? "";
      const bill = await ownedBill(orgId, id);
      if (!bill) return c.json({ error: "not found" }, 404);
      // The row forgets the file; the file itself stays on disk — see the
      // same note in receipts.ts. Nothing about a wrong figure is worth
      // destroying evidence over.
      await db
        .update(schema.bills)
        .set({ receiptFileKey: null, updatedAt: new Date() })
        .where(
          and(eq(schema.bills.id, id), eq(schema.bills.organizationId, orgId)),
        );
      return c.json({ detached: true });
    },
  );
}
