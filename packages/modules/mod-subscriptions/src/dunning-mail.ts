/**
 * The letters that recover the money.
 *
 * Templates live here rather than in @sentrello/email because they are this
 * module's concern — a core install without Subscriptions has no use for them.
 * The tone is deliberate: a failed card is nearly always an accident (expiry,
 * a reissue, a limit), so the first two letters assume good faith and make
 * paying one click. Only the last one says what happens next, because by then
 * it is true.
 *
 * These are billing mail about money already owed under an agreement the
 * customer made — the same footing as the platform's overdue reminders, which
 * is the consent position already in place: they go to the address the
 * customer gave for billing, and marketing consent (`hasNewsletter`) is
 * neither needed nor checked. Routing a debt notice through the marketing
 * opt-in would let an unticked box silence an invoice.
 */

import { formatMoney } from "@sentrello/email/templates";
import { calendarDay } from "@sentrello/module-sdk";

const escapeHtml = (s: string) =>
  s.replace(
    /[&<>"']/g,
    (ch) =>
      ({
        "&": "&amp;",
        "<": "&lt;",
        ">": "&gt;",
        '"': "&quot;",
        "'": "&#39;",
      })[ch] ?? ch,
  );

function layout(title: string, body: string): string {
  return `<!doctype html><html><body style="font-family:system-ui,sans-serif;line-height:1.5;color:#111">
<h1 style="font-size:18px">${escapeHtml(title)}</h1>
${body}
</body></html>`;
}

/*
 * A retry is an instant, so it is named as the day it falls on where the
 * business is: the one clock both sides of the letter can check. UTC only
 * when the business has not said, never the server's own.
 */
const day = (m: DunningMail, d: Date) =>
  calendarDay(d, m.locale ?? "en-US", {
    day: "numeric",
    month: "long",
    year: "numeric",
    timeZone: m.zone ?? "UTC",
  });

export interface DunningMail {
  businessName: string;
  planName: string;
  invoiceNumber: string;
  amountCents: number;
  currency: string;
  /** Where the customer can pay and change their card. Absent when the instance has no base URL. */
  payUrl?: string | null;
  /** The seller's locale, from `moneyLocale`: CA$ is how a non-Canadian writes it. */
  locale?: string;
  /** The business's timezone, from `timezoneFor`. */
  zone?: string | null;
}

const payBlock = (m: DunningMail) =>
  m.payUrl
    ? `<p><a href="${escapeHtml(m.payUrl)}">Pay now, or update your card</a></p>`
    : "<p>Reply to this email and we will sort it out together.</p>";

const owedLine = (m: DunningMail) =>
  `<p><strong>${escapeHtml(m.planName)}</strong> — ${formatMoney(
    m.amountCents,
    m.currency,
    m.locale,
  )}, invoice ${escapeHtml(m.invoiceNumber)}</p>`;

/** The first letter: the payment did not arrive, and when we will ask again. */
export function paymentFailedEmail(m: DunningMail & { nextTryOn: Date }) {
  return {
    subject: `Your payment to ${m.businessName} didn't go through`,
    html: layout(
      "A payment didn't go through",
      `${owedLine(m)}
<p>This usually just means a card expired or was reissued — nothing has been
cut off. We'll try again on ${day(m, m.nextTryOn)}, or you can settle it now:</p>
${payBlock(m)}`,
    ),
  };
}

/** A scheduled retry found the invoice still unpaid. */
export function paymentRetryEmail(m: DunningMail & { nextTryOn: Date | null }) {
  return {
    subject: `Still unpaid: your ${m.businessName} subscription`,
    html: layout(
      "Your subscription payment is still outstanding",
      `${owedLine(m)}
${payBlock(m)}
${
  m.nextTryOn
    ? `<p style="color:#666;font-size:12px">We'll check again on ${day(m, m.nextTryOn)}.</p>`
    : ""
}`,
    ),
  };
}

/**
 * Asking the customer to put a card on file for automatic collection.
 *
 * The consent story starts here and ends on the processor's page: this
 * letter says plainly what saving a card means, and the page it links to is
 * the processor's own save-a-card form, whose completion is the agreement.
 * Billing mail on the same footing as the rest of this file — it concerns
 * how money owed under an existing agreement is collected, not marketing.
 */
export function cardRequestEmail(m: {
  businessName: string;
  planName: string;
  setupUrl: string;
}) {
  return {
    subject: `Set up automatic payments for your ${m.businessName} subscription`,
    html: layout(
      "Set up automatic payments",
      `<p>To save you paying each invoice for
<strong>${escapeHtml(m.planName)}</strong> by hand, you can put a card on
file. It will be stored by our payment processor — never by us — and charged
automatically each billing period. Ask us at any time to remove it.</p>
<p><a href="${escapeHtml(m.setupUrl)}">Save a card</a></p>`,
    ),
  };
}

/** The last letter: the schedule is exhausted and the subscription is parked. */
export function finalNoticeEmail(m: DunningMail) {
  return {
    subject: `Final notice: your ${m.businessName} subscription is on hold`,
    html: layout(
      "Your subscription is on hold",
      `${owedLine(m)}
<p>We've asked a few times without luck, so your subscription is paused and
won't be billed again. Settle the outstanding invoice and we'll pick it back
up exactly where it left off.</p>
${payBlock(m)}`,
    ),
  };
}
