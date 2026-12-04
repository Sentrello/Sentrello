/*
 * Loaded for its side effect: this module says which of its tables are
 * evidence of money and which are not, before it registers a policy that
 * sweeps one. `addRetention` refuses a table no repository has placed.
 */
import "./classification";
import {
  activeOrganizationId,
  requirePermission,
  requireSession,
} from "@sentrello/auth/hono";
import { and, asc, db, desc, eq, schema, sql } from "@sentrello/db";
import { configuredBaseUrl } from "@sentrello/db/base-url";
import { ownedIdOrNothing } from "@sentrello/db/owned";
import {
  RequestFieldError,
  asChoice,
  asFlag,
  asTextOrNothing,
  asWholeNumberOrNothing,
} from "@sentrello/db/request-values";
import { asText } from "@sentrello/db/text-columns";
import {
  MARKETING_OPT_OUT,
  defineMiddleware,
  defineModule,
  publicBodyLimit,
  secrets,
} from "@sentrello/module-sdk";
import type { RouteContext } from "@sentrello/module-sdk";
import { registerNewsletterAccountSection } from "./account-section";
import { recordBounce, registerBounceWebhook } from "./bounces";
import { registerCampaigns } from "./campaigns";
import { registerNewsletterForms } from "./forms";
import { asTotal } from "./helpers";
import { registerImport } from "./import";
import { UUID, registerLists } from "./lists";
import { registerMaintenance, runDueVacuums } from "./maintenance";
import { registerNewsletterOnboarding } from "./onboarding";
import { registerNewsletterPersonalData } from "./personal-data";
import { registerNewsletterPrivacy } from "./privacy";
import { optOut, registerPublic } from "./public";
import { registerNewsletterRetention } from "./retention";
import {
  bounces,
  campaignClicks,
  campaignMessages,
  campaignViews,
  campaigns,
  lists,
  newsletterSettings,
  subscribers,
  subscriptions,
} from "./schema";
import { registerSegments } from "./segments";
import { runDueCampaigns, settingsFor } from "./sending";
import { registerSmtp } from "./smtp";
import { registerTemplates } from "./templates";
import { registerTransactional } from "./transactional";

/**
 * Newsletter — rebuilt into our
 * stack. Reverse engineered, not ported.
 *
 * The reference is a whole application. It owns its own users, its own SMTP
 * servers, its own settings and its own public site, and almost none of that
 * belongs in a module here — the platform already owns identity, email,
 * settings and the shell. What is left is the product itself: lists,
 * subscribers, campaigns, templates, and the counting of what happened to each
 * message. That is what this is.
 *
 * Two deliberate divergences, each written down beside the code that makes
 * them:
 *
 * - **No template language.** The reference executes a full template language, and
 *   its own documentation warns this is Turing-complete and that template
 *   permissions should go only to trusted users. Ours substitutes a fixed set
 *   of named placeholders and escapes every value. See `render.ts`.
 * - **No SQL segmentation.** Its signature feature is an arbitrary SQL
 *   expression over the subscriber table. That is a query somebody types into
 *   a screen and the database runs. Ours is a segment builder over the
 *   subscriber's fields and `attribs`, compiled to a parameterised query in
 *   `segments.ts` — the same reach, without handing the schema and an
 *   injection surface to whoever can open the screen.
 *
 * A third — no SMTP configuration of its own — was argued here and reversed:
 * bulk marketing mail must not share a reputation with the mail that carries
 * password resets and invoices, so the module has its own servers. See
 * `smtp.ts`.
 */

/** The name on the public pages and in the confirmation mail. */
async function businessName(organizationId: string): Promise<string> {
  const [org] = await db
    .select({ name: schema.organizations.name })
    .from(schema.organizations)
    .where(eq(schema.organizations.id, organizationId))
    .limit(1);
  return org?.name ?? "Us";
}

