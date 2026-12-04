import { clientIp } from "@sentrello/auth";
import {
  activeOrganizationId,
  requirePermission,
  requireSession,
} from "@sentrello/auth/hono";
import { type DbTx, and, db, eq, isNull, schema } from "@sentrello/db";
import { baseUrl, configuredBaseUrl } from "@sentrello/db/base-url";
import {
  RATE_SCALE,
  clearedInBase,
  rateOn,
  toBaseCents,
} from "@sentrello/db/currency";
import { recordCreditMovement } from "@sentrello/db/customer-credit";
import { creditedAgainst } from "@sentrello/db/documents";
import {
  CORE_ACCOUNTS,
  ensureAccount,
  exchangeAccount,
  moneyAccount,
  postJournalEntry,
} from "@sentrello/db/ledger";
import { invoiceState } from "@sentrello/db/money";
import { businessIdentity, contactByPortalToken } from "@sentrello/db/portal";
import { emailAdapter } from "@sentrello/email";
import { receiptEmail } from "@sentrello/email/templates";
import type { ModuleContext } from "@sentrello/module-sdk";
import { callerKey, rateLimit } from "@sentrello/module-sdk";
import type { ProOnly } from "./helpers";
import { stripeKeysFor } from "./keys";
import { createCheckoutSession } from "./payments";
import {
  type InvoicePayment,
  type InvoiceRefund,
  confirmRefund,
  confirmSessionPaid,
  parseInvoicePayment,
  parseInvoiceRefund,
  sessionForIntent,
} from "./stripe-webhook";

/**
 * Where a card payment lands that is more than the invoice asks for.
 *
 * `overpaymentPolicy` on invoicing settings decides what an overpayment
 * means, and a business that leaves it at the default — refuse — is told by
 * Core's own payments route to reduce the amount. A card payment cannot be
 * told that: the money has already left the customer's account. So the policy
 * still decides, and it decides *where* the excess sits rather than whether it
 * is accepted.
 *
 * Under `credit` the excess becomes a customer credit, spendable against their
 * next invoice — Core's `customerCredits` account and its subsidiary ledger,
 * both reused rather than re-implemented. Under `refuse` it lands here
 * instead: still a liability, because the business owes it back, but no credit
 * row is written and nothing offers it to the customer automatically. It sits
 * on the balance sheet as a number somebody has to clear, usually by
 * refunding it, which is what refusing an overpayment means once the money has
 * moved.
 *
 * Two accounts rather than one, so the general ledger and the credit
 * subsidiary ledger still agree: every cent in 2300 has a movement row behind
 * it, and every cent in 2310 deliberately has none.
 */
const UNAPPLIED_PAYMENTS = {
  code: "2310",
  name: "Unapplied Customer Payments",
  type: "liability",
} as const;

/**
 * Writes a card payment against its invoice, exactly once.
 *
 * Belt and braces on the money. The platform writes every webhook event down
 * under a unique `(organization, provider, event id)` before it offers it to
 * anybody, so a redelivery never reaches here at all; the session id on the
 * payment row is the second guard, and it is the one that survives a processor
 * sending the same charge under a new event id.
 *
 * `organizationId` comes from the connection the event was verified against,
 * never from the message. An invoice id in a stranger's metadata cannot reach
 * another business's books.
 */
