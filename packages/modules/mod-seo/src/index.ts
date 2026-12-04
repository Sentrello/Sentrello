/*
 * Loaded for its side effect: this module says which of its tables are
 * evidence of money and which are not, before it registers a policy that
 * sweeps one. `addRetention` refuses a table no repository has placed.
 */
import "./classification";
import { defineModule } from "@sentrello/module-sdk";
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
 * self-hosts a search index — and a business buys it on its own account: its
 * instance asks the provider directly, nothing about its work passes through
 * anybody else, and it pays at cost.
 *
 * **Everything is scoped to a project**, which is "our website" for one
 * business and "a client" for an agency. That is the decision the whole shape
 * follows from: keywords, audits, spending and reports all belong to one, so
 * an agency's clients never see each other and "what did this client cost us"
 * is the same query as "how is this client doing".
 */
export default defineModule({
  id: "seo",
  optional: true,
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

    registerProjects(ctx);
    registerKeywords(ctx);
    registerTracking(ctx);
    registerAudit(ctx);
    registerInsight(ctx);
    registerReports(ctx);
    registerSettings(ctx);
    registerSeoMcp(ctx);
    registerSeoWatch(ctx);
    registerSeoOnboarding(ctx);
    registerSeoSummary(ctx);
    registerSeoRetention(ctx);
  },
});
