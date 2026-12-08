import { clientIp } from "@sentrello/auth";
import {
  activeOrganizationId,
  mayAccess,
  requirePermission,
  requireSession,
} from "@sentrello/auth/hono";
import { at, db, isUuid, schema, sql } from "@sentrello/db";
import { baseUrl } from "@sentrello/db/base-url";
import { MOVED, UNUSABLE_CLAIM, versionClaim } from "@sentrello/db/concurrency";
import { creditFor } from "@sentrello/db/credit";
import {
  baseCurrency,
  clearedInBase,
  RATE_SCALE,
  rateOn,
  toBaseCents,
} from "@sentrello/db/currency";
import {
  creditBalanceFor,
  holdCreditBalance,
  recordCreditMovement,
} from "@sentrello/db/customer-credit";
import { dayIn, dayOf } from "@sentrello/db/day";
import {
  convertQuoteToInstalments,
  convertQuoteToInvoice,
  holdInvoice,
  InvoiceMoved,
  invoiceDefaultsFor,
  unmoved,
} from "@sentrello/db/documents";
import {
  CORE_ACCOUNTS,
  ensureAccount,
  exchangeAccount,
  type LedgerTx,
  moneyAccount,
  ownedContact,
  postInvoiceIssued,
  postJournalEntry,
} from "@sentrello/db/ledger";
import {
  earlyPaymentTerms,
  invoiceState,
  invoiceStatus,
  lineTotals,
  MoneyError,
  sumCents,
} from "@sentrello/db/money";
import { nextDocumentNumber } from "@sentrello/db/numbering";
import { canTakeCards } from "@sentrello/db/payments";
import {
  businessIdentity,
  buyerFor,
  contactByPortalToken,
  deadLinkPage,
  ensurePortalToken,
  moneyLocale,
  printedAddress,
} from "@sentrello/db/portal";
import {
  asFlag,
  asTextOrNothing,
  asWholeNumber,
  asWholeNumberOrNothing,
  fits,
} from "@sentrello/db/request-values";
import { bandsAsPrinted } from "@sentrello/db/tax-places";
import { asText } from "@sentrello/db/text-columns";
import { dayFrom, demandDay, timezoneFor } from "@sentrello/db/timezone";
import { emailAdapter, mailConfigured, NO_MAIL_SERVER } from "@sentrello/email";
import {
  invoiceEmail,
  portalLinkEmail,
  quoteEmail,
  receiptEmail,
} from "@sentrello/email/templates";
import {
  callerKey,
  customerThemeFor,
  defineModule,
  publicBodyLimit,
  rateLimit,
  routeRegistered,
} from "@sentrello/module-sdk";
import { and, eq, inArray, isNotNull, isNull, notInArray } from "drizzle-orm";
import {
  customerBalance,
  registerInvoicingAccountSection,
} from "./account-section";
import { registerBillingRules, registerCatalogue } from "./catalogue";
import { registerConsolidate } from "./consolidate";
import { registerDistanceSelling } from "./distance-selling";
import {
  creditedAgainst,
  type IncomingLine,
  parseDiscount,
  parseEarlyPayment,
  prepareDocument,
  quotesGross,
  readLines,
  shareToken,
  taxesOnLines,
  unsavedOnAnEdit,
  writeTaxBands,
} from "./documents";
import { registerEInvoice } from "./einvoice-route";
import { registerTransport } from "./einvoice-transport";
import {
  ExemptionError,
  ensureExemptDefinition,
  exemptionForInvoice,
  exemptLines,
  registerExemptions,
} from "./exemptions";
import { registerLifecycle } from "./lifecycle";
import { registerLists } from "./lists";
import { registerOssReturn } from "./oss-return";
import { registerPeppol } from "./peppol-route";
import { registerInvoicingPersonalData } from "./personal-data";
import { portalPage } from "./portal";
import { registerShare } from "./share";
import { storecove } from "./storecove";
import { registerInvoiceSearch, registerInvoicingSummary } from "./summary";
import { registerDocumentTags, tagsFor } from "./tags";
import {
  ownedTemplateId,
  registerTemplates,
  templateChoice,
} from "./templates";
import { registerUsFiling } from "./us-filing";
import { registerUsNexus } from "./us-nexus";
import { registerUsRates } from "./us-rates";

/**
 * Tells the customer their payment landed.
 *
 * A payment that produces silence leaves someone wondering whether it went
 * through, which is the moment they email to ask. Never allowed to fail the
 * payment: the money is recorded either way.
 */
async function sendReceipt(
  orgId: string,
  invoice: {
    id: string;
    number: string;
    currency: string;
    contactId: string | null;
  },
  amountCents: number,
  balanceCents: number,
): Promise<void> {
  try {
    if (!invoice.contactId) return;
    const [contact] = await db
      .select()
      .from(schema.contacts)
      // Org-filtered: a receipt must never mail another business's contact,
      // however the id got onto the invoice.
      .where(
        and(
          eq(schema.contacts.id, invoice.contactId),
          eq(schema.contacts.organizationId, orgId),
        ),
      )
      .limit(1);
    if (!contact?.email) return;

    const token = await ensurePortalToken(contact);
    const base = baseUrl();
    const business = await businessIdentity(orgId);

    await emailAdapter().send({
      to: contact.email,
      ...receiptEmail({
        number: invoice.number,
        amountCents,
        currency: invoice.currency,
        balanceCents,
        businessName: business.name,
        business,
        portalUrl: `${base}/portal/${token}`,
        // Same token, same recipient, same email — already theirs to have.
        accountUrl: `${base}/account/${token}`,
      }),
    });
  } catch (err) {
    console.error("[invoicing] sending the receipt failed", err);
  }
}

/** Generous for a customer reading their own bill, hostile to a flood. */
const PORTAL_LIMIT = 30;
const PORTAL_WINDOW_MS = 60_000;

/**
 * Issuing an invoice is an accounting event: Dr AR / Cr Income + Tax.
 *
 * Its own function because it happens twice — when an invoice is raised
 * outright, and when a draft is issued later. Two copies of a journal entry is
 * two chances for the books to disagree with the document.
 *
 * The discount never gets its own line. It has already come off the subtotal,
 * and posting it separately would record revenue the business never earned and
 * then contra it, which reads as a refund on every report that counts them.
 */
/**
 * The invoice in the books.
 *
 * `postIssuedInvoice` does the work, in `@sentrello/db/ledger`, because three
 * other places raise an invoice too — the recurring job for a repeat, the same
 * job for a subscription, and a booking that charges. They had already drifted
 * apart on currency once.
 */
async function postIssued(
  orgId: string,
  invoice: { id: string; number: string; rateMicro?: number },
  amounts: {
    subtotalCents: number;
    discountCents: number;
    taxCents: number;
    totalCents: number;
  },
  /**
   * The date the entry belongs to, which is the invoice's own issue date.
   *
   * This argument was missing, and the create route is where most invoices are
   * raised — it already accepted a back-dated `issueDate` for a business
   * loading its catalogue, and then posted every one of those entries with
   * today's date. So the document said June and the ledger said today, and
   * every report that groups by month — the income chart, the profit and loss,
   * the tax summary — collapsed a whole year of trading into whichever month
   * the loading happened in.
   */
  postedAt?: Date,
  /** The transaction the invoice row was written in, so the two commit as one. */
  /** `day`: `postedAt` is the issue day, not a moment. */
  options?: { tx?: LedgerTx; day?: boolean },
): Promise<void> {
  await postInvoiceIssued(
    orgId,
    { ...invoice, ...amounts },
    undefined,
    postedAt,
    options,
  );
}

/**
 * Whether a quote's price still stands on the business's today.
 *
 * "Valid until" was printed on the quote and read by nothing a customer could
 * reach, so last spring's link accepted last spring's price in the autumn and
 * raised an invoice, posted to the books, at a figure the business had let
 * lapse. The day itself is included: valid until the 31st means the 31st.
 * Found 10 October 2026.
 */
function stillStanding(validUntil: Date | null, zone: string | null): boolean {
  if (!validUntil) return true;
  return dayOf(validUntil).getTime() >= dayIn(new Date(), zone).getTime();
}

/** The row a write was guarded on changed under it; nothing was written. */
class LostTheRow extends Error {}
/** A quote that may go to the customer: not yet answered. */
const SENDABLE_QUOTE = ["draft", "sent"];

