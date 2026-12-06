import {
  activePaymentAccount,
  type PaymentAccount,
} from "@sentrello/db/payments";
import {
  fromDecimal,
  type PaymentProvider,
  providerFromAccount,
  secrets,
} from "@sentrello/module-sdk";

/**
 * The card connection this shop takes money with.
 *
 * It used to be the Shop's own — its own table, its own settings screen, its
 * own copy of the Stripe and PayPal glue. That was right when the Shop was the
 * only thing that charged anybody, and wrong the moment an invoice grew a Pay
 * Now button: a business has one Stripe account, not one for invoices and
 * another for the shop, and asking somebody to paste the same keys twice is
 * asking them to get one of the two wrong.
 *
 * So the account lives in Core now (`payment_accounts`), it is connected on
 * Settings → Connections, and the provider glue moved into the module SDK.
 * What is left here is the one question the Shop still asks: which account to
 * charge with. Whose shop an event belongs to is Core's to answer now — the
 * processor is pointed at one platform address and the shop declares that it
 * listens, rather than owning a URL of its own.
 */

export type { PaymentAccount };

/**
 * Builds a provider from a stored row, opening its secrets.
 *
 * One line now. The six it replaces were identical to six in Settings — the
 * step that decrypts a secret key and picks a processor, written down twice.
 * They are `providerFromAccount` in the module SDK, which this repository and
 * the public core can both reach, and which is where the till found them
 * rather than making a third copy.
 */
export const providerFrom = (account: PaymentAccount): PaymentProvider =>
  providerFromAccount(account);

/**
 * The connection this shop is using.
 *
 * Exactly one row can be enabled, so there is never a question about which
 * keys a checkout used — and turning on live is what stops a sandbox order
 * being taken for real money.
 */
export async function activeAccount(
  orgId: string,
): Promise<PaymentAccount | null> {
  return activePaymentAccount(orgId);
}

/**
 * What the processor says has been handed back on an order's own payment.
 *
 * A refund announcement used to be believed: its amount moved money out of the
 * books and its reference chose the order. Both are the message's word. This
 * asks the processor, with the business's own key, about the payment *this
 * order* opened — the payment reference stored when the checkout was created,
 * never one taken from the event — so the figure is the processor's running
 * total on our payment and nothing else, in the currency that payment was taken
 * in.
 *
 * Null when the processor answers that it is not this order's payment. Throws
 * when it cannot be asked, so the platform answers 500 and the processor
 * retries: a refund that really happened must not be dropped because Stripe
 * was slow for a moment.
 *
 * Known limit: this is provider glue living in the Shop, because the SDK's
 * `PaymentProvider` has no question for "refunded so far". It belongs there,
 * beside `confirmPaid`, and moves the day that interface grows one.
 */
export async function refundedByProcessor(
  account: PaymentAccount,
  order: { id: string; providerReference: string | null },
): Promise<{ refundedCents: number; currency: string } | null> {
  const reference = order.providerReference;
  if (!reference || !account.secretKey) return null;
  const key = secrets.open(account.secretKey);
  return account.provider === "paypal"
    ? paypalRefunded(account, key, reference, order.id)
    : stripeRefunded(key, reference, order.id);
}

const stripeApi = () =>
  process.env.STRIPE_API_BASE || "https://api.stripe.com/v1";

async function stripeGet(
  key: string,
  path: string,
): Promise<Record<string, unknown>> {
  const res = await fetch(`${stripeApi()}${path}`, {
    headers: { authorization: `Bearer ${key}` },
    signal: AbortSignal.timeout(15_000),
  });
  if (res.status === 404) return {};
  if (!res.ok) throw new Error(`stripe answered ${res.status}`);
  return (await res.json()) as Record<string, unknown>;
}

