import { useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { api, type Meta, setGrants, setLoadedModules } from "./lib/api";
import { AppShell } from "./lib/app-shell";
import { signOut, useSession } from "./lib/auth";
import {
  DiskWarning,
  ModuleFailures,
  PublicPagesOff,
} from "./lib/module-alerts";
import { setModuleRelease } from "./lib/module-ui";
import {
  Breadcrumb,
  NavigationProvider,
  useNavigation,
} from "./lib/navigation";
import { needsSecondFactor } from "./lib/second-factor";
import { Loading, muted, setFormats } from "./lib/ui";
import { AcceptInvitation } from "./routes/accept-invitation";
import { Accounts, Journal, Money, Summary } from "./routes/accounting";
import { Archive } from "./routes/archive";
import { CanadianTax } from "./routes/ca-tax";
import { Companies, CompanyDetail } from "./routes/companies";
import { ContactDetail } from "./routes/contact-detail";
import { Contacts } from "./routes/contacts";
import { CrmDashboard } from "./routes/crm-dashboard";
import { CrmSettings } from "./routes/crm-settings";
import { Dashboard } from "./routes/dashboard";
import { DealDetail } from "./routes/deal-detail";
import { Deals } from "./routes/deals";
import { ResetPassword } from "./routes/forgot-password";
import { Forms } from "./routes/forms";
import { InvoiceDetail } from "./routes/invoice-detail";
import { Invoices } from "./routes/invoices";
import { InvoicingDashboard } from "./routes/invoicing-dashboard";
import { InvoicingSettings } from "./routes/invoicing-settings";
import { ModuleScreen } from "./routes/module-screen";
import { OssReturn } from "./routes/oss-return";
import { Privacy } from "./routes/privacy";
import { type Profile, ProfileScreen, TwoFactor } from "./routes/profile";
import { Quotes } from "./routes/quotes";
import {
  Settings,
  SettingsIntegrations,
  SettingsModules,
  SettingsUpdates,
} from "./routes/settings";
import { Setup } from "./routes/setup";
import { SignIn } from "./routes/sign-in";
import { UsSalesTax } from "./routes/us-sales-tax";
import { ApiKeys } from "./routes/users/api-keys";
import { Authentication } from "./routes/users/authentication";
import { Events } from "./routes/users/events";
import { GroupDetail } from "./routes/users/group";
import { Groups } from "./routes/users/groups";
import { People } from "./routes/users/people";
import { PersonDetail } from "./routes/users/person";
import { Policies } from "./routes/users/policies";
import { PolicyDetail } from "./routes/users/policy";
import { Providers } from "./routes/users/providers";
import { Sessions } from "./routes/users/sessions";
import { VatFiling } from "./routes/vat-filing";

/**
 * Which screen a nav entry opens.
 *
 * Keyed by the module id the server registered, so a module that is not
 * loaded has no nav entry and no way in. A module whose screens ship
 * elsewhere simply has no entry here yet.
 */
const SCREENS: Record<string, () => React.ReactElement | null> = {
  dashboard: Dashboard,
  "crm-dashboard": CrmDashboard,
  contacts: Contacts,
  companies: Companies,
  deals: Deals,
  "crm-settings": CrmSettings,
  invoicing: Invoices,
  /*
   * Money's front page. The same view invoicing opened on its own before the
   * two halves became one module — one subject, one summary — and the old id
   * stays mapped so a bookmark of it still opens something.
   */
  money: InvoicingDashboard,
  "invoicing-dashboard": InvoicingDashboard,
  "invoicing-settings": InvoicingSettings,
  quotes: Quotes,
  /**
   * Accounting, as the pages the sidebar names — the accounting module's
   * own pages.
   *
   * `accounting` itself opens the summary: a parent is not a screen, but an
   * older host that treats it as one should still land somewhere useful.
   *
   * The rest — bills, banking, budgets, assets, the further reports, tax
   * and currency, and recurring invoicing — are deliberately absent: their
   * screens ship in the `pro-accounting` bundle, so their nav entries fall
   * through to `ModuleScreen`, which fetches them from the bundle that
   * registered the entry.
   */
  accounting: Summary,
  "accounting-summary": Summary,
  "accounting-money": Money,
  "accounting-accounts": Accounts,
  "accounting-journal": Journal,
  forms: Forms,
  /**
   * Settings, as the pages the sidebar names.
   *
   * `settings` itself opens the business's own details: a parent is not a
   * screen, but an older host that treats it as one should still land
   * somewhere useful.
   */
  settings: Settings,
  "settings-business": Settings,
  "settings-integrations": SettingsIntegrations,
  "settings-updates": SettingsUpdates,
  "settings-modules": SettingsModules,
  "settings-privacy": Privacy,
  "settings-archive": Archive,
  "accounting-vat": VatFiling,
  "accounting-ca-tax": CanadianTax,
  "invoicing-oss": OssReturn,
  "invoicing-us-tax": UsSalesTax,
  users: People,
  "user-groups": Groups,
  "user-policies": Policies,
  "user-sessions": Sessions,
  "user-auth": Authentication,
  "user-providers": Providers,
  "user-events": Events,
  "user-api-keys": ApiKeys,
  profile: ProfileScreen,
};

/** Screens that show a single record, chosen when navigation names one. */
const RECORD_SCREENS: Record<string, () => React.ReactElement | null> = {
  contacts: ContactDetail,
  companies: CompanyDetail,
  deals: DealDetail,
  invoicing: InvoiceDetail,
  users: PersonDetail,
  "user-groups": GroupDetail,
  "user-policies": PolicyDetail,
};

/**
 * The reader's own preferences, fetched once and handed to the formatters.
 *
 * Before the first screen renders rather than inside one: dates and money are
 * formatted from module-level state, so a screen that paints first would show
 * the wrong currency until something happened to re-render it.
 */
function useProfile(signedIn: boolean) {
  return useQuery({
    // Runs and fails rather than being paused, so the screen can carry on
    // without it. A person's own name is not worth a blank page.
    networkMode: "always",
    queryKey: ["profile"],
    enabled: signedIn,
    queryFn: async () => {
      const profile = await api<Profile>("/api/profile");
      setFormats(profile.preferences);
      return profile;
    },
  });
}

function useMeta(signedIn: boolean) {
  return useQuery({
    queryKey: ["meta"],
    // Both of these need a session, and asking without one is three failed
    // requests behind the sign-in form on every load — noise in the log of
    // whoever is trying to work out why something is wrong.
    enabled: signedIn,
    /*
     * Run it even when the browser says there is no network, so it can fail and
     * be answered from what this device remembers. Paused, it never settles and
     * the application waits for ever on a blank page.
     */
    networkMode: "always",
    queryFn: async () => {
      try {
        const meta = await api<Meta>("/api/_meta");
        // Before any module script is requested, so an upgraded instance never
        // serves the previous release's screen from cache.
        setModuleRelease(meta.version ?? "");
        rememberShape(meta);
        return meta;
      } catch (error) {
        // Not the offline fallback: a remembered shape would draw a sidebar
        // whose every screen refuses, hiding the one that would answer.
        if (needsSecondFactor(error)) throw error;
        const kept = recallShape();
        if (!kept) throw error;
        setModuleRelease(kept.version ?? "");
        return kept;
      }
    },
  });
}

/** Re-renders when the connection comes or goes, so the two paths can differ. */
function useOnline(): boolean {
  const [online, setOnline] = useState(
    typeof navigator === "undefined" ? true : navigator.onLine,
  );
  useEffect(() => {
    const update = () => setOnline(navigator.onLine);
    window.addEventListener("online", update);
    window.addEventListener("offline", update);
    return () => {
      window.removeEventListener("online", update);
      window.removeEventListener("offline", update);
    };
  }, []);
  return online;
}

function wasSignedIn(): boolean {
  try {
    return localStorage.getItem(WAS_SIGNED_IN) === "1";
  } catch {
    return false;
  }
}

const SHAPE = "sentrello.shape";

/**
 * What this instance is, kept on the device.
 *
 * Not money, and not a record of anything: which modules are loaded, what the
 * navigation looks like, which release is running. The application asks the
 * server on every load and, without this, a reload with no connection left it
 * with nothing to draw — the service worker holds the application, and the
 * application still did not know its own shape.
 *
 * Deliberately the application's own decision rather than the worker quietly
 * caching an API answer. The worker keeps nothing under /api, and it should
 * not: a cached figure about stock or a drawer is a wrong number presented as
 * a fact. This is the shape of the screen, it is stale only after an upgrade,
 * and the next successful load replaces it.
 */
function rememberShape(meta: Meta): void {
  try {
    localStorage.setItem(SHAPE, JSON.stringify(meta));
  } catch {
    // A device that will not store it simply does not survive a reload offline.
  }
}

function recallShape(): Meta | null {
  try {
    const held = localStorage.getItem(SHAPE);
    return held ? (JSON.parse(held) as Meta) : null;
  } catch {
    return null;
  }
}

/**
 * Whether a query the whole application waits on has answered *at all* yet.
 *
 * `isLoading` is not that question, and the difference held the product
 * hostage. A query with no data that starts fetching again goes back to
 * `pending` — an error it had already reported is cleared — so `isLoading`
 * turns true a second time, and anything gated on it goes back to a spinner.
 *
 * That is not hypothetical. The Profile screen reads `["profile"]`, which is
 * the same query this shell waits on. With the call failing: the shell gives
 * up, draws itself, mounts Profile, Profile's observer refetches, the query
 * returns to `pending`, the shell goes back to `Loading…` and unmounts
 * Profile again. Twice a second, for ever, on a bare page with no header and
 * no way out — for as long as that tab is open, and against the instance's
 * own API. Settings → Modules shares `["meta"]` with the shell the same way.
 *
 * `isFetched` is the honest question: it is true from the moment the first
 * attempt settles, success or failure, and stays true. Wait for the first
 * answer; never wait again.
 */
export function stillDeciding(query: {
  isLoading: boolean;
  isFetched: boolean;
}) {
  return query.isLoading && !query.isFetched;
}

/**
 * The session's first answer, and only the first.
 *
 * Better Auth refetches the session after every sign-in step and, for
 * somebody not yet signed in, reports that refetch as `isPending`. The shell
 * drew `Loading` for it, which unmounted the sign-in form halfway through:
 * the password was right, "Enter your code" flashed, and a blank form came
 * back. Nobody with a second factor could sign in. The same rule as
 * `stillDeciding`: wait for the first answer, never wait again.
 */
export function sessionStillLoading(session: {
  isPending: boolean;
  isRefetching?: boolean;
}) {
  return session.isPending && !session.isRefetching;
}

/**
 * The nav renders only what the server loaded, so the UI can never show a
 * module this instance has put away.
 */
function useBootstrap() {
  return useQuery({
    queryKey: ["bootstrap"],
    /*
     * Runs and fails rather than being paused.
     *
     * A paused query never settles, and the application waits on this one
     * before it draws anything — so with the line down it stayed on a blank
     * page for ever. The question it asks ("has anybody claimed this instance
     * yet?") is one an instance somebody is already signed in to has plainly
     * answered.
     */
    networkMode: "always",
    queryFn: () =>
      api<{
        needed: boolean;
        setupTokenRequired: boolean;
        setupTokenMissing?: boolean;
      }>("/api/bootstrap"),
    staleTime: 0,
  });
}

/** The screen for wherever navigation currently points. */
function CurrentScreen({
  nav,
  withScreens,
}: {
  nav: Meta["nav"];
  /** The modules this instance can actually serve screens for. */
  withScreens: string[];
}) {
  const { current, redirect } = useNavigation();

  // A module can have a screen for one record as well as a list. Without this
  // the record id is carried around and never used, which is how the previous
  // navigation model quietly prevented anything linking to anything.
  const Screen = current.recordId
    ? (RECORD_SCREENS[current.moduleId] ?? SCREENS[current.moduleId])
    : SCREENS[current.moduleId];
  const entry = nav.find((n) => n.id === current.moduleId);

  /*
   * A section is its pages. Asked for by name, open the first of them.
   *
   * `crm` and `users-console` are headings in the sidebar — they gather
   * Contacts, Companies, Deals and the rest and draw nothing themselves. The
   * rail knows that and sends you to the first child. Type `/crm` into the
   * address bar, or arrive on an old bookmark, and you got "CRM has no
   * screens yet — its screens arrive in a later release", about a section
   * with six of them, one click away.
   */
  const firstChild = !Screen
    ? nav.find((n) => n.parent === current.moduleId)
    : undefined;

  /*
   * And an address that names a record the module cannot open.
   *
   * `/quotes/<id>` is one: a quote is edited in place and has no page of
   * its own, so the id went into the address, nothing read it, and the
   * screen drew the list — with the address bar still claiming to point at
   * one quote. A stale link, a bookmark or a trimmed URL all land there.
   * The list is the right place to end up; the address should say so.
   */
  const unopenable = Boolean(
    current.recordId && !RECORD_SCREENS[current.moduleId],
  );

  useEffect(() => {
    // Replacing, not pushing: pushed, the heading stays in the history right
    // behind the screen it sent you to, so Back lands on it, it redirects
    // again, and there is no way past it.
    if (firstChild) redirect(firstChild.id, firstChild.label);
    else if (unopenable)
      redirect(current.moduleId, entry?.label ?? current.moduleId);
  }, [firstChild, unopenable, current.moduleId, entry?.label, redirect]);

  return (
    <>
      <div className="mb-4 flex flex-wrap items-start gap-3">
        <div className="min-w-0">
          <Breadcrumb />
          {/*
            A record screen is titled with the record, not with the module.

            "Invoices" above INV-0020, or "Contacts" above a person's page, is
            the breadcrumb repeated — and the breadcrumb is directly above it
            saying the same thing. The heading should answer "what am I looking
            at".
          */}
          <h1 className="font-semibold text-lg">
            {current.recordId ? current.title : (entry?.label ?? current.title)}
          </h1>
          {/*
            Filled by the screen through a portal, and empty on a screen that
            has nothing to say here. An empty div draws nothing.
          */}
          <div className="text-sm" id="page-subtitle" style={muted} />
        </div>
        <div
          className="ml-auto flex flex-wrap items-center gap-2"
          id="page-actions"
        />
      </div>
      {Screen ? (
        <Screen />
      ) : firstChild ? (
        // Leaving on the next tick; a message about having no screens would
        // be both wrong and a flash.
        <Loading />
      ) : (
        // Not a Core screen: the module may have shipped its own. The script is
        // fetched by module id, which is not always the nav id.
        <ModuleScreen
          moduleId={entry?.moduleId ?? current.moduleId}
          screenId={current.moduleId}
          label={entry?.label ?? current.moduleId}
          recordId={current.recordId}
          shipsScreens={withScreens.includes(
            entry?.moduleId ?? current.moduleId,
          )}
        />
      )}
    </>
  );
}

/**
 * Signed in, with nothing here to open.
 *
 * On a customer's own server this means somebody whose membership was removed,
 * which is worth saying plainly rather than showing them a blank page.
 */
/**
 * The instance could not say what it is running.
 *
 * `/api/_meta` is the one call the shell cannot draw without: it carries the
 * nav, the modules that loaded and the ones that did not. When it
 * fails there is no landing page to choose, and this returned `null` — a white
 * page, in a browser tab, with no way for the person looking at it to tell
 * "loading" from "broken" from "my wifi".
 *
 * Reachable in ordinary use, not only in theory: an instance whose database is
 * behind its code answers 500 here and boots perfectly otherwise, `/healthz`
 * says `ok` because the table it checks is still there, and the customer gets a
 * blank screen. Reproduced on 2026-09-29 against a database three releases old.
 *
 * So it says what happened, and the two things worth doing about it. Deliberately
 * naming the command: this is self-hosted software and the person reading it
 * owns the machine — telling them to contact support would be telling them to
 * contact themselves.
 */
/**
 * Somebody whose role requires a second factor, and who has none yet.
 *
 * The server refuses them everything but their own security settings, the
 * shell's `/api/_meta` included, so the shell has nothing to draw. This was
 * `CannotStart`, which told the owner to read the server's logs, and the one
 * screen they were allowed was the one they could not reach: a business that
 * switched the rule on could lock out every admin it named, the owner too.
 */
function SecondFactorFirst() {
  return (
    <div className="mx-auto max-w-md p-8">
      <p className="mb-4 text-sm">
        This business asks everyone in your role to use a second factor. Set one
        up here and Sentrello opens as soon as it is confirmed.
      </p>
      <TwoFactor onEnabled={() => window.location.reload()} />
    </div>
  );
}

function CannotStart({ error }: { error: unknown }) {
  const said = error instanceof Error ? error.message : "";
  return (
    <div className="mx-auto max-w-md p-8 text-center">
      <p className="font-medium">
        This instance could not say what it is running
      </p>
      <p className="mt-2 text-sm" style={{ color: "var(--text-muted)" }}>
        The application is answering, so this is not your connection. It is the
        server behind it — most often a database that has not finished migrating
        after an update.
      </p>
      {said ? (
        <p className="mt-2 text-xs" style={{ color: "var(--text-muted)" }}>
          {said}
        </p>
      ) : null}
      <p className="mt-4 text-sm" style={{ color: "var(--text-muted)" }}>
        Run <code>sentrello logs app</code> on the server, which says why in its
        own words, and <code>sentrello status</code> for what it thinks it is.
      </p>
      <button
        type="button"
        className="mt-4 text-sm link"
        onClick={() => window.location.reload()}
      >
        Try again
      </button>
    </div>
  );
}

function NoAccess() {
  return (
    <div className="mx-auto max-w-md p-8 text-center">
      <p className="font-medium">This account has no access to this instance</p>
      <p className="mt-2 text-sm" style={{ color: "var(--text-muted)" }}>
        Ask an administrator to invite you, or sign in with a different account.
      </p>
      <button
        type="button"
        className="mt-4 text-sm link"
        onClick={async () => {
          await signOut();
          // The root, not a reload: a reload keeps the path, and this screen
          // is reached by somebody whose account has no business here.
          window.location.assign("/");
        }}
      >
        Sign out
      </button>
    </div>
  );
}

/**
 * Whether the person using this device was signed in last time we could ask.
 *
 * The difference that matters is between "the server says you are not signed
 * in" and "we cannot ask the server". The first is a sign-in screen. The second
 * used to be one too, which meant a till that had kept its menu, kept its
 * queue and survived a reload was still handed a login form it had no way to
 * complete — with its session cookie sitting right there.
 *
 * Remembering this shows nothing that was not already on the device, and grants
 * nothing: every request still carries the cookie and the server still decides.
 * An expired session answers 401 the moment the line comes back, and the
 * application returns to the sign-in screen then, correctly.
 */
const WAS_SIGNED_IN = "sentrello.signed-in";

export default function App() {
  const session = useSession();
  /*
   * Whether the server can be asked at all.
   *
   * `navigator.onLine` rather than the session call's own error, which does not
   * distinguish "no" from "could not ask" — it reports a failed fetch the same
   * way it reports being signed out, and offline that reads as signed out.
   *
   * The browser's flag is famously optimistic: it says online behind a captive
   * portal that answers nothing. That is the safe direction here. Believing it
   * is online when it is not only shows the sign-in screen, which is what used
   * to happen anyway; nothing is trusted on the strength of it.
   */
  const online = useOnline();
  const canAsk = online && !session.error;
  const signedIn = Boolean(session.data) || (!canAsk && wasSignedIn());

  useEffect(() => {
    if (session.isPending || !canAsk) return;
    try {
      if (session.data) localStorage.setItem(WAS_SIGNED_IN, "1");
      else localStorage.removeItem(WAS_SIGNED_IN);
    } catch {
      // A device that will not store it simply asks again next time.
    }
  }, [session.data, session.isPending, canAsk]);
  const meta = useMeta(signedIn);
  const data = meta.data;
  /*
   * What this person may do, published for every screen under here.
   *
   * During render rather than in an effect: `Button` reads it while the tree
   * below is being built, and an effect runs after that — so the first paint
   * after a sign-in would draw every gated control as allowed and then
   * correct itself, which is a flash of buttons somebody cannot use.
   *
   * Writing the same value again is free, and the alternative — threading a
   * context through every primitive — is the cost this avoids. Same shape as
   * `setFormats`, a few lines below.
   */
  setGrants(data?.can, data?.resources);
  /*
   * And how this business punctuates a figure, for the same reason and in
   * the same breath: it is a fact about the instance, the same on every
   * screen, and reading it during the render is what stops money being
   * drawn the American way for a moment and then corrected.
   */
  setFormats({
    countryCode: data?.countryCode ?? "",
    region: data?.region ?? "",
    businessCurrency: data?.baseCurrency ?? "",
    businessTimezone: data?.timezone ?? "",
  });
  // And which modules are here at all, so a screen can decline to ask a
  // module's endpoint on an instance that has not loaded it.
  setLoadedModules(data?.loaded);
  const bootstrap = useBootstrap();
  const profile = useProfile(signedIn);
  const nav = data?.nav ?? [];

  // The emailed reset link lands here with no session, and must be reachable
  // before the sign-in form or the bootstrap screen takes the page.
  if (window.location.pathname === "/reset-password") return <ResetPassword />;
  // The invitation link likewise: the person following it has no account yet.
  if (window.location.pathname === "/accept-invitation") {
    return <AcceptInvitation />;
  }

  /*
   * Nothing is drawn until we know who this is and whether the instance has an
   * owner — except when neither can be asked, where waiting is a blank page
   * that never changes. Somebody signed in on this device has answered both.
   *
   * It returned `null` here, which is right for the twenty milliseconds this
   * usually takes and wrong for every longer case: on a phone on mobile data
   * the product was a blank rectangle for as long as the network took, with
   * nothing on it to say the difference between loading and broken. Which is
   * the one connection our own customer is most likely to be on, standing in
   * a workshop or a van.
   *
   * `Loading` waits a fifth of a second before saying anything, so the fast
   * path still draws nothing and the slow one stops looking dead.
   */
  if (canAsk && (sessionStillLoading(session) || stillDeciding(bootstrap))) {
    return <Loading after={200} />;
  }
  // A fresh instance has no owner yet: claim it before anything else.
  if (bootstrap.data?.needed) {
    return (
      <Setup
        tokenRequired={bootstrap.data.setupTokenRequired}
        tokenMissing={bootstrap.data.setupTokenMissing === true}
        onDone={() => window.location.reload()}
      />
    );
  }
  if (!signedIn) return <SignIn />;
  /*
   * Signed in, and the shell does not know what to draw yet. Both of these wait
   * on the session, so they cannot be fetched alongside it.
   *
   * Not while the connection is down: neither will ever arrive, and waiting for
   * them is a spinner that never stops. The shape of the instance is answered
   * from what this device remembers instead, which is enough to draw the screen
   * somebody was on.
   */
  if (canAsk && (stillDeciding(meta) || stillDeciding(profile))) {
    return <Loading after={200} />;
  }

  /**
   * Signed in, but not part of this business.
   *
   * An account that is a member of nothing here. They see none of the
   * application — not an empty shell, and certainly not a sidebar full of
   * screens that would refuse them.
   */
  if (data && data.belongsHere === false) return <NoAccess />;

  // Whatever the server put first, rather than a hard-coded module: every
  // instance should land somewhere that exists, whatever it has installed.
  const chosen = profile.data?.preferences.landingPage;
  const landing =
    (chosen ? nav.find((n) => n.id === chosen) : undefined) ??
    nav.find((n) => n.id !== "settings") ??
    nav[0];
  /*
   * Nothing to land on means the shell was never told what this instance has —
   * see `CannotStart`. Returning null here was a white page for a fault the
   * server could describe perfectly well.
   */
  if (!landing) {
    if (needsSecondFactor(meta.error)) return <SecondFactorFirst />;
    return <CannotStart error={meta.error} />;
  }

  return (
    <NavigationProvider
      initial={{ moduleId: landing.id, title: landing.label }}
      /**
       * So a path can be checked against the modules this instance actually
       * loaded, rather than opening a screen that does not exist.
       *
       * Plus the screens that are reachable from the shell rather than the
       * sidebar. `Your profile` sits in the account menu and has no nav entry,
       * so `/profile` matched nothing and quietly landed on the dashboard —
       * a page somebody had bookmarked, or been sent a link to, opening
       * somewhere else without saying why.
       */
      known={[...nav, { id: "profile", label: "Your profile" }]}
    >
      {/*
        The session's own copy of who this is, or the profile's, or nothing but
        an address. With the line down there is no session answer to read, and
        the shell only wants a name to put in the corner — not a reason to
        refuse to draw.
      */}
      <AppShell
        nav={nav}
        user={session.data?.user ?? { name: null, email: "" }}
        version={data?.version}
      >
        {/* A module that is not running is said here, on every screen, to
            whoever can fix it — not only on /healthz and the updates screen,
            which both require somebody to go and look. */}
        <ModuleFailures names={data?.failed ?? []} />
        {/* And the disk, because the next thing it does is refuse a write. */}
        <DiskWarning percentUsed={data?.diskFull} />
        {/* And a second business, which takes every public page down in
            silence — the admin screens carry on working, so nothing else
            would ever say so. */}
        <PublicPagesOff organizations={data?.organizations} />
        <CurrentScreen nav={nav} withScreens={data?.ui ?? []} />
      </AppShell>
    </NavigationProvider>
  );
}
