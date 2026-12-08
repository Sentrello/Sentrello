import { afterAll, beforeAll, expect, test } from "bun:test";
import { auth } from "@sentrello/auth";
import { signUpAsOwner } from "@sentrello/auth/testing";
import { db, eq, schema } from "@sentrello/db";
import { dropOrganization, makeOrganization } from "@sentrello/db/testing";
import { createModuleApp, registerForTest } from "@sentrello/module-sdk";
import proAccounting from "./index";
import {
  parseDate,
  runRecurringInvoices,
  validateProfile,
} from "./recurring-invoices";

/**
 * The screens' half of recurring invoicing: what a schedule will and will not
 * accept, and the four routes that manage profiles. The engine that raises the
 * invoices has its own file of tests beside this one.
 */

const suffix = crypto.randomUUID().slice(0, 8);
const app = registerForTest(proAccounting);

let orgId: string;
let contactId: string;
let headers: Headers;

beforeAll(async () => {
  const signUp = await signUpAsOwner({
    email: `recurring-invoices-${suffix}@example.test`,
    password: "correct-horse-battery-staple",
    name: "Owner",
  });
  const cookie = signUp.headers.get("set-cookie");
  if (!cookie) throw new Error("sign-up returned no session cookie");
  headers = new Headers({ cookie, "content-type": "application/json" });

  const org = await auth.api.createOrganization({
    body: {
      name: `Recurring invoices ${suffix}`,
      slug: `recurring-invoices-${suffix}`,
    },
    headers,
  });
  if (!org) throw new Error("could not create organization");
  orgId = org.id;
  await auth.api.setActiveOrganization({
    body: { organizationId: orgId },
    headers,
  });

  const [contact] = await db
    .insert(schema.contacts)
    .values({ organizationId: orgId, name: "Monthly Client", kind: "customer" })
    .returning();
  if (!contact) throw new Error("could not create the test contact");
  contactId = contact.id;
});

/**
 * The foreign organizations these tests plant, so they can be taken away.
 *
 * `makeOrganization` without a matching drop strands a row per run, and
 * the `leftovers` gate is right to fail on it. Deleting the organization
 * is now all that is needed — the cascade added on 2026-09-27 takes
 * whatever was planted under it.
 */
const planted: string[] = [];
async function anotherBusiness(
  id: string = crypto.randomUUID(),
): Promise<string> {
  planted.push(id);
  return makeOrganization(id);
}

afterAll(async () => {
  for (const table of [
    schema.recurringProfiles,
    schema.invoices,
    schema.contacts,
  ]) {
    await db.delete(table).where(eq(table.organizationId, orgId));
  }
  await db.delete(schema.member).where(eq(schema.member.organizationId, orgId));
  await db
    .delete(schema.organizations)
    .where(eq(schema.organizations.id, orgId));

  // The planted organizations, and by cascade everything under them.
  if (planted.length) await dropOrganization(...planted);
});

/**
 * A schedule bills a customer unattended, so what it will not accept matters
 * more than what it will. Each of these produced either a profile that never
 * fired or one that fired for ever.
 */

test("a schedule needs an interval it actually knows", () => {
  expect(
    validateProfile({ interval: "fortnightly", nextRunAt: "2026-09-01" }),
  ).toHaveProperty("error");
  expect(
    validateProfile({ interval: "weekly", nextRunAt: "2026-09-01" }).error,
  ).toBeUndefined();
});

test("a schedule needs a date it can start on", () => {
  expect(validateProfile({ interval: "monthly" }).error).toBeTruthy();
  // Not an Invalid Date silently stored as null and never run.
  expect(
    validateProfile({ interval: "monthly", nextRunAt: "the first" }).error,
  ).toBeTruthy();
});

test("a schedule cannot end before it starts", () => {
  const checked = validateProfile({
    interval: "monthly",
    nextRunAt: "2026-09-01",
    endsOn: "2026-08-01",
  });
  expect(checked.error).toBeTruthy();
});

