import { and, db, eq, inArray, isNull, schema, sql } from "@sentrello/db";
import { configuredBaseUrl } from "@sentrello/db/base-url";
import {
  baseCurrency,
  clearedInBase,
  RATE_SCALE,
  toBaseCents,
} from "@sentrello/db/currency";
import { creditBalanceFor } from "@sentrello/db/customer-credit";
import { creditedAgainst } from "@sentrello/db/documents";
import {
  CORE_ACCOUNTS,
  ensureAccount,
  exchangeAccount,
  moneyAccount,
  postJournalEntry,
} from "@sentrello/db/ledger";
import { invoiceStatus } from "@sentrello/db/money";
import { activePaymentAccount } from "@sentrello/db/payments";
import { businessIdentity } from "@sentrello/db/portal";
import { receiptEmail } from "@sentrello/email/templates";
import { secrets, stripeFeeFrom } from "@sentrello/module-sdk";
import { accountUrlFor } from "./account-section";
import { balanceDueCents, type DunningMailer, openCycle } from "./dunning";
import { autopayOptOuts, cardsOnFile, chargeAttempts } from "./schema";

/**
 * Automatic collection: the card is charged when the invoice is raised.
 *
 * That is what a subscription *is* — the customer agreed once, and the money
 * arrives every period without anyone doing anything. Until now this module
 * raised the invoice and waited, which is a recurring invoice with a nicer
 * screen. Automatic collection is the default because it is the product;
 * a plan or an individual subscription can be opted out (a council paying on
 * purchase orders is a real customer too), and an opted-out subscription
 * bills exactly as before: invoice, pay link, patience.
 *
 * ## Where the card comes from, and what consent means
 *
 * The business asks for a card ("Email a card request" on the subscription,
 * or the customer's own portal link), and the customer completes the
 * processor's hosted save-a-card page — the card is typed into the
 * processor's form, which states in the processor's own words that it will
 * be stored and charged for future payments. Completing that page is the
 * consent; nothing here ever sees the number, and what is stored is two
 * opaque references plus the brand and last four for the screens. The
 * business removes the card on the customer's request from the same screen.
 *
 * A subscription with **no card on file** does not fail silently: the
 * invoice goes out with its pay link exactly as an opted-out one does, the
 * screens say "no card" against the subscription, the nightly tally counts
 * it, and if the customer then does not pay, the ordinary dunning cycle
 * opens after the quiet period and chases them — visibly, with letters.
 *
 * ## When the charge happens, and what the customer sees
 *
 * This module's billing run raises the morning's invoices at 02:00; this sweep
 * runs at 03:00. So the customer wakes to an invoice already settled and a
 * receipt beside it — the invoice email (if the profile sends one) says what
 * the period costs, the receipt says it was collected. A failed charge opens
 * the dunning cycle **that same morning** — the decline is the failure
 * signal, and waiting the quiet period would be waiting for information we
 * already have. From there the existing cycle owns it: the retry days try
 * the card again before writing to the customer, recovery is whatever pays
 * the invoice, exhaustion parks the subscription. One flow, not two.
 *
 * ## Idempotency, spelled out
 *
 * Real money, so three independent guards:
 *
 *  1. **A claimed slot per attempt.** `charge_attempts` carries
 *     `UNIQUE (invoice_id, attempt_key)`; the row is claimed before the
 *     processor is called, so a replayed job or second worker finds the slot
 *     taken and does nothing.
 *  2. **The processor's own idempotency key**, derived from the claimed
 *     row's id. A run that dies between sending the request and hearing the
 *     answer re-sends the identical request on its next pass and receives
 *     the original outcome, not a second charge.
 *  3. **An unknown outcome blocks the invoice.** A `charging` row that has a
 *     reference is settled by asking the processor what happened to it. One
 *     that never got a reference and is older than the processor's replay
 *     window is left standing, and no further automatic attempt touches that
 *     invoice — the dunning letters (which carry the pay link) go on
 *     chasing, but "we do not know whether the money moved" is never
 *     answered by charging again.
 *
 * Only Stripe charges off-session today: PayPal's vault is a different
 * shape, and a PayPal-connected business simply reads as "no card on file" —
 * visible on the screens, billing by invoice as before.
 */

/** Overridable for tests, exactly as the SDK's own Stripe glue does. */
const api = () => process.env.STRIPE_API_BASE || "https://api.stripe.com/v1";

