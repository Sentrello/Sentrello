import { expect, test } from "bun:test";
import { subscriptionsPage } from "./portal-page";
import type { SubscriptionRow } from "./portal-page-types";

/**
 * What a subscriber reads a price as, which follows the business that set it.
 *
 * `en-US` for everybody wrote a German gym's monthly fee as `€49.00` on a page
 * that gym sends its own members — the American way of writing a European
 * figure, where Germany reads `49,00 €`. The seller priced it, so the seller's
 * country decides how it is written; the reader's browser does not come into
 * it, because two members in two countries should not be shown different
 * versions of the same bill.
 */
const row: SubscriptionRow = {
  id: "s1",
  name: "Membership",
  status: "active",
  interval: "monthly",
  intervalCount: 1,
  quantity: 1,
  unitPriceCents: 127997,
  currency: "EUR",
  nextRunAt: null,
  cancelAt: null,
  trialEndsAt: null,
};

const page = (locale?: string, currency = "EUR") =>
  subscriptionsPage({
    businessName: "A business",
    customerName: "Someone",
    rows: [{ ...row, currency }],
    allowPause: true,
    accountUrl: null,
    locale,
  }).replace(/\p{Zs}/gu, " ");

test("the price is written the way the business writes it", () => {
  expect(page("de-DE")).toContain("1.279,97 €");
  expect(page("en-GB", "GBP")).toContain("£1,279.97");
});

/** A business that has not said where it is keeps what it had. */
test("no locale is not a reason to change anybody's bill", () => {
  expect(page(undefined, "USD")).toContain("$1,279.97");
});

/**
 * Run something with the machine's clock somewhere else.
 *
 * The only way to see this fault. `bun test` runs in UTC here and in UTC in
 * CI, so a page built from the runtime's zone gives the right answer on both
 * and the wrong one on every host in the first market we sell to. Restored by
 * assignment rather than `delete`, which leaves Bun unable to honour the next
 * change at all.
 */
function inZone<T>(tz: string, fn: () => T): T {
  const was =
    process.env.TZ ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  process.env.TZ = tz;
  try {
    return fn();
  } finally {
    process.env.TZ = was;
  }
}

/**
 * Three dates a customer opens this page to read, and all three name a day.
 *
 * `trialEndsAt` and `nextRunAt` are written as midnight UTC by every door that
 * writes them — `dayFrom` on the two routes that accept one, `dayIn(now, zone)`
 * when nobody typed one, `nextRun` stepping UTC fields from there. The only
 * `cancelAt` that ever reaches a card is the end of a period already paid for,
 * which is that same `nextRunAt`; an immediate cancellation writes a moment and
 * is never printed, because the row is then `cancelled` and the card says
 * "Ended" instead.
 *
 * So the label comes from the stored UTC fields, and asking for a zone would be
 * this bug in a politer form. `toDateString()` asked the machine: in Denver a
 * trial ending on 14 October read "Tue Oct 13" — the page a subscriber opens to
 * find out when their trial ends, telling them it ended a day before it did.
 */
test("the dates a subscriber reads are the days that were stored", () => {
  const stored = "2026-10-14T00:00:00Z";
  const page = inZone("America/Denver", () =>
    subscriptionsPage({
      businessName: "A business",
      customerName: "Someone",
      rows: [
        {
          ...row,
          id: "trial",
          status: "trialing",
          trialEndsAt: new Date(stored),
        },
        { ...row, id: "leaving", cancelAt: new Date(stored) },
        { ...row, id: "renewing", nextRunAt: new Date(stored) },
      ],
      allowPause: true,
      accountUrl: null,
    }),
  );

  expect(page).toContain("<dt>Free until</dt><dd>Oct 14, 2026</dd>");
  expect(page).toContain("<dt>Ends</dt><dd>Oct 14, 2026</dd>");
  expect(page).toContain("<dt>Next payment</dt><dd>Oct 14, 2026</dd>");
  // What the machine would have said, stated so the difference is visible.
  expect(inZone("America/Denver", () => new Date(stored).toDateString())).toBe(
    "Tue Oct 13 2026",
  );
  expect(page).not.toContain("Oct 13");
});

/**
 * The card link, which this page is half sold on.
 *
 * `/portal/:token/autopay` has been built and reachable since autopay shipped
 * and nothing linked to it, so "update the card without emailing anybody" meant
 * knowing an address. Offered only when there is a processor to save a card at:
 * that route redirects straight back here without one, and a link that returns
 * you to the page you pressed it on reads as a fault rather than as an answer.
 */
