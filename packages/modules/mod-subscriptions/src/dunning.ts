import { and, db, desc, eq, inArray, isNull, schema, sql } from "@sentrello/db";
import { configuredBaseUrl } from "@sentrello/db/base-url";
import { dayIn, dayOf } from "@sentrello/db/day";
import { creditedAgainst } from "@sentrello/db/documents";
import { invoiceStatus } from "@sentrello/db/money";
import { ensurePortalToken, moneyLocale } from "@sentrello/db/portal";
import { momentAt, partsIn, timezoneFor } from "@sentrello/db/timezone";
import { chargeInvoice, optedOut, optOutSet } from "./autopay";
import {
  finalNoticeEmail,
  paymentFailedEmail,
  paymentRetryEmail,
} from "./dunning-mail";
import { dunningCycles, dunningSettings } from "./schema";

/**
 * Dunning: the machinery that chases a failed subscription payment.
 *
 * A subscription business loses more revenue to failed cards than to
 * cancellations, and until now a payment that did not arrive was simply an
 * overdue invoice — chased like one, weeks later, in a letter that never
 * mentions the subscription it endangers. This is the difference: the
 * subscription itself knows it is in trouble, tells the customer promptly,
 * asks again on a schedule, and comes to a stated end.
 *
 * ## The state machine, in full
 *
 * The subscription's own `status` carries the trouble, because a subscription
 * in dunning must be distinguishable from a healthy one and from a cancelled
 * one on every screen that already shows status:
 *
 *   active ──(invoice unpaid startAfterDays after being raised)──▶ past_due
 *   past_due ──(the invoice is paid, any time, any way)──────────▶ active
 *   past_due ──(the retry schedule runs out unpaid)──────────────▶ unpaid
 *   past_due ──(the business or customer cancels)────────────────▶ cancelled
 *   unpaid  ──(the invoice is paid + "resume billing")───────────▶ active
 *
 * What ends a cycle: **recovery** (the money arrived — the only good ending),
 * **exhaustion** (we asked every scheduled time and give up chasing; the
 * subscription parks as `unpaid` with `active=false`, so the scheduler bills
 * no further periods), or **cancellation** (the relationship ended for its own
 * reasons and the debt becomes an ordinary overdue invoice).
 *
 * ## What happens to the service while dunning runs
 *
 * The subscription keeps delivering, and keeps billing, for the whole cycle
 * (about three weeks on the default schedule). Both alternatives are worse:
 * cutting off on day one loses a customer whose card was simply reissued, and
 * delivering for ever is free service. Three weeks is roughly one billing
 * period of good faith; at exhaustion the parking (`active=false`) is what
 * stops both the service's billing and the meter — which is also the
 * "park a failing profile after N attempts" safety the recurring engine's
 * own notes ask for, done here where the N and the customer conversation
 * already live.
 *
 * ## Why these default numbers
 *
 * Start 3 days after the invoice: a customer paying by link usually pays at
 * once, so three quiet days genuinely mean the payment failed, and starting
 * sooner nags people who were going to pay on their own. Retries at +3, +7
 * and +14 days from the cycle opening: most card failures are transient and
 * fix themselves within a week (a reissued card arrives, a limit resets), the
 * fortnight mark waits out one full pay cycle, and the whole cycle ends
 * before a monthly plan raises its next invoice — one collection conversation
 * at a time, not two overlapping ones. The cadence is a setting because a
 * yearly-retainer agency and a weekly wash club are not the same business.
 */

export const DUNNING_DEFAULTS = {
  startAfterDays: 3,
  /** Offsets in days from the cycle opening; the last one is the final notice. */
  retryDays: [3, 7, 14],
};

/**
 * The hour a business starts chasing, where the business is.
 *
 * Eight in the morning, the same floor the platform's own overdue sweep uses —
 * both are letters asking somebody's customer for money, and both were going out
 * at eight o'clock UTC.
 */
const CHASE_FROM_HOUR = 8;

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * The same time of day, a number of dates on, where the business is.
 *
 * "We'll try again in three days" is a date on the customer's calendar. Three
 * days of milliseconds from half past eleven at night, across the night the
 * clocks go forward, is half past midnight four dates on: the letter named
 * the wrong day and the retry waited a day longer than it said.
 */
export function datesOn(at: Date, days: number, zone: string | null): Date {
  const p = partsIn(at, zone);
  return momentAt({ ...p, day: p.day + days }, zone);
}

