import { afterAll, beforeAll, expect, test } from "bun:test";
import { auth } from "@sentrello/auth";
import { signUpAsOwner } from "@sentrello/auth/testing";
import { db, eq, inArray, schema } from "@sentrello/db";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import { dropOrganization, makeOrganization } from "@sentrello/db/testing";
import { createModuleApp, registerForTest } from "@sentrello/module-sdk";
import {
  type Cohort,
  type MonthFigures,
  cohortTable,
  monthlyFigures,
} from "./analytics";
import subscriptions from "./index";

/**
 * The trend figures, against fixtures small enough to work by hand.
 *
 * The definitions live as pure functions, so the arithmetic is proven on a
 * frozen calendar where every answer can be stated in the test; the route
 * tests then prove the wiring — that the figures come from this
 * organization's rows and nobody else's, and that the door goes with the
 * licence.
 */

const suffix = crypto.randomUUID().slice(0, 8);
process.env.SENTRELLO_SECRET_KEY ||= `test-secret-${suffix}`;

const app = registerForTest(subscriptions);

const utc = (iso: string) => new Date(`${iso}T00:00:00.000Z`);

// ---------------------------------------------------------------------------
// Churn, by hand
// ---------------------------------------------------------------------------

/**
 * The cast, watched from 15 September 2026:
 *
 *   A  started 10 June, still here            — paying since June
 *   B  started 20 June, cancelled 25 July     — the one churn event
 *   C  started 1 August on a trial to the 15th,
 *      cancelled 10 August, mid-trial         — never a paying subscriber
 */
const NOW = utc("2026-09-15");
const A = {
  id: "a",
  startedAt: utc("2026-06-10"),
  cancelledAt: null,
  trialEndsAt: null,
};
const B = {
  id: "b",
  startedAt: utc("2026-06-20"),
  cancelledAt: utc("2026-07-25"),
  trialEndsAt: null,
};
const C = {
  id: "c",
  startedAt: utc("2026-08-01"),
  cancelledAt: utc("2026-08-10"),
  trialEndsAt: utc("2026-08-15"),
};

function month(figures: MonthFigures[], key: string): MonthFigures {
  const found = figures.find((m) => m.month === key);
  if (!found) throw new Error(`no figures for ${key}`);
  return found;
}

test("churn is cancellations over the paying base, and a trial is neither", () => {
  const figures = monthlyFigures([A, B, C], [], NOW);

  // July: A and B were paying on 1 July; B cancelled on the 25th. 1/2 = 50%.
  const july = month(figures, "2026-07");
  expect(july.baseAtStart).toBe(2);
  expect(july.churned).toBe(1);
  expect(july.churnPpm).toBe(500_000);

  // August: only A remains in the base. C started and walked away mid-trial —
  // one new signup, zero churn, because C was never in anybody's base.
  const august = month(figures, "2026-08");
  expect(august.baseAtStart).toBe(1);
  expect(august.started).toBe(1);
  expect(august.churned).toBe(0);
  expect(august.churnPpm).toBe(0);

  // June: nobody was paying on 1 June — no base, so no rate, not "0%".
  const june = month(figures, "2026-06");
  expect(june.baseAtStart).toBe(0);
  expect(june.churnPpm).toBeNull();
  expect(june.started).toBe(2);
});

test("billed-per-month sums the invoices actually issued, ex tax", () => {
  const figures = monthlyFigures(
    [A],
    [
      { issueDate: utc("2026-07-03"), exTaxBaseCents: 2_000 },
      { issueDate: utc("2026-07-20"), exTaxBaseCents: 1_500 },
      { issueDate: utc("2026-08-02"), exTaxBaseCents: 999 },
    ],
    NOW,
  );
  expect(month(figures, "2026-07").billedCents).toBe(3_500);
  expect(month(figures, "2026-08").billedCents).toBe(999);
  expect(month(figures, "2026-09").billedCents).toBe(0);
});

function cohort(cohorts: Cohort[], key: string): Cohort {
  const found = cohorts.find((c) => c.month === key);
  if (!found) throw new Error(`no cohort for ${key}`);
  return found;
}

