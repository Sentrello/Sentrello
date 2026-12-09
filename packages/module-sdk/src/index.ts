import type { Context, Next } from "hono";
import { Hono, type MiddlewareHandler } from "hono";
import { createMiddleware } from "hono/factory";

/**
 * The parts of a session every module relies on. Structural on purpose: the SDK
 * is the public contract and must not depend on the auth package (auth depends
 * on the SDK, never the reverse).
 */
export interface SentrelloSession {
  session: {
    /** The row id, so a screen can tell which session is the one in front of you. */
    id: string;
    activeOrganizationId?: string | null;
    userId: string;
  };
  user: { id: string; email?: string | null; name?: string | null };
  /**
   * Present when the caller is an API key rather than a person.
   *
   * `user` is then whoever made the key, because that is who it acts for, and
   * `requirePermission` checks the key's own permissions as well as theirs —
   * so a route that only needs to know *who* reads `user` as it always has,
   * and one that cares whether a person is at the keyboard can ask here.
   */
  apiKey?: { id: string; name: string; permissions: Record<string, string[]> };
}

/** The Hono environment the host app and every module route share. */
export type SentrelloEnv = {
  Variables: {
    session: SentrelloSession;
    /**
     * The optional module whose route this request reached, set by the host
     * as it mounts one, followed by the modules that need it underneath them.
     * `requireSession` reads it once it knows the business, and refuses when
     * that business has every one of them switched off.
     */
    gatedModule?: {
      ids: string[];
      /**
       * `METHOD /path` of the route that was marked. A request can fall
       * through one module's route into somebody else's (a public page at
       * `/:base/*` passes on what is not its own), and the mark must not
       * follow it there.
       */
      route: string;
    };
  };
};

/** The host's app type. Modules take this rather than importing `hono`. */
export type SentrelloApp = Hono<SentrelloEnv>;

/** Middleware bound to the host's environment, so modules need no `hono` dep. */
export function defineMiddleware(
  handler: MiddlewareHandler<SentrelloEnv>,
): MiddlewareHandler<SentrelloEnv> {
  return createMiddleware<SentrelloEnv>(handler);
}

export interface ModuleContext {
  app: Hono<SentrelloEnv>;
  registerNav: (item: {
    id: string;
    label: string;
    order?: number;
    /**
     * Which section of the sidebar this belongs under.
     *
     * The nav was a flat list, which is a large part of why the application
     * reads as unrelated parts: fifteen equal items say nothing about a
     * contact leading to a quote leading to an invoice. A section says at
     * least that they belong to the same piece of work.
     *
     * Free text rather than a fixed set, so a module can name a section the
     * host has never heard of. Anything without one sits at the top level.
     */
    group?: string;
    /**
     * A heading to gather this page under, inside the panel.
     *
     * A row that opens, not a label. Pages that name no section render above
     * the headings, which is what every module did before this existed and
     * most still do.
     *
     * It is not a place to hang a page off a page. The panel draws a module,
     * its headings and its pages; a page whose parent is another page is one
     * level further down than that and renders nowhere, which is how eleven
     * screens once vanished from the menu.
     *
     * Only meaningful on a page — an entry with a `parent`. A module with a
     * handful of screens does not need one; a module with sixteen does, and
     * Money is the reason this is here.
     */
    section?: string;
    /**
     * The entry this one sits under, by id.
     *
     * The rail is one icon per section of the business, and the panel beside
     * it draws whatever that section holds: its modules, their headings, and
     * their pages — leaving out any level with only one occupant. A module
     * with several screens — the CRM has ten — registers one parent entry and
     * its pages against it, rather than spilling ten siblings into the
     * section and burying every other module.
     *
     * A parent is not a screen. Opening one opens its first child, because a
     * heading that goes nowhere when clicked is a heading people click twice.
     */
    parent?: string;
    /**
     * Which icon to draw, by name.
     *
     * The rail is icons alone, so a section without one is a blank square. The
     * host maps the name; an unknown one falls back rather than failing, since
     * a module built against a later host must not break an earlier one.
     */
    icon?: string;
    /**
     * The permission this entry's screen needs.
     *
     * The routes behind it are guarded regardless; this decides whether
     * somebody is offered the door at all. A staff member who can see
     * Settings in the sidebar, clicks it, and is refused has been told twice
     * that they cannot do their job — once by the error, and once by the menu
     * that suggested otherwise.
     */
    requires?: Record<string, string[]>;
    /**
     * Who is offered this entry, when "everybody who can load the module" is
     * the wrong answer.
     *
     * The loader decides whether a module runs at all; this decides whether a
     * person is shown the way in. Most modules need neither — a business's own
     * staff all see Invoices. It exists for entries whose audience is narrower
     * than the instance: an allow-list held in the environment rather than in
     * any role a business can grant.
     *
     * Not a security boundary. The routes are still guarded; this only stops
     * offering somebody a door that will not open.
     */
    visibleTo?: (session: SentrelloSession) => boolean;
  }) => void;
  registerPermission: (permission: string) => void;
  /**
   * Background work. The name is namespaced with the module id by the host, so
   * `reminders` is safe even if another module wants the same word. Without a
   * `cron` the queue exists but only runs when something sends to it.
   */
  /**
   * A few figures about this module, for the dashboard.
   *
   * The dashboard cannot name a module it does not import — Shop and Booking
   * are in another repository — so each module says what it is worth showing
   * and the dashboard draws whatever is registered.
   */
  registerSummary: (summary: ModuleSummary) => void;