export async function recordCardPayment(
  event: InvoicePayment,
  organizationId: string,
): Promise<{
  recorded: boolean;
  reason?: string;
  appliedCents?: number;
  overpaidCents?: number;
  heldAsCredit?: boolean;
}> {
  const [invoice] = await db
    .select()
    .from(schema.invoices)
    .where(
      and(
        eq(schema.invoices.id, event.invoiceId),
        eq(schema.invoices.organizationId, organizationId),
      ),
    )
    .limit(1);
  if (!invoice) return { recorded: false, reason: "unknown invoice" };

  const orgId = invoice.organizationId;

  const existing = await db
    .select({ id: schema.payments.id })
    .from(schema.payments)
    .where(
      and(
        eq(schema.payments.organizationId, orgId),
        eq(schema.payments.gatewayRef, event.reference),
      ),
    )
    .limit(1);
  if (existing.length > 0)
    return { recorded: false, reason: "already recorded" };

  // Ask Stripe rather than believing the message: a signature says who sent
  // it, not that a card was charged. Asked with the invoice's own
  // organization's keys, since that is the account the money went to.
  const confirmed = await confirmSessionPaid(
    event.reference,
    (await stripeKeysFor(orgId)).secretKey ?? undefined,
  );
  if (!confirmed.paid) return { recorded: false, reason: "unconfirmed" };
  /*
   * And paid for this invoice, in this invoice's currency.
   *
   * The invoice id came from the message, and Stripe was asked only whether
   * the session it named was paid and for how much. So any real paid session
   * on the account — a shop order, another invoice's — could be named against
   * a bill of the same figure and settle it a second time, and a session in
   * one currency settled an invoice in another at the same number. The
   * session as Stripe holds it carries the invoice our checkout opened it
   * for, which is the binding a message cannot write.
   */
  if (confirmed.invoiceId !== invoice.id) {
    return { recorded: false, reason: "session is for another invoice" };
  }
  if (confirmed.currency !== invoice.currency.toUpperCase()) {
    return { recorded: false, reason: "currency mismatch" };
  }
  // Stripe's figure or nothing: a session that did not say what it was worth
  // left the message's own amount standing unchecked.
  if (confirmed.amountCents !== event.amountCents) {
    return { recorded: false, reason: "amount mismatch" };
  }

  /**
   * What is still owed, read before this payment joins the total — the only
   * way to tell whether *this* payment is the one that goes over.
   *
   * Credit notes count beside the payments, and so does a discount already
   * taken for paying early: both reduce what the invoice asks for without any
   * money arriving, and a card payment that ignored them would settle an
   * invoice twice over.
   */
  const before = await db
    .select({ amountCents: schema.payments.amountCents })
    .from(schema.payments)
    .where(
      and(
        eq(schema.payments.invoiceId, invoice.id),
        eq(schema.payments.organizationId, orgId),
      ),
    );
  const paidBeforeCents = before.reduce((s, p) => s + p.amountCents, 0);
  const creditedCents =
    (await creditedAgainst(orgId, [invoice.id])).get(invoice.id) ?? 0;
  /*
   * Asked of `invoiceState`, which is the question the portal page and both
   * checkout routes ask — rather than a second sum that looks like it.
   *
   * This was written out longhand, and longhand knew nothing about the
   * invoice's own status. An invoice voided between a checkout page opening
   * and the customer paying was still owed its whole face value here, so the
   * payment credited a receivable the void had already reversed — driving it
   * negative — and the status written below quietly un-voided the invoice.
   * Nothing is owed on a void or a draft. The money still arrived, and the
   * overpayment path below is already the right home for money that settles
   * nothing: a liability the business has to give back.
   */
  const owedBeforeCents = invoiceState(
    invoice,
    paidBeforeCents,
    creditedCents,
  ).balanceDue;

  let appliedCents = event.amountCents;
  let overCents = 0;
  let asCredit = false;
  if (event.amountCents > owedBeforeCents) {
    const [settings] = await db
      .select({
        overpaymentPolicy: schema.invoicingSettings.overpaymentPolicy,
      })
      .from(schema.invoicingSettings)
      .where(eq(schema.invoicingSettings.organizationId, orgId))
      .limit(1);
    // A credit is held *for* somebody; an invoice with no customer on it has
    // nobody to hold one for, which is the same refusal Core's route makes.
    asCredit =
      (settings?.overpaymentPolicy ?? "refuse") === "credit" &&
      Boolean(invoice.contactId);
    appliedCents = owedBeforeCents;
    overCents = event.amountCents - appliedCents;
  }

  const received = new Date();
  const paidCents = paidBeforeCents + appliedCents;
  // The same one computation again, so the badge this writes and the balance
  // the receipt quotes cannot disagree with the page the customer paid from.
  // A void or a draft comes back as itself: a payment never un-voids anything.
  const { status, balanceDue } = invoiceState(
    invoice,
    paidCents,
    creditedCents,
  );

  /**
   * Two rates, and the gap between them.
   *
   * Receivable was recorded at the rate the day the invoice was raised, so it
   * has to clear at that rate or the debt never fully leaves the balance
   * sheet. The cash that actually arrived is worth what it is worth today.
   * When the rate has moved between those two days the two figures differ, and
   * the difference is neither income the business earned nor a cost it chose —
   * it is currency, and it goes to the exchange account both halves of the
   * ledger already use.
   *
   * This path had none of it. An invoice raised in one currency and settled by
   * card in another put cash in the books at a rate it was never received at,
   * and nothing downstream ever questioned the number. The arithmetic is
   * Core's — `rateOn`, `toBaseCents` and `exchangeAccount`, called rather than
   * copied, because two implementations of this is how the sales and purchase
   * sides came to answer the same question differently.
   */
  const issuedRate = invoice.rateMicro ?? RATE_SCALE;
  const paidRate =
    (await rateOn(orgId, invoice.currency, received)) ?? issuedRate;
  // From the running total of what has settled it, so the payment that
  // finishes the invoice clears exactly the receivable it raised.
  const clearedCents = clearedInBase(
    issuedRate,
    paidBeforeCents + creditedCents + invoice.earlyDiscountTakenCents,
    appliedCents,
  );
  const cashCents = toBaseCents(event.amountCents, paidRate);
  const appliedCashCents = toBaseCents(appliedCents, paidRate);
  // Off the applied portion only: the overpaid part was never valued at the
  // invoice's issued rate, so there is no drift to record for it. What is
  // left of the cash is the liability below, which keeps the entry balanced
  // by construction rather than by a second rounding argument.
  const drift = appliedCashCents - clearedCents;
  const overBaseCents = cashCents - appliedCashCents;

  /*
   * Every account resolved before the transaction opens.
   *
   * `ensureAccount` reads and may insert on its own connection, so a
   * transaction that waited on one would be holding the payment row while it
   * did. Core's own payments route does the same, in the same order.
   */
  const [cash, ar] = await Promise.all([
    // A card charge waits with the processor until it pays out; it is not
    // cash, and it is not in the bank yet.
    moneyAccount(orgId, { provider: "stripe" }),
    ensureAccount(orgId, CORE_ACCOUNTS.accountsReceivable),
  ]);
  const exchange = drift !== 0 ? await exchangeAccount(orgId) : null;
  /*
   * What Stripe kept, which never reaches the bank.
   *
   * The charge went into Payments in Transit gross and the payout arrives net,
   * so with no fee posted the difference sat in transit for good and nobody
   * could clear it. Its own entry, out of transit, at the rate the payment
   * was taken at. A fee Stripe has not reported yet posts nothing rather than
   * a guess.
   */
  const feeCents =
    confirmed.feeCents && confirmed.feeCents > 0
      ? toBaseCents(confirmed.feeCents, paidRate)
      : 0;
  const fees =
    feeCents > 0 ? await ensureAccount(orgId, CORE_ACCOUNTS.paymentFees) : null;
  const held =
    overBaseCents !== 0
      ? await ensureAccount(
          orgId,
          asCredit ? CORE_ACCOUNTS.customerCredits : UNAPPLIED_PAYMENTS,
        )
      : null;

  /**
   * The payment, the status it produces, the entry and the subsidiary ledger
   * behind it — one event, one commit.
   *
   * These were four separate writes with a compensating delete around them: if
   * the posting threw, the payment row was removed and everything else stood.
   * `postJournalEntry` refuses a date inside a closed period, so a card
   * payment taken after the books were closed through today left the invoice
   * reading `paid`, no payment row behind it, and nothing in the ledger at
   * all — and if the failure came after the entry instead, the books held an
   * entry sourced `payment:<id>` for a payment row the compensation had just
   * deleted. The row recording money arriving lives or dies with the posting;
   * that is not something a `catch` can arrange, and Core's own payments route
   * stopped trying some time ago.
   */
  try {
    await db.transaction(async (tx) => {
      /*
       * Asked again with the invoice's row locked: that this session is not
       * already recorded, and that nothing else has been paid since the
       * figures above were read. Both were reads on their own connection, so
       * two deliveries of one payment — or two payments — landing together
       * both passed them and both posted. A balance that moved is thrown, so
       * the platform hands the event back and the retry works it out again.
       */
      await lockedPayments(
        tx,
        orgId,
        invoice.id,
        event.reference,
        paidBeforeCents,
        invoice.status,
      );
      const [row] = await tx
        .insert(schema.payments)
        .values({
          organizationId: orgId,
          invoiceId: invoice.id,
          // Only what actually settles this invoice. The excess is a liability,
          // never a payment against a debt this one has already cleared —
          // receivable going negative is the failure Core's route names.
          amountCents: appliedCents,
          method: "stripe",
          gatewayRef: event.reference,
          receivedAt: received,
        })
        .returning();
      if (!row) throw new Error("payment insert returned no row");

      await tx
        .update(schema.invoices)
        .set({ status })
        .where(eq(schema.invoices.id, invoice.id));

      await postJournalEntry(
        orgId,
        `Payment for ${invoice.number}`,
        `payment:${row.id}`,
        [
          { accountId: cash, debitCents: cashCents },
          ...(clearedCents !== 0
            ? [{ accountId: ar, creditCents: clearedCents }]
            : []),
          ...(exchange && drift !== 0
            ? [
                drift > 0
                  ? // Worth more than the debt: a gain, credited.
                    { accountId: exchange, creditCents: drift }
                  : // Worth less: a loss, debited.
                    { accountId: exchange, debitCents: -drift },
              ]
            : []),
          ...(held && overBaseCents !== 0
            ? [{ accountId: held, creditCents: overBaseCents }]
            : []),
        ],
        received,
        { tx },
      );
      if (fees) {
        await postJournalEntry(
          orgId,
          `Processing fee on ${invoice.number}`,
          `card-fee:${row.id}`,
          [
            { accountId: fees, debitCents: feeCents },
            { accountId: cash, creditCents: feeCents },
          ],
          received,
          { tx },
        );
      }

      // The subsidiary ledger behind the liability posting above: which customer
      // it is held for, so a later invoice can offer it back.
      if (asCredit && overBaseCents !== 0 && invoice.contactId) {
        await recordCreditMovement(
          {
            organizationId: orgId,
            contactId: invoice.contactId,
            cents: overBaseCents,
            paymentId: row.id,
            invoiceId: invoice.id,
            reason: `Overpayment on invoice ${invoice.number}`,
          },
          { tx },
        );
      }
    });
  } catch (err) {
    if (err instanceof AlreadyRecorded) {
      return { recorded: false, reason: "already recorded" };
    }
    throw err;
  }

  if (overCents > 0 && !asCredit) {
    console.warn(
      `[invoicing] ${invoice.number} was overpaid by ${overCents} cents; it is held in ${UNAPPLIED_PAYMENTS.code} ${UNAPPLIED_PAYMENTS.name} until somebody refunds it, because this business refuses overpayments as credit`,
    );
  }

  // The customer is told their money arrived. A payment that produces silence
  // is the one people email to ask about.
  try {
    if (invoice.contactId) {
      const [contact] = await db
        .select()
        .from(schema.contacts)
        // Org-filtered: a receipt must never mail another business's
        // contact, however the id got onto the invoice.
        .where(
          and(
            eq(schema.contacts.id, invoice.contactId),
            eq(schema.contacts.organizationId, orgId),
          ),
        )
        .limit(1);
      if (contact?.email && contact.portalToken) {
        const business = await businessIdentity(orgId);
        const base = configuredBaseUrl();
        await emailAdapter().send({
          to: contact.email,
          ...receiptEmail({
            number: invoice.number,
            amountCents: event.amountCents,
            currency: invoice.currency,
            balanceCents: Math.max(0, balanceDue),
            businessName: business.name,
            business,
            // This module only loads on Pro, so the business always sends
            // under its own name here.
            sentrelloCredit: false,
            portalUrl: base
              ? `${base}/portal/${contact.portalToken}`
              : undefined,
          }),
        });
      }
    }
  } catch (err) {
    // The payment is recorded either way; a mail failure must not undo it.
    console.error("[invoicing] sending the receipt failed", err);
  }

  return {
    recorded: true,
    appliedCents,
    overpaidCents: overCents,
    heldAsCredit: asCredit,
  };
}

