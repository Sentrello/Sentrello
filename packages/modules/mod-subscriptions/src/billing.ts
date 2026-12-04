import { and, db, eq, lte, schema } from "@sentrello/db";
import { configuredBaseUrl } from "@sentrello/db/base-url";
import { dayIn, dayOf } from "@sentrello/db/day";
import { invoiceDefaultsFor, raiseInvoice } from "@sentrello/db/documents";
import { closedThrough } from "@sentrello/db/ledger";
import { businessIdentity, ensurePortalToken } from "@sentrello/db/portal";
import { calendarDay } from "@sentrello/module-sdk";

import { timezoneFor } from "@sentrello/db/timezone";
import { invoiceEmail } from "@sentrello/email/templates";
import type { DunningMailer } from "./dunning";
import { isOneSubscriptionsProblem, oneRunAtATime } from "./helpers";
import { finalUsageInvoice, planInvoice } from "./plan-invoice";
import { type SubscriberTax, agreedTax, subscriberTax } from "./tax";
import {
  claimUsage,
  markUsageInvoiced,
  meteredInvoiceLine,
  meteredLines,
} from "./usage";

/**
 * The run that turns subscriptions into invoices.
 *
 * This module used to have none. It wrote `recurringProfiles` rows with
 * `kind: "subscription"` and left the raising to Invoicing's recurring
 * engine, which is Pro and returns early without it — so a Free instance
 * could buy Subscriptions for $30 a month and get five screens, a dunning
 * round, a charging sweep and plans, over invoices that never existed.
 * Nothing said so: the subscriptions looked healthy, the sweeps ran, and the
 * money simply never appeared. The notes claimed the scheduler was platform
 * code and kept running on a lapsed licence; it was neither.
 *
 * So the module bills its own. That is also what a subscription system *is*
 * — a business that sells a membership does not first buy a bookkeeping
 * upgrade — and it keeps Pro's 1,000-line recurring engine out of the public
 * core, where it would be given away to fix a packaging mistake.
 *
 * **Nothing else may bill a `kind: "subscription"` profile.** Pro's engine
 * now filters them out at the door (`recurring-invoices.ts`), so on an
 * instance running both there is exactly one thing that raises a
 * subscription's invoice. Two schedulers that each believe they own a
 * renewal is how somebody is charged twice.
 *
 * What it deliberately does not do: templates, inline line JSON, copied
 * documents, daily intervals. A subscription bills one line — what they
 * subscribed to, how many, at the price they agreed — and everything richer
 * is a recurring invoice, which is Pro's.
 */

/**
 * The description a subscription's one line carries, and the invoice note.
 *
 * Both ends are **days**, not moments. `periodStart` is the profile's
 * `nextRunAt`, which every writer puts midnight UTC into — `dayFrom` on the
 * two routes that accept one, `dayIn(now, zone)` when nobody typed one, and
 * `nextRun` stepping UTC fields from there — and `to` is that same arithmetic
 * one period on. So the label comes from the stored UTC fields and no zone
 * comes into it. `toDateString()` read the machine's instead, and wrote "Sep
 * 30 to Oct 30" onto the invoice of a business billing on the 1st.
 */
export function periodNote(description: string, from: Date, to: Date): string {
  return `${description} — ${calendarDay(dayOf(from))} to ${calendarDay(dayOf(to))}`;
}

export interface BillingOptions {
  /**
   * One business, rather than every business on the instance.
   *
   * The nightly job omits it and bills everybody, which is its whole
   * purpose. It is here for the two callers that are not the job: an
   * operator re-running billing for one customer after fixing their data,
   * and a test — because this database is shared, and a run started by one
   * suite otherwise picks up profiles another suite created and fails on
   * whatever that suite has done to *its* ledger.
   */
  organizationId?: string;
  /** Injectable so auto-send can be tested without a transport. */
  mailer?: DunningMailer | null;
  /** False on Pro; a Free instance's mail carries the platform's line. */
  sentrelloCredit?: boolean;
}

export interface BillingRun {
  issued: number;
  sent: number;
  /** Schedules that reached their end, or a cancellation that landed. */
  ended: number;
  skipped: { profileId: string; reason: string }[];
  /** Set when another run was already under way, which did the work. */
  busy?: boolean;
}

