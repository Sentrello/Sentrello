import { and, db, desc, eq, schema, sql } from "@sentrello/db";
import { creditFor } from "@sentrello/db/credit";
import { activePaymentAccount } from "@sentrello/db/payments";
import { contactByPortalToken, moneyLocale } from "@sentrello/db/portal";
import { asTextOrNothing } from "@sentrello/db/request-values";
import {
  type Interval,
  anchorFrom,
  cancellation,
  inTrial,
  nextRun,
} from "@sentrello/db/subscriptions";
import { timezoneFor } from "@sentrello/db/timezone";
import type { ModuleContext, RouteContext } from "@sentrello/module-sdk";
import { callerKey, customerThemeFor, rateLimit } from "@sentrello/module-sdk";
import { nextInvoicesFor } from "./next-invoice";
import { subscriptionsPage } from "./portal-page";
import { pausingAllowed } from "./settings";

/**
 * A subscriber's own view of what they pay this business every period, and
 * the three things they can do about it without ringing up: pause, resume,
 * cancel.
 *
 * ## Who is asking, and why this credential
 *
 * The portal token — the same 32-byte link this module already sends for
 * viewing an invoice and for saving a card (`autopay-routes.ts`), minted by
 * the platform's own `ensurePortalToken`. Not a fourth mechanism: a business
 * selling subscriptions may have no website at all (a gym, an MSP, a window
 * cleaner — see the module's own doc comment), so Shop's customer accounts
 * (a password and a storefront's allowed origins) do not fit every seller,
 * and inventing a second login just for this module would be a second answer
 * to "who is this customer" beside Shop's. The token needs no signup and
 * already reaches the subscriber's inbox on every invoice, receipt and
 * dunning notice this module sends.
 *
 * **Why no second, mailed confirmation token, unlike the Newsletter's export
 * and erase.** That second factor exists there because the subscriber's
 * first token is spent on unsubscribing — a click most subscribers make once
 * — and is already sitting inside every open- and click-tracking link a
 * campaign wraps it in, aggressively pre-fetched by corporate mail scanners.
 * A subscriptions portal token is not campaign-tracked and travels far less:
 * it appears in transactional mail sent to one person. Pause, resume and
 * cancel are also not the erase/export case's kind of action — nothing is
 * destroyed, cancelling take effect at the *next* renewal and can be undone
 * before then (`uncancel`), and the codebase already trusts this same token,
 * alone, for comparable stakes: accepting a quote and paying an invoice
 * (`modules-free/invoicing`). A leaked token here can cost a business a
 * renewal it would have collected, not a subscriber their data or their
 * money — the wrong side of that trade to spend a mailed round-trip on.
 *
 * ## Why every mutation is org- and contact-scoped in one query
 *
 * `contactByPortalToken` already resolves to exactly one contact of exactly
 * one organization — the token *is* that scoping. Every query below repeats
 * both `organizationId` and `contactId` anyway, in the same `where` that
 * finds the row, so a subscription can never be reached by naming its id
 * under someone else's token: there is no row to find.
 *
 * ## Why an advisory lock on a plain state transition
 *
 * Nothing here calls a processor, so a double click cannot charge twice. It
 * can still race itself: two "resume" requests a few milliseconds apart both
 * reading "paused" before either has written "active" would both step
 * `nextRunAt` forward, or (worse, if the stepping differed) disagree about
 * when the next bill falls. Locked on the subscription id, held for the
 * whole read-modify-write, so the second request sees what the first just
 * did and answers "already active" rather than acting again.
 *
 * ## Entitlement, deliberately not checked here
 *
 * A subscriber's only way to stop being billed must not depend on whether
 * the business kept paying for this module. Gating cancel behind entitlement
 * would strand a subscriber mid-subscription with no way out the moment the
 * business's licence lapsed, which is the one outcome worse than the module
 * losing its screens. Same footing as the autopay portal routes beside these.
 *
 * This used to be argued the other way round — that the engine raising the
 * invoices was platform code and went on running regardless, so cancelling
 * had to keep working to stop it. That was false twice over: the engine was
 * Pro's, and the billing run is now this module's own and stops with the
 * licence. The conclusion stands and the reason is the plain one — a
 * customer's way out is not the business's to let expire.
 */

const ACTIONS = new Set(["pause", "resume", "cancel", "uncancel"]);

