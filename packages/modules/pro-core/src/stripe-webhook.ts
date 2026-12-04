/**
 * Recording invoice payments Stripe has actually taken.
 *
 * The checkout session was created here and the customer paid on Stripe's
 * page; without this, the money moved and nothing in the business's own books
 * knew about it — the invoice stayed open, the ledger stayed short, and the
 * customer got chased for a bill they had already settled.
 *
 * The webhook is the only thing that records a payment. A buyer returning to
 * a success URL proves they came back from a checkout page, not that a card
 * was charged.
 */

/*
 * The signature check is not here and never was ours to keep: it lives in the
 * SDK, where the Shop's orders and subscription billing on the control plane
 * use the identical one, and where the platform's payment endpoint now runs it
 * before this file sees anything.
 */

import { stripeFeeFrom } from "@sentrello/module-sdk";

/** Overridable for a test, as in `payments.ts`; unset everywhere real. */
const api = () => process.env.STRIPE_API_BASE ?? "https://api.stripe.com/v1";

export interface InvoicePayment {
  invoiceId: string;
  amountCents: number;
  /** the session id, stored so the same payment is never recorded twice */
  reference: string;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Returns null for anything that is not an invoice actually paid. */
export function parseInvoicePayment(raw: string): InvoicePayment | null {
  const event = JSON.parse(raw) as {
    type?: string;
    data?: { object?: Record<string, unknown> };
  };
  if (event.type !== "checkout.session.completed") return null;

  const session = event.data?.object ?? {};
  // A completed session is not a paid one: delayed methods complete first and
  // settle later, and treating that as payment credits money nobody has.
  if (session.payment_status !== "paid") return null;

  const invoiceId = (session.metadata as { invoice_id?: string } | undefined)
    ?.invoice_id;
  const reference = session.id as string | undefined;
  const amountCents = Number(session.amount_total ?? 0);
  if (
    !invoiceId ||
    // Shaped like one of ours before it is looked up. An invoice id arrives in
    // metadata anybody paying could have written, and handing a value that is
    // not a UUID to the database is an exception rather than a miss — which
    // the platform answers 500 and the processor then retries for ever.
    !UUID.test(invoiceId) ||
    !reference ||
    !Number.isInteger(amountCents) ||
    amountCents <= 0
  ) {
    return null;
  }
  return { invoiceId, amountCents, reference };
}

/**
 * Asks Stripe whether that session was really paid, over an authenticated
 * call, rather than trusting the message that arrived.
 *
 * A signature proves who sent the message. This proves the money exists, which
 * is the question that matters, and it is what stands between a leaked signing
 * secret and free invoices being marked settled.
 */
export async function confirmSessionPaid(
  sessionId: string,
  key = process.env.STRIPE_SECRET_KEY,
): Promise<{
  paid: boolean;
  amountCents?: number;
  feeCents?: number;
  /** The invoice the session was opened for, as Stripe holds it. */
  invoiceId?: string;
  /** Upper case, as an invoice stores it. */
  currency?: string;
}> {
  if (!key || !sessionId.startsWith("cs_")) return { paid: false };

  // With the balance transaction behind the charge, which is where Stripe
  // says what it kept — the same expansion the Shop's confirmation makes.
  const res = await fetch(
    `${api()}/checkout/sessions/${sessionId}?expand[]=payment_intent.latest_charge.balance_transaction`,
    {
      headers: { authorization: `Bearer ${key}` },
      signal: AbortSignal.timeout(15_000),
    },
  );
  /*
   * A processor that could not answer is not a processor saying "not paid".
   *
   * Returning false for both loses the payment. The platform writes the event
   * down before it offers it to anybody, so a delivery that quietly decided
   * nothing had been paid would have its retry deduped against itself and the
   * invoice would stay open with the money taken — the original failure, one
   * layer down. Throwing hands the record back and lets Stripe try again.
   */
  if (!res.ok) {
    throw new Error(
      `Stripe could not be asked about ${sessionId} (HTTP ${res.status})`,
    );
  }

  const session = (await res.json()) as Record<string, unknown> & {
    payment_status?: string;
    amount_total?: number;
    currency?: string;
    metadata?: { invoice_id?: string };
  };
  return {
    paid: session.payment_status === "paid",
    amountCents: session.amount_total,
    feeCents: stripeFeeFrom(session),
    invoiceId: session.metadata?.invoice_id,
    currency: session.currency?.toUpperCase(),
  };
}

/**
 * The other direction, which nothing here had.
 *
 * A customer paid an invoice by card and the business gave the money back —
 * in Stripe's own dashboard, which is where a refund is actually done. Stripe
 * sent `charge.refunded`, the webhook recognised only
 * `checkout.session.completed`, and the event was dropped. So the invoice
 * still read paid, the ledger still held the cash, and the business's books
 * said it had money it had handed back. Nothing anywhere in the product
 * recorded a gateway refund against an invoice. Found 2026-09-28.
 */
export interface InvoiceRefund {
  /** The charge's payment intent, which is how the original session is found. */
  paymentIntentId: string;
  /** The refund's own id, so the same refund is never recorded twice. */
  reference: string;
  /**
   * The total the message says was refunded. Only whether it is a refund at
   * all is read from it: the books take Stripe's own figure, `confirmRefund`.
   */
  refundedCents: number;
}

export function parseInvoiceRefund(raw: string): InvoiceRefund | null {
  const event = JSON.parse(raw) as {
    type?: string;
    data?: { object?: Record<string, unknown> };
  };
  if (event.type !== "charge.refunded") return null;

  const charge = event.data?.object ?? {};
  const paymentIntentId =
    typeof charge.payment_intent === "string" ? charge.payment_intent : null;
  const refundedCents = Number(charge.amount_refunded ?? 0);

  /*
   * The refund id rather than the charge id, because a charge can be refunded
   * twice. Stripe sends the whole charge each time with `amount_refunded`
   * grown, so keying on the charge would record the first refund and silently
   * drop the second.
   */
  const refunds = (charge.refunds as { data?: Record<string, unknown>[] })
    ?.data;
  const latest = refunds?.[refunds.length - 1];
  const reference =
    typeof latest?.id === "string"
      ? latest.id
      : `${charge.id}:${refundedCents}`;

  if (
    !paymentIntentId ||
    !Number.isInteger(refundedCents) ||
    refundedCents <= 0
  ) {
    return null;
  }
  return { paymentIntentId, reference, refundedCents };
}

/**
 * Which checkout session paid a given intent.
 *
 * The payment row holds the session id, because that is what the webhook that
 * recorded it carried. A refund arrives against the charge, and the charge
 * knows its intent — so this is the one hop between them. Asked of Stripe
 * rather than stored, because storing it would be a migration over every
 * instance for a lookup that happens on a refund and never otherwise.
 *
 * Charges made from 2026-09-28 carry the invoice id in their own metadata and
 * never come here. This is for the ones made before that.
 */
export async function sessionForIntent(
  paymentIntentId: string,
  key = process.env.STRIPE_SECRET_KEY,
): Promise<string | null> {
  if (!key || !paymentIntentId.startsWith("pi_")) return null;

  const res = await fetch(
    `${api()}/checkout/sessions?payment_intent=${encodeURIComponent(paymentIntentId)}&limit=1`,
    {
      headers: { authorization: `Bearer ${key}` },
      signal: AbortSignal.timeout(15_000),
    },
  );
  // Thrown rather than answered null, for the reason `confirmSessionPaid`
  // gives: a processor that could not answer is not a processor saying there
  // is no session, and the retry is what saves the record.
  if (!res.ok) {
    throw new Error(
      `Stripe could not be asked which session paid ${paymentIntentId} (HTTP ${res.status})`,
    );
  }
  const body = (await res.json()) as { data?: { id?: string }[] };
  return body.data?.[0]?.id ?? null;
}

/**
 * What Stripe says was given back on a payment intent, asked rather than read
 * off the message.
 *
 * The refund path took the amount and the invoice from the event body, and
 * nothing else stood between a body and the books: a forged or misdirected
 * `charge.refunded` naming any invoice with a payment on it took that cash out
 * of the ledger and reopened the bill. The payment side has asked Stripe since
 * it was written; this is the same question for money going the other way.
 * The running total comes from here, so a body with a larger figure than
 * Stripe's moves nothing beyond what Stripe says was refunded.
 */
export async function confirmRefund(
  paymentIntentId: string,
  key = process.env.STRIPE_SECRET_KEY,
): Promise<{
  refundedCents: number;
  /** From the intent's own metadata, which only our checkout writes. */
  invoiceId?: string;
  currency?: string;
} | null> {
  if (!key || !paymentIntentId.startsWith("pi_")) return null;

  const res = await fetch(
    `${api()}/payment_intents/${encodeURIComponent(paymentIntentId)}?expand[]=latest_charge`,
    {
      headers: { authorization: `Bearer ${key}` },
      signal: AbortSignal.timeout(15_000),
    },
  );
  // Thrown, for the reason `confirmSessionPaid` gives.
  if (!res.ok) {
    throw new Error(
      `Stripe could not be asked about ${paymentIntentId} (HTTP ${res.status})`,
    );
  }
  const intent = (await res.json()) as {
    currency?: string;
    metadata?: { invoice_id?: string };
    latest_charge?: { amount_refunded?: number } | string | null;
  };
  const charge =
    typeof intent.latest_charge === "object" ? intent.latest_charge : null;
  const refundedCents = Number(charge?.amount_refunded ?? 0);
  return {
    refundedCents: Number.isInteger(refundedCents) ? refundedCents : 0,
    // Shaped like one of ours before anything looks it up, as on the way in.
    ...(intent.metadata?.invoice_id && UUID.test(intent.metadata.invoice_id)
      ? { invoiceId: intent.metadata.invoice_id }
      : {}),
    currency: intent.currency?.toUpperCase(),
  };
}