/**
 * A schedule somebody typed, read into numbers, or what is wrong with it.
 * Returned rather than only judged, so what is stored is what was checked.
 */
export function readSchedule(
  startAfterDays: unknown,
  retryDays: unknown,
): { startAfterDays: number; retryDays: number[] } | string {
  if (
    typeof startAfterDays !== "number" ||
    !Number.isInteger(startAfterDays) ||
    startAfterDays < 0 ||
    startAfterDays > 30
  ) {
    return "the wait before dunning starts must be 0 to 30 days";
  }
  const retries = "retries are 1 to 10 whole days, each between 1 and 90";
  if (
    !Array.isArray(retryDays) ||
    retryDays.length < 1 ||
    retryDays.length > 10
  ) {
    return retries;
  }
  const days: number[] = [];
  for (const d of retryDays) {
    if (typeof d !== "number" || !Number.isInteger(d) || d < 1 || d > 90) {
      return retries;
    }
    if (days.length && d <= (days.at(-1) ?? 0)) {
      return "each retry must fall after the one before it";
    }
    days.push(d);
  }
  return { startAfterDays, retryDays: days };
}

/** This business's schedule, or the defaults when it never set one. */
export async function dunningSettingsFor(orgId: string) {
  const [row] = await db
    .select()
    .from(dunningSettings)
    .where(eq(dunningSettings.organizationId, orgId))
    .limit(1);
  return {
    startAfterDays: row?.startAfterDays ?? DUNNING_DEFAULTS.startAfterDays,
    retryDays: row?.retryDays ?? DUNNING_DEFAULTS.retryDays,
  };
}

export interface DunningMailer {
  send(m: { to: string; subject: string; html: string }): Promise<void>;
}

/** What one attempt did, as the cycle's log records it. */
interface Attempt {
  kind: string;
  at: string;
  emailed: boolean;
  to?: string;
}

/**
 * What is still owed on an invoice, from the payments actually recorded.
 *
 * Asked of the payments table rather than the invoice's status flag: the flag
 * is written by the route that records a payment, and dunning must agree with
 * the money, not with whether that route ran.
 *
 * `orgId` is a parameter and not an inference. This used to select on
 * `invoiceId` alone and lean on the fact that its callers had already
 * resolved the invoice under an organization — true of both of them, and
 * still a query whose correctness lives in somebody else's file. A figure
 * that decides whether to chase a customer, or whether to put a card
 * through, is not one to compute from a filter the caller happened to apply.
 */
export async function balanceDueCents(
  orgId: string,
  invoice: {
    id: string;
    totalCents: number;
  },
): Promise<number> {
  const paid = await db
    .select({ amountCents: schema.payments.amountCents })
    .from(schema.payments)
    .where(
      and(
        eq(schema.payments.organizationId, orgId),
        eq(schema.payments.invoiceId, invoice.id),
      ),
    );
  const paidCents = paid.reduce((s, p) => s + p.amountCents, 0);
  // A credit note settles debt the way a payment does; leaving it out chased
  // and charged a customer for the part already credited back.
  const credited =
    (await creditedAgainst(orgId, [invoice.id])).get(invoice.id) ?? 0;
  return invoiceStatus(invoice.totalCents, paidCents, credited).balanceDue;
}

/**
 * Everything a letter needs, or null when the customer cannot be written to.
 *
 * The contact is looked up org-scoped even though the profile was: a row
 * written before the create route checked its contact can carry a foreign id,
 * and this job must not mail that stranger. Same rule as the invoice
 * delivery job, for the same reason.
 */
