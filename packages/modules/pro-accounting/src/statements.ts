import {
  activeOrganizationId,
  requirePermission,
  requireSession,
} from "@sentrello/auth/hono";
import {
  and,
  asc,
  db,
  desc,
  eq,
  gte,
  inArray,
  isNull,
  lt,
  lte,
  schema,
} from "@sentrello/db";
import { baseCurrency } from "@sentrello/db/currency";
import { dayIn, dayOf } from "@sentrello/db/day";
import { businessIdentity, buyerFor, moneyLocale } from "@sentrello/db/portal";
import { demandDate, timezoneFor } from "@sentrello/db/timezone";
import type { ModuleContext, RouteContext } from "@sentrello/module-sdk";
import { calendarDay } from "@sentrello/module-sdk";
import {
  dateLocale,
  registrationNumbers,
} from "@sentrello/module-sdk/money-locale";

/**
 * A customer's account over a period.
 *
 * The document a business sends when somebody asks "what do we owe you" —
 * every invoice raised and every payment received, in date order, ending in
 * one figure. It is not a report: a report is for the business, and this is
 * for the customer, which is why it carries the business's identity and reads
 * as a document rather than a table of numbers.
 *
 * Built from the invoices and payments rather than from the ledger, and that
 * is deliberate: the ledger is the truth about the business's books, but a
 * customer's account is the truth about the documents they were sent. If those
 * two ever disagreed, the customer should be shown what they were actually
 * asked for.
 */

export interface StatementRow {
  date: Date;
  kind: "invoice" | "credit_note" | "payment";
  reference: string;
  description: string;
  /** What it added to the balance. Payments and credits are negative. */
  amountCents: number;
  /** The running balance after this line. */
  balanceCents: number;
}

export interface Statement {
  contact: { id: string; name: string; email: string | null };
  from: Date;
  to: Date;
  currency: string;
  openingCents: number;
  rows: StatementRow[];
  closingCents: number;
  /** How much of the closing balance is past its due date. */
  overdueCents: number;
}

/**
 * A running account, in the order things actually happened.
 *
 * Sorted by date rather than by document number, because a payment received in
 * March against an invoice raised in January belongs in March — a statement
 * sorted by invoice number reads as though the money arrived before the bill.
 */
export function buildStatement(input: {
  contact: Statement["contact"];
  from: Date;
  to: Date;
  currency: string;
  invoices: {
    number: string;
    kind: string;
    issueDate: Date;
    dueDate: Date | null;
    totalCents: number;
  }[];
  payments: { receivedAt: Date; amountCents: number; invoiceNumber: string }[];
  openingCents: number;
  now?: Date;
  /** The business's timezone: overdue is a question about days, not instants. */
  zone?: string | null;
}): Statement {
  const now = input.now ?? new Date();
  const today = dayIn(now, input.zone ?? null);

  const entries: StatementRow[] = [
    ...input.invoices.map((invoice) => ({
      date: invoice.issueDate,
      kind: (invoice.kind === "credit_note" ? "credit_note" : "invoice") as
        | "invoice"
        | "credit_note",
      reference: invoice.number,
      description:
        invoice.kind === "credit_note"
          ? `Credit note ${invoice.number}`
          : `Invoice ${invoice.number}`,
      // A credit note reduces what is owed, so it carries a negative sign on a
      // statement even though it is stored as a positive amount.
      amountCents:
        invoice.kind === "credit_note"
          ? -invoice.totalCents
          : invoice.totalCents,
      balanceCents: 0,
    })),
    ...input.payments.map((payment) => ({
      date: payment.receivedAt,
      kind: "payment" as const,
      reference: payment.invoiceNumber,
      description: `Payment received, ${payment.invoiceNumber}`,
      amountCents: -payment.amountCents,
      balanceCents: 0,
    })),
  ].sort((a, b) => a.date.getTime() - b.date.getTime());

  let running = input.openingCents;
  for (const entry of entries) {
    running += entry.amountCents;
    entry.balanceCents = running;
  }

  /**
   * What of the closing balance is actually late.
   *
   * Worked out from the invoices rather than the running total: a balance is
   * only overdue to the extent the documents behind it have passed their
   * dates, and a customer who paid last month's bill late but this month's on
   * time owes nothing overdue.
   */
  const overdueCents = input.invoices
    .filter(
      (invoice) =>
        invoice.kind !== "credit_note" &&
        invoice.dueDate !== null &&
        // Past its day, the same rule the invoice list and the customer's own
        // copy read. Against the instant, a statement printed on the 29th
        // called an invoice due on the 29th overdue.
        dayOf(invoice.dueDate).getTime() < today.getTime(),
    )
    .reduce((sum, invoice) => sum + invoice.totalCents, 0);

  return {
    contact: input.contact,
    from: input.from,
    to: input.to,
    currency: input.currency,
    openingCents: input.openingCents,
    rows: entries,
    closingCents: running,
    overdueCents: Math.min(Math.max(0, overdueCents), Math.max(0, running)),
  };
}

