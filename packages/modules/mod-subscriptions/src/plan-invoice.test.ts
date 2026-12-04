import { expect, test } from "bun:test";
import { type PlannableProfile, planInvoice } from "./plan-invoice";

/**
 * The decision, tested without a database.
 *
 * That is the point of the function. Every one of these cases used to need a
 * business, a contact, a plan, a tax rate, an exchange rate and a billing run
 * to assert one branch — so the branches were tested through their side
 * effects, three of them were not tested at all, and nothing could ask the
 * question the customer asks.
 */
const day = (iso: string) => new Date(`${iso}T00:00:00.000Z`);

const monthly: PlannableProfile = {
  name: "Coffee club",
  interval: "monthly",
  intervalCount: 1,
  nextRunAt: day("2026-11-01"),
  endsOn: null,
  planItemId: null,
  quantity: 2,
  unitPriceCents: 1500,
  taxRateBp: 0,
  taxRatePpm: 99_750,
  taxDefinitionId: null,
  currency: "CAD",
  status: "active",
  trialEndsAt: null,
  cancelAt: null,
};

const context = {
  now: day("2026-11-01"),
  timezone: "America/Toronto",
  plan: null,
};

test("a healthy subscription bills its period, at the price agreed", () => {
  const planned = planInvoice(monthly, context);
  if (planned.action !== "bill") throw new Error(planned.action);

  expect(planned.periodStart).toEqual(day("2026-11-01"));
  expect(planned.periodEnd).toEqual(day("2026-12-01"));
  expect(planned.currency).toBe("CAD");
  expect(planned.lines).toEqual([
    {
      description: "Coffee club",
      quantity: 2,
      unitPriceCents: 1500,
      // Quebec's QST, exactly, and in millionths — not 998 basis points.
      taxRatePpm: 99_750,
      taxDefinitionId: null,
      unit: "subscription",
    },
  ]);
  // What the caller writes back, rather than arithmetic it repeats.
  expect(planned.schedule).toEqual({
    nextRunAt: day("2026-12-01"),
    billedThroughAt: day("2026-12-01"),
    active: true,
  });
});

/** The plan is read for its name, and the subscription for everything else. */
test("a renamed plan changes the description and nothing about the money", () => {
  const planned = planInvoice(
    { ...monthly, planItemId: "plan-1", unitPriceCents: 1500 },
    { ...context, plan: { name: "Coffee club, large" } },
  );
  if (planned.action !== "bill") throw new Error(planned.action);
  expect(planned.lines[0]?.description).toBe("Coffee club, large");
  expect(planned.lines[0]?.unitPriceCents).toBe(1500);
});

test("a trial waits, and says when the first invoice comes", () => {
  const planned = planInvoice(
    { ...monthly, trialEndsAt: day("2026-11-15"), status: "trialing" },
    context,
  );
  expect(planned.action).toBe("wait");
  expect(planned.says).toContain("Nov 15, 2026");
});

/**
 * Tonight's billing reads one sentence from here beside dates the screen
 * formats itself. Both say "Jun 9, 2026": the server's sentence used to say
 * "Tue Jun 09 2026" next to it.
 */
test("the sentence writes its days the way the screen does", () => {
  const planned = planInvoice(
    { ...monthly, nextRunAt: day("2026-06-09") },
    context,
  );
  if (planned.action !== "bill") throw new Error(planned.action);
  expect(planned.says).toContain("Jun 9, 2026 to Jul 9, 2026");
  expect(planned.says).not.toMatch(/\b(Mon|Tue|Wed|Thu|Fri|Sat|Sun) /);
});

/**
 * The trial boundary is a day where the business is, not an instant.
 *
 * A trial ending on the 15th is over on the 15th and that day's run bills. Which
 * day it is has to be asked in the business's own zone: midnight UTC on the
 * 15th is still the evening of the 14th in Toronto, so the run that happens
 * then is correctly still inside the trial. The same two dates with a London
 * business bill.
 */
test("a trial ends on a day where the business is, not at an instant", () => {
  const ends = {
    ...monthly,
    nextRunAt: day("2026-11-15"),
    trialEndsAt: day("2026-11-15"),
  };
  expect(
    planInvoice(ends, { ...context, now: new Date("2026-11-15T12:00:00.000Z") })
      .action,
  ).toBe("bill");
  // Midnight UTC: still the 14th in Toronto, so still free.
  expect(planInvoice(ends, { ...context, now: day("2026-11-15") }).action).toBe(
    "wait",
  );
  // And the same instant for a business in London is the 15th.
  expect(
    planInvoice(ends, {
      ...context,
      timezone: "Europe/London",
      now: day("2026-11-15"),
    }).action,
  ).toBe("bill");
});