  /**
   * One dashboard panel, declared individually.
   *
   * The dashboard arranges panels into tabs; a module declares each of its
   * panels here — what it is called, what a reader needs before it is offered
   * (`requires`), and how it draws (`load` figures for the host's
   * generic card, or a renderer the web shell ships under the widget's id).
   *
   * A summary registered with `registerSummary` is a panel too, without any
   * further declaration — the dashboard arranges it under `summary:<id>`.
   */
  registerWidget: (widget: ModuleWidget) => void;

  /**
   * One section of a customer's own account with this business.
   *
   * The unified account page arranges whatever this instance's modules
   * declared here — a customer of a Shop-and-Booking-and-Subscriptions
   * business sees one page with a section per thing they actually have,
   * rather than four disconnected logins. See `account.ts` for the two gates
   * every section carries and why the customer viewer needs a different one
   * from a staff widget's `requires`.
   */
  registerAccountSection: (section: AccountSection) => void;

  /**
   * That this module listens to a payment processor.
   *
   * The host registers one endpoint per provider and offers every verified
   * event to whatever declared itself here. Before this, the endpoint the
   * processor was pointed at was a path written into the connection screen,
   * and only one module was ever named in it — so a card payment for anything
   * else arrived somewhere that did not recognise it and was dropped in
   * silence. See `payments/webhooks.ts`.
   *
   * Optional, like `open` on the UI runtime and for the same reason: a module
   * built against an older host has to keep compiling, and every test harness
   * in four repositories builds this object by hand. A module calls it as
   * `ctx.registerPaymentWebhook?.(…)`; the host and `moduleTestApp` always
   * provide it.
   */
  registerPaymentWebhook?: (consumer: PaymentWebhookConsumer) => void;