export async function stripeCall(
  secretKey: string,
  path: string,
  init: {
    method?: string;
    body?: URLSearchParams;
    idempotencyKey?: string;
  } = {},
): Promise<{ ok: boolean; status: number; body: Record<string, unknown> }> {
  const res = await fetch(`${api()}${path}`, {
    method: init.method ?? "GET",
    headers: {
      authorization: `Bearer ${secretKey}`,
      "content-type": "application/x-www-form-urlencoded",
      ...(init.idempotencyKey
        ? { "idempotency-key": init.idempotencyKey }
        : {}),
    },
    body: init.body,
    signal: AbortSignal.timeout(15_000),
  });
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  return { ok: res.ok, status: res.status, body };
}

export interface ChargeableCard {
  account: { secretKey: string; mode: string };
  card: typeof cardsOnFile.$inferSelect;
}

/**
 * The card this contact can actually be charged with, or the reason not.
 *
 * "Actually" is doing work: the connection must be Stripe (the one processor
 * that charges off-session), and the card must have been vaulted under the
 * keys currently enabled — a sandbox card does not exist to the live
 * account, and offering it would fail in front of nobody at 3am.
 */
export async function chargeableCard(
  orgId: string,
  contactId: string,
): Promise<ChargeableCard | { reason: "no-processor" | "no-card" }> {
  const account = await activePaymentAccount(orgId);
  if (!account?.secretKey || account.provider !== "stripe") {
    return { reason: "no-processor" };
  }
  const [card] = await db
    .select()
    .from(cardsOnFile)
    .where(
      and(
        eq(cardsOnFile.organizationId, orgId),
        eq(cardsOnFile.contactId, contactId),
        eq(cardsOnFile.mode, account.mode),
      ),
    )
    .limit(1);
  if (!card) return { reason: "no-card" };
  return {
    account: { secretKey: secrets.open(account.secretKey), mode: account.mode },
    card,
  };
}

/** Every opt-out this business has, as "kind:refId", one query for a sweep. */
export async function optOutSet(orgId: string): Promise<Set<string>> {
  const rows = await db
    .select({ kind: autopayOptOuts.kind, refId: autopayOptOuts.refId })
    .from(autopayOptOuts)
    .where(eq(autopayOptOuts.organizationId, orgId));
  return new Set(rows.map((r) => `${r.kind}:${r.refId}`));
}

/** Either row alone — the subscription's or its plan's — is a no. */
export function optedOut(
  outs: Set<string>,
  profile: { id: string; planItemId: string | null },
): boolean {
  return (
    outs.has(`subscription:${profile.id}`) ||
    (profile.planItemId !== null && outs.has(`plan:${profile.planItemId}`))
  );
}

/**
 * How long the processor remembers an idempotency key. Past this, re-sending
 * the "same" request could charge afresh, so a stale unresolved attempt is
 * left alone instead.
 */
const REPLAY_WINDOW_MS = 20 * 60 * 60 * 1000;

export type ChargeOutcome =
  | { outcome: "charged"; amountCents: number }
  | { outcome: "failed"; error: string }
  /** Nothing was and nothing will be done by this call; the reason says why. */
  | { outcome: "skipped"; reason: string };

/**
 * Charge one invoice's balance to the contact's saved card, exactly once
 * per attempt slot. Safe to call again with the same key forever.
 */