test("a cohort is a signup month, and unknowable cells are null, not 100%", () => {
  const cohorts = cohortTable([A, B, C], NOW);

  // June's cohort: A and B. B's one-month anniversary was 20 July and B
  // cancelled the 25th — retained at one month, gone by two. A carries on.
  const june = cohort(cohorts, "2026-06");
  expect(june.size).toBe(2);
  expect(june.retained[0]).toBe(2);
  expect(june.retained[1]).toBe(2);
  expect(june.retained[2]).toBe(1);
  // The three-month mark for a 30 June signup would be 30 September — not
  // reached on the 15th, so the cell does not pretend to know.
  expect(june.retained[3]).toBeNull();

  // August's cohort is C alone, gone before its first anniversary.
  const august = cohort(cohorts, "2026-08");
  expect(august.size).toBe(1);
  expect(august.retained[0]).toBe(1);
  expect(august.retained[1]).toBeNull();
});

// ---------------------------------------------------------------------------
// The route: this organization's figures and nobody else's
// ---------------------------------------------------------------------------

let orgId: string;
let userId: string;
let headers: Headers;

/** A stranger's rows, planted directly, that must never appear. */
const strangerOrg = `stranger-${suffix}`;

interface Analytics {
  months: MonthFigures[];
  cohorts: Cohort[];
  ltv: { averageCents: number; endedCount: number } | null;
}

beforeAll(async () => {
  // Real, so rows may belong to it — see the note on the constant.
  await makeOrganization(strangerOrg);
  await runModuleMigrations(
    `${import.meta.dir}/../drizzle`,
    "__drizzle_migrations_subscriptions",
  );

  const signUp = await signUpAsOwner({
    email: `analytics-${suffix}@example.test`,
    password: "correct-horse-battery-staple",
    name: "Owner",
  });
  const cookie = signUp.headers.get("set-cookie");
  if (!cookie) throw new Error("sign-up returned no session cookie");
  userId = signUp.response.user.id;
  headers = new Headers({ cookie, "content-type": "application/json" });

  const org = await auth.api.createOrganization({
    body: { name: `Analytics ${suffix}`, slug: `analytics-${suffix}` },
    headers,
  });
  if (!org) throw new Error("could not create organization");
  orgId = org.id;
  await auth.api.setActiveOrganization({
    body: { organizationId: orgId },
    headers,
  });
});

afterAll(async () => {
  await dropOrganization(strangerOrg);
  for (const owner of [orgId, strangerOrg]) {
    for (const [table, column] of [
      [schema.payments, schema.payments.organizationId],
      [schema.recurringPeriods, schema.recurringPeriods.organizationId],
      [schema.invoices, schema.invoices.organizationId],
      [schema.recurringProfiles, schema.recurringProfiles.organizationId],
      [schema.contacts, schema.contacts.organizationId],
    ] as const) {
      await db.delete(table).where(eq(column, owner));
    }
  }
  await db.delete(schema.member).where(eq(schema.member.organizationId, orgId));
  await db
    .delete(schema.organizations)
    .where(eq(schema.organizations.id, orgId));
  await db.delete(schema.session).where(eq(schema.session.userId, userId));
  await db.delete(schema.account).where(eq(schema.account.userId, userId));
  await db.delete(schema.user).where(eq(schema.user.id, userId));
});

const DAY_MS = 24 * 60 * 60 * 1000;
const daysAgo = (n: number) => new Date(Date.now() - n * DAY_MS);