  /**
   * What somebody has to do before this module is any use.
   *
   * A module arrives switched on and empty, and the person looking at it has
   * to guess which of six screens to open first. That guess is where a trial
   * is lost — so a module says what its first few steps are and the host draws
   * a checklist of whatever this instance loaded.
   *
   * Each step asks the data whether it has already happened rather than being
   * ticked off and remembered, which is what makes a module added on day 200
   * to a business running for months show its satisfied steps as already done.
   */
  registerOnboarding: (guide: OnboardingGuide) => void;
  /**
   * A path prefix on this instance that a search engine may follow.
   *
   * Almost nothing here is one. An instance is an application behind a
   * sign-in, so `/robots.txt` refuses everything by default and a module that
   * genuinely publishes pages — a storefront, a documentation site — says so.
   * Core cannot name the modules in other repositories, so each declares its
   * own and Core assembles what this instance loaded.
   */
  registerCrawlable: (surface: Omit<CrawlableSurface, "moduleId">) => void;
  /**
   * What this module holds about a person, and what it can do about it.
   *
   * A subject access or erasure request arrives once and every module has to
   * answer it. Core cannot name the modules in other repositories, so each says
   * what it holds and Core runs whatever this instance loaded.
   *
   * A module that stores anything identifying a person — a name, an email, an
   * address, an IP — registers one of these. A module that stores none does
   * not, and its absence is the honest answer.
   */
  registerPersonalData: (source: PersonalDataSource) => void;

  /**
   * Columns this module works out, on records Core owns.
   *
   * A computed field only earns its keep where somebody looks at their
   * records, and that is the list — which Core builds for every module out of
   * one factory. Core cannot name the other modules, so each says what it can
   * add and the factory asks whatever this instance loaded. An instance with
   * none registered has its lists unchanged.
   *
   * Optional, like `registerPaymentWebhook` and for the same reason: a module
   * built against an older host has to keep compiling, and every test harness
   * in four repositories builds this object by hand.
   */
  registerComputedColumns?: (provider: ComputedColumns) => void;

  /**
   * How long this module's own logs are kept.
   *
   * A log is the one kind of table that only ever grows, and a self-hosted
   * instance has nobody watching the disk. The module says what it keeps and
   * for how long; the platform owns the sweeping — batches, a budget, every
   * organisation in turn, and one module's bad policy costing no other module
   * its night.
   *
   * Statutory records cannot be reached from here. A policy on `invoices`,
   * `payments` or the ledger does not compile — the table resolves to `never`
   * through `NotStatutory` — and is refused again at registration.
   *
   * Optional, like `registerPaymentWebhook` and for the same reason: a module
   * built against an older host has to keep compiling, and every test harness
   * in four repositories builds this object by hand.
   */
  /**
   * A table of this module's that names a CRM contact, so a merge moves it and
   * a delete asks about it. See `ContactLink`.
   *
   * Optional, like `registerRetention`, for a module built against an older
   * host and for every hand-built test context.
   */
  registerContactLink?: (link: ContactLink) => void;

  registerRetention?: <T extends RetentionTable>(
    policy: RetentionPolicy<T> & { table: NotStatutory<T> },
  ) => void;

  /**
   * What this module can find, for the box that searches everything.
   *
   * The commonest thing somebody does after looking at today's figures is look
   * for one particular thing, and every list screen filtering itself only helps
   * if you are already on the right screen. A module says what it can find;
   * Core asks whatever this instance loaded and puts the answers in one list.
   */
  registerSearch: (provider: SearchProvider) => void;

  /**
   * Offer something to the modules that require this one.
   *
   * A plugin cannot import its host — a bundle ships alone and the container
   * links only the platform's packages — so a host that wants to be built on
   * offers its own functions here, and the plugin asks for them by name with
   * `moduleService`. `requires` guarantees the host has registered before the
   * plugin can ask.
   */
  provide: (name: string, value: unknown) => void;
  registerJob: (job: {
    name: string;
    cron?: string;
    /**
     * Also run it once when the instance starts.
     *
     * For work a new install needs before its schedule comes round. It goes
     * through the queue like any other run, so a failure is retried and never
     * reaches the boot path.
     */
    runAtBoot?: boolean;
    handler: () => Promise<unknown>;
  }) => void;
}

/**
 * A module's own tables.
 *
 * Each module keeps its migrations to itself, tracked in its own table, so
 * installing or removing a module never disturbs another's history. The host
 * applies them at boot for the modules that loaded.
 */