export default defineModule({
  id: "newsletter",
  tier: "module",
  // The book of customers: a subscriber who is already a contact is linked to
  // them rather than becoming a second person with the same address.
  requires: ["crm"],
  // Without this the host never creates the tables: the module loads, and
  // every request against it fails on a relation that does not exist.
  migrations: {
    dir: `${import.meta.dir}/../drizzle`,
    table: "__drizzle_migrations_newsletter",
  },
  ui: `${import.meta.dir}/../ui/index.js`,
  register(ctx) {
    // What names a CRM contact, so a merge moves it and a delete asks.
    ctx.registerContactLink?.({
      id: "subscribers",
      table: subscribers,
      contact: subscribers.contactId,
      organization: subscribers.organizationId,
      one: "subscriber",
      onDelete: "unlink",
    });
    // So the CRM's unsubscribe link stops campaigns too.
    ctx.provide(MARKETING_OPT_OUT, optOut);
    /*
     * How much a stranger may post, on every public door this module opens.
     *
     * The server's own ceiling is sized for the one feature that legitimately
     * wants half a gigabyte — reading an archive back in, behind a session and a
     * permission. Everything here is a form: a few hundred bytes, from a caller
     * with no account. Counted off the stream rather than taken from
     * `content-length`, which is a claim by the sender.
     */
    for (const doors of ["/newsletter/*", "/api/embed/newsletter/*"]) {
      ctx.app.use(doors, publicBodyLimit());
    }
    for (const doors of ["/newsletter/bounces/*"]) {
      ctx.app.use(doors, publicBodyLimit(2 * 1024 * 1024));
    }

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
     * Only the working side takes it. The archive, the subscribe and
     * confirm pages, the embedded signup forms, the click and open tracking
     * and above all the unsubscribe links belong to the business's own
     * readers — an unsubscribe link has to work whatever the licence says,
     * or a billing lapse turns into somebody who cannot leave a mailing
     * list.
     *
     * The predicate is the loader's own: the module's id. If this bundle
     * ever gains `includedWith`, this check gains it too, or the routes of a
     * paying customer vanish while their licence stands.
     */
    const moduleOnly = defineMiddleware(async (c, next) => {
      if (!ctx.entitled({ module: "newsletter" })) return c.notFound();
      await next();
    });

    registerNewsletterPersonalData(ctx);
    ctx.registerNav({
      id: "newsletter",
      label: "Newsletter",
      order: 28,
      /*
       * Marketing, not Sales.
       *
       * It sat with the CRM and the Shop, which is where a sale gets agreed and
       * taken. A newsletter is the thing that brings somebody in before there
       * is a sale to agree, and it belongs with Links and Search — the other
       * two ways a business is found rather than bought from.
       */
      group: "Marketing",
      icon: "at-sign",
      requires: { newsletter: ["read"] },
    });

    /**
     * Its pages, as pages.
     *
     * The reference's own sidebar is Dashboard, Lists, Subscribers, Campaigns
     * and Templates, and it is right about that: they are five different jobs.
     * A single screen with tabs would put a campaign editor and a list of
     * forty thousand addresses behind the same door.
     */
    for (const page of [
      { id: "newsletter-dashboard", label: "Dashboard", icon: "gauge" },
      {
        id: "newsletter-campaigns",
        label: "Campaigns",
        icon: "mail",
        section: "Sending",
      },
      {
        id: "newsletter-lists",
        label: "Lists",
        icon: "clipboard",
        section: "Audience",
      },
      // Directly after Lists, because that is what it is: a view of the public
      // ones, as markup somebody can paste into their own website.
      {
        id: "newsletter-forms",
        label: "Forms",
        icon: "file-text",
        section: "Audience",
      },
      {
        id: "newsletter-subscribers",
        label: "Subscribers",
        icon: "users",
        section: "Audience",
      },
      // Beside the people it selects among, not beside the campaigns that
      // use it: a segment is a saved way of reading the subscriber list.
      {
        id: "newsletter-segments",
        label: "Segments",
        icon: "filter",
        section: "Audience",
      },
      {
        id: "newsletter-templates",
        label: "Templates",
        icon: "file-text",
        section: "Sending",
      },
      {
        id: "newsletter-analytics",
        label: "Analytics",
        icon: "chart",
        section: "Performance",
      },
    ].entries()) {
      ctx.registerNav({
        ...page[1],
        // Beside its parent: `order` sorts the whole nav, not each module.
        order: 28 + (page[0] + 1) / 100,
        parent: "newsletter",
        group: "Marketing",
        requires: { newsletter: ["read"] },
      });
    }

    /**
     * Settings is seven jobs, not one screen.
     *
     * Who mail comes from, how hard it sends, what is recorded about people,
     * what the mail server is, what happens to mail that comes back, what gets
     * cleared out, and what the public can reach. Each is its own entry, so a
     * URL points at one of them and somebody can be sent to the right screen
     * rather than to a scroll.
     *
     * **This list used to say "what images campaigns may use" and not say
     * "what the public can reach".** There is no media tab and there never
     * was, so the comment counted seven while the loop below registered six —
     * and the one left out was Public pages, which is where the public
     * archive, the subscribe page and the `List-Unsubscribe` header live.
     * Three settings that work, with no door onto them, and the header is the
     * one Gmail grades a new sender by.
     *
     * **They hung off `newsletter-settings` and nothing drew them.** That put
     * them three levels down — module, settings, tab — and the sidebar draws
     * two, so six entries sat in `/api/_meta`, passed their permission check,
     * and rendered nowhere. Nothing was lost, because the settings screen has
     * its own tabs and the URLs still resolved; what existed was six menu items
     * that were not menu items, waiting to appear unbidden the day anybody
     * added a third level.
     *
     * They are pages of the module now, under a heading, which is what the
     * second level is for.
     *
     * And there is no longer a bare "Settings" row above them. It opened the
     * same panel with all seven tabs showing, so the heading read "Settings"
     * over "Settings, General, Performance, Privacy, SMTP, Bounces,
     * Maintenance" — a door onto everything below it, above everything below
     * it. The screen stays registered for anybody who bookmarked it.
     */
    for (const [i, page] of [
      { id: "newsletter-settings-general", label: "General" },
      { id: "newsletter-settings-performance", label: "Performance" },
      { id: "newsletter-settings-privacy", label: "Privacy" },
      { id: "newsletter-settings-smtp", label: "SMTP" },
      { id: "newsletter-settings-bounces", label: "Bounces" },
      { id: "newsletter-settings-maintenance", label: "Maintenance" },
      { id: "newsletter-settings-public", label: "Public pages" },
    ].entries()) {
      ctx.registerNav({
        ...page,
        icon: "settings",
        /*
         * Last, after Analytics at 28.08.
         *
         * This was 28.07, chosen when these hung off a settings entry and
         * their order only had to separate them from each other. As pages of
         * the module it put them between Templates and Analytics, so the
         * Settings heading rendered *above* Performance — visible on the demo
         * the moment 0.31.0 landed, and invisible in the source.
         */
        order: 28.09 + (i + 1) / 1000,
        parent: "newsletter",
        section: "Settings",
        group: "Marketing",
        // Settings are configuration of the module rather than a reading of
        // it, so they follow the stricter permission the way the CRM's do.
        requires: { newsletter: ["update"] },
      });
    }

    for (const p of ["read", "create", "update", "delete", "send"]) {
      ctx.registerPermission(`newsletter:${p}`);
    }

    /**
     * What Newsletter says on the platform dashboard.
     *
     * Subscribers and what the last campaign did. The open rate is the number
     * a business actually asks about, and it lives inside a module nobody
     * opens between campaigns.
     */
    /*
     * And what Newsletter says on a *customer's* own account page, which is a
     * different reader entirely: not the business looking at open rates, but
     * the person receiving the mail, who should be able to change what they
     * get without hunting for an old campaign's footer.
     */
    registerNewsletterAccountSection(ctx);

    ctx.registerSummary({
      id: "newsletter",
      label: "Newsletter",
      icon: "at-sign",
      opens: "newsletter-dashboard",
      requires: { newsletter: ["read"] },
      load: async (organizationId) => {
        const [people] = await db
          .select({
            total: sql<number>`count(*) filter (
              where ${subscribers.status} = 'enabled'
            )::int`,
          })
          .from(subscribers)
          .where(eq(subscribers.organizationId, organizationId));

        const [last] = await db
          .select({
            id: campaigns.id,
            sent: campaigns.sent,
          })
          .from(campaigns)
          .where(
            and(
              eq(campaigns.organizationId, organizationId),
              eq(campaigns.status, "finished"),
            ),
          )
          .orderBy(sql`${campaigns.finishedAt} desc`)
          .limit(1);

        const [going] = await db
          .select({ total: sql<number>`count(*)::int` })
          .from(campaigns)
          .where(
            and(
              eq(campaigns.organizationId, organizationId),
              eq(campaigns.status, "running"),
            ),
          );

        let openRate = "—";
        if (last?.id && last.sent > 0) {
          const [views] = await db
            .select({
              people: sql<number>`count(distinct coalesce(subscriber_id::text, id::text))::int`,
            })
            .from(
              sql`newsletter.campaign_views` as unknown as typeof subscribers,
            )
            .where(sql`campaign_id = ${last.id}`);
          const read = views?.people ?? 0;
          openRate = `${Math.round((read / last.sent) * 100)}%`;
        }

        return [
          { label: "Subscribers", value: people?.total ?? 0, kind: "count" },
          {
            label: "Last campaign reached",
            value: last?.sent ?? 0,
            kind: "count",
          },
          { label: "Opened", value: openRate, kind: "text" },
          {
            label: "Going out now",
            value: going?.total ?? 0,
            kind: "count",
            tone: (going?.total ?? 0) > 0 ? "good" : "plain",
          },
        ];
      },
    });

    /**
     * The sender, every minute.
     *
     * Frequent and small rather than rare and large: a campaign to eleven
     * thousand people is a hundred and ten passes of a hundred, and an
     * instance that spends four minutes sending is an instance that is not
     * answering the business's own screens.
     */
    ctx.registerJob({
      name: "send",
      cron: "* * * * *",
      // Re-checked per run, not just at boot: the schedule keeps firing
      // after a licence lapses, and a campaign that still goes out is the
      // paid feature working unattended.
      handler: async () => {
        if (!ctx.entitled({ module: "newsletter" })) {
          return { skipped: "not entitled" };
        }
        // Never a campaign whose unsubscribe link opens nothing; the send
        // route refuses to schedule one, and this is the same rule.
        const base = configuredBaseUrl();
        if (!base) return { skipped: "no address configured" };
        return runDueCampaigns({ baseUrl: base, businessName });
      },
    });

    /**
     * The scheduled vacuum, for instances that asked for one.
     *
     * Hourly, and it decides for itself whether anything is due — the interval
     * a business picked lives in its settings rather than in this schedule.
     */
    ctx.registerJob({
      name: "vacuum",
      cron: "23 4 * * *",
      handler: () => runDueVacuums().then(() => undefined),
    });

    registerLists(ctx, moduleOnly, businessName);
    registerSegments(ctx, moduleOnly);
    registerCampaigns(ctx, businessName, moduleOnly);
    registerTemplates(ctx, businessName, moduleOnly);
    registerImport(ctx, moduleOnly);
    registerPublic(ctx, businessName);
    // Public side too, deliberately: the obligation these two answer belongs
    // to whoever holds the data, not to whoever is still paying for the
    // module that shows it to them. A business does not stop being the
    // controller of what is already in its database because a licence
    // lapsed, and gating a subject access request behind a subscription
    // would recreate the exact false assurance this was built to fix.
    registerNewsletterPrivacy(ctx, businessName);
    registerNewsletterForms(ctx, businessName, moduleOnly);
    registerSmtp(ctx, moduleOnly);
    registerMaintenance(ctx, moduleOnly);
    registerNewsletterOnboarding(ctx);
    registerNewsletterRetention(ctx);
    registerTransactional(ctx, moduleOnly);
    // Public side, like the pages above it: bounce intake must outlive a
    // licence lapse, or the module resumes mailing the dead — see bounces.ts.
    registerBounceWebhook(ctx);

    /** The module's own front page. */
    ctx.app.get(
      "/api/newsletter/dashboard",
      requireSession(),
      requirePermission({ newsletter: ["read"] }),
      moduleOnly,
      async (c: RouteContext) => {
        const orgId = activeOrganizationId(c.get("session"));

        const [people] = await db
          .select({
            total: sql<number>`count(*)::int`,
            enabled: sql<number>`count(*) filter (
              where ${subscribers.status} = 'enabled'
            )::int`,
            blocklisted: sql<number>`count(*) filter (
              where ${subscribers.status} = 'blocklisted'
            )::int`,
          })
          .from(subscribers)
          .where(eq(subscribers.organizationId, orgId));

        /**
         * The lists, broken down the two ways that decide what can be done
         * with one: whether it can be offered on a website, and whether
         * campaigns reach everybody on it or only the confirmed.
         */
        const [listCount] = await db
          .select({
            total: sql<number>`count(*)::int`,
            public: sql<number>`count(*) filter (
              where ${lists.visibility} = 'public'
            )::int`,
            private: sql<number>`count(*) filter (
              where ${lists.visibility} = 'private'
            )::int`,
            single: sql<number>`count(*) filter (
              where ${lists.optin} = 'single'
            )::int`,
            double: sql<number>`count(*) filter (
              where ${lists.optin} = 'double'
            )::int`,
          })
          .from(lists)
          .where(
            and(eq(lists.organizationId, orgId), eq(lists.archived, false)),
          );

        /**
         * Campaigns by standing, and how many messages have actually gone.
         *
         * "Sent" is the number a business is paying for and the one nobody
         * else on this screen answers.
         */
        const [campaignCounts] = await db
          .select({
            total: sql<number>`count(*)::int`,
            draft: sql<number>`count(*) filter (
              where ${campaigns.status} = 'draft'
            )::int`,
            scheduled: sql<number>`count(*) filter (
              where ${campaigns.status} = 'scheduled'
            )::int`,
            running: sql<number>`count(*) filter (
              where ${campaigns.status} = 'running'
            )::int`,
            finished: sql<number>`count(*) filter (
              where ${campaigns.status} = 'finished'
            )::int`,
            cancelled: sql<number>`count(*) filter (
              where ${campaigns.status} = 'cancelled'
            )::int`,
            sent: sql<number>`coalesce(sum(${campaigns.sent}), 0)::bigint`.mapWith(
              asTotal,
            ),
          })
          .from(campaigns)
          .where(eq(campaigns.organizationId, orgId));

        /**
         * Subscribers on no list at all.
         *
         * The reference calls them orphans and it is right to surface them: a
         * person who is on nothing receives nothing, and a business that
         * imported a spreadsheet without choosing a list has a book full of
         * them and no way to notice.
         */
        const [orphaned] = await db
          .select({ total: sql<number>`count(*)::int` })
          .from(subscribers)
          .where(
            and(
              eq(subscribers.organizationId, orgId),
              sql`not exists (
                select 1 from ${subscriptions}
                where ${subscriptions.subscriberId} = ${subscribers.id}
              )`,
            ),
          );

        /** Views and clicks over the last month, for the two small charts. */
        const overTime = async (
          table: typeof campaignViews | typeof campaignClicks,
        ) =>
          db
            .select({
              day: sql<string>`to_char(date_trunc('day', ${table.at}), 'YYYY-MM-DD')`,
              total: sql<number>`count(*)::int`,
            })
            .from(table)
            .where(
              and(
                eq(table.organizationId, orgId),
                sql`${table.at} >= now() - interval '30 days'`,
              ),
            )
            .groupBy(sql`date_trunc('day', ${table.at})`)
            .orderBy(sql`date_trunc('day', ${table.at})`);

        const [views, clicks] = await Promise.all([
          overTime(campaignViews),
          overTime(campaignClicks),
        ]);

        const recent = await db
          .select({
            id: campaigns.id,
            name: campaigns.name,
            subject: campaigns.subject,
            status: campaigns.status,
            sent: campaigns.sent,
            toSend: campaigns.toSend,
            finishedAt: campaigns.finishedAt,
          })
          .from(campaigns)
          .where(eq(campaigns.organizationId, orgId))
          .orderBy(sql`${campaigns.createdAt} desc`)
          .limit(8);

        /**
         * How the list has grown, month by month.
         *
         * The one number a business running a newsletter watches, and the
         * reason it keeps running one.
         */
        const growth = await db
          .select({
            month: sql<string>`to_char(${subscribers.createdAt}, 'YYYY-MM')`,
            total: sql<number>`count(*)::int`,
          })
          .from(subscribers)
          .where(
            and(
              eq(subscribers.organizationId, orgId),
              sql`${subscribers.createdAt} >= now() - interval '6 months'`,
            ),
          )
          .groupBy(sql`to_char(${subscribers.createdAt}, 'YYYY-MM')`)
          .orderBy(sql`to_char(${subscribers.createdAt}, 'YYYY-MM')`);

        return c.json({
          subscribers: {
            ...(people ?? { total: 0, enabled: 0, blocklisted: 0 }),
            orphans: orphaned?.total ?? 0,
          },
          lists: listCount ?? {
            total: 0,
            public: 0,
            private: 0,
            single: 0,
            double: 0,
          },
          campaignCounts: campaignCounts ?? {
            total: 0,
            draft: 0,
            scheduled: 0,
            running: 0,
            finished: 0,
            cancelled: 0,
            sent: 0,
          },
          campaigns: recent,
          growth,
          views,
          clicks,
        });
      },
    );

    // --- settings ------------------------------------------------------------

    /**
     * The settings as a screen may see them: the two credentials out, their
     * presence in. The webhook signing key opens to plaintext and the
     * transactional key hash confirms a guess offline; neither belongs in a
     * response that reaches a browser's memory and its extensions.
     */
    const shownSettings = (
      settings: Awaited<ReturnType<typeof settingsFor>>,
    ) => {
      const { transactionalKeyHash, bounceWebhookKey, ...rest } = settings;
      return {
        ...rest,
        transactionalKeySet: Boolean(transactionalKeyHash),
        bounceWebhookKeySet: Boolean(bounceWebhookKey),
      };
    };

    ctx.app.get(
      "/api/newsletter/settings",
      requireSession(),
      requirePermission({ newsletter: ["read"] }),
      moduleOnly,
      async (c: RouteContext) =>
        c.json({
          settings: shownSettings(
            await settingsFor(activeOrganizationId(c.get("session"))),
          ),
        }),
    );

    ctx.app.put(
      "/api/newsletter/settings",
      requireSession(),
      requirePermission({ newsletter: ["update"] }),
      moduleOnly,
      async (c: RouteContext) => {
        const orgId = activeOrganizationId(c.get("session"));
        const current = await settingsFor(orgId);
        const body = (await c.req.json().catch(() => ({}))) as Record<
          string,
          unknown
        >;

        /**
         * The webhook signing key, pasted from the provider's screen. Write
         * only: a non-empty string sets it, `null` clears it, absent or blank
         * keeps what is there, and anything else is refused. Sealed like a mail server's password, because the
         * webhook has to read it back to check signatures against it.
         */
        const pastedKey =
          asTextOrNothing(body.bounceWebhookKey, "bounceWebhookKey")?.trim() ??
          "";
        if (pastedKey && !secrets.secretsAvailable()) {
          return c.json(
            { error: "this instance cannot store secrets safely yet" },
            400,
          );
        }

        const flag = (key: string, fallback: boolean) =>
          asFlag(body[key], key, fallback);

        /** A whole number inside a range, or what was already there. */
        const whole = (
          field: string,
          fallback: number,
          low: number,
          high: number,
        ) => {
          const value = asWholeNumberOrNothing(body[field], field);
          return value === null
            ? fallback
            : Math.max(low, Math.min(high, value));
        };

        /**
         * One of the four things that can be done about a bounce, or a
         * refusal naming the field. One it did not know kept the old action
         * and answered 200, so "block" looked saved and did nothing.
         */
        const action = (field: string, fallback: string) =>
          asChoice(
            body[field],
            field,
            ["none", "unsubscribe", "blocklist", "delete"],
            fallback as "none",
          );
        /** Absent keeps it; null or empty clears it, as the emptied box does. */
        const clearable = (field: string, stored: string | null) =>
          body[field] === undefined
            ? stored
            : asText(body[field], field).trim() || null;

        /**
         * Bare hostnames, lowercased and de-duplicated.
         *
         * Typed by hand into a textarea, so "Example.com", " example.com " and
         * "https://example.com/" all arrive meaning one thing.
         */
        // Each a list of text, or a 400 naming it: `{}` kept the old list
        // and said saved, and `String({})` was a domain nobody could match.
        const listOf = (value: unknown, field: string) => {
          if (!Array.isArray(value)) {
            throw new RequestFieldError(field, `${field} has to be a list.`);
          }
          return value.map(
            (raw, i) => asTextOrNothing(raw, `${field}[${i}]`) ?? "",
          );
        };
        const domains = (value: unknown, fallback: string[], field: string) => {
          if (value === undefined || value === null) return fallback;
          const out: string[] = [];
          for (const raw of listOf(value, field).slice(0, 200)) {
            const host = raw
              .trim()
              .toLowerCase()
              .replace(/^https?:\/\//, "")
              .replace(/\/.*$/, "");
            if (host && !out.includes(host)) out.push(host);
          }
          return out;
        };

        /** Addresses to tell when something finishes or fails. */
        const addresses = (
          value: unknown,
          fallback: string[],
          field: string,
        ) => {
          if (value === undefined || value === null) return fallback;
          const out: string[] = [];
          for (const raw of listOf(value, field).slice(0, 20)) {
            const one = raw.trim();
            if (one.includes("@") && !out.includes(one)) out.push(one);
          }
          return out;
        };

        const [saved] = await db
          .update(newsletterSettings)
          .set({
            fromName: clearable("fromName", current.fromName),
            fromEmail: clearable("fromEmail", current.fromEmail),
            businessAddress: clearable(
              "businessAddress",
              current.businessAddress,
            ),
            trackViews: flag("trackViews", current.trackViews),
            trackClicks: flag("trackClicks", current.trackClicks),
            identifyTracking: flag(
              "identifyTracking",
              current.identifyTracking,
            ),
            archiveEnabled: flag("archiveEnabled", current.archiveEnabled),
            subscribePageEnabled: flag(
              "subscribePageEnabled",
              current.subscribePageEnabled,
            ),
            listUnsubscribeHeader: flag(
              "listUnsubscribeHeader",
              current.listUnsubscribeHeader,
            ),
            allowPreferences: flag(
              "allowPreferences",
              current.allowPreferences,
            ),
            allowBlocklisting: flag(
              "allowBlocklisting",
              current.allowBlocklisting,
            ),
            allowExport: flag("allowExport", current.allowExport),
            allowWipe: flag("allowWipe", current.allowWipe),
            recordOptinIp: flag("recordOptinIp", current.recordOptinIp),
            domainBlocklist: domains(
              body.domainBlocklist,
              current.domainBlocklist,
              "domainBlocklist",
            ),
            domainAllowlist: domains(
              body.domainAllowlist,
              current.domainAllowlist,
              "domainAllowlist",
            ),
            notifyEmails: addresses(
              body.notifyEmails,
              current.notifyEmails,
              "notifyEmails",
            ),
            bounceWebhookKey: pastedKey
              ? secrets.seal(pastedKey)
              : body.bounceWebhookKey === null
                ? null
                : current.bounceWebhookKey,
            bounceProcessing: flag(
              "bounceProcessing",
              current.bounceProcessing,
            ),
            softBounceCount: whole(
              "softBounceCount",
              current.softBounceCount,
              1,
              50,
            ),
            softBounceAction: action(
              "softBounceAction",
              current.softBounceAction,
            ),
            hardBounceCount: whole(
              "hardBounceCount",
              current.hardBounceCount,
              1,
              50,
            ),
            hardBounceAction: action(
              "hardBounceAction",
              current.hardBounceAction,
            ),
            complaintCount: whole(
              "complaintCount",
              current.complaintCount,
              1,
              50,
            ),
            complaintAction: action("complaintAction", current.complaintAction),
            // Under a provider's rate limit, or the provider does the limiting
            // and it is the business's reputation that pays.
            vacuumEnabled: flag("vacuumEnabled", current.vacuumEnabled),
            // The same: one it did not know kept the old one, with a 200.
            vacuumInterval: asChoice(
              body.vacuumInterval,
              "vacuumInterval",
              ["daily", "weekly", "monthly"],
              current.vacuumInterval as "daily",
            ),
            messageRate: whole("messageRate", current.messageRate, 1, 500),
            // Zero means never pause, which is a real choice for somebody
            // sending to a mail server they own.
            maxErrors: whole("maxErrors", current.maxErrors, 0, 10_000),
            // A batch of ten thousand on a small droplet is an outage.
            batchSize: whole("batchSize", current.batchSize, 10, 1000),
            updatedAt: new Date(),
          })
          .where(eq(newsletterSettings.organizationId, orgId))
          .returning();

        return c.json({ settings: saved ? shownSettings(saved) : saved });
      },
    );

    /**
     * Records a bounce, and acts on it once there have been enough.
     *
     * One bounce is a full mailbox and five is an address that does not exist.
     * A business that blocklists on the first has thrown away a customer over
     * a holiday auto-reply, which is why the threshold exists and why it
     * defaults to doing nothing at all.
     */
    ctx.app.post(
      "/api/newsletter/bounces",
      requireSession(),
      requirePermission({ newsletter: ["update"] }),
      moduleOnly,
      async (c: RouteContext) => {
        const orgId = activeOrganizationId(c.get("session"));
        const body = (await c.req.json().catch(() => ({}))) as Record<
          string,
          unknown
        >;
        const email = asText(body.email, "email").trim();
        if (!email) return c.json({ error: "which address" }, 400);

        // The same judgement the provider webhook reaches — one set of
        // rules, whichever door the bounce came through. See bounces.ts.
        const result = await recordBounce(orgId, {
          email,
          kind: asChoice(
            body.kind,
            "kind",
            ["soft", "hard", "complaint"],
            "soft",
          ),
          // Ours or refused: another business's campaign id put that
          // campaign's name on this business's bounce list.
          campaignId: await ownedIdOrNothing(
            campaigns,
            orgId,
            body.campaignId,
            "campaignId",
          ),
          source: asText(body.source, "source", "manual"),
          detail: asText(body.detail, "detail") || null,
        });
        if (!result.found) return c.json({ error: "not on any list" }, 404);
        return c.json({
          ok: true,
          ...(result.acted ? { acted: result.acted } : {}),
        });
      },
    );

    /**
     * The mail that came back, readable at last.
     *
     * Recording a bounce and acting on it were both built and both tested,
     * and nothing could read `newsletter.bounces` back except a daily total
     * on the dashboard. So the rules blocklisted people correctly and the
     * one question a business is actually asked — "why did you stop mailing
     * this customer?" — had no answer on any screen.
     *
     * Paged, and filterable to one subscriber, because both readers exist:
     * somebody auditing the last week of bounces, and somebody looking at
     * one person's record wondering what happened to them.
     */
    ctx.app.get(
      "/api/newsletter/bounces",
      requireSession(),
      requirePermission({ newsletter: ["read"] }),
      moduleOnly,
      async (c: RouteContext) => {
        const orgId = activeOrganizationId(c.get("session"));
        const subscriberId = c.req.query("subscriberId") ?? "";
        const kind = c.req.query("kind") ?? "";
        const perPage = Math.min(
          100,
          Math.max(
            10,
            Number.parseInt(c.req.query("perPage") ?? "50", 10) || 50,
          ),
        );
        const page = Math.max(
          1,
          Number.parseInt(c.req.query("page") ?? "1", 10) || 1,
        );

        const where = and(
          eq(bounces.organizationId, orgId),
          subscriberId && UUID.test(subscriberId)
            ? eq(bounces.subscriberId, subscriberId)
            : undefined,
          kind === "soft" || kind === "hard" || kind === "complaint"
            ? eq(bounces.kind, kind)
            : undefined,
        );

        const [counted] = await db
          .select({ total: sql<number>`count(*)::int` })
          .from(bounces)
          .where(where);

        /**
         * Joined to the person, because an id is not an answer.
         *
         * Left-joined to the campaign for the same reason and the other way
         * round: a bounce recorded by hand has no campaign, and an inner
         * join would have quietly hidden exactly the rows somebody typed in
         * themselves.
         */
        const rows = await db
          .select({
            id: bounces.id,
            at: bounces.at,
            kind: bounces.kind,
            source: bounces.source,
            detail: bounces.detail,
            subscriberId: bounces.subscriberId,
            email: subscribers.email,
            name: subscribers.name,
            status: subscribers.status,
            campaignId: bounces.campaignId,
            campaign: campaigns.name,
          })
          .from(bounces)
          .innerJoin(
            subscribers,
            and(
              eq(subscribers.id, bounces.subscriberId),
              eq(subscribers.organizationId, bounces.organizationId),
            ),
          )
          .leftJoin(
            campaigns,
            and(
              eq(campaigns.id, bounces.campaignId),
              eq(campaigns.organizationId, bounces.organizationId),
            ),
          )
          .where(where)
          // One report can bounce several addresses in the same instant.
          .orderBy(desc(bounces.at), desc(bounces.id))
          .limit(perPage)
          .offset((page - 1) * perPage);

        return c.json({
          bounces: rows,
          total: counted?.total ?? rows.length,
          page,
          perPage,
        });
      },
    );

    /**
     * Every message of one campaign, for the business that has to explain one.
     *
     * "Did Marta get it" is the question, and without this the only answer is
     * a shrug. Paged, because the answer for eleven thousand people is not a
     * response body.
     */
    ctx.app.get(
      "/api/newsletter/campaigns/:id/messages",
      requireSession(),
      requirePermission({ newsletter: ["read"] }),
      moduleOnly,
      async (c: RouteContext) => {
        const orgId = activeOrganizationId(c.get("session"));
        const id = c.req.param("id") ?? "";
        const status = c.req.query("status") ?? "";
        const page = Math.max(
          1,
          Number.parseInt(c.req.query("page") ?? "1", 10) || 1,
        );

        const rows = await db
          .select({
            id: campaignMessages.id,
            status: campaignMessages.status,
            sentAt: campaignMessages.sentAt,
            error: campaignMessages.error,
            email: subscribers.email,
            name: subscribers.name,
          })
          .from(campaignMessages)
          .innerJoin(
            subscribers,
            eq(subscribers.id, campaignMessages.subscriberId),
          )
          .where(
            and(
              eq(campaignMessages.campaignId, id),
              eq(campaignMessages.organizationId, orgId),
              status ? eq(campaignMessages.status, status) : undefined,
            ),
          )
          /*
           * An order, which this had none of: pages were counted over
           * whatever order the database reached the rows in, and that moves
           * while a send is updating them, so a recipient turned up on two
           * pages and another on none.
           */
          .orderBy(asc(campaignMessages.id))
          .limit(100)
          .offset((page - 1) * 100);

        return c.json({ messages: rows, page });
      },
    );
  },
});