test("an end date that cannot be read is refused, not taken as never", () => {
  // `["500"]` read as no end, and a schedule meant to stop billed for ever.
  for (const endsOn of [["500"], {}, "the thirty-first"]) {
    expect(
      validateProfile({ interval: "monthly", nextRunAt: "2026-09-01", endsOn })
        .error,
    ).toBeTruthy();
  }
  // Left out or cleared is still no end.
  for (const endsOn of [undefined, null, ""]) {
    expect(
      validateProfile({ interval: "monthly", nextRunAt: "2026-09-01", endsOn })
        .error,
    ).toBeUndefined();
  }
});

test("every zero months is not a schedule", () => {
  // Stored as 0 it would re-issue on every run against the same customer,
  // because the next run never moves.
  const checked = validateProfile({
    interval: "monthly",
    nextRunAt: "2026-09-01",
    intervalCount: 0,
  });
  expect(checked.intervalCount).toBe(1);
});

test("an interval count that is not a whole number is refused, not taken as one", () => {
  for (const intervalCount of [2.7, "three", [3], {}]) {
    expect(() =>
      validateProfile({
        interval: "monthly",
        nextRunAt: "2026-09-01",
        intervalCount,
      }),
    ).toThrow(/intervalCount/);
  }
  expect(
    validateProfile({
      interval: "monthly",
      nextRunAt: "2026-09-01",
      intervalCount: "3",
    }).intervalCount,
  ).toBe(3);
});

test("a date is either real or nothing", () => {
  expect(parseDate("2026-09-01")?.toISOString()).toBe(
    "2026-09-01T00:00:00.000Z",
  );
  expect(parseDate("")).toBeNull();
  expect(parseDate("nonsense")).toBeNull();
  expect(parseDate(undefined)).toBeNull();
});

test("a schedule can be set up, paused and deleted", async () => {
  // The template draft, inserted directly: creating an invoice over HTTP is
  // the money module's route, which is not in this bundle, and not what this
  // test is about.
  const [invoice] = await db
    .insert(schema.invoices)
    .values({
      organizationId: orgId,
      contactId,
      number: `TPL-${suffix}`,
      status: "draft",
      subtotalCents: 30_000,
      taxCents: 0,
      totalCents: 30_000,
    })
    .returning();
  if (!invoice) throw new Error("could not create the template invoice");

  const res = await app.request("http://localhost/api/invoicing/recurring", {
    method: "POST",
    headers,
    body: JSON.stringify({
      templateInvoiceId: invoice.id,
      interval: "monthly",
      intervalCount: 3,
      nextRunAt: "2026-09-01",
      autoSend: true,
    }),
  });
  expect(res.status).toBe(201);
  const { profile } = (await res.json()) as {
    profile: { id: string; contactId: string; intervalCount: number };
  };
  // The customer comes from the invoice rather than being asked for twice.
  expect(profile.contactId).toBe(contactId);
  expect(profile.intervalCount).toBe(3);

  const listed = await app.request("http://localhost/api/invoicing/recurring", {
    headers,
  });
  const { profiles } = (await listed.json()) as {
    profiles: {
      id: string;
      templateNumber: string | null;
      contactName: string | null;
    }[];
  };
  const mine = profiles.find((p) => p.id === profile.id);
  expect(mine?.templateNumber).toBeTruthy();
  // The customer's name comes with the row. The screen used to fetch every
  // contact and match on the id, which is a list capped at a thousand: past
  // that, the column saying who is billed showed a dash.
  expect(mine?.contactName).toBe("Monthly Client");

  // An end date, then nonsense in its place: refused, and the end kept.
  const ended = await app.request(
    `http://localhost/api/invoicing/recurring/${profile.id}`,
    {
      method: "PATCH",
      headers,
      body: JSON.stringify({ endsOn: "2030-01-31" }),
    },
  );
  expect(ended.status).toBe(200);
  for (const body of [
    { endsOn: ["500"] },
    { endsOn: {} },
    { nextRunAt: ["500"], active: true },
  ]) {
    const refused = await app.request(
      `http://localhost/api/invoicing/recurring/${profile.id}`,
      { method: "PATCH", headers, body: JSON.stringify(body) },
    );
    expect(refused.status).toBe(400);
  }

  const paused = await app.request(
    `http://localhost/api/invoicing/recurring/${profile.id}`,
    { method: "PATCH", headers, body: JSON.stringify({ active: false }) },
  );
  expect(paused.status).toBe(200);
  const after = (
    (await paused.json()) as { profile: { active: boolean; endsOn: string } }
  ).profile;
  expect(after.active).toBe(false);
  expect(after.endsOn).toBe("2030-01-31T00:00:00.000Z");

  const deleted = await app.request(
    `http://localhost/api/invoicing/recurring/${profile.id}`,
    { method: "DELETE", headers },
  );
  expect(deleted.status).toBe(200);
});

