import {
  activeOrganizationId,
  requirePermission,
  requireSession,
} from "@sentrello/auth/hono";
import { type DbTx, and, db, eq, isNull, lte, schema } from "@sentrello/db";
import { dayIn } from "@sentrello/db/day";
import { dayOf } from "@sentrello/db/day";
import {
  asFlag,
  asTextOrNothing,
  asWholeNumber,
} from "@sentrello/db/request-values";
import {
  type Interval,
  anchorFrom,
  nextRun,
} from "@sentrello/db/subscriptions";
import { asText } from "@sentrello/db/text-columns";
import { timezoneFor } from "@sentrello/db/timezone";
import type { ModuleContext, RouteContext } from "@sentrello/module-sdk";
import {
  type ProOnly,
  archivedRefusal,
  asDayOrNothing,
  isUuid,
  refuseUnwritable,
  resumedFrom,
} from "./helpers";

/**
 * Bills that arrive on a schedule.
 *
 * Rent, insurance, the accountant's retainer. The business already knows they
 * are coming; what it wants is for them to be waiting rather than remembered.
 *
 * Each run copies a template bill into a **draft**, never an approved one. A
 * bill is somebody else's claim: the figure often differs from last month's,
 * and posting a liability nobody has looked at is how a set of books fills up
 * with amounts the business never agreed to. Invoicing can raise and send its
 * recurring documents unattended because those are the business's own claims;
 * this deliberately cannot.
 */

export const INTERVALS: Interval[] = [
  "daily",
  "weekly",
  "monthly",
  "quarterly",
  "yearly",
];

/**
 * What a schedule's read carries and neither a create nor an edit writes: the
 * supplier follows the template bill, and the rest is the run's.
 */
const SCHEDULE_UNWRITABLE = {
  vendorId: "comes from the template bill",
  generatedCount: "is counted by the run",
  lastGeneratedAt: "is set by the run",
  held: "is worked out on the read, from the template bill",
  anchorDay: "follows nextRunAt — send that",
};

/**
 * A bill copied whole — lines included — as a fresh draft.
 *
 * **What a copy carries is decided here and nowhere else**, written out rather
 * than left to be read off whatever the insert happens to list. The
 * alternative is what already happened: the class, the location and the custom
 * fields were each dropped by accident, so a business that tags its recurring
 * costs to a branch or a job had every one of those costs land untagged while
 * the template on screen said otherwise — a silent drop of exactly the field
 * the dimension was added to see.
 *
 * **Carried:** the vendor, the supplier's own number, the currency, the notes,
 * the three totals, and this business's own custom fields. Every line travels
 * with its description, quantity, unit price, expense account, tax definition
 * and both tax rates, and with the class and location the spending is for.
 *
 * **Re-derived: the due date**, which keeps its distance from the bill date
 * rather than being copied — a template due fourteen days after it was raised
 * produces copies due fourteen days after each of theirs, rather than a bill
 * that arrives already overdue.
 *
 * **Deliberately not carried**, each because it is a fact about the original
 * rather than about the purchase:
 *
 *  - `rateMicro`. Unlike an invoice's, a bill's rate belongs to the day it is
 *    *approved* — that is when the liability enters the books — and approval
 *    derives it for the bill's own date and refuses a currency the business
 *    has never priced. Carrying the template's would fix an old rate onto a
 *    new liability, and the column default is never posted from because
 *    nothing posts until approval has replaced it.
 *  - `status`, which starts at draft. A copy is a bill somebody has to look at
 *    before the business owes anything, which is the whole reason this job
 *    does not raise documents unattended.
 *  - `receiptFileKey`, the scan of the paper one. It is the evidence for the
 *    original purchase, and attaching it to a later month's bill would file
 *    somebody's receipt against something it does not evidence.
 *  - `deletedAt`: a copy of a deleted bill is not itself deleted.
 */