const esc = (s: string) =>
  s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");

/**
 * A figure written the way the business sending the statement writes them.
 *
 * `en-US` for everybody wrote a European number the American way — Germany
 * reads `1.279,97 €` — and showed a Canadian business's own customers the
 * `CA$` form you use when you are not in Canada. The seller's convention,
 * from the country on their settings screen, the same as the invoices this
 * statement lists.
 */
const money = (cents: number, currency: string, locale = "en-US") =>
  new Intl.NumberFormat(locale, { style: "currency", currency }).format(
    cents / 100,
  );

// The invoices' own rule: a statement in "8 Sept 2026" beside invoices in
// "Dec 7, 2026" was one business writing its dates two ways.
const day = (value: Date, locale: string) =>
  calendarDay(value, dateLocale(locale), {
    day: "numeric",
    month: "short",
    year: "numeric",
  });

/**
 * The statement as a page.
 *
 * Same plain, script-free HTML as the shared invoice, for the same reason:
 * this is opened by somebody outside the business, often from an email client's
 * own browser, and a total that needs JavaScript is a total that sometimes
 * does not appear.
 */
export function statementPage(
  statement: Statement,
  business: {
    name: string;
    address?: string | null;
    countryCode?: string | null;
    taxId?: string | null;
    taxIdLabel?: string | null;
    qstNumber?: string | null;
  },
  /**
   * The customer's company and its address, as an invoice prints them.
   *
   * A statement named the contact and nothing else, so the document a
   * customer's accounts department reconciles against was addressed to a
   * person while every invoice on it was addressed to the company.
   */
  buyer?: { company: string | null; address: string | null } | null,
): string {
  const locale = moneyLocale(business.countryCode);
  const addressed = [buyer?.company, ...(buyer?.address ?? "").split("\n")]
    .map((l) => l?.trim())
    .filter((l): l is string => Boolean(l))
    .map((l) => `<br>${esc(l)}`)
    .join("");
  const rows = statement.rows
    .map(
      (row) => `<tr>
      <td>${day(row.date, locale)}</td>
      <td>${esc(row.description)}</td>
      <td class="num">${row.amountCents >= 0 ? money(row.amountCents, statement.currency, locale) : ""}</td>
      <td class="num">${row.amountCents < 0 ? money(-row.amountCents, statement.currency, locale) : ""}</td>
      <td class="num">${money(row.balanceCents, statement.currency, locale)}</td>
    </tr>`,
    )
    .join("");

  return `<!doctype html><html lang="en"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Statement for ${esc(statement.contact.name)}</title><style>
:root{color-scheme:light dark}
body{font-family:system-ui,sans-serif;max-width:48rem;margin:3rem auto;padding:0 1.25rem;line-height:1.5}
h1{font-size:1.35rem;margin-bottom:.15rem}
table{width:100%;border-collapse:collapse;margin-top:1.5rem;font-size:.95rem}
th,td{text-align:left;padding:.45rem .35rem;border-bottom:1px solid rgba(128,128,128,.3)}
.num{text-align:right;font-variant-numeric:tabular-nums}
.muted{opacity:.7;font-size:.9rem}
tfoot td{font-weight:600;border-top:1px solid rgba(128,128,128,.5)}
footer{margin-top:3rem;font-size:.85rem;opacity:.7}
</style></head><body>
<h1>Statement of account</h1>
<p class="muted">${day(statement.from, locale)} to ${day(statement.to, locale)}</p>
<p class="muted">For ${esc(statement.contact.name)}${addressed}</p>

<table>
  <thead><tr><th>Date</th><th>Detail</th><th class="num">Charged</th><th class="num">Paid</th><th class="num">Balance</th></tr></thead>
  <tbody>
    <tr><td>${day(statement.from, locale)}</td><td class="muted">Balance brought forward</td><td></td><td></td><td class="num">${money(statement.openingCents, statement.currency, locale)}</td></tr>
    ${rows}
  </tbody>
  <tfoot>
    <tr><td colspan="4">Balance owing</td><td class="num">${money(statement.closingCents, statement.currency, locale)}</td></tr>
  </tfoot>
</table>

${
  statement.overdueCents > 0
    ? `<p class="muted">${money(statement.overdueCents, statement.currency, locale)} of this is past its due date.</p>`
    : ""
}

<footer>
  <strong>${esc(business.name)}</strong>
  ${business.address ? `<br>${esc(business.address)}` : ""}
  ${registrationNumbers(business)
    .map((n) => `<br>${esc(n.label)}: ${esc(n.value)}`)
    .join("")}
</footer>
</body></html>`;
}

