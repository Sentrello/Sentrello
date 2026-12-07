import { afterAll, beforeAll, expect, test } from "bun:test";
import { auth } from "@sentrello/auth";
import { signUpAsOwner } from "@sentrello/auth/testing";
import { db, eq, schema } from "@sentrello/db";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import invoicing from "@sentrello/module-invoicing";
import { registerForTest } from "@sentrello/module-sdk";
import projects from "./index";
import { hourlyRate, project, task, taskStatus, timeEntry } from "./schema";

/**
 * Hours becoming invoice lines, which is the promise the module is sold on.
 *
 * The parity table has said "hours become invoice lines without being retyped"
 * since the module was written, and the Invoicing module's own comment lists
 * "the project and deal modules" among the callers that send it lines. Neither
 * was true: nothing called the route that records it, so the Ready-to-invoice
 * panel listed hours it could never clear.
 *
 * **Both real modules, registered on one app.** A stub invoice route would
 * prove only that the stub agrees with itself; the bug worth catching is a line
 * format the real module refuses, which is the same shape as the settings
 * screen that sent PATCH where PUT was registered. This is why
 * `scripts/link-core.sh` links the invoicing module into the test tree.
 */
const suffix = crypto.randomUUID().slice(0, 8);
const app = registerForTest(invoicing);
registerForTest(projects, app);

let headers: Headers;
let orgId: string;
let userId: string;

const req = (path: string, init?: RequestInit) =>
  app.request(`http://localhost${path}`, { headers, ...init });
const post = (path: string, body: unknown) =>
  req(path, { method: "POST", body: JSON.stringify(body) });
const json = async <T>(res: Response): Promise<T> => (await res.json()) as T;

beforeAll(async () => {
  await runModuleMigrations(
    `${import.meta.dir}/../drizzle`,
    "__drizzle_migrations_pro_projects",
  );
  const signUp = await signUpAsOwner({
    email: `inv-${suffix}@x.test`,
    password: "correct-horse-battery-staple",
    name: "Owner",
  });
  const cookie = signUp.headers.get("set-cookie");
  if (!cookie) throw new Error("sign-up returned no session cookie");
  headers = new Headers({ cookie, "content-type": "application/json" });

  const org = await auth.api.createOrganization({
    body: { name: `Inv ${suffix}`, slug: `inv-${suffix}` },
    headers,
  });
  if (!org) throw new Error("could not create organization");
  orgId = org.id;
  await auth.api.setActiveOrganization({
    body: { organizationId: orgId },
    headers,
  });
  const session = await auth.api.getSession({ headers });
  userId = session?.user.id ?? "";
});

afterAll(async () => {
  const tidy = async (run: () => Promise<unknown>) => {
    await run().catch(() => {});
  };
  await tidy(async () => {
    const invoices = await db
      .select({ id: schema.invoices.id })
      .from(schema.invoices)
      .where(eq(schema.invoices.organizationId, orgId));
    for (const i of invoices) {
      await db
        .delete(schema.invoiceLines)
        .where(eq(schema.invoiceLines.invoiceId, i.id));
    }
  });
  await tidy(async () => {
    const entries = await db
      .select({ id: schema.journalEntries.id })
      .from(schema.journalEntries)
      .where(eq(schema.journalEntries.organizationId, orgId));
    for (const e of entries) {
      await db
        .delete(schema.journalLines)
        .where(eq(schema.journalLines.entryId, e.id));
    }
  });
  for (const t of [
    hourlyRate,
    timeEntry,
    task,
    taskStatus,
    project,
    schema.documentTaxes,
    schema.documentCounters,
    schema.invoices,
    schema.journalEntries,
    schema.accounts,
    schema.contacts,
    schema.securityEvents,
    schema.ledgerSettings,
  ]) {
    await tidy(() => db.delete(t).where(eq(t.organizationId, orgId)));
  }
  await tidy(() =>
    db.delete(schema.member).where(eq(schema.member.organizationId, orgId)),
  );
  await tidy(() =>
    db.delete(schema.organizations).where(eq(schema.organizations.id, orgId)),
  );
});