export async function copyBill(
  orgId: string,
  templateId: string,
  billDate: Date,
  /** The caller's transaction, when the copy belongs to its commit. */
  within?: DbTx,
): Promise<string> {
  const copy = async (tx: DbTx) => {
    const [template] = await tx
      .select()
      .from(schema.bills)
      .where(
        and(
          eq(schema.bills.id, templateId),
          eq(schema.bills.organizationId, orgId),
        ),
      )
      .limit(1);
    if (!template) throw new Error(`no bill ${templateId} to copy`);

    /**
     * The due date keeps its distance from the bill date.
     *
     * A template due fourteen days after it was raised produces copies due
     * fourteen days after each of theirs — copying the date itself would
     * produce a bill that arrived already overdue.
     */
    const dueDate = template.dueDate
      ? new Date(
          billDate.getTime() +
            (template.dueDate.getTime() - template.billDate.getTime()),
        )
      : null;

    const [made] = await tx
      .insert(schema.bills)
      .values({
        organizationId: orgId,
        vendorId: template.vendorId,
        number: template.number,
        status: "draft",
        currency: template.currency,
        billDate,
        dueDate,
        subtotalCents: template.subtotalCents,
        taxCents: template.taxCents,
        totalCents: template.totalCents,
        notes: template.notes,
        // What this business keeps on its own bills — a purchase order, a
        // job. Dropped by the copy until now, so a schedule quietly produced
        // bills missing the field the business put there to find them by.
        customValues: template.customValues,
      })
      .returning();
    if (!made) throw new Error("bill copy returned no row");

    const lines = await tx
      .select()
      .from(schema.billLines)
      .where(eq(schema.billLines.billId, template.id));
    if (lines.length > 0) {
      await tx.insert(schema.billLines).values(
        lines.map((line) => ({
          billId: made.id,
          description: line.description,
          quantityMilli: line.quantityMilli,
          unitPriceCents: line.unitPriceCents,
          accountId: line.accountId,
          taxDefinitionId: line.taxDefinitionId,
          taxRateBp: line.taxRateBp,
          taxRatePpm: line.taxRatePpm,
          /**
           * And which part of the business the spending is for.
           *
           * Dropped by the copy, so a business that tags its recurring costs
           * to a branch or a job had every one of those costs land untagged
           * for ever — the dimension reports showing nothing against them
           * while the template on screen said otherwise. A silent drop of
           * exactly the field the dimension was added to see.
           */
          classId: line.classId,
          locationId: line.locationId,
          sortOrder: line.sortOrder,
        })),
      );
    }
    return made.id;
  };
  return within ? copy(within) : db.transaction(copy);
}

/**
 * Why a schedule's next copy would be refused, or null when it would not.
 *
 * A template written against an account archived since would raise a draft
 * that approval then refuses, every period, with nothing to say why until
 * somebody pressed Approve. So the run is held instead, by the name of the
 * account, and the schedule waits on the same day: restoring the account, or
 * pointing the template elsewhere, lets the next run raise it.
 */
export async function heldBecause(
  orgId: string,
  templateBillId: string,
): Promise<string | null> {
  const lines = await db
    .select({ accountId: schema.billLines.accountId })
    .from(schema.billLines)
    .innerJoin(schema.bills, eq(schema.bills.id, schema.billLines.billId))
    .where(
      and(
        eq(schema.billLines.billId, templateBillId),
        eq(schema.bills.organizationId, orgId),
      ),
    );
  return archivedRefusal(
    orgId,
    lines.map((line) => line.accountId),
  );
}

/**
 * Every schedule whose run has come round.
 *
 * The schedule moves on in the same transaction as the bill it produced —
 * a run that writes the bill and then fails to advance writes it again on the
 * next tick, and a business chasing a duplicate bill it never received is a
 * support call about its own books.
 */