/**
 * Everything before the window, as one figure to open the statement with.
 *
 * **Strictly before, on both halves.** This used to take documents dated up
 * to and including `from`, while the window below takes everything from
 * `from` onwards — so an invoice issued at that exact instant was in the
 * opening balance and in the rows, and the customer was asked for it twice.
 * Nobody would see it until they chose a boundary that lands on a real
 * document's date, which is exactly what a quarter-end statement does.
 *
 * The payments are counted against every invoice of this customer's, not
 * only the ones the opening balance is made of: a payment can arrive against
 * a document raised after it only in the sense of a prepayment, and one that
 * arrived before the window reduces what was owed at the window's start
 * whichever invoice it names.
 */
async function openingBalance(
  orgId: string,
  contactId: string,
  from: Date,
  /** The statement's one currency; another's documents are another statement. */
  currency: string,
): Promise<number> {
  const earlier = await db
    .select({
      kind: schema.invoices.kind,
      totalCents: schema.invoices.totalCents,
    })
    .from(schema.invoices)
    .where(
      and(
        eq(schema.invoices.organizationId, orgId),
        eq(schema.invoices.contactId, contactId),
        isNull(schema.invoices.deletedAt),
        inArray(schema.invoices.status, ["open", "partial", "paid"]),
        eq(schema.invoices.currency, currency),
        lt(schema.invoices.issueDate, from),
      ),
    );

  const paid = await db
    .select({ amountCents: schema.payments.amountCents })
    .from(schema.payments)
    .innerJoin(
      schema.invoices,
      eq(schema.invoices.id, schema.payments.invoiceId),
    )
    .where(
      and(
        eq(schema.invoices.organizationId, orgId),
        eq(schema.invoices.contactId, contactId),
        isNull(schema.invoices.deletedAt),
        eq(schema.invoices.currency, currency),
        lt(schema.payments.receivedAt, from),
      ),
    );

  return (
    earlier.reduce(
      (sum, row) =>
        sum + (row.kind === "credit_note" ? -row.totalCents : row.totalCents),
      0,
    ) - paid.reduce((sum, row) => sum + row.amountCents, 0)
  );
}

