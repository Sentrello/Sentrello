import { defineMiddleware, defineModule } from "@sentrello/module-sdk";
import { registerProjectsAccountSection } from "./account-section";
import { registerBudgets } from "./budgets";
import { registerProjectsOnboarding } from "./onboarding";
import { registerProjects } from "./projects";
import { registerRecurring } from "./recurring";
import { registerProjectsSummary } from "./summary";
/*
 * Imported for its side effect: it places every table this module adds as
 * statutory or ordinary, which is what lets a retention policy be written
 * against one of them at all.
 */
import "./retention-classification";
import { project } from "./schema";
import { registerCalendarSettings } from "./settings";
import { registerShares } from "./shares";
import { registerTasks } from "./tasks";
import { registerTime } from "./time";
import { registerViews } from "./views";

/**
 * The work a business has promised, and whether it is going to make any money.
 *
 * Sold on its own rather than shipping with the tier: `tier: "module"`, so
 * the host refuses to start it unless the licence names `pro-projects`. A
 * business that pays for Pro and never buys Projects never sees it.
 *
 * A package of its own rather than part of `pro-core` for the reason
 * `pro-links` is: it shares nothing with the paid half of CRM and invoicing,
 * and a business's project plan should not come and go with its bookkeeping
 * features.
 *
 * **What makes this different from a project tool bought on its own** is that
 * it is standing next to a customer book, an invoice run and a double-entry
 * ledger. A project here carries the customer it is for, the accounting class
 * its money belongs to, and hours that become invoice lines. None of those
 * three is in the reference, because the reference has nothing to connect to.
 */
export default defineModule({
  id: "pro-projects",
  tier: "module",
  ui: `${import.meta.dir}/../ui/index.js`,
  migrations: {
    dir: `${import.meta.dir}/../drizzle`,
    table: "__drizzle_migrations_pro_projects",
  },
  register(ctx) {
    // A project for a client stands in its own right: the client cannot be
    // deleted from under it, and a merge carries it across.
    ctx.registerContactLink?.({
      id: "projects",
      table: project,
      contact: project.contactId,
      organization: project.organizationId,
      one: "project",
      onDelete: "block",
    });
    ctx.registerContactLink?.({
      id: "projects-company",
      of: "company",
      table: project,
      contact: project.companyId,
      organization: project.organizationId,
      one: "project",
      onDelete: "block",
    });
    /**
     * Checked per request as well as at load.
     *
     * The loader already refuses a `tier: "module"` bundle on an instance
     * whose licence does not name it — that is the first layer. This is the
     * second: an entitlement can lapse while the process is running, and the
     * moment it does these endpoints should stop existing rather than answer
     * until the next restart. The module, not the tier — Projects is bought
     * on its own, and a Pro licence that never bought it must get the same
     * 404 as a Free instance. 404 rather than 403, so an unlicensed instance
     * looks the same as one that never had the bundle.
     */
    const proOnly = defineMiddleware(async (c, next) => {
      if (!ctx.entitled({ module: "pro-projects" })) return c.notFound();
      await next();
    });

    registerProjectsOnboarding(ctx);
    registerProjectsSummary(ctx);
    // And the customer's side of the same work: "where are we with it" is the
    // question a job attracts, and it was only answerable by the business
    // sending the share link again.
    registerProjectsAccountSection(ctx);

    ctx.registerNav({
      id: "projects",
      label: "Projects",
      icon: "kanban",
      order: 25,
      group: "Work",
      requires: { projects: ["read"] },
    });

    /**
     * Its pages, as pages.
     *
     * Eight screens behind one entry, and no more than are built. As tabs the module would have nothing to
     * put in the sidebar's second level, and the lesson from the Booking module
     * — six built features and no doors onto them — is that a screen nobody can
     * reach is a feature nobody has.
     */
    /*
     * Under headings, because eight rows is a list rather than a menu.
     *
     * The list of projects leads with none, the way every module's first
     * screen does. After that the split is the one the work itself has: four
     * ways of looking at the same projects, then the three questions asked
     * about them — who is on it, how long it took, what it cost.
     *
     * Settings gets a heading of its own rather than being tacked onto the
     * end of another. A one-item heading is usually a heading doing no
     * gathering, and this is the exception worth making: "Settings" is a place
     * people go looking for by name, and every other module that took headings
     * ends with one.
     */
    for (const page of [
      { id: "projects-list", label: "Projects", icon: "boxes" },
      // Four views of the same work.
      {
        id: "projects-board",
        label: "Board",
        icon: "layout",
        section: "Views",
      },
      { id: "projects-plan", label: "Plan", icon: "chart", section: "Views" },
      {
        id: "projects-calendar",
        label: "Calendar",
        icon: "calendar",
        section: "Views",
      },
      // Who is on it, how long it took, what it cost.
      {
        id: "projects-planner",
        label: "Team",
        icon: "users",
        section: "Team and cost",
      },
      {
        id: "projects-time",
        label: "Time",
        icon: "gauge",
        section: "Team and cost",
      },
      {
        id: "projects-money",
        label: "Budgets",
        icon: "wallet",
        section: "Team and cost",
      },
      {
        id: "projects-settings",
        label: "Settings",
        icon: "settings",
        section: "Settings",
      },
    ].entries()) {
      ctx.registerNav({
        ...page[1],
        // Fractions of the parent's own order, so these sort beside it rather
        // than among another module's small numbers.
        order: 25 + (page[0] + 1) / 100,
        parent: "projects",
        group: "Work",
        requires: { projects: ["read"] },
      });
    }

    for (const action of ["read", "create", "update", "delete"]) {
      ctx.registerPermission(`projects:${action}`);
    }
    /**
     * Logging an hour is not the same authority as planning the job.
     *
     * Everybody on the job books time; far fewer people move dates or set a
     * budget. Separated so a business can grant the first without the second,
     * which is the difference between a timesheet everybody fills in and a plan
     * anybody can rewrite.
     */
    ctx.registerPermission("projects:log-time");
    ctx.registerPermission("projects:budget");

    registerProjects(ctx, proOnly);
    registerTasks(ctx, proOnly);
    registerTime(ctx, proOnly);
    registerBudgets(ctx, proOnly);
    registerViews(ctx, proOnly);
    registerRecurring(ctx, proOnly);
    registerShares(ctx, proOnly);
    registerCalendarSettings(ctx, proOnly);
  },
});
