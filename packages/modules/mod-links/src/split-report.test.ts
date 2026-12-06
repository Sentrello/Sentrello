import { afterAll, beforeAll, expect, test } from "bun:test";
import { auth } from "@sentrello/auth";
import { signUpAsOwner } from "@sentrello/auth/testing";
import { db, eq, schema } from "@sentrello/db";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import { registerForTest } from "@sentrello/module-sdk";
import links from "./index";
import { clicks, events, link as linkTable } from "./schema";

/**
 * Which destination won, which is the only question a split test asks.
 *
 * `clicks.variant_url` has recorded where each visitor was sent since split
 * testing was built, and nothing in any repository ever read it. A business
 * could set two destinations, split the traffic deterministically, and then find
 * every report counting the link as one thing — so the feature could be
 * configured, could run, and could not be concluded.
 *
 * Attributed through the click, because an event knows which click it came from
 * and nothing else knows which destination that click was sent to.
 */
const suffix = crypto.randomUUID().slice(0, 8);
const app = registerForTest(links);
const email = `split-${suffix}@example.test`;
const A = "https://example.test/a";
const B = "https://example.test/b";
let orgId: string;
let headers: Headers;
let linkId: string;

beforeAll(async () => {
  await runModuleMigrations(
    `${import.meta.dir}/../drizzle`,
    "__drizzle_migrations_pro_links",
  );
  const signUp = await signUpAsOwner({
    email,
    password: "correct-horse-battery-staple",
    name: "Owner",
  });
  const cookie = signUp.headers.get("set-cookie");
  if (!cookie) throw new Error("sign-up returned no session cookie");
  headers = new Headers({ cookie, "content-type": "application/json" });

  const org = await auth.api.createOrganization({
    body: { name: `Split ${suffix}`, slug: `split-${suffix}` },
    headers,
  });
  if (!org) throw new Error("could not create organization");
  orgId = org.id;
  await auth.api.setActiveOrganization({
    body: { organizationId: orgId },
    headers,
  });

  const [made] = await db
    .insert(linkTable)
    .values({
      organizationId: orgId,
      key: `split-${suffix}`,
      url: A,
      testVariants: [
        { url: A, percent: 50 },
        { url: B, percent: 50 },
      ],
    })
    .returning();
  linkId = made?.id ?? "";

  // Three to A, one to B. Not a robot: the funnel excludes those.
  const sent: [string, string][] = [
    [`a1-${suffix}`, A],
    [`a2-${suffix}`, A],
    [`a3-${suffix}`, A],
    [`b1-${suffix}`, B],
  ];
  for (const [clickId, variantUrl] of sent) {
    await db.insert(clicks).values({
      organizationId: orgId,
      linkId,
      clickId,
      visitorHash: clickId,
      device: "desktop",
      variantUrl,
    });
  }

  // B converted; A did not. Which is the answer the business is after, and the
  // opposite of what a click count alone would tell them.
  await db.insert(events).values({
    organizationId: orgId,
    kind: "sale",
    linkId,
    clickId: `b1-${suffix}`,
    eventName: "Bought",
    amountCents: 4_500,
    currency: "USD",
  });
});

afterAll(async () => {
  await db.delete(schema.member).where(eq(schema.member.organizationId, orgId));
  await db
    .delete(schema.organizations)
    .where(eq(schema.organizations.id, orgId));
  await db.delete(schema.user).where(eq(schema.user.email, email));
});

const funnel = async (query: string) => {
  const res = await app.request(
    `http://localhost/api/links/analytics/funnel?${query}`,
    { headers },
  );
  expect(res.status).toBe(200);
  return (await res.json()) as {
    clicks: number;
    variants: {
      url: string;
      clicks: number;
      people: number;
      sales: number;
      salesCents: number;
    }[];
  };
};

test("the funnel splits by destination when one link is in scope", async () => {
  const report = await funnel(`linkId=${linkId}`);
  expect(report.clicks).toBe(4);

  const a = report.variants.find((row) => row.url === A);
  const b = report.variants.find((row) => row.url === B);
  expect(a?.clicks).toBe(3);
  expect(a?.people).toBe(3);
  expect(a?.sales).toBe(0);

  // The loser on clicks is the winner on money, which is the whole point.
  expect(b?.clicks).toBe(1);
  expect(b?.sales).toBe(1);
  expect(b?.salesCents).toBe(4_500);

  // Ordered by traffic, so the two rows line up with what was configured.
  expect(report.variants.map((row) => row.url)).toEqual([A, B]);
});

/**
 * And not across a whole account, where it would add up unrelated tests.
 *
 * "Variant B" is a URL, and two campaigns running at once have nothing to do
 * with each other. One list of URLs for the account would be a report that
 * averages separate experiments and reads as though it meant something.
 */