test("a name or a count of the wrong type is refused, and what was stored stays", async () => {
  const res = await app.request("http://localhost/api/invoicing/recurring", {
    method: "POST",
    headers,
    body: JSON.stringify({
      contactId,
      name: "Quarterly retainer",
      interval: "monthly",
      intervalCount: 3,
      nextRunAt: "2026-09-01",
    }),
  });
  expect(res.status).toBe(201);
  const { profile } = (await res.json()) as { profile: { id: string } };

  for (const body of [
    { name: {} },
    { name: ["Monthly"] },
    { name: 5 },
    { intervalCount: "three" },
    { intervalCount: [6] },
    { intervalCount: {} },
    { name: {}, autoSend: true },
    { intervalCount: "three", autoSend: true },
  ]) {
    const refused = await app.request(
      `http://localhost/api/invoicing/recurring/${profile.id}`,
      { method: "PATCH", headers, body: JSON.stringify(body) },
    );
    expect(refused.status).toBe(400);
    const { error } = (await refused.json()) as { error: string };
    expect(error).toContain(Object.keys(body)[0] as string);
  }

  const [stored] = await db
    .select()
    .from(schema.recurringProfiles)
    .where(eq(schema.recurringProfiles.id, profile.id));
  expect(stored?.name).toBe("Quarterly retainer");
  expect(stored?.intervalCount).toBe(3);
  expect(stored?.autoSend).toBe(false);

  const renamed = await app.request(
    `http://localhost/api/invoicing/recurring/${profile.id}`,
    {
      method: "PATCH",
      headers,
      body: JSON.stringify({ name: "Retainer", intervalCount: "2" }),
    },
  );
  expect(renamed.status).toBe(200);
  const after = (
    (await renamed.json()) as {
      profile: { name: string; intervalCount: number };
    }
  ).profile;
  expect(after.name).toBe("Retainer");
  expect(after.intervalCount).toBe(2);
});

test("a schedule cannot be pointed at another business's invoice", async () => {
  // Without the check it would copy their prices, their notes and their lines
  // into a document billed under this business's number.
  // A real organization: every business table has a foreign key to
  // `organizations` since 2026-09-27, so a foreign id that owns nothing
  // cannot own a row either — and the point of these tests is that it owns
  // one this instance must not see.
  const otherOrg = await anotherBusiness();
  const [theirs] = await db
    .insert(schema.invoices)
    .values({
      organizationId: otherOrg,
      number: "THEIRS-1",
      status: "draft",
      subtotalCents: 1_000,
      taxCents: 0,
      totalCents: 1_000,
    })
    .returning();

  const res = await app.request("http://localhost/api/invoicing/recurring", {
    method: "POST",
    headers,
    body: JSON.stringify({
      templateInvoiceId: theirs?.id,
      interval: "monthly",
      nextRunAt: "2026-09-01",
    }),
  });
  expect(res.status).toBe(404);

  const rows = await db
    .select()
    .from(schema.recurringProfiles)
    .where(eq(schema.recurringProfiles.templateInvoiceId, theirs?.id ?? ""));
  expect(rows).toHaveLength(0);

  await db
    .delete(schema.invoices)
    .where(eq(schema.invoices.id, theirs?.id ?? ""));
});