/**
 * The most periods one subscription is billed for in one night.
 *
 * Twelve: a year of a monthly plan, which covers any lapse an instance is
 * likely to come back from. The cap is a brake, not a limit on what is owed —
 * anything beyond it is still due and is billed the next night, oldest first.
 * What it stops is a schedule somebody imported as starting in 2019 sending one
 * customer eighty invoices before anybody has looked at it.
 */
export const CATCH_UP_LIMIT = 12;

/**
 * The day a period's invoice is dated, and when it is due.
 *
 * Dated the day its period began: March's renewal is March's, whenever a lapse
 * let the run get to it. But **due from the day it is actually raised**, on the
 * business's own terms — a customer is not chased, or charged late, for a
 * period the business's own outage held back. Tonight's renewal is both today.
 *
 * Where the books are closed on the period's day it is issued today instead,
 * which is what any posting into a closed period has to do.
 *
 * Exported because "Tonight's billing" shows these same two days for every
 * invoice the run will raise, and a second copy of this rule would drift.
 */
export async function invoiceDatesFor(
  orgId: string,
  periodStart: Date,
  zone: string | null,
): Promise<{ issueDate: Date; dueDate: Date }> {
  const { dueDate } = await invoiceDefaultsFor(orgId);
  // Today as `raiseInvoice` reads it, which refuses a date after it.
  const today = dayIn(new Date(), zone);
  const day = dayOf(periodStart);
  if (day.getTime() >= today.getTime()) return { issueDate: today, dueDate };
  const closed = await closedThrough(orgId);
  if (closed && day.getTime() <= dayOf(closed).getTime()) {
    return { issueDate: today, dueDate };
  }
  return { issueDate: day, dueDate };
}

/**
 * A test's hand on the moment between planning a period and acting on it, the
 * way `subscriber-portal.ts` has one between its read and its write. A pause
 * pressed while a real run is part-way through lands here without help; a
 * test has to put it there.
 */
let raceWindowForTest: ((profileId: string) => Promise<void>) | null = null;
export function billingRaceWindowForTest(
  fn: ((profileId: string) => Promise<void>) | null,
) {
  raceWindowForTest = fn;
}

export async function runSubscriptionBilling(
  now = new Date(),
  options: BillingOptions = {},
): Promise<BillingRun> {
  return (
    (await oneRunAtATime(
      `subscriptions-billing:${options.organizationId ?? "*"}`,
      () => billEverything(now, options),
    )) ?? { issued: 0, sent: 0, ended: 0, skipped: [], busy: true }
  );
}