export interface ModuleMigrations {
  /** absolute path to the drizzle output folder, usually `${import.meta.dir}/../drizzle` */
  dir: string;
  /** the module's own migrations table, e.g. `__drizzle_migrations_time_tracking` */
  table: string;
}

/** Every module implements exactly this. */
export interface SentrelloModule {
  id: string;
  /**
   * Whether a business may put this module away, under Modules.
   *
   * An optional module stays out of the sidebar until an administrator turns
   * it on, and can be turned off again without losing anything. One without
   * this is part of the product itself: it is always there, and nothing hides
   * it.
   */
  optional?: boolean;
  /** ids of modules that must load first */
  requires?: string[];
  migrations?: ModuleMigrations;
  /**
   * Absolute path to this module's prebuilt browser screens, if it has any.
   *
   * The module names the file itself — `${import.meta.dir}/../ui/index.js` —
   * because the same code runs from a linked checkout in development and from
   * an unpacked bundle in production, and only the module knows where its own
   * files are. The host serves it at `/modules/<id>/ui.js`, and only while the
   * module is loaded: a module that is not running has no screens served,
   * not merely hidden ones.
   *
   * The file is built, not source. Customers' servers have no build tools.
   */
  ui?: string;
  /**
   * Whether this module belongs on this host at all.
   *
   * For a module that is installed everywhere and meant to run on some hosts
   * only, by a flag in the environment.
   *
   * Refusing inside `register` is not enough. A module that loads and
   * registers nothing still has its tables migrated and its screens served,
   * and still appears in `/healthz` as loaded — so an instance that must never
   * have it would quietly grow its tables. Declining here means it was never
   * loaded, which is the claim we actually want to make.
   *
   * Absent means yes, which is what every module a customer buys should say.
   */
  available?: () => boolean;
  register(ctx: ModuleContext): void;
}

import { type AccountSection, addAccountSection } from "./account";
import { addComputedColumns, type ComputedColumns } from "./computed-columns";
import { addContactLink, type ContactLink } from "./contact-links";
import { addCrawlable, type CrawlableSurface } from "./crawlable";
import {
  isEmptyUpdate,
  isMalformedUuid,
  isStatementTimeout,
} from "./malformed-id";
import { addOnboarding, type OnboardingGuide } from "./onboarding";
import {
  addPaymentWebhook,
  type PaymentWebhookConsumer,
} from "./payments/webhooks";
import { addPersonalData, type PersonalDataSource } from "./personal-data";
import {
  addRetention,
  type NotStatutory,
  type RetentionPolicy,
  type RetentionTable,
} from "./retention";
import { addSearchProvider, type SearchProvider } from "./search";
import { provideService } from "./services";
import { addSummary, type ModuleSummary } from "./summaries";
import { addWidget, type ModuleWidget } from "./widgets";

export * from "./account";
export * from "./archive-destination";
export * from "./attachments";
/**
 * Bank connections. Kept beside the payment processors because it is the same
 * argument: one contract, two providers, and the credentials belong to the
 * business rather than to us.
 */
export * as banking from "./banking";
// Light or dark on every customer-facing page, one cookie across all of them.
export * from "./calendar-day";
export * from "./caller";
export * from "./computed-columns";
export * from "./crawlable";
export * from "./csv";
export * from "./customer-session";
export * from "./customer-theme";
export * from "./file-safety";
export * from "./images";
export * from "./onboarding";
export * from "./origin";
/**
 * The judgement every outbound call to a customer-typed URL goes through,
 * and the signature it carries. One implementation for every repository —
 * a second copy of an SSRF guard is a copy that lets one range through.
 */
export * from "./outbound";
export * from "./personal-data";
export * from "./public-endpoints";
/**
 * Read from disk, so it is imported by tests rather than by a running
 * instance. Exported from here because Core's modules and the rest have the
 * same shape of hole, and a second copy is a copy that gets the matching
 * subtly wrong in one place only.
 */