async function letterFor(
  orgId: string,
  profile: { contactId: string; name: string | null },
  invoice: {
    id: string;
    number: string;
    totalCents: number;
    currency: string;
  },
) {
  const [contact] = await db
    .select()
    .from(schema.contacts)
    .where(
      and(
        eq(schema.contacts.id, profile.contactId),
        eq(schema.contacts.organizationId, orgId),
      ),
    )
    .limit(1);
  if (!contact?.email) return null;

  const [org] = await db
    .select({
      name: schema.organizations.name,
      countryCode: schema.organizations.countryCode,
    })
    .from(schema.organizations)
    .where(eq(schema.organizations.id, orgId))
    .limit(1);
  const base = configuredBaseUrl() ?? "";
  const token = base ? await ensurePortalToken(contact) : null;

  return {
    to: contact.email,
    businessName: org?.name ?? "Us",
    planName: profile.name ?? "Subscription",
    invoiceNumber: invoice.number,
    // What is still owed, not what the invoice came to. Held credit from a
    // downgrade is spent against a subscription invoice before any card is
    // touched, and a customer can pay part of one from their portal; both
    // leave it `partial` and still chased. Asking for the whole total then
    // asks for money already sent, over a pay link that would only take the
    // balance.
    amountCents: await balanceDueCents(orgId, invoice),
    currency: invoice.currency,
    payUrl: token ? `${base}/portal/${token}` : null,
    // The seller's convention for figures and days, and its own clock for
    // when the next attempt falls.
    locale: moneyLocale(org?.countryCode),
    zone: await timezoneFor(orgId),
  };
}

/**
 * Take the cycle's next attempt slot before writing to anybody, or learn that
 * another run just did.
 *
 * The attempts list used to be written back whole from a read taken before the
 * letter went: two retries at once both sent it, and the second write dropped
 * the first one's record. Now the slot is appended by a conditional update on
 * the list's length, which only one caller can win; the loser sends nothing.
 * The placeholder says nothing went out until `fillAttempt` says otherwise.
 */
async function claimAttempt(
  cycle: typeof dunningCycles.$inferSelect,
  kind: string,
): Promise<number | null> {
  const slot = cycle.attempts.length;
  const held: Attempt = { kind, at: new Date().toISOString(), emailed: false };
  const [won] = await db
    .update(dunningCycles)
    .set({
      attempts: sql`${dunningCycles.attempts} || ${JSON.stringify([held])}::jsonb`,
    })
    .where(
      and(
        eq(dunningCycles.organizationId, cycle.organizationId),
        eq(dunningCycles.id, cycle.id),
        sql`jsonb_array_length(${dunningCycles.attempts}) = ${slot}`,
      ),
    )
    .returning({ id: dunningCycles.id });
  return won ? slot : null;
}

/** The claimed slot, replaced by what actually happened. */
const fillAttempt = (slot: number, attempt: Attempt) =>
  sql`jsonb_set(${dunningCycles.attempts}, ${`{${slot}}`}::text[], ${JSON.stringify(attempt)}::jsonb)`;

/** Send one letter, and say truthfully whether it went. */
async function post(
  mailer: DunningMailer | null,
  letter: Awaited<ReturnType<typeof letterFor>>,
  mail: { subject: string; html: string } | null,
): Promise<Attempt> {
  const at = new Date().toISOString();
  if (!mailer || !letter || !mail) {
    return { kind: "", at, emailed: false };
  }
  try {
    await mailer.send({
      to: letter.to,
      subject: mail.subject,
      html: mail.html,
    });
    return { kind: "", at, emailed: true, to: letter.to };
  } catch {
    // A mail server refusing is not a reason to lose the attempt's record —
    // the schedule moves on either way, and the log says nothing went out.
    return { kind: "", at, emailed: false };
  }
}

/**
 * A cycle's invoice was paid: the subscription stands again.
 *
 * The ledger needs nothing from us here — the payment that ended the cycle
 * was posted by whichever route recorded it (Dr cash / Cr receivables,
 * balanced or it threw), and a state change is not a financial event. The
 * receipt was likewise sent by the payment route, so recovery sends no letter
 * of its own: "thanks, we got it" already went.
 *
 * A parked subscription revives with `nextRunAt` picked up from today when it
 * has fallen behind, the same rule resuming a pause uses: the customer had
 * nothing in the parked weeks and must not be billed for them.
 */