async function jobWithHours(key: string, minutes = 600) {
  const [contact] = await db
    .insert(schema.contacts)
    .values({ organizationId: orgId, name: `Okafor ${key}` })
    .returning();
  if (!contact) throw new Error("no contact");

  const made = await post("/api/projects", { name: `Job ${key}`, key });
  const { project: p } = await json<{ project: { id: string } }>(made);
  await req(`/api/projects/${p.id}`, {
    method: "PATCH",
    body: JSON.stringify({ contactId: contact.id }),
  });

  await post("/api/projects/settings/rates", {
    userId,
    validFrom: "2026-01-01",
    costCents: 4000,
    chargeCents: 9000,
  });
  const t = await post(`/api/projects/${p.id}/tasks`, {
    subject: "Fit the units",
  });
  const { task: made2 } = await json<{ task: { id: string } }>(t);
  await post("/api/projects/time", {
    projectId: p.id,
    taskId: made2.id,
    minutes,
    spentOn: "2026-09-02",
    billable: true,
  });
  return { projectId: p.id, contactId: contact.id };
}

/**
 * The whole point, end to end: hours in, an invoice out, and the hours no
 * longer offered a second time.
 */
test("a job's billable hours become an invoice, once", async () => {
  const { projectId } = await jobWithHours(
    `IN${suffix.slice(0, 3)}`.toUpperCase(),
  );

  const before = await json<{ lines: unknown[]; totalCents: number }>(
    await req(`/api/projects/${projectId}/billable`),
  );
  expect(before.lines).toHaveLength(1);
  expect(before.totalCents).toBe(90_000);

  const raised = await post(`/api/projects/${projectId}/invoice`, {});
  expect(raised.status).toBe(201);
  const { invoice, lines } = await json<{
    invoice: { id: string };
    lines: number;
  }>(raised);
  expect(lines).toBe(1);

  // The invoice the other module actually wrote, with our hours on it.
  const written = await db
    .select()
    .from(schema.invoiceLines)
    .where(eq(schema.invoiceLines.invoiceId, invoice.id));
  expect(written).toHaveLength(1);
  expect(written[0]?.description).toBe("Fit the units");
  expect(written[0]?.unit).toBe("hour");
  expect(written[0]?.quantityMilli).toBe(10_000);
  expect(written[0]?.unitPriceCents).toBe(9_000);

  // And the hours are gone from what is billable, which is what nothing could
  // do before: the panel listed them and could never clear them.
  const after = await json<{ lines: unknown[]; totalCents: number }>(
    await req(`/api/projects/${projectId}/billable`),
  );
  expect(after.lines).toHaveLength(0);
  expect(after.totalCents).toBe(0);

  // Asking again bills nothing. The same hour on two invoices is the mistake a
  // customer would mind most and notice last.
  const again = await post(`/api/projects/${projectId}/invoice`, {});
  expect(again.status).toBe(400);
});

/**
 * Pressed five times at once. The invoice was raised before its hours were
 * marked, so every press raised one, four lost the marking, voided theirs and
 * answered 500, each with an invoice number burned.
 */
test("a job invoiced five times at once is invoiced once", async () => {
  const { projectId, contactId } = await jobWithHours(
    `RC${suffix.slice(0, 3)}`.toUpperCase(),
  );
  const answers = await Promise.all(
    Array.from({ length: 5 }, () =>
      post(`/api/projects/${projectId}/invoice`, {}),
    ),
  );
  const statuses = answers.map((r) => r.status);
  expect(statuses.filter((s) => s === 201)).toHaveLength(1);
  // A press that arrives after the first has finished finds nothing to bill.
  expect(statuses.every((s) => s === 201 || s === 409 || s === 400)).toBe(true);
  const raised = await db
    .select({ id: schema.invoices.id })
    .from(schema.invoices)
    .where(eq(schema.invoices.contactId, contactId));
  expect(raised).toHaveLength(1);
}, 30_000);

/** A job nobody is billed for cannot be invoiced, and says so in words. */
test("a job with no customer refuses to be invoiced", async () => {
  const made = await post("/api/projects", {
    name: "Yard shelving",
    key: `YD${suffix.slice(0, 3)}`.toUpperCase(),
  });
  const { project: p } = await json<{ project: { id: string } }>(made);

  const refused = await post(`/api/projects/${p.id}/invoice`, {});
  expect(refused.status).toBe(400);
  const { error } = await json<{ error: string }>(refused);
  expect(error).toContain("nobody to bill");
});