/**
 * The money going back out, which nothing recorded.
 *
 * A customer paid an invoice by card and the business refunded them — in
 * Stripe's dashboard, which is where a refund is actually done. Stripe sent
 * `charge.refunded`, this module recognised only a completed checkout, and
 * the event was dropped. The invoice went on reading paid, the ledger went on
 * holding the cash, and the books said the business had money it had given
 * back. Found 2026-09-28.
 *
 * **It reverses the payment, not the sale.** An invoice records two separate
 * events: the sale put the debt on the receivable, the payment cleared it.
 * Giving the money back undoes the second, so the debt returns and the
 * invoice is owed again — which is the honest answer, because a refund does
 * not by itself say the sale was cancelled. A business that meant to cancel
 * it raises a credit note, which this product already does properly, and the
 * two together leave nothing owed. Reversing the sale here instead would
 * cancel it on the business's behalf and silently drop the tax.
 *
 * Recorded as a payment of a negative amount rather than by deleting the
 * original: what happened is that money arrived and later left, and a row
 * that disappears takes the first half of that with it.
 */
async function recordCardRefund(
  event: InvoiceRefund,
  organizationId: string,
): Promise<{ recorded: boolean; reason?: string }> {
  /*
   * Stripe asked first, and the message believed for nothing but which intent.
   *
   * The invoice and the running total both came off the event body, so a
   * body naming any invoice with a payment on it took that much cash out of
   * the books and reopened the bill. The intent as Stripe holds it carries the
   * invoice our checkout opened it for and what has really been refunded.
   */
  const keys = await stripeKeysFor(organizationId);
  const truth = await confirmRefund(
    event.paymentIntentId,
    keys.secretKey ?? undefined,
  );
  if (!truth) return { recorded: false, reason: "unconfirmed" };

  /*
   * Which invoice, by the shortest route that works.
   *
   * A charge made from 2026-09-28 carries the invoice id on its payment
   * intent, because the checkout session puts it there. Older charges do not,
   * and for those the one hop is intent → session → the payment row that
   * holds the session id as its gateway reference.
   */
  let invoiceId = truth.invoiceId;
  if (!invoiceId) {
    const sessionId = await sessionForIntent(
      event.paymentIntentId,
      keys.secretKey ?? undefined,
    );
    if (!sessionId) return { recorded: false, reason: "no session for intent" };
    const [paidBy] = await db
      .select()
      .from(schema.payments)
      .where(
        and(
          eq(schema.payments.organizationId, organizationId),
          eq(schema.payments.gatewayRef, sessionId),
        ),
      )
      .limit(1);
    if (!paidBy) return { recorded: false, reason: "no payment for session" };
    invoiceId = paidBy.invoiceId ?? undefined;
  }
  if (!invoiceId) return { recorded: false, reason: "no invoice" };

  // Under the organization the event was verified against, as the payment
  // path looks it up: an id from somebody else's books can only miss.
  const [invoice] = await db
    .select()
    .from(schema.invoices)
    .where(
      and(
        eq(schema.invoices.id, invoiceId),
        eq(schema.invoices.organizationId, organizationId),
      ),
    )
    .limit(1);
  if (!invoice) return { recorded: false, reason: "no such invoice" };
  const orgId = invoice.organizationId;
  if (truth.currency !== invoice.currency.toUpperCase()) {
    return { recorded: false, reason: "currency mismatch" };
  }

  // Already recorded: Stripe re-sends `charge.refunded` on every retry, and
  // the reference is the refund's own id so a second, separate refund of the
  // same charge is a different row rather than a duplicate.
  const [seen] = await db
    .select({ id: schema.payments.id })
    .from(schema.payments)
    .where(
      and(
        eq(schema.payments.organizationId, orgId),
        eq(schema.payments.gatewayRef, `refund:${event.reference}`),
      ),
    )
    .limit(1);
  if (seen) return { recorded: false, reason: "already recorded" };

  /*
   * How much of it this refund is, in this invoice's own currency.
   *
   * `amount_refunded` is the running total on the charge, so a second partial
   * refund arrives as the sum of both. What is new is the difference between
   * that and what has already been given back against this invoice.
   */
  const rows = await db
    .select({
      amountCents: schema.payments.amountCents,
      gatewayRef: schema.payments.gatewayRef,
    })
    .from(schema.payments)
    .where(
      and(
        eq(schema.payments.organizationId, orgId),
        eq(schema.payments.invoiceId, invoice.id),
      ),
    );
  const refundedAlready = rows
    .filter((r) => r.gatewayRef?.startsWith("refund:"))
    .reduce((sum, r) => sum + Math.abs(r.amountCents), 0);
  const newlyRefunded = truth.refundedCents - refundedAlready;
  if (newlyRefunded <= 0)
    return { recorded: false, reason: "already recorded" };

  // Never more than actually came in against this invoice: a refund larger
  // than the payments would drive the receivable past the invoice's own face
  // value, which is a debt nobody ever owed.
  const paidCents = rows.reduce((sum, r) => sum + r.amountCents, 0);
  const backCents = Math.min(newlyRefunded, paidCents);
  if (backCents <= 0) return { recorded: false, reason: "nothing was paid" };

  const returned = new Date();
  const creditedCents =
    (await creditedAgainst(orgId, [invoice.id])).get(invoice.id) ?? 0;
  const { status } = invoiceState(
    invoice,
    paidCents - backCents,
    creditedCents,
  );

  /*
   * The two rates again, the other way round.
   *
   * The receivable came off at the rate the invoice was raised at, so it goes
   * back on at that rate or the debt never returns to the figure it was. The
   * cash leaving is worth what it is worth today. Same arithmetic as the
   * payment, same exchange account, opposite signs.
   */
  const issuedRate = invoice.rateMicro ?? RATE_SCALE;
  const refundRate =
    (await rateOn(orgId, invoice.currency, returned)) ?? issuedRate;
  // The same step back off the running total, so a refund puts back what the
  // payment it undoes took off.
  const restoredCents = -clearedInBase(
    issuedRate,
    paidCents + creditedCents + invoice.earlyDiscountTakenCents,
    -backCents,
  );
  const cashOutCents = toBaseCents(backCents, refundRate);
  const drift = cashOutCents - restoredCents;

  // Resolved before the transaction opens, for the reason the payment path
  // gives: a helper that takes its own connection while one is held is a
  // pool of ten deadlocking at eleven.
  const [cash, ar] = await Promise.all([
    // A card charge waits with the processor until it pays out; it is not
    // cash, and it is not in the bank yet.
    moneyAccount(orgId, { provider: "stripe" }),
    ensureAccount(orgId, CORE_ACCOUNTS.accountsReceivable),
  ]);
  const exchange = drift !== 0 ? await exchangeAccount(orgId) : null;

  try {
    await db.transaction(async (tx) => {
      // The payment path's lock and its question, for the refund's own figures:
      // two refunds of one charge landing together both counted from the same
      // total and gave back more than was ever refunded.
      await lockedPayments(
        tx,
        orgId,
        invoice.id,
        `refund:${event.reference}`,
        paidCents,
        invoice.status,
      );
      const [row] = await tx
        .insert(schema.payments)
        .values({
          organizationId: orgId,
          invoiceId: invoice.id,
          amountCents: -backCents,
          method: "stripe",
          gatewayRef: `refund:${event.reference}`,
          receivedAt: returned,
        })
        .returning();
      if (!row) throw new Error("refund insert returned no row");

      await tx
        .update(schema.invoices)
        .set({ status })
        .where(eq(schema.invoices.id, invoice.id));

      await postJournalEntry(
        orgId,
        `Refund of ${invoice.number}`,
        `refund:${row.id}`,
        [
          { accountId: ar, debitCents: restoredCents },
          ...(exchange && drift !== 0
            ? [
                drift > 0
                  ? // More cash went out than the debt was worth: a loss.
                    { accountId: exchange, debitCents: drift }
                  : { accountId: exchange, creditCents: -drift },
              ]
            : []),
          { accountId: cash, creditCents: cashOutCents },
        ],
        returned,
        { tx },
      );
    });
  } catch (err) {
    if (err instanceof AlreadyRecorded) {
      return { recorded: false, reason: "already recorded" };
    }
    throw err;
  }

  return { recorded: true };
}

