import { db, eq } from "@sentrello/db";
import type { ModuleContext } from "@sentrello/module-sdk";
import { docPages, docSites } from "./schema";

/** Its own file, for the reason the other modules' are. */
export function registerDocsOnboarding(ctx: ModuleContext): void {
  /**
   * Two steps, because there are only two things to do.
   *
   * A documentation module with no site is a blank screen with a New button,
   * and one with a site and no pages is a published website that says
   * nothing — which is worse, because it is reachable.
   */
  ctx.registerOnboarding({
    id: "docs",
    label: "Publishing documentation",
    icon: "book-open",
    requires: { docs: ["update"] },
    steps: [
      {
        id: "first-site",
        label: "Create a documentation site",
        detail:
          "A title and an address. Everything you write lives under one of these, and a business can run more than one.",
        opens: "docs-site",
        done: async (orgId) => {
          const [row] = await db
            .select({ id: docSites.id })
            .from(docSites)
            .where(eq(docSites.organizationId, orgId))
            .limit(1);
          return Boolean(row);
        },
      },
      {
        id: "first-page",
        label: "Write the first page",
        detail:
          "Until there is one, the site is reachable and says nothing — which reads worse to a visitor than no site at all.",
        opens: "docs-pages",
        done: async (orgId) => {
          const [row] = await db
            .select({ id: docPages.id })
            .from(docPages)
            .where(eq(docPages.organizationId, orgId))
            .limit(1);
          return Boolean(row);
        },
      },
    ],
  });
}