/**
 * Hours claimed by another invoice mid-mark are refused, not half-marked.
 *
 * The marking route read the hours, found them free, and then updated only
 * the ones still free — answering 200 with a short count, so the route that
 * raised the invoice kept it and the same hours were on two bills. Ten
 * requests through this harness do not land in that gap, so it is staged:
 * another invoice holds one of the hours, written and not yet committed.
 */
test("hours taken by another invoice mid-mark are refused, all of them", async () => {
  const { projectId, contactId } = await jobWithHours(
    `TN${suffix.slice(0, 3)}`.toUpperCase(),
  );
  const t = await post(`/api/projects/${projectId}/tasks`, {
    subject: "Hang the doors",
  });
  const { task: second } = await json<{ task: { id: string } }>(t);
  await post("/api/projects/time", {
    projectId,
    taskId: second.id,
    minutes: 120,
    spentOn: "2026-09-03",
    billable: true,
  });
  const entries = await db
    .select({ id: timeEntry.id })
    .from(timeEntry)
    .where(eq(timeEntry.projectId, projectId));
  expect(entries).toHaveLength(2);

  const made = await post("/api/invoices", {
    contactId,
    status: "draft",
    lines: [{ description: "Hours", quantityMilli: 1000, unitPrice: 100 }],
  });
  const { invoice } = await json<{ invoice: { id: string } }>(made);
  const [line] = await db
    .select({ id: schema.invoiceLines.id })
    .from(schema.invoiceLines)
    .where(eq(schema.invoiceLines.invoiceId, invoice.id));
  if (!line) throw new Error("no invoice line");

  let written!: () => void;
  let release!: () => void;
  const isWritten = new Promise<void>((r) => {
    written = r;
  });
  const released = new Promise<void>((r) => {
    release = r;
  });
  const other = db.transaction(async (tx) => {
    await tx
      .update(timeEntry)
      .set({ invoiceLineId: line.id })
      .where(eq(timeEntry.id, entries[0]?.id ?? ""));
    written();
    await released;
  });
  await isWritten;
  const marking = post("/api/projects/time/invoiced", {
    invoiceLineId: line.id,
    entryIds: entries.map((e) => e.id),
  });
  await Bun.sleep(300);
  release();
  await other;

  expect((await marking).status).toBe(409);
  const [untouched] = await db
    .select({ line: timeEntry.invoiceLineId })
    .from(timeEntry)
    .where(eq(timeEntry.id, entries[1]?.id ?? ""));
  expect(untouched?.line).toBeNull();
}, 30_000);

/**
 * An invoice that wins some of its hours and loses the rest lets the won
 * ones go.
 *
 * Its marking of the second group is refused, so it voids itself — and the
 * first group's hours stayed on the voided invoice, billable by nobody.
 * Staged: the second task's hour is held by another invoice, uncommitted,
 * while this one marks the first task's.
 */
test("hours an abandoned invoice had already marked are billable again", async () => {
  const { projectId, contactId } = await jobWithHours(
    `RL${suffix.slice(0, 3)}`.toUpperCase(),
  );
  // "Fit the units" sorts before "Hang the doors", so it is marked first.
  const t = await post(`/api/projects/${projectId}/tasks`, {
    subject: "Hang the doors",
  });
  const { task: later } = await json<{ task: { id: string } }>(t);
  await post("/api/projects/time", {
    projectId,
    taskId: later.id,
    minutes: 60,
    spentOn: "2026-09-03",
    billable: true,
  });
  const entries = await db
    .select({ id: timeEntry.id, taskId: timeEntry.taskId })
    .from(timeEntry)
    .where(eq(timeEntry.projectId, projectId));
  const held = entries.find((e) => e.taskId === later.id);
  const first = entries.find((e) => e.taskId !== later.id);
  if (!held || !first) throw new Error("no fixture");

  const made = await post("/api/invoices", {
    contactId,
    status: "draft",
    lines: [{ description: "Elsewhere", quantityMilli: 1000, unitPrice: 100 }],
  });
  const { invoice } = await json<{ invoice: { id: string } }>(made);
  const [line] = await db
    .select({ id: schema.invoiceLines.id })
    .from(schema.invoiceLines)
    .where(eq(schema.invoiceLines.invoiceId, invoice.id));
  if (!line) throw new Error("no invoice line");

  let written!: () => void;
  let release!: () => void;
  const isWritten = new Promise<void>((r) => {
    written = r;
  });
  const released = new Promise<void>((r) => {
    release = r;
  });
  const other = db.transaction(async (tx) => {
    await tx
      .update(timeEntry)
      .set({ invoiceLineId: line.id })
      .where(eq(timeEntry.id, held.id));
    written();
    await released;
  });
  await isWritten;
  const raising = post(`/api/projects/${projectId}/invoice`, {});
  await Bun.sleep(500);
  release();
  await other;
  expect((await raising).status).toBe(500);

  const [after] = await db
    .select({ line: timeEntry.invoiceLineId })
    .from(timeEntry)
    .where(eq(timeEntry.id, first.id));
  expect(after?.line).toBeNull();
}, 30_000);