export * from "./reachability";
export * from "./retention";
/*
 * The text-scanning helpers, because three repositories' guards read source
 * and every one of them has now reported the file that *documents* a rule as
 * the file that breaks it. A comment is not code, and `stripComments` is how
 * a scanner says so.
 */
export { exceptedAbove, lineOf, stripComments } from "./scan-text";
export * from "./scoped";
export * from "./search";
export * as secrets from "./secrets";
export * from "./server-access";
export * from "./stripe-signature";
export * from "./summaries";
export * from "./unread-fields";
export * from "./unregistered";
export * from "./widgets";
/**
 * The container an archive is written in. A zip, because the business that
 * takes one off its server has to be able to open it in ten years without us.
 */
export * from "./zip";

/**
 * The context a route handler receives.
 *
 * Exported because TypeScript stops inferring it once a module registers
 * enough routes, and a module cannot name the type itself without depending on
 * Hono directly — which the bundle contract does not allow, since the
 * container links only this small set of packages.
 */
export type RouteContext = Context<SentrelloEnv>;

/**
 * Handing the request on instead of answering it.
 *
 * For the same reason `RouteContext` is here: a bundle cannot import Hono, so
 * a handler that wants to decline — "this path is not mine after all" — has no
 * way to say so without this. Declining matters most for a route registered at
 * the root: `/:key` matches every single-segment path on the instance, and a
 * handler that answers 404 rather than passing on takes `/healthz` away from
 * the server that registered it first.
 */
export type { Next };

export function defineModule(m: SentrelloModule): SentrelloModule {
  return m;
}

/**
 * A host-shaped Hono app. Modules use this instead of depending on `hono`
 * themselves — a second copy of the framework gives structurally identical but
 * nominally incompatible generics, exactly like a second copy of the ORM.
 * Mainly useful for testing a module in isolation.
 */
export function createModuleApp(): Hono<SentrelloEnv> {
  return new Hono<SentrelloEnv>();
}

/**
 * Whether some module on this instance registered a route.
 *
 * How a module offers a control whose route lives in another package without
 * importing it: the pay button on a customer's portal is drawn here and
 * answered by a module in a sibling repository, and a button that answers 404
 * is worse than no button. Ask at request time, once every module has
 * registered, with the path exactly as it was registered.
 */
export function routeRegistered(
  app: Hono<SentrelloEnv>,
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
  path: string,
): boolean {
  return app.routes.some(
    (route) => route.method === method && route.path === path,
  );
}

