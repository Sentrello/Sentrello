/**
 * Payment providers, per instance. Keys belong to the instance owner — Sentrello
 * is never the merchant of record for end-user invoicing; our own Stripe
 * account is only for selling Sentrello itself.
 *
 * Deliberately a `fetch` call rather than the Stripe SDK: one endpoint does not
 * justify the dependency in a bundle customers download.
 */

import { baseUrl } from "@sentrello/db/base-url";

export interface CheckoutRequest {
  amountCents: number;
  currency: string;
  invoiceNumber: string;
  invoiceId: string;
  /**
   * Where the customer lands afterwards.
   *
   * They have no account, so this has to be a page they can actually open.
   * The default was an admin path, which meant paying an invoice ended on a
   * sign-in form — found by paying one.
   */
  returnUrl?: string;
}

export interface CheckoutSession {
  url: string;
  provider: "stripe";
}

/**
 * Overridable so a test can point at a local server, and for no other reason —
 * unset everywhere real. The same escape hatch the SDK's provider carries, for
 * the same reason: without it the only way to exercise this file is to talk to
 * Stripe, so the path a customer's money actually takes gets tested by hand or
 * not at all. Read per call rather than once at import, because the module is
 * loaded long before any test runs.
 */
const api = () => process.env.STRIPE_API_BASE || "https://api.stripe.com/v1";

export async function createCheckoutSession(
  req: CheckoutRequest,
  key = process.env.STRIPE_SECRET_KEY,
): Promise<CheckoutSession | null> {
  if (!key) return null;
  if (!Number.isInteger(req.amountCents) || req.amountCents <= 0) {
    throw new Error("amountCents must be a positive integer");
  }

  const back = req.returnUrl ?? `${baseUrl()}/`;
  const form = new URLSearchParams({
    mode: "payment",
    success_url: `${back}?paid=1`,
    cancel_url: back,
    "line_items[0][quantity]": "1",
    "line_items[0][price_data][currency]": req.currency.toLowerCase(),
    "line_items[0][price_data][unit_amount]": String(req.amountCents),
    "line_items[0][price_data][product_data][name]": `Invoice ${req.invoiceNumber}`,
    "metadata[invoice_id]": req.invoiceId,
    /*
     * And on the payment intent, which is what a refund is against.
     *
     * Session metadata does not reach the charge. So when a business refunded
     * an invoice in Stripe's dashboard, `charge.refunded` arrived naming a
     * payment intent and nothing else, and finding the invoice meant asking
     * Stripe which session had paid that intent. It still does, for charges
     * made before this line existed. Everything from here carries the answer.
     */
    "payment_intent_data[metadata][invoice_id]": req.invoiceId,
  });

  const res = await fetch(`${api()}/checkout/sessions`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${key}`,
      "content-type": "application/x-www-form-urlencoded",
    },
    body: form,
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) {
    throw new Error(
      `stripe checkout failed: ${res.status} ${await res.text()}`,
    );
  }

  const session = (await res.json()) as { url?: string };
  if (!session.url) throw new Error("stripe returned no checkout url");
  return { url: session.url, provider: "stripe" };
}
