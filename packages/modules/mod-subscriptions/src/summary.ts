import { and, db, eq, schema, sql } from "@sentrello/db";
import { dayIn } from "@sentrello/db/day";
import { timezoneFor } from "@sentrello/db/timezone";
import type { ModuleContext, SummaryFigure } from "@sentrello/module-sdk";
import { cardsOnFile, dunningCycles } from "./schema";

/**
 * Subscriptions on the dashboard.
 *
 * Three figures, and the third is the one the module exists to prevent: a
 * subscription whose payment failed and which is being chased. A business
 * finds out about those from a customer complaining, or from this number.
 */
export async function subscriptionFigures(
  organizationId: string,
): Promise<SummaryFigure[]> {
  /*
   * The end of the window, worked out here rather than in SQL.
   *
   * A raw `sql` template given a `Date` throws "Received an instance of Date"
   * out of postgres.js with a stack entirely inside Drizzle — which is what
   * `test/summaries.test.ts` exists to name, and what it caught the first
   * version of this doing with a `::timestamp + interval '7 days'`. A string
   * the driver can bind is the whole fix.
   */
  const weekFromToday = new Date(
    dayIn(new Date(), await timezoneFor(organizationId)).getTime() +
      7 * 86_400_000,
  ).toISOString();

  const live = and(
    eq(schema.recurringProfiles.organizationId, organizationId),
    eq(schema.recurringProfiles.kind, "subscription"),
    eq(schema.recurringProfiles.status, "active"),
  );

  const [profiles] = await db
    .select({
      active: sql<number>`count(*)::int`,
      /*
       * Renewing inside the next seven days.
       *
       * Not "this month": a month boundary answers differently on the 2nd
       * and the 30th, and the question somebody actually has on a Monday is
       * what is about to be charged.
       *
       * Counted from the business's own day rather than from `now()`.
       * `nextRunAt` is a day — midnight UTC, as the note above `periodNote`
       * sets out — so a window measured from an instant lands mid-day and
       * takes in a seventh day, or drops one, depending on which side of
       * Greenwich the business is. The sweep that does the charging counts
       * days now, and a figure that disagrees with what is about to happen is
       * worse than no figure.
       */
      soon: sql<number>`count(*) filter (
        where ${schema.recurringProfiles.nextRunAt} < ${weekFromToday}
      )::int`,
    })
    .from(schema.recurringProfiles)
    .where(live);

  const [failing] = await db
    .select({ chasing: sql<number>`count(*)::int` })
    .from(dunningCycles)
    .where(
      and(
        eq(dunningCycles.organizationId, organizationId),
        // Open cycles only. A recovered one is a payment that came good and
        // a number nobody has to act on.
        eq(dunningCycles.state, "collecting"),
      ),
    );

  const [saved] = await db
    .select({ cards: sql<number>`count(*)::int` })
    .from(cardsOnFile)
    .where(eq(cardsOnFile.organizationId, organizationId));

  return [
    {
      label: "Active subscriptions",
      value: profiles?.active ?? 0,
      kind: "count",
    },
    { label: "Renewing this week", value: profiles?.soon ?? 0, kind: "count" },
    {
      label: "Payments being chased",
      value: failing?.chasing ?? 0,
      kind: "count",
      tone: (failing?.chasing ?? 0) > 0 ? "bad" : "plain",
    },
    {
      label: "Paying automatically",
      value: saved?.cards ?? 0,
      kind: "count",
      tone: (saved?.cards ?? 0) > 0 ? "good" : "plain",
    },
  ];
}

export function registerSubscriptionsSummary(ctx: ModuleContext): void {
  ctx.registerSummary({
    id: "subscriptions",
    label: "Subscriptions",
    icon: "refresh-cw",
    opens: "subscriptions",
    requires: { subscriptions: ["read"] },
    load: subscriptionFigures,
  });
}