async function recover(
  cycle: { id: string; organizationId: string },
  profile: {
    id: string;
    organizationId: string;
    status: string;
    nextRunAt: Date;
  },
  now: Date,
) {
  await db
    .update(dunningCycles)
    .set({ state: "recovered", nextAttemptAt: null, closedAt: now })
    .where(
      and(
        eq(dunningCycles.organizationId, cycle.organizationId),
        eq(dunningCycles.id, cycle.id),
      ),
    );
  /*
   * Only a subscription the cycle itself put into trouble is handed back.
   * Setting `active` unconditionally meant a business that paused a
   * subscriber mid-cycle had them silently un-paused the morning the money
   * arrived — this job deciding, on its own, that a subscription somebody
   * stopped should start again.
   */
  if (profile.status !== "past_due" && profile.status !== "unpaid") return;
  await db
    .update(schema.recurringProfiles)
    .set({
      status: "active",
      active: true,
      /*
       * Brought forward to *today*, not to this instant.
       *
       * `nextRunAt` holds a day: every other writer puts midnight there, the
       * billing run compares it as a day, and a screen prints it as a date.
       * Writing the moment the payment happened left one profile carrying
       * 14:07 for ever after — every later run inherits it through `nextRun`,
       * and a date rendered from it shows the day before to a reader west of
       * the business.
       */
      ...(await (async () => {
        const today = dayIn(now, await timezoneFor(profile.organizationId));
        // Only if the run *day* has gone. A profile due today is already due
        // today, and rewriting it would say nothing new.
        // Its billing day moves with it, or the next month would step back
        // to the old one and bill a short period.
        return dayOf(profile.nextRunAt).getTime() < today.getTime()
          ? { nextRunAt: today, anchorDay: today.getUTCDate() }
          : {};
      })()),
    })
    .where(
      and(
        eq(schema.recurringProfiles.organizationId, profile.organizationId),
        eq(schema.recurringProfiles.id, profile.id),
      ),
    );
}

/**
 * Open a cycle for one failed payment: tell the customer, mark the
 * subscription `past_due`, schedule the first retry.
 *
 * Two things call it, and that is the point — one flow, not two. The nightly
 * scan below opens cycles for pay-by-link invoices that have sat quiet past
 * the grace period, and the automatic-collection sweep opens one the moment
 * a saved card declines, because a decline is the failure signal made
 * explicit and waiting the quiet period would be waiting for information we
 * already have. Both endings run through the same cycle from here on.
 *
 * The unique invoice constraint stays the re-run guard: whichever caller
 * arrives second finds the row taken and does nothing.
 */
export async function openCycle(
  profile: {
    id: string;
    organizationId: string;
    contactId: string;
    name: string | null;
  },
  invoice: { id: string; number: string; totalCents: number; currency: string },
  now: Date,
  mailer: DunningMailer | null,
): Promise<boolean> {
  const { retryDays } = await dunningSettingsFor(profile.organizationId);
  const letter = await letterFor(profile.organizationId, profile, invoice);
  const nextTryOn = datesOn(
    now,
    retryDays[0] as number,
    await timezoneFor(profile.organizationId),
  );
  const attempt = await post(
    mailer,
    letter,
    letter ? paymentFailedEmail({ ...letter, nextTryOn }) : null,
  );
  attempt.kind = "notice";

  const [openedCycle] = await db
    .insert(dunningCycles)
    .values({
      organizationId: profile.organizationId,
      profileId: profile.id,
      invoiceId: invoice.id,
      state: "collecting",
      startedAt: now,
      nextAttemptAt: nextTryOn,
      attempts: [attempt],
    })
    // The unique invoice constraint is the re-run guard: a replayed job or
    // a second worker finds the row taken and opens nothing.
    .onConflictDoNothing({ target: dunningCycles.invoiceId })
    .returning();
  if (!openedCycle) return false;

  await db
    .update(schema.recurringProfiles)
    .set({ status: "past_due" })
    .where(
      and(
        eq(schema.recurringProfiles.organizationId, profile.organizationId),
        eq(schema.recurringProfiles.id, profile.id),
      ),
    );
  await db
    .update(schema.invoices)
    .set({ lastReminderAt: now })
    .where(
      and(
        eq(schema.invoices.organizationId, profile.organizationId),
        eq(schema.invoices.id, invoice.id),
      ),
    );
  return true;
}

/**
 * Run every open cycle forward and open new ones. The nightly job's whole
 * body, exported so a test can turn the clock by hand.
 *
 * Pass `mailer: null` to move the state machine without sending anything —
 * which is also what an instance with no mail configured gets: the cycle
 * still opens, still shows on the screen and still parks, because a business
 * that cannot email can still ring somebody, and free service for ever is
 * not a fallback anybody chose. Each attempt records whether a letter
 * actually went.
 */