export async function runRecurringBills(
  now = new Date(),
  /** Where each run held back is told, with its reason. */
  held: { scheduleId: string; reason: string }[] = [],
): Promise<number> {
  const due = await db
    .select()
    .from(schema.recurringBills)
    .where(
      and(
        eq(schema.recurringBills.active, true),
        /* A superset; the exact test is per schedule below, in the
         * business's own zone. One day on from today-in-UTC is the furthest
         * any business's "today" can have reached. */
        lte(
          schema.recurringBills.nextRunAt,
          new Date(dayIn(now, null).getTime() + 86_400_000),
        ),
      ),
    );

  let made = 0;
  /* One lookup per business rather than one per schedule. */
  const zones = new Map<string, string | null>();
  const zoneFor = async (orgId: string) => {
    if (!zones.has(orgId)) zones.set(orgId, await timezoneFor(orgId));
    return zones.get(orgId) ?? null;
  };

  for (const schedule of due) {
    /**
     * Its day, in the business's own week — not the moment this ran.
     *
     * The same rule the `endsOn` check below already applies, on the other end
     * of the same schedule: `nextRunAt` is a day, so `nextRunAt <= now` is true
     * from one second past midnight in Greenwich, and this sweep runs in the
     * small hours. A supplier bill scheduled for the 1st was raised on the
     * evening of the 31st for a business in Denver, and at a month end that is
     * an expense in a month the business had not reached.
     */
    if (
      dayOf(schedule.nextRunAt) >
      dayIn(now, await zoneFor(schedule.organizationId))
    ) {
      continue;
    }

    /*
     * A schedule that has run out stops before it raises another bill.
     *
     * Against the run it is about to make, not against the clock. `endsOn` is a
     * date — midnight UTC on the day somebody typed — so `endsOn < now` is true
     * from one second past that midnight, and a schedule ending on the 30th
     * dropped the bill due on the 30th. Recurring *invoices* have had the right
     * rule and a comment explaining it since they were written; this is the
     * same logic in the other module, and it disagreed.
     */
    if (schedule.endsOn && dayOf(schedule.nextRunAt) > dayOf(schedule.endsOn)) {
      await db
        .update(schema.recurringBills)
        .set({ active: false })
        .where(eq(schema.recurringBills.id, schedule.id));
      continue;
    }

    const reason = await heldBecause(
      schedule.organizationId,
      schedule.templateBillId,
    );
    if (reason) {
      held.push({ scheduleId: schedule.id, reason });
      continue;
    }

    const after = nextRun(
      schedule.nextRunAt,
      schedule.interval as Interval,
      schedule.intervalCount,
      anchorFrom(schedule.anchorDay),
    );

    /*
     * The schedule moves on and the bill is copied in one commit, and moving
     * it on is the claim.
     *
     * They were two commits with a read in front of both, so two runs at once
     * — a slow nightly run and the next, or two workers — both found the
     * schedule due and both copied the bill. The update only matches while
     * `nextRunAt` is still the run this read found, so one run gets a row
     * back and copies; the other gets nothing and moves on.
     */
    let raised: boolean;
    try {
      raised = await db.transaction(async (tx) => {
        const [claimed] = await tx
          .update(schema.recurringBills)
          .set({
            nextRunAt: after,
            generatedCount: schedule.generatedCount + 1,
            lastGeneratedAt: now,
            /*
             * Finished the moment it has raised its last bill.
             *
             * Left active, it reads on the screen as a schedule that is still
             * going to bill — and the day it *would* have billed is the day it
             * stops, which is a list telling somebody the opposite of the truth
             * until then.
             */
            ...(schedule.endsOn &&
            dayOf(after).getTime() > dayOf(schedule.endsOn).getTime()
              ? { active: false }
              : {}),
          })
          .where(
            and(
              eq(schema.recurringBills.id, schedule.id),
              eq(schema.recurringBills.nextRunAt, schedule.nextRunAt),
              eq(schema.recurringBills.active, true),
            ),
          )
          .returning({ id: schema.recurringBills.id });
        if (!claimed) return false;
        await copyBill(
          schedule.organizationId,
          schedule.templateBillId,
          schedule.nextRunAt,
          tx,
        );
        return true;
      });
    } catch (err) {
      // A template somebody deleted stops its schedule rather than failing
      // every run for ever after. The claim went back with the copy.
      console.error(
        `[recurring-bills] ${schedule.id} could not copy its template`,
        err,
      );
      await db
        .update(schema.recurringBills)
        .set({ active: false })
        .where(eq(schema.recurringBills.id, schedule.id));
      continue;
    }
    if (!raised) continue;
    made += 1;
  }
  return made;
}

