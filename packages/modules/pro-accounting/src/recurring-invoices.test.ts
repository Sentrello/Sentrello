import { afterAll, beforeAll, expect, test } from "bun:test";
import { and, db, desc, eq, inArray, ne, schema } from "@sentrello/db";
import { dropOrganization, makeOrganization } from "@sentrello/db/testing";
import { dayFrom } from "@sentrello/db/timezone";
import { runRecurringInvoices } from "./recurring-invoices";

/**
 * The recurring job issues invoices nobody is watching.
 *
 * It runs unattended, creates money documents and posts to the ledger, and had
 * no tests at all. Two things it got wrong were only visible from outside: the
 * invoices carried no due date, so overdue chasing — which skips invoices
 * without one — never saw them; and one unusable template threw, taking every
 * other business's invoices for that day down with it.
 */

const suffix = crypto.randomUUID().slice(0, 8);

/**
 * The other business these tests intrude on, which has to be a real one.
 *
 * Each of them proves the same thing — that an id belonging to somebody
 * else is refused — by planting a row under a foreign organization and
 * watching the route turn it down. Since 2026-09-27 every business table
 * has a foreign key to `organizations`, so the planting itself fails
 * unless that organization exists, and the test then fails for a reason
 * that has nothing to do with what it asserts.
 *
 * Made once per file and taken away at the end; the cascade removes
 * whatever was planted under it.
 */
const intruderTarget = `intruder-target-${suffix}`;
beforeAll(async () => {
  await makeOrganization(intruderTarget);
});
afterAll(async () => {
  await dropOrganization(intruderTarget);
});

const orgId = `rec-${suffix}`;
let contactId: string;

beforeAll(async () => {
  await db.insert(schema.organizations).values({
    id: orgId,
    name: `Recurring ${suffix}`,
    slug: `recurring-${suffix}`,
    createdAt: new Date(),
  });
  const [contact] = await db
    .insert(schema.contacts)
    .values({ organizationId: orgId, name: "Monthly Client", kind: "customer" })
    .returning();
  if (!contact) throw new Error("could not create the test contact");
  contactId = contact.id;
});

afterAll(async () => {
  const entries = await db
    .select({ id: schema.journalEntries.id })
    .from(schema.journalEntries)
    .where(eq(schema.journalEntries.organizationId, orgId));
  const ids = entries.map((e) => e.id);
  if (ids.length > 0) {
    await db
      .delete(schema.journalLines)
      .where(inArray(schema.journalLines.entryId, ids));
  }
  await db
    .delete(schema.billableItems)
    .where(eq(schema.billableItems.organizationId, orgId));
  for (const [table, column] of [
    [schema.journalEntries, schema.journalEntries.organizationId],
    [schema.invoiceLines, null],
    [schema.invoices, schema.invoices.organizationId],
    [schema.accounts, schema.accounts.organizationId],
    [schema.recurringPeriods, schema.recurringPeriods.organizationId],
    [schema.recurringProfiles, schema.recurringProfiles.organizationId],
    [schema.documentTaxes, schema.documentTaxes.organizationId],
    [schema.documentCounters, schema.documentCounters.organizationId],
    [schema.exchangeRates, schema.exchangeRates.organizationId],
    [schema.ledgerSettings, schema.ledgerSettings.organizationId],
    [schema.contacts, schema.contacts.organizationId],
  ] as const) {
    if (!column) continue;
    await db.delete(table).where(eq(column, orgId));
  }
  await db
    .delete(schema.organizations)
    .where(eq(schema.organizations.id, orgId));
});

const yesterday = () => new Date(Date.now() - 86_400_000);

test("a due profile issues an invoice that can actually be chased", async () => {
  await db.insert(schema.recurringProfiles).values({
    organizationId: orgId,
    contactId,
    interval: "monthly",
    nextRunAt: yesterday(),
    templateJson: {
      lines: [
        {
          description: "Maintenance retainer",
          quantity: 1,
          unitPrice: 45000,
          taxRateBp: 875,
        },
      ],
    },
  });

  const result = await runRecurringInvoices(new Date(), {
    organizationId: orgId,
  });
  expect(result.issued).toBeGreaterThanOrEqual(1);

  const [invoice] = await db
    .select()
    .from(schema.invoices)
    .where(eq(schema.invoices.organizationId, orgId));

  expect(invoice?.totalCents).toBe(48938); // 45000 + 8.75%, rounded
  // The whole point: overdue chasing filters on `dueDate is not null`.
  const dueDate = invoice?.dueDate;
  if (!dueDate) throw new Error("a recurring invoice must carry a due date");
  expect(dueDate.getTime()).toBeGreaterThan(Date.now());

  const lines = await db
    .select()
    .from(schema.journalLines)
    .innerJoin(
      schema.journalEntries,
      eq(schema.journalLines.entryId, schema.journalEntries.id),
    )
    .where(eq(schema.journalEntries.organizationId, orgId));
  const debits = lines.reduce((s, l) => s + l.journal_lines.debitCents, 0);
  const credits = lines.reduce((s, l) => s + l.journal_lines.creditCents, 0);
  expect(debits).toBe(48938);
  expect(credits).toBe(48938);
});

