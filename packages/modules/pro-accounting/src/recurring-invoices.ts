import {
  activeOrganizationId,
  requirePermission,
  requireSession,
} from "@sentrello/auth/hono";
import {
  and,
  type DbTx,
  db,
  desc,
  eq,
  isNotNull,
  isNull,
  lt,
  lte,
  ne,
  schema,
} from "@sentrello/db";
import { configuredBaseUrl } from "@sentrello/db/base-url";
import { baseCurrency, RATE_SCALE, rateOn } from "@sentrello/db/currency";
import { dayIn, dayOf } from "@sentrello/db/day";
import { copyInvoice, quotesGross, shareToken } from "@sentrello/db/documents";
import { PeriodClosedError, postInvoiceIssued } from "@sentrello/db/ledger";
import { bpToPpm, documentTotals, MoneyError } from "@sentrello/db/money";
import { nextDocumentNumber } from "@sentrello/db/numbering";
import { businessIdentity, ensurePortalToken } from "@sentrello/db/portal";
import {
  asFlag,
  asIdOrNothing,
  asTextOrNothing,
  asWholeNumberOrNothing,
} from "@sentrello/db/request-values";
import {
  anchorFrom,
  type Interval,
  nextRun,
} from "@sentrello/db/subscriptions";
import { dayFrom, timezoneFor } from "@sentrello/db/timezone";
import { emailAdapter, mailConfigured } from "@sentrello/email";
import { invoiceEmail } from "@sentrello/email/templates";
import type { ModuleContext, RouteContext } from "@sentrello/module-sdk";
import { isUuid, refuseUnwritable, resumedFrom } from "./helpers";

type TemplateLine = {
  description: string;
  quantity: number;
  unitPrice: number;
  /** Millionths: 99,750 is 9.975%. Wins when both fields are present. */
  taxRatePpm?: number | null;
  /** @deprecated Basis points, read as `bp × 100`; inline profiles predate the finer unit. */
  taxRateBp?: number | null;
};

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Invoices that raise themselves.
 *
 * Every profile whose next run has passed produces an invoice, posts its own
 * balanced ledger entry, and moves its schedule on. The schedule advances in
 * the same transaction as the invoice, because a run that issues the document
 * and then fails to advance issues it again on the next tick — the same
 * customer billed twice for the same month.
 *
 * Two ways a profile says what to bill. A **template invoice** is the good
 * one: a real draft somebody can open, price and correct, copied in full each
 * period. **Inline lines** are the older shape, kept because profiles created
 * before templates existed still carry them.
 *
 * There used to be a third — a `kind: "subscription"` profile, billed from a
 * plan. It is gone, and gone from the query as well as from the code. The
 * Subscriptions module bills its own, and this run leaves that kind alone so
 * that on an instance running both there is still exactly one thing that owns
 * a renewal.
 */
/**
 * Claim a period before billing it, so it can only ever be billed once.
 *
 * `recurring_periods` carries `UNIQUE (profile_id, period_start)`, which makes
 * double-billing structurally impossible: the second insert loses, in the
 * database, under concurrency, after a crash, forever. That is one constraint
 * instead of a reconciliation engine, and it is the right trade because we
 * never repair invoices retroactively — there is nothing for a diff to do, only
 * a second attempt to refuse.
 *
 * Claimed *before* the invoice rather than alongside it, because the three ways
 * a profile can bill do not share a transaction: a template invoice is copied
 * by a function with its own. One claim in front of all three is one rule.
 *
 * A claim with no invoice on it is a previous run that died between the two.
 * Taking it over rather than refusing it is the difference between a business
 * that missed one invoice and a business whose subscription silently stopped
 * billing and never said so.
 */
async function claimPeriod(
  orgId: string,
  profileId: string,
  periodStart: Date,
  periodEnd: Date,
): Promise<boolean> {
  const [claimed] = await db
    .insert(schema.recurringPeriods)
    .values({
      organizationId: orgId,
      profileId,
      periodStart,
      periodEnd,
    })
    .onConflictDoNothing()
    .returning();
  if (claimed) return true;

  /*
   * Taken over only once it has been left long enough to be a run that died,
   * and taken by a conditional update, so exactly one run gets it.
   *
   * It was read and then trusted: a claim with no invoice yet was "ours to
   * finish" — which is also exactly what a claim looks like while the run that
   * made it is still raising the invoice. Two runs at once both billed the
   * period, the one constraint written to make that impossible stepped round
   * by its own escape hatch. Restamping the claim makes the taker the new
   * owner, so a third run waits out the window again.
   */
  const [takenOver] = await db
    .update(schema.recurringPeriods)
    .set({ createdAt: new Date() })
    .where(
      and(
        eq(schema.recurringPeriods.profileId, profileId),
        eq(schema.recurringPeriods.periodStart, periodStart),
        isNull(schema.recurringPeriods.invoiceId),
        lt(
          schema.recurringPeriods.createdAt,
          new Date(Date.now() - ABANDONED_CLAIM_MS),
        ),
      ),
    )
    .returning({ id: schema.recurringPeriods.id });
  // Billed already, being billed right now, or ours to finish.
  return Boolean(takenOver);
}