test("a paused subscription waits and its schedule stands still", () => {
  const planned = planInvoice({ ...monthly, status: "paused" }, context);
  expect(planned.action).toBe("wait");
  expect(planned.says).toContain("paused");
});

test("a cancellation stops once the period paid for has run out", () => {
  const planned = planInvoice(
    { ...monthly, cancelAt: day("2026-11-01") },
    context,
  );
  if (planned.action !== "stop") throw new Error(planned.action);
  expect(planned.status).toBe("cancelled");

  // And not before: the period already paid for is billed and kept.
  expect(
    planInvoice({ ...monthly, cancelAt: day("2026-12-01") }, context).action,
  ).toBe("bill");
});

/**
 * The end date names a day, and a subscription ending on it gets that period.
 *
 * `periodStart > endsOn` rather than `>=`: the run on the 1st of a schedule
 * ending on the 1st raises that invoice and then stops. The other comparison
 * stops a period early, which is a month the customer agreed to and was never
 * charged for.
 */
test("a schedule ending on its billing day bills that day, then stops", () => {
  expect(
    planInvoice({ ...monthly, endsOn: day("2026-11-01") }, context).action,
  ).toBe("bill");
  expect(
    planInvoice(
      { ...monthly, endsOn: day("2026-10-01"), nextRunAt: day("2026-11-01") },
      context,
    ).action,
  ).toBe("stop");
});

/** The last period of a fixed-term subscription turns the profile off. */
test("the period that reaches the end date is the last one", () => {
  const planned = planInvoice(
    { ...monthly, endsOn: day("2026-11-20") },
    context,
  );
  if (planned.action !== "bill") throw new Error(planned.action);
  expect(planned.schedule.active).toBe(false);
});

test("a subscription that costs nothing moves on and raises nothing", () => {
  const planned = planInvoice({ ...monthly, unitPriceCents: 0 }, context);
  if (planned.action !== "advance") throw new Error(planned.action);
  expect(planned.schedule.nextRunAt).toEqual(day("2026-12-01"));
});

/** Nought is a gift; null is nobody having agreed a price. Not the same. */
test("a subscription with no price refuses, and stays where it is", () => {
  const planned = planInvoice({ ...monthly, unitPriceCents: null }, context);
  if (planned.action !== "refuse") throw new Error(planned.action);
  expect(planned.reason).toContain("no price");
});

test("a deleted plan refuses rather than billing something else", () => {
  const planned = planInvoice(
    { ...monthly, planItemId: "plan-gone" },
    { ...context, plan: null },
  );
  if (planned.action !== "refuse") throw new Error(planned.action);
  expect(planned.reason).toContain("deleted");
});

/**
 * A card that failed last month does not end the agreement.
 *
 * Dunning parks an `unpaid` subscription by turning it off, so it never reaches
 * here. `past_due` does, and bills: the conversation about the failed payment is
 * dunning's, and stopping the billing would quietly give the service away.
 */
test("past_due keeps billing", () => {
  expect(planInvoice({ ...monthly, status: "past_due" }, context).action).toBe(
    "bill",
  );
});

/** Deprecated basis points still arrive from old rows, and read as ppm. */
test("a rate stored in basis points is read as millionths", () => {
  const planned = planInvoice(
    { ...monthly, taxRatePpm: null, taxRateBp: 500 },
    context,
  );
  if (planned.action !== "bill") throw new Error(planned.action);
  expect(planned.lines[0]?.taxRatePpm).toBe(50_000);
});

/**
 * Started on the 31st, it bills on the 31st whenever the month has one.
 *
 * Stepped from the last run alone, February's 28th was all the next step
 * could see, and every month after stayed on the 28th.
 */
test("a monthly subscription started on the 31st bills 31 Jan, 28 Feb, 31 Mar", () => {
  const runs = [day("2027-01-31")];
  let profile: PlannableProfile = {
    ...monthly,
    nextRunAt: day("2027-01-31"),
    anchorDay: 31,
  };
  for (let i = 0; i < 3; i += 1) {
    const planned = planInvoice(profile, {
      ...context,
      now: profile.nextRunAt,
    });
    if (planned.action !== "bill") throw new Error(planned.action);
    runs.push(planned.schedule.nextRunAt);
    profile = { ...profile, ...planned.schedule };
  }
  expect(runs).toEqual([
    day("2027-01-31"),
    day("2027-02-28"),
    day("2027-03-31"),
    day("2027-04-30"),
  ]);
});