test("the schedule moves on, so the same invoice is not issued twice", async () => {
  const before = await db
    .select()
    .from(schema.invoices)
    .where(eq(schema.invoices.organizationId, orgId));

  const again = await runRecurringInvoices(new Date(), {
    organizationId: orgId,
  });
  expect(again.issued).toBe(0);

  const after = await db
    .select()
    .from(schema.invoices)
    .where(eq(schema.invoices.organizationId, orgId));
  expect(after).toHaveLength(before.length);
});

test("one unusable template does not stop the rest of the run", async () => {
  // A template whose field names are wrong — the mistake that used to reach
  // Postgres as NaN. It must cost its own profile only.
  await db.insert(schema.recurringProfiles).values([
    {
      organizationId: orgId,
      contactId,
      interval: "monthly",
      nextRunAt: yesterday(),
      templateJson: {
        lines: [{ description: "Broken", quantity: 1, unitPriceCents: 1000 }],
      },
    },
    {
      organizationId: orgId,
      contactId,
      interval: "monthly",
      nextRunAt: yesterday(),
      templateJson: {
        lines: [
          {
            description: "Perfectly fine",
            quantity: 1,
            unitPrice: 10000,
            taxRateBp: 0,
          },
        ],
      },
    },
  ]);

  const result = await runRecurringInvoices(new Date(), {
    organizationId: orgId,
  });
  expect(result.issued).toBe(1);
  expect(result.skipped).toHaveLength(1);
  expect(result.skipped[0]?.reason).toContain("unitPrice");

  // And the good one is a real invoice, not a partial write.
  const invoices = await db
    .select()
    .from(schema.invoices)
    .where(eq(schema.invoices.organizationId, orgId));
  expect(invoices.some((i) => i.totalCents === 10000)).toBe(true);
});

test("a template invoice is copied whole, lines and all", async () => {
  // The good shape: a real draft somebody can open and correct, rather than a
  // blob of JSON that only the job can read.
  const [template] = await db
    .insert(schema.invoices)
    .values({
      organizationId: orgId,
      contactId,
      number: "TPL-0001",
      status: "draft",
      subtotalCents: 20_000,
      taxCents: 0,
      totalCents: 20_000,
      notes: "Billed monthly in advance",
    })
    .returning();
  await db.insert(schema.invoiceLines).values({
    invoiceId: template?.id ?? "",
    description: "Retainer, 7.5 hours",
    quantityMilli: 7_500,
    unit: "hour",
    unitPriceCents: 2_667,
    taxRateBp: 0,
  });

  const [profile] = await db
    .insert(schema.recurringProfiles)
    .values({
      organizationId: orgId,
      contactId,
      interval: "weekly",
      intervalCount: 2,
      nextRunAt: yesterday(),
      templateInvoiceId: template?.id,
    })
    .returning();

  const before = new Date();
  const result = await runRecurringInvoices(new Date(), {
    organizationId: orgId,
  });
  expect(result.issued).toBeGreaterThanOrEqual(1);

  const [raised] = await db
    .select()
    .from(schema.invoices)
    .where(eq(schema.invoices.contactId, contactId))
    .orderBy(desc(schema.invoices.createdAt))
    .limit(1);
  expect(raised?.status).toBe("open");
  expect(raised?.totalCents).toBe(20_000);
  expect(raised?.notes).toBe("Billed monthly in advance");
  expect(raised?.number).not.toBe("TPL-0001");

  // The fractional quantity and the unit travel: without them "7.5 hours"
  // reaches the customer as "7 pieces".
  const [line] = await db
    .select()
    .from(schema.invoiceLines)
    .where(eq(schema.invoiceLines.invoiceId, raised?.id ?? ""));
  expect(line?.quantityMilli).toBe(7_500);
  expect(line?.unit).toBe("hour");

  // Fortnightly is one schedule, not two runs a month apart.
  const [after] = await db
    .select()
    .from(schema.recurringProfiles)
    .where(eq(schema.recurringProfiles.id, profile?.id ?? ""));
  const moved = (after?.nextRunAt.getTime() ?? 0) - yesterday().getTime();
  expect(Math.round(moved / 86_400_000)).toBe(14);
  expect(after?.generatedCount).toBe(1);
  expect(after?.lastGeneratedAt?.getTime()).toBeGreaterThanOrEqual(
    before.getTime() - 1000,
  );
});

test("a schedule with an end date bills its last period and then stops", async () => {
  const [profile] = await db
    .insert(schema.recurringProfiles)
    .values({
      organizationId: orgId,
      contactId,
      interval: "monthly",
      nextRunAt: yesterday(),
      // The next run after this one lands past the end, so this is the last.
      endsOn: new Date(Date.now() + 7 * 86_400_000),
      templateJson: {
        lines: [
          {
            description: "Final month",
            quantity: 1,
            unitPrice: 5_000,
            taxRateBp: 0,
          },
        ],
      },
    })
    .returning();

  const result = await runRecurringInvoices(new Date(), {
    organizationId: orgId,
  });
  expect(result.issued).toBeGreaterThanOrEqual(1);

  const [after] = await db
    .select()
    .from(schema.recurringProfiles)
    .where(eq(schema.recurringProfiles.id, profile?.id ?? ""));
  // Billed, then closed — not left to raise a month the customer never agreed to.
  expect(after?.generatedCount).toBe(1);
  expect(after?.active).toBe(false);
});

