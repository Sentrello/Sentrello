import { and, db, eq, inArray, ne, schema } from "@sentrello/db";
import { dayOf } from "@sentrello/db/day";
import { raiseInvoice } from "@sentrello/db/documents";
import { timezoneFor } from "@sentrello/db/timezone";
import { calendarDay } from "@sentrello/module-sdk";
import { isOneSubscriptionsProblem, oneRunAtATime } from "./helpers";
import { planUsage } from "./schema";
import { agreedTax, subscriberTax } from "./tax";
import {
  claimUsage,
  markUsageInvoiced,
  meteredInvoiceLine,
  meteredLines,
} from "./usage";

/**
 * Usage settled on its own clock, for the charges that do not wait for a renewal.
 *
 * A subscription billed yearly with a meter on it is the case this exists for.
 * Settling its usage with the subscription means a year of somebody else's costs
 * carried as exposure, and then one alarming invoice instead of twelve ordinary
 * ones — which is a support conversation and a cash-flow problem at the same
 * time. So a charge can carry a period of its own and be settled here instead: the
 * subscription is annual, the usage is monthly.
 *
 * **Daily, not monthly.** The boundary is the first of the month *where the
 * business is*, and a job that ran monthly in one timezone would miss it for
 * everybody else. Run every day, do nothing on the twenty-nine days where no
 * boundary has passed — the window is empty on those, and an empty window costs
 * one query.
 *
 * It raises a usage-only invoice, because there is no subscription charge to put
 * beside it: the subscription was billed in advance months ago. Where the
 * boundary is the subscription's own renewal day, this leaves the window alone
 * and the renewal carries it (`settling: "own"` in `meteredLines`) — so one
 * customer never gets two invoices on one day, whichever job reaches the day
 * first where the business is.
 */

export interface SettlementRun {
  /** Usage invoices raised. */
  issued: number;
  /** Periods that came to less than the plan's minimum and were carried. */
  carried: number;
  skipped: { profileId: string; reason: string }[];
  /** Set when another sweep was already under way, which did the work. */
  busy?: boolean;
}

export async function settleUsageOnItsOwnClock(
  now = new Date(),
  options: { organizationId?: string } = {},
): Promise<SettlementRun> {
  return (
    (await oneRunAtATime(
      `subscriptions-usage-settlement:${options.organizationId ?? "*"}`,
      () => settleAll(now, options),
    )) ?? { issued: 0, carried: 0, skipped: [], busy: true }
  );
}

async function settleAll(
  now: Date,
  options: { organizationId?: string },
): Promise<SettlementRun> {
  const run: SettlementRun = { issued: 0, carried: 0, skipped: [] };

  /*
   * Only the plans with a charge on a clock of its own, and only the
   * subscriptions on those plans. The alternative is every active subscription
   * on the instance every night, which on a business with two thousand members
   * is two thousand queries to discover that none of them meters anything.
   */
  const metered = await db
    .select({ planItemId: planUsage.planItemId })
    .from(planUsage)
    .where(
      and(
        ne(planUsage.billEvery, "subscription"),
        ...(options.organizationId
          ? [eq(planUsage.organizationId, options.organizationId)]
          : []),
      ),
    );
  const planIds = [...new Set(metered.map((row) => row.planItemId))];
  if (planIds.length === 0) return run;

  const due = await db
    .select()
    .from(schema.recurringProfiles)
    .where(
      and(
        eq(schema.recurringProfiles.kind, "subscription"),
        eq(schema.recurringProfiles.active, true),
        inArray(schema.recurringProfiles.planItemId, planIds),
        ...(options.organizationId
          ? [
              eq(
                schema.recurringProfiles.organizationId,
                options.organizationId,
              ),
            ]
          : []),
      ),
    );

  for (const profile of due) {
    const orgId = profile.organizationId;

    /*
     * Paused and cancelled subscriptions are left alone, for the same reason the
     * billing run leaves them: a paused customer agreed to a break, and a
     * cancelled one is settled on the way out by the run that stopped them.
     */
    if (profile.status === "paused" || profile.status === "cancelled") continue;

    const lines = await meteredLines(orgId, profile, profile.nextRunAt, {
      settling: "own",
      timezone: await timezoneFor(orgId),
      now,
    });
    if (lines.length === 0) continue;

    const billable = lines.filter((line) => line.settlement.bill);
    run.carried += lines.length - billable.length;
    if (billable.length === 0) continue;

    const [plan] = profile.planItemId
      ? await db
          .select({ name: schema.billableItems.name })
          .from(schema.billableItems)
          .where(
            and(
              eq(schema.billableItems.id, profile.planItemId),
              eq(schema.billableItems.organizationId, orgId),
            ),
          )
          .limit(1)
      : [];

    const tax = await subscriberTax(
      orgId,
      profile.contactId,
      agreedTax(profile),
    );
    const upTo = billable[0]?.window.to;
    const note = `${plan?.name ?? profile.name ?? "Subscription"} — what was used up to ${calendarDay(dayOf(upTo ?? now))}`;

    try {
      await db.transaction(async (tx) => {
        const claims: string[] = [];
        const invoiceLines: ReturnType<typeof meteredInvoiceLine>[] = [];
        for (const line of billable) {
          const claimed = await claimUsage(tx, orgId, profile.id, line);
          if (!claimed) continue;
          claims.push(claimed.id);
          invoiceLines.push(meteredInvoiceLine(line, tax));
        }
        // Every window was claimed by something else since it was read — a
        // second run of this sweep. Nothing to raise, and nothing wrong.
        if (claims.length === 0) return;

        const raised = await raiseInvoice(orgId, {
          contactId: profile.contactId,
          currency: profile.currency,
          notes: note,
          lines: invoiceLines,
          tx,
        });
        if (!raised) throw new Error("the usage invoice raised nothing");
        await markUsageInvoiced(tx, orgId, claims, raised.id);
        run.issued += 1;
      });
    } catch (err) {
      /*
       * One subscription's problem, not the sweep's — the same bargain the
       * billing run makes. A closed month and a currency nobody has priced both
       * land here; the window stays unclaimed, so it settles once somebody fixes
       * the cause rather than silently never.
       */
      if (!isOneSubscriptionsProblem(err)) throw err;
      run.skipped.push({
        profileId: profile.id,
        reason: `the usage invoice could not be raised: ${(err as Error).message}`,
      });
    }
  }

  return run;
}