test("a schedule cannot bill another business's customer", async () => {
  // The template invoice was always checked; a contact named directly in the
  // body was not, and a schedule pointed at a stranger would raise invoices
  // for them — and auto-send would mail them.
  const [stranger] = await db
    .insert(schema.contacts)
    .values({
      organizationId: await anotherBusiness(),
      name: "Not our customer",
      kind: "customer",
    })
    .returning();

  const res = await app.request("http://localhost/api/invoicing/recurring", {
    method: "POST",
    headers,
    body: JSON.stringify({
      contactId: stranger?.id,
      interval: "monthly",
      nextRunAt: "2026-09-01",
    }),
  });
  expect(res.status).toBe(404);

  const rows = await db
    .select()
    .from(schema.recurringProfiles)
    .where(eq(schema.recurringProfiles.contactId, stranger?.id ?? ""));
  expect(rows).toHaveLength(0);

  await db
    .delete(schema.contacts)
    .where(eq(schema.contacts.id, stranger?.id ?? ""));
});

test("somebody else's schedule cannot be changed or deleted", async () => {
  const [theirs] = await db
    .insert(schema.recurringProfiles)
    .values({
      organizationId: await anotherBusiness(),
      contactId: crypto.randomUUID(),
      interval: "monthly",
      nextRunAt: new Date(),
    })
    .returning();

  const patched = await app.request(
    `http://localhost/api/invoicing/recurring/${theirs?.id}`,
    { method: "PATCH", headers, body: JSON.stringify({ active: false }) },
  );
  expect(patched.status).toBe(404);

  const deleted = await app.request(
    `http://localhost/api/invoicing/recurring/${theirs?.id}`,
    { method: "DELETE", headers },
  );
  expect(deleted.status).toBe(404);

  const [still] = await db
    .select()
    .from(schema.recurringProfiles)
    .where(eq(schema.recurringProfiles.id, theirs?.id ?? ""));
  expect(still?.active).toBe(true);

  await db
    .delete(schema.recurringProfiles)
    .where(eq(schema.recurringProfiles.id, theirs?.id ?? ""));
});

/**
 * The job keeps its name and its hour across the move.
 *
 * The loader prefixes the module id, so the schedule the host keeps is
 * `pro-accounting:recurring-invoices`; the orphaned-schedule sweep at boot
 * retires the old un-prefixed `recurring-invoices`, which nothing works any
 * more.
 */
test("the nightly job is registered at its old hour", async () => {
  const jobs: {
    name: string;
    cron?: string;
    handler: () => Promise<unknown>;
  }[] = [];
  registerForTest(proAccounting, createModuleApp(), {
    registerJob: (job) => jobs.push(job),
  });

  const job = jobs.find((j) => j.name === "recurring-invoices");
  expect(job?.cron).toBe("0 2 * * *");
});

/**
 * Resuming a paused schedule bills from now on, not the months it was off.
 *
 * Pausing left the next run where it was, so a monthly schedule paused for
 * five months and resumed still said five months ago: the nightly run then
 * billed every one of them, one a night, for months the screen had said
 * nobody would be billed.
 */