async function stripeRefunded(
  key: string,
  reference: string,
  orderId: string,
): Promise<{ refundedCents: number; currency: string } | null> {
  let intent: Record<string, unknown> | undefined;
  if (reference.startsWith("cs_")) {
    const session = await stripeGet(
      key,
      `/checkout/sessions/${encodeURIComponent(reference)}?expand[]=payment_intent.latest_charge`,
    );
    const meta = (session.metadata ?? {}) as Record<string, unknown>;
    if (meta.order_id !== orderId) return null;
    intent =
      typeof session.payment_intent === "object" && session.payment_intent
        ? (session.payment_intent as Record<string, unknown>)
        : undefined;
  } else if (reference.startsWith("pi_")) {
    intent = await stripeGet(
      key,
      `/payment_intents/${encodeURIComponent(reference)}?expand[]=latest_charge`,
    );
    const meta = (intent.metadata ?? {}) as Record<string, unknown>;
    if (meta.order_id !== orderId) return null;
  }
  const charge = intent?.latest_charge as Record<string, unknown> | undefined;
  const refunded = charge?.amount_refunded;
  const currency = (charge?.currency ?? intent?.currency) as unknown;
  if (!Number.isInteger(refunded) || typeof currency !== "string") return null;
  return {
    refundedCents: refunded as number,
    currency: currency.toUpperCase(),
  };
}

/**
 * Which hosted checkout a Stripe payment intent belongs to.
 *
 * A refund made at the processor arrives naming the intent, and a hosted
 * checkout order stores the session — so without this hop such a refund found
 * no order at all and was dropped as somebody else's.
 */
export async function sessionForIntent(
  account: PaymentAccount,
  intent: string,
): Promise<string | null> {
  if (account.provider !== "stripe" || !account.secretKey) return null;
  if (!intent.startsWith("pi_")) return null;
  const list = await stripeGet(
    secrets.open(account.secretKey),
    `/checkout/sessions?limit=1&payment_intent=${encodeURIComponent(intent)}`,
  );
  const first = (list.data as { id?: unknown }[] | undefined)?.[0];
  return typeof first?.id === "string" ? first.id : null;
}

async function paypalRefunded(
  account: PaymentAccount,
  secret: string,
  reference: string,
  orderId: string,
): Promise<{ refundedCents: number; currency: string } | null> {
  const base =
    account.mode === "test"
      ? "https://api-m.sandbox.paypal.com"
      : "https://api-m.paypal.com";
  const auth = await fetch(`${base}/v1/oauth2/token`, {
    method: "POST",
    headers: {
      authorization: `Basic ${btoa(`${account.publicKey ?? ""}:${secret}`)}`,
      "content-type": "application/x-www-form-urlencoded",
    },
    body: "grant_type=client_credentials",
    signal: AbortSignal.timeout(15_000),
  });
  if (!auth.ok) throw new Error(`paypal auth failed: ${auth.status}`);
  const token = ((await auth.json()) as { access_token?: string }).access_token;
  if (!token) throw new Error("paypal returned no access token");

  const res = await fetch(
    `${base}/v2/checkout/orders/${encodeURIComponent(reference)}`,
    {
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(15_000),
    },
  );
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`paypal answered ${res.status}`);
  const body = (await res.json()) as {
    purchase_units?: {
      custom_id?: string;
      payments?: {
        captures?: { amount?: { currency_code?: string } }[];
        refunds?: {
          status?: string;
          amount?: { value?: string; currency_code?: string };
        }[];
      };
    }[];
  };
  const unit = body.purchase_units?.[0];
  if (unit?.custom_id !== orderId) return null;
  const currency = unit.payments?.captures?.[0]?.amount?.currency_code;
  if (!currency) return null;
  let refundedCents = 0;
  for (const refund of unit.payments?.refunds ?? []) {
    if (refund.status !== "COMPLETED" || !refund.amount?.value) continue;
    if (refund.amount.currency_code !== currency) return null;
    refundedCents += fromDecimal(refund.amount.value);
  }
  return { refundedCents, currency: currency.toUpperCase() };
}