test("a profile already past its end date bills nothing at all", async () => {
  const [profile] = await db
    .insert(schema.recurringProfiles)
    .values({
      organizationId: orgId,
      contactId,
      interval: "monthly",
      nextRunAt: yesterday(),
      endsOn: new Date(Date.now() - 90 * 86_400_000),
      templateJson: {
        lines: [
          {
            description: "Should never be raised",
            quantity: 1,
            unitPrice: 123_456,
            taxRateBp: 0,
          },
        ],
      },
    })
    .returning();

  await runRecurringInvoices(new Date(), { organizationId: orgId });

  const raised = await db
    .select()
    .from(schema.invoices)
    .where(eq(schema.invoices.organizationId, orgId));
  expect(raised.some((i) => i.totalCents === 123_456)).toBe(false);

  const [after] = await db
    .select()
    .from(schema.recurringProfiles)
    .where(eq(schema.recurringProfiles.id, profile?.id ?? ""));
  expect(after?.active).toBe(false);
});

test("an auto-send profile still raises the invoice when no mail is set up", async () => {
  // Delivery is the last step, never the gate. A business that has not
  // configured mail must still have the invoice raised, in the books and
  // chaseable — otherwise the missing setting quietly means unbilled work.
  await db
    .update(schema.contacts)
    .set({ email: "ap@monthly.test" })
    .where(eq(schema.contacts.id, contactId));

  const outbox: { to: string }[] = [];
  await db.insert(schema.recurringProfiles).values({
    organizationId: orgId,
    contactId,
    interval: "monthly",
    nextRunAt: yesterday(),
    autoSend: true,
    templateJson: {
      lines: [
        {
          description: "Sent by itself",
          quantity: 1,
          unitPrice: 7_777,
          taxRateBp: 0,
        },
      ],
    },
  });

  const result = await runRecurringInvoices(new Date(), {
    organizationId: orgId,
    mailer: {
      send: async (m) => {
        outbox.push({ to: m.to });
      },
    },
  });
  expect(result.issued).toBeGreaterThanOrEqual(1);

  const [raised] = await db
    .select()
    .from(schema.invoices)
    .where(eq(schema.invoices.totalCents, 7_777));
  expect(raised?.status).toBe("open");
  // Whatever the mail did, the money is asked for.
  expect(raised?.dueDate).toBeTruthy();
  expect(result.sent).toBe(outbox.length);
});

/**
 * Sent by a schedule, the invoice was marked shared and given no address: a
 * page nobody could open, which the business's screen called "Not opened
 * yet" for ever and the customer's page could not link.
 */
test("an invoice a schedule sends has a page with an address", async () => {
  const before = process.env.RESEND_API_KEY;
  // Only so the run reaches delivery; the mailer below is what is used.
  process.env.RESEND_API_KEY = "test-key-for-recurring";
  try {
    await db
      .update(schema.contacts)
      .set({ email: "ap@monthly.test" })
      .where(eq(schema.contacts.id, contactId));
    await db.insert(schema.recurringProfiles).values({
      organizationId: orgId,
      contactId,
      interval: "monthly",
      nextRunAt: yesterday(),
      autoSend: true,
      templateJson: {
        lines: [
          { description: "Sent", quantity: 1, unitPrice: 7_778, taxRateBp: 0 },
        ],
      },
    });
    const result = await runRecurringInvoices(new Date(), {
      organizationId: orgId,
      mailer: { send: async () => {} },
    });
    expect(result.sent).toBeGreaterThanOrEqual(1);

    const [raised] = await db
      .select()
      .from(schema.invoices)
      .where(eq(schema.invoices.totalCents, 7_778));
    expect(raised?.published).toBe(true);
    expect(raised?.shareToken).toBeTruthy();
  } finally {
    if (before === undefined) delete process.env.RESEND_API_KEY;
    else process.env.RESEND_API_KEY = before;
  }
});

// ---------------------------------------------------------------------------
// Subscriptions belong to the subscriptions module
// ---------------------------------------------------------------------------

/**
 * A schedule this engine owns: a profile with lines of its own.
 *
 * It used to be a subscription, because the claim and the billed-through
 * date were first proven on one. Both are about periods rather than about
 * plans, and this engine no longer bills a plan at all.
 */
async function scheduled(overrides: Record<string, unknown> = {}) {
  const [profile] = await db
    .insert(schema.recurringProfiles)
    .values({
      organizationId: orgId,
      contactId,
      name: `Retainer ${crypto.randomUUID().slice(0, 6)}`,
      interval: "monthly",
      intervalCount: 1,
      nextRunAt: new Date("2026-03-01"),
      templateJson: {
        lines: [
          {
            description: "Retainer",
            quantity: 1,
            unitPrice: 5_000,
            taxRateBp: 0,
          },
        ],
      },
      ...overrides,
    })
    .returning();
  if (!profile) throw new Error("could not create the profile");
  return profile;
}

/**
 * The packaging bug, made impossible to reintroduce.
 *
 * This engine billed `kind: "subscription"` profiles until 27 September. The
 * Subscriptions module raises its own now, which leaves this run one job: do
 * not raise them a second time. A subscriber billed twice in March is a
 * refund, an apology and a customer who watches the next three invoices.
 */