export async function chargeInvoice(opts: {
  orgId: string;
  profile: { id: string; contactId: string; name: string | null };
  invoice: {
    id: string;
    number: string;
    totalCents: number;
    currency: string;
    contactId: string | null;
  };
  attemptKey: string;
  now: Date;
  mailer: DunningMailer | null;
}): Promise<ChargeOutcome> {
  const { orgId, profile, invoice, attemptKey, now, mailer } = opts;

  const due = await balanceDueCents(orgId, invoice);
  if (due <= 0) return { outcome: "skipped", reason: "already paid" };

  const found = await chargeableCard(orgId, profile.contactId);
  if ("reason" in found) return { outcome: "skipped", reason: found.reason };
  const { account, card } = found;

  /*
   * One outcome per invoice may be in flight or settled-good at a time.
   *
   * Org-scoped, though an invoice id is unique on its own: this select is
   * what decides whether to put a card through, and it read `invoiceId`
   * alone until 28 September — correct only because every caller had already
   * resolved the invoice under an organization. The invariant is that a
   * business query carries the filter itself, and a query that relies on its
   * caller is one refactor from being wrong.
   */
  const priors = await db
    .select()
    .from(chargeAttempts)
    .where(
      and(
        eq(chargeAttempts.organizationId, orgId),
        eq(chargeAttempts.invoiceId, invoice.id),
      ),
    );
  if (priors.some((p) => p.state === "succeeded")) {
    return { outcome: "skipped", reason: "a charge already succeeded" };
  }
  if (
    priors.some((p) => p.state === "charging" && p.attemptKey !== attemptKey)
  ) {
    return { outcome: "skipped", reason: "an attempt's outcome is unknown" };
  }

  let attempt = priors.find((p) => p.attemptKey === attemptKey);
  if (attempt?.state === "failed") {
    return { outcome: "skipped", reason: "this attempt already failed" };
  }
  /** A claim left behind by an earlier run, as opposed to one made now. */
  const resumed = Boolean(attempt);
  if (!attempt) {
    const [claimed] = await db
      .insert(chargeAttempts)
      .values({
        organizationId: orgId,
        profileId: profile.id,
        invoiceId: invoice.id,
        attemptKey,
        amountCents: due,
      })
      // The unique slot is the claim: a second worker finds it taken.
      .onConflictDoNothing({
        target: [chargeAttempts.invoiceId, chargeAttempts.attemptKey],
      })
      .returning();
    if (!claimed) return { outcome: "skipped", reason: "claimed elsewhere" };
    attempt = claimed;
  }

  // Resuming a claim from a run that died: ask, never re-charge blind.
  if (attempt.reference) {
    const res = await stripeCall(
      account.secretKey,
      `/payment_intents/${attempt.reference}`,
    );
    if (!res.ok) {
      return { outcome: "skipped", reason: "could not ask the processor" };
    }
    return settle(attempt, res.body, opts);
  }
  if (
    resumed &&
    attempt.createdAt.getTime() < now.getTime() - REPLAY_WINDOW_MS &&
    attempt.state === "charging"
  ) {
    // A claim from an earlier run, older than the processor's replay
    // window, with no reference: whether
    // the first request ever arrived is unknowable from here, and charging
    // again is the one wrong answer. The row stands, blocking further
    // automatic attempts; the dunning letters keep chasing with the pay
    // link, and the collections screen shows the attempt for a person to
    // reconcile against the processor's dashboard.
    return { outcome: "skipped", reason: "an attempt's outcome is unknown" };
  }

  const res = await stripeCall(account.secretKey, "/payment_intents", {
    method: "POST",
    // The claimed row's id: stable across a crash and re-run, so the
    // processor sees the identical request and answers with the original
    // outcome instead of moving money twice.
    idempotencyKey: `sub-${attempt.id}`,
    body: new URLSearchParams({
      amount: String(due),
      currency: invoice.currency.toLowerCase(),
      customer: card.customerRef,
      payment_method: card.methodRef,
      // The customer is not present; a decline (including "needs
      // authentication") comes back as an error rather than a limbo state.
      off_session: "true",
      confirm: "true",
      // Where Stripe says what it kept, so the fee can be posted with it.
      "expand[]": "latest_charge.balance_transaction",
      description: `Invoice ${invoice.number}`,
      "metadata[invoice_id]": invoice.id,
    }),
  });

  if (!res.ok) {
    const error = res.body.error as
      | { message?: string; payment_intent?: { id?: string } }
      | undefined;
    /*
     * An answer that does not say whether the money moved is not a decline.
     *
     * A 5xx is the processor saying its own request may or may not have
     * completed, and a 409 is another request under this key still running.
     * Both were written down as `failed`, which opened the dunning cycle — and
     * the cycle's first retry asks again under a key of its own, `retry-1`. A
     * card the processor had in fact charged in the morning's run was charged
     * a second time the next day. Left `charging` instead, holding the intent's
     * id when the answer named one, which is the standing a request that timed
     * out already had: a later run asks, and nothing charges blind.
     */
    if (res.status >= 500 || res.status === 409) {
      const unanswered = error?.payment_intent?.id;
      if (unanswered) {
        await db
          .update(chargeAttempts)
          .set({ reference: unanswered })
          .where(
            and(
              eq(chargeAttempts.organizationId, orgId),
              eq(chargeAttempts.id, attempt.id),
              eq(chargeAttempts.state, "charging"),
            ),
          );
      }
      return { outcome: "skipped", reason: "an attempt's outcome is unknown" };
    }
    await db
      .update(chargeAttempts)
      .set({
        state: "failed",
        reference: error?.payment_intent?.id ?? null,
        error: error?.message ?? `the processor answered ${res.status}`,
        settledAt: now,
      })
      .where(
        and(
          eq(chargeAttempts.organizationId, orgId),
          eq(chargeAttempts.id, attempt.id),
        ),
      );
    return {
      outcome: "failed",
      error: error?.message ?? `the processor answered ${res.status}`,
    };
  }
  return settle(attempt, res.body, opts);
}

