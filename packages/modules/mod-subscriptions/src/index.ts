/*
 * Loaded for its side effect: this module says which of its tables are
 * evidence of money and which are not, before it registers a policy that
 * sweeps one. `addRetention` refuses a table no repository has placed.
 */
import "./classification";
import { emailAdapter, mailConfigured } from "@sentrello/email";
import { defineModule, publicBodyLimit } from "@sentrello/module-sdk";
import { registerSubscriptionsAccountSection } from "./account-section";
import { registerAnalytics } from "./analytics";
import { SUBSCRIPTIONS_SERVICE, subscriptionsApi } from "./api";
import { runAutopay } from "./autopay";
import { registerAutopay } from "./autopay-routes";
import { runSubscriptionBilling } from "./billing";
import { registerDiscounts, runDiscounts } from "./discounts";
import { runDunning } from "./dunning";
import { registerDunning } from "./dunning-routes";
import { registerSubscriptionsOnboarding } from "./onboarding";
import { registerSubscriptionsPersonalData } from "./personal-data";
import { registerProration } from "./proration";
import { registerSubscriptions } from "./routes";
import { cardsOnFile } from "./schema";
import { registerSubscriptionSettings } from "./settings";
import { registerSubscriberPortal } from "./subscriber-portal";
import { registerSubscriptionsSummary } from "./summary";
import { registerUsage } from "./usage-routes";
import { settleUsageOnItsOwnClock } from "./usage-settlement";

/**
 * Selling the same thing every month.
 *
 * A business that sells a wash club, a box every fortnight, a retainer or a
 * membership is a different business from one that sells a thing once: what it
 * spends its time on is who is on which plan, whose trial ends this week, and
 * who has given notice. That is this module, and it is the only place those
 * screens exist.
 *
 * It is a module in its own right, and deliberately not an extra for the Shop.
 * It touches no Shop table. Requiring the Shop would turn away the businesses
 * this is most for: a gym, an agency on a retainer, an MSP, a window cleaner
 * on a monthly round. None of them sell online.
 *
 * It raises its own invoices — `billing.ts`, at 02:00 — and it is the only
 * thing that raises them. Invoicing's recurring engine skips
 * `kind: "subscription"` outright, so there is one scheduler per renewal —
 * two that each believe they own one is how somebody is charged twice.
 *
 * Its own portal link lets a subscriber pause, resume or cancel what they pay
 * — see `subscriber-portal.ts` — so a business with no Shop and no website at
 * all still gets a working self-service surface, not only one that comes
 * with a storefront. The Shop's own customer accounts read
 * `recurringProfiles` too, for a subscriber who already has a password there;
 * neither depends on the other being turned on.
 */