/** Whether the period starting on this day has had its invoice raised. */
async function periodInvoiced(
  orgId: string,
  profileId: string,
  periodStart: Date,
): Promise<boolean> {
  const [billed] = await db
    .select({ id: schema.recurringPeriods.id })
    .from(schema.recurringPeriods)
    .where(
      and(
        eq(schema.recurringPeriods.organizationId, orgId),
        eq(schema.recurringPeriods.profileId, profileId),
        eq(schema.recurringPeriods.periodStart, periodStart),
        isNotNull(schema.recurringPeriods.invoiceId),
      ),
    )
    .limit(1);
  return Boolean(billed);
}

/**
 * How long a claim with no invoice is left before it counts as abandoned.
 *
 * Far longer than raising one invoice takes, and far shorter than the day
 * between runs, so a crashed run's period is billed by the next one.
 */
const ABANDONED_CLAIM_MS = 15 * 60_000;

/** Tie the invoice to the period it paid for, in the invoice's own commit. */
async function recordInvoiceOnPeriod(
  tx: DbTx,
  profileId: string,
  periodStart: Date,
  invoiceId: string,
) {
  await tx
    .update(schema.recurringPeriods)
    .set({ invoiceId })
    .where(
      and(
        eq(schema.recurringPeriods.profileId, profileId),
        eq(schema.recurringPeriods.periodStart, periodStart),
      ),
    );
}