/** The rate the invoice was raised at; par for one raised at none. */
async function invoiceRate(orgId: string, invoiceId: string): Promise<number> {
  const [row] = await db
    .select({ rateMicro: schema.invoices.rateMicro })
    .from(schema.invoices)
    .where(
      and(
        eq(schema.invoices.organizationId, orgId),
        eq(schema.invoices.id, invoiceId),
      ),
    )
    .limit(1);
  return row?.rateMicro ?? RATE_SCALE;
}

/**
 * An intent the processor has answered for, written into the books.
 *
 * The `UPDATE … WHERE state = 'charging'` is the gate: exactly one caller
 * wins it, and only the winner records the payment and posts the entry — so
 * two workers settling the same intent cannot credit the invoice twice.
 */
async function settle(
  attempt: typeof chargeAttempts.$inferSelect,
  intent: Record<string, unknown>,
  opts: Parameters<typeof chargeInvoice>[0],
): Promise<ChargeOutcome> {
  const { orgId, invoice, now, mailer } = opts;
  const reference = (intent.id as string) ?? attempt.reference ?? "";

  /*
   * Still moving, which is neither answer. A bank debit, or a card the issuer
   * is still deciding on, reports `processing` and lands later as one or the
   * other; calling it a failure opened dunning against money that was about to
   * arrive, and dunning's retry would then take it a second time. The
   * reference is kept, so the next pass asks again.
   */
  if (intent.status === "processing") {
    await db
      .update(chargeAttempts)
      .set({ reference })
      .where(
        and(
          eq(chargeAttempts.organizationId, orgId),
          eq(chargeAttempts.id, attempt.id),
          eq(chargeAttempts.state, "charging"),
        ),
      );
    return { outcome: "skipped", reason: "the payment is still processing" };
  }

  if (intent.status !== "succeeded") {
    const failure =
      ((intent.last_payment_error as { message?: string } | undefined)
        ?.message ??
        `the payment is ${String(intent.status ?? "unresolved")}`) ||
      "declined";
    await db
      .update(chargeAttempts)
      .set({ state: "failed", reference, error: failure, settledAt: now })
      .where(
        and(
          eq(chargeAttempts.organizationId, orgId),
          eq(chargeAttempts.id, attempt.id),
          eq(chargeAttempts.state, "charging"),
        ),
      );
    return { outcome: "failed", error: failure };
  }

  const amountCents =
    typeof intent.amount_received === "number"
      ? intent.amount_received
      : attempt.amountCents;

  /*
   * The intent's id, written down before anything else.
   *
   * The transaction below can still fail, and a rollback takes everything in
   * it away. With the reference on the row, whichever run comes next asks the
   * processor about this intent and settles it, however long after; without
   * it, a run past the replay window would find a claim it could only call
   * unknowable.
   */
  await db
    .update(chargeAttempts)
    .set({ reference })
    .where(
      and(
        eq(chargeAttempts.organizationId, orgId),
        eq(chargeAttempts.id, attempt.id),
        eq(chargeAttempts.state, "charging"),
      ),
    );

  // Found or made before the transaction: neither writes anything the
  // settlement depends on, and an account is the same account on a retry.
  const [cash, ar, rate] = await Promise.all([
    // A card charge, so it waits with the processor until the payout.
    moneyAccount(orgId, { provider: "stripe" }),
    ensureAccount(orgId, CORE_ACCOUNTS.accountsReceivable),
    invoiceRate(orgId, invoice.id),
  ]);
  // At par every step is its own conversion, so only another currency can
  // leave a cent for the exchange account.
  const fx = rate === RATE_SCALE ? null : await exchangeAccount(orgId);
  const fee = stripeFeeFrom({
    payment_intent: intent,
    currency: intent.currency,
  });
  const feeAccount =
    fee && fee > 0
      ? await ensureAccount(orgId, CORE_ACCOUNTS.paymentFees)
      : null;

  /*
   * The win, the payment, the status and the entries — one commit.
   *
   * The flip to `succeeded` is what makes every later pass stand aside, so it
   * cannot commit on its own. It did: a payment insert or a posting that threw
   * after it left the money taken at the processor and nothing on the invoice,
   * and every later pass then answered "a charge already succeeded" without
   * looking further. The invoice stayed open, the customer could pay it again
   * from their portal, and nothing would ever finish the job. Together, a throw
   * anywhere hands the claim back still `charging`, and the next pass asks the
   * processor about the intent above and does the whole of it.
   */
  const settled = await db.transaction(async (tx) => {
    const [won] = await tx
      .update(chargeAttempts)
      .set({ state: "succeeded", reference, settledAt: now })
      .where(
        and(
          eq(chargeAttempts.organizationId, orgId),
          eq(chargeAttempts.id, attempt.id),
          eq(chargeAttempts.state, "charging"),
        ),
      )
      .returning();
    if (!won) return null;

    // The invoice held while what is settled on it is read and added to, so
    // the step this payment clears below is taken from a total that cannot
    // move underneath it.
    const [held] = await tx
      .select({
        earlyDiscountTakenCents: schema.invoices.earlyDiscountTakenCents,
      })
      .from(schema.invoices)
      .where(
        and(
          eq(schema.invoices.organizationId, orgId),
          eq(schema.invoices.id, invoice.id),
        ),
      )
      .for("update");

    /*
     * Belt beside the braces: a payment already carrying this intent is the
     * same money, and must not be taken twice. Each step below is asked on its
     * own and answered by what is missing, so a payment row written by some
     * other path does not stop the entry being posted.
     */
    const [existing] = await tx
      .select({ id: schema.payments.id })
      .from(schema.payments)
      .where(
        and(
          eq(schema.payments.organizationId, orgId),
          eq(schema.payments.gatewayRef, reference),
        ),
      )
      .limit(1);

    let payment = existing;
    if (!payment) {
      const [made] = await tx
        .insert(schema.payments)
        .values({
          organizationId: orgId,
          invoiceId: invoice.id,
          amountCents,
          method: "stripe",
          gatewayRef: reference,
        })
        .returning({ id: schema.payments.id });
      if (!made) throw new Error("payment insert returned no row");
      payment = made;
    }

    /*
     * What the invoice now says it is, from the payments against it — both
     * queries org-scoped. They decide an invoice's status, which is a business
     * fact and not a lookup, and the invariant admits no exception for "safe
     * today".
     */
    const paid = await tx
      .select({
        id: schema.payments.id,
        amountCents: schema.payments.amountCents,
      })
      .from(schema.payments)
      .where(
        and(
          eq(schema.payments.organizationId, orgId),
          eq(schema.payments.invoiceId, invoice.id),
        ),
      );
    // Credit notes settle part of it too, or a credited-then-charged
    // invoice is left reading part paid.
    const creditedCents =
      (await creditedAgainst(orgId, [invoice.id], tx)).get(invoice.id) ?? 0;
    const { status } = invoiceStatus(
      invoice.totalCents,
      paid.reduce((sum, p) => sum + p.amountCents, 0),
      creditedCents,
    );
    await tx
      .update(schema.invoices)
      .set({ status })
      .where(
        and(
          eq(schema.invoices.organizationId, orgId),
          eq(schema.invoices.id, invoice.id),
        ),
      );

    // The money moved: Dr cash / Cr receivables, balanced or it throws. Asked
    // of the ledger rather than inferred from the payment row.
    const source = `payment:${payment.id}`;
    const [posted] = await tx
      .select({ id: schema.journalEntries.id })
      .from(schema.journalEntries)
      .where(
        and(
          eq(schema.journalEntries.organizationId, orgId),
          eq(schema.journalEntries.source, source),
        ),
      )
      .limit(1);
    if (!posted) {
      /*
       * In the books' own currency, at the rate the invoice was raised at, so
       * receivable clears by exactly what it was raised by. This posted the
       * charge at face value, which on a subscription priced in euros put euro
       * cents into a dollar ledger.
       */
      const base = toBaseCents(amountCents, rate);
      /*
       * Receivable clears by the step this payment adds to everything settled
       * before it, not by its own conversion: an invoice paid partly by hand
       * and the rest by card was converted twice, the two roundings need not
       * add up to the one the invoice was raised at, and a paid invoice kept a
       * cent on Receivables. See `clearedInBase`. The cent between the two
       * goes to the exchange account, as it does on the payments route.
       */
      const settledBeforeCents =
        paid.reduce(
          (sum, p) => (p.id === payment.id ? sum : sum + p.amountCents),
          0,
        ) +
        creditedCents +
        (held?.earlyDiscountTakenCents ?? 0);
      const cleared = clearedInBase(rate, settledBeforeCents, amountCents);
      const drift = base - cleared;
      await postJournalEntry(
        orgId,
        `Payment for ${invoice.number}`,
        source,
        [
          { accountId: cash, debitCents: base },
          { accountId: ar, creditCents: cleared },
          ...(fx && drift > 0 ? [{ accountId: fx, creditCents: drift }] : []),
          ...(fx && drift < 0 ? [{ accountId: fx, debitCents: -drift }] : []),
        ],
        undefined,
        { tx },
      );
      /*
       * And what Stripe kept, out of the money in transit: the charge went in
       * gross and the payout arrives net, so with no fee posted the difference
       * stayed there for good. Nothing is posted for a fee not reported yet.
       */
      if (fee && fee > 0 && feeAccount) {
        await postJournalEntry(
          orgId,
          `Processing fee on ${invoice.number}`,
          `card-fee:${payment.id}`,
          [
            { accountId: feeAccount, debitCents: toBaseCents(fee, rate) },
            { accountId: cash, creditCents: toBaseCents(fee, rate) },
          ],
          undefined,
          { tx },
        );
      }
    }
    return { ours: !existing };
  });
  if (!settled) return { outcome: "skipped", reason: "settled elsewhere" };

  // One receipt for one payment: the row was ours to create or it was not.
  // After the commit, so a letter never describes a payment that rolled back.
  if (settled.ours) await sendReceipt(orgId, invoice, amountCents, mailer);

  return { outcome: "charged", amountCents };
}