/** A subscription with its billing history, written as the scheduler leaves it. */
async function planted(
  owner: string,
  profile: { startedAt: Date; cancelledAt: Date | null },
  invoices: { totalCents: number; taxCents: number; paidCents: number }[],
) {
  const [contact] = await db
    .insert(schema.contacts)
    .values({
      organizationId: owner,
      name: `Contact ${crypto.randomUUID().slice(0, 4)}`,
    })
    .returning();
  if (!contact) throw new Error("no contact");
  const [row] = await db
    .insert(schema.recurringProfiles)
    .values({
      organizationId: owner,
      contactId: contact.id,
      kind: "subscription",
      interval: "monthly",
      nextRunAt: new Date(),
      unitPriceCents: 2_500,
      status: profile.cancelledAt ? "cancelled" : "active",
      startedAt: profile.startedAt,
      cancelledAt: profile.cancelledAt,
    })
    .returning();
  if (!row) throw new Error("no profile");
  for (const [i, inv] of invoices.entries()) {
    const [invoice] = await db
      .insert(schema.invoices)
      .values({
        organizationId: owner,
        contactId: contact.id,
        number: `AN-${crypto.randomUUID().slice(0, 8)}`,
        status: inv.paidCents >= inv.totalCents ? "paid" : "open",
        issueDate: new Date(profile.startedAt.getTime() + i * 30 * DAY_MS),
        subtotalCents: inv.totalCents - inv.taxCents,
        taxCents: inv.taxCents,
        totalCents: inv.totalCents,
      })
      .returning();
    if (!invoice) throw new Error("no invoice");
    await db.insert(schema.recurringPeriods).values({
      organizationId: owner,
      profileId: row.id,
      periodStart: invoice.issueDate,
      periodEnd: new Date(invoice.issueDate.getTime() + 30 * DAY_MS),
      invoiceId: invoice.id,
    });
    if (inv.paidCents > 0) {
      await db.insert(schema.payments).values({
        organizationId: owner,
        invoiceId: invoice.id,
        amountCents: inv.paidCents,
      });
    }
  }
  return row.id;
}

test("lifetime value averages what ended subscriptions actually paid, ex tax", async () => {
  /*
   * One ended subscription, three invoices of 22.00 with 2.00 tax each:
   * paid in full (20.00 counts), paid half (10.00 counts), never paid
   * (nothing counts). Lifetime takings 30.00; one ended subscription, so
   * the average is 3,000 cents. The active subscription's fully paid
   * invoice stays out of it — its lifetime is not a fact yet.
   */
  await planted(orgId, { startedAt: daysAgo(90), cancelledAt: daysAgo(5) }, [
    { totalCents: 2_200, taxCents: 200, paidCents: 2_200 },
    { totalCents: 2_200, taxCents: 200, paidCents: 1_100 },
    { totalCents: 2_200, taxCents: 200, paidCents: 0 },
  ]);
  await planted(orgId, { startedAt: daysAgo(60), cancelledAt: null }, [
    { totalCents: 2_200, taxCents: 200, paidCents: 2_200 },
  ]);

  const res = await app.request(
    "http://localhost/api/subscriptions/analytics",
    {
      headers,
    },
  );
  expect(res.status).toBe(200);
  const body = (await res.json()) as Analytics;
  expect(body.ltv).toEqual({ averageCents: 3_000, endedCount: 1 });
});

test("the figures are this organization's alone", async () => {
  // A stranger with a rich history: ended subscriptions, paid invoices.
  await planted(
    strangerOrg,
    { startedAt: daysAgo(200), cancelledAt: daysAgo(10) },
    [{ totalCents: 99_900, taxCents: 0, paidCents: 99_900 }],
  );

  const res = await app.request(
    "http://localhost/api/subscriptions/analytics",
    {
      headers,
    },
  );
  const body = (await res.json()) as Analytics;

  // Still one ended subscription and 30.00 — the stranger's 999.00 nowhere.
  expect(body.ltv).toEqual({ averageCents: 3_000, endedCount: 1 });
  // Billing counts what was issued, paid or not: four invoices at 20.00
  // ex tax — three on the ended subscription, one on the active.
  const billedTotal = body.months.reduce((sum, m) => sum + m.billedCents, 0);
  expect(billedTotal).toBe(8_000);
  const startedTotal = body.months.reduce((sum, m) => sum + m.started, 0);
  expect(startedTotal).toBe(2);
});

test("without the module, there is no analytics door", async () => {
  const lapsed = registerForTest(subscriptions, createModuleApp(), () => false);
  const res = await lapsed.request(
    "http://localhost/api/subscriptions/analytics",
    { headers },
  );
  expect(res.status).toBe(404);
});