export default defineModule({
  id: "subscriptions",
  optional: true,
  // Without this the host never creates the dunning tables: the module loads,
  // and every request against them fails on a relation that does not exist.
  migrations: {
    dir: `${import.meta.dir}/../drizzle`,
    table: "__drizzle_migrations_subscriptions",
  },
  ui: `${import.meta.dir}/../ui/index.js`,
  register(ctx) {
    // What names a CRM contact, so a merge moves it and a delete asks.
    ctx.registerContactLink?.({
      id: "cards",
      table: cardsOnFile,
      contact: cardsOnFile.contactId,
      organization: cardsOnFile.organizationId,
      one: "card on file",
      many: "cards on file",
      onDelete: "block",
      onePerContact: true,
    });
    /*
     * How much a stranger may post, on every public door this module opens.
     *
     * The server's own ceiling is sized for the one feature that legitimately
     * wants half a gigabyte — reading an archive back in, behind a session and a
     * permission. Everything here is a form: a few hundred bytes, from a caller
     * with no account. Counted off the stream rather than taken from
     * `content-length`, which is a claim by the sender.
     */
    for (const doors of ["/portal/*"]) {
      ctx.app.use(doors, publicBodyLimit());
    }

    ctx.registerPermission("subscriptions:read");
    ctx.registerPermission("subscriptions:manage");
    /*
     * Recording what a customer used, which is not managing a subscription.
     *
     * Its own action because the thing doing it is a script: a meter posts
     * readings from whatever counts them, on a schedule, with a key somebody
     * has put in a cron job. Handing that `manage` would hand it cancelling,
     * repricing and pausing every subscription in the business, which is a
     * great deal more than it needs to add up gigabytes.
     */
    ctx.registerPermission("subscriptions:meter");
    registerSubscriptionsAccountSection(ctx);

    /*
     * Top level, in Sales, between the Shop and the Newsletter. This is
     * something a business sells rather than a way of keeping its books, and
     * somebody hunting for it looks among the other things they sell.
     */
    registerSubscriptionsOnboarding(ctx);
    registerSubscriptionSettings(ctx);
    registerSubscriptionsSummary(ctx);
    /*
     * What this module holds about a person, which is a saved card.
     *
     * Not a route: the export and erasure hooks are called by the platform's
     * privacy screen.
     */
    registerSubscriptionsPersonalData(ctx);

    ctx.registerNav({
      id: "subscriptions",
      label: "Subscriptions",
      icon: "refresh-cw",
      order: 27,
      group: "Sales",
      requires: { subscriptions: ["read"] },
    });

    /**
     * Five pages, not one screen with four tabs.
     *
     * James, 2026-09-20. The tabs meant the sidebar said this module had a
     * single screen, every one of its four views shared a URL, and nothing
     * could be linked to or bookmarked. The figures along the top stay on
     * every page: "how many subscribers, how much a month, how many cards
     * are failing" is the question the module exists to answer.
     *
     * Settings is the last of them and is new. The controls existed — the
     * dunning cadence, the proration policy — buried inside the tab that
     * used them, which is a settings screen nobody could find.
     */
    for (const page of [
      { id: "subscriptions-list", label: "Subscribers", icon: "users" },
      /*
       * What tonight's billing will do, before it does it. Second because it
       * is the operational question — "is anything about to go wrong" — and
       * the catalogue underneath it changes once a quarter.
       */
      {
        id: "subscriptions-tonight",
        label: "Tonight's billing",
        icon: "clock",
      },
      { id: "subscriptions-plans", label: "Plans", icon: "clipboard" },
      {
        id: "subscriptions-dunning",
        label: "Payment trouble",
        icon: "credit-card",
      },
      { id: "subscriptions-trends", label: "Trends", icon: "chart" },
      {
        id: "subscriptions-settings",
        label: "Settings",
        icon: "settings",
        section: "Settings",
      },
    ]) {
      ctx.registerNav({
        ...page,
        parent: "subscriptions",
        group: "Sales",
        requires: { subscriptions: ["read"] },
      });
    }

    /**
     * The night's billing: every subscription whose period has come round
     * raises its invoice.
     *
     * 02:00, the hour recurring invoices have always run on, and an hour
     * before the sweep that charges the cards — so the money is collected
     * against documents that already exist and are already in the books.
     */
    ctx.registerJob({
      name: "subscriptions-billing",
      cron: "0 2 * * *",
      handler: async () => {
        return runSubscriptionBilling(new Date(), {
          mailer: mailConfigured() ? emailAdapter() : null,
          sentrelloCredit: false,
        });
      },
    });

    /**
     * Usage that settles on its own clock rather than on a renewal.
     *
     * 03:00, after the billing run at 02:00: a renewal that falls today has
     * already taken its meters' windows by then, so a customer never gets a
     * usage invoice beside a renewal invoice on the same day.
     *
     * Daily rather than monthly, because the boundary is the first of the month
     * where the business is — a monthly job would hit it in one timezone and miss
     * it in every other. On the twenty-nine days with no boundary behind them the
     * window is empty and the sweep does nothing.
     */
    ctx.registerJob({
      name: "subscriptions-usage-settlement",
      cron: "0 3 * * *",
      handler: async () => {
        return settleUsageOnItsOwnClock(new Date());
      },
    });

    /**
     * The morning collection, an hour after the billing run raises the
     * day's invoices at 02:00: every open subscription invoice whose
     * customer keeps a card on file is charged, so they wake to an invoice
     * already settled and a receipt beside it. A decline opens the dunning
     * cycle there and then — the same cycle the 08:00 round runs forward —
     * rather than waiting out a quiet period meant for people paying by
     * link.
     */
    ctx.registerJob({
      name: "subscriptions-autopay",
      cron: "0 3 * * *",
      handler: async () => {
        return runAutopay(new Date(), mailConfigured() ? emailAdapter() : null);
      },
    });

    /**
     * The collection round, once a day after the morning's invoices.
     *
     * Daily is the honest cadence for a schedule measured in days: the
     * shortest interval in any retry schedule is one day, so running more
     * often could only send the same letter sooner than promised.
     */
    ctx.registerJob({
      name: "subscriptions-dunning",
      /*
       * Hourly, and the run decides whether morning has come where each business
       * is — see `CHASE_FROM_HOUR` in `dunning.ts`. This was `0 8 * * *`, which is
       * two in the morning in Denver for a letter asking somebody's customer for
       * money. Safe to run twenty-four times instead of once: a retry is gated by
       * its own due date and keyed by an attempt slot, and the discount sweep below
       * skips any invoice whose grossing entry is already in the books.
       */
      cron: "0 * * * *",
      handler: async () => {
        const chased = await runDunning(
          new Date(),
          mailConfigured() ? emailAdapter() : null,
        );
        /*
         * Discounts ride the same round: end the ones whose periods have run
         * out, and put yesterday's discounted invoices into the books as
         * gross income and Sales Discounts. Daily for the same reason as the
         * letters — the shortest thing either sweep measures is a day.
         */
        const discounts = await runDiscounts(new Date());
        return { ...chased, ...discounts };
      },
    });

    registerAnalytics(ctx);
    registerAutopay(ctx);
    registerDiscounts(ctx);
    registerDunning(ctx);
    registerProration(ctx);
    registerSubscriptions(ctx);
    registerUsage(ctx);
    registerSubscriberPortal(ctx);
    /*
     * What another module may use. The Shop's account page changes a
     * subscriber's seat count through this rather than writing the column
     * itself — one answer to "what does that cost and when is it charged",
     * asked by name because a bundle cannot import another bundle.
     */
    ctx.provide(SUBSCRIPTIONS_SERVICE, subscriptionsApi);
  },
});