/** A charge that produces silence is the one people email about. */
async function sendReceipt(
  orgId: string,
  invoice: {
    id: string;
    number: string;
    totalCents: number;
    currency: string;
    contactId: string | null;
  },
  amountCents: number,
  mailer: DunningMailer | null,
) {
  if (!mailer || !invoice.contactId) return;
  try {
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
    const business = await businessIdentity(orgId);
    const base = configuredBaseUrl() ?? "";
    // The receipt already links this invoice's own portal; a subscriber who
    // also buys from the Shop or books appointments has no way to learn that
    // from here otherwise, unlike a lapsed payment — which is why dunning and
    // the one-off card request do not carry this, but a successful renewal
    // does. Given to the builder so it lands inside the page: appended, it
    // followed `</html>`, where a mail client may drop it.
    const accountUrl = await accountUrlFor(orgId, invoice.contactId);
    const { subject, html } = receiptEmail({
      number: invoice.number,
      amountCents,
      currency: invoice.currency,
      // What is left after this payment and every earlier one, and any
      // credit: `amountCents` is the balance charged, not the total.
      balanceCents: Math.max(0, await balanceDueCents(orgId, invoice)),
      businessName: business.name,
      business,
      // Under the business's own name, with the Sentrello credit beneath it,
      // as every email from an instance carries.
      sentrelloCredit: true,
      portalUrl:
        base && contact.portalToken
          ? `${base}/portal/${contact.portalToken}`
          : undefined,
      accountUrl: accountUrl ?? undefined,
    });
    await mailer.send({ to: contact.email, subject, html });
  } catch (err) {
    // The payment is recorded either way; a mail failure must not undo it.
    console.error("[subscriptions] sending the receipt failed", err);
  }
}

