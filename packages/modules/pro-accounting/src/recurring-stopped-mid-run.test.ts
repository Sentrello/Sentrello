import { afterAll, beforeAll, expect, test } from "bun:test";
import { db, eq, schema, sql } from "@sentrello/db";
import { dropOrganization, makeOrganization } from "@sentrello/db/testing";
import { runRecurringInvoices } from "./recurring-invoices";

/**
 * A schedule stopped while the nightly run is already going.
 *
 * The run reads every due profile once, at the start, and then works down
 * the list — sending mail as it goes, so a long list takes a while. A
 * profile stopped after that read was still billed: the claim asked whether
 * the period had been billed, never whether the schedule still wanted it.
 * The bill sweep beside it has asked `active` in its claim since it was
 * written.
 *
 * The interleaving is made, not hoped for: an open transaction holds the
 * period's row, so the run waits at its claim while the schedule is stopped.
 */

const orgId = `rec-stop-${crypto.randomUUID().slice(0, 8)}`;
let contactId: string;

beforeAll(async () => {
  await makeOrganization(orgId);
  const [contact] = await db
    .insert(schema.contacts)
    .values({ organizationId: orgId, name: "Stopped Client", kind: "customer" })
    .returning();
  if (!contact) throw new Error("no contact");
  contactId = contact.id;
});

afterAll(async () => {
  await dropOrganization(orgId);
});

test("a schedule stopped while the run is under way raises nothing", async () => {
  const nextRunAt = new Date("2026-10-01");
  const [profile] = await db
    .insert(schema.recurringProfiles)
    .values({
      organizationId: orgId,
      contactId,
      interval: "monthly",
      nextRunAt,
      templateJson: {
        lines: [{ description: "Retainer", quantity: 1, unitPrice: 10000 }],
      },
    })
    .returning();
  if (!profile) throw new Error("no profile");

  let release = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let held = () => {};
  const holding = new Promise<void>((resolve) => {
    held = resolve;
  });
  const holder = db
    .transaction(async (tx) => {
      await tx.insert(schema.recurringPeriods).values({
        organizationId: orgId,
        profileId: profile.id,
        periodStart: nextRunAt,
        periodEnd: new Date("2026-11-01"),
      });
      held();
      await gate;
      throw new Error("rolled back on purpose");
    })
    .catch(() => {});
  await holding;

  const run = runRecurringInvoices(new Date("2026-10-02"), {
    organizationId: orgId,
  });

  // Until the run is waiting on that row, which is after it read the list.
  for (let i = 0; i < 100; i++) {
    const [waiting] = await db.execute<{ n: number }>(
      sql`select count(*)::int as n from pg_stat_activity
          where wait_event_type = 'Lock' and query ilike '%recurring_periods%'`,
    );
    if ((waiting?.n ?? 0) > 0) break;
    await Bun.sleep(20);
  }

  await db
    .update(schema.recurringProfiles)
    .set({ active: false })
    .where(eq(schema.recurringProfiles.id, profile.id));
  release();
  await holder;
  await run;

  const raised = await db
    .select({ id: schema.invoices.id })
    .from(schema.invoices)
    .where(eq(schema.invoices.organizationId, orgId));
  expect(raised).toHaveLength(0);
}, 20_000);