export default defineModule({
  id: "invoicing",
  register(ctx) {
    /*
     * The customer's own portal, which needs no account and had no bound.
     *
     * Accepting a quote is a few bytes. The server's ceiling is sized for
     * reading an archive back in behind a session, and everything between the
     * two was a gap anybody holding a portal link could stand in.
     */
    ctx.app.use("/portal/*", publicBodyLimit());

    registerInvoicingPersonalData(ctx);
    registerInvoiceSearch(ctx);
    registerEInvoice(ctx);
    /*
     * The access points this build can talk to, and the screens for
     * connecting one. Registered rather than switched on, so a module can
     * add another — a country's own network, or a second aggregator —
     * without invoicing knowing about it.
     */
    registerTransport(storecove);
    registerPeppol(ctx);
    registerDistanceSelling(ctx);
    registerOssReturn(ctx);
    registerUsNexus(ctx);
    registerUsRates(ctx);
    registerUsFiling(ctx);
    registerExemptions(ctx);
    // Credit is money the business owes the customer: a contact holding some
    // is not deleted, and a merge carries it across. The merge used to leave
    // it on the folded-in record, where no balance would ever count it again.
    ctx.registerContactLink?.({
      id: "credits",
      table: schema.customerCredits,
      contact: schema.customerCredits.contactId,
      organization: schema.customerCredits.organizationId,
      one: "store credit",
      many: "store credits",
      onDelete: "block",
    });
    // The evidence a sale to them was tax-free. Deleting the company left the
    // certificate naming nobody, which is the record an auditor asks for.
    ctx.registerContactLink?.({
      id: "exemption-certificates",
      of: "company",
      table: schema.exemptionCertificates,
      contact: schema.exemptionCertificates.companyId,
      organization: schema.exemptionCertificates.organizationId,
      one: "tax exemption certificate",
      onDelete: "block",
    });
    ctx.registerNav({
      id: "invoicing",
      label: "Invoices",
      order: 20,
      group: "Money",
      icon: "receipt",
      requires: { invoicing: ["read"] },
    });
    ctx.registerNav({
      id: "quotes",
      label: "Quotes",
      order: 19,
      group: "Sales",
      icon: "file-text",
      requires: { invoicing: ["read"] },
    });
    /*
     * No "recurring" entry here. Billing the same customer the same thing
     * every month has its routes, its screen and the door onto them all in
     * the `pro-accounting` package — a nav entry's module is what tells the
     * browser which bundle draws the screen, so the offer lives with the thing
     * offered.
     */
    /*
     * Its own page, for the same reason the VAT return has one: knowing
     * where you stand against a state's threshold, and what a period's
     * filing figures are, is a deliberate act with money on it — not a
     * panel to hunt for.
     */
    ctx.registerNav({
      id: "invoicing-oss",
      label: "EU OSS return",
      order: 20.6,
      group: "Money",
      icon: "landmark",
      requires: { invoicing: ["read"] },
    });
    ctx.registerNav({
      id: "invoicing-us-tax",
      label: "US sales tax",
      order: 20.5,
      group: "Money",
      icon: "landmark",
      requires: { invoicing: ["read"] },
    });
    ctx.registerNav({
      id: "invoicing-settings",
      label: "Invoice settings",
      order: 21,
      group: "Money",
      icon: "settings",
      // Read to see them; changing one is guarded on the route itself.
      requires: { invoicing: ["read"] },
    });
    for (const p of ["read", "create", "update", "delete", "send"]) {
      ctx.registerPermission(`invoicing:${p}`);
    }

    registerCatalogue(ctx);
    registerBillingRules(ctx);
    registerLifecycle(ctx);
    registerLists(ctx);
    registerConsolidate(ctx);
    registerDocumentTags(ctx);
    registerShare(ctx);
    registerTemplates(ctx);
    registerInvoicingSummary(ctx);
    registerInvoicingAccountSection(ctx);

    ctx.app.post(
      "/api/invoices",
      requireSession(),
      requirePermission({ invoicing: ["create"] }),
      async (c) => {
        const orgId = activeOrganizationId(c.get("session"));
        const body = (await c.req.json().catch(() => ({}))) as Record<
          string,
          unknown
        >;
        const { contactId } = body as { contactId?: string };
        const currency = asTextOrNothing(body.currency, "currency");
        const dueDate = asTextOrNothing(body.dueDate, "dueDate");

        // A customer may be left off a draft, but a named one has to be this
        // business's — an unverified id here becomes a read of, and an email
        // to, another organisation's contact further down the line.
        if (contactId && !(await ownedContact(orgId, contactId))) {
          return c.json({ error: "no such customer" }, 404);
        }

        /**
         * Everything worked out before anything is written, so a malformed
         * line is the client's mistake rather than a half-written invoice.
         * Say which line and what is wrong with it, not 500.
         */
        /**
         * What this currency was worth today, fixed onto the document.
         *
         * Refused rather than guessed when the business has never recorded a
         * rate for it: posting at 1:1 puts a plausible and wrong figure in the
         * books, and nothing downstream would question it. The same refusal
         * the purchase side makes.
         */
        /*
         * And the default is this business's own currency, not the dollar.
         *
         * `?? "USD"` meant a caller that said nothing got an American
         * invoice. On a GBP or EUR instance that is a document in a foreign
         * currency, so the refusal below fired and the business could not
         * raise an invoice at all — correctly refusing to guess a rate for a
         * currency nobody had chosen. Three of our four markets, turned away
         * by a fallback. Found 2026-09-27.
         */
        const documentCurrency = currency || (await baseCurrency(orgId));

        const rateMicro = await rateOn(orgId, documentCurrency, new Date());
        if (rateMicro === null) {
          return c.json(
            {
              error: `no exchange rate recorded for ${documentCurrency} — record one under Money, in Tax and currency, first`,
            },
            400,
          );
        }

        /**
         * Whether the prices on these lines already contain the tax.
         *
         * The business's setting at the moment the document is raised, copied
         * onto it below. A UK business that quotes £120 inc. VAT types 120,
         * and 120 is what the invoice asks for.
         */
        const pricesIncludeTax = await quotesGross(orgId);

        let prepared: Awaited<ReturnType<typeof prepareDocument>>;
        let early: ReturnType<typeof parseEarlyPayment>;
        try {
          prepared = await prepareDocument(
            orgId,
            (body.lines ?? []) as IncomingLine[],
            parseDiscount(body),
            pricesIncludeTax,
          );
          early = parseEarlyPayment(body);
        } catch (err) {
          if (err instanceof MoneyError) {
            return c.json({ error: err.message }, 400);
          }
          throw err;
        }

        /**
         * A draft is not an accounting event.
         *
         * An invoice can be drafted, corrected and only then sent, which is how
         * people actually work — and posting a journal entry for something
         * nobody has seen puts revenue in the books that may never be earned.
         * `status` decides: a draft writes nothing to the ledger, and issuing
         * it later does.
         */
        const asDraft = body.status === "draft";

        /**
         * The day the work was billed, when it was not today.
         *
         * A business adopting Sentrello in June has invoices from January to
         * put in, and without this every one of them lands dated today —
         * which throws out the profit and loss, the tax summary and every
         * report that groups by month. The books are supposed to say when
         * something happened.
         *
         * A future date is refused. An invoice dated next month is a document
         * that does not exist yet, and it would sit outside every aging bucket
         * while quietly counting as income.
         */
        // The 30th of February is unreadable too, however plainly it reads:
        // `new Date` rolls it to the 2nd of March, and the issue date is the
        // month this sale is booked into.
        const issued = body.issueDate
          ? dayFrom(asText(body.issueDate, "issueDate"))
          : null;
        if (body.issueDate && !issued) {
          return c.json({ error: "unreadable issue date" }, 400);
        }
        // A day, read the way the edit reads it. A bare `new Date` took
        // `["500"]` as the first of January in the year 500.
        const due = dueDate ? dayFrom(dueDate) : null;
        if (dueDate && !due) {
          return c.json({ error: "unreadable due date" }, 400);
        }
        /*
         * Days, and the business's own — the same question the issue route
         * asks, asked the same way.
         *
         * This allowed anything up to a day ahead, which is what you write when
         * a date is midnight and the clock is UTC and you are trying not to
         * refuse today. With the business's day there is nothing to tolerate:
         * today is today at any hour, and tomorrow is refused.
         */
        const today = dayIn(new Date(), await timezoneFor(orgId));
        if (issued && dayOf(issued).getTime() > today.getTime()) {
          return c.json(
            { error: "an invoice cannot be issued in the future" },
            400,
          );
        }

        /**
         * An exempt sale, if the customer's certificate says so.
         *
         * Validated against the issue date — the day of the sale is the day
         * the auditor asks about — and refused out loud when the certificate
         * has expired or been revoked, because silently charging no tax under
         * a dead certificate is the mistake that costs the business the tax
         * plus penalties, years later. When it holds, every line is charged
         * at Exempt whatever the browser put on it, and the invoice records
         * which certificate excused it.
         */
        let exemptionCertificateId: string | null = null;
        try {
          exemptionCertificateId = await exemptionForInvoice(
            orgId,
            contactId,
            body.exemptionCertificateId,
            // A day, like `issued` itself: the certificate's expiry is compared
            // with the day of the sale, and `new Date()` here made every sale
            // land after midnight on its own issue date.
            issued ?? dayIn(new Date(), await timezoneFor(orgId)),
          );
        } catch (err) {
          if (err instanceof ExemptionError) {
            return c.json({ error: err.message }, 422);
          }
          throw err;
        }
        if (exemptionCertificateId) {
          try {
            prepared = await prepareDocument(
              orgId,
              exemptLines(
                (body.lines ?? []) as IncomingLine[],
                await ensureExemptDefinition(orgId),
              ),
              parseDiscount(body),
              pricesIncludeTax,
            );
          } catch (err) {
            if (err instanceof MoneyError) {
              return c.json({ error: err.message }, 400);
            }
            throw err;
          }
        }

        // Read outside the transaction: two settings every invoice inherits
        // when the form left them alone.
        const fromSettings = await invoiceDefaultsFor(orgId);
        // And this one: read inside, after the counter is taken, it wanted a
        // second pool connection while holding the first.
        const templateId = await ownedTemplateId(orgId, body.templateId);

        const discount = parseDiscount(body);
        const invoice = await db.transaction(async (tx) => {
          const [inv] = await tx
            .insert(schema.invoices)
            .values({
              organizationId: orgId,
              contactId,
              // The same one the rate above was fixed against, never the raw
              // request value: those two disagreeing is a document priced in
              // one currency and converted from another.
              currency: documentCurrency,
              /*
               * Always set, never left to the column's `defaultNow()`.
               *
               * An issue date is a day: it is printed on the document and it
               * decides which period the journal entry lands in. Defaulted in
               * the database it was the instant the row was written, so an
               * invoice raised at nine in the evening in New York was dated the
               * first of the next month in UTC — a sale booked into a month the
               * business had not traded in.
               */
              issueDate: issued ?? today,
              // Defaulted rather than left null: overdue chasing skips an
              // invoice with no due date, so one created without a date is
              // money the business is never reminded to ask for.
              dueDate: due ?? fromSettings.dueDate,
              number: await nextDocumentNumber(tx, orgId, "invoice"),
              status: asDraft ? "draft" : "open",
              notes: asText(body.notes, "notes").trim() || null,
              // Nothing typed falls back to the business's own terms, which is
              // what `defaultPaymentTerms` says it is for and never was.
              paymentTerms:
                asText(body.paymentTerms, "paymentTerms").trim() ||
                fromSettings.paymentTerms,
              // BT-10 on the e-invoice: the customer's PO or reference, or a
              // German public body's Leitweg-ID.
              buyerReference:
                asText(body.buyerReference, "buyerReference").trim() || null,
              templateId,
              discountType: discount?.type ?? null,
              discountValue: discount?.value ?? 0,
              discountCents: prepared.discountCents,
              pricesIncludeTax,
              rateMicro,
              earlyDiscountType: early.type,
              earlyDiscountValue: early.value,
              earlyDiscountDays: early.days,
              exemptionCertificateId,
              subtotalCents: prepared.subtotalCents,
              taxCents: prepared.taxCents,
              totalCents: prepared.totalCents,
            })
            .returning();
          if (!inv) throw new Error("invoice insert returned no row");

          await tx
            .insert(schema.invoiceLines)
            .values(prepared.lines.map((l) => ({ invoiceId: inv.id, ...l })));
          await writeTaxBands(tx, orgId, "invoice", inv.id, prepared.bands);
          /*
           * Raised and posted in one commit.
           *
           * Posted after the commit, an invoice created with a back-dated
           * issue date inside a closed period was written as `open` and then
           * refused by the ledger — leaving a debt on every report with no
           * entry behind it, and a 500 that says nothing about the invoice
           * that now exists.
           */
          if (!asDraft) {
            await postIssued(orgId, inv, prepared, issued ?? undefined, {
              tx,
              day: true,
            });
          }
          return inv;
        });

        return c.json({ invoice }, 201);
      },
    );

    // Record a payment (full or partial): posts Dr Cash / Cr AR and recomputes
    // the invoice status from the ledger-backed payment total.
    ctx.app.post(
      "/api/invoices/:id/payments",
      requireSession(),
      requirePermission({ invoicing: ["update"] }),
      async (c) => {
        const orgId = activeOrganizationId(c.get("session"));
        const invoiceId = c.req.param("id");
        /*
         * Each read and checked before anything is written. These came out of
         * the body by destructuring, under names no sweep knew to look at, so
         * `{}` for a method was handed to the insert and chose the Cash
         * account on the way, and `{}` for the discount was a quiet no.
         */
        const body = (await c.req.json().catch(() => ({}))) as Record<
          string,
          unknown
        >;
        const amountCents = body.amountCents;
        const method = asTextOrNothing(body.method, "method");
        const gatewayRef = asTextOrNothing(body.gatewayRef, "gatewayRef");
        const receivedAt = asTextOrNothing(body.receivedAt, "receivedAt");
        const applyEarlyDiscount = asFlag(
          body.applyEarlyDiscount,
          "applyEarlyDiscount",
          false,
        );
        /**
         * When the money actually arrived, which is not always today.
         *
         * A cheque that cleared on Friday and is entered on Monday belongs to
         * Friday, in the ledger as much as on the invoice — otherwise a
         * period's figures depend on when somebody got to their desk.
         */
        // Text or nothing: `new Date(["500"])` is the year 500, a payment
        // received fifteen centuries before the invoice was raised.
        const received = !receivedAt ? new Date() : new Date(receivedAt);
        if (Number.isNaN(received.getTime())) {
          return c.json({ error: "unreadable date" }, 400);
        }
        if (
          typeof amountCents !== "number" ||
          !Number.isInteger(amountCents) ||
          amountCents <= 0
        ) {
          return c.json(
            { error: "amountCents must be a positive integer" },
            400,
          );
        }
        fits(amountCents, "amountCents");

        const [invoice] = await db
          .select()
          .from(schema.invoices)
          .where(
            and(
              eq(schema.invoices.id, invoiceId),
              eq(schema.invoices.organizationId, orgId),
            ),
          )
          .limit(1);
        if (!invoice) return c.json({ error: "not found" }, 404);

        /**
         * A draft is not a debt and a void is not one any more.
         *
         * Neither carries a balance — `invoiceState` says so, and every screen
         * that reads it agrees — but this route worked the balance out
         * longhand from `totalCents` and so accepted money against both. A
         * payment against a draft cleared a receivable the books never carried
         * and left the document reading `paid` without the sale ever being
         * posted; a payment against a void cleared one that had already been
         * reversed. Both put the receivable account below zero, quietly,
         * with the invoice looking settled.
         */
        if (invoice.status === "draft" || invoice.status === "void") {
          return c.json(
            {
              error:
                invoice.status === "draft"
                  ? "this invoice is still a draft — issue it before recording a payment"
                  : "this invoice is void; nothing is owed on it",
            },
            409,
          );
        }
        // Nor a credit note: it is money the business owes, and a payment
        // here posted Dr Cash / Cr Receivable — the customer charged again on
        // the document that gave them money back.
        if (invoice.kind === "credit_note") {
          return c.json(
            { error: "a credit note is not paid; nothing is owed on it" },
            409,
          );
        }

        /**
         * What is already settled, read before this payment joins the total —
         * the only way to tell whether *this* payment is the one that goes
         * over, rather than discovering it after the row already exists.
         */
        const before = await db
          .select({ amountCents: schema.payments.amountCents })
          .from(schema.payments)
          .where(
            and(
              eq(schema.payments.invoiceId, invoiceId),
              eq(schema.payments.organizationId, orgId),
            ),
          );
        const paidBeforeCents = before.reduce((s, p) => s + p.amountCents, 0);
        const creditedBeforeCents =
          (await creditedAgainst(orgId, [invoiceId])).get(invoiceId) ?? 0;

        /**
         * Taking the early-payment offer, if there is one and it still stands.
         *
         * Refused rather than ignored when the window has closed. Silently
         * charging the full amount would settle the invoice for less than it
         * asks and leave the difference outstanding for ever, which is the one
         * outcome nobody would notice until an aging report showed a debt that
         * is not real.
         */
        const terms = earlyPaymentTerms(
          {
            type: invoice.earlyDiscountType,
            value: invoice.earlyDiscountValue,
            days: invoice.earlyDiscountDays,
            issueDate: invoice.issueDate,
            totalCents: invoice.totalCents,
          },
          received,
          await timezoneFor(orgId),
        );
        const takingIt = applyEarlyDiscount;
        if (takingIt && !terms.deadline) {
          return c.json(
            { error: "this invoice offers no early-payment discount" },
            400,
          );
        }
        if (takingIt && !terms.open) {
          return c.json({ error: "the early-payment window has closed" }, 400);
        }
        // Already taken once. A second application would forgive the saving
        // twice and settle an invoice that is still owed money.
        if (takingIt && invoice.earlyDiscountTakenCents > 0) {
          return c.json(
            { error: "the early-payment discount is already applied" },
            400,
          );
        }

        /**
         * What is still owed, after anything given up for paying early.
         *
         * The saving is not a payment — no money arrived — so it cannot go in
         * the payments table. It reduces what the invoice asks for, which is
         * what "paid in full, less 2% for paying early" actually means.
         *
         * Credit notes count beside the payments: a customer who paid the
         * uncredited remainder owes nothing, and a status that only counted
         * the money would keep chasing them for the part that was credited.
         */
        const forgiven = takingIt
          ? terms.savingCents
          : invoice.earlyDiscountTakenCents;
        const creditedCents = creditedBeforeCents;
        const owedBeforeCents = Math.max(
          0,
          invoice.totalCents - forgiven - paidBeforeCents - creditedCents,
        );

        /**
         * More than is owed. The business decides what that means — see
         * `overpaymentPolicy` on `invoicingSettings` — but what it never
         * means is receivable quietly going negative, which is what happened
         * here before either behaviour existed.
         */
        let appliedCents = amountCents;
        let overCents = 0;
        if (amountCents > owedBeforeCents) {
          const [invSettings] = await db
            .select({
              overpaymentPolicy: schema.invoicingSettings.overpaymentPolicy,
            })
            .from(schema.invoicingSettings)
            .where(eq(schema.invoicingSettings.organizationId, orgId))
            .limit(1);
          const policy = invSettings?.overpaymentPolicy ?? "refuse";
          if (policy !== "credit") {
            return c.json(
              {
                error: `amountCents (${amountCents}) exceeds what is owed (${owedBeforeCents} cents). Reduce it, or switch to holding overpayments as credit under Invoice settings.`,
              },
              400,
            );
          }
          if (!invoice.contactId) {
            return c.json(
              {
                error:
                  "this invoice has no customer to hold a credit for — reduce the amount, or add a customer to the invoice first",
              },
              400,
            );
          }
          appliedCents = owedBeforeCents;
          overCents = amountCents - appliedCents;
        }

        const paidCents = paidBeforeCents + appliedCents;
        const { status, balanceDue } = invoiceStatus(
          invoice.totalCents - forgiven,
          paidCents,
          creditedCents,
        );

        /*
         * Every account this entry needs, before the transaction opens.
         *
         * Creating one is a write of its own on its own connection, and it
         * would sit behind the locks the transaction below is about to take.
         */
        // Where the money is: cash for cash, in transit for a card, the bank
        // for a transfer or a cheque. It was Cash whatever the method said.
        const [cash, ar] = await Promise.all([
          moneyAccount(orgId, {
            method,
          }),
          ensureAccount(orgId, CORE_ACCOUNTS.accountsReceivable),
        ]);
        /**
         * Cash for what arrived, and the saving where a saving belongs.
         *
         * Receivable is credited with the whole of what the customer owed,
         * because that debt is settled and has to leave the balance sheet. The
         * part that never arrived is a sales discount — a contra-revenue
         * account, so a business can see what it gave away rather than only a
         * smaller income figure it cannot explain.
         */
        /**
         * Two rates, and the gap between them.
         *
         * Receivable was recorded at the rate the day the invoice was raised,
         * so it has to clear at that rate or the debt never fully leaves the
         * balance sheet. The cash that actually arrived is worth what it is
         * worth *today*. When the rate has moved between those two days the
         * two figures differ, and the difference is neither income the
         * business earned nor a cost it chose — it is currency.
         *
         * It goes to the same exchange account the purchase side uses. The
         * sales side had no answer to this at all until now, which meant cash
         * was recorded at a rate it was never received at; the purchase side
         * has done it properly since multi-currency shipped, and two halves of
         * one ledger answering the same question differently is how a business
         * ends up unable to explain its own bank balance.
         */
        const issuedRate = invoice.rateMicro ?? RATE_SCALE;
        const paidRate =
          (await rateOn(orgId, invoice.currency, received)) ?? issuedRate;
        /**
         * Receivable clears by what was actually applied to it, not by the
         * full cash received — an overpayment held as credit never touched
         * this invoice's debt, so it must not appear to clear it.
         *
         * And by the step this payment adds to everything settled so far,
         * not by its own conversion: parts converted one by one need not add
         * up to the total converted once, and a paid invoice kept a cent on
         * Receivables. See `clearedInBase`. The figures it starts from are
         * checked again under the invoice's lock below.
         */
        const settledBeforeCents =
          paidBeforeCents +
          creditedBeforeCents +
          invoice.earlyDiscountTakenCents;
        const clearedCents = clearedInBase(
          issuedRate,
          settledBeforeCents,
          appliedCents,
        );
        const cashCents = toBaseCents(amountCents, paidRate);
        /**
         * The FX gain or loss is computed off what today's rate makes the
         * *applied* portion worth, not the whole cash amount — the
         * overpaid portion was never valued at the invoice's issued rate to
         * begin with, so there is no drift to record for it. The credit
         * liability below takes whatever is left of `cashCents`, which keeps
         * the entry balanced by construction rather than by a second
         * rounding argument.
         */
        const appliedCashCents = toBaseCents(appliedCents, paidRate);
        const drift = appliedCashCents - clearedCents;
        const overCentsBase = cashCents - appliedCashCents;

        const postings = [
          { accountId: cash, debitCents: cashCents },
          { accountId: ar, creditCents: clearedCents },
          ...(drift !== 0
            ? [
                drift > 0
                  ? // Worth more than the debt: a gain, credited.
                    {
                      accountId: await exchangeAccount(orgId),
                      creditCents: drift,
                    }
                  : // Worth less: a loss, debited.
                    {
                      accountId: await exchangeAccount(orgId),
                      debitCents: -drift,
                    },
              ]
            : []),
          // The overpaid portion: cash the business now holds against this
          // customer's next invoice, not income — a liability until it is
          // spent. See `overpaymentPolicy` above and `customerCredits`.
          ...(overCentsBase !== 0
            ? [
                {
                  accountId: await ensureAccount(
                    orgId,
                    CORE_ACCOUNTS.customerCredits,
                  ),
                  creditCents: overCentsBase,
                },
              ]
            : []),
        ];
        if (takingIt && terms.savingCents > 0) {
          const discounts = await ensureAccount(
            orgId,
            CORE_ACCOUNTS.salesDiscounts,
          );
          // The next step along: the saving settles the invoice after the
          // payment beside it does.
          const savedCents = clearedInBase(
            issuedRate,
            settledBeforeCents + appliedCents,
            terms.savingCents,
          );
          postings.push({
            accountId: discounts,
            debitCents: savedCents,
          });
          postings.push({ accountId: ar, creditCents: savedCents });
        }
        /*
         * The payment, the status it produces, the entry and the subsidiary
         * ledger behind it — one event, one commit.
         *
         * The row and the status used to be written first and the entry
         * posted afterwards. `postJournalEntry` refuses a date inside a closed
         * period, and `receivedAt` is a date somebody types: a cheque entered
         * against a closed month left the payment recorded and the invoice
         * reading `paid` with nothing in the books at all. The credit row
         * belongs in the same commit for the same reason — a crash between
         * them leaves the books owing money to nobody in particular, or a
         * customer holding credit the books never heard of.
         */
        const payment = await db
          .transaction(async (tx) => {
            // Everything above was decided on a read; it holds only if nothing
            // moved since. See `holdInvoice`.
            if (
              !unmoved(
                await holdInvoice(tx, orgId, invoiceId),
                invoice,
                paidBeforeCents,
                creditedBeforeCents,
              )
            ) {
              throw new InvoiceMoved();
            }
            const [row] = await tx
              .insert(schema.payments)
              .values({
                organizationId: orgId,
                invoiceId,
                // Only what actually settles this invoice — the excess is
                // recorded separately, as credit, never as a payment against a
                // debt that no longer exists once this clears it.
                amountCents: appliedCents,
                method: method ?? "manual",
                gatewayRef,
                receivedAt: received,
              })
              .returning();
            if (!row) throw new Error("payment insert returned no row");

            await tx
              .update(schema.invoices)
              .set(
                takingIt
                  ? {
                      status,
                      earlyDiscountTakenCents: terms.savingCents,
                      updatedAt: new Date(),
                    }
                  : { status, updatedAt: new Date() },
              )
              .where(eq(schema.invoices.id, invoiceId));

            await postJournalEntry(
              orgId,
              takingIt
                ? `Payment for ${invoice.number}, less early-payment discount`
                : `Payment for ${invoice.number}`,
              `payment:${row.id}`,
              postings,
              received,
              // A bare date typed into the form is a day; the payment belongs
              // to it wherever the business is, not to the evening before.
              {
                tx,
                day:
                  receivedAt !== null &&
                  /^\d{4}-\d{2}-\d{2}$/.test(receivedAt.trim()),
              },
            );
            if (overCentsBase !== 0 && invoice.contactId) {
              await recordCreditMovement(
                {
                  organizationId: orgId,
                  contactId: invoice.contactId,
                  cents: overCentsBase,
                  paymentId: row.id,
                  invoiceId: invoice.id,
                  reason: `Overpayment on invoice ${invoice.number}`,
                },
                { tx },
              );
            }
            return row;
          })
          .catch((err: unknown) => {
            if (err instanceof InvoiceMoved) return null;
            throw err;
          });
        if (!payment) return c.json({ error: MOVED }, 409);

        await sendReceipt(orgId, invoice, amountCents, balanceDue);

        return c.json(
          { payment, status, balanceDue, creditGrantedCents: overCents },
          201,
        );
      },
    );

    /**
     * Spending a customer's held credit against a later invoice.
     *
     * Offered, not automatic: applying it is a click a business makes, not
     * something that happens to an invoice the moment it is raised. A
     * business may want to ask the customer first, or hold the credit for a
     * different invoice entirely — automatic application takes that choice
     * away the moment the credit exists.
     *
     * Applies as much as covers the balance or empties the credit, whichever
     * is less — no partial-amount form, the way a "paid in full" shortcut
     * already works on the payments box.
     */
    ctx.app.post(
      "/api/invoices/:id/apply-credit",
      requireSession(),
      requirePermission({ invoicing: ["update"] }),
      async (c) => {
        const orgId = activeOrganizationId(c.get("session"));
        const invoiceId = c.req.param("id");
        const [invoice] = await db
          .select()
          .from(schema.invoices)
          .where(
            and(
              eq(schema.invoices.id, invoiceId),
              eq(schema.invoices.organizationId, orgId),
            ),
          )
          .limit(1);
        if (!invoice) return c.json({ error: "not found" }, 404);
        if (!invoice.contactId) {
          return c.json(
            { error: "this invoice has no customer to hold credit for" },
            400,
          );
        }
        /*
         * The payments route's refusal, for the same reasons: a draft is not
         * in the books and a void has been reversed out of them, so neither
         * has a receivable for the credit to clear. Worked out from the total,
         * the balance below said otherwise and spent the customer's credit on
         * an invoice nobody owes. A credit note owes the customer, not them us.
         */
        if (
          invoice.status === "draft" ||
          invoice.status === "void" ||
          invoice.kind === "credit_note"
        ) {
          return c.json(
            {
              error:
                invoice.kind === "credit_note"
                  ? "credit cannot be applied to a credit note"
                  : invoice.status === "draft"
                    ? "this invoice is still a draft — issue it before applying credit"
                    : "this invoice is void; nothing is owed on it",
            },
            409,
          );
        }

        /*
         * Known limit: credit is tracked in the organization's base currency
         * (see `@sentrello/db/customer-credit`); applying it against an
         * invoice raised in a different currency would need a second FX
         * decision on top of the one already made when the credit was
         * granted, so it is refused here rather than guessed at. Upgrade
         * path: convert at today's rate if a business asks for this.
         */
        const base = await baseCurrency(orgId);
        if (invoice.currency !== base) {
          return c.json(
            {
              error: `credit is held in ${base} and cannot be applied to an invoice in ${invoice.currency}`,
            },
            400,
          );
        }

        const paid = await db
          .select({ amountCents: schema.payments.amountCents })
          .from(schema.payments)
          .where(
            and(
              eq(schema.payments.invoiceId, invoiceId),
              eq(schema.payments.organizationId, orgId),
            ),
          );
        const paidCents = paid.reduce((s, p) => s + p.amountCents, 0);
        const creditedCents =
          (await creditedAgainst(orgId, [invoiceId])).get(invoiceId) ?? 0;
        const owed = Math.max(
          0,
          invoice.totalCents -
            invoice.earlyDiscountTakenCents -
            paidCents -
            creditedCents,
        );
        if (owed <= 0) {
          return c.json({ error: "nothing is owed on this invoice" }, 400);
        }

        const available = await creditBalanceFor(orgId, invoice.contactId);
        if (available <= 0) {
          return c.json(
            { error: "this customer has no credit available" },
            400,
          );
        }

        const applied = Math.min(available, owed);
        const { status, balanceDue } = invoiceStatus(
          invoice.totalCents - invoice.earlyDiscountTakenCents,
          paidCents + applied,
          creditedCents,
        );

        // Before the transaction: creating an account is a write of its own,
        // on its own connection, and it would sit behind the locks this
        // transaction is about to take.
        const [ar, liability] = await Promise.all([
          ensureAccount(orgId, CORE_ACCOUNTS.accountsReceivable),
          ensureAccount(orgId, CORE_ACCOUNTS.customerCredits),
        ]);

        /*
         * Four writes that are one event, so they commit as one.
         *
         * Spending a credit is a payment recorded, the credit drawn down, the
         * invoice's status recomputed and the entry that moves a liability
         * into a settled receivable. Any of those alone is a business whose
         * credit ledger and whose books disagree — and the disagreement is
         * money, so nothing notices until somebody asks for theirs back.
         */
        const payment = await db
          .transaction(async (tx) => {
            // The invoice and the customer's credit, both as they were read.
            // Ten presses spent one credit ten times; see `holdInvoice` and
            // `holdCreditBalance`.
            if (
              !unmoved(
                await holdInvoice(tx, orgId, invoiceId),
                invoice,
                paidCents,
                creditedCents,
              ) ||
              (await holdCreditBalance(
                tx,
                orgId,
                invoice.contactId as string,
              )) !== available
            ) {
              throw new InvoiceMoved();
            }
            const [row] = await tx
              .insert(schema.payments)
              .values({
                organizationId: orgId,
                invoiceId,
                amountCents: applied,
                method: "credit",
                receivedAt: new Date(),
              })
              .returning();
            if (!row) throw new Error("payment insert returned no row");

            await recordCreditMovement(
              {
                organizationId: orgId,
                contactId: invoice.contactId as string,
                cents: -applied,
                paymentId: row.id,
                invoiceId: invoice.id,
                reason: `Applied to invoice ${invoice.number}`,
              },
              { tx },
            );

            await tx
              .update(schema.invoices)
              .set({ status, updatedAt: new Date() })
              .where(eq(schema.invoices.id, invoiceId));

            // No cash moves and no FX applies: this reclassifies a liability the
            // business already owed the customer into a receivable it no longer
            // owes them for — one balanced entry, nothing new comes in.
            await postJournalEntry(
              orgId,
              `Credit applied to ${invoice.number}`,
              `payment:${row.id}`,
              [
                { accountId: liability, debitCents: applied },
                { accountId: ar, creditCents: applied },
              ],
              row.receivedAt,
              { tx },
            );
            return row;
          })
          .catch((err: unknown) => {
            if (err instanceof InvoiceMoved) return null;
            throw err;
          });
        if (!payment) return c.json({ error: MOVED }, 409);

        return c.json({ payment, status, balanceDue, appliedCents: applied });
      },
    );

    ctx.app.post(
      "/api/quotes/:id/send",
      requireSession(),
      requirePermission({ invoicing: ["send"] }),
      async (c) => {
        const orgId = activeOrganizationId(c.get("session"));
        const [quote] = await db
          .select()
          .from(schema.quotes)
          .where(
            and(
              eq(schema.quotes.id, c.req.param("id")),
              eq(schema.quotes.organizationId, orgId),
            ),
          )
          .limit(1);
        if (!quote) return c.json({ error: "not found" }, 404);
        /*
         * Only a quote still on offer. Sending an accepted or converted one
         * put it back to "sent": it left the Accepted list, the customer got
         * it again for work already invoiced, and their page offered it as
         * open. The screen only offers Send on a draft; the route now agrees.
         */
        if (
          !SENDABLE_QUOTE.includes(quote.status) ||
          quote.convertedInvoiceId
        ) {
          return c.json(
            { error: `this quote is ${quote.status}, so it is not sent again` },
            409,
          );
        }
        // Same refusal as the invoice: a quote flipped to "sent" through a
        // no-op mailer is a quote the customer was never shown.
        if (!mailConfigured()) {
          return c.json(
            {
              error: NO_MAIL_SERVER,
            },
            400,
          );
        }
        if (!quote.contactId) {
          return c.json({ error: "this quote has no customer" }, 400);
        }

        const [contact] = await db
          .select()
          .from(schema.contacts)
          // Org-filtered even though the write path now checks: a row written
          // before that check must not mail another business's customer.
          .where(
            and(
              eq(schema.contacts.id, quote.contactId),
              eq(schema.contacts.organizationId, orgId),
            ),
          )
          .limit(1);
        if (!contact?.email) {
          return c.json({ error: "that customer has no email address" }, 400);
        }

        const token = await ensurePortalToken(contact);
        const base = baseUrl();
        const [org] = await db
          .select({ name: schema.organizations.name })
          .from(schema.organizations)
          .where(eq(schema.organizations.id, orgId))
          .limit(1);

        try {
          await emailAdapter().send({
            to: contact.email,
            ...quoteEmail({
              number: quote.number,
              totalCents: quote.totalCents,
              currency: quote.currency,
              businessName: org?.name,
              business: await businessIdentity(orgId),
              portalUrl: `${base}/portal/${token}`,
            }),
          });
        } catch (err) {
          console.error("[invoicing] sending the quote failed", err);
          return c.json({ error: "could not send it" }, 502);
        }

        /*
         * Only now: a quote the customer can see is one that actually went.
         *
         * And its own page goes up with it. The email's link opens the
         * customer's page, which lists the quote by number and total and has
         * the Accept button; the lines are on the quote's own page, which
         * answered nobody, so "Read and accept this quote" had nothing to
         * read. And the business's screen, which reads `published`, said "No
         * link sent" of a quote it had just emailed, with nothing to print.
         */
        const [updated] = await db
          .update(schema.quotes)
          .set({
            status: "sent",
            shareToken: quote.shareToken ?? shareToken(),
            published: true,
            updatedAt: new Date(),
          })
          .where(
            and(
              eq(schema.quotes.id, quote.id),
              // Accepted while the mail was going: the answer stands.
              inArray(schema.quotes.status, SENDABLE_QUOTE),
            ),
          )
          .returning();

        await db.insert(schema.activities).values({
          organizationId: orgId,
          contactId: contact.id,
          type: "note",
          body: `Sent quote ${quote.number} to ${contact.email}`,
          occurredAt: new Date(),
        });

        return c.json({ quote: updated, sent: true, to: contact.email });
      },
    );

    ctx.app.post(
      "/api/quotes",
      requireSession(),
      requirePermission({ invoicing: ["create"] }),
      async (c) => {
        const orgId = activeOrganizationId(c.get("session"));
        const body = (await c.req.json().catch(() => ({}))) as Record<
          string,
          unknown
        >;
        const { contactId } = body as { contactId?: string };
        const currency = asTextOrNothing(body.currency, "currency");
        const validUntil = asTextOrNothing(body.validUntil, "validUntil");

        // Same rule as an invoice: a named customer has to be one of ours.
        if (contactId && !(await ownedContact(orgId, contactId))) {
          return c.json({ error: "no such customer" }, 404);
        }

        /*
         * And the same answer to "which money is this".
         *
         * The column defaults to USD, and this route passed `currency`
         * straight through — so a quote raised on a GBP or EUR instance was
         * written in dollars, priced in dollars on the copy the customer
         * read, and refused at the moment somebody pressed Convert, because
         * no dollar rate had ever been recorded. The invoice beside it was
         * fixed on 2026-09-27 and this one was not.
         *
         * Refused here rather than at conversion, for the same reason the
         * invoice refuses: a quote that cannot become an invoice is a
         * promise the business cannot keep, and finding that out after the
         * customer has agreed to it is the worst moment to find it out.
         */
        const documentCurrency = currency || (await baseCurrency(orgId));
        if ((await rateOn(orgId, documentCurrency, new Date())) === null) {
          return c.json(
            {
              error: `no exchange rate recorded for ${documentCurrency} — record one under Money, in Tax and currency, first`,
            },
            400,
          );
        }

        // The same path an invoice takes. A quote is the same document before
        // it is owed, and two sets of arithmetic is two answers.
        const pricesIncludeTax = await quotesGross(orgId);
        let prepared: Awaited<ReturnType<typeof prepareDocument>>;
        try {
          prepared = await prepareDocument(
            orgId,
            (body.lines ?? []) as IncomingLine[],
            parseDiscount(body),
            pricesIncludeTax,
          );
        } catch (err) {
          if (err instanceof MoneyError) {
            return c.json({ error: err.message }, 400);
          }
          throw err;
        }

        const discount = parseDiscount(body);
        // Pool reads before the transaction, which holds the quote counter;
        // see the deal route below.
        const issueDate = dayIn(new Date(), await timezoneFor(orgId));
        const templateId = await ownedTemplateId(orgId, body.templateId);
        const quote = await db.transaction(async (tx) => {
          const [q] = await tx
            .insert(schema.quotes)
            .values({
              organizationId: orgId,
              contactId,
              currency: documentCurrency,
              number: await nextDocumentNumber(tx, orgId, "quote"),
              issueDate,
              // The day they typed, like every other date column. `new Date`
              // here took a timestamp at its word and stored the instant.
              validUntil: validUntil ? demandDay(validUntil) : null,
              pricesIncludeTax,
              notes: asText(body.notes, "notes").trim() || null,
              templateId,
              discountType: discount?.type ?? null,
              discountValue: discount?.value ?? 0,
              discountCents: prepared.discountCents,
              subtotalCents: prepared.subtotalCents,
              taxCents: prepared.taxCents,
              totalCents: prepared.totalCents,
            })
            .returning();
          if (!q) throw new Error("quote insert returned no row");

          await tx
            .insert(schema.quoteLines)
            .values(prepared.lines.map((l) => ({ quoteId: q.id, ...l })));
          await writeTaxBands(tx, orgId, "quote", q.id, prepared.bands);
          return q;
        });

        return c.json({ quote }, 201);
      },
    );

    /**
     * A deal becomes a quote.
     *
     * The step a business actually takes: somebody agrees the work is worth
     * having, and the next thing they send is a price. Doing it by hand means
     * retyping the customer, the description and the figure — three chances to
     * send a quote that does not match what was discussed.
     *
     * Registered by Invoicing rather than the CRM even though the URL names a
     * deal. Raising a quote correctly means the document numbering, the tax
     * bands and the line arithmetic, all of which live here; a second
     * implementation in the CRM would be a second set of answers about money.
     *
     * One line, from the deal's own name and value. Not an attempt to guess a
     * breakdown the deal does not hold — the quote opens in the editor
     * afterwards, and a business that wants three lines writes three lines.
     */
    ctx.app.post(
      "/api/deals/:id/quote",
      requireSession(),
      requirePermission({ invoicing: ["create"] }),
      async (c) => {
        const orgId = activeOrganizationId(c.get("session"));

        const [deal] = await db
          .select()
          .from(schema.deals)
          .where(
            and(
              eq(schema.deals.id, c.req.param("id")),
              eq(schema.deals.organizationId, orgId),
            ),
          )
          .limit(1);
        if (!deal) return c.json({ error: "not found" }, 404);

        /**
         * Who it is for. A deal can name several people and a company; a quote
         * goes to one person, so the first named contact is used and the
         * company is left to the letterhead.
         *
         * A deal with nobody on it is refused rather than quoted to nobody: a
         * quote with no customer cannot be sent, shared or converted, and
         * finding that out after it is raised is worse than being told now.
         */
        // The first of the deal's people who is this business's: a list
        // stored before its ids were filtered may still name somebody else's.
        let contactId: string | undefined;
        for (const id of Array.isArray(deal.contactIds)
          ? deal.contactIds
          : []) {
          if (await ownedContact(orgId, String(id))) {
            contactId = String(id);
            break;
          }
        }
        if (!contactId) {
          return c.json(
            {
              error:
                "This deal has nobody on it. Add the contact it is for, then quote it.",
              field: "contactIds",
            },
            400,
          );
        }

        const pricesIncludeTax = await quotesGross(orgId);
        let prepared: Awaited<ReturnType<typeof prepareDocument>>;
        try {
          prepared = await prepareDocument(
            orgId,
            [
              {
                description: deal.name,
                quantity: 1,
                unitPriceCents: deal.amountCents,
              },
            ] as IncomingLine[],
            parseDiscount({}),
            pricesIncludeTax,
          );
        } catch (err) {
          if (err instanceof MoneyError) {
            return c.json({ error: err.message }, 400);
          }
          throw err;
        }

        // Outside the transaction, which holds the quote counter: wanted on
        // the pool from inside it, ten at once froze every connection.
        const issuedOn = dayIn(new Date(), await timezoneFor(orgId));
        // The column defaults to USD, so a deal quoted on a GBP instance
        // came out in dollars at the figure the deal was worth in pounds.
        const currency = await baseCurrency(orgId);
        const quote = await db.transaction(async (tx) => {
          const [q] = await tx
            .insert(schema.quotes)
            .values({
              organizationId: orgId,
              contactId,
              dealId: deal.id,
              number: await nextDocumentNumber(tx, orgId, "quote"),
              issueDate: issuedOn,
              currency,
              pricesIncludeTax,
              notes: deal.description,
              subtotalCents: prepared.subtotalCents,
              discountCents: prepared.discountCents,
              taxCents: prepared.taxCents,
              totalCents: prepared.totalCents,
            })
            .returning();
          if (!q) throw new Error("quote insert returned no row");

          await tx
            .insert(schema.quoteLines)
            .values(prepared.lines.map((l) => ({ quoteId: q.id, ...l })));
          await writeTaxBands(tx, orgId, "quote", q.id, prepared.bands);
          return q;
        });

        return c.json({ quote }, 201);
      },
    );

    /**
     * Changing an invoice that has not been issued yet.
     *
     * The Edit action on a draft has existed in the menu since the screen was
     * written and did nothing: the form was handed an id, ignored it, opened
     * blank under the heading "Edit invoice", and saving raised a *second*
     * invoice. This is the endpoint it should always have called.
     *
     * **Drafts only.** Issuing posts a balanced journal entry; changing the
     * lines afterwards would leave the books describing a document that no
     * longer says that. The instrument for a mistake on an issued invoice is a
     * credit note, which this module already has.
     */
    ctx.app.patch(
      "/api/invoices/:id",
      requireSession(),
      requirePermission({ invoicing: ["update"] }),
      async (c) => {
        const orgId = activeOrganizationId(c.get("session"));
        const id = c.req.param("id");
        const [invoice] = await db
          .select()
          .from(schema.invoices)
          .where(
            and(
              eq(schema.invoices.id, id),
              eq(schema.invoices.organizationId, orgId),
            ),
          )
          .limit(1);
        if (!invoice) return c.json({ error: "not found" }, 404);
        if (invoice.status !== "draft") {
          return c.json(
            {
              error:
                "This invoice has been issued and is in the books. Raise a credit note rather than changing it.",
            },
            409,
          );
        }

        const body = (await c.req.json().catch(() => ({}))) as Record<
          string,
          unknown
        >;

        const claim = versionClaim(invoice, body);
        if (claim === "moved") return c.json({ error: MOVED }, 409);
        // A claim nobody can read is answered rather than ignored: a write that
        // looks checked and was not is the fault this mechanism exists to remove.
        if (claim === "unusable") {
          return c.json({ error: UNUSABLE_CLAIM }, 400);
        }

        const refused = unsavedOnAnEdit(body, invoice);
        if (refused) return c.json({ error: refused }, 400);
        const templateId = await templateChoice(orgId, body.templateId);

        // Same rule as creation: a reassigned customer has to be one of ours.
        const reassignedTo = asTextOrNothing(body.contactId, "contactId");
        if (
          reassignedTo !== null &&
          !(await ownedContact(orgId, reassignedTo))
        ) {
          return c.json({ error: "no such customer" }, 404);
        }

        /**
         * The certificate on a draft, changed or cleared.
         *
         * Same validation as creation, against the draft's own issue date and
         * its (possibly reassigned) customer. Setting one re-prices the
         * document exempt — from the lines being saved, or from the stored
         * ones when only the certificate changed — and an explicit null takes
         * the claim off without touching the lines, which the person is then
         * editing themselves.
         */
        let exemptionCertificateId: string | null | undefined;
        if (body.exemptionCertificateId !== undefined) {
          try {
            exemptionCertificateId = await exemptionForInvoice(
              orgId,
              reassignedTo ?? invoice.contactId,
              body.exemptionCertificateId,
              invoice.issueDate,
            );
          } catch (err) {
            if (err instanceof ExemptionError) {
              return c.json({ error: err.message }, 422);
            }
            throw err;
          }
        }

        // Absent or null leaves the lines; anything else has to be lines.
        const sentLines =
          body.lines === undefined || body.lines === null
            ? null
            : readLines(body.lines);
        let incomingLines: IncomingLine[] | null = sentLines;
        if (exemptionCertificateId && !incomingLines) {
          const stored = await db
            .select()
            .from(schema.invoiceLines)
            .where(eq(schema.invoiceLines.invoiceId, id))
            .orderBy(schema.invoiceLines.sortOrder);
          incomingLines = stored.map((l) => ({
            billableItemId: l.billableItemId,
            description: l.description,
            quantityMilli: l.quantityMilli,
            unitPriceCents: l.unitPriceCents,
            unit: l.unit,
          }));
        }

        /*
         * The discount sent, or — when the lines are the stored ones, re-priced
         * for a certificate — the one already on the invoice. It was read from
         * the body alone, so setting a certificate took the discount off.
         */
        const discount = sentLines
          ? parseDiscount(body)
          : parseDiscount({
              discountType: invoice.discountType,
              discountValue: invoice.discountValue,
            });
        let prepared: Awaited<ReturnType<typeof prepareDocument>> | null = null;
        if (incomingLines) {
          try {
            prepared = await prepareDocument(
              orgId,
              exemptionCertificateId
                ? exemptLines(
                    incomingLines,
                    await ensureExemptDefinition(orgId),
                  )
                : incomingLines,
              discount,
              // The document's own answer, not the business's current setting:
              // a draft raised while quoting net stays net even if the setting
              // has been flipped since, or its total would change under it.
              invoice.pricesIncludeTax,
              taxesOnLines(
                await db
                  .select({
                    taxDefinitionId: schema.invoiceLines.taxDefinitionId,
                    taxes: schema.invoiceLines.taxes,
                  })
                  .from(schema.invoiceLines)
                  .where(eq(schema.invoiceLines.invoiceId, id)),
              ),
            );
          } catch (err) {
            if (err instanceof MoneyError) {
              return c.json({ error: err.message }, 400);
            }
            throw err;
          }
        }

        /*
         * The early-payment offer, when the body says anything about it. The
         * form has always sent it and this never read it, so a draft kept the
         * offer it was raised with whatever the edit said.
         */
        /*
         * A part of it sent alone — the days, or the amount — is read against
         * the rest of the offer as it stands. It was read only when the kind
         * came with it, so `{ earlyDiscountDays: 21 }` answered 200 and the
         * offer stayed at 14. A part sent where there is no offer is refused
         * by the parse: an amount off with no kind is not an offer.
         */
        let early: ReturnType<typeof parseEarlyPayment> | null = null;
        const earlyParts = [
          "earlyDiscountType",
          "earlyDiscountValue",
          "earlyDiscountDays",
        ] as const;
        if (earlyParts.some((part) => body[part] !== undefined)) {
          const offer = {
            earlyDiscountType:
              body.earlyDiscountType !== undefined
                ? body.earlyDiscountType
                : invoice.earlyDiscountType,
            earlyDiscountValue:
              body.earlyDiscountValue ?? invoice.earlyDiscountValue,
            earlyDiscountDays:
              body.earlyDiscountDays ?? invoice.earlyDiscountDays,
          };
          if (
            (offer.earlyDiscountType == null ||
              offer.earlyDiscountType === "") &&
            (body.earlyDiscountValue != null || body.earlyDiscountDays != null)
          ) {
            return c.json(
              {
                error:
                  "there is no early-payment offer on this invoice — send earlyDiscountType with the amount and the days",
              },
              400,
            );
          }
          try {
            early = parseEarlyPayment(offer);
          } catch (err) {
            if (err instanceof MoneyError) {
              return c.json({ error: err.message }, 400);
            }
            throw err;
          }
        }

        let updated: typeof schema.invoices.$inferSelect | undefined;
        try {
          updated = await db.transaction(async (tx) => {
            const values: Record<string, unknown> = { updatedAt: new Date() };
            if (reassignedTo !== null) values.contactId = reassignedTo;
            if (body.notes !== undefined) {
              values.notes = asText(body.notes, "notes").trim() || null;
            }
            if (body.dueDate !== undefined) {
              // `demandDate`, so "2026-02-30" is a 400 rather than an aging
              // bucket two days out. It throws, which also unwinds this
              // transaction rather than leaving half an edit behind.
              values.dueDate = body.dueDate
                ? demandDay(asText(body.dueDate, "dueDate"))
                : null;
            }
            if (body.paymentTerms !== undefined) {
              values.paymentTerms =
                asText(body.paymentTerms, "paymentTerms").trim() || null;
            }
            if (body.buyerReference !== undefined) {
              values.buyerReference =
                asText(body.buyerReference, "buyerReference").trim() || null;
            }
            if (templateId !== undefined) values.templateId = templateId;
            if (exemptionCertificateId !== undefined) {
              values.exemptionCertificateId = exemptionCertificateId;
            }
            if (early) {
              values.earlyDiscountType = early.type;
              values.earlyDiscountValue = early.value;
              values.earlyDiscountDays = early.days;
            }
            if (prepared) {
              values.discountType = discount?.type ?? null;
              values.discountValue = discount?.value ?? 0;
              values.discountCents = prepared.discountCents;
              values.subtotalCents = prepared.subtotalCents;
              values.taxCents = prepared.taxCents;
              values.totalCents = prepared.totalCents;
            }

            /*
             * The conditions the route read, in the statement that writes. They
             * were checked by reading first and written by id alone, so a change
             * landing between the two — issued, converted, or simply saved by
             * somebody else — was overwritten, and two saves together both
             * passed the version check.
             */
            const [saved] = await tx
              .update(schema.invoices)
              .set(values)
              .where(
                and(
                  eq(schema.invoices.id, id),
                  eq(schema.invoices.organizationId, orgId),
                  eq(schema.invoices.status, "draft"),
                  // To the millisecond, as the version was read: the column keeps
                  // microseconds a JavaScript date does not.
                  claim === "current"
                    ? sql`date_trunc('milliseconds', ${schema.invoices.updatedAt}) = ${at(invoice.updatedAt)}`
                    : undefined,
                ),
              )
              .returning();
            if (!saved) throw new LostTheRow();

            if (prepared) {
              await tx
                .delete(schema.invoiceLines)
                .where(eq(schema.invoiceLines.invoiceId, id));
              await tx
                .insert(schema.invoiceLines)
                .values(prepared.lines.map((l) => ({ invoiceId: id, ...l })));
              await tx
                .delete(schema.documentTaxes)
                .where(
                  and(
                    eq(schema.documentTaxes.documentType, "invoice"),
                    eq(schema.documentTaxes.documentId, id),
                  ),
                );
              await writeTaxBands(tx, orgId, "invoice", id, prepared.bands);
            }
            return saved;
          });
        } catch (error) {
          if (!(error instanceof LostTheRow)) throw error;
          return c.json(
            {
              error:
                "This invoice was issued or changed by somebody else while you had it open, so nothing here has been saved. Open it again.",
            },
            409,
          );
        }

        return c.json({ invoice: updated });
      },
    );

    /**
     * One quote, with its lines — so a screen can show it and an editor can
     * load it.
     *
     * There was no way to read a single quote at all. The list rendered every
     * field it showed, the number beside each row was styled as a link and did
     * nothing, and a quote once raised could not be looked at, let alone
     * changed.
     */
    ctx.app.get(
      "/api/quotes/:id",
      requireSession(),
      requirePermission({ invoicing: ["read"] }),
      async (c) => {
        const orgId = activeOrganizationId(c.get("session"));
        // A shape check before the database sees it; see the invoice route.
        const quoteId = c.req.param("id");
        if (!isUuid(quoteId)) return c.json({ error: "not found" }, 404);
        const [quote] = await db
          .select()
          .from(schema.quotes)
          .where(
            and(
              eq(schema.quotes.id, quoteId),
              eq(schema.quotes.organizationId, orgId),
            ),
          )
          .limit(1);
        if (!quote) return c.json({ error: "not found" }, 404);

        const [lines, bands, contact] = await Promise.all([
          db
            .select()
            .from(schema.quoteLines)
            .where(eq(schema.quoteLines.quoteId, quote.id))
            .orderBy(schema.quoteLines.sortOrder),
          // Banded as it was when the quote was written, not recomputed: a
          // rate that changed since must not change the price somebody was
          // given.
          db
            .select()
            .from(schema.documentTaxes)
            .where(
              and(
                eq(schema.documentTaxes.documentType, "quote"),
                eq(schema.documentTaxes.documentId, quote.id),
              ),
            ),
          quote.contactId
            ? db
                .select({
                  id: schema.contacts.id,
                  name: schema.contacts.name,
                  email: schema.contacts.email,
                  // Which company they belong to: the invoice screen reads it
                  // for the two things an address decides — which US rates
                  // apply, and whether an exemption certificate is on file.
                  companyId: schema.contacts.companyId,
                })
                .from(schema.contacts)
                // Org-filtered even though the write path now checks: a row
                // written before that check must not read another business's
                // customer out.
                .where(
                  and(
                    eq(schema.contacts.id, quote.contactId),
                    eq(schema.contacts.organizationId, orgId),
                  ),
                )
                .limit(1)
            : Promise.resolve([]),
        ]);

        // What it became, by number: a screen that shows a converted quote
        // links to the invoice, and a link reading as an id is no link.
        const [invoice] = quote.convertedInvoiceId
          ? await db
              .select({
                id: schema.invoices.id,
                number: schema.invoices.number,
              })
              .from(schema.invoices)
              .where(
                and(
                  eq(schema.invoices.id, quote.convertedInvoiceId),
                  eq(schema.invoices.organizationId, orgId),
                ),
              )
              .limit(1)
          : [];

        return c.json({
          quote,
          lines,
          // Federal tax first, as a quote saved today prints it.
          bands: await bandsAsPrinted(orgId, bands),
          contact: contact[0] ?? null,
          // Company and address, as the customer's own copy prints them.
          buyer: await buyerFor(orgId, quote.contactId),
          invoice: invoice ?? null,
          /*
           * Lapsed, on the business's own day and by the list's own rule: a
           * quote still on offer whose last day has gone. Answered here so the
           * screen and the list cannot disagree, and the browser's clock is
           * never asked what day it is.
           */
          expired:
            SENDABLE_QUOTE.includes(quote.status) &&
            !stillStanding(quote.validUntil, await timezoneFor(orgId)),
        });
      },
    );

    /**
     * Changing a quote after it was raised.
     *
     * The thing a business does when a customer says "drop the second unit" —
     * and until now the only answer was to delete it and start again, which
     * loses the number, the share link and whatever the customer had already
     * been sent.
     *
     * **Refused once it has become an invoice.** The invoice's lines were
     * copied from these; editing them afterwards would leave two documents
     * disagreeing about what was agreed, and the invoice is the one that
     * posted to the ledger. A sent quote is still editable, because revising
     * and re-sending is exactly what negotiation is.
     *
     * Totals are recomputed through `prepareDocument`, the same path that
     * created it, so a quote cannot be edited into disagreeing with the sum of
     * its own lines.
     */
    ctx.app.patch(
      "/api/quotes/:id",
      requireSession(),
      requirePermission({ invoicing: ["update"] }),
      async (c) => {
        const orgId = activeOrganizationId(c.get("session"));
        const id = c.req.param("id");
        const [quote] = await db
          .select()
          .from(schema.quotes)
          .where(
            and(
              eq(schema.quotes.id, id),
              eq(schema.quotes.organizationId, orgId),
            ),
          )
          .limit(1);
        if (!quote) return c.json({ error: "not found" }, 404);
        if (quote.convertedInvoiceId) {
          return c.json(
            {
              error:
                "This quote has become an invoice. Change the invoice, or credit it and raise a new quote.",
            },
            409,
          );
        }

        const body = (await c.req.json().catch(() => ({}))) as Record<
          string,
          unknown
        >;

        const claim = versionClaim(quote, body);
        if (claim === "moved") return c.json({ error: MOVED }, 409);
        // A claim nobody can read is answered rather than ignored: a write that
        // looks checked and was not is the fault this mechanism exists to remove.
        if (claim === "unusable") {
          return c.json({ error: UNUSABLE_CLAIM }, 400);
        }

        const refused = unsavedOnAnEdit(body, quote);
        if (refused) return c.json({ error: refused }, 400);
        const templateId = await templateChoice(orgId, body.templateId);
        const discount = parseDiscount(body);

        let prepared: Awaited<ReturnType<typeof prepareDocument>> | null = null;
        if (body.lines !== undefined && body.lines !== null) {
          const lines = readLines(body.lines);
          try {
            prepared = await prepareDocument(
              orgId,
              lines,
              discount,
              // The quote's own answer — see the invoice patch above.
              quote.pricesIncludeTax,
              taxesOnLines(
                await db
                  .select({
                    taxDefinitionId: schema.quoteLines.taxDefinitionId,
                    taxes: schema.quoteLines.taxes,
                  })
                  .from(schema.quoteLines)
                  .where(eq(schema.quoteLines.quoteId, quote.id)),
              ),
            );
          } catch (err) {
            if (err instanceof MoneyError) {
              return c.json({ error: err.message }, 400);
            }
            throw err;
          }
        }

        // Same rule as creation: a reassigned customer has to be one of ours.
        const reassignedTo = asTextOrNothing(body.contactId, "contactId");
        if (
          reassignedTo !== null &&
          !(await ownedContact(orgId, reassignedTo))
        ) {
          return c.json({ error: "no such customer" }, 404);
        }

        let updated: typeof schema.quotes.$inferSelect | undefined;
        try {
          updated = await db.transaction(async (tx) => {
            const values: Record<string, unknown> = { updatedAt: new Date() };
            if (reassignedTo !== null) values.contactId = reassignedTo;
            if (body.notes !== undefined) {
              values.notes = asText(body.notes, "notes").trim() || null;
            }
            if (body.validUntil !== undefined) {
              values.validUntil = body.validUntil
                ? demandDay(asText(body.validUntil, "validUntil"))
                : null;
            }
            if (templateId !== undefined) values.templateId = templateId;
            if (prepared) {
              values.discountType = discount?.type ?? null;
              values.discountValue = discount?.value ?? 0;
              values.discountCents = prepared.discountCents;
              values.subtotalCents = prepared.subtotalCents;
              values.taxCents = prepared.taxCents;
              values.totalCents = prepared.totalCents;
            }

            /*
             * The conditions the route read, in the statement that writes. They
             * were checked by reading first and written by id alone, so a change
             * landing between the two — issued, converted, or simply saved by
             * somebody else — was overwritten, and two saves together both
             * passed the version check.
             */
            const [saved] = await tx
              .update(schema.quotes)
              .set(values)
              .where(
                and(
                  eq(schema.quotes.id, id),
                  eq(schema.quotes.organizationId, orgId),
                  isNull(schema.quotes.convertedInvoiceId),
                  // To the millisecond, as the version was read: the column keeps
                  // microseconds a JavaScript date does not.
                  claim === "current"
                    ? sql`date_trunc('milliseconds', ${schema.quotes.updatedAt}) = ${at(quote.updatedAt)}`
                    : undefined,
                ),
              )
              .returning();
            if (!saved) throw new LostTheRow();

            if (prepared) {
              // Replaced rather than merged: working out which line the browser
              // meant to change is a second source of truth about the document.
              await tx
                .delete(schema.quoteLines)
                .where(eq(schema.quoteLines.quoteId, id));
              await tx
                .insert(schema.quoteLines)
                .values(prepared.lines.map((l) => ({ quoteId: id, ...l })));
              await tx
                .delete(schema.documentTaxes)
                .where(
                  and(
                    eq(schema.documentTaxes.documentType, "quote"),
                    eq(schema.documentTaxes.documentId, id),
                  ),
                );
              await writeTaxBands(tx, orgId, "quote", id, prepared.bands);
            }
            return saved;
          });
        } catch (error) {
          if (!(error instanceof LostTheRow)) throw error;
          return c.json(
            {
              error:
                "This quote was converted or changed by somebody else while you had it open, so nothing here has been saved. Open it again.",
            },
            409,
          );
        }

        return c.json({ quote: updated });
      },
    );

    // Convert a quote to an invoice: copies the lines and links quoteId.
    ctx.app.post(
      "/api/quotes/:id/convert",
      requireSession(),
      requirePermission({ invoicing: ["create"] }),
      async (c) => {
        const orgId = activeOrganizationId(c.get("session"));

        /**
         * One invoice, or the schedule that was agreed with the quote.
         *
         * A deposit and two stages is an ordinary arrangement, and the
         * alternative a business has is raising the deposit by hand and
         * remembering the rest — which is how a stage goes unbilled.
         */
        const body = (await c.req.json().catch(() => ({}))) as {
          instalments?: unknown;
        };
        if (Array.isArray(body.instalments) && body.instalments.length > 0) {
          // Each read or refused by name: `Number([])` was a share of 0, and
          // `{}` a stage labelled "[object Object]".
          const plan = body.instalments.map((part, i) => {
            const one = (part ?? {}) as Record<string, unknown>;
            const at = `instalments[${i}]`;
            return {
              shareBp: asWholeNumber(one.shareBp, `${at}.shareBp`),
              dueInDays:
                asWholeNumberOrNothing(one.dueInDays, `${at}.dueInDays`) ?? 0,
              label: asTextOrNothing(one.label, `${at}.label`) || undefined,
            };
          });
          const result = await convertQuoteToInstalments(
            orgId,
            c.req.param("id"),
            plan,
          );
          if ("error" in result) {
            return c.json(
              { error: result.error },
              result.error === "not found" ? 404 : 400,
            );
          }
          return c.json({ invoices: result.invoices }, 201);
        }

        const invoice = await convertQuoteToInvoice(
          orgId,
          c.req.param("id"),
        ).catch((err: unknown) => {
          // A quote in a currency this business has never priced. Declined
          // with the reason, the way the instalment plan beside it is.
          if (err instanceof MoneyError) return err;
          throw err;
        });
        if (invoice instanceof MoneyError) {
          return c.json({ error: invoice.message }, 400);
        }
        if (invoice) return c.json({ invoice }, 201);

        /**
         * Null means one of two things, and they need different answers.
         *
         * A second query, but only on the way to an error: "not found" for a
         * quote that has already been invoiced is the sort of message that
         * has somebody raising a duplicate by hand because they think the
         * button is broken.
         */
        const [quote] = await db
          .select({ convertedInvoiceId: schema.quotes.convertedInvoiceId })
          .from(schema.quotes)
          .where(
            and(
              eq(schema.quotes.id, c.req.param("id")),
              eq(schema.quotes.organizationId, orgId),
            ),
          )
          .limit(1);

        if (quote?.convertedInvoiceId) {
          return c.json(
            {
              error: "that quote has already been turned into an invoice",
              invoiceId: quote.convertedInvoiceId,
            },
            409,
          );
        }
        return c.json({ error: "not found" }, 404);
      },
    );

    /**
     * Customer portal. The `customer` role only grants invoicing:read, which is
     * NOT enough on its own — RBAC cannot express "only your own rows". The
     * portal user is resolved to their contact record and the query is filtered
     * to that contact, so a customer can never read another customer's invoice.
     */
    /**
     * Mints the link a customer follows to see what they owe.
     *
     * `?rotate=1` reissues it, which is how a business takes a shared link out
     * of circulation.
     */
    /*
     * **Three decisions, not one.**
     *
     * The whole route asked for `invoicing: ["read"]`, which made a read-only
     * role able to do two things a reader must not. `?rotate=1` **revokes** the
     * link a customer is already using — a working address stops working, and
     * nothing on the business's side says it happened. `?send=1` puts a message
     * in that customer's inbox over the business's name.
     *
     * So each is asked for separately, the way the till's void, discount and
     * comp are. Handing somebody the link they already have stays a read,
     * because answering "where do I see my invoices?" is what a reader is for.
     */
    ctx.app.post(
      "/api/contacts/:id/portal-link",
      requireSession(),
      requirePermission({ invoicing: ["read"] }),
      async (c) => {
        const orgId = activeOrganizationId(c.get("session"));
        /*
         * Checked here rather than by a second guard on the route, because what
         * is being asked for depends on the query and a middleware cannot see
         * which. `may` is the same resolver the route guard uses.
         */
        if (
          c.req.query("rotate") === "1" &&
          !(await mayAccess(c.req.raw.headers, { invoicing: ["update"] }))
        ) {
          return c.json(
            {
              error:
                "reissuing this link stops the one your customer is using; that needs invoicing: update",
            },
            403,
          );
        }
        if (
          c.req.query("send") === "1" &&
          !(await mayAccess(c.req.raw.headers, { invoicing: ["send"] }))
        ) {
          return c.json(
            {
              error:
                "sending this to your customer needs invoicing: send; the link itself is yours to copy",
            },
            403,
          );
        }
        const [contact] = await db
          .select()
          .from(schema.contacts)
          .where(
            and(
              eq(schema.contacts.id, c.req.param("id")),
              eq(schema.contacts.organizationId, orgId),
            ),
          )
          .limit(1);
        if (!contact) return c.json({ error: "not found" }, 404);

        const token =
          c.req.query("rotate") === "1"
            ? await ensurePortalToken(contact, true)
            : await ensurePortalToken(contact);

        const base = baseUrl();
        const url = `${base}/portal/${token}`;

        // Sending is the point: a link the business has to copy out of a
        // dialog and paste into their own email client is a link that stays
        // in the dialog.
        if (c.req.query("send") === "1") {
          if (!contact.email) {
            return c.json({ error: "this contact has no email address" }, 400);
          }
          // The link exists either way; what must not happen is "sent: true"
          // through a no-op mailer when no mail server is connected.
          if (!mailConfigured()) {
            return c.json(
              {
                url,
                sent: false,
                error: `${NO_MAIL_SERVER}. Copy the link and send it yourself in the meantime.`,
              },
              400,
            );
          }

          /*
           * The figure their own page will show them, from the one function
           * that knows what a debt is.
           *
           * It was worked out here instead: every invoice ever raised for the
           * customer — drafts nobody had sent, invoices that had been voided,
           * credit notes, filed-away documents — less the payments. So the
           * email that hands somebody a link to their account opened by
           * telling them they owed a number the account itself disagreed
           * with, usually a much larger one.
           */
          const { byCurrency } = await customerBalance(orgId, contact.id);

          const [org] = await db
            .select({ name: schema.organizations.name })
            .from(schema.organizations)
            .where(eq(schema.organizations.id, orgId))
            .limit(1);

          try {
            await emailAdapter().send({
              to: contact.email,
              ...portalLinkEmail({
                businessName: org?.name ?? "Your supplier",
                url,
                outstanding: byCurrency.map((b) => ({
                  cents: b.owedCents,
                  currency: b.currency,
                })),
                // The same as the invoice email beside it: an email about
                // money owed carries the seller's address and how to pay.
                business: await businessIdentity(orgId),
              }),
            });
          } catch (err) {
            // The link exists either way; the business can still copy it.
            console.error("[invoicing] portal link email failed", err);
            return c.json({ url, sent: false }, 502);
          }
          return c.json({ url, sent: true });
        }

        return c.json({ url });
      },
    );

    /**
     * The customer's own page. Unauthenticated by necessity — they have no
     * account — so the token is compared in constant time and a wrong one is
     * a 404, which is what an unknown URL looks like.
     */
    /*
     * A link that lost its token on the way.
     *
     * `/portal/` matches no `:token`, so it fell through to the application's
     * own catch-all and drew the **staff sign-in form** — to a customer, who
     * has no account and was trying to look at a bill. The same page as any
     * other dead link is the honest answer.
     */
    ctx.app.get("/portal/", (c) => c.html(deadLinkPage(), 404));

    ctx.app.get("/portal/:token", async (c) => {
      // The token is 32 random bytes, so guessing is hopeless — the limit is
      // not against that. It is against a public path that does database work
      // on every hit, on a box that is often the smallest one the customer
      // could rent. Scheduling, the shop and forms all carry one; this did not.
      const limited = rateLimit(
        `portal:${clientIp(c)}`,
        PORTAL_LIMIT,
        PORTAL_WINDOW_MS,
      );
      if (!limited.allowed) {
        return c.text("Too many requests. Try again in a minute.", 429, {
          "retry-after": String(limited.retryAfterSeconds),
        });
      }

      const supplied = c.req.param("token");
      const contact = await contactByPortalToken(supplied, callerKey(c));
      // Not a bare 404: a customer followed this from a bill somebody sent
      // them, and a blank browser error answers none of their questions.
      if (!contact) return c.html(deadLinkPage(), 404);

      /**
       * Only documents the customer was actually sent. A draft is the
       * business thinking out loud, a void was taken back, and a credit
       * note is not a bill — shown as one, it read as "due" and offered a
       * Pay button for money the business owes the customer.
       */
      const rows = await db
        .select()
        .from(schema.invoices)
        .where(
          and(
            eq(schema.invoices.organizationId, contact.organizationId),
            eq(schema.invoices.contactId, contact.id),
            eq(schema.invoices.kind, "invoice"),
            isNull(schema.invoices.deletedAt),
            notInArray(schema.invoices.status, ["draft", "void"]),
          ),
        );
      const rowCredits = await creditedAgainst(
        contact.organizationId,
        rows.map((r) => r.id),
      );

      // Only what was paid against the invoices on this page, added up by the
      // database. This read every payment the business had ever taken to show
      // one customer theirs.
      const paid = new Map(
        (rows.length === 0
          ? []
          : await db
              .select({
                invoiceId: schema.payments.invoiceId,
                cents: sumCents(schema.payments.amountCents),
              })
              .from(schema.payments)
              .where(
                and(
                  eq(schema.payments.organizationId, contact.organizationId),
                  inArray(
                    schema.payments.invoiceId,
                    rows.map((r) => r.id),
                  ),
                ),
              )
              .groupBy(schema.payments.invoiceId)
        ).map((p) => [p.invoiceId, p.cents]),
      );

      const [org] = await db
        // The whole row: the portal footer needs the address, tax number and
        // payment instructions, not only the name.
        .select()
        .from(schema.organizations)
        .where(eq(schema.organizations.id, contact.organizationId))
        .limit(1);

      const zone = await timezoneFor(contact.organizationId);
      const quotes = (
        await db
          .select()
          .from(schema.quotes)
          .where(
            and(
              eq(schema.quotes.organizationId, contact.organizationId),
              eq(schema.quotes.contactId, contact.id),
              // The bin is not a customer's to see, as the invoices above.
              isNull(schema.quotes.deletedAt),
            ),
          )
      ).filter((q) => stillStanding(q.validUntil, zone));

      // Light or dark, chosen here or on any other page they have been sent.
      const { theme, setCookie } = customerThemeFor({
        query: (name) => c.req.query(name),
        header: (name) => c.req.header(name),
      });
      if (setCookie) c.header("set-cookie", setCookie, { append: true });

      return c.html(
        portalPage({
          zone,
          businessName: org?.name ?? "Invoices",
          // On an instance with no card payments this footer is the only
          // thing telling the customer where to send the money.
          business: {
            name: org?.name ?? "Invoices",
            address: org ? printedAddress(org) : null,
            taxId: org?.taxId,
            taxIdLabel: org?.taxIdLabel,
            qstNumber: org?.qstNumber,
            countryCode: org?.countryCode,
            paymentInstructions: org?.paymentInstructions,
          },
          customerName: contact.name,
          buyer: await buyerFor(contact.organizationId, contact.id),
          // What they owe nothing in, when they owe nothing.
          baseCurrency: org?.baseCurrency,
          // The seller's own way of writing a number, from the country on
          // their settings screen — the same as the document this links to.
          locale: moneyLocale(org?.countryCode),
          // The unified account page across every module — same token,
          // already valid, since it is the one that got them onto this page.
          accountPath: `/account/${supplied}`,
          path: `/portal/${supplied}`,
          theme,
          quotes,
          quotePath: `/portal/${supplied}/quotes`,
          /*
           * Paying online is answered by `pro-core`, which owns the route
           * the button posts to; without it the page shows the bill and
           * leaves the customer to pay however they already do.
           *
           * And an instance that has connected no payment account cannot
           * take one either. This once asked only the first question, so a
           * business that had never finished connecting a processor showed
           * its customers a Pay button that posted and returned them to the
           * same page with nothing said.
           *
           * `canTakeCards` was written for this — its own comment says
           * "asked before a Pay Now button is drawn".
           */
          payPath:
            routeRegistered(ctx.app, "POST", "/portal/:token/pay/:invoiceId") &&
            (await canTakeCards(contact.organizationId))
              ? `/portal/${supplied}/pay`
              : undefined,
          credit: await creditFor(contact.organizationId),
          invoices: rows.map((invoice) => ({
            ...invoice,
            paidCents: paid.get(invoice.id) ?? 0,
            creditedCents: rowCredits.get(invoice.id) ?? 0,
          })),
        }),
        200,
        { "x-robots-tag": "noindex" },
      );
    });

    /**
     * Sending an invoice to the customer.
     *
     * The template existed and nothing called it, so a business could raise an
     * invoice and had no way to deliver it. The email carries the customer's
     * portal link, because an invoice someone has to reply to in order to pay
     * is an invoice that waits.
     */
    /**
     * One invoice, with everything a person needs to answer "where is this?":
     * what was charged, what has been paid, and what is left.
     *
     * The balance is computed from the payments rather than stored, so a row
     * that was hand-edited in the database cannot disagree with itself.
     */
    ctx.app.get(
      "/api/invoices/:id",
      requireSession(),
      requirePermission({ invoicing: ["read"] }),
      async (c) => {
        const orgId = activeOrganizationId(c.get("session"));
        /*
         * A shape check before the database sees it.
         *
         * This is a route a person reaches by typing, and Postgres answers a
         * malformed uuid with an error rather than an empty result — so
         * `/invoicing/new` in the address bar was a 500 and a screen saying
         * "something went wrong", where it should say it could not find that.
         * The CRM's records already refused it; these two did not.
         */
        const id = c.req.param("id");
        if (!isUuid(id)) return c.json({ error: "not found" }, 404);
        const [invoice] = await db
          .select()
          .from(schema.invoices)
          .where(
            and(
              eq(schema.invoices.id, id),
              eq(schema.invoices.organizationId, orgId),
            ),
          )
          .limit(1);
        if (!invoice) return c.json({ error: "not found" }, 404);

        const [lines, payments, bands, contact] = await Promise.all([
          db
            .select()
            .from(schema.invoiceLines)
            .where(eq(schema.invoiceLines.invoiceId, invoice.id))
            .orderBy(schema.invoiceLines.sortOrder),
          db
            .select()
            .from(schema.payments)
            .where(eq(schema.payments.invoiceId, invoice.id))
            .orderBy(schema.payments.receivedAt),
          // The tax as it was banded when the document was issued, not
          // recomputed — a rate that changed afterwards must not change what
          // an invoice already said.
          db
            .select()
            .from(schema.documentTaxes)
            .where(
              and(
                eq(schema.documentTaxes.documentType, "invoice"),
                eq(schema.documentTaxes.documentId, invoice.id),
              ),
            ),
          invoice.contactId
            ? db
                .select({
                  id: schema.contacts.id,
                  name: schema.contacts.name,
                  email: schema.contacts.email,
                  // Which company they belong to: the invoice screen reads it
                  // for the two things an address decides — which US rates
                  // apply, and whether an exemption certificate is on file.
                  companyId: schema.contacts.companyId,
                })
                .from(schema.contacts)
                // Org-filtered even though the write path now checks: a row
                // written before that check must not read another business's
                // customer out.
                .where(
                  and(
                    eq(schema.contacts.id, invoice.contactId),
                    eq(schema.contacts.organizationId, orgId),
                  ),
                )
                .limit(1)
            : Promise.resolve([]),
        ]);

        const paidCents = payments.reduce((sum, p) => sum + p.amountCents, 0);
        // Credits settle debt the way payments do; a balance that ignored
        // them would show money the customer no longer owes.
        const creditedCents =
          (await creditedAgainst(orgId, [invoice.id])).get(invoice.id) ?? 0;
        // Balance, state and lateness from the one call every customer-facing
        // surface uses — including the early-payment saving, which is debt
        // given up rather than money received. Without it this screen showed a
        // discounted invoice as still owing the saving for ever.
        // The same day the list and the customer's own page are read against.
        const zone = await timezoneFor(orgId);
        const { balanceDue, status } = invoiceState(
          invoice,
          paidCents,
          creditedCents,
          new Date(),
          zone,
        );

        return c.json({
          invoice,
          lines,
          payments,
          // Federal tax first, as an invoice saved today prints it.
          bands: await bandsAsPrinted(orgId, bands),
          contact: contact[0] ?? null,
          /**
           * The early-payment offer as it stands today.
           *
           * Computed here rather than in the browser so the screen and the
           * route that takes the discount agree about whether the window is
           * open — two clocks and two implementations of "within ten days" is
           * how somebody is offered a saving the server then refuses.
           *
           * The offer could be set on an invoice and never taken: the payment
           * form had no way to say the customer paid early, so a business
           * offering 2/10 net 30 either lost the discount or was short-paid
           * and left showing a balance for ever.
           */
          earlyPayment: earlyPaymentTerms(
            {
              type: invoice.earlyDiscountType,
              value: invoice.earlyDiscountValue,
              days: invoice.earlyDiscountDays,
              issueDate: invoice.issueDate,
              totalCents: invoice.totalCents,
            },
            new Date(),
            zone,
          ),
          earlyDiscountTakenCents: invoice.earlyDiscountTakenCents,
          // The labels on it, so the detail screen can show and change them
          // without a second request per invoice opened.
          tags:
            (await tagsFor(orgId, "invoice", [invoice.id])).get(invoice.id) ??
            [],
          paidCents,
          creditedCents,
          // A draft is not owed: nobody has been asked for it yet, and
          // `invoiceState` already answers zero for a draft and a void.
          balanceDue,
          // What the status is from the payments and credits, which is what
          // every screen shows. Kept under its old name because the detail
          // page reads it; the stored column beside it is the filter key.
          computedStatus: status,
          // What this customer could apply here, offered rather than
          // spent automatically. See "/api/invoices/:id/apply-credit".
          availableCreditCents: invoice.contactId
            ? await creditBalanceFor(orgId, invoice.contactId)
            : 0,
        });
      },
    );

    ctx.app.post(
      "/api/invoices/:id/send",
      requireSession(),
      requirePermission({ invoicing: ["send"] }),
      async (c) => {
        const orgId = activeOrganizationId(c.get("session"));
        const [invoice] = await db
          .select()
          .from(schema.invoices)
          .where(
            and(
              eq(schema.invoices.id, c.req.param("id")),
              eq(schema.invoices.organizationId, orgId),
            ),
          )
          .limit(1);
        if (!invoice) return c.json({ error: "not found" }, 404);
        if (invoice.status === "void") {
          return c.json(
            { error: "a void invoice is not owed, so it is not sent" },
            409,
          );
        }
        // Nor a draft. The email says "View and pay this invoice", and the
        // customer's page it opens does not list a draft at all: they were
        // asked to pay something that is in nobody's books and not on the
        // page they were sent to.
        if (invoice.status === "draft") {
          return c.json(
            {
              error:
                "Issue it first: a draft isn't in your books, and the email asks the customer to pay it.",
            },
            409,
          );
        }
        // Refused out loud rather than dropped: with no mail server the
        // adapter is a no-op, and "sent" would write a delivery that never
        // happened onto the customer's timeline.
        if (!mailConfigured()) {
          return c.json(
            {
              error: NO_MAIL_SERVER,
            },
            400,
          );
        }
        if (!invoice.contactId) {
          return c.json({ error: "this invoice has no customer" }, 400);
        }

        const [contact] = await db
          .select()
          .from(schema.contacts)
          // Org-filtered even though the write path now checks: a row written
          // before that check must not mail another business's customer.
          .where(
            and(
              eq(schema.contacts.id, invoice.contactId),
              eq(schema.contacts.organizationId, orgId),
            ),
          )
          .limit(1);
        if (!contact?.email) {
          return c.json({ error: "that customer has no email address" }, 400);
        }

        const token = await ensurePortalToken(contact);
        const base = baseUrl();
        const [org] = await db
          .select({ name: schema.organizations.name })
          .from(schema.organizations)
          .where(eq(schema.organizations.id, orgId))
          .limit(1);

        // What is owed now, worked out as the invoice screen works it out.
        const payments = await db
          .select({ amountCents: schema.payments.amountCents })
          .from(schema.payments)
          .where(eq(schema.payments.invoiceId, invoice.id));
        const credited =
          (await creditedAgainst(orgId, [invoice.id])).get(invoice.id) ?? 0;
        const { balanceDue } = invoiceState(
          invoice,
          payments.reduce((sum, p) => sum + p.amountCents, 0),
          credited,
          new Date(),
          await timezoneFor(orgId),
        );

        try {
          await emailAdapter().send({
            to: contact.email,
            ...invoiceEmail({
              number: invoice.number,
              totalCents: invoice.totalCents,
              owedCents: balanceDue,
              creditedInFull: credited >= invoice.totalCents,
              currency: invoice.currency,
              dueDate: invoice.dueDate,
              businessName: org?.name,
              // The copy the customer keeps: it carries the seller's address
              // and how to pay, as the portal page does.
              business: await businessIdentity(orgId),
              portalUrl: `${base}/portal/${token}`,
            }),
          });
        } catch (err) {
          console.error("[invoicing] sending the invoice failed", err);
          return c.json({ error: "could not send it" }, 502);
        }

        /*
         * Its own page goes up with it, as a quote's does. The email's link
         * opens the customer's page, which lists the invoice by number and
         * what is owed; the lines are on the invoice's own page, which
         * answered nobody. And the business's screen, which reads
         * `published`, said "No link sent" of an invoice it had just emailed.
         * The address it already had is kept: a link sent once keeps working.
         */
        await db
          .update(schema.invoices)
          .set({
            shareToken: invoice.shareToken ?? shareToken(),
            published: true,
            updatedAt: new Date(),
          })
          .where(
            and(
              eq(schema.invoices.id, invoice.id),
              eq(schema.invoices.organizationId, orgId),
            ),
          );

        // What was sent, and when, belongs on the customer's timeline: it is
        // the answer to "did we ever actually invoice them?"
        await db.insert(schema.activities).values({
          organizationId: orgId,
          contactId: contact.id,
          type: "note",
          body: `Sent invoice ${invoice.number} to ${contact.email}`,
          occurredAt: new Date(),
        });

        return c.json({ sent: true, to: contact.email });
      },
    );

    /**
     * The customer accepting a quote.
     *
     * This is the one thing a customer can change from their own page, so it
     * is narrow on purpose: only their own quote, only one the business has
     * sent, and only into the invoice the business already priced.
     */
    ctx.app.post("/portal/:token/quotes/:id/accept", async (c) => {
      // The token is 32 random bytes, so guessing is hopeless — the limit is
      // not against that. It is against a public path that does database work
      // on every hit, on a box that is often the smallest one the customer
      // could rent. Scheduling, the shop and forms all carry one; this did not.
      const limited = rateLimit(
        `portal:${clientIp(c)}`,
        PORTAL_LIMIT,
        PORTAL_WINDOW_MS,
      );
      if (!limited.allowed) {
        return c.text("Too many requests. Try again in a minute.", 429, {
          "retry-after": String(limited.retryAfterSeconds),
        });
      }

      const token = c.req.param("token");
      const contact = await contactByPortalToken(token, callerKey(c));
      if (!contact) return c.notFound();

      const [quote] = await db
        .select()
        .from(schema.quotes)
        .where(
          and(
            eq(schema.quotes.id, c.req.param("id")),
            eq(schema.quotes.organizationId, contact.organizationId),
            eq(schema.quotes.contactId, contact.id),
            // A quote in the bin was withdrawn; accepting it raised an invoice.
            isNull(schema.quotes.deletedAt),
          ),
        )
        .limit(1);
      // A quote already answered is not answerable again: accepting twice
      // would raise a second invoice for the same work.
      if (!quote || quote.status !== "sent") return c.notFound();
      // Nor one whose valid-until day has passed: see `stillStanding`.
      if (
        !stillStanding(
          quote.validUntil,
          await timezoneFor(contact.organizationId),
        )
      ) {
        return c.notFound();
      }

      /**
       * The shared conversion, not a private copy of it.
       *
       * The copy that used to live here dropped the fractional quantity, the
       * unit, the discount, the tax bands and the line's taxes — so the
       * invoice a customer raised by accepting differed from the one the
       * staff screen would have raised from the same quote. It also never
       * set `convertedInvoiceId`, which is the guard against the same quote
       * becoming two invoices.
       */
      /**
       * A customer accepting in their own portal.
       *
       * The conversion refuses a currency the business has never priced, and
       * that refusal reaches a customer rather than staff — so it is a 400
       * with the reason rather than a stack trace, and the quote stays open
       * for whoever fixes the rate.
       */
      const invoice = await convertQuoteToInvoice(
        contact.organizationId,
        quote.id,
      ).catch((err: unknown) => {
        if (err instanceof MoneyError) return err;
        throw err;
      });
      if (invoice instanceof MoneyError) {
        return c.json({ error: invoice.message }, 400);
      }
      if (!invoice) return c.notFound();

      // The business should find out from its own timeline, not by noticing.
      await db.insert(schema.activities).values({
        organizationId: contact.organizationId,
        contactId: contact.id,
        type: "note",
        body: `Accepted quote ${quote.number} — invoice ${invoice.number} raised`,
        occurredAt: new Date(),
      });

      return c.redirect(`/portal/${token}`, 303);
    });
  },
});