export async function runDunning(
  now: Date,
  mailer: DunningMailer | null,
): Promise<{
  opened: number;
  attempted: number;
  recovered: number;
  exhausted: number;
}> {
  const tally = { opened: 0, attempted: 0, recovered: 0, exhausted: 0 };

  // ---- 1. Move every open cycle forward ----------------------------------
  const open = await db
    .select({
      cycle: dunningCycles,
      profile: schema.recurringProfiles,
      invoice: schema.invoices,
    })
    .from(dunningCycles)
    // Joined on the organization as well as the id, so a row that somehow
    // carries a foreign reference matches nothing rather than somebody else's.
    .innerJoin(
      schema.recurringProfiles,
      and(
        eq(dunningCycles.profileId, schema.recurringProfiles.id),
        eq(
          dunningCycles.organizationId,
          schema.recurringProfiles.organizationId,
        ),
      ),
    )
    .innerJoin(
      schema.invoices,
      and(
        eq(dunningCycles.invoiceId, schema.invoices.id),
        eq(dunningCycles.organizationId, schema.invoices.organizationId),
      ),
    )
    .where(eq(dunningCycles.state, "collecting"));

  for (const { cycle, profile, invoice } of open) {
    // A subscription cancelled mid-cycle ends the cycle: chasing a debt from
    // somebody who has left is an overdue invoice's job, not a save's.
    if (profile.status === "cancelled") {
      await db
        .update(dunningCycles)
        .set({ state: "cancelled", nextAttemptAt: null, closedAt: now })
        .where(
          and(
            eq(dunningCycles.organizationId, cycle.organizationId),
            eq(dunningCycles.id, cycle.id),
          ),
        );
      continue;
    }

    /*
     * An invoice voided or put in the trash is not owed any more.
     *
     * Opening a cycle asked that, and every retry after it did not: the card
     * went on being charged, and the customer written to, for a bill the
     * business had withdrawn. A void has no payment against it — voiding is
     * refused once money is in — so its balance still read as the whole
     * total. Closed as a cancellation rather than a recovery, because nothing
     * was paid and a recovery would wake a parked subscription.
     */
    const owed = await balanceDueCents(cycle.organizationId, invoice);
    if (
      owed > 0 &&
      (invoice.deletedAt || !["open", "partial"].includes(invoice.status))
    ) {
      await db
        .update(dunningCycles)
        .set({ state: "cancelled", nextAttemptAt: null, closedAt: now })
        .where(
          and(
            eq(dunningCycles.organizationId, cycle.organizationId),
            eq(dunningCycles.id, cycle.id),
          ),
        );
      continue;
    }

    if (owed <= 0) {
      await recover(cycle, profile, now);
      tally.recovered += 1;
      continue;
    }

    /*
     * A paused subscription is not chased and not charged. `runAutopay`
     * already refuses to put anything that is not active or trialing near a
     * card; a retry here is the same act through a different door, and
     * doing it anyway meant a business that paused a subscriber mid-dispute
     * found them charged and written to three days later. The cycle stands
     * exactly where it is until they resume, are cancelled, or the debt is
     * settled — all three are handled above.
     */
    if (profile.status === "paused") continue;

    if (!cycle.nextAttemptAt || cycle.nextAttemptAt > now) continue;

    /*
     * In the morning where the business is.
     *
     * The round ran at eight o'clock **UTC** — two in the morning in Denver — and
     * every letter it sends asks somebody else's customer for money under the
     * business's name. A retry's own due date carries the hour the cycle started,
     * which is the billing run's hour rather than anybody's working day, so the
     * cron was what decided when the letter actually left.
     *
     * So the round is hourly and this is the gate, placed after the due check and
     * before the attempt: the bookkeeping above — a recovered debt, a cancelled
     * subscription — settles at any hour, and only the letter and the card wait
     * for the morning. A floor rather than an exact hour, because the attempt slot
     * (`retry-N`) makes a replayed run harmless, so the first hour at or after
     * eight does the work and every later one finds it done.
     */
    if (
      partsIn(now, await timezoneFor(cycle.organizationId)).hours <
      CHASE_FROM_HOUR
    ) {
      continue;
    }

    const { retryDays } = await dunningSettingsFor(cycle.organizationId);
    // Attempt 0 was the opening notice; scheduled attempts count from there.
    const n = cycle.attempts.filter((a) => a.kind !== "manual").length;
    const last = n >= retryDays.length;

    /*
     * A card on file is asked again before the customer is. This is what a
     * retry schedule is *for* when collection is automatic: most declines
     * are transient, and the retry that recovers by itself is the save
     * nobody had to work for. The attempt slot (`retry-N`) makes a replayed
     * run harmless, and a subscription opted out of automatic collection
     * never reaches the processor here — its retries stay letters.
     */
    if (!optedOut(await optOutSet(cycle.organizationId), profile)) {
      const retried = await chargeInvoice({
        orgId: cycle.organizationId,
        profile,
        invoice,
        attemptKey: `retry-${n}`,
        now,
        mailer,
      });
      if (retried.outcome === "charged") {
        await recover(cycle, profile, now);
        tally.recovered += 1;
        continue;
      }
    }
    const nextTryOn = last
      ? null
      : datesOn(
          cycle.startedAt,
          retryDays[n] as number,
          await timezoneFor(cycle.organizationId),
        );

    const slot = await claimAttempt(cycle, last ? "final" : "retry");
    if (slot === null) continue;

    const letter = await letterFor(cycle.organizationId, profile, invoice);
    const mail = letter
      ? last
        ? finalNoticeEmail(letter)
        : paymentRetryEmail({ ...letter, nextTryOn })
      : null;
    const attempt = await post(mailer, letter, mail);
    attempt.kind = last ? "final" : "retry";

    if (last) {
      // The schedule is exhausted. The cycle closes, and the subscription
      // parks: no further periods are billed until somebody revives it. The
      // debt already on the books stays owed — parking is about the future.
      await db
        .update(dunningCycles)
        .set({
          state: "exhausted",
          nextAttemptAt: null,
          closedAt: now,
          attempts: fillAttempt(slot, attempt),
        })
        .where(
          and(
            eq(dunningCycles.organizationId, cycle.organizationId),
            eq(dunningCycles.id, cycle.id),
          ),
        );
      await db
        .update(schema.recurringProfiles)
        .set({ status: "unpaid", active: false })
        .where(
          and(
            eq(schema.recurringProfiles.organizationId, profile.organizationId),
            eq(schema.recurringProfiles.id, profile.id),
          ),
        );
      tally.exhausted += 1;
    } else {
      await db
        .update(dunningCycles)
        .set({
          nextAttemptAt: nextTryOn,
          attempts: fillAttempt(slot, attempt),
        })
        .where(
          and(
            eq(dunningCycles.organizationId, cycle.organizationId),
            eq(dunningCycles.id, cycle.id),
          ),
        );
      tally.attempted += 1;
    }

    // The core overdue job chases open invoices too. Stamping the invoice as
    // reminded is what keeps its weekly fallback from writing the same
    // customer a second letter about the same debt in the same week.
    await db
      .update(schema.invoices)
      .set({ lastReminderAt: now })
      .where(
        and(
          eq(schema.invoices.organizationId, cycle.organizationId),
          eq(schema.invoices.id, invoice.id),
        ),
      );
  }

  // ---- 2. Open cycles for newly failed payments --------------------------
  //
  // A failed payment, in this platform's terms: a subscription invoice the
  // scheduler raised that is still unpaid `startAfterDays` after being
  // issued. A declined *card* never waits this long — the automatic
  // collection sweep opens its cycle the morning of the decline — but the
  // quiet period stays the failure signal for everyone paying by link, and
  // the safety net for a card invoice whose sweep never ran.
  const candidates = await db
    .select({
      profile: schema.recurringProfiles,
      invoice: schema.invoices,
    })
    .from(schema.recurringPeriods)
    .innerJoin(
      schema.recurringProfiles,
      and(
        eq(schema.recurringPeriods.profileId, schema.recurringProfiles.id),
        eq(
          schema.recurringPeriods.organizationId,
          schema.recurringProfiles.organizationId,
        ),
      ),
    )
    .innerJoin(
      schema.invoices,
      and(
        eq(schema.recurringPeriods.invoiceId, schema.invoices.id),
        eq(
          schema.recurringPeriods.organizationId,
          schema.invoices.organizationId,
        ),
      ),
    )
    .where(
      and(
        eq(schema.recurringProfiles.kind, "subscription"),
        eq(schema.recurringProfiles.active, true),
        inArray(schema.invoices.status, ["open", "partial"]),
        // A filed-away invoice is not somebody to chase: this emailed a customer about a document the business had put in the trash.
        // Filtered on the status alone, a soft delete leaves the status as it
        // was, so nothing here could tell.
        isNull(schema.invoices.deletedAt),
      ),
    );

  /** Profiles with a cycle already running: one conversation at a time. */
  const busy = new Set(open.map((o) => o.cycle.profileId));

  for (const { profile, invoice } of candidates) {
    if (busy.has(profile.id)) continue;
    if (profile.status === "paused" || profile.status === "cancelled") continue;

    const { startAfterDays } = await dunningSettingsFor(profile.organizationId);
    /*
     * Days against days. The issue date is a day, stored as its midnight in
     * UTC, and that plus three days compared with this instant opened the
     * cycle at seven the evening before in New York, a day early.
     */
    const failedBy = new Date(
      dayOf(invoice.issueDate).getTime() + startAfterDays * DAY_MS,
    );
    if (failedBy > dayIn(now, await timezoneFor(profile.organizationId)))
      continue;
    // The morning, as above: the opening notice is a letter to somebody's
    // customer too, and the quiet period before it is counted in days, so an
    // hour's wait for a working hour costs nothing.
    if (
      partsIn(now, await timezoneFor(profile.organizationId)).hours <
      CHASE_FROM_HOUR
    ) {
      continue;
    }
    if ((await balanceDueCents(profile.organizationId, invoice)) <= 0) continue;

    if (!(await openCycle(profile, invoice, now, mailer))) continue;
    busy.add(profile.id);
    tally.opened += 1;
  }

  return tally;
}