test("a subscription is left alone, whatever its schedule says", async () => {
  const [plan] = await db
    .insert(schema.billableItems)
    .values({
      organizationId: orgId,
      name: `Support ${suffix}`,
      unitPriceCents: 5_000,
      unit: "subscription",
      billingInterval: "monthly",
    })
    .returning();
  const [subscription] = await db
    .insert(schema.recurringProfiles)
    .values({
      organizationId: orgId,
      kind: "subscription",
      contactId,
      planItemId: plan?.id,
      name: `Support ${suffix}`,
      quantity: 1,
      unitPriceCents: 5_000,
      interval: "monthly",
      intervalCount: 1,
      // Overdue by a month, so nothing but the kind can be what stops it.
      nextRunAt: new Date("2026-03-01"),
      status: "active",
    })
    .returning();
  if (!subscription) throw new Error("could not create the subscription");

  const result = await runRecurringInvoices(new Date("2026-04-02"), {
    organizationId: orgId,
  });

  // Not billed, and not skipped either: it was never a candidate.
  expect(result.skipped.some((x) => x.profileId === subscription.id)).toBe(
    false,
  );
  const claimed = await db
    .select()
    .from(schema.recurringPeriods)
    .where(eq(schema.recurringPeriods.profileId, subscription.id));
  expect(claimed).toHaveLength(0);

  // And untouched, so the module's own run still finds it due.
  const [after] = await db
    .select()
    .from(schema.recurringProfiles)
    .where(eq(schema.recurringProfiles.id, subscription.id));
  expect(after?.nextRunAt.toISOString().slice(0, 10)).toBe("2026-03-01");
  expect(after?.generatedCount).toBe(0);
  expect(after?.active).toBe(true);
});

/**
 * The same period cannot be billed twice, whatever happens between runs.
 *
 * `nextRunAt` is a schedule and cannot answer this: a run that raised the
 * invoice and then died before writing it back still says the period is due.
 * `recurring_periods` answers it, because `UNIQUE (profile_id, period_start)`
 * means the second attempt loses in the database rather than in code.
 *
 * Simulated the way it actually goes wrong — the invoice exists, and the
 * profile was never advanced — rather than by calling the job twice, which the
 * advanced `nextRunAt` would have stopped on its own and proved nothing.
 */
test("a period already billed is not billed again when the schedule says it is due", async () => {
  const subscription = await scheduled({ nextRunAt: new Date("2026-06-01") });

  const first = await runRecurringInvoices(new Date("2026-06-02"), {
    organizationId: orgId,
  });
  expect(first.issued).toBeGreaterThan(0);

  const billed = await db
    .select()
    .from(schema.invoices)
    .where(eq(schema.invoices.organizationId, orgId));
  const countAfterFirst = billed.length;

  // The crash: the invoice is out, the schedule never moved.
  await db
    .update(schema.recurringProfiles)
    .set({ nextRunAt: new Date("2026-06-01"), billedThroughAt: null })
    .where(eq(schema.recurringProfiles.id, subscription.id));

  const second = await runRecurringInvoices(new Date("2026-06-02"), {
    organizationId: orgId,
  });
  expect(
    second.skipped.some(
      (s) =>
        s.profileId === subscription.id &&
        s.reason === "this period is already billed",
    ),
  ).toBe(true);

  const after = await db
    .select()
    .from(schema.invoices)
    .where(eq(schema.invoices.organizationId, orgId));
  expect(after.length).toBe(countAfterFirst);

  /*
   * And the schedule moves on. It stayed on the billed day, so every later
   * run skipped it here and it never raised another invoice: July comes due
   * and is billed.
   */
  const [moved] = await db
    .select()
    .from(schema.recurringProfiles)
    .where(eq(schema.recurringProfiles.id, subscription.id));
  expect(moved?.nextRunAt.toISOString().slice(0, 10)).toBe("2026-07-01");
  expect(moved?.active).toBe(true);
  expect(moved?.generatedCount).toBe(1);
  const july = await runRecurringInvoices(new Date("2026-07-02"), {
    organizationId: orgId,
  });
  expect(july.skipped.some((s) => s.profileId === subscription.id)).toBe(false);
  const [billedJuly] = await db
    .select()
    .from(schema.recurringProfiles)
    .where(eq(schema.recurringProfiles.id, subscription.id));
  expect(billedJuly?.generatedCount).toBe(2);
});

/**
 * A claim with no invoice on it is finished, not refused.
 *
 * A run that dies between claiming the period and raising the invoice leaves
 * the claim behind. Refusing it would be a subscription that silently stops
 * billing and never says why — much worse than the double invoice the claim
 * exists to prevent, and the failure nobody notices for a quarter.
 */
test("a period claimed but never invoiced is taken over by the next run", async () => {
  const subscription = await scheduled({ nextRunAt: new Date("2026-07-01") });

  // Exactly what a crash between the two statements leaves behind.
  await db.insert(schema.recurringPeriods).values({
    organizationId: orgId,
    profileId: subscription.id,
    periodStart: new Date("2026-07-01"),
    periodEnd: new Date("2026-08-01"),
    // Long enough ago to be a run that died, not one still raising it.
    createdAt: new Date(Date.now() - 60 * 60_000),
  });

  const result = await runRecurringInvoices(new Date("2026-07-02"), {
    organizationId: orgId,
  });
  expect(result.skipped.some((s) => s.profileId === subscription.id)).toBe(
    false,
  );
  expect(result.issued).toBeGreaterThan(0);

  const [period] = await db
    .select()
    .from(schema.recurringPeriods)
    .where(
      and(
        eq(schema.recurringPeriods.profileId, subscription.id),
        eq(schema.recurringPeriods.periodStart, new Date("2026-07-01")),
      ),
    );
  // Taken over rather than duplicated: one row, now carrying its invoice.
  expect(period?.invoiceId).toBeTruthy();
});

