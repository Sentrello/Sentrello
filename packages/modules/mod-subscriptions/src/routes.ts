import {
  activeOrganizationId,
  requirePermission,
  requireSession,
} from "@sentrello/auth/hono";
import {
  and,
  db,
  desc,
  eq,
  inArray,
  isNotNull,
  isNull,
  schema,
} from "@sentrello/db";
import {
  RATE_SCALE,
  baseCurrency,
  rateOn,
  toBaseCents,
} from "@sentrello/db/currency";
import { dayIn } from "@sentrello/db/day";
import { bpToPpm } from "@sentrello/db/money";
import { activePaymentAccount } from "@sentrello/db/payments";
import { inTrial } from "@sentrello/db/subscriptions";
import { dayFrom, timezoneFor } from "@sentrello/db/timezone";
import type { ModuleContext, RouteContext } from "@sentrello/module-sdk";
import { type ModuleOnly, refuseUnwritable } from "./helpers";
import { nextInvoiceFor, tonightsRun } from "./next-invoice";
import { planFor, rateFor } from "./proration";
import type { AppliedChange, ProrationQuote } from "./proration";
import {
  autopayOptOuts,
  cardsOnFile,
  planChanges,
  subscriptionDiscounts,
} from "./schema";
import { pausingAllowed } from "./settings";
import { changeTerms, changesTerms, quoteTerms } from "./terms";

/**
 * Selling the same thing every month, and looking after the people who buy it.
 *
 * A subscription is a customer, a plan, and the price they agreed to. It bills
 * through the recurring machinery that already exists — one scheduler, because
 * two things that each believe they own a renewal is how somebody is charged
 * twice — and adds the part a subscription business actually spends its time
 * on: trials, pauses, upgrades, and cancellations that take effect at the end
 * of the period the customer has already paid for.
 *
 * A plan is a catalogue item with a billing interval on it. Not a table of its
 * own: a plan is priced and taxed exactly like anything else this business
 * sells, and a second catalogue would be a second answer to what a thing costs.
 */

import {
  asChoice,
  asFlag,
  asIdOrNothing,
  asStoredCents,
  asWholeNumber,
  fits,
} from "@sentrello/db/request-values";

/** A choice, or nothing when nothing was sent. */
const asChoiceOrNothing = <T extends string>(
  value: unknown,
  field: string,
  choices: readonly T[],
): T | null =>
  value === undefined || value === null || value === ""
    ? null
    : asChoice(value, field, choices);
import { ownedIdOrNothing } from "@sentrello/db/owned";
/*
 * The rules live in `@sentrello/db/subscriptions` rather than here, because
 * three things act on them: these screens, the scheduler that raises the
 * invoice, and a customer signing in to the shop to cancel their own. What a
 * cancellation means must not depend on which of the three did it.
 */
import {
  BILLING_INTERVALS,
  type BillingInterval,
  type Interval,
  SUBSCRIPTION_STATUSES,
  type SubscriptionStatus,
  anchorFrom,
  cancellation,
  firstRun,
  isBillingInterval,
  nextRun,
} from "@sentrello/db/subscriptions";
import { asText } from "@sentrello/db/text-columns";

export {
  BILLING_INTERVALS,
  type BillingInterval,
  isBillingInterval,
  SUBSCRIPTION_STATUSES,
  type SubscriptionStatus,
  firstRun,
  cancellation,
};

/**
 * A day somebody typed, or nothing.
 *
 * `new Date` stored a full timestamp as the instant it was, and rolled the 30th
 * of February forward to the 2nd of March rather than refusing it — a
 * subscription starting on a day nobody picked. A start, a trial end and a next
 * run are all days.
 */
const parseDate = dayFrom;

/** The schedule's next run after `now`, stepped on from where it stopped. */
function fromToday(
  profile: {
    nextRunAt: Date;
    interval: string;
    intervalCount: number;
    anchorDay: number | null;
  },
  now: Date,
): Date {
  let next = new Date(profile.nextRunAt);
  while (next <= now) {
    next = nextRun(
      next,
      profile.interval as Interval,
      profile.intervalCount,
      anchorFrom(profile.anchorDay),
    );
  }
  return next;
}

interface SubscriptionInput {
  contactId?: unknown;
  planItemId?: unknown;
  quantity?: unknown;
  unitPriceCents?: unknown;
  interval?: unknown;
  intervalCount?: unknown;
  startsOn?: unknown;
  trialEndsAt?: unknown;
  name?: unknown;
  autoSend?: unknown;
  externalRef?: unknown;
  currency?: unknown;
}