/** A payment or refund another delivery has already written. */
class AlreadyRecorded extends Error {}

/**
 * The invoice's row locked inside `tx`, and its payments asked again under it.
 *
 * Throws `AlreadyRecorded` when `reference` is already among them, and a plain
 * error when the total is no longer `expectedCents` — the figures this event
 * was worked out from are stale, and the platform retries a thrown handler.
 *
 * The invoice's own status is asked again too. The status these handlers write
 * is worked out from the copy read before the lock, so an invoice voided in
 * between was written back as paid — un-voided, with its receivable credited
 * after the void had already reversed it. Stale is stale whichever figure
 * moved, and the retry reads the void and treats the money as settling
 * nothing.
 */
export async function lockedPayments(
  tx: DbTx,
  orgId: string,
  invoiceId: string,
  reference: string,
  expectedCents: number,
  expectedStatus: string,
): Promise<void> {
  const [locked] = await tx
    .select({ status: schema.invoices.status })
    .from(schema.invoices)
    .where(eq(schema.invoices.id, invoiceId))
    .for("update");
  const rows = await tx
    .select({
      amountCents: schema.payments.amountCents,
      gatewayRef: schema.payments.gatewayRef,
    })
    .from(schema.payments)
    .where(
      and(
        eq(schema.payments.organizationId, orgId),
        eq(schema.payments.invoiceId, invoiceId),
      ),
    );
  if (rows.some((r) => r.gatewayRef === reference)) throw new AlreadyRecorded();
  // After the repeat check, so a second delivery of a payment that has
  // since marked the invoice paid is still answered as already recorded.
  if (locked?.status !== expectedStatus) {
    throw new Error(
      `invoice ${invoiceId} changed while this payment was being recorded`,
    );
  }
  const total = rows.reduce((sum, r) => sum + r.amountCents, 0);
  if (total !== expectedCents) {
    throw new Error(
      `the payments on invoice ${invoiceId} changed while this one was being recorded`,
    );
  }
}