/** What has been billed is recorded, separately from when we next intend to act. */
test("billing a period writes the date it is billed through", async () => {
  const subscription = await scheduled({ nextRunAt: new Date("2026-09-01") });

  await runRecurringInvoices(new Date("2026-09-02"), { organizationId: orgId });

  const [after] = await db
    .select()
    .from(schema.recurringProfiles)
    .where(eq(schema.recurringProfiles.id, subscription.id));
  expect(after?.billedThroughAt?.toISOString().slice(0, 10)).toBe("2026-10-01");
  // The same date the schedule moved to, on a healthy run. They are two facts
  // that agree here and come apart when something goes wrong, which is the
  // whole reason for keeping both.
  expect(after?.nextRunAt.toISOString().slice(0, 10)).toBe("2026-10-01");
});

test("a profile carrying a foreign contact id raises the invoice and mails nobody", async () => {
  /*
   * The write path now refuses a foreign contact, but a profile created
   * before it did can still carry one, and there is no backfill. The nightly
   * job must not mail that stranger: the invoice is still raised — the money
   * is real — and delivery finds no customer to send to.
   */
  const [stranger] = await db
    .insert(schema.contacts)
    .values({
      organizationId: intruderTarget,
      name: "Somebody Else's Customer",
      email: `stranger-${suffix}@example.test`,
    })
    .returning();
  if (!stranger) throw new Error("could not create the foreign contact");

  const outbox: { to: string }[] = [];
  await db.insert(schema.recurringProfiles).values({
    organizationId: orgId,
    contactId: stranger.id,
    interval: "monthly",
    nextRunAt: yesterday(),
    autoSend: true,
    templateJson: {
      lines: [
        {
          description: "Poisoned profile",
          quantity: 1,
          unitPrice: 4_242,
          taxRateBp: 0,
        },
      ],
    },
  });

  await runRecurringInvoices(new Date(), {
    mailer: {
      send: async (m) => {
        outbox.push({ to: m.to });
      },
    },
  });

  const [raised] = await db
    .select()
    .from(schema.invoices)
    .where(eq(schema.invoices.totalCents, 4_242));
  expect(raised?.status).toBe("open");
  expect(outbox.some((m) => m.to === stranger.email)).toBe(false);

  if (raised) {
    await db
      .delete(schema.invoiceLines)
      .where(eq(schema.invoiceLines.invoiceId, raised.id));
    await db.delete(schema.invoices).where(eq(schema.invoices.id, raised.id));
  }
  await db.delete(schema.contacts).where(eq(schema.contacts.id, stranger.id));
});

/**
 * The two paths the currency fix never reached.
 *
 * It was found on a subscription — since moved out to the subscriptions
 * module along with every other plan-billed thing — and the two ways a
 * profile still bills here had it too.
 *
 * An **inline** profile never wrote the currency onto the invoice at all, so
 * the document said USD while its rate, and therefore the ledger, was the
 * profile's foreign one: a customer sent a bill in the wrong currency and a
 * conversion applied to a figure nobody said needed converting.
 *
 * A **template** profile left `rateMicro` at the column default of 1:1, which
 * `copyInvoice` has never set. The rate the run had already looked up and
 * refused to guess at was thrown away, and a euro invoice went into the books
 * at face value — the same failure, one branch over, every month, quietly.
 */
