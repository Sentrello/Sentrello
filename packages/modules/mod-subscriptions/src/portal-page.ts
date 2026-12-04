import { type Credit, creditFooter } from "@sentrello/db/credit";
import { dayOf } from "@sentrello/db/day";
import {
  CUSTOMER_THEME_CSS,
  type CustomerTheme,
  calendarDay,
  customerThemeSwitch,
  themeAttribute,
} from "@sentrello/module-sdk";
import type { SubscriptionRow } from "./portal-page-types";

/**
 * What a subscriber sees when they follow the link in their account.
 *
 * The route answered JSON and nothing else, and the account page linked to it
 * as "View" — so a customer who clicked it got a wall of braces with the
 * words `unitPriceCents` in it. The JSON was not wrong; it simply had no
 * reader. It still has one: a browser asking for HTML gets this page, and
 * anything asking for JSON gets what it always did.
 *
 * No JavaScript. Each action is a form post to the route that already exists,
 * which means it works in a mail client's browser, on a phone with a bad
 * connection, and with scripts blocked — the three places a customer actually
 * opens a link from an email.
 */

const esc = (s: string) =>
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

/*
 * In the convention the business that bills them writes money in, which is
 * not always the reader's. `en-US` for everybody wrote a German price as
 * `1.279,97 €` backwards — `€1,279.97` — on a page a Berlin gym sent its own
 * members. The seller's country decides, because the seller set the price.
 */
const money = (cents: number, currency: string, locale: string) =>
  new Intl.NumberFormat(locale, { style: "currency", currency }).format(
    cents / 100,
  );

/**
 * A stored day, read as that day — never as the day the machine is having.
 *
 * All three dates on this page hold a day at midnight UTC: `trialEndsAt` and
 * `nextRunAt` are written by `dayFrom` or by `nextRun` stepping UTC fields,
 * and the only `cancelAt` that ever reaches a card is the end of the period
 * already paid for, which is `nextRunAt`. An immediate cancellation writes a
 * moment there, and it is never printed — that row is `cancelled`, so the
 * card shows "Ended" and neither this line nor the next payment.
 *
 * So `dayOf`, not `dayIn`: there is no zone to ask about, and asking would be
 * the bug back again in a politer form — reading a midnight-UTC day in Denver
 * gives the evening before. `toDateString()` did exactly that, and told a
 * customer their trial ran out a day before it did, on the page they open to
 * find out when their trial runs out.
 */
const day = (value: Date | string) => calendarDay(dayOf(new Date(value)));

/** "every month", "every 3 weeks" — what somebody would say out loud. */
export function every(interval: string, count: number): string {
  const unit = interval.replace(/ly$/, "").replace("dai", "day");
  return count === 1 ? `every ${unit}` : `every ${count} ${unit}s`;
}

const WHERE_IT_STANDS: Record<string, string> = {
  active: "Active",
  trialing: "On trial",
  paused: "Paused",
  past_due: "Payment failed",
  unpaid: "Payment failed",
  cancelled: "Ended",
};

const STYLE = `
${CUSTOMER_THEME_CSS}
:root{--warn:#b45309}
@media (prefers-color-scheme: dark){:root:not([data-theme="light"]){--warn:#fbbf24}}
:root[data-theme="dark"]{--warn:#fbbf24}
*{box-sizing:border-box}
body{font:16px/1.6 system-ui,-apple-system,sans-serif;color:var(--ink);background:var(--bg);margin:0;padding:3rem 1.5rem}
main{max-width:36rem;margin:0 auto}
h1{font-size:1.5rem;margin:0 0 .25rem}
.sub{color:var(--muted);margin:0}
.top{display:flex;align-items:flex-start;justify-content:space-between;gap:1rem;margin-bottom:2rem}
section{border:1px solid var(--line);border-radius:.5rem;padding:1.25rem 1.5rem;margin-bottom:1rem}
h2{font-size:1.05rem;margin:0 0 .25rem}
.price{font-size:1.1rem;font-weight:600;margin:0 0 .75rem}
dl{display:flex;flex-wrap:wrap;gap:1.5rem;margin:0 0 1rem}
dt{color:var(--muted);font-size:.8125rem;margin:0}
dd{margin:0;font-weight:600}
.warn{color:var(--warn)}
form{display:inline}
button{font:inherit;padding:.4rem .9rem;border:1px solid var(--line);border-radius:.4rem;background:transparent;color:inherit;cursor:pointer;margin-right:.5rem}
button:hover{border-color:currentColor}
.note{color:var(--muted);font-size:.875rem;margin:.5rem 0 0}
.credit{color:var(--muted);font-size:.8125rem;margin:2rem 0 0}
.credit a{color:var(--muted)}
`;