/** Registers a module against a bare app. */
export function registerForTest(
  module: SentrelloModule,
  app: Hono<SentrelloEnv> = createModuleApp(),
  /**
   * Parts of the context a test wants to watch rather than ignore.
   *
   * Nav entries and jobs are dropped on the floor by default, which is what a
   * route test wants. But a module's nav and its screens are built into
   * different artefacts — the routes are TypeScript the host imports, the
   * screens are a bundle the browser fetches — so nothing checks that a nav
   * entry has anything behind it. An id that does not match renders a blank
   * panel, which is indistinguishable from a broken one, and two modules have
   * shipped a door onto nothing that way.
   *
   * Passing `registerNav` here is how a module tests its own rail against its
   * own bundle.
   */
  overrides: Partial<
    Pick<ModuleContext, "registerNav" | "registerPermission" | "registerJob">
  > = {},
): Hono<SentrelloEnv> {
  module.register({
    app,
    registerNav: () => {},
    registerPermission: () => {},
    // Registered for real, so a module's own tests can assert its figures.
    registerSummary: (summary) =>
      addSummary({ ...summary, moduleId: module.id }),
    // Registered for real, like summaries, so a module's own tests can ask
    // what panels it put on the dashboard.
    registerWidget: (widget) => addWidget({ ...widget, moduleId: module.id }),
    // Registered for real, like widgets, so a module's own tests can ask what
    // it would put on the unified customer account page.
    registerAccountSection: (section) =>
      addAccountSection({ ...section, moduleId: module.id }),
    // Registered for real, like the others: a module that takes money tests
    // what it does with the event, not that it remembered to declare itself.
    registerPaymentWebhook: (consumer) =>
      addPaymentWebhook({ ...consumer, moduleId: module.id }),
    registerSearch: (provider) =>
      addSearchProvider({ ...provider, moduleId: module.id }),
    // Registered for real, like summaries, so a module's own tests can ask it
    // what it would hand over about somebody.
    provide: (name, value) => provideService(name, value),
    registerPersonalData: (source) =>
      addPersonalData({ ...source, moduleId: module.id }),
    // Registered for real, like the others, so a module's own tests can ask
    // what it would add to somebody else's list.
    registerComputedColumns: (provider) =>
      addComputedColumns({ ...provider, moduleId: module.id }),
    // Registered for real, like the others, so a module's own tests can sweep
    // its own log rather than assert that it remembered to declare one.
    registerRetention: (policy) =>
      addRetention({ ...policy, moduleId: module.id }),
    registerContactLink: (link) =>
      addContactLink({ ...link, moduleId: module.id }),
    // Registered for real, like the others, so a module's own tests can ask
    // what it would put in front of somebody setting it up.
    registerOnboarding: (guide) =>
      addOnboarding({ ...guide, moduleId: module.id }),
    registerCrawlable: (surface) =>
      addCrawlable({ ...surface, moduleId: module.id }),
    registerJob: () => {},
    ...overrides,
  });

  /**
   * The host's own answer to a refusal, so a module's tests see what its users
   * will.
   *
   * Some rules are enforced far below the route that tripped them — the
   * period lock lives inside `postJournalEntry`, several calls down — and the
   * host answers those with the status the error names rather than 500. A
   * harness without this reports a working rule as a crash, and the test
   * written against it either asserts the wrong status or quietly stops
   * covering the rule.
   *
   * The number is read off the error rather than matched against a list of
   * classes, so this package keeps its one dependency and any future refusal
   * works the same way by saying so.
   */
  app.onError((err, c) => {
    const status = (err as { status?: unknown }).status;
    if (typeof status === "number" && status >= 400 && status < 500) {
      return c.json({ error: err.message }, status as 400);
    }
    // Mirrors the host: a body that is not JSON is answered 400, so a
    // module's tests see the refusal its users will.
    if (err instanceof SyntaxError) {
      return c.json({ error: "the request body is not valid JSON" }, 400);
    }
    // And the same for a word where an id belongs, which the host answers
    // 404. A harness that stops mirroring the host is a suite describing
    // behaviour nobody ships.
    if (isMalformedUuid(err)) {
      return c.json({ error: "not found" }, 404);
    }
    // And a PATCH whose body named nothing this route recognises, which the
    // host answers 400 rather than letting drizzle's refusal become a crash.
    if (isEmptyUpdate(err)) {
      return c.json(
        { error: "there is nothing in that request to change" },
        400,
      );
    }
    // And a statement the instance cut for running too long, which the host
    // answers 503 with the name of the knob in it. Same reason: a module's
    // tests should see the refusal its users will.
    if (isStatementTimeout(err)) {
      return c.json(
        {
          error:
            "that took longer than this instance allows a single query to run. If it is genuinely a big job, raise SENTRELLO_DB_STATEMENT_TIMEOUT (seconds, 0 to turn it off).",
        },
        503,
      );
    }
    // Everything else keeps the answer the host gives it, 500 included: a
    // harness that rethrows turns a route's crash into a rejected request and
    // a sweep asking every route for its status gets an exception instead.
    console.error(err);
    return c.json({ error: "something went wrong" }, 500);
  });

  return app;
}
export * from "./contact-links";
export * from "./custom-fields";
export * from "./malformed-id";
export * from "./payments/account";
export * from "./payments/paypal";
export * from "./payments/provider";
export * from "./payments/stripe";
export * from "./payments/webhooks";
export * from "./services";
