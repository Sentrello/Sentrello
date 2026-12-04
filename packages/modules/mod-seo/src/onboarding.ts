import { db, eq } from "@sentrello/db";
import type { ModuleContext } from "@sentrello/module-sdk";
import { audits, keywords, projects } from "./schema";

/**
 * In its own file, like the other modules' — `test/screens.test.ts` reads
 * `index.ts` as text and takes an `id`/`label` pair for a nav entry.
 */
export function registerSeoOnboarding(ctx: ModuleContext): void {
  /**
   * What has to happen before any of these screens has a number on it.
   *
   * SEO is the module that looks most convincingly finished while doing
   * nothing: every screen draws, every chart has axes, and all of them are
   * empty because nobody has said which site is being watched. The first
   * step is the one that makes the other five screens mean anything.
   *
   * The source of the data is deliberately not a step. It defaults to
   * Sentrello's own, which works without anybody choosing it — a step
   * satisfied by a default is furniture.
   */
  ctx.registerOnboarding({
    id: "seo",
    label: "Watching your search results",
    icon: "search",
    requires: { seo: ["create"] },
    steps: [
      {
        id: "first-site",
        label: "Say which website to watch",
        detail:
          "The domain everything else here is measured against. Without it every screen in the module is an empty chart.",
        opens: "seo-settings",
        done: async (orgId) => {
          const [row] = await db
            .select({ id: projects.id })
            .from(projects)
            .where(eq(projects.organizationId, orgId))
            .limit(1);
          return Boolean(row);
        },
      },
      {
        id: "first-keyword",
        label: "Add the phrases you want to be found for",
        detail:
          "What a customer types, not what you call the product. Positions are tracked against these from the next run.",
        opens: "seo-keywords",
        done: async (orgId) => {
          const [row] = await db
            .select({ id: keywords.id })
            .from(keywords)
            .where(eq(keywords.organizationId, orgId))
            .limit(1);
          return Boolean(row);
        },
      },
      {
        id: "first-audit",
        label: "Run the site audit once",
        detail:
          "It finds what is stopping the site being read — broken links, missing titles, pages nothing points at. The first run is the one that says whether any of this is worth your time.",
        opens: "seo-audit",
        done: async (orgId) => {
          const [row] = await db
            .select({ id: audits.id })
            .from(audits)
            .where(eq(audits.organizationId, orgId))
            .limit(1);
          return Boolean(row);
        },
      },
    ],
  });
}
