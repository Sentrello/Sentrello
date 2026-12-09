import { clearRecordListeners } from "@sentrello/db/record-events";
import type { ModuleJob } from "@sentrello/jobs";
import type {
  SentrelloEnv,
  SentrelloModule,
  SentrelloSession,
} from "@sentrello/module-sdk";
import {
  addAccountSection,
  addComputedColumns,
  addContactLink,
  addCrawlable,
  addOnboarding,
  addPaymentWebhook,
  addPersonalData,
  addRetention,
  addSearchProvider,
  addSummary,
  addWidget,
  clearAccountSections,
  clearComputedColumns,
  clearContactLinks,
  clearCrawlable,
  clearOnboarding,
  clearPaymentWebhooks,
  clearPersonalData,
  clearRetention,
  clearSearchProviders,
  clearServices,
  clearSummaries,
  clearWidgets,
  provideService,
} from "@sentrello/module-sdk";
import type { Hono } from "hono";
import { createMiddleware } from "hono/factory";
import { matchedRoutes } from "hono/route";

const ROUTE_METHODS = new Set([
  "get",
  "post",
  "put",
  "patch",
  "delete",
  "options",
  "all",
]);

/**
 * The host's app as an optional module sees it: every route it mounts is
 * marked as that module's.
 *
 * A module a business has switched off was hidden from the menu and answered
 * every request all the same, because nothing between the URL and the handler
 * knew which module a route belonged to. Hono cannot say afterwards who
 * registered what, so it is said on the way in: each route gets one handler
 * in front of its own that names the module, and `requireSession` refuses when
 * the business it finds has that module off.
 *
 * In front of the route rather than one middleware over a prefix, because a
 * prefix is not a module: the till lives under paths the shop also uses, and
 * a short link answers at the root. The mark names the route it was made on,
 * so a request that falls through one module's route into the platform's own
 * (a published page at `/:base/*` passes on every path that is not its) does
 * not carry it along.
 *
 * `use` is left alone. Middleware over a prefix runs for routes that are not
 * this module's, and marking those would shut a neighbour.
 */
function gated(
  app: Hono<SentrelloEnv>,
  moduleId: string,
  /** The modules built on this one, read per request: they load after it. */
  neededBy: string[],
): Hono<SentrelloEnv> {
  const mark = createMiddleware<SentrelloEnv>(async (c, next) => {
    const here = matchedRoutes(c)[c.req.routeIndex];
    c.set("gatedModule", {
      ids: [moduleId, ...neededBy],
      route: `${here?.method} ${here?.path}`,
    });
    await next();
  });
  const proxy: Hono<SentrelloEnv> = new Proxy(app, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target);
      if (typeof value !== "function") return value;
      const call = value as (...args: unknown[]) => unknown;
      // `on(method, path, ...handlers)`; the rest are `(path?, ...handlers)`.
      const at =
        prop === "on"
          ? 2
          : typeof prop === "string" && ROUTE_METHODS.has(prop)
            ? -1
            : null;
      return (...args: unknown[]) => {
        let sent = args;
        if (at !== null) {
          const index = at === -1 ? (typeof args[0] === "string" ? 1 : 0) : at;
          sent = [...args.slice(0, index), mark, ...args.slice(index)];
        }
        const result = call.apply(target, sent);
        // Chained calls keep going through the marked app.
        return result === target ? proxy : result;
      };
    },
  });
  return proxy;
}