async function billEverything(
  now: Date,
  options: BillingOptions,
): Promise<BillingRun> {
  const due = await db
    .select()
    .from(schema.recurringProfiles)
    .where(
      and(
        eq(schema.recurringProfiles.kind, "subscription"),
        eq(schema.recurringProfiles.active, true),
        /* A superset; the exact test is per profile below, in the
         * business's own zone. One day on from today-in-UTC is the furthest
         * any business's "today" can have reached. */
        lte(
          schema.recurringProfiles.nextRunAt,
          new Date(dayIn(now, null).getTime() + 86_400_000),
        ),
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

  const run: BillingRun = { issued: 0, sent: 0, ended: 0, skipped: [] };

  /* One lookup per business rather than one per subscriber. */
  const zones = new Map<string, string | null>();
  const zoneFor = async (orgId: string) => {
    if (!zones.has(orgId)) zones.set(orgId, await timezoneFor(orgId));
    return zones.get(orgId) ?? null;
  };

  type Profile = (typeof due)[number];

  /**
   * One period of one subscription: billed, moved on, or left alone.
   *
   * Answers the profile as it stands afterwards when its schedule moved, so the
   * caller can ask for the next period, and null when there is nothing more to
   * do tonight.
   */
  const billPeriod = async (
    profile: Profile,
    zone: string | null,
    tax: SubscriberTax,
  ): Promise<Profile | null> => {
    const orgId = profile.organizationId;

    /**
     * Its day, in the business's own week — not the moment this ran.
     *
     * `nextRunAt` is a day, which the note above `periodNote` sets out at
     * length: every writer puts midnight UTC into it. The SQL asks
     * `nextRunAt <= now`, so a subscriber came due the moment it was midnight
     * in Greenwich — and this sweep runs in the small hours, which is the
     * evening before in Denver.
     *
     * What that charges somebody is a renewal a day early, with a period label
     * built from the day it was *meant* to be — the same file already fixed
     * that label, for exactly this reason, and left the trigger alone.
     */
    if (!profile.active || dayOf(profile.nextRunAt) > dayIn(now, zone)) {
      return null;
    }
    const periodStart = profile.nextRunAt;

    /**
     * Whether the profile has moved since the sweep read it, asked under a
     * lock on its row that holds until the caller's transaction ends.
     *
     * Everything this run does to a profile is decided on the row it read at
     * the start of the night, and every write here puts that row's view back.
     * A pause or a cancellation landing in between was overwritten — the
     * subscriber turned back to active and billed for a month they had just
     * stopped, or a pause undone by an advance. So each write asks first, and
     * a profile that moved is left for the next run to plan afresh: whoever
     * changed it locks the same row, so they either finished first and are
     * seen here, or wait for this commit and act on what it wrote.
     */
    const changedSince = async (
      tx: Pick<typeof db, "select">,
    ): Promise<boolean> => {
      const [current] = await tx
        .select({
          status: schema.recurringProfiles.status,
          active: schema.recurringProfiles.active,
          nextRunAt: schema.recurringProfiles.nextRunAt,
          cancelAt: schema.recurringProfiles.cancelAt,
        })
        .from(schema.recurringProfiles)
        .where(
          and(
            eq(schema.recurringProfiles.id, profile.id),
            eq(schema.recurringProfiles.organizationId, orgId),
          ),
        )
        .for("update");
      return (
        !current?.active ||
        current.status !== profile.status ||
        current.nextRunAt.getTime() !== profile.nextRunAt.getTime() ||
        (current.cancelAt?.getTime() ?? null) !==
          (profile.cancelAt?.getTime() ?? null)
      );
    };
    const CHANGED = "the subscription changed while the run was billing it";

    const stop = async (status?: string) => {
      const stopped = await db.transaction(async (tx) => {
        if (await changedSince(tx)) return false;
        await tx
          .update(schema.recurringProfiles)
          .set({
            active: false,
            ...(status
              ? { status, cancelledAt: profile.cancelledAt ?? now }
              : {}),
          })
          .where(
            and(
              eq(schema.recurringProfiles.id, profile.id),
              eq(schema.recurringProfiles.organizationId, orgId),
            ),
          );
        return true;
      });
      if (stopped) run.ended += 1;
      else run.skipped.push({ profileId: profile.id, reason: CHANGED });
    };

    /*
     * The plan is read for its name and nothing else. Price, tax and
     * quantity live on the subscription — a discount writes itself into
     * `unitPriceCents`, a plan change writes the terms that were quoted — so
     * a plan renamed or repriced today still bills yesterday's agreement.
     */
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

    /*
     * What to do, decided in one place and acted on here.
     *
     * Every branch below was a `continue` interleaved with the writes, which
     * meant the only way to find out what a subscription would be charged was
     * to charge it. The deciding is `planInvoice` now — pure, and the same
     * function the customer's "your next invoice" and the admin's "tonight's
     * run" read, so what they are shown is what will happen rather than a
     * second implementation of it.
     *
     * `unpaid` never reaches here — dunning parks it with `active` false — and
     * `past_due` does, on purpose: a card that failed last month does not end
     * the agreement, it starts a conversation.
     */
    /*
     * What they used, priced, for the period that has just closed.
     *
     * Read before the decision rather than inside the billing branch, because
     * two of the branches need it: a subscription that bills carries its usage
     * on the same invoice, and a subscription that *stops* needs a last
     * invoice for it — the period a leaving customer has just finished would
     * otherwise be given away, every time, because no later invoice exists to
     * carry it.
     */
    /*
     * The meters this renewal carries: those that settle with the subscription,
     * and those on a clock of their own whose boundary is today — a monthly
     * meter on a subscription renewing on the 1st. Those used to be left to the
     * 03:00 sweep, so the same customer had two invoices on the same morning;
     * now the renewal takes the window and the sweep finds it claimed. A
     * monthly meter on a subscription renewing on the 15th still settles on the
     * 1st, on its own.
     *
     * Only what is actually being invoiced reaches the invoice: a period under
     * the plan's minimum comes back carried, not billed, and is left to
     * accumulate.
     */
    const settling = await meteredLines(orgId, profile, periodStart, {
      settling: "subscription",
      timezone: zone,
      now,
    });
    const usage = settling.filter((line) => line.settlement.bill);
    const usageLines = usage.map((line) => meteredInvoiceLine(line, tax));

    const planned = planInvoice(
      { ...profile, ...tax },
      { now, timezone: zone, plan: plan ?? null, usage: usageLines },
    );

    if (planned.action === "wait") return null;
    if (raceWindowForTest) await raceWindowForTest(profile.id);
    if (planned.action === "stop") {
      /*
       * On the way out, and in one commit with the stop.
       *
       * A leaving customer's last period has readings on it and nothing ahead
       * to bill them with. Raised before the profile is turned off so a failure
       * leaves the subscription billing rather than stopped and unbilled; the
       * claim rows make a repeat impossible either way.
       */
      /*
       * Everything up to the last day, whatever clock it settles on: a monthly
       * meter on a subscription that stops mid-month has no sweep left to settle
       * it once the subscription is off.
       */
      const last = (
        await meteredLines(orgId, profile, periodStart, {
          settling: "final",
          timezone: zone,
          now,
        })
      ).filter((line) => line.settlement.bill);
      const final = finalUsageInvoice(
        profile,
        last.map((line) => meteredInvoiceLine(line, tax)),
        plan?.name ?? null,
      );
      if (final) {
        try {
          const moved = await db.transaction(async (tx) => {
            if (await changedSince(tx)) return true;
            const claims: string[] = [];
            for (const line of last) {
              const claimed = await claimUsage(tx, orgId, profile.id, line);
              if (claimed) claims.push(claimed.id);
            }
            // Every window already billed by somebody else: nothing to raise.
            if (claims.length === 0) return false;
            const raised = await raiseInvoice(orgId, {
              contactId: profile.contactId,
              currency: final.currency,
              notes: final.note,
              lines: final.lines,
              tx,
            });
            if (!raised)
              throw new Error("the final usage invoice raised nothing");
            await markUsageInvoiced(tx, orgId, claims, raised.id);
            run.issued += 1;
            return false;
          });
          if (moved) {
            run.skipped.push({ profileId: profile.id, reason: CHANGED });
            return null;
          }
        } catch (err) {
          /*
           * One subscription's problem, not the run's — the same bargain the
           * recurring side makes. The subscription is left running so the usage
           * is billed once somebody fixes the cause, rather than stopped with a
           * month nobody paid for.
           */
          if (!isOneSubscriptionsProblem(err)) throw err;
          run.skipped.push({
            profileId: profile.id,
            reason: `the last usage invoice could not be raised: ${(err as Error).message}`,
          });
          return null;
        }
      }
      await stop(planned.status);
      return null;
    }
    if (planned.action === "advance") {
      const advanced = await db.transaction(async (tx) => {
        if (await changedSince(tx)) return false;
        await tx
          .update(schema.recurringProfiles)
          .set(planned.schedule)
          .where(
            and(
              eq(schema.recurringProfiles.id, profile.id),
              eq(schema.recurringProfiles.organizationId, orgId),
            ),
          );
        return true;
      });
      if (!advanced) {
        run.skipped.push({ profileId: profile.id, reason: CHANGED });
        return null;
      }
      return { ...profile, ...planned.schedule };
    }
    if (planned.action === "refuse") {
      run.skipped.push({ profileId: profile.id, reason: planned.reason });
      return null;
    }

    /**
     * The claim, the document, its entry and the schedule — one commit.
     *
     * `recurring_periods` carries `UNIQUE (profile_id, period_start)`, so the
     * second attempt at a period loses in the database: under concurrency,
     * after a crash, forever. Claimed *inside* the same transaction as the
     * invoice rather than in front of it, which is the whole reason
     * `raiseInvoice` now takes one — claim and invoice land together or
     * neither does, and a period row exists if and only if its invoice does.
     * Claim-then-raise would leave a claim with no invoice after a crash,
     * and every answer to that is wrong: take it over and the month may be
     * billed twice, refuse it and the subscription silently never bills
     * again.
     *
     * The schedule moves in here too. A run that issues the document and
     * then fails to advance issues it again on the next tick — the same
     * customer billed twice for the same month.
     */
    const advanced = {
      /*
       * `billedThroughAt` is what has actually been billed, as opposed to
       * `nextRunAt`, which is when we next intend to act. The two are the same
       * on a healthy run and come apart exactly when it matters, so both are
       * set from the plan rather than recomputed.
       */
      ...planned.schedule,
      generatedCount: (profile.generatedCount ?? 0) + 1,
      lastGeneratedAt: now,
      // A trial that has ended bills, and the row should say so.
      status: profile.status === "trialing" ? "active" : profile.status,
      startedAt: profile.startedAt ?? now,
    };
    const dates = await invoiceDatesFor(orgId, periodStart, zone);
    let invoice: typeof schema.invoices.$inferSelect | null = null;
    let changed = false;
    try {
      invoice = await db.transaction(async (tx) => {
        // The profile as it stands now, locked until this commits — see
        // `changedSince`.
        if (await changedSince(tx)) {
          changed = true;
          return null;
        }

        const [claimed] = await tx
          .insert(schema.recurringPeriods)
          .values({
            organizationId: orgId,
            profileId: profile.id,
            periodStart,
            periodEnd: planned.periodEnd,
          })
          .onConflictDoNothing()
          .returning();
        if (!claimed) return null;

        /*
         * Each usage window is claimed the same way and in the same commit.
         *
         * Its own claim rather than riding on the period's, because the two can
         * come apart: a plan with no monthly fee bills no period at all, and a
         * meter added to a plan somebody is already on has a window that is not
         * one period long. `UNIQUE (profile_id, meter_id, period_start)` is what
         * makes a window billable once.
         *
         * A window somebody else has already claimed is dropped from the
         * invoice rather than failing the run — that usage is on a document
         * already.
         */
        const usageClaims: string[] = [];
        const billable: typeof planned.lines = [];
        for (const [i, line] of usage.entries()) {
          const claim = await claimUsage(tx, orgId, profile.id, line);
          if (!claim) continue;
          usageClaims.push(claim.id);
          const invoiceLine = usageLines[i];
          if (invoiceLine) billable.push(invoiceLine);
        }

        // The recurring line as planned, and only the usage that was claimed
        // here. Rebuilt rather than taken from the plan, which was written
        // before the claims were attempted.
        const lines = [
          ...planned.lines.filter((line) => !usageLines.includes(line)),
          ...billable,
        ];
        /*
         * `lines` cannot be empty, and the reason is worth writing down because
         * the obvious guard for it is dead code.
         *
         * A plan with no monthly fee raises its usage and nothing else, so "all
         * the windows were claimed by somebody else" looks like an invoice with
         * no lines — which `raiseInvoice` refuses, and the throw below is not a
         * money error, so it would end the night's run rather than skip one
         * subscription. But a claim can only conflict on `(profile, meter,
         * window.from)`, and `window.from` is the newest claimed `periodEnd`:
         * if a charge for this window exists, the window is empty, and an empty
         * window produces no usage lines, so the planner answered `advance` and
         * this branch was never reached.
         *
         * A guard here passed with the guard removed, which is how this was
         * found. The invariant is the protection; the comment is so nobody adds
         * the guard back believing it is missing.
         */

        const raised = await raiseInvoice(orgId, {
          contactId: profile.contactId,
          currency: planned.currency,
          notes: planned.note,
          lines,
          ...dates,
          tx,
        });
        if (!raised) throw new Error("the subscription invoice raised nothing");
        await markUsageInvoiced(tx, orgId, usageClaims, raised.id);

        await tx
          .update(schema.recurringPeriods)
          .set({ invoiceId: raised.id })
          .where(
            and(
              eq(schema.recurringPeriods.id, claimed.id),
              eq(schema.recurringPeriods.organizationId, orgId),
            ),
          );

        await tx
          .update(schema.recurringProfiles)
          .set(advanced)
          /*
           * The org clause on a primary-key update, for the same reason it
           * is on every other query here: the invariant is "no business
           * query without it", and an exception that is safe today is the
           * one somebody copies tomorrow.
           */
          .where(
            and(
              eq(schema.recurringProfiles.id, profile.id),
              eq(schema.recurringProfiles.organizationId, orgId),
            ),
          );

        return raised;
      });
    } catch (err) {
      /*
       * One subscription's problem, not the run's. A currency the business
       * has never priced and a month closed while this was running both land
       * here: everybody else is due today too, and the profile keeps its
       * `nextRunAt`, so the period is billed once somebody fixes it rather
       * than silently never.
       */
      if (!isOneSubscriptionsProblem(err)) throw err;
      console.error(
        `[subscriptions] ${profile.id} could not be billed: ${err.message}`,
      );
      run.skipped.push({ profileId: profile.id, reason: err.message });
      return null;
    }

    if (!invoice) {
      run.skipped.push({
        profileId: profile.id,
        reason: changed ? CHANGED : "this period is already billed",
      });
      return null;
    }
    run.issued += 1;

    /*
     * Delivery, when the subscription asked for it — after the invoice
     * exists and is in the books, never before. A send that succeeds against
     * a document that then fails to save is a customer holding a bill the
     * business has no record of. A failed send leaves the invoice standing:
     * it is raised and owed either way, and somebody can send it by hand.
     *
     * Most subscriptions do not send: the 03:00 sweep charges the card on
     * file and the customer gets a receipt instead.
     */
    if (profile.autoSend && options.mailer) {
      if (
        await deliver(
          orgId,
          invoice,
          options.mailer,
          options.sentrelloCredit ?? true,
        )
      ) {
        run.sent += 1;
      }
    }
    return { ...profile, ...advanced };
  };

  for (const row of due) {
    const zone = await zoneFor(row.organizationId);
    /*
     * Where the subscriber is decides the tax, once per subscriber per night:
     * the address does not move between two periods of one run.
     */
    const tax = await subscriberTax(
      row.organizationId,
      row.contactId,
      agreedTax(row),
    );
    /**
     * Every period that has come round, oldest first, each on its own invoice.
     *
     * A night the job did not run — a host that was down, a licence that
     * lapsed for a week — used to leave the subscription one period behind for
     * every night it missed, catching up at one invoice a night. Now one run
     * bills each missed period in turn, each claimed and committed on its own,
     * so a failure part-way leaves the earlier ones billed and the rest due.
     */
    let profile: Profile | null = row;
    for (let n = 0; profile && n < CATCH_UP_LIMIT; n += 1) {
      profile = await billPeriod(profile, zone, tax);
    }
  }

  return run;
}

/**
 * The invoice, mailed.
 *
 * Written out here rather than shared: a bundle links only against the
 * platform's own packages, so it cannot import the jobs package that sends
 * the overdue reminders, nor Pro's copy of this. What is shared is the part
 * that matters — the template, the portal token and the business identity
 * all come from Core, so the letter is the same letter.
 */
async function deliver(
  orgId: string,
  invoice: typeof schema.invoices.$inferSelect,
  mailer: DunningMailer,
  sentrelloCredit: boolean,
): Promise<boolean> {
  if (!invoice.contactId) return false;
  const [contact] = await db
    .select()
    .from(schema.contacts)
    // Org-filtered: a profile written before the create route checked its
    // contact can still carry a foreign id, and the nightly job must not
    // mail that stranger.
    .where(
      and(
        eq(schema.contacts.id, invoice.contactId),
        eq(schema.contacts.organizationId, orgId),
      ),
    )
    .limit(1);
  if (!contact?.email) return false;

  const [org] = await db
    .select({ name: schema.organizations.name })
    .from(schema.organizations)
    .where(eq(schema.organizations.id, orgId))
    .limit(1);
  const base = configuredBaseUrl() ?? "";
  const token = await ensurePortalToken(contact);

  try {
    await mailer.send({
      to: contact.email,
      ...invoiceEmail({
        number: invoice.number,
        totalCents: invoice.totalCents,
        currency: invoice.currency,
        dueDate: invoice.dueDate,
        businessName: org?.name,
        business: await businessIdentity(orgId),
        sentrelloCredit,
        portalUrl: base ? `${base}/portal/${token}` : undefined,
      }),
    });
  } catch (err) {
    console.error(`[subscriptions] could not send ${invoice.number}`, err);
    return false;
  }

  await db
    .update(schema.invoices)
    .set({ published: true })
    .where(
      and(
        eq(schema.invoices.id, invoice.id),
        eq(schema.invoices.organizationId, orgId),
      ),
    );
  return true;
}