export async function runRecurringInvoices(
  now = new Date(),
  options: {
    /** Injectable so auto-send can be tested without a transport. */
    mailer?: {
      send: (m: { to: string; subject: string; html: string }) => Promise<void>;
    };
    /**
     * One business, rather than every business on the instance.
     *
     * The nightly job omits it and bills everybody, which is its whole
     * purpose. It exists for the two callers that are not the job: an
     * operator re-running billing for one customer after fixing their data,
     * and a test.
     *
     * A test needs it because this database is shared. A run started by one
     * suite picks up profiles another suite created, and then succeeds or
     * fails on whatever that suite has done to *its* ledger — books closed
     * through today, a plan deleted mid-test — which is a failure in a file
     * that did nothing wrong. It cost a release gate a red run before
     * anybody worked out why.
     */
    organizationId?: string;
  } = {},
) {
  const due = await db
    .select()
    .from(schema.recurringProfiles)
    .where(
      and(
        eq(schema.recurringProfiles.active, true),
        /*
         * A superset, deliberately: the exact test is per profile below, in
         * each business's own zone, and SQL here knows no zone.
         *
         * One day on from today-in-UTC is the furthest any business's "today"
         * can have reached, so nothing due is missed and the index is still
         * the one doing the work. Written in days rather than against `now`
         * because `nextRunAt` is a day, and a line comparing one with an
         * instant is a line somebody has to re-derive every time a sweep
         * points at it.
         */
        lte(
          schema.recurringProfiles.nextRunAt,
          new Date(dayIn(now, null).getTime() + 86_400_000),
        ),
        /**
         * Subscriptions are not this engine's, and never touched again.
         *
         * The Subscriptions module raises its own, and the one rule that keeps
         * a subscriber from being billed twice is this clause: exactly one
         * scheduler owns a renewal, and for `kind: "subscription"` it is not
         * this one.
         *
         * `ne` rather than an equality on "invoice", so a kind nobody has
         * invented yet keeps billing the way it does today instead of
         * silently stopping.
         */
        ne(schema.recurringProfiles.kind, "subscription"),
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

  let issued = 0;
  let sent = 0;
  let ended = 0;
  const skipped: { profileId: string; reason: string }[] = [];

  /*
   * One lookup per business rather than one per profile. A sweep over a
   * hundred retainers for one customer asked the same question a hundred
   * times.
   */
  const zones = new Map<string, string | null>();
  const zoneFor = async (orgId: string) => {
    if (!zones.has(orgId)) zones.set(orgId, await timezoneFor(orgId));
    return zones.get(orgId) ?? null;
  };

  for (const profile of due) {
    const orgId = profile.organizationId;
    const every = profile.intervalCount ?? 1;

    /**
     * Its day, in the business's own week — not the moment this ran.
     *
     * The SQL above asks `nextRunAt <= now`, and `nextRunAt` is a **day**:
     * every profile is created through `dayFrom`, which is midnight UTC, and
     * `nextRun` moves it on in whole days from there. So the sweep picked a
     * profile up the moment it was midnight in Greenwich — and this job runs
     * at 02:00 UTC, which is seven in the evening the day before in Denver.
     *
     * The issue date below already knew this. It takes `dayIn(now, zone)`,
     * with a comment about documents dated tomorrow and revenue booked into a
     * month the business had not traded in yet. What it could not fix from
     * there is *which* profiles arrive: billed on the evening of the 31st, a
     * schedule that says the 1st produced an invoice dated the 31st, and at a
     * month end that is the wrong month — the exact outcome that comment was
     * written against, coming back through the half it did not cover.
     *
     * Left in SQL as well, because the index is worth keeping and this only
     * ever removes profiles the coarse filter let through.
     */
    if (dayOf(profile.nextRunAt) > dayIn(now, await zoneFor(orgId))) continue;
    const after = nextRun(
      profile.nextRunAt,
      profile.interval as Interval,
      every,
      anchorFrom(profile.anchorDay),
    );

    /**
     * A schedule that has run out stops before it bills again.
     *
     * Checked against this run's date rather than the next one: a profile
     * ending on the 30th should raise the invoice due on the 30th and then
     * stop, not stop one period early.
     */
    if (profile.endsOn && profile.nextRunAt > profile.endsOn) {
      await db
        .update(schema.recurringProfiles)
        .set({ active: false })
        .where(eq(schema.recurringProfiles.id, profile.id));
      ended += 1;
      continue;
    }

    /**
     * What this profile's currency is worth today.
     *
     * Fixed onto the invoice so the books do not change when somebody re-reads
     * them next year. A currency the business has never priced is skipped
     * rather than billed at 1:1 — a plausible wrong number in the ledger is
     * worse than an invoice that did not go out, because the second one gets
     * noticed.
     *
     * **Only for the two paths that bill in the profile's own currency.** A
     * profile that copies a template bills in whatever *the template* is
     * raised in, and `copyInvoice` reads the rate for that currency on the
     * copy's own date. Asking for the profile's as well made the recurring
     * feature stop working outright for most of our markets: the create route
     * never wrote a currency, so every profile made on the screen carried the
     * column default of USD, and a Canadian or British business — whose base
     * is not USD and which has no reason to have priced one — had every
     * schedule refused, every run, for ever, over a currency none of its
     * invoices were in. One line in a log nobody reads, and a retainer that
     * simply stops being billed.
     *
     * Read before the period is claimed, which is the order that matters: a
     * claim that is never fulfilled is a month nobody bills.
     */
    let rate = RATE_SCALE;
    if (!profile.templateInvoiceId) {
      const priced = await rateOn(orgId, profile.currency, now);
      if (priced === null) {
        console.error(
          `[recurring] profile ${profile.id} bills in ${profile.currency} and no rate is recorded`,
        );
        skipped.push({
          profileId: profile.id,
          reason: `no exchange rate for ${profile.currency}`,
        });
        continue;
      }
      rate = priced;
    }

    /**
     * Already billed, or being billed by another worker right now.
     *
     * `nextRunAt` cannot answer this. It is a schedule — it says when we intend
     * to act — and it is written after the invoice, so a run that crashed
     * between the two still says this period is due when it has already been
     * paid for. The claim answers it, and answers it the same way for all three
     * ways a profile can bill.
     */
    const periodStart = profile.nextRunAt;
    if (!(await claimPeriod(orgId, profile.id, periodStart, after))) {
      skipped.push({
        profileId: profile.id,
        reason: "this period is already billed",
      });
      /*
       * And the schedule moves past it. It stayed: a schedule set back to a
       * day it had billed, or left there by a run that died after the
       * invoice, was skipped on this line every night for ever and raised
       * nothing again, with "next run" showing a day in the past. Only where
       * the period has its invoice, since a claim without one is a run still
       * at work, and only if nobody has moved the schedule meanwhile.
       */
      if (await periodInvoiced(orgId, profile.id, periodStart)) {
        await db
          .update(schema.recurringProfiles)
          .set({
            nextRunAt: after,
            active: profile.endsOn ? after <= profile.endsOn : true,
          })
          .where(
            and(
              eq(schema.recurringProfiles.id, profile.id),
              eq(schema.recurringProfiles.organizationId, orgId),
              eq(schema.recurringProfiles.nextRunAt, periodStart),
            ),
          );
      }
      continue;
    }

    /**
     * The document and its entry, in one commit.
     *
     * This used to write the invoice, commit, and only then post — and posting
     * refuses a date inside a closed period. A business that closed the month
     * while the nightly run was in it got an `open` invoice a customer owes
     * with no receivable anywhere in the ledger: on every aging report from
     * then on, and nothing anywhere saying why. The two go together or neither
     * does.
     *
     * A profile that cannot be billed says so without writing, or throws —
     * which rolls this transaction back — and the run carries on with the next
     * one. Everybody else is due today too.
     */
    let raised: Raised;
    try {
      raised = await db.transaction(async (tx): Promise<Raised> => {
        /*
         * Still wanted, asked under the row's lock.
         *
         * `due` was read once, at the start of the run, and a run that
         * sends mail as it goes can be minutes down its list. A schedule
         * stopped or deleted in that time was billed anyway: the claim asks
         * whether the period is billed, not whether anybody still wants it.
         * Locked, so a stop arriving now waits for this invoice rather than
         * passing it; the bill sweep asks the same thing in its claim.
         */
        const [wanted] = await tx
          .select({ id: schema.recurringProfiles.id })
          .from(schema.recurringProfiles)
          .where(
            and(
              eq(schema.recurringProfiles.id, profile.id),
              eq(schema.recurringProfiles.organizationId, orgId),
              eq(schema.recurringProfiles.active, true),
            ),
          )
          .for("update");
        if (!wanted) return { reason: "stopped while this run was under way" };

        const made = await raise(tx, profile, {
          orgId,
          now,
          after,
          rate,
        });
        if ("reason" in made) return made;

        await recordInvoiceOnPeriod(
          tx,
          profile.id,
          periodStart,
          made.invoice.id,
        );

        /**
         * In the books, through the one function that knows how.
         *
         * This wrote its own entry until 2026-08-24, and had drifted: it
         * credited income with the subtotal, which does not balance once a
         * discount is taken off the total, and it posted face value whatever
         * currency the profile billed in — so a subscription in euros put euro
         * cents into dollar books.
         */
        await postInvoiceIssued(
          orgId,
          {
            id: made.invoice.id,
            number: made.invoice.number,
            taxCents: made.totals.tax,
            totalCents: made.totals.total,
            rateMicro: made.invoice.rateMicro,
          },
          `Recurring invoice ${made.invoice.number}`,
          undefined,
          { tx },
        );
        return made;
      });
    } catch (err) {
      /*
       * One profile's problem, not the run's.
       *
       * A closed period belongs here beside an unusable template: a business
       * that shut the month while this was running must not take everybody
       * else's invoices down with it, and the profile keeps its `nextRunAt`,
       * so the period is billed once the books are open again rather than
       * silently never.
       */
      if (!(err instanceof MoneyError) && !(err instanceof PeriodClosedError)) {
        throw err;
      }
      raised = { reason: err.message };
    }

    if ("reason" in raised) {
      console.error(
        `[recurring] profile ${profile.id} could not be billed: ${raised.reason}`,
      );
      skipped.push({ profileId: profile.id, reason: raised.reason });
      continue;
    }
    const invoice = raised.invoice;

    issued++;

    /**
     * Delivery, when the business asked for it.
     *
     * After the invoice exists and is in the books, never before: a send that
     * succeeds against a document that then fails to save is a customer
     * holding a bill the business has no record of. A failed send leaves the
     * invoice standing — it is raised and owed either way, and somebody can
     * send it by hand.
     */
    if (profile.autoSend && mailConfigured()) {
      const delivered = await deliver(
        orgId,
        invoice,
        options.mailer ?? emailAdapter(),
        // Credited, as every email from an instance is.
        true,
      );
      if (delivered) sent += 1;
    }
  }

  return { issued, sent, ended, skipped };
}

/** One period billed, or the reason it was not. */
type Raised =
  | {
      invoice: typeof schema.invoices.$inferSelect;
      totals: { subtotal: number; tax: number; total: number };
    }
  | { reason: string };

/**
 * The invoice this profile owes for this period, written in the caller's
 * transaction.
 *
 * Three ways a profile bills and one commit for all of them, because the
 * entry that has to go with the document is posted by the caller inside the
 * same transaction. A reason returned here is returned before anything is
 * written; anything that goes wrong later throws, and the transaction takes
 * the half-made document with it.
 */
async function raise(
  tx: DbTx,
  profile: typeof schema.recurringProfiles.$inferSelect,
  period: { orgId: string; now: Date; after: Date; rate: number },
): Promise<Raised> {
  const { orgId, now, after, rate } = period;

  /*
   * The business's day, not the moment the sweep ran.
   *
   * The run happens on a schedule — small hours, often — and `now` was written
   * straight into the issue date and thirty days on into the due date. For a
   * business west of Greenwich that is the *next* day in UTC, so the document
   * a customer opened was dated tomorrow, and at a month end it was booked into
   * a month the business had not traded in yet.
   */
  const day = dayIn(now, await timezoneFor(orgId));

  if (profile.templateInvoiceId) {
    /**
     * The rate is the copy's own, decided where every copy is made.
     *
     * This branch used to stamp it afterwards, in an `UPDATE` of its own,
     * because `copyInvoice` left `rateMicro` at the column default of 1:1.
     * That patched one caller and left the Duplicate button — and anything
     * else that copies an invoice — still booking a euro as a dollar. Worse,
     * when its own lookup came back empty it skipped the profile having
     * already written the copy: an open invoice at par, with no entry in the
     * ledger and no way to tell it apart from a real one.
     *
     * `copyInvoice` derives the rate for the copy's currency at the copy's
     * issue date and refuses outright when the business has never priced it,
     * so there is nothing here to stamp and nothing half-made to leave. The
     * refusal arrives as a `MoneyError` and rolls the caller's transaction
     * back with it.
     */
    const copy = await copyInvoice(orgId, profile.templateInvoiceId, {
      status: "open",
      issueDate: day,
      dueDate: new Date(day.getTime() + 30 * DAY_MS),
      contactId: profile.contactId,
      tx,
    });
    // The template was deleted out from under the profile. One profile's
    // problem, not the run's: everybody else is due today too.
    if (!copy) return { reason: "template is missing" };

    await tx
      .update(schema.recurringProfiles)
      .set(advanced(profile, after, now))
      .where(eq(schema.recurringProfiles.id, profile.id));

    return {
      invoice: copy,
      totals: {
        subtotal: copy.subtotalCents,
        tax: copy.taxCents,
        total: copy.totalCents,
      },
    };
  }

  const lines = (profile.templateJson?.lines ?? []) as TemplateLine[];

  /*
   * Whether the amounts on an inline template already contain the tax.
   *
   * It read neither the setting nor wrote it onto the document, so a UK
   * business whose retainer says £1,200 including VAT was billed £1,440 every
   * month — and the document agreed with itself, because its own copy of the
   * flag said net as well. The template-invoice path above never had this: a
   * copy carries the template's own answer.
   *
   * `documentTotals` rather than `lineTotals`, which has no notion of a gross
   * price. One unusable template must still not stop the run — it throws a
   * `MoneyError`, which the caller turns into a skip, and the profile keeps its
   * `nextRunAt` so it is retried once somebody fixes it.
   */
  const pricesIncludeTax = await quotesGross(orgId);
  const totals = documentTotals(lines, null, { pricesIncludeTax });

  const [inv] = await tx
    .insert(schema.invoices)
    .values({
      organizationId: orgId,
      contactId: profile.contactId,
      number: await nextDocumentNumber(tx, orgId, "invoice"),
      status: "open",
      issueDate: day,
      /**
       * What the profile bills in, and what it was worth today.
       *
       * The currency was never written, so an inline profile billing in euros
       * produced a document saying USD while its rate — and therefore the
       * ledger — was the euro one: a customer sent a bill in the wrong
       * currency, and a conversion applied to a figure nobody said needed
       * converting.
       */
      currency: profile.currency,
      rateMicro: rate,
      // Recurring invoices had no due date, so overdue chasing — which skips
      // invoices without one — never saw them. These are the least watched
      // invoices a business has, which makes that the worst place for them to
      // go unasked-for. Thirty days, as elsewhere.
      dueDate: new Date(day.getTime() + 30 * DAY_MS),
      pricesIncludeTax,
      subtotalCents: totals.subtotal,
      taxCents: totals.tax,
      totalCents: totals.total,
    })
    .returning();
  if (!inv) throw new Error("recurring invoice insert returned no row");

  if (lines.length > 0) {
    await tx.insert(schema.invoiceLines).values(
      lines.map((l) => ({
        invoiceId: inv.id,
        description: l.description,
        quantity: l.quantity,
        unitPriceCents: l.unitPrice,
        // Both columns written: millionths are the truth, and the basis-point
        // column keeps the nearest whole figure for anything still reading it.
        taxRateBp: Math.round(
          (l.taxRatePpm ?? bpToPpm(l.taxRateBp ?? 0)) / 100,
        ),
        taxRatePpm: l.taxRatePpm ?? bpToPpm(l.taxRateBp ?? 0),
      })),
    );
  }

  await tx
    .update(schema.recurringProfiles)
    .set(advanced(profile, after, now))
    .where(eq(schema.recurringProfiles.id, profile.id));

  return { invoice: inv, totals };
}

/** What a profile looks like once this period has been billed. */
function advanced(
  profile: typeof schema.recurringProfiles.$inferSelect,
  after: Date,
  now: Date,
) {
  return {
    nextRunAt: after,
    /**
     * What has actually been billed, as opposed to when we next intend to act.
     *
     * The two are the same on a healthy run and come apart exactly when it
     * matters — a crash between the invoice and this update, two workers on one
     * profile, an admin re-running a job. `nextRunAt` cannot say that January
     * is paid for; this can.
     */
    billedThroughAt: after,
    generatedCount: (profile.generatedCount ?? 0) + 1,
    lastGeneratedAt: now,
    /**
     * The last one. A profile ending on the 30th and next due on the 30th
     * bills once more and then stops, so the following run has nothing to do
     * rather than having to decide again.
     */
    active: profile.endsOn ? after <= profile.endsOn : true,
  };
}

async function deliver(
  orgId: string,
  invoice: typeof schema.invoices.$inferSelect,
  mailer: {
    send: (m: { to: string; subject: string; html: string }) => Promise<void>;
  },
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
  if (!contact?.email) {
    console.warn(
      `[recurring] ${invoice.number} is set to send itself and its customer has no email address`,
    );
    return false;
  }

  const [org] = await db
    .select({ name: schema.organizations.name })
    .from(schema.organizations)
    .where(eq(schema.organizations.id, orgId))
    .limit(1);
  const base = configuredBaseUrl();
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
    console.error(`[recurring] could not send ${invoice.number}`, err);
    return false;
  }

  // With an address: published and no token is a page nobody can open,
  // and the customer's page links the number only where there is one.
  await db
    .update(schema.invoices)
    .set({
      published: true,
      shareToken: invoice.shareToken ?? shareToken(),
    })
    .where(eq(schema.invoices.id, invoice.id));
  return true;
}

// ---------------------------------------------------------------------------
// The screens that set a schedule up
// ---------------------------------------------------------------------------

/**
 * Invoices that repeat, and the screens that set them up.
 *
 * The job that raises them has existed since the first packet and there was no
 * way to create a profile for it — the table was only reachable by writing SQL
 * by hand. A scheduler nobody can configure is a scheduler nobody uses.
 *
 * A profile is a customer, a schedule and a template invoice. The template is
 * a real draft invoice rather than a form of its own: it is priced, taxed and
 * corrected with the same screen as any other invoice, and what the customer
 * will receive is a document somebody can actually look at first.
 */

/**
 * What a schedule's read carries and neither a create nor an edit writes.
 *
 * The template's number, total and currency, and the customer's name, are
 * joined in on the read; the counts are the run's. Each was answered 200 and
 * left as it was.
 */
const PROFILE_UNWRITABLE = {
  templateNumber: "comes from the template invoice",
  templateTotalCents: "comes from the template invoice",
  currency:
    "comes from the template invoice, or the currency the books are kept in",
  contactName: "comes from the customer's record",
  generatedCount: "is counted by the run",
  lastGeneratedAt: "is set by the run",
  anchorDay: "follows nextRunAt — send that",
};

const INTERVALS: readonly Interval[] = [
  "daily",
  "weekly",
  "monthly",
  "quarterly",
  "yearly",
];

const isInterval = (value: unknown): value is Interval =>
  typeof value === "string" && (INTERVALS as readonly string[]).includes(value);

/**
 * A day the browser sent, or nothing. Never an Invalid Date, never an instant.
 *
 * `new Date` took a full timestamp at its word — so a schedule's first run was
 * stored as a moment and compared as a day — and it rolled the 30th of February
 * forward to the 2nd of March rather than refusing it, which bills a customer
 * on a day nobody chose.
 */
export function parseDate(value: unknown): Date | null {
  return dayFrom(value);
}

/** Sent as something, as opposed to left out or cleared. */
const given = (value: unknown): boolean =>
  value !== undefined && value !== null && value !== "";

/**
 * What a profile is allowed to say.
 *
 * Rejected rather than corrected: a schedule silently changed from what
 * somebody typed bills their customer on a day they did not choose. The one
 * exception is the count, which is clamped — "every 0 months" is not a
 * schedule, it is a profile that would re-issue on every run for ever.
 */
export function validateProfile(body: Record<string, unknown>): {
  error?: string;
  interval?: Interval;
  intervalCount?: number;
  nextRunAt?: Date;
  endsOn?: Date | null;
} {
  if (!isInterval(body.interval)) {
    return { error: "pick how often it repeats" };
  }
  const nextRunAt = parseDate(body.nextRunAt);
  if (!nextRunAt) return { error: "pick when it first runs" };

  const endsOn = parseDate(body.endsOn);
  // An end date that cannot be read is refused, not taken as "never": the
  // schedule would then bill for ever on the strength of a typo.
  if (given(body.endsOn) && !endsOn) {
    return { error: "that end date could not be read" };
  }
  if (endsOn && endsOn < nextRunAt) {
    return { error: "it cannot end before it starts" };
  }

  const intervalCount = Math.max(
    1,
    asWholeNumberOrNothing(body.intervalCount, "intervalCount") ?? 1,
  );

  return { interval: body.interval, intervalCount, nextRunAt, endsOn };
}

export function registerRecurringInvoices(ctx: ModuleContext) {
  /**
   * The nightly run, kept on the hour it has always had.
   */
  ctx.registerJob({
    name: "recurring-invoices",
    cron: "0 2 * * *",
    handler: async () => {
      return runRecurringInvoices(new Date());
    },
  });

  ctx.app.get(
    "/api/invoicing/recurring",
    requireSession(),
    requirePermission({ invoicing: ["read"] }),
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const profiles = await db
        .select({
          id: schema.recurringProfiles.id,
          name: schema.recurringProfiles.name,
          contactId: schema.recurringProfiles.contactId,
          interval: schema.recurringProfiles.interval,
          intervalCount: schema.recurringProfiles.intervalCount,
          nextRunAt: schema.recurringProfiles.nextRunAt,
          endsOn: schema.recurringProfiles.endsOn,
          autoSend: schema.recurringProfiles.autoSend,
          active: schema.recurringProfiles.active,
          generatedCount: schema.recurringProfiles.generatedCount,
          lastGeneratedAt: schema.recurringProfiles.lastGeneratedAt,
          templateInvoiceId: schema.recurringProfiles.templateInvoiceId,
          templateNumber: schema.invoices.number,
          templateTotalCents: schema.invoices.totalCents,
          currency: schema.invoices.currency,
          // Joined rather than left to the screen to look up.
          //
          // It used to fetch `/api/contacts` whole and match on the id, which
          // is a list capped at a thousand rows: a business past that saw a
          // dash where the customer's name goes, on the one screen whose
          // point is which customer is billed what. A row already carries its
          // customer id, so the answer belongs in the same row.
          contactName: schema.contacts.name,
        })
        .from(schema.recurringProfiles)
        .leftJoin(
          schema.invoices,
          eq(schema.recurringProfiles.templateInvoiceId, schema.invoices.id),
        )
        .leftJoin(
          schema.contacts,
          and(
            eq(schema.recurringProfiles.contactId, schema.contacts.id),
            eq(schema.contacts.organizationId, orgId),
          ),
        )
        .where(
          and(
            eq(schema.recurringProfiles.organizationId, orgId),
            // Template profiles only. A subscription belongs to the
            // subscriptions screen, which knows what cancelling one means —
            // and, since 27 September, raises its own invoices too.
            eq(schema.recurringProfiles.kind, "invoice"),
          ),
        )
        .orderBy(desc(schema.recurringProfiles.active));

      return c.json({ profiles });
    },
  );

  ctx.app.post(
    "/api/invoicing/recurring",
    requireSession(),
    requirePermission({ invoicing: ["create"] }),
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const body = (await c.req.json().catch(() => ({}))) as Record<
        string,
        unknown
      >;

      refuseUnwritable(body, PROFILE_UNWRITABLE);
      const checked = validateProfile(body);
      if (checked.error) return c.json({ error: checked.error }, 400);

      /**
       * The template has to be this organization's own invoice.
       *
       * Without the check, a profile could be pointed at somebody else's
       * invoice and would copy their prices, their notes and their lines into
       * a document billed under this business's number.
       */
      const templateInvoiceId = asIdOrNothing(
        body.templateInvoiceId,
        "templateInvoiceId",
      );
      let contactId = asIdOrNothing(body.contactId, "contactId");
      let templateCurrency: string | null = null;

      if (templateInvoiceId) {
        const [template] = await db
          .select()
          .from(schema.invoices)
          .where(
            and(
              eq(schema.invoices.id, templateInvoiceId),
              eq(schema.invoices.organizationId, orgId),
            ),
          )
          .limit(1);
        if (!template) return c.json({ error: "not found" }, 404);
        contactId = contactId ?? template.contactId;
        templateCurrency = template.currency;
      }

      if (!contactId) return c.json({ error: "pick a customer" }, 400);

      /**
       * And the customer has to be this organization's own contact.
       *
       * The template invoice above is already checked; a contact named
       * directly in the body was not, and a schedule pointed at another
       * business's contact would raise invoices for a stranger — and
       * auto-send would mail them.
       */
      if (!isUuid(contactId)) return c.json({ error: "pick a customer" }, 400);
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
      if (!customer) return c.json({ error: "not found" }, 404);

      const [profile] = await db
        .insert(schema.recurringProfiles)
        .values({
          organizationId: orgId,
          contactId,
          name: asTextOrNothing(body.name, "name"),
          interval: checked.interval as string,
          intervalCount: checked.intervalCount as number,
          nextRunAt: checked.nextRunAt as Date,
          // The day it falls on, which a clamped `nextRunAt` cannot say.
          anchorDay: (checked.nextRunAt as Date).getUTCDate(),
          endsOn: checked.endsOn,
          templateInvoiceId,
          /**
           * What it bills in, taken from the document it bills.
           *
           * Nothing wrote this, so every schedule made on the screen carried
           * the column default of USD however the template was raised — a
           * record that disagreed with every invoice it produced, and the
           * value the run then refused the whole profile over.
           *
           * And the business's own money where there is no template, which was
           * the other half of it: a template is optional, so a schedule built
           * from scratch on a Canadian instance kept the dollar default and the
           * run refused it for a reason nobody could see on the screen.
           */
          currency: templateCurrency ?? (await baseCurrency(orgId)),
          autoSend: asFlag(body.autoSend, "autoSend", false),
        })
        .returning();

      return c.json({ profile }, 201);
    },
  );

  ctx.app.patch(
    "/api/invoicing/recurring/:id",
    requireSession(),
    requirePermission({ invoicing: ["update"] }),
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const body = (await c.req.json().catch(() => ({}))) as Record<
        string,
        unknown
      >;

      /*
       * Who is billed and what is copied are fixed when the schedule is made:
       * the currency, the number and every line follow the template, and a
       * different customer is a different schedule.
       */
      refuseUnwritable(body, {
        ...PROFILE_UNWRITABLE,
        contactId:
          "is fixed when the schedule is made — stop this one and make another for the other customer",
        templateInvoiceId:
          "is fixed when the schedule is made — stop this one and make another from the other invoice",
      });

      const patch: Partial<typeof schema.recurringProfiles.$inferInsert> = {};
      // Refused when it is not one of the five, rather than dropped while the
      // rest of the edit went through.
      if (body.interval !== undefined) {
        if (!isInterval(body.interval)) {
          return c.json(
            { error: `interval must be one of ${INTERVALS.join(", ")}` },
            400,
          );
        }
        patch.interval = body.interval;
      }
      const intervalCount = asWholeNumberOrNothing(
        body.intervalCount,
        "intervalCount",
      );
      if (intervalCount !== null) {
        patch.intervalCount = Math.max(1, intervalCount);
      }
      /*
       * Both dates refused when sent and unreadable. `endsOn` read as null
       * cleared a schedule's end on any nonsense — `["500"]` answered 200 and
       * the profile then billed for ever — and an unreadable `nextRunAt` was
       * dropped while the rest of the change went through.
       */
      const nextRunAt = parseDate(body.nextRunAt);
      if (given(body.nextRunAt) && !nextRunAt) {
        return c.json({ error: "that date could not be read" }, 400);
      }
      if (nextRunAt) {
        /*
         * Not back to a day it has billed. That was accepted, and the job
         * then raised nothing: one period, one invoice, and that period has
         * its own. Said here, where somebody can pick another day.
         */
        if (await periodInvoiced(orgId, c.req.param("id") ?? "", nextRunAt)) {
          return c.json(
            {
              error:
                "This schedule has already raised its invoice for that day, and it raises one for each period. Pick a later day, or copy that invoice if you need another.",
            },
            409,
          );
        }
        patch.nextRunAt = nextRunAt;
        patch.anchorDay = nextRunAt.getUTCDate();
      }
      if ("endsOn" in body) {
        patch.endsOn = parseDate(body.endsOn);
        if (given(body.endsOn) && !patch.endsOn) {
          return c.json({ error: "that end date could not be read" }, 400);
        }
      }
      if (body.autoSend !== undefined)
        patch.autoSend = asFlag(body.autoSend, "autoSend");
      if (body.active !== undefined)
        patch.active = asFlag(body.active, "active");
      const name = asTextOrNothing(body.name, "name");
      if (name !== null) patch.name = name;

      if (Object.keys(patch).length === 0) {
        return c.json({ error: "nothing to change" }, 400);
      }
      // Resumed from today rather than from where it was paused; see
      // `resumedFrom`. A resume that names its own next run keeps it.
      if (patch.active && !nextRunAt) {
        const [was] = await db
          .select()
          .from(schema.recurringProfiles)
          .where(
            and(
              eq(schema.recurringProfiles.id, c.req.param("id") ?? ""),
              eq(schema.recurringProfiles.organizationId, orgId),
              eq(schema.recurringProfiles.kind, "invoice"),
            ),
          )
          .limit(1);
        if (was && !was.active) {
          patch.nextRunAt = await resumedFrom(
            orgId,
            was.nextRunAt,
            patch.interval ?? was.interval,
            patch.intervalCount ?? was.intervalCount ?? 1,
            was.anchorDay,
          );
        }
      }
      if (patch.endsOn && patch.nextRunAt && patch.endsOn < patch.nextRunAt) {
        return c.json({ error: "it cannot end before it starts" }, 400);
      }

      const [updated] = await db
        .update(schema.recurringProfiles)
        .set(patch)
        .where(
          and(
            eq(schema.recurringProfiles.id, c.req.param("id") ?? ""),
            eq(schema.recurringProfiles.organizationId, orgId),
            eq(schema.recurringProfiles.kind, "invoice"),
          ),
        )
        .returning();
      if (!updated) return c.json({ error: "not found" }, 404);
      return c.json({ profile: updated });
    },
  );

  ctx.app.delete(
    "/api/invoicing/recurring/:id",
    requireSession(),
    requirePermission({ invoicing: ["delete"] }),
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const [gone] = await db
        .delete(schema.recurringProfiles)
        .where(
          and(
            eq(schema.recurringProfiles.id, c.req.param("id") ?? ""),
            eq(schema.recurringProfiles.organizationId, orgId),
            eq(schema.recurringProfiles.kind, "invoice"),
          ),
        )
        .returning({ id: schema.recurringProfiles.id });
      if (!gone) return c.json({ error: "not found" }, 404);
      // The invoices it already raised stay: they were sent and may be owed.
      return c.json({ deleted: true });
    },
  );
}