export function loadModules(
  app: Hono<SentrelloEnv>,
  modules: SentrelloModule[],
) {
  // The nav id is the module's choice and need not match its module id —
  // `scheduling` registers a "Booking" entry — so each item carries the module
  // it came from, which is what the browser needs to fetch its screens.
  const nav: {
    id: string;
    label: string;
    order?: number;
    moduleId: string;
    /** The rail section this belongs to. */
    group?: string;
    /** The entry it nests under, for modules with several screens. */
    parent?: string;
    /**
     * The heading it sits under inside that module's panel.
     *
     * Missing from this type until the boot line below tried to read it, even
     * though the value has always flowed: entries are pushed with a spread, so
     * the field arrived at the browser while nothing here knew it existed.
     * That is the dangerous shape — the day somebody builds a nav entry field
     * by field instead of spreading one, the headings disappear and the types
     * agree that nothing is wrong.
     */
    section?: string;
    /** Icon name for the rail and the panel. */
    icon?: string;
  }[] = [];
  // Kept apart from `nav` deliberately: a predicate cannot be serialised, and
  // the nav array is handed to the browser as it stands.
  const navVisibility = new Map<string, (s: SentrelloSession) => boolean>();
  /** What each entry's screen needs, for `/api/_meta` to filter by role. */
  const navPermissions = new Map<string, Record<string, string[]>>();
  // The modules that declared themselves optional. They are the only ones a
  // business turns on and off — the rest are the product itself.
  const optional = new Set<string>();
  const permissions: string[] = [];
  const jobs: ModuleJob[] = [];
  const loaded = new Set<string>();
  // The boot tests load modules more than once in one process, and a summary
  // registered by a run that is over would be drawn by the next one.
  clearSummaries();
  clearWidgets();
  clearAccountSections();
  clearOnboarding();
  clearPaymentWebhooks();
  clearComputedColumns();
  clearRetention();
  /*
   * And the three that were left to whichever test file remembered.
   *
   * Each outlives a load, so a module that no longer loaded went on
   * answering the search box and a subject access request, and went on keeping
   * its prefix out of the `noindex` header this instance puts on everything it
   * has not published. Search was the loud one — it deduplicates nothing, so a
   * second load in one process gave every provider a second voice and the box
   * answered each hit twice.
   */
  clearSearchProviders();
  clearCrawlable();
  clearPersonalData();
  /*
   * And what one module offers another. The boot tests load modules more than
   * once in a process, and a host's functions left behind by a run that is over
   * would be handed to a plugin in the next one — which is worse than missing,
   * because they close over the previous run's state.
   */
  clearServices();
  clearContactLinks();
  /*
   * And whoever asked to be told when a record changes. Left in place, a
   * second load had every change dispatched twice: once by the automations it
   * had just loaded, and once by the ones from the load before.
   */
  clearRecordListeners();

  /**
   * Which optional modules are built on which, for the gate on their routes.
   *
   * A module that is off answers nothing, and a module something else needs
   * is not off while that something is on. Followed all the way down, so a
   * plugin of a plugin keeps the bottom one open too.
   */
  const neededBy = new Map<string, string[]>();
  const dependants = (id: string): string[] => {
    let list = neededBy.get(id);
    if (!list) {
      list = [];
      neededBy.set(id, list);
    }
    return list;
  };
  const needs = (id: string, seen = new Set<string>()): string[] => {
    if (seen.has(id)) return [];
    seen.add(id);
    const direct = modules.find((o) => o.id === id)?.requires ?? [];
    return [...direct, ...direct.flatMap((d) => needs(d, seen))];
  };

  /** Held back by a dependency, as the passes go round. */
  const blocked = new Map<string, string[]>();
  /**
   * What did not load because it threw.
   *
   * Reported through `unmet` beside the missing dependencies, because from a
   * business's side they are one fault: a module that was installed and is
   * not there.
   */
  const broke: { name: string; reason: string }[] = [];
  /** Tried once and threw. Remembered, or the next pass would try it again. */
  const failed = new Set<string>();

  // simple dependency-aware pass; repeat until no progress
  let progress = true;
  while (progress) {
    progress = false;
    for (const m of modules) {
      if (failed.has(m.id)) continue;
      if (loaded.has(m.id)) {
        /*
         * Two modules claiming one id.
         *
         * The first one wins and this skips the rest, which is the right
         * answer — a module whose routes are registered twice is answered by
         * whichever won the race, and half-working is worse to diagnose than
         * dark. What was wrong is that it happened in silence: a renamed
         * bundle the installer left behind, or a module that copied another's
         * id, took a feature away with nothing anywhere naming it.
         *
         * Only when it really is a second object: the loop passes over an
         * already-loaded module every round.
         */
        if (modules.indexOf(m) !== modules.findIndex((o) => o.id === m.id)) {
          failed.add(m.id);
          broke.push({
            name: m.id,
            reason:
              "another module on this instance already claims that id, and only the first was loaded",
          });
        }
        continue;
      }
      const depsOk = (m.requires ?? []).every((d) => loaded.has(d));
      // A module may decline the host itself — ours do, on the flag that says
      // which machine this is. Checked before anything is registered, so a
      // declined module has no tables, no screens and no place in /healthz.
      const declined = m.available?.() === false;
      /*
       * Willing, and held back only by something it depends on.
       *
       * Tracked rather than worked out afterwards, because afterwards cannot
       * tell the two apart: a module that declined this host is correctly
       * absent and its dependencies are beside the point, while one that is
       * installed and still missing is a fault.
       */
      if (!declined && !depsOk) blocked.set(m.id, m.requires ?? []);
      if (!depsOk || declined) continue;
      blocked.delete(m.id);
      /*
       * How far the host's own lists had got before this module spoke.
       *
       * A module that registers a nav entry and then throws leaves a sidebar
       * item pointing at a module that is not there — a door onto nothing,
       * which this repository has shipped twice by other means. Its routes
       * cannot be taken back (Hono has no way to unregister one) and neither
       * can the shared registries, but both are gated: a route belonging to a
       * module nobody loaded is still behind its own permission, and a widget
       * that cannot count itself is dropped from the dashboard. The nav is the
       * one somebody is *offered*.
       */
      const before = {
        nav: nav.length,
        permissions: permissions.length,
        jobs: jobs.length,
      };
      try {
        m.register({
          app: m.optional ? gated(app, m.id, dependants(m.id)) : app,
          registerNav: ({ visibleTo, requires, ...i }) => {
            /*
             * The one id here that cannot be scoped by module: it is the URL
             * a person bookmarks and the key the browser matches a screen
             * against. So a second claimant is refused rather than quietly
             * allowed to replace — and replace is what it did: `visibleTo`
             * and `requires` are keyed by this id, so a module choosing a
             * word another had taken did not merely add a second door, it
             * took the first one's permission gate off and offered its screen
             * to everybody.
             *
             * Said out loud, with both modules named, because a nav entry
             * that is simply missing is the kind of failure nobody can trace
             * back to a name two authors happened to agree on.
             */
            const taken = nav.find((entry) => entry.id === i.id);
            if (taken) {
              console.error(
                `[modules] ${m.id} registered the nav entry "${i.id}", which ${taken.moduleId} already has. It is a URL, so it cannot be shared: one of the two modules has to rename its entry. ${m.id}'s is not being offered.`,
              );
              return;
            }
            nav.push({ ...i, moduleId: m.id });
            if (visibleTo) navVisibility.set(i.id, visibleTo);
            if (requires) navPermissions.set(i.id, requires);
          },
          registerPermission: (p) => permissions.push(p),
          registerSummary: (summary) =>
            addSummary({ ...summary, moduleId: m.id }),
          // One dashboard panel, declared individually. The dashboard arranges
          // whatever this instance's modules registered, and gates each widget
          // by its own permission before offering it.
          registerWidget: (widget) => addWidget({ ...widget, moduleId: m.id }),
          // One section of the unified customer account page, declared
          // individually like a widget. `hasAny` decides whether this
          // customer's page ever mentions it.
          registerAccountSection: (section) =>
            addAccountSection({ ...section, moduleId: m.id }),
          // That this module listens to a payment processor. One endpoint per
          // provider, offered to whatever declared itself — rather than a path
          // written into the connection screen naming one module, which is how
          // an invoice paid by card was confirmed by nobody.
          registerPaymentWebhook: (consumer) =>
            addPaymentWebhook({ ...consumer, moduleId: m.id }),
          // What somebody has to do before this module is any use. Drawn as a
          // checklist of whatever this instance loaded.
          registerOnboarding: (guide) =>
            addOnboarding({ ...guide, moduleId: m.id }),
          // A path prefix a search engine may follow. Almost nothing here is
          // one: robots.txt refuses everything and a module that genuinely
          // publishes pages says which.
          registerCrawlable: (surface) =>
            addCrawlable({ ...surface, moduleId: m.id }),
          // What this module can find, for the box that searches everything.
          registerSearch: (provider) =>
            addSearchProvider({ ...provider, moduleId: m.id }),
          // What a host offers the plugins that require it. A plugin cannot
          // import its host, so this is how it reaches one.
          provide: (name, value) => provideService(name, value),
          // What this module holds about a person. A subject access or erasure
          // request runs whatever is registered here, so a module loaded on this
          // instance answers and one that is not contributes nothing — which is
          // the correct answer rather than a gap.
          registerPersonalData: (source) =>
            addPersonalData({ ...source, moduleId: m.id }),
          // Columns a module works out on records Core owns. Core builds every
          // list from one factory and cannot name the modules that would add to
          // it, so each says what it can add and the factory asks whatever this
          // instance loaded.
          registerComputedColumns: (provider) =>
            addComputedColumns({ ...provider, moduleId: m.id }),
          // How long this module's own logs are kept. A log is the one kind of
          // table that only ever grows and nobody on a self-hosted instance is
          // watching the disk; the module says what it keeps, the platform does
          // the sweeping, and no policy can name a statutory record.
          registerRetention: (policy) =>
            addRetention({ ...policy, moduleId: m.id }),
          // Its tables that name a CRM contact, so a merge moves them and a
          // delete is refused, or unlinks, rather than orphaning them.
          registerContactLink: (link) =>
            addContactLink({ ...link, moduleId: m.id }),
          // namespaced: two modules may both want a job called "reminders".
          // A `.`, not a `:`, which pg-boss 12 refuses in a queue name.
          registerJob: (j) => jobs.push({ ...j, name: `${m.id}.${j.name}` }),
        });
      } catch (err) {
        /*
         * `register` runs at boot, in module scope, before the server listens.
         * An exception here used to be not one module missing but no
         * application at all — no sign-in, no invoicing, nothing — on a box the
         * business it belongs to cannot shell into. The migration loop below
         * settled this argument already: a module whose schema failed must not
         * take the whole instance down. Registration is the same argument one
         * step earlier, and a bundle built in another repository is exactly
         * where the surprise arrives.
         */
        nav.length = before.nav;
        permissions.length = before.permissions;
        jobs.length = before.jobs;
        failed.add(m.id);
        broke.push({
          name: m.id,
          reason: `it failed while starting up: ${(err as Error).message}`,
        });
        console.error(`[modules] ${m.id} failed while starting up`, err);
        continue;
      }
      if (m.optional) {
        optional.add(m.id);
        for (const host of new Set(needs(m.id))) dependants(host).push(m.id);
      }
      loaded.add(m.id);
      progress = true;
    }
  }
  /**
   * A module that was installed and never loaded anyway.
   *
   * The loop above repeats until it stops making progress, and anything still
   * unloaded is then dropped in silence. That silence hid three modules for
   * weeks: `invoicing` and `accounting` stopped being modules of their own when
   * they merged into `money`, and everything that named them as a dependency —
   * `pro-core`, and the Shop, and the POS behind the Shop — could no longer be
   * satisfied. Each was installed and simply absent, with
   * nothing anywhere saying why.
   *
   * A missing dependency is the one failure the loader can describe exactly, so
   * it says which module wanted what. Reported rather than thrown: an instance
   * that can run most of itself should.
   */
  const unmet: { name: string; reason: string }[] = [...broke];
  for (const [id, requires] of blocked) {
    if (loaded.has(id)) continue;
    const missing = requires.filter((d) => !loaded.has(d));
    if (missing.length === 0) continue;
    unmet.push({
      name: id,
      reason: `it needs ${missing.join(" and ")}, which this instance did not load`,
    });
  }

  /*
   * A page with no order of its own sits with its parent.
   *
   * Read as 0, it sorted ahead of everything. Subscriptions gives its pages
   * none, so turning it on put "Subscribers" first in the whole menu, and
   * the shell, which lands on the first entry, opened every visit there.
   */
  const orderOf = new Map(nav.map((n) => [n.id, n.order]));
  for (const n of nav) {
    const parentOrder = n.parent ? orderOf.get(n.parent) : undefined;
    if (n.order === undefined && parentOrder !== undefined) {
      n.order = parentOrder;
    }
  }
  nav.sort((a, b) => (a.order ?? 0) - (b.order ?? 0));

  /*
   * A menu item the menu cannot draw.
   *
   * The panel draws a section's modules, their headings and their pages. A
   * page hung off another page is one level below the last of those and
   * renders as nothing — the entry is served here, passes its permission
   * check, and has nowhere to appear. The Newsletter had six that way, every
   * settings tab hung off the settings page, and nobody noticed because the
   * screen has its own tabs and the URLs still resolved.
   *
   * Said at boot rather than asserted in a test, because a test can only cover
   * the modules it loads, and an instance may run others. This sees whatever
   * actually started, including a bundle written by somebody else.
   *
   * A warning, not a refusal: the entry is invisible either way, and taking a
   * whole module down over a misplaced menu item would be a worse trade than
   * the one it fixes.
   */
  /*
   * What the menu came out as, in one line.
   *
   * Nothing said this, and the absence cost an hour: a sidebar change was
   * deployed, reported as "no change" from a clean browser, and settling
   * whether the fault was the data or the rendering meant reading the served
   * JavaScript, computing the nav inside the running container, and copying a
   * probe onto a production machine. All of it to answer a question this
   * sentence answers at boot.
   *
   * It is the shape of the menu, not its contents: how many entries, how many
   * are pages of something, how many sit under a heading. Enough to tell an
   * instance that is missing an update from one that is drawing what it was
   * given, which is the question somebody actually has.
   */
  const underHeading = nav.filter((n) => n.section).length;
  console.log(
    `[modules] menu: ${nav.length} entries, ${nav.filter((n) => n.parent).length} pages, ${underHeading} under a heading`,
  );

  const pages = new Set(nav.filter((n) => n.parent).map((n) => n.id));
  for (const entry of nav) {
    if (!entry.parent || !pages.has(entry.parent)) continue;
    console.warn(
      `[modules] ${entry.id} hangs off ${entry.parent}, which is itself a page. The panel draws no level below a page, so this entry will not appear anywhere. Give it the module as its parent, and a section if it needs grouping.`,
    );
  }
  return {
    nav,
    navVisibility,
    navPermissions,
    optional,
    permissions,
    jobs,
    loaded: [...loaded],
    /*
     * Returned rather than pushed into the host's own list of failures.
     *
     * That list is module scope and outlives a call — so a loader test with a
     * fixture that has an unmet dependency, which is a thing the loader is
     * supposed to do, left a phantom module in the next test's health check.
     * The caller owns reporting; this only answers what happened.
     */
    unmet,
  };
}