/**
 * A test's hand on the timing between the read and the write below, the way
 * `dunning.ts`'s mailer and `privacy.ts`'s `mailOverride` are elsewhere in
 * this codebase. Two real requests racing each other over the network
 * already overlap here without any help; a same-process test firing both
 * with `Promise.all` can resolve too close together to actually interleave,
 * which would let the advisory lock below go untested by an assertion that
 * happened to pass for the wrong reason.
 */
let raceWindowForTest: (() => Promise<void>) | null = null;
export function subscriberPortalRaceWindowForTest(
  fn: (() => Promise<void>) | null,
) {
  raceWindowForTest = fn;
}

export function registerSubscriberPortal(ctx: ModuleContext) {
  /** What this subscriber pays every period, and where each one stands. */
  /**
   * Whether there is anywhere for a card to go.
   *
   * The same pair `/portal/:token/autopay` checks before it does anything:
   * Stripe, with a key. Asked here so the link is offered only when pressing
   * it leads somewhere, and answered in one place so the two cannot disagree
   * about it.
   */
  const canSaveACard = async (organizationId: string): Promise<boolean> => {
    const account = await activePaymentAccount(organizationId);
    return Boolean(account?.secretKey) && account?.provider === "stripe";
  };

  ctx.app.get("/portal/:token/subscriptions", async (c: RouteContext) => {
    const token = c.req.param("token") ?? "";
    const contact = await contactByPortalToken(token, callerKey(c));
    if (!contact) return c.notFound();

    /*
     * The whole row, narrowed afterwards rather than in the query.
     *
     * Planning what the next invoice will say needs most of a profile — the
     * schedule, the end date, the cancellation date, the price and the plan —
     * so the select cannot be the eleven columns the page draws. What the JSON
     * answer carries is unchanged, which is the point of narrowing it below: a
     * client that asked for braces before gets the same braces.
     */
    const profiles = await db
      .select()
      .from(schema.recurringProfiles)
      .where(
        and(
          eq(schema.recurringProfiles.organizationId, contact.organizationId),
          eq(schema.recurringProfiles.contactId, contact.id),
          eq(schema.recurringProfiles.kind, "subscription"),
        ),
      )
      .orderBy(desc(schema.recurringProfiles.nextRunAt));

    const rows = profiles.map((p) => ({
      id: p.id,
      name: p.name,
      status: p.status,
      interval: p.interval,
      intervalCount: p.intervalCount,
      quantity: p.quantity,
      unitPriceCents: p.unitPriceCents,
      currency: p.currency,
      nextRunAt: p.nextRunAt,
      cancelAt: p.cancelAt,
      trialEndsAt: p.trialEndsAt,
    }));

    /*
     * A browser gets a page; anything else gets the JSON it always got.
     *
     * The account page links here as "View", and until now that handed a
     * customer a wall of braces with `unitPriceCents` in it. The JSON was
     * never wrong — it had no reader. It still answers for one: a client that
     * asks for `application/json`, or adds `?format=json`, gets exactly what
     * it did before.
     */
    const accept = c.req.header("accept") ?? "";
    /*
     * HTML only when the caller asked for it. A browser always says
     * text/html; fetch with no Accept header says anything-goes, and so does
     * curl — so the default stays JSON and every existing caller is
     * untouched.
     */
    const wantsHtml =
      c.req.query("format") !== "json" && accept.includes("text/html");
    if (!wantsHtml) return c.json({ subscriptions: rows });

    const [org] = await db
      .select({
        name: schema.organizations.name,
        countryCode: schema.organizations.countryCode,
      })
      .from(schema.organizations)
      .where(eq(schema.organizations.id, contact.organizationId))
      .limit(1);

    const planned = await nextInvoicesFor(contact.organizationId, profiles);

    const { theme, setCookie } = customerThemeFor({
      query: (name) => c.req.query(name),
      header: (name) => c.req.header(name),
    });
    if (setCookie) c.header("set-cookie", setCookie, { append: true });

    return c.html(
      subscriptionsPage({
        businessName: org?.name ?? "Your subscriptions",
        credit: await creditFor(contact.organizationId, true),
        customerName: contact.name,
        /*
         * What each one will cost next, worked out by the same function the
         * nightly run obeys.
         *
         * The card said "Next payment, 1 December" and the price per period,
         * which is not the same thing as what will be charged: it is before
         * tax, before a discount that has run out, and it says "1 December" to
         * somebody whose subscription ends in November. The commonest question a
         * customer opens this page with — what am I about to pay — was the one
         * thing on it they had to work out themselves.
         */
        rows: rows.map((row, i) => ({
          ...row,
          next: planned[i]
            ? {
                money: planned[i]?.money ?? null,
                period: planned[i]?.period ?? null,
                says: planned[i]?.says ?? "",
                usage: planned[i]?.usage?.map((used) => ({
                  meter: used.meter,
                  /*
                   * Counted per meter, because one charge may price several —
                   * "1,010 minutes, 1,100 megabytes" against one amount. A single
                   * count beside a bundle's total would be right about a
                   * one-meter charge and quietly wrong about every other.
                   */
                  counts: used.quantities,
                  amountCents: used.amountCents,
                  /*
                   * A customer sees what is accruing as well as what is being
                   * invoiced. A balance under the business's minimum is money
                   * they owe on a bill that is not coming this time — hiding it
                   * means two periods arriving at once with no warning, which is
                   * the complaint this page exists to prevent.
                   */
                  carrying: used.billing === false,
                })),
              }
            : null,
        })),
        allowPause: await pausingAllowed(contact.organizationId),
        accountUrl: `/account/${token}`,
        /*
         * Where a subscriber replaces the card, offered rather than described.
         *
         * `/portal/:token/autopay` has been built and reachable since autopay
         * shipped, and nothing linked it — so "update the card without emailing
         * anybody", which is what this page is sold on, meant knowing an
         * address. Absent when no processor is connected, because that route
         * redirects straight back here and a link that returns you to the page
         * you pressed it on reads as a fault.
         */
        cardUrl: (await canSaveACard(contact.organizationId))
          ? `/portal/${token}/autopay`
          : null,
        locale: moneyLocale(org?.countryCode),
        path: `/portal/${token}/subscriptions`,
        theme,
        notice:
          c.req.query("done") === "1"
            ? "Saved. Your subscription has been updated."
            : undefined,
      }),
    );
  });

  /**
   * Pausing, resuming, cancelling or un-cancelling one subscription of one's
   * own.
   *
   * What each action means is the platform's own rule
   * (`@sentrello/db/subscriptions`), shared with the scheduler that raises
   * the invoice and with the staff screen's identical verbs in `routes.ts` —
   * two implementations of "what does cancelling mean" would eventually
   * disagree about somebody's money. The one place a subscriber's version
   * differs on purpose: cancelling is always at the end of the period
   * already paid for, never today — a business acting on somebody's behalf
   * may choose immediately; a subscriber acting on their own may not.
   */
  ctx.app.post("/portal/:token/subscriptions/:id", async (c: RouteContext) => {
    const token = c.req.param("token") ?? "";
    const contact = await contactByPortalToken(token, callerKey(c));
    if (!contact) return c.notFound();

    const limited = rateLimit(`subscriptions:portal:${contact.id}`, 20, 60_000);
    if (!limited.allowed) {
      return c.json({ error: "too many changes at once; wait a minute" }, 429);
    }

    /*
     * A form post as well as a JSON one.
     *
     * The page this route now serves has a button per action and no
     * JavaScript — which is what works in a mail client's browser, on a bad
     * connection, and with scripts blocked. A form sends
     * `application/x-www-form-urlencoded`, so reading only JSON meant every
     * button on that page did nothing.
     */
    const contentType = c.req.header("content-type") ?? "";
    const fromForm = !contentType.includes("application/json");
    // Text or a 400 naming it: `String({})` was an action nobody offered.
    const action =
      asTextOrNothing(
        fromForm
          ? (await c.req.formData().catch(() => new FormData())).get("action")
          : ((await c.req.json().catch(() => ({}))) as { action?: unknown })
              .action,
        "action",
      ) ?? "";

    /*
     * Where a browser goes afterwards, and why 303.
     *
     * A form post that answers with a body leaves the page showing a result
     * that reloading will re-submit. `See Other` sends the browser back to
     * the page with a GET, so refreshing does nothing and the back button is
     * not a second cancellation.
     */
    const backToPage = (message: "1" | "0" = "1") =>
      c.redirect(`/portal/${token}/subscriptions?done=${message}`, 303);

    if (!ACTIONS.has(action)) {
      return fromForm
        ? backToPage("0")
        : c.json({ error: "pause, resume, cancel or uncancel" }, 400);
    }

    const id = c.req.param("id") ?? "";

    return await db.transaction(async (tx) => {
      // One mutation on this subscription at a time — see the note above.
      await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${id}))`);

      const [subscription] = await tx
        .select()
        .from(schema.recurringProfiles)
        .where(
          and(
            eq(schema.recurringProfiles.id, id),
            // Theirs, checked in the same query that finds the row —
            // there is no id in this request that could name anyone
            // else's subscription and still find one.
            eq(schema.recurringProfiles.organizationId, contact.organizationId),
            eq(schema.recurringProfiles.contactId, contact.id),
            eq(schema.recurringProfiles.kind, "subscription"),
          ),
        )
        .limit(1);
      if (!subscription) return c.json({ error: "not found" }, 404);
      if (raceWindowForTest) await raceWindowForTest();

      const now = new Date();
      const zone = await timezoneFor(contact.organizationId);
      const patch: Record<string, unknown> = {};

      if (action === "pause") {
        /*
         * The same setting the business's own screen obeys.
         *
         * This is the door that matters: a portal link is handed to a
         * customer and then never watched, so a business that never chose to
         * allow pausing must not find out that it did by a subscription
         * quietly stopping paying.
         */
        if (!(await pausingAllowed(subscription.organizationId))) {
          // A business that switched pausing off after handing out this link.
          return fromForm
            ? backToPage("0")
            : c.json({ error: "pausing is not available" }, 409);
        }
        if (subscription.status === "cancelled") {
          return c.json({ error: "that subscription has already ended" }, 409);
        }
        if (subscription.status === "paused") {
          return c.json({ ok: true, status: "paused" });
        }
        /*
         * Only something running can be paused.
         *
         * A subscription parked by dunning (`unpaid`) or stopped by its end
         * date is already off, and pausing it was a way back on: resume writes
         * it active, so pause-then-resume undid the rule that only a payment
         * brings an unpaid subscription back.
         */
        if (
          !subscription.active ||
          !["active", "trialing", "past_due"].includes(subscription.status)
        ) {
          return c.json({ error: "that subscription is not running" }, 409);
        }
        patch.status = "paused";
        // Belt beside the braces: the scheduler already skips a "paused"
        // status on its own, but nothing else that reads `active` should
        // have to know that.
        patch.active = false;
      } else if (action === "resume") {
        if (subscription.status !== "paused") {
          return c.json({ error: "that subscription is not paused" }, 409);
        }
        /*
         * Picked up from today's schedule, not from where it stopped. A
         * subscription paused for three months would otherwise raise
         * three invoices the moment it restarted, for months in which the
         * customer had nothing. Stepped with the platform's own schedule
         * arithmetic so a weekly subscription restarts a week out and a
         * monthly one billed on the 31st stays on the 31st.
         */
        let next = new Date(subscription.nextRunAt);
        while (next <= now) {
          next = nextRun(
            next,
            subscription.interval as Interval,
            subscription.intervalCount,
            anchorFrom(subscription.anchorDay),
          );
        }
        patch.status = inTrial(subscription.trialEndsAt, now, zone)
          ? "trialing"
          : "active";
        patch.active = true;
        patch.nextRunAt = next;
      } else if (action === "cancel") {
        if (subscription.status === "cancelled") {
          return c.json({ error: "that subscription has already ended" }, 409);
        }
        if (subscription.cancelAt) {
          return c.json({
            ok: true,
            status: "cancelling",
            endsAt: subscription.cancelAt,
          });
        }
        // Never immediately — see the note above.
        Object.assign(patch, cancellation(now, subscription.nextRunAt, false));
      } else {
        // uncancel
        if (!subscription.cancelAt) {
          return c.json({ error: "that subscription is not canceled" }, 409);
        }
        /*
         * Too late once the date has come. The run ended it there, and taking
         * the cancellation back afterwards wiped the date it ended on while
         * leaving it ended: a subscription that stopped, with no record of
         * when, and no longer counted among those that had.
         */
        if (subscription.status === "cancelled") {
          return c.json({ error: "that subscription has already ended" }, 409);
        }
        // A customer only ever cancels at the period, which leaves the
        // status as it was, so there is nothing else to put back.
        patch.cancelAt = null;
        patch.cancelledAt = null;
      }

      await tx
        .update(schema.recurringProfiles)
        .set(patch)
        .where(
          and(
            eq(
              schema.recurringProfiles.organizationId,
              subscription.organizationId,
            ),
            eq(schema.recurringProfiles.id, subscription.id),
          ),
        );

      if (fromForm) return backToPage();
      return c.json({
        ok: true,
        status: (patch.status as string | undefined) ?? subscription.status,
        ...(action === "cancel" ? { endsAt: patch.cancelAt } : {}),
      });
    });
  });
}