export function registerSubscriptions(
  ctx: ModuleContext,
  moduleOnly: ModuleOnly,
) {
  // -------------------------------------------------------------------------
  // Plans — the catalogue items that carry a billing interval
  // -------------------------------------------------------------------------

  ctx.app.get(
    "/api/subscriptions/plans",
    requireSession(),
    requirePermission({ subscriptions: ["read"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const rows = await db
        .select()
        .from(schema.billableItems)
        .where(
          and(
            eq(schema.billableItems.organizationId, orgId),
            isNotNull(schema.billableItems.billingInterval),
          ),
        )
        .orderBy(schema.billableItems.name);
      // Which plans bill by invoice for every subscriber they gain.
      const outs = await db
        .select({ refId: autopayOptOuts.refId })
        .from(autopayOptOuts)
        .where(
          and(
            eq(autopayOptOuts.organizationId, orgId),
            eq(autopayOptOuts.kind, "plan"),
          ),
        );
      const invoiced = new Set(outs.map((o) => o.refId));
      const plans = rows.map((plan) => ({
        ...plan,
        autoCollect: !invoiced.has(plan.id),
      }));
      return c.json({ plans });
    },
  );

  /**
   * Turning an item into a plan, or making one outright.
   *
   * The same endpoint does both because they are the same act: a plan is a
   * thing you sell with a period attached, and a business that already sells
   * "Monthly support" as a line on an invoice should not have to type it in
   * again to sell it on a repeat.
   */
  ctx.app.post(
    "/api/subscriptions/plans",
    requireSession(),
    requirePermission({ subscriptions: ["manage"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const body = (await c.req.json().catch(() => ({}))) as Record<
        string,
        unknown
      >;

      if (!isBillingInterval(body.billingInterval)) {
        return c.json(
          { error: `interval must be one of ${BILLING_INTERVALS.join(", ")}` },
          400,
        );
      }
      const count = asWholeNumber(
        body.billingIntervalCount,
        "billingIntervalCount",
        1,
      );
      if (!Number.isInteger(count) || count < 1) {
        return c.json({ error: "every how many of those?" }, 400);
      }

      const itemId = asIdOrNothing(body.itemId, "itemId");
      if (itemId) {
        const [row] = await db
          .update(schema.billableItems)
          .set({
            billingInterval: body.billingInterval,
            billingIntervalCount: count,
          })
          .where(
            and(
              eq(schema.billableItems.id, itemId),
              eq(schema.billableItems.organizationId, orgId),
            ),
          )
          .returning();
        if (!row) return c.json({ error: "not found" }, 404);
        return c.json({ plan: row });
      }

      const name = asText(body.name, "name").trim();
      if (!name) return c.json({ error: "a name" }, 400);
      const unitPriceCents = body.unitPriceCents;
      if (!Number.isInteger(unitPriceCents) || (unitPriceCents as number) < 0) {
        return c.json(
          { error: "the price must be a whole number of cents" },
          400,
        );
      }
      // A price no column keeps is a 400 naming it, not the database's 500.
      fits(unitPriceCents as number, "unitPriceCents");

      // A tax of ours, or none: another business's rate was copied onto every
      // subscription to the plan and taxed nothing, and a non-id was a 500.
      const taxDefinitionId = await ownedIdOrNothing(
        schema.taxDefinitions,
        orgId,
        body.taxDefinitionId,
        "taxDefinitionId",
      );

      const [row] = await db
        .insert(schema.billableItems)
        .values({
          organizationId: orgId,
          name,
          description: (body.description as string) ?? null,
          unitPriceCents: unitPriceCents as number,
          unit: "subscription",
          kind: "service",
          taxDefinitionId,
          billingInterval: body.billingInterval,
          billingIntervalCount: count,
        })
        .returning();
      return c.json({ plan: row }, 201);
    },
  );

  /** Withdrawing a plan. Subscribers on it keep their price and their dates. */
  ctx.app.delete(
    "/api/subscriptions/plans/:id",
    requireSession(),
    requirePermission({ subscriptions: ["manage"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const [row] = await db
        .update(schema.billableItems)
        .set({ active: false })
        .where(
          and(
            eq(schema.billableItems.id, c.req.param("id") ?? ""),
            eq(schema.billableItems.organizationId, orgId),
          ),
        )
        .returning();
      if (!row) return c.json({ error: "not found" }, 404);
      return c.json({ withdrawn: row.id });
    },
  );

  /**
   * How this plan collects: automatically (the default, and the point of a
   * subscription) or by invoice, for a plan sold to customers who pay on
   * purchase orders. A plan-level opt-out covers every subscription on the
   * plan without touching each one; an individual subscription can also be
   * opted out on its own screen.
   */
  ctx.app.patch(
    "/api/subscriptions/plans/:id",
    requireSession(),
    requirePermission({ subscriptions: ["manage"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const id = c.req.param("id") ?? "";
      const body = (await c.req.json().catch(() => ({}))) as Record<
        string,
        unknown
      >;
      /*
       * How it collects, and nothing else. The read answers with the whole
       * catalogue item, and a name or a price sent back here was answered 200
       * beside `autoCollect` and kept as it was.
       */
      const item =
        "belongs to the catalogue item this plan sells — edit it there";
      const period =
        "is set by POST /api/subscriptions/plans with this plan's itemId";
      refuseUnwritable(body, {
        name: item,
        description: item,
        unitPriceCents: item,
        taxDefinitionId: item,
        billingInterval: period,
        billingIntervalCount: period,
      });
      if (typeof body.autoCollect !== "boolean") {
        return c.json({ error: "nothing to change" }, 400);
      }
      const plan = await planFor(orgId, id);
      if (!plan) return c.json({ error: "not found" }, 404);

      if (body.autoCollect) {
        await db
          .delete(autopayOptOuts)
          .where(
            and(
              eq(autopayOptOuts.organizationId, orgId),
              eq(autopayOptOuts.kind, "plan"),
              eq(autopayOptOuts.refId, id),
            ),
          );
      } else {
        await db
          .insert(autopayOptOuts)
          .values({ organizationId: orgId, kind: "plan", refId: id })
          .onConflictDoNothing();
      }
      return c.json({ plan: { ...plan, autoCollect: body.autoCollect } });
    },
  );

  // -------------------------------------------------------------------------
  // Subscriptions
  // -------------------------------------------------------------------------

  ctx.app.get(
    "/api/subscriptions",
    requireSession(),
    requirePermission({ subscriptions: ["read"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const rows = await db
        .select({
          id: schema.recurringProfiles.id,
          name: schema.recurringProfiles.name,
          contactId: schema.recurringProfiles.contactId,
          customerName: schema.contacts.name,
          customerEmail: schema.contacts.email,
          planItemId: schema.recurringProfiles.planItemId,
          planName: schema.billableItems.name,
          quantity: schema.recurringProfiles.quantity,
          unitPriceCents: schema.recurringProfiles.unitPriceCents,
          currency: schema.recurringProfiles.currency,
          interval: schema.recurringProfiles.interval,
          intervalCount: schema.recurringProfiles.intervalCount,
          status: schema.recurringProfiles.status,
          active: schema.recurringProfiles.active,
          startedAt: schema.recurringProfiles.startedAt,
          trialEndsAt: schema.recurringProfiles.trialEndsAt,
          nextRunAt: schema.recurringProfiles.nextRunAt,
          cancelAt: schema.recurringProfiles.cancelAt,
          cancelledAt: schema.recurringProfiles.cancelledAt,
          generatedCount: schema.recurringProfiles.generatedCount,
          lastGeneratedAt: schema.recurringProfiles.lastGeneratedAt,
          autoSend: schema.recurringProfiles.autoSend,
          externalRef: schema.recurringProfiles.externalRef,
          // The discount that stands, if one does, so the screen can say
          // "was 50.00, 10% off" without a request per row.
          discountKind: subscriptionDiscounts.kind,
          discountFollows: subscriptionDiscounts.follows,
          discountValue: subscriptionDiscounts.value,
          discountPeriods: subscriptionDiscounts.periods,
          discountPerPeriodCents: subscriptionDiscounts.perPeriodCents,
          listUnitPriceCents: subscriptionDiscounts.listUnitPriceCents,
        })
        .from(schema.recurringProfiles)
        .leftJoin(
          schema.contacts,
          eq(schema.recurringProfiles.contactId, schema.contacts.id),
        )
        .leftJoin(
          schema.billableItems,
          eq(schema.recurringProfiles.planItemId, schema.billableItems.id),
        )
        .leftJoin(
          subscriptionDiscounts,
          and(
            eq(subscriptionDiscounts.profileId, schema.recurringProfiles.id),
            eq(
              subscriptionDiscounts.organizationId,
              schema.recurringProfiles.organizationId,
            ),
            isNull(subscriptionDiscounts.endedAt),
          ),
        )
        .where(
          and(
            eq(schema.recurringProfiles.organizationId, orgId),
            eq(schema.recurringProfiles.kind, "subscription"),
          ),
        )
        .orderBy(desc(schema.recurringProfiles.active));

      /**
       * What the business is owed every month, whatever the plans are billed
       * at. A yearly plan is a twelfth of itself here — the question "what do
       * we make a month" has one answer, and a mix of intervals must not make
       * it unanswerable.
       */
      /*
       * In the business's own money, at today's rate: a figure about the
       * months ahead. Summed in whatever each plan is billed in, a euro
       * subscription's cents were added to the dollars as dollars.
       */
      const live = rows.filter(
        (row) => row.active && row.status !== "cancelled",
      );
      const rates = new Map<string, number>();
      for (const currency of new Set(live.map((row) => row.currency))) {
        rates.set(
          currency,
          (await rateOn(orgId, currency, new Date())) ?? RATE_SCALE,
        );
      }
      const perMonth = live.reduce((sum, row) => {
        const line = (row.unitPriceCents ?? 0) * (row.quantity ?? 1);
        const every = row.intervalCount ?? 1;
        const months =
          row.interval === "yearly"
            ? 12 * every
            : row.interval === "quarterly"
              ? 3 * every
              : row.interval === "weekly"
                ? every / 4.345
                : every;
        return (
          sum +
          toBaseCents(
            Math.round(line / months),
            rates.get(row.currency) ?? RATE_SCALE,
          )
        );
      }, 0);

      /*
       * How each subscription's money is collected, said on the list itself:
       * a card and its last four, "no card" when collection is automatic but
       * nothing is on file (the state that must be visible, because it bills
       * by invoice while looking like it should not), or opted out. A card
       * only counts under the keys currently enabled — a sandbox card does
       * not exist to the live account.
       */
      const account = await activePaymentAccount(orgId);
      const canCharge =
        account?.provider === "stripe" && Boolean(account.secretKey);
      const cards = canCharge
        ? await db
            .select()
            .from(cardsOnFile)
            .where(
              and(
                eq(cardsOnFile.organizationId, orgId),
                eq(cardsOnFile.mode, account?.mode ?? "live"),
                inArray(cardsOnFile.contactId, [
                  ...new Set(rows.map((r) => r.contactId)),
                  // inArray refuses an empty list.
                  "00000000-0000-0000-0000-000000000000",
                ]),
              ),
            )
        : [];
      const cardByContact = new Map(
        cards.map((card) => [card.contactId, card]),
      );
      const outs = await db
        .select({ kind: autopayOptOuts.kind, refId: autopayOptOuts.refId })
        .from(autopayOptOuts)
        .where(eq(autopayOptOuts.organizationId, orgId));
      const outSet = new Set(outs.map((o) => `${o.kind}:${o.refId}`));

      /*
       * The discount that used to stand, and why it stopped.
       *
       * `endReason` says of itself that it is "expired | removed | superseded —
       * how it came to an end", and it was written at the ending and read by
       * nothing: the list joins only the open discount, so a subscription that
       * had one showed nothing at all about it afterwards. "This customer was on
       * ten per cent off — what happened?" had no answer on the screen where
       * somebody is about to decide whether to give it again.
       *
       * One query for the page, newest ending first, and the map keeps the first
       * it sees per subscription.
       */
      const ended = await db
        .select({
          profileId: subscriptionDiscounts.profileId,
          kind: subscriptionDiscounts.kind,
          value: subscriptionDiscounts.value,
          perPeriodCents: subscriptionDiscounts.perPeriodCents,
          endedAt: subscriptionDiscounts.endedAt,
          endReason: subscriptionDiscounts.endReason,
        })
        .from(subscriptionDiscounts)
        .where(
          and(
            eq(subscriptionDiscounts.organizationId, orgId),
            isNotNull(subscriptionDiscounts.endedAt),
          ),
        )
        .orderBy(desc(subscriptionDiscounts.endedAt));
      const lastEnded = new Map<string, (typeof ended)[number]>();
      for (const row of ended) {
        if (!lastEnded.has(row.profileId)) lastEnded.set(row.profileId, row);
      }

      const subscriptions = rows.map((row) => {
        const card = cardByContact.get(row.contactId);
        return {
          ...row,
          optedOut: outSet.has(`subscription:${row.id}`),
          planOptedOut:
            row.planItemId !== null && outSet.has(`plan:${row.planItemId}`),
          cardBrand: card?.brand ?? null,
          cardLast4: card?.last4 ?? null,
          // Only where none stands now: a live discount is the whole story, and
          // two discounts on one line is a line nobody reads.
          lastDiscount: row.discountKind
            ? null
            : (lastEnded.get(row.id) ?? null),
        };
      });

      return c.json({ subscriptions, monthlyRecurringCents: perMonth });
    },
  );

  ctx.app.post(
    "/api/subscriptions",
    requireSession(),
    requirePermission({ subscriptions: ["manage"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const body = (await c.req.json().catch(() => ({}))) as SubscriptionInput;

      const contactId = asIdOrNothing(body.contactId, "contactId");
      if (!contactId) return c.json({ error: "pick a customer" }, 400);
      const [customer] = await db
        .select({ id: schema.contacts.id })
        .from(schema.contacts)
        .where(
          and(
            eq(schema.contacts.id, contactId),
            eq(schema.contacts.organizationId, orgId),
          ),
        )
        .limit(1);
      if (!customer) return c.json({ error: "unknown customer" }, 400);

      const planItemId = asIdOrNothing(body.planItemId, "planItemId");
      const plan = planItemId ? await planFor(orgId, planItemId) : null;
      if (planItemId && !plan) return c.json({ error: "unknown plan" }, 400);
      // Withdrawn is withdrawn for a new sale. The screen hid it, and a
      // request naming it sold it all the same.
      if (plan && !plan.active) {
        return c.json({ error: "that plan has been withdrawn" }, 400);
      }

      /**
       * The plan sets the terms; anything sent explicitly overrides it.
       *
       * That is how a discount is given without inventing a second plan for
       * one customer, and why the agreed price is stored here rather than read
       * from the catalogue each period.
       */
      // One of the intervals, or a 400: a typo quietly took the plan's.
      const interval =
        asChoiceOrNothing(body.interval, "interval", BILLING_INTERVALS) ??
        plan?.billingInterval ??
        null;
      if (!isBillingInterval(interval)) {
        return c.json({ error: "how often should it bill?" }, 400);
      }
      const intervalCount = asWholeNumber(
        body.intervalCount,
        "intervalCount",
        plan?.billingIntervalCount ?? 1,
      );
      if (!Number.isInteger(intervalCount) || intervalCount < 1) {
        return c.json({ error: "every how many of those?" }, 400);
      }

      const unitPriceCents =
        body.unitPriceCents === undefined
          ? (plan?.unitPriceCents ?? null)
          : asStoredCents(body.unitPriceCents, "unitPriceCents");
      if (
        unitPriceCents === null ||
        !Number.isInteger(unitPriceCents) ||
        unitPriceCents < 0
      ) {
        return c.json(
          { error: "the price must be a whole number of cents" },
          400,
        );
      }
      const quantity = asWholeNumber(body.quantity, "quantity", 1);
      if (!Number.isInteger(quantity) || quantity < 1) {
        return c.json({ error: "how many?" }, 400);
      }
      /*
       * What each invoice will charge, refused here rather than by the billing
       * run. Each figure fit and the two together did not, and the first
       * anybody heard of it was a renewal that failed every night at two.
       */
      fits(unitPriceCents * quantity, "unitPriceCents × quantity");

      // The business's day when nothing was typed, not the instant the form was
      // saved: a subscription started at nine in the evening in New York is not
      // a subscription that started tomorrow.
      //
      // Sent and unreadable is refused, never read as "not sent": `["500"]`
      // for a start began the subscription today, and for a trial's end
      // billed at once a customer who had been promised a free month.
      for (const field of ["startsOn", "trialEndsAt"] as const) {
        const sent = body[field];
        if (
          sent !== undefined &&
          sent !== null &&
          sent !== "" &&
          !parseDate(sent)
        ) {
          return c.json({ error: `${field} is not a date` }, 400);
        }
      }
      const startsOn =
        parseDate(body.startsOn) ?? dayIn(new Date(), await timezoneFor(orgId));
      const trialEndsAt = parseDate(body.trialEndsAt);
      if (trialEndsAt && trialEndsAt < startsOn) {
        return c.json({ error: "a trial cannot end before it starts" }, 400);
      }

      const taxRatePpm = await rateFor(orgId, plan?.taxDefinitionId ?? null);

      /*
       * What this one bills in, and the business's own when nobody says.
       *
       * `?? "USD"` meant every subscription sold on a GBP or EUR instance
       * was written in dollars — and since no dollar rate is recorded on a
       * business that does not trade in dollars, the billing run then
       * refused the profile every month, for the lifetime of the customer.
       * The same fallback was found on invoices and quotes the same week.
       *
       * Refused here rather than at the first run, because a subscription
       * is a promise that renews: discovering at the end of month one that
       * it can never raise an invoice is discovering it a month late, every
       * time.
       */
      const currency = asText(
        body.currency,
        "currency",
        await baseCurrency(orgId),
      );
      if ((await rateOn(orgId, currency, new Date())) === null) {
        return c.json(
          {
            error: `no exchange rate recorded for ${currency} — record one under Money, in Tax and currency, first`,
          },
          400,
        );
      }

      const [subscription] = await db
        .insert(schema.recurringProfiles)
        .values({
          organizationId: orgId,
          kind: "subscription",
          contactId,
          name: (body.name as string) ?? plan?.name ?? null,
          planItemId,
          quantity,
          unitPriceCents,
          // Millionths are the truth; the basis-point column keeps the
          // nearest whole figure for anything still reading it.
          taxRatePpm,
          taxRateBp: Math.round(taxRatePpm / 100),
          taxDefinitionId: plan?.taxDefinitionId ?? null,
          currency,
          interval,
          intervalCount,
          nextRunAt: firstRun(startsOn, trialEndsAt),
          // The day it bills on from now on: started on the 31st, it bills on
          // the 31st of every month that has one, and the last day of the rest.
          anchorDay: firstRun(startsOn, trialEndsAt).getUTCDate(),
          status: trialEndsAt ? "trialing" : "active",
          startedAt: startsOn,
          trialEndsAt,
          autoSend: asFlag(body.autoSend, "autoSend", false),
          externalRef: (body.externalRef as string) ?? null,
        })
        .returning();

      return c.json({ subscription }, 201);
    },
  );

  /**
   * What a change would cost, before anybody makes it.
   *
   * Read-only and read-permissioned: asking what something costs is not
   * changing it, and the screen asks on every keystroke of a new seat count.
   *
   * It lives here, beside the PATCH, and prices through `quoteTerms` —
   * exactly the function the PATCH prices through. It used to live in
   * `proration.ts` and call `resolveTarget` + `quoteChange` directly, which
   * skipped the discount step in between: a subscriber with a standing
   * discount was quoted the list price, the screen sent that figure back as
   * `expectTotalCents`, and the change was refused as stale. Two doors, two
   * arithmetics, and a discounted subscriber whose plan could not be changed
   * at all. There is one arithmetic now, and it is not possible for the
   * quote and the change to disagree because there is nowhere for them to.
   */
  ctx.app.post(
    "/api/subscriptions/:id/plan-change/quote",
    requireSession(),
    requirePermission({ subscriptions: ["read"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const [profile] = await db
        .select()
        .from(schema.recurringProfiles)
        .where(
          and(
            eq(schema.recurringProfiles.id, c.req.param("id") ?? ""),
            eq(schema.recurringProfiles.organizationId, orgId),
            eq(schema.recurringProfiles.kind, "subscription"),
          ),
        )
        .limit(1);
      if (!profile) return c.json({ error: "not found" }, 404);

      const body = (await c.req.json().catch(() => ({}))) as Record<
        string,
        unknown
      >;
      const priced = await quoteTerms(orgId, profile, body, new Date());
      if ("error" in priced) {
        return c.json({ error: priced.error }, priced.status);
      }
      return c.json({ quote: priced.quote });
    },
  );

  /**
   * Everything that happens to a subscription after it starts.
   *
   * One endpoint rather than five, because they are all the same edit to the
   * same row and a screen that has to remember which verb does what is a
   * screen that gets it wrong.
   */
  ctx.app.patch(
    "/api/subscriptions/:id",
    requireSession(),
    requirePermission({ subscriptions: ["manage"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const id = c.req.param("id") ?? "";
      const body = (await c.req.json().catch(() => ({}))) as Record<
        string,
        unknown
      >;

      const [existing] = await db
        .select()
        .from(schema.recurringProfiles)
        .where(
          and(
            eq(schema.recurringProfiles.id, id),
            eq(schema.recurringProfiles.organizationId, orgId),
            eq(schema.recurringProfiles.kind, "subscription"),
          ),
        )
        .limit(1);
      if (!existing) return c.json({ error: "not found" }, 404);

      /*
       * What this route can change, and nothing else said yes to.
       *
       * An action it did not know — `"pasue"` — matched none of the four
       * below and was answered 200 with whatever else was in the body; the
       * subscription went on running. And the read answers with the whole
       * row, so a start, a trial end or a status sent back here was answered
       * 200 and kept as it was.
       */
      if (body.action !== undefined) {
        asChoice(body.action, "action", [
          "pause",
          "resume",
          "cancel",
          "uncancel",
        ]);
      }
      const started =
        "is set when the subscription starts — move the next invoice with nextRunAt";
      const fromPlan = "comes from the plan — change it with planItemId";
      const byAction = "changes with action: pause, resume, cancel or uncancel";
      const counted = "is counted by the billing run";
      refuseUnwritable(body, {
        ...(body.action !== "cancel"
          ? { immediately: "goes with action: cancel" }
          : {}),
        ...(body.planItemId === null
          ? {
              planItemId:
                "cannot be emptied — move it to another plan, or change the price with unitPriceCents",
            }
          : {}),
        startsOn: started,
        trialEndsAt: started,
        name: fromPlan,
        interval: fromPlan,
        intervalCount: fromPlan,
        currency: "is fixed when the subscription starts",
        contactId: "is the customer it was started for, and fixed",
        status: byAction,
        active: byAction,
        cancelAt: byAction,
        cancelledAt: byAction,
        generatedCount: counted,
        lastGeneratedAt: counted,
      });

      const now = new Date();
      const patch: Record<string, unknown> = {};

      /*
       * `active` moves with the status, both ways.
       *
       * It is the flag the scheduler filters on, and the subscriber's own
       * portal has always set it — so this screen leaving it alone made the
       * two doors disagree about the same act. A subscription paused here
       * stayed "active" and went on counting towards what the business is
       * owed each month; one the customer paused and the business resumed
       * came back reading active on every screen and was never billed again,
       * because the flag the scheduler reads was still off.
       */
      if (body.action === "pause") {
        /*
         * Off unless this business turned it on.
         *
         * Refused here as well as hidden on the screen, because a control
         * that is only hidden is a control anybody can still reach with a
         * request — and what pausing protects against is a subscriber who
         * pays nothing while keeping a rate given for paying.
         */
        if (!(await pausingAllowed(orgId))) {
          return c.json({ error: "pausing is switched off" }, 409);
        }
        if (existing.status === "cancelled") {
          return c.json({ error: "that subscription has ended" }, 409);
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
          existing.status !== "paused" &&
          (!existing.active ||
            !["active", "trialing", "past_due"].includes(existing.status))
        ) {
          return c.json({ error: "that subscription is not running" }, 409);
        }
        patch.status = "paused";
        patch.active = false;
      }

      if (body.action === "resume") {
        if (existing.status !== "paused") {
          return c.json({ error: "that subscription is not paused" }, 409);
        }
        patch.status = inTrial(
          existing.trialEndsAt,
          now,
          await timezoneFor(orgId),
        )
          ? "trialing"
          : "active";
        patch.active = true;
        /**
         * Picked up from today's schedule, not from where it stopped.
         *
         * A subscription paused for three months would otherwise raise three
         * invoices the moment it resumed, for periods in which the customer
         * had nothing. Stepped with the platform's own schedule arithmetic,
         * exactly as the subscriber's portal steps it, so a weekly
         * subscription restarts a week out and a monthly one billed on the
         * 31st keeps the 31st — the two doors arrive at one date.
         */
        patch.nextRunAt = fromToday(existing, now);
      }

      if (body.action === "cancel") {
        const decided = cancellation(
          now,
          existing.nextRunAt,
          asFlag(body.immediately, "immediately", false),
        );
        Object.assign(patch, decided);
      }

      if (body.action === "uncancel") {
        if (!existing.cancelAt) {
          return c.json({ error: "that subscription is not canceled" }, 409);
        }
        patch.cancelAt = null;
        patch.cancelledAt = null;
        // Ending at the period never changed the status, so only one that
        // was stopped there and then has a status to give back.
        if (existing.status === "cancelled") {
          patch.status = inTrial(
            existing.trialEndsAt,
            now,
            await timezoneFor(orgId),
          )
            ? "trialing"
            : "active";
          patch.active = true;
          /*
           * And from today, as a resume is. Stopped there and then, the
           * schedule stayed where it stopped, so taking it back months later
           * billed every period it had been off, one after another.
           */
          patch.nextRunAt = fromToday(existing, now);
        }
      }

      /**
       * A plan, a price or a seat count — the three ways what somebody pays
       * changes — are `terms.ts`'s business, not this route's. What it costs,
       * when it is charged and what becomes of a standing discount are the
       * same questions whichever door asks them, and the Shop's account page
       * asks them too.
       */
      const terms = changesTerms(body);

      if (body.nextRunAt !== undefined) {
        const when = parseDate(body.nextRunAt);
        if (!when) return c.json({ error: "unreadable date" }, 400);
        patch.nextRunAt = when;
        // Moved by hand is moved for good: the months after keep this day.
        patch.anchorDay = when.getUTCDate();
      }

      if (body.autoSend !== undefined)
        patch.autoSend = asFlag(body.autoSend, "autoSend");
      if (body.externalRef !== undefined) {
        patch.externalRef = body.externalRef || null;
      }

      /**
       * Automatic collection is the default — that is what a subscription
       * is — so the stored fact is the exception: a row says "this one bills
       * by invoice and waits", for the customer with purchase orders or the
       * council that cannot pay by card. Turning collection back on deletes
       * the row rather than writing a second kind of row that means yes.
       */
      let collectionChanged = false;
      if (body.autoCollect !== undefined) {
        if (asFlag(body.autoCollect, "autoCollect")) {
          await db
            .delete(autopayOptOuts)
            .where(
              and(
                eq(autopayOptOuts.organizationId, orgId),
                eq(autopayOptOuts.kind, "subscription"),
                eq(autopayOptOuts.refId, id),
              ),
            );
        } else {
          await db
            .insert(autopayOptOuts)
            .values({ organizationId: orgId, kind: "subscription", refId: id })
            .onConflictDoNothing();
        }
        collectionChanged = true;
      }

      if (!terms && Object.keys(patch).length === 0) {
        if (collectionChanged) return c.json({ subscription: existing });
        return c.json({ error: "nothing to change" }, 400);
      }

      /*
       * The terms first, so a change this route is going to refuse — a
       * cancelled subscription, a figure that has moved since it was
       * quoted — refuses before anything else in the body has been written.
       */
      let row: typeof existing | undefined = existing;
      let quote: ProrationQuote | null = null;
      let applied: AppliedChange | null = null;
      if (terms) {
        // Against the subscription as it was found: the proration settles the
        // period already billed on the old terms.
        const changed = await changeTerms(orgId, existing, body, now);
        if ("error" in changed) {
          return c.json(
            { error: changed.error, quote: changed.quote ?? null },
            changed.status,
          );
        }
        row = changed.subscription;
        quote = changed.quote;
        applied = changed.applied;
      }

      if (Object.keys(patch).length > 0) {
        [row] = await db
          .update(schema.recurringProfiles)
          .set(patch)
          .where(
            and(
              eq(schema.recurringProfiles.id, id),
              eq(schema.recurringProfiles.organizationId, orgId),
            ),
          )
          .returning();
      }

      return c.json({ subscription: row, quote, applied });
    },
  );

  /**
   * Every invoice **this subscription** has raised, newest first.
   *
   * It used to resolve the subscription's `contactId` and return that
   * contact's last fifty invoices — every subscription they hold and every
   * one-off sale besides. The heading above the table reads "Billed so far
   * — N invoices", so on any customer with more than one thing on the books
   * the count and the list disagreed, on one screen, about the same
   * customer's money.
   *
   * A subscription's invoices are the ones something in this module tied to
   * it: `recurringPeriods.invoiceId` for each period billed, and
   * `planChanges.invoiceId` for a mid-period upgrade that raised its own.
   * `total` is the count before the page limit, so the heading can say how
   * many there are rather than how many fitted.
   */
  ctx.app.get(
    "/api/subscriptions/:id/invoices",
    requireSession(),
    requirePermission({ subscriptions: ["read"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const id = c.req.param("id") ?? "";
      const [subscription] = await db
        .select({ id: schema.recurringProfiles.id })
        .from(schema.recurringProfiles)
        .where(
          and(
            eq(schema.recurringProfiles.id, id),
            eq(schema.recurringProfiles.organizationId, orgId),
          ),
        )
        .limit(1);
      if (!subscription) return c.json({ error: "not found" }, 404);

      const [periods, changes] = await Promise.all([
        db
          .select({ invoiceId: schema.recurringPeriods.invoiceId })
          .from(schema.recurringPeriods)
          .where(
            and(
              eq(schema.recurringPeriods.organizationId, orgId),
              eq(schema.recurringPeriods.profileId, id),
              isNotNull(schema.recurringPeriods.invoiceId),
            ),
          ),
        db
          .select({ invoiceId: planChanges.invoiceId })
          .from(planChanges)
          .where(
            and(
              eq(planChanges.organizationId, orgId),
              eq(planChanges.profileId, id),
              isNotNull(planChanges.invoiceId),
            ),
          ),
      ]);
      const ids = [
        ...new Set(
          [...periods, ...changes]
            .map((row) => row.invoiceId)
            .filter((invoiceId): invoiceId is string => invoiceId !== null),
        ),
      ];
      if (ids.length === 0) return c.json({ invoices: [], total: 0 });

      const invoices = await db
        .select({
          id: schema.invoices.id,
          number: schema.invoices.number,
          status: schema.invoices.status,
          issueDate: schema.invoices.issueDate,
          totalCents: schema.invoices.totalCents,
          currency: schema.invoices.currency,
        })
        .from(schema.invoices)
        .where(
          and(
            eq(schema.invoices.organizationId, orgId),
            inArray(schema.invoices.id, ids),
          ),
        )
        .orderBy(desc(schema.invoices.issueDate))
        .limit(50);
      return c.json({ invoices, total: ids.length });
    },
  );

  /**
   * What the next invoice on one subscription will say, before it is sent.
   *
   * The same function the nightly run obeys, so this is a dry run rather than a
   * description of one: the amount here is the amount that arrives, through the
   * same arithmetic, including whether the business's prices already contain the
   * tax. A screen that multiplied price by quantity would be £20 out on a
   * gross-quoting business and right on an American one, which is the worst
   * kind of wrong.
   */
  ctx.app.get(
    "/api/subscriptions/:id/next-invoice",
    requireSession(),
    requirePermission({ subscriptions: ["read"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const id = c.req.param("id") ?? "";
      const [profile] = await db
        .select()
        .from(schema.recurringProfiles)
        .where(
          and(
            eq(schema.recurringProfiles.id, id),
            eq(schema.recurringProfiles.organizationId, orgId),
            eq(schema.recurringProfiles.kind, "subscription"),
          ),
        )
        .limit(1);
      if (!profile) return c.json({ error: "not found" }, 404);

      return c.json({ next: await nextInvoiceFor(orgId, profile) });
    },
  );

  /**
   * Tonight's run, before it happens.
   *
   * Every subscription the nightly job will pick up, and what it will do to
   * each — bill it, wait, stop it, or refuse because somebody has to fix
   * something first. That last one is why this screen is worth having: a
   * subscription whose plan has been deleted, or that was never priced, is
   * skipped silently every night and the only trace is a line in a log nobody
   * reads.
   *
   * Through the end of the day rather than this instant, because somebody
   * looking at this in the morning means "today".
   */
  ctx.app.get(
    "/api/subscriptions/tonight",
    requireSession(),
    requirePermission({ subscriptions: ["read"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const zone = await timezoneFor(orgId);
      // The last instant of today where the business is. `dayIn` gives today's
      // midnight; a day later, less a millisecond, is tonight.
      const endOfToday = new Date(
        dayIn(new Date(), zone).getTime() + 86_400_000 - 1,
      );
      return c.json({ run: await tonightsRun(orgId, endOfToday) });
    },
  );
}