/**
 * One attempt now, because a person asked.
 *
 * The business is on the phone with the customer, or has just been promised
 * "I've fixed the card" — waiting three days for the schedule would be
 * absurd. It re-checks the money first (so the same button revives a parked
 * subscription whose invoice was finally paid), and otherwise re-sends the
 * current ask.
 *
 * Deliberately, a manual send does **not** advance the schedule: attempts of
 * kind "manual" are excluded from the count that decides when the cycle is
 * exhausted, so an anxious owner clicking three times cannot burn the
 * customer's runway down to the final notice in an afternoon.
 */
export async function manualAttempt(
  orgId: string,
  profileId: string,
  mailer: DunningMailer | null,
  now = new Date(),
): Promise<
  { outcome: "recovered" | "reminded"; emailed: boolean } | { error: string }
> {
  const [found] = await db
    .select({ cycle: dunningCycles, profile: schema.recurringProfiles })
    .from(dunningCycles)
    .innerJoin(
      schema.recurringProfiles,
      eq(dunningCycles.profileId, schema.recurringProfiles.id),
    )
    .where(
      and(
        eq(dunningCycles.organizationId, orgId),
        eq(dunningCycles.profileId, profileId),
        inArray(dunningCycles.state, ["collecting", "exhausted"]),
      ),
    )
    .orderBy(desc(dunningCycles.startedAt))
    .limit(1);
  if (!found) return { error: "that subscription is not in dunning" };

  const { cycle, profile } = found;
  const [invoice] = await db
    .select()
    .from(schema.invoices)
    .where(
      and(
        eq(schema.invoices.id, cycle.invoiceId),
        eq(schema.invoices.organizationId, orgId),
      ),
    )
    .limit(1);
  if (!invoice) return { error: "the invoice this cycle chases is gone" };
  // The same rule as the round: a voided or trashed invoice is not chased.
  if (invoice.deletedAt || invoice.status === "void") {
    return {
      error: "that invoice has been withdrawn, so there is nothing to chase",
    };
  }

  if ((await balanceDueCents(orgId, invoice)) <= 0) {
    await recover(cycle, profile, now);
    return { outcome: "recovered", emailed: false };
  }

  const slot = await claimAttempt(cycle, "manual");
  if (slot === null) {
    return {
      error: "a reminder is being sent right now — try again in a moment",
    };
  }
  const letter = await letterFor(orgId, profile, invoice);
  const attempt = await post(
    mailer,
    letter,
    letter ? paymentRetryEmail({ ...letter, nextTryOn: null }) : null,
  );
  attempt.kind = "manual";
  await db
    .update(dunningCycles)
    .set({ attempts: fillAttempt(slot, attempt) })
    .where(
      and(
        eq(dunningCycles.organizationId, orgId),
        eq(dunningCycles.id, cycle.id),
      ),
    );
  return { outcome: "reminded", emailed: attempt.emailed };
}