test("no split is reported without a link in scope", async () => {
  const report = await funnel("interval=30d");
  expect(report.variants).toEqual([]);
});

/** A click that was not part of a test is not a variant of anything. */
test("clicks with no variant are left out of the split", async () => {
  await db.insert(clicks).values({
    organizationId: orgId,
    linkId,
    clickId: `plain-${suffix}`,
    visitorHash: `plain-${suffix}`,
    device: "desktop",
  });
  const report = await funnel(`linkId=${linkId}`);
  expect(report.clicks).toBe(5);
  expect(report.variants.reduce((n, row) => n + row.clicks, 0)).toBe(4);
});

/**
 * Two currencies are not one number, and the funnel used to add them.
 *
 * Every revenue figure here summed `amount_cents` straight, and the screen
 * rendered the total in the business's own currency. So a shop taking a €100
 * sale and a $100 sale through the conversion endpoint was shown 200 of its own
 * money — a figure that was never true in any currency, on the one number the
 * module exists to produce.
 *
 * Each event carries the rate it arrived at now, the way an invoice carries the
 * rate it was raised at. A rate recorded next March must not restate what a
 * link earned in October.
 */
test("revenue is the business's own money, not three currencies added up", async () => {
  const half = 500_000; // 0.5 of the base currency to one of whatever this is
  await db.insert(events).values([
    {
      organizationId: orgId,
      kind: "sale",
      linkId,
      clickId: `a1-${suffix}`,
      eventName: "Bought abroad",
      amountCents: 10_000,
      currency: "EUR",
      rateMicro: half,
      externalId: `fx-${suffix}`,
    },
  ]);

  const report = await funnel(`linkId=${linkId}`);
  const a = report.variants.find((row) => row.url === A);
  // Half of ten thousand, plus nothing else on that destination.
  expect(a?.salesCents).toBe(5_000);

  /*
   * And a row from before the column existed counts at par, which is what every
   * one of these figures did for every currency until now. An upgrade must not
   * move a number that was already right.
   */
  await db.insert(events).values([
    {
      organizationId: orgId,
      kind: "sale",
      linkId,
      clickId: `a2-${suffix}`,
      eventName: "Bought at home",
      amountCents: 2_000,
      currency: "USD",
      externalId: `par-${suffix}`,
    },
  ]);
  const after = await funnel(`linkId=${linkId}`);
  expect(after.variants.find((row) => row.url === A)?.salesCents).toBe(7_000);
});

/**
 * A click in the evening counts on the day it happened.
 *
 * `clicks.at` is an instant and a bare date was stretched to the end of that day
 * in **UTC**, so a report "to the 30th" for a business in New York stopped four
 * hours before their day did. The evening — which for a link somebody shared
 * that morning is most of the traffic — was missing.
 */
test("a report to a day includes that day's evening where the business is", async () => {
  const clickId = `eve-${suffix}`;
  /*
   * 21:00 on 30 June in New York is 01:00 UTC on 1 July. A UTC day edge puts it
   * in July; the business calls it June. The hour is the fixture: anything
   * before 20:00 local would be inside the UTC day as well and could not tell
   * the two behaviours apart.
   */
  await db.insert(clicks).values({
    organizationId: orgId,
    linkId,
    clickId,
    visitorHash: clickId,
    device: "desktop",
    variantUrl: A,
    at: new Date("2026-07-01T01:00:00.000Z"),
  });
  await db
    .update(schema.organizations)
    .set({ timezone: "America/New_York" })
    .where(eq(schema.organizations.id, orgId));

  try {
    // `start` and `end`, which is what this route calls them — `from`/`to` are
    // silently ignored, and a first version of this test asked with those and
    // got every click the link has ever had.
    const june = await funnel("start=2026-06-01&end=2026-06-30");
    expect(june.clicks).toBe(1);

    // And it is not also counted in July, which would be the other way to be
    // wrong about the same boundary.
    const july = await funnel("start=2026-07-01&end=2026-07-31");
    expect(july.clicks).toBe(0);
  } finally {
    await db
      .update(schema.organizations)
      .set({ timezone: null })
      .where(eq(schema.organizations.id, orgId));
    await db.delete(clicks).where(eq(clicks.clickId, clickId));
  }
});

/** A name every object inherits is not a dimension, and is refused as one. */
test("analytics refuses to group by a name it does not have", async () => {
  const res = await app.request(
    `http://localhost/api/links/analytics?groupBy=constructor&linkId=${linkId}`,
    { headers },
  );
  expect(res.status).toBe(400);
});