/**
 * Voiding the invoice gives its hours back.
 *
 * The run marks each hour with the line it became, and every reader took a
 * marked hour to be billed. The invoice's own void route knows nothing of
 * hours, so a job invoiced by mistake and voided kept its hours on a dead
 * bill: gone from Ready to invoice, refused by a second run, and locked
 * against editing with "credit the invoice instead", which the void route
 * then refuses for an invoice already void.
 */
test("hours on a voided invoice can be billed again", async () => {
  const { projectId } = await jobWithHours(
    `VD${suffix.slice(0, 3)}`.toUpperCase(),
  );
  const first = await post(`/api/projects/${projectId}/invoice`, {});
  expect(first.status).toBe(201);
  const { invoice } = await json<{ invoice: { id: string } }>(first);
  const voided = await post(`/api/invoices/${invoice.id}/void`, {});
  expect(voided.status).toBe(200);

  const ready = await json<{ totalCents: number }>(
    await req(`/api/projects/${projectId}/billable`),
  );
  expect(ready.totalCents).toBe(90_00 * 10);

  const [entry] = await db
    .select({ id: timeEntry.id })
    .from(timeEntry)
    .where(eq(timeEntry.projectId, projectId));
  const edited = await req(`/api/projects/time/${entry?.id}`, {
    method: "PATCH",
    body: JSON.stringify({ comment: "fitted on the Tuesday" }),
  });
  expect(edited.status).toBe(200);

  const again = await post(`/api/projects/${projectId}/invoice`, {});
  expect(again.status).toBe(201);
  const after = await json<{ totalCents: number }>(
    await req(`/api/projects/${projectId}/billable`),
  );
  expect(after.totalCents).toBe(0);
}, 30_000);

/**
 * Sixty-nine minutes at 52.50 an hour is 6,037.5 cents, recorded as 6,038.
 *
 * Raised as 1.15 hours at 52.50 the line looked exact by integer arithmetic,
 * but the invoice prices 1.15 times 5,250 in floating point, which lands just
 * under the half: the bill said 60.37 for hours the job had recorded as 60.38.
 */
test("an invoice bills exactly what the hours recorded, to the cent", async () => {
  const key = `HC${suffix.slice(0, 3)}`.toUpperCase();
  const [contact] = await db
    .insert(schema.contacts)
    .values({ organizationId: orgId, name: `Adeyemi ${key}` })
    .returning();
  if (!contact) throw new Error("no contact");
  const { project: p } = await json<{ project: { id: string } }>(
    await post("/api/projects", { name: `Job ${key}`, key }),
  );
  await req(`/api/projects/${p.id}`, {
    method: "PATCH",
    body: JSON.stringify({ contactId: contact.id }),
  });
  await post("/api/projects/settings/rates", {
    userId,
    validFrom: "2027-03-01",
    costCents: 4000,
    chargeCents: 5250,
  });
  await post("/api/projects/time", {
    projectId: p.id,
    minutes: 69,
    spentOn: "2027-03-02",
    billable: true,
  });

  const before = await json<{ totalCents: number }>(
    await req(`/api/projects/${p.id}/billable`),
  );
  expect(before.totalCents).toBe(6038);

  const raised = await post(`/api/projects/${p.id}/invoice`, {});
  expect(raised.status).toBe(201);
  const { invoice } = await json<{ invoice: { id: string } }>(raised);
  const [written] = await db
    .select({ subtotalCents: schema.invoices.subtotalCents })
    .from(schema.invoices)
    .where(eq(schema.invoices.id, invoice.id));
  expect(written?.subtotalCents).toBe(6038);
});