export function registerStatements(ctx: ModuleContext) {
  ctx.app.get(
    "/api/invoicing/statements/:contactId",
    requireSession(),
    requirePermission({ invoicing: ["read"] }),
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const contactId = c.req.param("contactId") ?? "";

      const [contact] = await db
        .select({
          id: schema.contacts.id,
          name: schema.contacts.name,
          email: schema.contacts.email,
        })
        .from(schema.contacts)
        .where(
          and(
            eq(schema.contacts.id, contactId),
            eq(schema.contacts.organizationId, orgId),
          ),
        )
        .limit(1);
      if (!contact) return c.json({ error: "not found" }, 404);

      /** Ninety days, which is the window somebody asking usually means. */
      // Refused when unreadable: `new Date("soon")` is an Invalid Date, and
      // the window built from it was nobody's.
      const to = c.req.query("to") ? demandDate(c.req.query("to")) : new Date();
      const from = c.req.query("from")
        ? demandDate(c.req.query("from"))
        : new Date(to.getTime() - 90 * 24 * 60 * 60 * 1000);

      /*
       * One currency per statement.
       *
       * Every document of the customer's went into one running balance, so a
       * customer billed 100.00 in dollars and 200.00 in euros was asked for
       * 300.00 of whichever currency the first invoice in the window happened
       * to be in. Asked for by `?currency=`, or the customer's latest
       * invoice's when nothing says, which is the money they are dealt in.
       */
      const [latest] = await db
        .select({ currency: schema.invoices.currency })
        .from(schema.invoices)
        .where(
          and(
            eq(schema.invoices.organizationId, orgId),
            eq(schema.invoices.contactId, contactId),
            isNull(schema.invoices.deletedAt),
            inArray(schema.invoices.status, ["open", "partial", "paid"]),
          ),
        )
        .orderBy(desc(schema.invoices.issueDate))
        .limit(1);
      const currency =
        c.req.query("currency")?.trim().toUpperCase().slice(0, 3) ||
        latest?.currency ||
        (await baseCurrency(orgId));

      const invoices = await db
        .select()
        .from(schema.invoices)
        .where(
          and(
            eq(schema.invoices.organizationId, orgId),
            eq(schema.invoices.contactId, contactId),
            isNull(schema.invoices.deletedAt),
            // Drafts are not on a statement: nobody has been asked for them.
            // Void ones are not either: they were withdrawn.
            inArray(schema.invoices.status, ["open", "partial", "paid"]),
            eq(schema.invoices.currency, currency),
            gte(schema.invoices.issueDate, from),
            lte(schema.invoices.issueDate, to),
          ),
        )
        .orderBy(asc(schema.invoices.issueDate));

      /**
       * Every payment this customer made inside the window.
       *
       * Joined to their invoices rather than looked for among the ones the
       * window happens to contain. Last quarter's invoice paid this quarter
       * is the commonest shape a statement has, and that payment used to be
       * on neither side of the document — not in the opening balance, because
       * it arrived after it, and not in the rows, because its invoice was
       * raised before them. It vanished, and the customer was handed a
       * statement asking for money they had already sent.
       */
      const payments = await db
        .select({
          invoiceNumber: schema.invoices.number,
          amountCents: schema.payments.amountCents,
          receivedAt: schema.payments.receivedAt,
        })
        .from(schema.payments)
        .innerJoin(
          schema.invoices,
          eq(schema.invoices.id, schema.payments.invoiceId),
        )
        .where(
          and(
            eq(schema.invoices.organizationId, orgId),
            eq(schema.invoices.contactId, contactId),
            isNull(schema.invoices.deletedAt),
            eq(schema.invoices.currency, currency),
            gte(schema.payments.receivedAt, from),
            lte(schema.payments.receivedAt, to),
          ),
        );

      const statement = buildStatement({
        contact,
        from,
        to,
        zone: await timezoneFor(orgId),
        // The business's own money for a customer with nothing in it, not
        // the dollar — a customer statement that opens on "$0.00" at a
        // business that has never invoiced in dollars.
        currency,
        invoices: invoices.map((row) => ({
          number: row.number,
          kind: row.kind,
          issueDate: row.issueDate,
          dueDate: row.dueDate,
          totalCents: row.totalCents,
        })),
        payments,
        openingCents: await openingBalance(orgId, contactId, from, currency),
      });

      if (c.req.query("format") === "html") {
        return c.html(
          statementPage(
            statement,
            await businessIdentity(orgId),
            await buyerFor(orgId, contactId),
          ),
        );
      }
      return c.json({ statement });
    },
  );
}
