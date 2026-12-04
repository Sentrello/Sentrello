import { and, db, desc, eq, isNotNull, sql } from "@sentrello/db";
import type { ModuleContext, SummaryFigure } from "@sentrello/module-sdk";
import { audits, keywords, rankings } from "./schema";

/**
 * Search on the dashboard.
 *
 * The module's own screens are charts over twelve weeks; a dashboard panel
 * has room for three numbers, so they are the three a business would act
 * on — how much is being watched, how much of it is working, and what is
 * broken on the site right now.
 */
export async function seoFigures(
  organizationId: string,
): Promise<SummaryFigure[]> {
  const [tracked] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(keywords)
    .where(eq(keywords.organizationId, organizationId));

  /*
   * The newest position for each phrase, not every position ever recorded.
   *
   * `distinct on` takes the first row per keyword under the same ordering,
   * which is what makes "the latest check" one query rather than a join
   * against a grouped maximum.
   */
  const [top] = await db
    .select({
      n: sql<number>`count(*) filter (where position <= 10)::int`,
    })
    .from(
      sql`(
        select distinct on (${rankings.keywordId}) ${rankings.position} as position
        from ${rankings}
        where ${rankings.organizationId} = ${organizationId}
          and ${rankings.position} is not null
        order by ${rankings.keywordId}, ${rankings.checkedAt} desc
      ) as latest`,
    );

  /*
   * Errors from the most recent finished audit, and only that one.
   *
   * Summing every audit ever run counts the same broken page once a week
   * for as long as it stays broken, which reads as a site getting steadily
   * worse while nothing changes.
   */
  const [lastAudit] = await db
    .select({ errors: audits.errors })
    .from(audits)
    .where(
      and(
        eq(audits.organizationId, organizationId),
        isNotNull(audits.finishedAt),
      ),
    )
    .orderBy(desc(audits.finishedAt))
    .limit(1);

  return [
    { label: "Phrases tracked", value: tracked?.n ?? 0, kind: "count" },
    {
      label: "In the top ten",
      value: top?.n ?? 0,
      kind: "count",
      tone: (top?.n ?? 0) > 0 ? "good" : "plain",
    },
    {
      label: "Problems on the site",
      value: lastAudit?.errors ?? 0,
      kind: "count",
      tone: (lastAudit?.errors ?? 0) > 0 ? "bad" : "plain",
    },
  ];
}

export function registerSeoSummary(ctx: ModuleContext): void {
  ctx.registerSummary({
    id: "seo",
    label: "Search",
    icon: "search",
    opens: "seo-overview",
    requires: { seo: ["read"] },
    load: seoFigures,
  });
}