test("a foreign recurring invoice carries its currency and its rate, whichever way it is billed", async () => {
  const day = new Date();
  day.setDate(day.getDate() - 2);
  await db.insert(schema.exchangeRates).values({
    organizationId: orgId,
    code: "GBP",
    rateMicro: 1_400_000,
    asOf: day,
  });

  // Inline lines: the profile says GBP and nothing else does.
  await db.insert(schema.recurringProfiles).values({
    organizationId: orgId,
    contactId,
    interval: "monthly",
    nextRunAt: yesterday(),
    currency: "GBP",
    templateJson: {
      lines: [
        {
          description: "Sterling retainer",
          quantity: 1,
          unitPrice: 10_000,
          taxRateBp: 0,
        },
      ],
    },
  });

  // A template invoice raised in GBP, copied by its own profile.
  const [template] = await db
    .insert(schema.invoices)
    .values({
      organizationId: orgId,
      contactId,
      number: `TPL-${crypto.randomUUID().slice(0, 6)}`,
      status: "draft",
      currency: "GBP",
      subtotalCents: 30_000,
      taxCents: 0,
      totalCents: 30_000,
    })
    .returning();
  if (!template) throw new Error("could not create the template");
  await db.insert(schema.invoiceLines).values({
    invoiceId: template.id,
    description: "Sterling template",
    quantity: 1,
    unitPriceCents: 30_000,
  });
  await db.insert(schema.recurringProfiles).values({
    organizationId: orgId,
    contactId,
    interval: "monthly",
    nextRunAt: yesterday(),
    currency: "GBP",
    templateInvoiceId: template.id,
  });

  await runRecurringInvoices(new Date(), { organizationId: orgId });

  const raised = (
    await db
      .select()
      .from(schema.invoices)
      .where(eq(schema.invoices.organizationId, orgId))
  ).filter((row) => row.id !== template.id && row.currency === "GBP");

  const inline = raised.find((row) => row.totalCents === 10_000);
  const copied = raised.find((row) => row.totalCents === 30_000);
  if (!inline) throw new Error("the inline profile raised no GBP invoice");
  if (!copied) throw new Error("the template profile raised no GBP invoice");

  expect(inline.rateMicro).toBe(1_400_000);
  expect(copied.rateMicro).toBe(1_400_000);

  // And the books hold what they are worth here: 100.00 and 300.00 at 1.40.
  for (const [invoice, expected] of [
    [inline, 14_000],
    [copied, 42_000],
  ] as const) {
    const lines = await db
      .select({
        debitCents: schema.journalLines.debitCents,
        creditCents: schema.journalLines.creditCents,
      })
      .from(schema.journalLines)
      .innerJoin(
        schema.journalEntries,
        eq(schema.journalEntries.id, schema.journalLines.entryId),
      )
      .where(eq(schema.journalEntries.source, `invoice:${invoice.id}`));
    const debits = lines.reduce((sum, l) => sum + l.debitCents, 0);
    expect(debits).toBe(expected);
    expect(lines.reduce((sum, l) => sum + l.creditCents, 0)).toBe(debits);
  }
});

/**
 * A rate it cannot find leaves nothing behind.
 *
 * The template branch used to copy the invoice first and look the rate up
 * afterwards, so a currency the business had never priced produced an *open*
 * invoice at 1:1 with no entry in the ledger against it, and then skipped the
 * profile. A document the customer can be sent, for the wrong amount, that
 * the books have never heard of — the same unattended monthly defect the
 * post-hoc stamp was meant to fix, in a second form. `copyInvoice` refuses
 * before it writes anything now.
 */
test("a template in an unpriced currency raises nothing at all", async () => {
  const [template] = await db
    .insert(schema.invoices)
    .values({
      organizationId: orgId,
      contactId,
      number: `TPL-JPY-${suffix}`,
      status: "draft",
      currency: "JPY",
      subtotalCents: 77_000,
      taxCents: 0,
      totalCents: 77_000,
    })
    .returning();
  if (!template) throw new Error("could not create the template");

  const [profile] = await db
    .insert(schema.recurringProfiles)
    .values({
      organizationId: orgId,
      contactId,
      interval: "monthly",
      nextRunAt: yesterday(),
      templateInvoiceId: template.id,
    })
    .returning();
  if (!profile) throw new Error("could not create the profile");

  const result = await runRecurringInvoices(new Date(), {
    organizationId: orgId,
  });

  expect(
    result.skipped.some(
      (s) => s.profileId === profile.id && s.reason.includes("JPY"),
    ),
  ).toBe(true);

  // Nothing written: no copy, and the template is still the only JPY document.
  const yen = (
    await db
      .select()
      .from(schema.invoices)
      .where(eq(schema.invoices.organizationId, orgId))
  ).filter((row) => row.currency === "JPY");
  expect(yen.map((row) => row.id)).toEqual([template.id]);

  // And it is still due, so a rate recorded tomorrow bills it tomorrow.
  const [after] = await db
    .select({ nextRunAt: schema.recurringProfiles.nextRunAt })
    .from(schema.recurringProfiles)
    .where(eq(schema.recurringProfiles.id, profile.id));
  expect(after?.nextRunAt.getTime()).toBe(profile.nextRunAt.getTime());

  await db
    .delete(schema.recurringProfiles)
    .where(eq(schema.recurringProfiles.id, profile.id));
});

/**
 * A business that does not keep its books in dollars can still bill.
 *
 * The create route never wrote a currency onto the profile, so every schedule
 * made on the screen carried the column default of USD. The run then read a
 * rate for *that* before doing anything — and a Canadian or British business,
 * whose base is not USD and which has no reason to have priced one, had every
 * schedule refused, every run, for ever, over a currency none of its invoices
 * were in. One line in a log nobody reads, and a retainer that simply stops
 * being billed.
 *
 * A profile that copies a template bills in whatever the template is raised
 * in, so the profile's own currency is not the question to ask.
 */
