import { activePaymentAccount } from "@sentrello/db/payments";
import { secrets } from "@sentrello/module-sdk";

/**
 * The Stripe keys this instance is actually using.
 *
 * They used to be three environment variables, which meant the answer to "how
 * do I take card payments for an invoice" was an SSH session and a restart —
 * something the owner of a small business is never going to do. They are
 * pasted into Settings now, sealed, and stored per organization and per mode.
 *
 * The environment is still read as a fallback, and deliberately: an instance
 * that was taking payments yesterday on `STRIPE_SECRET_KEY` must keep taking
 * them today. A connection saved in the screen wins, because that is the one
 * somebody chose on purpose.
 */

export interface StripeKeys {
  secretKey: string | null;
  webhookSecret: string | null;
}

/**
 * Said once per process, not once per charge.
 *
 * A line per payment is a line nobody reads; a line at the first one is a line
 * that appears in the log next to the first thing that happened.
 */
let announced = false;

function fromEnvironment(): StripeKeys {
  const secretKey = process.env.STRIPE_SECRET_KEY ?? null;

  /*
   * The fallback is deliberate and it was silent, which is a different thing.
   * On 2026-09-05 an instance was found charging cards into a different
   * company's Stripe account: no connection had ever been saved, the
   * environment answered, and nothing anywhere said which account that was.
   * Nobody had done anything wrong — there was simply nowhere to see it.
   *
   * Still not fatal. An instance taking payments yesterday on an environment
   * variable must keep taking them today; that is the whole reason this exists.
   * It just says so now, and Settings → Connections names the account.
   */
  if (secretKey && !announced) {
    announced = true;
    console.warn(
      `[payments] no Stripe connection is saved, so charges use STRIPE_SECRET_KEY (…${secretKey.slice(-4)}). Settings → Connections says which account that is.`,
    );
  }

  return {
    secretKey,
    webhookSecret: process.env.STRIPE_WEBHOOK_SECRET ?? null,
  };
}

/**
 * For a known organization — a customer paying an invoice of theirs.
 */
export async function stripeKeysFor(
  organizationId: string,
): Promise<StripeKeys> {
  const account = await activePaymentAccount(organizationId, "stripe");
  if (!account?.secretKey) return fromEnvironment();

  return {
    secretKey: secrets.open(account.secretKey),
    webhookSecret: account.webhookSecret
      ? secrets.open(account.webhookSecret)
      : null,
  };
}

/*
 * There used to be a `stripeKeysForWebhook` here, for a webhook arriving with
 * no session and no organization. This module no longer answers one: the
 * platform owns a single address per processor, resolves the organization from
 * the enabled connection and verifies the signature against that connection's
 * own secret before any module is offered the event. Removed rather than left
 * beside it, because two things deciding whose secret a payment is checked
 * against is how one of them comes to be wrong.
 */
