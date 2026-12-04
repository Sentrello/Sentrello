/*
 * Loaded for its side effect: this module says which of its tables are
 * evidence of money and which are not, before it registers a policy that
 * sweeps one. `addRetention` refuses a table no repository has placed.
 */
import "./classification";
import { defineMiddleware, defineModule } from "@sentrello/module-sdk";
import { registerAudit } from "./audit";
import { registerInsight } from "./insight";
import { registerKeywords } from "./keywords";
import { registerSeoMcp } from "./mcp";
import { registerSeoOnboarding } from "./onboarding";
import { registerSeoPersonalData } from "./personal-data";
import { registerProjects } from "./projects";
import { registerReports } from "./reports";
import { registerSeoRetention } from "./retention";
import { projects } from "./schema";
import { registerSettings } from "./settings";
import { registerSeoSummary } from "./summary";
import { registerTracking } from "./tracking";
import { registerSeoWatch } from "./watch";

/**
 * Search visibility, for a business or for an agency running twenty of them.
 *
 * Everything here is built on data bought from an outside provider — nobody
 * self-hosts a search index — and a business runs it one of two ways:
 *
 *  - **Sentrello SEO Cloud**, where their instance asks ours and the usage
 *    appears on the bill they already get. Nothing to sign up for.
 *  - **Their own provider account**, where their instance asks the provider
 *    directly, nothing about their work passes through us, and they pay at
 *    cost.
 *
 * The choice is one setting and nothing else in the module knows about it.
 *
 * **Everything is scoped to a project**, which is "our website" for one
 * business and "a client" for an agency. That is the decision the whole shape
 * follows from: keywords, audits, spending and reports all belong to one, so
 * an agency's clients never see each other and "what did this client cost us"
 * is the same query as "how is this client doing".
 */
export default defineModule({
  id: "seo",
  tier: "module",
  ui: `${import.meta.dir}/../ui/index.js`,
  migrations: {
    dir: `${import.meta.dir}/../drizzle`,
    table: "__drizzle_migrations_mod_seo",
  },
  register(ctx) {
    // What names a CRM contact, so a merge moves it and a delete asks.
    ctx.registerContactLink?.({
      id: "projects",
      table: projects,
      contact: projects.contactId,
      organization: projects.organizationId,
      one: "SEO project",
      onDelete: "unlink",
    });
    /**
     * Checked per request as well as at load.
     *
     * The loader already refuses this bundle on an unentitled instance — that
     * is the first layer. This is the second: a licence can lapse while the
     * process is running, and the moment it does these endpoints should stop
     * existing rather than answer until the next restart. 404 rather than
     * 403, so an unlicensed instance looks the same as one that never had
     * the bundle.
     *
     * The shared client report at /seo-report/:token is deliberately not
     * gated: the person opening it is the agency's client, holding a link the
     * agency chose to send, and a billing lapse must not snatch the report
     * out of their hands.
     *
     * The predicate is the loader's own: the module's id. If this bundle
     * ever gains `includedWith`, this check gains it too, or the routes of a
     * paying customer vanish while their licence stands.
     */
    const moduleOnly = defineMiddleware(async (c, next) => {
      if (!ctx.entitled({ module: "seo" })) return c.notFound();
      await next();
    });

    registerSeoPersonalData(ctx);
    ctx.registerNav({
      id: "seo",
      label: "Search",
      // Its own name, not `chart`. A rising line is what Deals, Reports and
      // four other screens draw; a module and half a dozen unrelated pages
      // wearing one face is how a rail stops being readable at a glance.
      icon: "seo",
      order: 46,
      group: "Marketing",
      requires: { seo: ["read"] },
    });
    for (const page of [
      { id: "seo-overview", label: "Overview", icon: "gauge" },
      { id: "seo-keywords", label: "Keywords", icon: "file-text" },
      { id: "seo-audit", label: "Site audit", icon: "boxes" },
      { id: "seo-visibility", label: "Links and AI", icon: "link" },
      { id: "seo-reports", label: "Reports", icon: "file-text" },
      { id: "seo-settings", label: "Source and spend", icon: "settings" },
    ].entries()) {
      ctx.registerNav({
        ...page[1],
        // Fractions of the parent's own order, so these sort beside it rather
        // than among another module's small numbers.
        order: 46 + (page[0] + 1) / 100,
        parent: "seo",
        group: "Marketing",
        requires: { seo: ["read"] },
      });
    }

    for (const action of ["read", "create", "update", "delete"]) {
      ctx.registerPermission(`seo:${action}`);
    }

    registerProjects(ctx, moduleOnly);
    registerKeywords(ctx, moduleOnly);
    registerTracking(ctx, moduleOnly);
    registerAudit(ctx, moduleOnly);
    registerInsight(ctx, moduleOnly);
    registerReports(ctx, moduleOnly);
    registerSettings(ctx, moduleOnly);
    registerSeoMcp(ctx, moduleOnly);
    registerSeoWatch(ctx);
    registerSeoOnboarding(ctx);
    registerSeoSummary(ctx);
    registerSeoRetention(ctx);
  },
});