test("a business whose books are not in dollars still bills its schedules", async () => {
  await db
    .update(schema.organizations)
    .set({ baseCurrency: "CAD" })
    .where(eq(schema.organizations.id, orgId));

  try {
    const [template] = await db
      .insert(schema.invoices)
      .values({
        organizationId: orgId,
        contactId,
        number: `TPL-CAD-${suffix}`,
        status: "draft",
        currency: "CAD",
        subtotalCents: 51_000,
        taxCents: 0,
        totalCents: 51_000,
      })
      .returning();
    if (!template) throw new Error("could not create the template");
    await db.insert(schema.invoiceLines).values({
      invoiceId: template.id,
      description: "Monthly retainer",
      quantity: 1,
      unitPriceCents: 51_000,
    });

    // Exactly what the screen creates: no currency named anywhere, so the
    // profile carries the column default of USD.
    const [profile] = await db
      .insert(schema.recurringProfiles)
      .values({
        organizationId: orgId,
        contactId,
        interval: "monthly",
        nextRunAt: yesterday(),
        templateInvoiceId: template.id,
      })
      .returning();
    if (!profile) throw new Error("could not create the profile");
    expect(profile.currency).toBe("USD");

    const result = await runRecurringInvoices(new Date(), {
      organizationId: orgId,
    });
    expect(result.skipped.filter((s) => s.profileId === profile.id)).toEqual(
      [],
    );

    const raised = (
      await db
        .select()
        .from(schema.invoices)
        .where(eq(schema.invoices.organizationId, orgId))
    ).filter((row) => row.id !== template.id && row.currency === "CAD");
    expect(raised).toHaveLength(1);
    // The business's own currency, so one Canadian dollar is one of its own.
    expect(raised[0]?.rateMicro).toBe(1_000_000);
    expect(raised[0]?.totalCents).toBe(51_000);

    await db
      .delete(schema.recurringProfiles)
      .where(eq(schema.recurringProfiles.id, profile.id));
  } finally {
    await db
      .update(schema.organizations)
      .set({ baseCurrency: "USD" })
      .where(eq(schema.organizations.id, orgId));
  }
});

/**
 * A month closed while the unattended run was in it.
 *
 * The job wrote the invoice, committed, and only then posted — and posting
 * refuses a date inside a closed period. So the customer was billed and the
 * business's books never heard about it: an `open` invoice on every aging
 * report for ever, owed by somebody, with no receivable behind it and nothing
 * anywhere saying why. Nobody is watching this job; that is the point of it.
 *
 * Neither half survives now. The document and its entry are one commit.
 */
test("a closed period leaves neither an orphan invoice nor an orphan entry", async () => {
  const [profile] = await db
    .insert(schema.recurringProfiles)
    .values({
      organizationId: orgId,
      contactId,
      interval: "monthly",
      nextRunAt: yesterday(),
      templateJson: {
        lines: [
          {
            description: "Retainer for a closed month",
            quantity: 1,
            unitPrice: 30_000,
            taxRateBp: 0,
          },
        ],
      },
    })
    .returning();
  if (!profile) throw new Error("could not create the profile");

  const invoicesBefore = await db
    .select({ id: schema.invoices.id })
    .from(schema.invoices)
    .where(eq(schema.invoices.organizationId, orgId));
  const entriesBefore = await db
    .select({ id: schema.journalEntries.id })
    .from(schema.journalEntries)
    .where(eq(schema.journalEntries.organizationId, orgId));

  // The books shut today, which is the date this run would post on.
  await db
    .insert(schema.ledgerSettings)
    .values({ organizationId: orgId, closedThrough: new Date() })
    .onConflictDoUpdate({
      target: schema.ledgerSettings.organizationId,
      set: { closedThrough: new Date() },
    });

  try {
    const result = await runRecurringInvoices(new Date(), {
      organizationId: orgId,
    });
    const skipped = result.skipped.find((s) => s.profileId === profile.id);
    expect(skipped?.reason).toContain("closed");

    // Not billed, and not in the books. Either one alone is the bug.
    const invoicesAfter = await db
      .select({ id: schema.invoices.id })
      .from(schema.invoices)
      .where(eq(schema.invoices.organizationId, orgId));
    expect(invoicesAfter).toHaveLength(invoicesBefore.length);

    const entriesAfter = await db
      .select({ id: schema.journalEntries.id })
      .from(schema.journalEntries)
      .where(eq(schema.journalEntries.organizationId, orgId));
    expect(entriesAfter).toHaveLength(entriesBefore.length);

    // And the schedule did not move on, so the month is billed once the books
    // are open again rather than silently never.
    const [still] = await db
      .select()
      .from(schema.recurringProfiles)
      .where(eq(schema.recurringProfiles.id, profile.id));
    expect(still?.nextRunAt.getTime()).toBe(profile.nextRunAt.getTime());
    expect(still?.generatedCount ?? 0).toBe(0);
  } finally {
    await db
      .update(schema.ledgerSettings)
      .set({ closedThrough: null })
      .where(eq(schema.ledgerSettings.organizationId, orgId));
    await db
      .delete(schema.recurringProfiles)
      .where(eq(schema.recurringProfiles.id, profile.id));
    await db
      .delete(schema.recurringPeriods)
      .where(eq(schema.recurringPeriods.profileId, profile.id));
  }
});

/**
 * A retainer priced the way the UK and the EU price things.
 *
 * The amounts on an inline template are what somebody typed, and whether the
 * tax is already inside them is the business's setting — read when a document
 * is made and frozen onto it. This path read neither, so £1,200 a month
 * including VAT was billed as £1,440, every month, and the document agreed with
 * itself because its own copy of the flag said net too. The least-watched
 * invoices a business has, which makes it the worst place for it.
 *
 * The template-invoice path never had this: a copy carries the template's own
 * answer, which is why only one of the two was wrong.
 */
