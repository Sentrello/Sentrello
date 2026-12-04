import { and, db, eq, isNull, sql } from "@sentrello/db";
import type { ModuleContext, SummaryFigure } from "@sentrello/module-sdk";
import { clicks, link } from "./schema";

/**
 * Short links on the dashboard.
 *
 * Clicks over the last thirty days rather than for all time: a lifetime
 * total only ever goes up, so it answers "have we ever done anything" and
 * never "is the thing we did last week working".
 */
export async function linksFigures(
  organizationId: string,
): Promise<SummaryFigure[]> {
  const [live] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(link)
    .where(
      and(eq(link.organizationId, organizationId), isNull(link.archivedAt)),
    );

  const [recent] = await db
    .select({
      n: sql<number>`count(*)::int`,
      days: sql<number>`count(distinct ${clicks.at}::date)::int`,
    })
    .from(clicks)
    .where(
      and(
        eq(clicks.organizationId, organizationId),
        sql`${clicks.at} >= now() - interval '30 days'`,
      ),
    );

  return [
    { label: "Live links", value: live?.n ?? 0, kind: "count" },
    { label: "Clicks, 30 days", value: recent?.n ?? 0, kind: "count" },
    { label: "Days with a click", value: recent?.days ?? 0, kind: "count" },
  ];
}

export function registerLinksSummary(ctx: ModuleContext): void {
  ctx.registerSummary({
    id: "links",
    label: "Links",
    icon: "link",
    opens: "links-analytics",
    requires: { links: ["read"] },
    load: linksFigures,
  });
}
