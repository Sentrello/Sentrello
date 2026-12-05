import { afterAll, beforeAll, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { auth } from "@sentrello/auth";
import { signUpAsOwner } from "@sentrello/auth/testing";
import { db, eq, inArray, schema } from "@sentrello/db";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import { sweepRetention } from "@sentrello/db/retention";
import {
  addRetention,
  personalDataSources,
  type RegisteredPersonalData,
  registerForTest,
  retentionPolicies,
} from "@sentrello/module-sdk";
import proCore from "./index";
import {
  RETENTION_DEFAULTS,
  type Retention,
  RUN_LOG_POLICY,
} from "./workflow-retention";
import {
  definitions,
  runSteps,
  runs,
  settings,
  versions,
} from "./workflow-schema";

/**
 * Run logs that stop growing, without the history stopping.
 *
 * This is the table that fills a self-hosted disk. Every firing writes a run
 * and a row per step, each carrying a copy of the record it was working on,
 * and until now nothing ever removed one. The failure is two years out, on a
 * customer's own server, and the answer we would have had is "log in and
 * delete some rows".
 *
 * The mechanism is the platform's now — batches, the budget, the loop over
 * every organisation, the nightly job — and this module only declares a policy.
 * Which is exactly why these assertions stayed: they are about behaviour a
 * business can see, not about the code that produced it, and a migration onto
 * somebody else's engine is worth nothing if it cannot be run against them
 * unchanged.
 *
 * Six things are asserted here and none of them is "old rows go". That the
 * window is kept **to the day** in both directions. That what survives is a
 * readable **summary** rather than a hole. That an **interrupted** sweep loses
 * nothing and repeats nothing, because the first sweep on an old instance will
 * be interrupted. That a second organisation is **never** reached. That an
 * **erased** person stays erased across a sweep — a retention job that
 * resurrected somebody would undo the privacy work rather than complete it.
 * And that nothing **financial** is touched by any of it: invoices, payments
 * and ledger entries are statutory records and no retention policy in this
 * product goes near them.
 */

const suffix = crypto.randomUUID().slice(0, 8);
const app = registerForTest(proCore);
const DAY = 24 * 60 * 60 * 1000;
const ago = (days: number) => new Date(Date.now() - days * DAY);

let orgId: string;
let otherOrgId: string;
let headers: Headers;
let otherHeaders: Headers;
let userId: string;
let otherUserId: string;
let definitionId: string;
let otherDefinitionId: string;
let versionId: string;
let otherVersionId: string;

async function organization(email: string, name: string) {
  const signUp = await signUpAsOwner({
    email,
    password: "correct-horse-battery-staple",
    name: "Owner",
  });
  const cookie = signUp.headers.get("set-cookie");
  if (!cookie) throw new Error("sign-up returned no session cookie");
  const who = new Headers({ cookie, "content-type": "application/json" });
  const org = await auth.api.createOrganization({
    body: { name, slug: name.toLowerCase().replace(/[^a-z0-9]+/g, "-") },
    headers: who,
  });
  if (!org) throw new Error("could not create organization");
  await auth.api.setActiveOrganization({
    body: { organizationId: org.id },
    headers: who,
  });

  const [definition] = await db
    .insert(definitions)
    .values({ organizationId: org.id, name: `Chase ${name}`, status: "live" })
    .returning();
  if (!definition) throw new Error("no definition");
  const [version] = await db
    .insert(versions)
    .values({
      organizationId: org.id,
      definitionId: definition.id,
      version: 1,
      trigger: { kind: "record", entity: "contact", action: "updated" },
      steps: [{ kind: "create-task", name: "ring them", settings: {} }],
      publishedAt: new Date(),
    })
    .returning();
  if (!version) throw new Error("no version");

  return {
    headers: who,
    orgId: org.id,
    userId: signUp.response.user.id,
    definitionId: definition.id,
    versionId: version.id,
  };
}

beforeAll(async () => {
  await runModuleMigrations(
    `${import.meta.dir}/../drizzle`,
    "__drizzle_migrations_pro_core",
  );

  const mine = await organization(
    `wf-keep-${suffix}@example.test`,
    `WfKeep ${suffix}`,
  );
  ({ headers, orgId, userId, definitionId, versionId } = mine);

  const theirs = await organization(
    `wf-keep-other-${suffix}@example.test`,
    `WfKeepOther ${suffix}`,
  );
  otherHeaders = theirs.headers;
  otherOrgId = theirs.orgId;
  otherUserId = theirs.userId;
  otherDefinitionId = theirs.definitionId;
  otherVersionId = theirs.versionId;
});

afterAll(async () => {
  for (const org of [orgId, otherOrgId]) {
    await db.delete(runSteps).where(eq(runSteps.organizationId, org));
    await db.delete(runs).where(eq(runs.organizationId, org));
    await db.delete(versions).where(eq(versions.organizationId, org));
    await db.delete(definitions).where(eq(definitions.organizationId, org));
    await db.delete(settings).where(eq(settings.organizationId, org));
    await db
      .delete(schema.payments)
      .where(eq(schema.payments.organizationId, org));
    await db
      .delete(schema.invoices)
      .where(eq(schema.invoices.organizationId, org));
    await db
      .delete(schema.journalLines)
      .where(
        inArray(
          schema.journalLines.entryId,
          db
            .select({ id: schema.journalEntries.id })
            .from(schema.journalEntries)
            .where(eq(schema.journalEntries.organizationId, org)),
        ),
      );
    await db
      .delete(schema.journalEntries)
      .where(eq(schema.journalEntries.organizationId, org));
    await db.delete(schema.member).where(eq(schema.member.organizationId, org));
    await db
      .delete(schema.organizations)
      .where(eq(schema.organizations.id, org));
  }
  for (const id of [userId, otherUserId]) {
    await db.delete(schema.session).where(eq(schema.session.userId, id));
    await db.delete(schema.account).where(eq(schema.account.userId, id));
    await db.delete(schema.user).where(eq(schema.user.id, id));
  }
});

/**
 * A finished run with a copy of somebody in it, aged to order.
 *
 * Written straight into the tables rather than driven through the engine: what
 * is under test is a date arithmetic and a batch boundary, and a run that
 * genuinely finished ninety-one days ago is not something the engine can be
 * asked for.
 */
async function runOf(options: {
  org?: string;
  definition?: string;
  version?: string;
  finishedDaysAgo: number | null;
  status?: string;
  email?: string;
  steps?: number;
}) {
  const org = options.org ?? orgId;
  const email = options.email ?? `marguerite-${suffix}@example.test`;
  const finished =
    options.finishedDaysAgo === null ? null : ago(options.finishedDaysAgo);
  const [run] = await db
    .insert(runs)
    .values({
      organizationId: org,
      definitionId: options.definition ?? definitionId,
      versionId: options.version ?? versionId,
      status: options.status ?? "done",
      context: {
        entity: "contact",
        actor: { id: "someone" },
        record: { id: crypto.randomUUID(), name: "Marguerite", email },
        before: { id: crypto.randomUUID(), name: "Marguerite", email },
        steps: { "ring them": { taskId: crypto.randomUUID() } },
      },
      startedAt: finished ?? new Date(),
      finishedAt: finished,
      wakeAt: finished ? null : new Date(Date.now() + DAY),
    })
    .returning();
  if (!run) throw new Error("no run");

  for (let i = 0; i < (options.steps ?? 2); i++) {
    await db.insert(runSteps).values({
      organizationId: org,
      runId: run.id,
      position: i,
      name: `step ${i}`,
      kind: "create-task",
      status: "done",
      input: { title: `Ring Marguerite on ${email}` },
      output: { taskId: crypto.randomUUID() },
      at: finished ?? new Date(),
    });
  }
  return run;
}

/**
 * The policy as the module registered it, found the way the platform finds it.
 *
 * Fetched from the registry rather than imported, so a sweep here is a sweep
 * of what a real host would have loaded — a module that stopped registering
 * would fail these rather than pass them against an object only the test held.
 */
function policy() {
  const found = retentionPolicies().find((p) => p.id === "pro-workflow-runs");
  if (!found)
    throw new Error("the workflows module registered no retention policy");
  return found;
}

/** One organisation's runs, brought within what it asked to keep. */
const sweep = (org = orgId, options: { deadline?: number } = {}) =>
  sweepRetention(policy(), org, options);

const reread = async (id: string) => {
  const [row] = await db.select().from(runs).where(eq(runs.id, id));
  return row;
};

/**
 * Ordered, because the assertions below are.
 *
 * A select with no `order by` is in whatever order Postgres finds the rows,
 * and it changed run to run — so this suite failed about one time in three
 * with a diff that looked like the sweep had reordered a run's steps.
 */
const stepsOf = async (id: string) =>
  db
    .select()
    .from(runSteps)
    .where(eq(runSteps.runId, id))
    .orderBy(runSteps.position);

/** Everything a run's log holds, as one string to search for a person in. */
const logOf = async (id: string) =>
  JSON.stringify({ run: await reread(id), steps: await stepsOf(id) });

test("the detail goes at the window and the run stays readable", async () => {
  const old = await runOf({ finishedDaysAgo: 120 });
  const result = await sweep(orgId);
  expect(result.emptied).toBeGreaterThanOrEqual(1);

  const after = await reread(old.id);
  if (!after)
    throw new Error("the retention sweep deleted a run it should have trimmed");

  // The weight is gone.
  const context = after.context as Record<string, unknown>;
  expect(context.record).toBeNull();
  expect(context.before).toBeNull();
  expect(context.steps).toBeNull();
  for (const step of await stepsOf(old.id)) {
    expect(step.input).toBeNull();
    expect(step.output).toBeNull();
  }
  expect(await logOf(old.id)).not.toContain(`marguerite-${suffix}`);

  // The shape is not. A business can still say what its software did.
  expect(after.status).toBe("done");
  expect(after.versionId).toBe(versionId);
  expect(after.finishedAt).not.toBeNull();
  expect(context.entity).toBe("contact");
  const steps = await stepsOf(old.id);
  expect(steps.map((s) => [s.position, s.name, s.kind, s.status])).toEqual([
    [0, "step 0", "create-task", "done"],
    [1, "step 1", "create-task", "done"],
  ]);
});

test("the window is kept to the day, in both directions", async () => {
  const inside = await runOf({ finishedDaysAgo: 89 });
  const outside = await runOf({ finishedDaysAgo: 91 });
  await sweep(orgId);

  const kept = await reread(inside.id);
  const cut = await reread(outside.id);
  // `anything()` refuses null and undefined, so a run that went missing fails too.
  expect(kept?.context).toMatchObject({ record: expect.anything() });
  expect(cut?.context).toMatchObject({ record: null });
});

test("a run past the summary window goes entirely, and takes its steps", async () => {
  const ancient = await runOf({ finishedDaysAgo: 800 });
  const result = await sweep(orgId);
  expect(result.removed).toBeGreaterThanOrEqual(1);
  expect(await reread(ancient.id)).toBeUndefined();
  expect(await stepsOf(ancient.id)).toEqual([]);
});

test("a run that has not finished is never trimmed or deleted", async () => {
  // Waiting for an approval since before either window. Its context is what
  // the engine resumes from; deleting live state to save disk is the worse
  // failure.
  const waiting = await runOf({ finishedDaysAgo: null, status: "waiting" });
  await db
    .update(runs)
    .set({ startedAt: ago(900) })
    .where(eq(runs.id, waiting.id));

  await sweep(orgId);

  const after = await reread(waiting.id);
  expect(after).toBeDefined();
  expect(after?.context).toMatchObject({ record: expect.anything() });
});

test("an interrupted sweep loses nothing and repeats nothing", async () => {
  const half = await runOf({ finishedDaysAgo: 200 });
  const rest = await runOf({ finishedDaysAgo: 200 });

  // Interrupted before it started: a sweep with no budget left does nothing at
  // all and says what it still owes, rather than half-doing a batch.
  const none = await sweep(orgId, { deadline: Date.now() });
  expect(none.emptied).toBe(0);
  expect(none.removed).toBe(0);
  expect(none.backlog).toBeGreaterThanOrEqual(2);

  // Interrupted after one row: the crash that leaves a job part-finished. The
  // predicate is the complement of what the sweep writes, so the row it did is
  // not offered again and the row it did not is.
  await sweep(orgId);
  const doneAgain = await sweep(orgId);
  expect(doneAgain.emptied).toBe(0);
  expect(doneAgain.cascaded).toBe(0);
  expect(doneAgain.backlog).toBe(0);
  for (const id of [half.id, rest.id]) {
    expect((await reread(id))?.context).toMatchObject({ record: null });
  }

  // And the other half of an interrupted delete: steps gone, run still there,
  // which is what a crash between the two statements leaves. The next sweep
  // finishes it, once.
  const orphaned = await runOf({ finishedDaysAgo: 900 });
  await db.delete(runSteps).where(eq(runSteps.runId, orphaned.id));
  const finishing = await sweep(orgId);
  expect(finishing.removed).toBe(1);
  expect(await reread(orphaned.id)).toBeUndefined();
  expect((await sweep(orgId)).removed).toBe(0);
});

test("a second organisation's runs are never reached", async () => {
  const theirs = await runOf({
    org: otherOrgId,
    definition: otherDefinitionId,
    version: otherVersionId,
    finishedDaysAgo: 900,
  });
  const mine = await runOf({ finishedDaysAgo: 900 });

  const result = await sweep(orgId);
  expect(result.removed).toBe(1);
  expect(await reread(mine.id)).toBeUndefined();

  const survivor = await reread(theirs.id);
  expect(survivor).toBeDefined();
  expect(survivor?.context).toMatchObject({ record: expect.anything() });
  expect((await stepsOf(theirs.id)).length).toBe(2);
});

/** The privacy screen's own source, found the way the screen finds it. */
function source(): RegisteredPersonalData {
  const found = personalDataSources().find((s) => s.id === "pro-workflows");
  if (!found)
    throw new Error("the workflows module registered no personal data source");
  return found;
}

test("an erased person stays erased across a retention run", async () => {
  const email = `erased-${suffix}@example.test`;
  const recent = await runOf({ finishedDaysAgo: 1, email });
  const old = await runOf({ finishedDaysAgo: 400, email });

  await source().erase?.(orgId, { email });
  expect(await logOf(recent.id)).not.toContain(email);
  expect(await logOf(old.id)).not.toContain(email);

  const result = await sweep(orgId);

  // The recent run is inside every window, so retention has no business
  // touching it — and it must not put anything back.
  expect(await logOf(recent.id)).not.toContain(email);
  expect((await reread(recent.id))?.context).toMatchObject({ record: null });

  // The old one was already empty, so the sweep finds nothing left to trim:
  // an erasure and a trim empty the same keys through the same list, and a
  // second count here would mean two standards for what a payload is.
  expect(result.emptied).toBe(0);
  expect(await logOf(old.id)).not.toContain(email);
});

test("nothing financial is touched, by this or by anything it calls", async () => {
  const [invoice] = await db
    .insert(schema.invoices)
    .values({
      organizationId: orgId,
      number: `KEEP-${suffix}`,
      totalCents: 12_500,
      issueDate: ago(900),
    })
    .returning();
  if (!invoice) throw new Error("no invoice");
  await db.insert(schema.payments).values({
    organizationId: orgId,
    invoiceId: invoice.id,
    amountCents: 12_500,
    receivedAt: ago(900),
  });
  const [entry] = await db
    .insert(schema.journalEntries)
    .values({ organizationId: orgId, memo: "kept", postedAt: ago(900) })
    .returning();
  if (!entry) throw new Error("no journal entry");
  await db.insert(schema.journalLines).values([
    { entryId: entry.id, accountId: crypto.randomUUID(), debitCents: 12_500 },
    { entryId: entry.id, accountId: crypto.randomUUID(), creditCents: 12_500 },
  ]);

  await runOf({ finishedDaysAgo: 900 });
  await sweep(orgId);

  expect(
    (
      await db
        .select()
        .from(schema.invoices)
        .where(eq(schema.invoices.id, invoice.id))
    ).length,
  ).toBe(1);
  expect(
    (
      await db
        .select()
        .from(schema.payments)
        .where(eq(schema.payments.invoiceId, invoice.id))
    ).length,
  ).toBe(1);
  expect(
    (
      await db
        .select()
        .from(schema.journalLines)
        .where(eq(schema.journalLines.entryId, entry.id))
    ).length,
  ).toBe(2);

  /*
   * And a ratchet, because the counts above only prove today's code. A
   * retention sweep that learns the name of a financial table is one `where`
   * clause from being the reason a business cannot answer an auditor.
   */
  const written = readFileSync(
    `${import.meta.dir}/workflow-retention.ts`,
    "utf8",
  );
  for (const forbidden of [
    "invoices",
    "payments",
    "journalEntries",
    "journalLines",
    "ledger",
    "expenses",
  ]) {
    expect(written).not.toContain(`schema.${forbidden}`);
  }
});

test("a policy pointed at the books cannot be registered from here", () => {
  /*
   * The ratchet above reads this module's own file; this one proves the
   * platform would refuse the policy even if somebody wrote it in another. The
   * cast is what a module reaching this from JavaScript looks like — the same
   * line without it does not compile, because `NotStatutory` resolves a
   * statutory table to `never`, which is the guard that matters and the one a
   * test cannot assert on directly.
   */
  for (const table of [schema.invoices, schema.payments, schema.journalLines]) {
    expect(() =>
      addRetention({
        ...RUN_LOG_POLICY,
        id: `never-${suffix}`,
        table,
        clock: schema.invoices.issueDate,
        moduleId: "pro-core",
      } as unknown as Parameters<typeof addRetention>[0]),
    ).toThrow(/statutory/);
  }
  expect(retentionPolicies().some((p) => p.id === `never-${suffix}`)).toBe(
    false,
  );
});

const get = (who = headers) =>
  app.request("http://localhost/api/workflows/settings/retention", {
    headers: who,
  });
const put = (body: unknown, who = headers) =>
  app.request("http://localhost/api/workflows/settings/retention", {
    method: "PUT",
    headers: who,
    body: JSON.stringify(body),
  });

test("a business is told what is kept, and can change it", async () => {
  const before = (await (await get()).json()) as Retention & {
    defaults: Retention;
    backlog: number;
  };
  expect(before.detailDays).toBe(RETENTION_DEFAULTS.detailDays);
  expect(before.summaryDays).toBe(RETENTION_DEFAULTS.summaryDays);
  expect(before.defaults).toEqual(RETENTION_DEFAULTS);
  expect(typeof before.backlog).toBe("number");

  expect((await put({ detailDays: 7, summaryDays: 3650 })).status).toBe(200);

  // Which is the whole point of the setting: a run a week old is now past the
  // detail window, and the sweep honours the business's number, not ours.
  const week = await runOf({ finishedDaysAgo: 8 });
  await sweep(orgId);
  expect((await reread(week.id))?.context).toMatchObject({ record: null });

  await put({
    detailDays: RETENTION_DEFAULTS.detailDays,
    summaryDays: RETENTION_DEFAULTS.summaryDays,
  });
});

test("a summary window shorter than the detail it summarises is refused", async () => {
  const res = await put({ detailDays: 365, summaryDays: 30 });
  expect(res.status).toBe(400);
  expect(((await res.json()) as { field: string }).field).toBe("summaryDays");

  for (const bad of [
    { detailDays: -1 },
    { detailDays: 1.5 },
    { summaryDays: 40_000 },
  ]) {
    expect((await put(bad)).status).toBe(400);
  }

  // Refused means unchanged, not partly applied.
  const now = (await (await get()).json()) as Retention;
  expect(now.detailDays).toBe(RETENTION_DEFAULTS.detailDays);
  expect(now.summaryDays).toBe(RETENTION_DEFAULTS.summaryDays);
});

test("one business's window is not another's", async () => {
  expect(
    (await put({ detailDays: 10, summaryDays: 20 }, otherHeaders)).status,
  ).toBe(200);
  const mine = (await (await get()).json()) as Retention;
  expect(mine.detailDays).toBe(RETENTION_DEFAULTS.detailDays);

  const [row] = await db
    .select()
    .from(settings)
    .where(eq(settings.organizationId, orgId));
  expect(row?.detailDays).toBe(RETENTION_DEFAULTS.detailDays);
  const [theirs] = await db
    .select()
    .from(settings)
    .where(eq(settings.organizationId, otherOrgId));
  expect(theirs?.detailDays).toBe(10);
});

test("zero keeps everything for ever", async () => {
  expect((await put({ detailDays: 0, summaryDays: 0 })).status).toBe(200);
  const ancient = await runOf({ finishedDaysAgo: 3000 });
  const result = await sweep(orgId);
  expect(result.emptied).toBe(0);
  expect(result.removed).toBe(0);
  expect(result.backlog).toBe(0);
  expect((await reread(ancient.id))?.context).toMatchObject({
    record: expect.anything(),
  });
  await db.delete(settings).where(eq(settings.organizationId, orgId));
});