/**
 * What this invoice still asks for, on the day somebody is about to be charged.
 *
 * `invoiceState` is Core's one computation of the balance and the badge, and
 * the shared document page prints "Still due" from it. Both routes below used
 * the total and the payments only, which is a different number in three real
 * cases: a credit note raised against the invoice, a discount already given up
 * for paying early, and an invoice that has been voided or is still a draft —
 * where the balance is nothing at all and there is no bill to pay. A customer
 * reading "Still due $40" and being charged $100 by the button underneath it is
 * the worst thing a payment page can do, and the fix is to ask the same
 * question the page asked rather than a second one that looks like it.
 */
async function owedOn(
  invoice: typeof schema.invoices.$inferSelect,
): Promise<number> {
  const paid = await db
    .select({ amountCents: schema.payments.amountCents })
    .from(schema.payments)
    .where(
      and(
        eq(schema.payments.invoiceId, invoice.id),
        eq(schema.payments.organizationId, invoice.organizationId),
      ),
    );
  const credited =
    (await creditedAgainst(invoice.organizationId, [invoice.id])).get(
      invoice.id,
    ) ?? 0;
  return invoiceState(
    invoice,
    paid.reduce((sum, p) => sum + p.amountCents, 0),
    credited,
  ).balanceDue;
}