export function registerRecurringBills(ctx: ModuleContext, proOnly: ProOnly) {
  /**
   * Once a day, and only where the licence covers it.
   *
   * The job is registered on every instance because a module registers its
   * jobs when it loads, and this module loads everywhere. The entitlement is
   * checked when it runs, so a licence that lapses stops producing bills
   * rather than leaving a scheduler entry nobody can see.
   */
  ctx.registerJob({
    name: "recurring-bills",
    cron: "22 5 * * *",
    handler: async () => {
      if (!ctx.entitled({ tier: "pro" })) return { skipped: "not entitled" };
      const held: { scheduleId: string; reason: string }[] = [];
      return { drafted: await runRecurringBills(new Date(), held), held };
    },
  });

  ctx.app.get(
    "/api/recurring-bills",
    requireSession(),
    requirePermission({ bookkeeping: ["read"] }),
    proOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const rows = await db
        .select()
        .from(schema.recurringBills)
        .where(eq(schema.recurringBills.organizationId, orgId))
        .orderBy(schema.recurringBills.nextRunAt);
      // Said where the schedule is read, since the run that holds it has
      // nowhere else to say so.
      const schedules = await Promise.all(
        rows.map(async (row) => ({
          ...row,
          held: row.active
            ? await heldBecause(orgId, row.templateBillId)
            : null,
        })),
      );
      return c.json({ schedules });
    },
  );

  ctx.app.post(
    "/api/recurring-bills",
    requireSession(),
    requirePermission({ bookkeeping: ["create"] }),
    proOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const body = await c.req.json();
      refuseUnwritable(body, SCHEDULE_UNWRITABLE);
      const templateBillId = asText(body.templateBillId, "templateBillId");
      const interval = asText(body.interval, "interval", "monthly") as Interval;

      if (!INTERVALS.includes(interval)) {
        return c.json(
          { error: `interval must be one of ${INTERVALS.join(", ")}` },
          400,
        );
      }
      const intervalCount = asWholeNumber(
        body.intervalCount,
        "intervalCount",
        1,
      );
      if (!Number.isInteger(intervalCount) || intervalCount < 1) {
        return c.json({ error: "Say how often it should repeat." }, 400);
      }
      if (!isUuid(templateBillId)) {
        return c.json({ error: "Pick the bill this schedule repeats." }, 400);
      }

      const [template] = await db
        .select({ id: schema.bills.id, vendorId: schema.bills.vendorId })
        .from(schema.bills)
        .where(
          and(
            eq(schema.bills.id, templateBillId),
            eq(schema.bills.organizationId, orgId),
            isNull(schema.bills.deletedAt),
          ),
        )
        .limit(1);
      if (!template) return c.json({ error: "bill not found" }, 404);

      /*
       * Days, both of them. A schedule's first run and its end are days somebody
       * picked, and the bill copied on a run is dated from `nextRunAt` — so an
       * instant here dates a bill by the hour the form was saved, and a default
       * of `new Date()` dated it by the hour rather than the day.
       */
      const nextRunAt =
        asDayOrNothing(body.nextRunAt, "nextRunAt") ??
        dayIn(new Date(), await timezoneFor(orgId));
      const endsOn = asDayOrNothing(body.endsOn, "endsOn");

      const [row] = await db
        .insert(schema.recurringBills)
        .values({
          organizationId: orgId,
          vendorId: template.vendorId,
          name: asTextOrNothing(body.name, "name"),
          interval,
          intervalCount,
          nextRunAt,
          // The day it falls on, which a clamped `nextRunAt` cannot say.
          anchorDay: nextRunAt.getUTCDate(),
          endsOn,
          templateBillId: template.id,
        })
        .returning();
      return c.json({ schedule: row }, 201);
    },
  );

  /**
   * Stopping one, starting it again, and changing how often or until when.
   *
   * The rhythm and the end are read as the create reads them. Only `active`,
   * `nextRunAt` and `name` used to be, so a monthly rent bill that went
   * quarterly answered 200 and went on drafting every month.
   */
  ctx.app.patch(
    "/api/recurring-bills/:id",
    requireSession(),
    requirePermission({ bookkeeping: ["update"] }),
    proOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const id = c.req.param("id") ?? "";
      if (!isUuid(id)) return c.json({ error: "not found" }, 404);
      const body = await c.req.json().catch(() => ({}));
      refuseUnwritable(body, {
        ...SCHEDULE_UNWRITABLE,
        templateBillId:
          "is fixed when the schedule is made — stop this one and make another from the other bill",
      });

      const interval =
        body.interval === undefined
          ? undefined
          : (asText(body.interval, "interval") as Interval);
      if (interval !== undefined && !INTERVALS.includes(interval)) {
        return c.json(
          { error: `interval must be one of ${INTERVALS.join(", ")}` },
          400,
        );
      }
      const intervalCount =
        body.intervalCount === undefined
          ? undefined
          : asWholeNumber(body.intervalCount, "intervalCount");
      if (intervalCount !== undefined && intervalCount < 1) {
        return c.json({ error: "Say how often it should repeat." }, 400);
      }
      // Null or empty clears the end; anything else has to be a day.
      const endsOn =
        body.endsOn === undefined
          ? undefined
          : asDayOrNothing(body.endsOn, "endsOn");

      // A day, refused rather than stored: `new Date` on nonsense produced an
      // Invalid Date, which reached the driver as the schedule's next run.
      const moved = asDayOrNothing(body.nextRunAt, "nextRunAt");

      // Resumed from today rather than from where it was paused; see
      // `resumedFrom`. A resume that names its own next run keeps it.
      const active =
        body.active !== undefined ? asFlag(body.active, "active") : undefined;
      let resumed: Date | null = null;
      if (active && !moved) {
        const [was] = await db
          .select()
          .from(schema.recurringBills)
          .where(
            and(
              eq(schema.recurringBills.id, id),
              eq(schema.recurringBills.organizationId, orgId),
            ),
          )
          .limit(1);
        if (was && !was.active) {
          resumed = await resumedFrom(
            orgId,
            was.nextRunAt,
            interval ?? was.interval,
            intervalCount ?? was.intervalCount,
            was.anchorDay,
          );
        }
      }

      const set = {
        ...(active !== undefined ? { active } : {}),
        ...(moved
          ? { nextRunAt: moved, anchorDay: moved.getUTCDate() }
          : resumed
            ? { nextRunAt: resumed }
            : {}),
        ...(body.name !== undefined
          ? { name: asTextOrNothing(body.name, "name") || null }
          : {}),
        ...(interval !== undefined ? { interval } : {}),
        ...(intervalCount !== undefined ? { intervalCount } : {}),
        ...(endsOn !== undefined ? { endsOn } : {}),
      };
      // Nothing to change is said, not handed to the driver, which refuses an
      // update with no values and turned an empty edit into a 500.
      if (Object.keys(set).length === 0) {
        return c.json({ error: "nothing to change" }, 400);
      }

      const [row] = await db
        .update(schema.recurringBills)
        .set(set)
        .where(
          and(
            eq(schema.recurringBills.id, id),
            eq(schema.recurringBills.organizationId, orgId),
          ),
        )
        .returning();
      if (!row) return c.json({ error: "not found" }, 404);
      return c.json({ schedule: row });
    },
  );
}