/**
 * Credit the business is holding for this customer, spent on what they owe.
 *
 * Money already taken from somebody — an overpayment, or the unused half of a
 * plan they downgraded out of — is theirs, and it comes off the next
 * subscription invoice before a card is touched. That is what makes "credited
 * against the next invoice" a real answer rather than a balance somebody has
 * to remember to spend: the alternative is charging a card in full while
 * holding the customer's own money.
 *
 * Applied before the opt-out check in the sweep below, not after: the credit
 * is owed whichever way the invoice is collected, and a customer who pays on
 * purchase orders is owed it just as much as one who pays by card.
 *
 * Re-running is safe without a claim row, because the money itself is the
 * guard: the second pass reads a smaller balance due and a smaller credit
 * balance, and applies `min(0, …)`. Running beside it is not, which is what
 * the lock below is for.
 */
export async function spendHeldCredit(
  orgId: string,
  invoice: { id: string; number: string; totalCents: number; currency: string },
  contactId: string,
  now: Date,
): Promise<number> {
  const available = await creditBalanceFor(orgId, contactId);
  if (available <= 0) return 0;

  /*
   * Known limit: credit is tracked in the organization's base currency, and
   * applying it to an invoice in another one needs a second FX decision on
   * top of the one made when it was granted — refused rather than guessed at,
   * exactly as the Money module's own apply-credit route refuses it. Upgrade
   * path: convert at today's rate if a business asks for this.
   */
  if (invoice.currency !== (await baseCurrency(orgId))) return 0;

  const due = await balanceDueCents(orgId, invoice);
  if (due <= 0) return 0;
  const applied = Math.min(available, due);

  const paidBefore = invoice.totalCents - due;
  const { status } = invoiceStatus(invoice.totalCents, paidBefore + applied);
  // Resolved before the transaction opens: the chart of accounts is reference
  // data, and fetching it is not part of what has to succeed or fail together.
  const [ar, held] = await Promise.all([
    ensureAccount(orgId, CORE_ACCOUNTS.accountsReceivable),
    ensureAccount(orgId, CORE_ACCOUNTS.customerCredits),
  ]);

  /*
   * Spending somebody's credit is four writes, and it was four commits.
   *
   * The payment row, the movement that takes the credit off their balance,
   * the invoice's new status and the entry that tells the books — with the
   * posting last and outside. A throw there, and a closed accounting period
   * throws exactly there, left the customer's credit spent, the invoice
   * marked paid and the ledger holding a liability the business no longer
   * owed. Nothing re-runs it: the balance is already smaller, so the next
   * sweep sees less credit and a paid invoice and does nothing. The money was
   * gone from the books for good.
   *
   * The ledger's `tx` option is what makes one commit possible. No network
   * call belongs in here — none is made; this is the path that runs *before*
   * a card is touched, which is the whole reason it can be atomic.
   */
  /*
   * "The money itself is the guard" holds for a sweep after another, not one
   * beside it: ten at once all read the same balance before any had written,
   * and a credit of 10.00 paid 25.00 of an invoice. The customer's credit is
   * held for the commit — the same lock Core's apply-credit takes, in its
   * `try` form so a second spender is refused rather than parked on a pool
   * connection — and the two figures this decided on are read again under
   * it. Moved means somebody else spent first; nothing is lost, the next
   * sweep sees what is left.
   */
  const spent = await db.transaction(async (tx) => {
    const [lock] = (await tx.execute(
      sql`select pg_try_advisory_xact_lock(hashtext(${`customer-credit:${orgId}:${contactId}`})) as held`,
    )) as unknown as { held: boolean }[];
    if (
      !lock?.held ||
      (await creditBalanceFor(orgId, contactId)) !== available ||
      (await balanceDueCents(orgId, invoice)) !== due
    ) {
      return false;
    }
    const [row] = await tx
      .insert(schema.payments)
      .values({
        organizationId: orgId,
        invoiceId: invoice.id,
        amountCents: applied,
        method: "credit",
        receivedAt: now,
      })
      .returning();
    if (!row) throw new Error("credit payment insert returned no row");
    // The subsidiary ledger behind the liability posting below: whose credit
    // it was, so the balance a screen offers back is the balance that is left.
    await tx.insert(schema.customerCredits).values({
      organizationId: orgId,
      contactId,
      cents: -applied,
      paymentId: row.id,
      invoiceId: invoice.id,
      reason: `Applied to invoice ${invoice.number}`,
    });
    await tx
      .update(schema.invoices)
      .set({ status })
      .where(
        and(
          eq(schema.invoices.organizationId, orgId),
          eq(schema.invoices.id, invoice.id),
        ),
      );
    // No cash moves and no FX applies: a liability the business already owed
    // this customer becomes a receivable it no longer owes them for.
    await postJournalEntry(
      orgId,
      `Credit applied to ${invoice.number}`,
      `payment:${row.id}`,
      [
        { accountId: held, debitCents: applied },
        { accountId: ar, creditCents: applied },
      ],
      now,
      { tx },
    );
    return true;
  });
  return spent ? applied : 0;
}