test("a gross-quoting business bills the retainer it quoted", async () => {
  await db
    .insert(schema.invoicingSettings)
    .values({ organizationId: orgId, pricesIncludeTax: true })
    .onConflictDoUpdate({
      target: schema.invoicingSettings.organizationId,
      set: { pricesIncludeTax: true },
    });

  const [profile] = await db
    .insert(schema.recurringProfiles)
    .values({
      organizationId: orgId,
      contactId,
      interval: "monthly",
      nextRunAt: yesterday(),
      templateJson: {
        lines: [
          {
            description: "Maintenance retainer, VAT inside",
            quantity: 1,
            unitPrice: 120_000,
            taxRatePpm: 200_000,
          },
        ],
      },
    })
    .returning();
  if (!profile) throw new Error("no profile");

  try {
    await runRecurringInvoices(new Date(), { organizationId: orgId });

    const [invoice] = await db
      .select()
      .from(schema.invoices)
      .where(eq(schema.invoices.organizationId, orgId))
      .orderBy(desc(schema.invoices.createdAt))
      .limit(1);

    // £1,200 is what the customer pays, and £200 of it is the VAT.
    expect(invoice?.totalCents).toBe(120_000);
    expect(invoice?.taxCents).toBe(20_000);
    expect(invoice?.subtotalCents).toBe(100_000);
    // And the document says which convention it was made under, because every
    // later reading of it asks the document rather than the setting.
    expect(invoice?.pricesIncludeTax).toBe(true);
  } finally {
    await db
      .update(schema.invoicingSettings)
      .set({ pricesIncludeTax: false })
      .where(eq(schema.invoicingSettings.organizationId, orgId));
    await db
      .delete(schema.recurringPeriods)
      .where(eq(schema.recurringPeriods.profileId, profile.id));
    await db
      .delete(schema.recurringProfiles)
      .where(eq(schema.recurringProfiles.id, profile.id));
  }
});

/**
 * A schedule names a day, and the sweep compared it with an instant.
 *
 * This file already knows the shape — `dayIn(now, timezoneFor(orgId))` decides
 * the issue date, with a comment about documents dated tomorrow and revenue
 * booked into a month the business had not traded in yet. The *selection* kept
 * `lte(nextRunAt, now)`, so the same fault came back through the other half:
 * a profile is picked up the moment it is midnight in Greenwich, which for a
 * business in Denver is the evening before.
 *
 * The visible result is an invoice dated the 31st for a schedule that says the
 * 1st — and at a month end that is revenue in the wrong month, which is the
 * exact sentence the comment above the issue date was written to prevent.
 */
test("a schedule set for the 1st does not bill on the 31st in Denver", async () => {
  /*
   * Its own business, because every other test here leaves profiles in the
   * shared one dated 1 March 2026 — long past, so a run in November bills them
   * and `issued` counts somebody else's work. The first version of this test
   * failed for that reason while the behaviour it describes was already fixed.
   */
  const denver = `denver-${crypto.randomUUID().slice(0, 8)}`;
  await makeOrganization(denver);
  await db
    .update(schema.organizations)
    .set({ timezone: "America/Denver" })
    .where(eq(schema.organizations.id, denver));
  const [client] = await db
    .insert(schema.contacts)
    .values({ organizationId: denver, name: "Mountain Time", kind: "customer" })
    .returning();
  if (!client) throw new Error("could not create the Denver contact");

  /*
   * Cleared whatever happens below, not only when the assertions pass.
   *
   * The first run of this test failed and left its business behind, and the
   * leftovers guard caught it — which is the guard working, and still a minute
   * spent on a row that should never have survived. A test that makes a
   * business cleans it up in a `finally`.
   */
  try {
    await scheduled({
      organizationId: denver,
      contactId: client.id,
      nextRunAt: dayFrom("2026-11-01"),
    });

    // The nightly job, at its own hour. 02:00 UTC on the 1st is 19:00 on the
    // 31st in Denver, which is the whole of the bug.
    const early = await runRecurringInvoices(new Date("2026-11-01T02:00:00Z"), {
      organizationId: denver,
    });
    expect(
      early.issued,
      "billed on the evening of 31 October for a schedule that says 1 November",
    ).toBe(0);

    // And on the day itself it bills, the half that must keep working.
    const onTheDay = await runRecurringInvoices(
      new Date("2026-11-02T02:00:00Z"),
      { organizationId: denver },
    );
    expect(onTheDay.issued).toBe(1);
  } finally {
    await dropOrganization(denver);
  }
});

/**
 * Ten runs at once bill a period once.
 *
 * The claim is unique, but a claim with no invoice on it was "ours to
 * finish" — which is also what it looks like while the run that made it is
 * still raising the invoice. Every run after the first took it over.
 */
test("ten runs at once bill the period once", async () => {
  const profile = await scheduled({ nextRunAt: new Date("2026-10-01") });
  // Only this one is due, so the count below is about it alone.
  await db
    .update(schema.recurringProfiles)
    .set({ active: false })
    .where(
      and(
        eq(schema.recurringProfiles.organizationId, orgId),
        ne(schema.recurringProfiles.id, profile.id),
      ),
    );
  const count = async () =>
    (
      await db
        .select({ id: schema.invoices.id })
        .from(schema.invoices)
        .where(eq(schema.invoices.organizationId, orgId))
    ).length;
  const before = await count();

  await Promise.all(
    Array.from({ length: 10 }, () =>
      runRecurringInvoices(new Date("2026-10-02"), { organizationId: orgId }),
    ),
  );

  expect((await count()) - before).toBe(1);
}, 30_000);