/**
 * Hours logged before a rate existed. They were priced at nothing and frozen,
 * so a rate dated earlier and added later never reached them: three hours at
 * nothing and one at 65 were invoiced as "4 hour × 16.25", and the customer
 * read a quarter of the real rate.
 */
test("hours logged before their rate are billed at that rate once it is set", async () => {
  const key = `NR${suffix.slice(0, 3)}`.toUpperCase();
  const [contact] = await db
    .insert(schema.contacts)
    .values({ organizationId: orgId, name: `Moreau ${key}` })
    .returning();
  if (!contact) throw new Error("no contact");
  const { project: p } = await json<{ project: { id: string } }>(
    await post("/api/projects", { name: `Job ${key}`, key }),
  );
  await req(`/api/projects/${p.id}`, {
    method: "PATCH",
    body: JSON.stringify({ contactId: contact.id }),
  });

  // Before any rate covers the day: logged, flagged as unpriced, and the job
  // refuses to be invoiced rather than bill the hours at nothing.
  const first = await post("/api/projects/time", {
    projectId: p.id,
    minutes: 180,
    spentOn: "2025-12-02",
    billable: true,
  });
  expect(first.status).toBe(201);
  expect((await json<{ unpriced: boolean }>(first)).unpriced).toBe(true);
  const refused = await post(`/api/projects/${p.id}/invoice`, {});
  expect(refused.status).toBe(400);
  expect((await json<{ error: string }>(refused)).error).toContain(
    "no hourly rate",
  );

  await post("/api/projects/settings/rates", {
    userId,
    validFrom: "2025-12-01",
    costCents: 3000,
    chargeCents: 6500,
  });
  await post("/api/projects/time", {
    projectId: p.id,
    minutes: 60,
    spentOn: "2025-12-03",
    billable: true,
  });

  // The early hours were priced the moment the rate was added.
  const billable = await json<{ totalCents: number }>(
    await req(`/api/projects/${p.id}/billable`),
  );
  expect(billable.totalCents).toBe(26_000);

  const raised = await post(`/api/projects/${p.id}/invoice`, {});
  expect(raised.status).toBe(201);
  const { invoice } = await json<{ invoice: { id: string } }>(raised);
  const [line] = await db
    .select()
    .from(schema.invoiceLines)
    .where(eq(schema.invoiceLines.invoiceId, invoice.id));
  expect(line?.quantityMilli).toBe(4000);
  expect(line?.unit).toBe("hour");
  expect(line?.unitPriceCents).toBe(6500);
});

/**
 * Two rates that average to a whole number are still two rates. One hour at
 * 50 and one at 70 divided out as two hours at 60, and the line said so.
 */
test("a line of hours at different rates does not print an average rate", async () => {
  const key = `BL${suffix.slice(0, 3)}`.toUpperCase();
  const [contact] = await db
    .insert(schema.contacts)
    .values({ organizationId: orgId, name: `Lindqvist ${key}` })
    .returning();
  if (!contact) throw new Error("no contact");
  const { project: p } = await json<{ project: { id: string } }>(
    await post("/api/projects", { name: `Job ${key}`, key }),
  );
  await req(`/api/projects/${p.id}`, {
    method: "PATCH",
    body: JSON.stringify({ contactId: contact.id }),
  });
  for (const [validFrom, chargeCents] of [
    ["2024-05-01", 5000],
    ["2024-06-01", 7000],
  ] as const) {
    await post("/api/projects/settings/rates", {
      userId,
      validFrom,
      costCents: 2000,
      chargeCents,
    });
  }
  for (const spentOn of ["2024-05-15", "2024-06-15"]) {
    await post("/api/projects/time", {
      projectId: p.id,
      minutes: 60,
      spentOn,
      billable: true,
    });
  }

  const raised = await post(`/api/projects/${p.id}/invoice`, {});
  expect(raised.status).toBe(201);
  const { invoice } = await json<{ invoice: { id: string } }>(raised);
  const [line] = await db
    .select()
    .from(schema.invoiceLines)
    .where(eq(schema.invoiceLines.invoiceId, invoice.id));
  expect(line?.unit).not.toBe("hour");
  expect(line?.unitPriceCents).toBe(12_000);
  expect(line?.description).toContain("2.0 hours");
});
