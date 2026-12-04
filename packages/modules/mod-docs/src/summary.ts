import { db, eq, sql } from "@sentrello/db";
import type { ModuleContext, SummaryFigure } from "@sentrello/module-sdk";
import { docPages, docSites } from "./schema";

/**
 * Documentation on the dashboard.
 *
 * Drafts are the figure worth having. A published site whose newest work is
 * all still a draft looks finished from the outside and is not, and nobody
 * finds that out by opening the site — they find it out by opening the
 * editor, which is the thing this panel saves.
 */
export async function docsFigures(
  organizationId: string,
): Promise<SummaryFigure[]> {
  const [sites] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(docSites)
    .where(eq(docSites.organizationId, organizationId));

  const [pages] = await db
    .select({
      published: sql<number>`count(*) filter (where ${docPages.draft} = false)::int`,
      drafts: sql<number>`count(*) filter (where ${docPages.draft})::int`,
    })
    .from(docPages)
    .where(eq(docPages.organizationId, organizationId));

  return [
    { label: "Sites", value: sites?.n ?? 0, kind: "count" },
    { label: "Pages published", value: pages?.published ?? 0, kind: "count" },
    { label: "Still in draft", value: pages?.drafts ?? 0, kind: "count" },
  ];
}

export function registerDocsSummary(ctx: ModuleContext): void {
  ctx.registerSummary({
    id: "docs",
    label: "Documentation",
    icon: "book-open",
    opens: "docs-pages",
    requires: { docs: ["read"] },
    load: docsFigures,
  });
}