test("a resumed schedule starts again from today", async () => {
  const [invoice] = await db
    .insert(schema.invoices)
    .values({
      organizationId: orgId,
      contactId,
      number: `TPL-R-${suffix}`,
      status: "draft",
      subtotalCents: 12_000,
      taxCents: 0,
      totalCents: 12_000,
    })
    .returning();
  if (!invoice) throw new Error("could not create the template invoice");
  const now = new Date();
  const fiveMonthsAgo = new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 5, 1),
  );
  const made = await app.request("http://localhost/api/invoicing/recurring", {
    method: "POST",
    headers,
    body: JSON.stringify({
      templateInvoiceId: invoice.id,
      interval: "monthly",
      nextRunAt: fiveMonthsAgo.toISOString().slice(0, 10),
    }),
  });
  const { profile } = (await made.json()) as { profile: { id: string } };
  const patch = (body: unknown) =>
    app.request(`http://localhost/api/invoicing/recurring/${profile.id}`, {
      method: "PATCH",
      headers,
      body: JSON.stringify(body),
    });
  expect((await patch({ active: false })).status).toBe(200);
  const resumed = await patch({ active: true });
  expect(resumed.status).toBe(200);
  const { profile: after } = (await resumed.json()) as {
    profile: { nextRunAt: string };
  };
  const today = Date.UTC(
    now.getUTCFullYear(),
    now.getUTCMonth(),
    now.getUTCDate(),
  );
  const next = new Date(after.nextRunAt).getTime();
  // On or after today in any zone, and no further than one month on.
  expect(next).toBeGreaterThanOrEqual(today - 86_400_000);
  expect(next).toBeLessThanOrEqual(today + 32 * 86_400_000);
});

/**
 * A schedule cannot be set back to a day it has billed.
 *
 * The change was accepted, and the job then raised nothing: a period has one
 * invoice and that one had its own. So the next run stayed on a day in the
 * past and the schedule never billed again.
 */
test("the next run cannot be set back to a day already billed", async () => {
  const [invoice] = await db
    .insert(schema.invoices)
    .values({
      organizationId: orgId,
      contactId,
      number: `TPL-B-${suffix}`,
      status: "draft",
      subtotalCents: 12_000,
      taxCents: 0,
      totalCents: 12_000,
    })
    .returning();
  if (!invoice) throw new Error("could not create the template invoice");
  const made = await app.request("http://localhost/api/invoicing/recurring", {
    method: "POST",
    headers,
    body: JSON.stringify({
      templateInvoiceId: invoice.id,
      interval: "monthly",
      nextRunAt: "2026-03-01",
    }),
  });
  const { profile } = (await made.json()) as { profile: { id: string } };
  await runRecurringInvoices(new Date("2026-03-02T12:00:00Z"), {
    organizationId: orgId,
  });
  const patch = (body: unknown) =>
    app.request(`http://localhost/api/invoicing/recurring/${profile.id}`, {
      method: "PATCH",
      headers,
      body: JSON.stringify(body),
    });
  const back = await patch({ nextRunAt: "2026-03-01" });
  expect(back.status).toBe(409);
  expect(((await back.json()) as { error: string }).error).toContain(
    "already raised its invoice for that day",
  );
  const [kept] = await db
    .select({ nextRunAt: schema.recurringProfiles.nextRunAt })
    .from(schema.recurringProfiles)
    .where(eq(schema.recurringProfiles.id, profile.id));
  expect(kept?.nextRunAt.toISOString().slice(0, 10)).toBe("2026-04-01");
  // Any other day is its own period, and is taken.
  expect((await patch({ nextRunAt: "2026-03-15" })).status).toBe(200);
});

/**
 * The 31st stays the 31st.
 *
 * A profile keeps the day it was set for, because February clamps its next
 * run to the 28th and a run stepped from there stayed on the 28th for good.
 */