export function registerInvoicing(ctx: ModuleContext, proOnly: ProOnly) {
  /*
   * Recurring invoices used to be here as well.
   *
   * Three routes on `/api/recurring-profiles`, writing the same
   * `recurring_profiles` table as Core's `/api/invoicing/recurring` — which is
   * the one the screen calls, the one with tests, and the only one of the two
   * that could delete a profile. Nothing had ever called these, so a second
   * implementation of billing somebody every month sat here untested. Removed
   * 2026-09-05. No data moves: it was always one table.
   */

  /*
   * Credit notes used to be here as well.
   *
   * `POST /api/invoices/:id/credit-notes`, Pro-gated, amount-only: it posted
   * Dr Income / Cr AR and wrote a bare `credit_notes` row, but produced no
   * document a customer could be shown. Core's `POST /api/invoices/:id/credit`
   * in the free invoicing module does the whole job on every instance, Pro
   * included — a real credit-note document with lines and its own number,
   * referencing the invoice, partial amounts. No screen ever called this one,
   * so the Pro gate was fencing off the worse of the two. Removed 2026-09-15.
   * No data moves: nothing anywhere reads the `credit_notes` table it wrote.
   */

  // --- online payments (Stripe primary, per-instance keys) ---

  /**
   * Creates a hosted checkout session for an invoice. The instance owner's own
   * Stripe key is used, so funds go straight to them; Sentrello never touches
   * customer money. The payment row is written when the webhook confirms, not
   * here — an abandoned checkout must not look like a payment.
   */

  /**
   * Stripe telling us an invoice was paid.
   *
   * This module used to own an endpoint of its own for that,
   * `/api/webhooks/stripe/invoices`. Nothing ever pointed a processor at it:
   * connecting one registered exactly one address, the shop's, so a customer
   * who paid an invoice by card had the money taken and the event delivered to
   * a handler that did not recognise it, answered 200, and dropped it. The
   * invoice stayed open and the customer was chased for a bill they had
   * already settled.
   *
   * The platform owns the door now — one address per processor, verified
   * against the connection's own secret, written down before it is dispatched
   * — and a module says it listens. This is invoicing saying so.
   *
   * **Only invoice payments.** Returning true for anything else would be the
   * same bug the other way round: Pro swallowing the shop's event. A checkout
   * session with no `invoice_id` on it belongs to somebody else and is left
   * for them; if nobody takes it, the platform records it unclaimed and says
   * so, which is what silence cost the first time.
   *
   * Not gated on entitlement, deliberately, and the only thing in this file
   * that is not. The loader never registers this module on an instance that
   * was never entitled, so the case this covers is a licence lapsing while
   * money is in flight — and a lapsed licence turning into a customer chased
   * for an invoice they paid is not a smaller failure than an unlicensed
   * feature answering.
   */
  ctx.registerPaymentWebhook?.({
    providers: ["stripe"],
    handle: async (delivery) => {
      let event: InvoicePayment | null;
      let refund: InvoiceRefund | null = null;
      try {
        event = parseInvoicePayment(delivery.raw);
        refund = event ? null : parseInvoiceRefund(delivery.raw);
      } catch {
        // Not JSON, or not a shape this understands. Somebody else's problem,
        // and the platform will say so if it is nobody's.
        return false;
      }

      /*
       * The money going back out.
       *
       * Claimed only when it turns out to be one of ours — a refund against a
       * charge the Shop took is the Shop's, and answering true for it would
       * be Pro swallowing another module's event, which is the bug the
       * comment above this block describes in the other direction.
       */
      if (refund) {
        const back = await recordCardRefund(refund, delivery.organizationId);
        if (back.recorded || back.reason === "already recorded") return true;
        if (
          back.reason === "no payment for session" ||
          back.reason === "no session for intent" ||
          back.reason === "no such invoice" ||
          back.reason === "no invoice"
        ) {
          return false;
        }
        console.warn(
          `[invoicing] a card refund on ${refund.paymentIntentId} was not recorded: ${back.reason}`,
        );
        return false;
      }

      if (!event) return false;

      const result = await recordCardPayment(event, delivery.organizationId);
      // Recognised and acted on. "Already recorded" is this module's own
      // second idempotency guard answering — the event still found its home,
      // so claiming it is the truth.
      if (result.recorded || result.reason === "already recorded") return true;

      /*
       * Recognised, and refused. Left unclaimed on purpose: the platform
       * records it with no claimant and puts it on the connections screen,
       * which is the difference between this and the 200 that started all of
       * this. Anything that might come right on a retry — Stripe unreachable,
       * the ledger refusing the entry — throws instead, and the platform hands
       * the record back so the retry is a real one.
       */
      console.warn(
        `[invoicing] a card payment for invoice ${event.invoiceId} was not recorded: ${result.reason}`,
      );
      return false;
    },
  });

  /** The portal's own limit, matched so one visitor shares one window. */
  const PORTAL_LIMIT = 30;
  const PORTAL_WINDOW_MS = 60_000;

  /**
   * Paying from the customer's own portal page.
   *
   * The customer has no account — the token in their link is the credential,
   * the same one the page itself is behind. The invoice must belong to that
   * token's contact, so a valid token cannot be pointed at somebody else's
   * bill by editing the id in the form.
   *
   * This lives in Pro because taking card payments is a Pro feature; a Free
   * instance renders the same page without the button.
   */
  ctx.app.post("/portal/:token/pay/:invoiceId", proOnly, async (c) => {
    /*
     * The same limit its neighbours carry, and it had none.
     *
     * Every other portal-token route in Core rate-limits before it touches
     * the database — the token is 32 random bytes so guessing is hopeless,
     * and the limit is not against that. It is against a public path doing
     * database work on every hit, on a box that is often the smallest one
     * the customer could rent. This route does more of it than any of them:
     * it reads an invoice, then reaches a payment provider.
     *
     * Found in the 27 September parity re-walk. The window is shared with
     * the portal page itself deliberately — somebody hammering the pay
     * button is hammering the same instance.
     */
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

    const contact = await contactByPortalToken(
      c.req.param("token"),
      callerKey(c),
    );
    if (!contact) return c.notFound();

    const [invoice] = await db
      .select()
      .from(schema.invoices)
      .where(
        and(
          eq(schema.invoices.id, c.req.param("invoiceId")),
          eq(schema.invoices.organizationId, contact.organizationId),
          eq(schema.invoices.contactId, contact.id),
          /*
           * The bills the portal page lists, and nothing it does not. A
           * credit note is stored positive and "open", so without this its
           * id opened a checkout for money the business owes the customer;
           * an invoice in the bin could be paid as well.
           */
          eq(schema.invoices.kind, "invoice"),
          isNull(schema.invoices.deletedAt),
        ),
      )
      .limit(1);
    if (!invoice) return c.notFound();

    const balanceDue = await owedOn(invoice);
    if (balanceDue <= 0) {
      // Settled, credited in full, voided or never sent: send them back to the
      // page rather than charging again, or at all.
      return c.redirect(`/portal/${c.req.param("token")}`, 303);
    }

    /*
     * The configured address, never the one this request named. The Host
     * header is whatever the caller typed, so building the way back from it
     * let anybody who could reach the server choose where the card page sends
     * a customer after paying. Unset, it is the address sign-in already
     * assumes, which is the default `createCheckoutSession` uses too.
     */
    const base = baseUrl();
    const keys = await stripeKeysFor(invoice.organizationId);
    const session = await createCheckoutSession(
      {
        amountCents: balanceDue,
        currency: invoice.currency,
        invoiceNumber: invoice.number,
        invoiceId: invoice.id,
        // Back to the page they came from, the only one they can open.
        returnUrl: `${base}/portal/${c.req.param("token")}`,
      },
      keys.secretKey ?? undefined,
    );
    if (!session) {
      console.error(
        "[invoicing] no payment provider configured for the portal",
      );
      return c.redirect(`/portal/${c.req.param("token")}`, 303);
    }

    // 303 so the browser follows with GET; the form post is finished.
    return c.redirect(session.url, 303);
  });

  ctx.app.post(
    "/api/invoices/:id/checkout",
    requireSession(),
    requirePermission({ invoicing: ["send"] }),
    proOnly,
    async (c) => {
      const orgId = activeOrganizationId(c.get("session"));
      const [invoice] = await db
        .select()
        .from(schema.invoices)
        .where(
          and(
            eq(schema.invoices.id, c.req.param("id")),
            eq(schema.invoices.organizationId, orgId),
            // As the portal: a credit note is owed to the customer, not by them.
            eq(schema.invoices.kind, "invoice"),
            isNull(schema.invoices.deletedAt),
          ),
        )
        .limit(1);
      if (!invoice) return c.json({ error: "not found" }, 404);

      const balanceDue = await owedOn(invoice);
      if (balanceDue <= 0) {
        return c.json({ error: "invoice is already settled" }, 400);
      }

      const session = await createCheckoutSession(
        {
          amountCents: balanceDue,
          currency: invoice.currency,
          invoiceNumber: invoice.number,
          invoiceId: invoice.id,
        },
        (await stripeKeysFor(orgId)).secretKey ?? undefined,
      );
      if (!session) {
        return c.json({ error: "no payment provider configured" }, 503);
      }
      return c.json({ checkoutUrl: session.url, provider: session.provider });
    },
  );
}