test("the card link is offered when there is somewhere for a card to go", () => {
  const withCard = subscriptionsPage({
    businessName: "A business",
    customerName: "Someone",
    rows: [row],
    allowPause: true,
    accountUrl: null,
    cardUrl: "/portal/abc/autopay",
  });
  expect(withCard).toContain("/portal/abc/autopay");
  expect(withCard).toContain("Change the card");

  const without = subscriptionsPage({
    businessName: "A business",
    customerName: "Someone",
    rows: [row],
    allowPause: true,
    accountUrl: null,
    cardUrl: null,
  });
  expect(without).not.toContain("autopay");
  expect(without).not.toContain("Change the card");
});

/**
 * What the next invoice comes to, which is not the price at the top of the card.
 *
 * The card has always said "Membership, €1,279.97 monthly" and "Next payment,
 * 1 December". Neither of those is the amount: the price is before tax, and a
 * business quoting net charges more than the figure it advertises. So the
 * commonest question a customer opens this page with — what am I about to pay —
 * was the one thing on the page they had to work out for themselves.
 *
 * The figure comes from the same function the nightly billing run obeys, which
 * is why it is the invoice rather than an estimate of one.
 */
test("the card says what the next invoice comes to, with the tax in it", () => {
  const html = subscriptionsPage({
    businessName: "A business",
    customerName: "Someone",
    rows: [
      {
        ...row,
        currency: "GBP",
        nextRunAt: new Date("2026-12-01T00:00:00.000Z"),
        next: {
          money: { taxCents: 20_000, totalCents: 120_000 },
          period: {
            from: new Date("2026-12-01T00:00:00.000Z"),
            to: new Date("2027-01-01T00:00:00.000Z"),
          },
          says: "Membership for Dec 1, 2026 to Jan 1, 2027.",
        },
      },
    ],
    allowPause: true,
    accountUrl: null,
    locale: "en-GB",
  }).replace(/\p{Zs}/gu, " ");

  expect(html).toContain("Next invoice");
  expect(html).toContain("£1,200.00");
  expect(html).toContain("including £200.00 tax");
});

/**
 * And where nothing will be billed, it says so rather than showing nought.
 *
 * A trial that has not ended, a pause, the last period of a subscription that
 * is leaving: three states where "0.00" would be a lie and a blank would be a
 * fault. The sentence is the one the billing run would give.
 */
test("a card with nothing to bill says why instead of showing a figure", () => {
  const html = subscriptionsPage({
    businessName: "A business",
    customerName: "Someone",
    rows: [
      {
        ...row,
        status: "trialing",
        trialEndsAt: new Date("2026-12-15T00:00:00.000Z"),
        next: {
          money: null,
          period: null,
          says: "Free until Dec 15, 2026. The first invoice is raised the day the trial ends, not before.",
        },
      },
    ],
    allowPause: true,
    accountUrl: null,
  });

  expect(html).toContain("Next invoice");
  expect(html).toContain("The first invoice is raised the day the trial ends");
  expect(html).not.toContain("0.00");
});

/** A caller that never planned one gets the card it always got. */
test("a row with no plan on it draws no next-invoice line", () => {
  const html = subscriptionsPage({
    businessName: "A business",
    customerName: "Someone",
    rows: [row],
    allowPause: true,
    accountUrl: null,
  });
  expect(html).not.toContain("Next invoice");
});

/**
 * A metered customer reads how much they have used on their own page.
 *
 * It is the commonest question they have and the part of the next invoice that
 * is still moving. Without it the only way to answer "how many calls have I
 * made" is to email the business, which is what this page exists not to be.
 */
test("the card shows what has been used, and what it has come to", () => {
  const html = subscriptionsPage({
    businessName: "A business",
    customerName: "Someone",
    rows: [
      {
        ...row,
        currency: "GBP",
        nextRunAt: new Date("2026-12-01T00:00:00.000Z"),
        next: {
          money: { taxCents: 0, totalCents: 5_000 },
          period: {
            from: new Date("2026-12-01T00:00:00.000Z"),
            to: new Date("2027-01-01T00:00:00.000Z"),
          },
          says: "Hosting for Dec 1, 2026 to Jan 1, 2027.",
          usage: [
            {
              meter: "API calls",
              counts: [{ unit: "call", label: "API calls", quantity: 1_600 }],
              amountCents: 3_000,
            },
          ],
        },
      },
    ],
    allowPause: true,
    accountUrl: null,
    locale: "en-GB",
  }).replace(/\p{Zs}/gu, " ");

  expect(html).toContain("API calls");
  expect(html).toContain("1,600 calls");
  expect(html).toContain("£30.00");
});