test("a profile set up for the 31st runs 31 Jan, 28 Feb, 31 Mar", async () => {
  const [invoice] = await db
    .insert(schema.invoices)
    .values({
      organizationId: orgId,
      contactId,
      number: `END-${suffix}`,
      status: "draft",
      subtotalCents: 10_000,
      taxCents: 0,
      totalCents: 10_000,
    })
    .returning();
  if (!invoice) throw new Error("could not create the template invoice");

  const res = await app.request("http://localhost/api/invoicing/recurring", {
    method: "POST",
    headers,
    body: JSON.stringify({
      templateInvoiceId: invoice.id,
      interval: "monthly",
      nextRunAt: "2026-01-31",
    }),
  });
  expect(res.status).toBe(201);
  const { profile } = (await res.json()) as {
    profile: { id: string; anchorDay: number | null };
  };
  expect(profile.anchorDay).toBe(31);

  const nextRun = async () => {
    const [row] = await db
      .select({ at: schema.recurringProfiles.nextRunAt })
      .from(schema.recurringProfiles)
      .where(eq(schema.recurringProfiles.id, profile.id));
    return row?.at.toISOString().slice(0, 10);
  };
  await runRecurringInvoices(new Date("2026-01-31T12:00:00Z"), {
    organizationId: orgId,
  });
  expect(await nextRun()).toBe("2026-02-28");
  await runRecurringInvoices(new Date("2026-02-28T12:00:00Z"), {
    organizationId: orgId,
  });
  expect(await nextRun()).toBe("2026-03-31");

  // A date picked by hand moves the day with it.
  const moved = await app.request(
    `http://localhost/api/invoicing/recurring/${profile.id}`,
    {
      method: "PATCH",
      headers,
      body: JSON.stringify({ nextRunAt: "2026-05-15" }),
    },
  );
  expect(
    ((await moved.json()) as { profile: { anchorDay: number } }).profile
      .anchorDay,
  ).toBe(15);
});

/**
 * What the read joins in, and an interval nobody offers, refused by name.
 *
 * `interval: "fortnightly"` was dropped while a name sent beside it went
 * through, and the customer's name, the template's figures and the run's
 * counts were each answered 200 and left as they were.
 */
test("a schedule's joined and counted fields are refused, and so is an unknown interval", async () => {
  const [invoice] = await db
    .insert(schema.invoices)
    .values({
      organizationId: orgId,
      contactId,
      number: `TPL-RO-${suffix}`,
      status: "draft",
      subtotalCents: 5_000,
      taxCents: 0,
      totalCents: 5_000,
    })
    .returning();
  if (!invoice) throw new Error("could not create the template invoice");
  const made = await app.request("http://localhost/api/invoicing/recurring", {
    method: "POST",
    headers,
    body: JSON.stringify({
      templateInvoiceId: invoice.id,
      interval: "monthly",
      nextRunAt: "2026-11-01",
      name: "Retainer",
    }),
  });
  expect(made.status).toBe(201);
  const { profile } = (await made.json()) as { profile: { id: string } };
  const patch = (body: unknown) =>
    app.request(`http://localhost/api/invoicing/recurring/${profile.id}`, {
      method: "PATCH",
      headers,
      body: JSON.stringify(body),
    });

  for (const [field, value] of [
    ["interval", "fortnightly"],
    ["contactName", "Somebody Else"],
    ["templateNumber", "INV-9"],
    ["currency", "EUR"],
    ["generatedCount", 4],
    ["contactId", crypto.randomUUID()],
    ["templateInvoiceId", crypto.randomUUID()],
  ] as const) {
    const res = await patch({ name: "Renamed", [field]: value });
    expect([field, res.status]).toEqual([field, 400]);
    expect(((await res.json()) as { error: string }).error).toContain(
      field === "interval" ? "interval must be one of" : field,
    );
  }
  const [after] = await db
    .select({ name: schema.recurringProfiles.name })
    .from(schema.recurringProfiles)
    .where(eq(schema.recurringProfiles.id, profile.id));
  expect(after?.name).toBe("Retainer");

  const refusedCreate = await app.request(
    "http://localhost/api/invoicing/recurring",
    {
      method: "POST",
      headers,
      body: JSON.stringify({
        templateInvoiceId: invoice.id,
        interval: "monthly",
        nextRunAt: "2026-11-01",
        currency: "EUR",
      }),
    },
  );
  expect(refusedCreate.status).toBe(400);
});