/**
 * The morning collection: charge every open subscription invoice whose
 * customer has a card and has not been opted out. The nightly job's body,
 * exported so a test can turn the clock by hand.
 */
export async function runAutopay(
  now: Date,
  mailer: DunningMailer | null,
): Promise<{
  charged: number;
  failed: number;
  /** Auto-collection wanted, no usable card — visible, not silent. */
  noCard: number;
  /** Opted out, or paused/past-due/cancelled: billed by invoice as before. */
  invoiced: number;
  /** Cents of held credit spent before any card was touched. */
  credited: number;
}> {
  const tally = { charged: 0, failed: 0, noCard: 0, invoiced: 0, credited: 0 };

  const candidates = await db
    .select({
      profile: schema.recurringProfiles,
      invoice: schema.invoices,
    })
    .from(schema.recurringPeriods)
    .innerJoin(
      schema.recurringProfiles,
      and(
        eq(schema.recurringPeriods.profileId, schema.recurringProfiles.id),
        eq(
          schema.recurringPeriods.organizationId,
          schema.recurringProfiles.organizationId,
        ),
      ),
    )
    .innerJoin(
      schema.invoices,
      and(
        eq(schema.recurringPeriods.invoiceId, schema.invoices.id),
        eq(
          schema.recurringPeriods.organizationId,
          schema.invoices.organizationId,
        ),
      ),
    )
    .where(
      and(
        eq(schema.recurringProfiles.kind, "subscription"),
        eq(schema.recurringProfiles.active, true),
        inArray(schema.invoices.status, ["open", "partial"]),
        // A filed-away invoice is not a card to charge: this took a payment against a document the business had put in the trash.
        // Filtered on the status alone, a soft delete leaves the status as it
        // was, so nothing here could tell.
        isNull(schema.invoices.deletedAt),
      ),
    );

  /** One opt-out query per business, not per subscription. */
  const outsByOrg = new Map<string, Set<string>>();

  for (const { profile, invoice } of candidates) {
    /*
     * Their own money first, before anything else is decided about this
     * invoice. A downgrade's unused days were credited to this account, and
     * spending them here is what makes that credit land on the next invoice
     * rather than waiting for somebody to notice it. Above the checks below
     * on purpose: the credit is owed whether the subscription bills by card
     * or by invoice, and whether or not it is already being chased.
     */
    tally.credited += await spendHeldCredit(
      profile.organizationId,
      invoice,
      profile.contactId,
      now,
    );

    // A subscription already in dunning belongs to the cycle's own schedule;
    // trying here as well would be the second collection conversation.
    if (profile.status !== "active" && profile.status !== "trialing") {
      tally.invoiced += 1;
      continue;
    }

    let outs = outsByOrg.get(profile.organizationId);
    if (!outs) {
      outs = await optOutSet(profile.organizationId);
      outsByOrg.set(profile.organizationId, outs);
    }
    if (optedOut(outs, profile)) {
      tally.invoiced += 1;
      continue;
    }

    const result = await chargeInvoice({
      orgId: profile.organizationId,
      profile,
      invoice,
      attemptKey: "initial",
      now,
      mailer,
    });
    if (result.outcome === "charged") {
      tally.charged += 1;
    } else if (result.outcome === "failed") {
      // The decline is the failure signal — the dunning cycle opens this
      // morning, not after the quiet period reserved for pay-by-link
      // customers who might simply not have opened their mail yet.
      await openCycle(profile, invoice, now, mailer);
      tally.failed += 1;
    } else if (
      result.reason === "no-card" ||
      result.reason === "no-processor"
    ) {
      tally.noCard += 1;
    }
  }

  return tally;
}