/** One subscription, and the buttons that apply to it. */
function card(
  row: SubscriptionRow,
  allowPause: boolean,
  locale: string,
): string {
  const each = money(
    (row.unitPriceCents ?? 0) * (row.quantity || 1),
    row.currency,
    locale,
  );
  const ended = row.status === "cancelled";
  const leaving = Boolean(row.cancelAt) && !ended;

  const buttons: string[] = [];
  const button = (action: string, label: string) =>
    `<form method="post" action="${esc(row.id)}"><input type="hidden" name="action" value="${action}"><button type="submit">${label}</button></form>`;

  if (!ended) {
    if (row.status === "paused") {
      buttons.push(button("resume", "Restart it"));
    } else if (allowPause) {
      buttons.push(button("pause", "Pause it"));
    }
    buttons.push(
      leaving
        ? button("uncancel", "Keep it after all")
        : button("cancel", "Cancel it"),
    );
  }

  const facts: string[] = [
    `<dt>Where it stands</dt><dd${row.status === "past_due" || row.status === "unpaid" ? ' class="warn"' : ""}>${esc(WHERE_IT_STANDS[row.status] ?? row.status)}</dd>`,
  ];
  if (row.trialEndsAt && row.status === "trialing") {
    facts.push(`<dt>Free until</dt><dd>${esc(day(row.trialEndsAt))}</dd>`);
  }
  if (leaving && row.cancelAt) {
    facts.push(`<dt>Ends</dt><dd>${esc(day(row.cancelAt))}</dd>`);
  } else if (!ended && row.nextRunAt) {
    facts.push(`<dt>Next payment</dt><dd>${esc(day(row.nextRunAt))}</dd>`);
  }
  /*
   * What the next invoice will come to, rather than the price per period.
   *
   * Not the same number: the price above is before tax, and on a business that
   * quotes net the customer pays more than the figure at the top of this card.
   * The amount comes from the same function the nightly billing run obeys, so
   * this is the invoice, not an estimate of it.
   *
   * Where nothing will be billed — a trial that has not ended, a pause, a
   * subscription whose last period is the one they are in — the sentence says
   * so instead. A figure of 0.00 would be a lie in all three.
   */
  if (!ended && row.next) {
    const due = row.next.money;
    facts.push(
      due && row.next.period
        ? `<dt>Next invoice</dt><dd>${esc(money(due.totalCents, row.currency, locale))}${
            due.taxCents > 0
              ? ` <span class="note">including ${esc(money(due.taxCents, row.currency, locale))} tax</span>`
              : ""
          }</dd>`
        : `<dt>Next invoice</dt><dd>${esc(row.next.says)}</dd>`,
    );
    /*
     * And what they have used, which is the part of that figure still moving.
     *
     * A metered customer's commonest question is "how many have I used", and
     * without this the only way to answer it is to email the business. The
     * amount beside it is why it matters to them.
     */
    for (const used of row.next.usage ?? []) {
      // Grouped the way the business writes numbers, so the count here and the
      // count on the invoice are the same figure spelled the same way.
      const counts = used.counts
        .map(
          (count) =>
            `${new Intl.NumberFormat(locale).format(count.quantity)} ${
              count.quantity === 1 ? count.unit : `${count.unit}s`
            }`,
        )
        .join(", ");
      facts.push(
        `<dt>${esc(used.meter)}</dt><dd>${esc(counts)} <span class="note">${esc(
          money(used.amountCents, row.currency, locale),
        )}${
          used.carrying
            ? " — carried to a later bill, it is under the minimum charge"
            : ""
        }</span></dd>`,
      );
    }
  }

  return `<section>
  <h2>${esc(row.name ?? "Subscription")}</h2>
  <p class="price">${esc(each)} ${esc(every(row.interval, row.intervalCount))}</p>
  <dl>${facts.map((f) => `<div>${f}</div>`).join("")}</dl>
  ${buttons.join("")}
  ${leaving ? '<p class="note">It stays available until then — you have paid for that time.</p>' : ""}
</section>`;
}

export function subscriptionsPage(args: {
  businessName: string;
  customerName: string;
  rows: SubscriptionRow[];
  allowPause: boolean;
  accountUrl: string | null;
  /** Where a card is replaced, when there is a processor to replace it at. */
  cardUrl?: string | null;
  notice?: string;
  /** How the business writes money — `moneyLocale(countryCode)`. */
  locale?: string;
  /** Their own address, so the light-or-dark switch can point back at it. */
  path?: string;
  theme?: CustomerTheme;
  /** The business's credit line, from `creditFor`; none when left out. */
  credit?: Credit | null;
}): string {
  const {
    businessName,
    customerName,
    rows,
    allowPause,
    accountUrl,
    cardUrl,
    notice,
    path,
    theme,
    locale = "en-US",
  } = args;
  const body =
    rows.length === 0
      ? `<p class="sub">You have no subscriptions with us.</p>`
      : rows.map((row) => card(row, allowPause, locale)).join("\n");

  return `<!doctype html><html lang="en"${themeAttribute(theme)}><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<title>Your subscriptions — ${esc(businessName)}</title>
<style>${STYLE}</style>
</head><body><main>
<div class="top">
  <div>
    <h1>Your subscriptions</h1>
    <p class="sub">With ${esc(businessName)}, for ${esc(customerName)}</p>
  </div>
  ${path ? customerThemeSwitch(path, theme) : ""}
</div>
${notice ? `<p class="note">${esc(notice)}</p>` : ""}
${body}
${cardUrl ? `<p class="note"><a href="${esc(cardUrl)}">Change the card these are paid with</a></p>` : ""}
${accountUrl ? `<p class="note"><a href="${esc(accountUrl)}">Everything you have with us</a></p>` : ""}
<p class="sub" style="margin-top:2rem">This page is private to you. Anyone
with the link can see it, so treat it like a bill in the post.</p>
${creditFooter(args.credit ?? null)}
</main></body></html>`;
}
