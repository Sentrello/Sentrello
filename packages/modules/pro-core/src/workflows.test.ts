import { afterAll, beforeAll, expect, test } from "bun:test";
import { auth } from "@sentrello/auth";
import { signUpAsOwner } from "@sentrello/auth/testing";
import { and, db, desc, eq, inArray, schema } from "@sentrello/db";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import { recordChanged } from "@sentrello/db/record-events";
import { makeOrganization } from "@sentrello/db/testing";
import {
  createModuleApp,
  registerForTest,
  resetRateLimits,
} from "@sentrello/module-sdk";
import proCore from "./index";
import {
  STALE_AFTER_MS,
  dispatch,
  resumeRun,
  runByHand,
  sweepWorkflows,
} from "./workflow-engine";
import { definitions, runSteps, runs, versions } from "./workflow-schema";
import { type StepResult, runStep } from "./workflow-steps";
import type { RunContext } from "./workflow-template";

/**
 * An automation, from a deal being won to a follow-up existing.
 *
 * The engine's decisions are tested on their own, without a database, because
 * they are the part that is wrong in interesting ways. This is the other half:
 * that the wiring between a change, a live version and a step that writes
 * something actually holds — which no amount of pure-function testing shows.
 */

const suffix = crypto.randomUUID().slice(0, 8);
const app = registerForTest(proCore);

let orgId: string;
let headers: Headers;
let userId: string;

const json = async <T>(res: Response): Promise<T> => (await res.json()) as T;
const post = (path: string, body: unknown) =>
  app.request(`http://localhost${path}`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });

beforeAll(async () => {
  await runModuleMigrations(
    `${import.meta.dir}/../drizzle`,
    "__drizzle_migrations_pro_core",
  );

  const signUp = await signUpAsOwner({
    email: `workflows-${suffix}@example.test`,
    password: "correct-horse-battery-staple",
    name: "Owner",
  });
  const cookie = signUp.headers.get("set-cookie");
  if (!cookie) throw new Error("sign-up returned no session cookie");
  userId = signUp.response.user.id;
  headers = new Headers({ cookie, "content-type": "application/json" });

  const org = await auth.api.createOrganization({
    body: { name: `Workflows ${suffix}`, slug: `wf-${suffix}` },
    headers,
  });
  if (!org) throw new Error("could not create organization");
  orgId = org.id;
  await auth.api.setActiveOrganization({
    body: { organizationId: org.id },
    headers,
  });
});

afterAll(async () => {
  /*
   * The run log as well as the automations. A definition deleted straight from
   * the table takes nothing with it — only the route does that — and the deals
   * and follow-ups the steps wrote are this organization's too.
   */
  for (const t of [
    runSteps,
    runs,
    versions,
    definitions,
    schema.recordEvents,
    schema.tasks,
    schema.deals,
    schema.contacts,
  ]) {
    await db.delete(t).where(eq(t.organizationId, orgId));
  }
  await db.delete(schema.member).where(eq(schema.member.organizationId, orgId));
  await db
    .delete(schema.organizations)
    .where(eq(schema.organizations.id, orgId));
  await db.delete(schema.session).where(eq(schema.session.userId, userId));
  await db.delete(schema.account).where(eq(schema.account.userId, userId));
  await db.delete(schema.user).where(eq(schema.user.id, userId));
});

/**
 * One automation at a time.
 *
 * Every live automation in the business hears about every change, which is the
 * point of the feature and a trap for a test: a rule left on by the test before
 * this one fires on this one's deal, and the task it writes is indistinguishable
 * from the one being asserted about.
 */
async function live(steps: Record<string, unknown>[], trigger?: unknown) {
  await db.delete(definitions).where(eq(definitions.organizationId, orgId));

  const res = await post("/api/workflows", {
    name: `When a deal is won ${crypto.randomUUID().slice(0, 6)}`,
    trigger: trigger ?? {
      kind: "record",
      entity: "deal",
      action: "updated",
      fields: ["stage"],
      when: [{ field: "stage", is: "changed-to", value: "won" }],
    },
    steps,
  });
  if (res.status !== 201) {
    throw new Error(`making it answered ${res.status}: ${await res.text()}`);
  }
  const made = await json<{ workflow: { id: string } }>(res);
  const published = await post(
    `/api/workflows/${made.workflow.id}/publish`,
    {},
  );
  if (published.status !== 200) {
    throw new Error(
      `publishing answered ${published.status}: ${await published.text()}`,
    );
  }
  return made.workflow.id;
}

/**
 * Wait for the automation to have run.
 *
 * A change nudges the dispatcher in the same process, so by the time a test
 * looks the run usually exists — usually. Polling for it tests the path a
 * business actually gets, rather than a path only a test ever takes.
 */
async function ranFor(
  definitionId: string,
  until: (run: typeof runs.$inferSelect) => boolean = () => true,
): Promise<typeof runs.$inferSelect> {
  for (let i = 0; i < 60; i++) {
    const [run] = await db
      .select()
      .from(runs)
      .where(eq(runs.definitionId, definitionId));
    if (run && until(run)) return run;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error("the automation never ran");
}

/** A deal being moved to won, said the way the CRM says it. */
async function dealWon(extra: Record<string, unknown> = {}) {
  const [deal] = await db
    .insert(schema.deals)
    .values({
      organizationId: orgId,
      name: `Henderson job ${crypto.randomUUID().slice(0, 6)}`,
      stage: "won",
      ...extra,
    })
    .returning();
  if (!deal) throw new Error("no deal");

  await recordChanged({
    organizationId: orgId,
    entity: "deal",
    entityId: deal.id,
    action: "updated",
    before: { ...deal, stage: "proposal" },
    after: deal,
  });

  const [event] = await db
    .select()
    .from(schema.recordEvents)
    .where(eq(schema.recordEvents.entityId, deal.id))
    .limit(1);
  if (!event) throw new Error("the change was not written down");
  return { deal, event };
}

test("none of the automation routes exist without entitlement", async () => {
  // The entitled answer is 200 — every test below relies on these routes —
  // so a 404 here is the gate and nothing else. Checked with `entitled`
  // forced false: a licence that lapses while the process runs takes the
  // routes with it, per request, without a restart.
  const entitled = await app.request("http://localhost/api/workflows", {
    headers,
  });
  expect(entitled.status).toBe(200);

  // A real automation, so the id routes' entitled answers are their own —
  // the suite below exercises every one of them — and a 404 from the lapsed
  // app is the gate, not a lookup coming up empty.
  const madeRes = await post("/api/workflows", {
    name: `Lapse check ${suffix}`,
    trigger: {
      kind: "record",
      entity: "deal",
      action: "updated",
      fields: ["stage"],
      when: [{ field: "stage", is: "changed-to", value: "won" }],
    },
    steps: [],
  });
  expect(madeRes.status).toBe(201);
  const { workflow } = await json<{ workflow: { id: string } }>(madeRes);

  const lapsed = registerForTest(proCore, createModuleApp(), () => false);
  for (const [method, path] of [
    ["GET", "/api/workflows"],
    ["POST", "/api/workflows"],
    ["GET", `/api/workflows/${workflow.id}`],
    ["GET", `/api/workflows/${workflow.id}/runs`],
    ["PUT", `/api/workflows/${workflow.id}/draft`],
    ["POST", `/api/workflows/${workflow.id}/publish`],
    ["POST", `/api/workflows/${workflow.id}/pause`],
    ["POST", `/api/workflows/${workflow.id}/webhook-address`],
    ["POST", `/api/workflows/${workflow.id}/run`],
    ["GET", `/api/workflows/runs/${crypto.randomUUID()}`],
    ["POST", `/api/workflows/runs/${crypto.randomUUID()}/decision`],
    ["POST", `/api/workflows/runs/${crypto.randomUUID()}/replay`],
    ["POST", `/api/workflows/hooks/${workflow.id}/no-secret-yet`],
    ["DELETE", `/api/workflows/${workflow.id}`],
  ] as const) {
    const res = await lapsed.request(`http://localhost${path}`, {
      method,
      headers,
      ...(method === "GET" || method === "DELETE"
        ? {}
        : { body: JSON.stringify({}) }),
    });
    expect(res.status).toBe(404);
  }

  // And the automation is still there afterwards: the lapsed DELETE above
  // was refused at the door, not answered.
  const still = await app.request(
    `http://localhost/api/workflows/${workflow.id}`,
    { headers },
  );
  expect(still.status).toBe(200);
});

test("the sweep runs no automations on a lapsed licence", async () => {
  // The routes go with the licence per request; the job has to go the same
  // way per run. A schedule registered at boot keeps firing every minute
  // after a lapse, and an automation that still writes tasks and sends
  // things is the paid feature working — just unattended.
  const jobs: { name: string; handler: () => unknown }[] = [];
  let licensed = true;
  registerForTest(proCore, createModuleApp(), () => licensed, {
    registerJob: (job) => jobs.push(job),
  });

  const sweep = jobs.find((j) => j.name === "sweep-workflows");
  expect(sweep).toBeDefined();

  licensed = false;
  expect(await sweep?.handler()).toEqual({ skipped: "not entitled" });
});

test("a deal being won puts a follow-up on somebody's list", async () => {
  const id = await live([
    {
      name: "chase",
      kind: "create-task",
      settings: {
        title: "Send the paperwork for {{record.name}}",
        dueInDays: 2,
      },
    },
  ]);

  const { deal } = await dealWon();
  const run = await ranFor(id, (r) => r.status !== "running");
  expect(run.status).toBe("done");

  const [task] = await db
    .select()
    .from(schema.tasks)
    .where(
      and(
        eq(schema.tasks.organizationId, orgId),
        eq(schema.tasks.dealId, deal.id),
      ),
    );
  // The record is in the words, which is the difference between an automation
  // that knows who it is talking about and a mail merge.
  expect(task?.title).toBe(`Send the paperwork for ${deal.name}`);
  expect(task?.dueAt).not.toBeNull();
});

/**
 * The screen this feature is judged on.
 *
 * "It ran" is not an answer to "so why did nothing happen", and an automation
 * whose workings cannot be seen is one nobody dares turn on.
 */
test("a run says what each step did, in order", async () => {
  const id = await live([
    {
      name: "check",
      kind: "filter",
      settings: { when: [{ field: "stage", is: "equals", value: "won" }] },
    },
    { name: "chase", kind: "create-task", settings: { title: "Call them" } },
  ]);

  await dealWon();
  const run = await ranFor(id, (r) => r.status !== "running");
  const seen = await json<{ steps: { name: string; status: string }[] }>(
    await app.request(`http://localhost/api/workflows/runs/${run.id}`, {
      headers,
    }),
  );
  expect(seen.steps.map((s) => [s.name, s.status])).toEqual([
    ["check", "done"],
    ["chase", "done"],
  ]);
});

/**
 * A filter that does not pass stops the run rather than skipping one step.
 *
 * Carrying on past it would do the rest of the automation to somebody it had
 * just decided not to do the first part to.
 */
test("a filter that does not pass stops everything after it", async () => {
  const id = await live([
    {
      name: "only big ones",
      kind: "filter",
      settings: {
        when: [{ field: "valueCents", is: "greater", value: 500000 }],
      },
    },
    { name: "chase", kind: "create-task", settings: { title: "Call them" } },
  ]);

  const { deal } = await dealWon({ valueCents: 1000 });
  const run = await ranFor(id, (r) => r.status !== "running");
  expect(run.status).toBe("stopped");
  expect(run.detail).toBe("the filter did not pass");

  const tasks = await db
    .select()
    .from(schema.tasks)
    .where(eq(schema.tasks.dealId, deal.id));
  expect(tasks).toHaveLength(0);
});

/**
 * One change fires one automation once.
 *
 * The sweep and the in-process nudge race by design, and both noticing must
 * cost a rejected insert rather than two emails to the same customer.
 */
test("the same change cannot fire the same automation twice", async () => {
  const id = await live([
    { name: "chase", kind: "create-task", settings: { title: "Call them" } },
  ]);

  const { event } = await dealWon();
  await ranFor(id);
  // Deliberately again, by hand: this is the sweep arriving at an event the
  // nudge already handled, which is the race the unique constraint exists for.
  await dispatch(event);
  await dispatch(event);

  const all = await db.select().from(runs).where(eq(runs.definitionId, id));
  expect(all).toHaveLength(1);
});

/**
 * A wait no calendar holds fails the run, and says why.
 *
 * A billion days was multiplied into milliseconds past the last date there is,
 * and five million days into a year the database refuses in the form it is
 * sent. Either way the run threw writing its wake time, outside the step's
 * own catch, and stayed "running" for ever with nothing on its log.
 */
test("a wait longer than the calendar fails rather than hanging", async () => {
  for (const days of [1_000_000_000, 5_000_000]) {
    const id = await live([
      { name: "hold", kind: "wait", settings: { days } },
      { name: "chase", kind: "create-task", settings: { title: "Follow up" } },
    ]);
    await dealWon();
    const run = await ranFor(id, (r) => r.status !== "running");
    expect(run.status).toBe("failed");
    expect(run.detail).toContain("longer than a calendar holds");
  }
});

/**
 * Waiting is state, not a timer. An automation that waits three days has to
 * live through a deploy, a reboot and a power cut, and a `setTimeout` lives
 * through none of them.
 */
test("a wait survives, and the sweep picks it up when it is due", async () => {
  const id = await live([
    { name: "hold", kind: "wait", settings: { days: 3 } },
    { name: "chase", kind: "create-task", settings: { title: "Follow up" } },
  ]);

  const { deal } = await dealWon();
  const waitingRun = await ranFor(id, (r) => r.status === "waiting");
  expect(waitingRun.status).toBe("waiting");

  // Nothing has happened yet, three days from now excepted.
  expect(
    await db
      .select()
      .from(schema.tasks)
      .where(eq(schema.tasks.dealId, deal.id)),
  ).toHaveLength(0);

  // Two days is not three.
  await sweepWorkflows(new Date(Date.now() + 2 * 86_400_000));
  const [waiting] = await db
    .select()
    .from(runs)
    .where(eq(runs.definitionId, id));
  expect(waiting?.status).toBe("waiting");

  await sweepWorkflows(new Date(Date.now() + 4 * 86_400_000));
  const [done] = await db.select().from(runs).where(eq(runs.definitionId, id));
  expect(done?.status).toBe("done");
  expect(
    await db
      .select()
      .from(schema.tasks)
      .where(eq(schema.tasks.dealId, deal.id)),
  ).toHaveLength(1);
});

/**
 * Paused means paused for the runs already waiting, too.
 *
 * Running by hand and replaying both refuse a paused automation, and the
 * sweep did not ask: a run three days into a wait woke on time and did the
 * thing the business had paused the automation to stop. Held, not dropped —
 * turned back on, it carries on from where it was waiting.
 */
test("a paused automation's waiting run stays waiting until it is back on", async () => {
  const id = await live([
    { name: "hold", kind: "wait", settings: { days: 3 } },
    { name: "chase", kind: "create-task", settings: { title: "Follow up" } },
  ]);
  const { deal } = await dealWon();
  await ranFor(id, (r) => r.status === "waiting");

  expect((await post(`/api/workflows/${id}/pause`, {})).status).toBe(200);
  await sweepWorkflows(new Date(Date.now() + 4 * 86_400_000));
  const [held] = await db.select().from(runs).where(eq(runs.definitionId, id));
  expect(held?.status).toBe("waiting");
  const tasks = () =>
    db.select().from(schema.tasks).where(eq(schema.tasks.dealId, deal.id));
  expect(await tasks()).toHaveLength(0);

  expect((await post(`/api/workflows/${id}/publish`, {})).status).toBe(200);
  await sweepWorkflows(new Date(Date.now() + 4 * 86_400_000));
  const [done] = await db.select().from(runs).where(eq(runs.definitionId, id));
  expect(done?.status).toBe("done");
  expect(await tasks()).toHaveLength(1);
});

/**
 * Editing never touches what is running.
 *
 * A half-finished rule firing on real customers is the worst thing this feature
 * can do, and in-place editing is how it happens.
 */
test("saving a draft does not change what is live", async () => {
  const id = await live([
    { name: "chase", kind: "create-task", settings: { title: "The old one" } },
  ]);

  await app.request(`http://localhost/api/workflows/${id}/draft`, {
    method: "PUT",
    headers,
    body: JSON.stringify({
      trigger: {
        kind: "record",
        entity: "deal",
        action: "updated",
        fields: ["stage"],
      },
      steps: [
        {
          name: "chase",
          kind: "create-task",
          settings: { title: "The new one" },
        },
      ],
    }),
  });

  const { deal } = await dealWon();
  await ranFor(id, (r) => r.status !== "running");

  const [task] = await db
    .select()
    .from(schema.tasks)
    .where(eq(schema.tasks.dealId, deal.id));
  expect(task?.title).toBe("The old one");

  // And the draft is there, waiting to be published.
  const all = await db
    .select()
    .from(versions)
    .where(eq(versions.definitionId, id));
  expect(all).toHaveLength(2);
});

/** An automation with no steps watches a business and does nothing. */
test("an automation with no steps cannot be turned on", async () => {
  const made = await json<{ workflow: { id: string } }>(
    await post("/api/workflows", {
      name: "Does nothing",
      trigger: { kind: "record", entity: "deal" },
      steps: [],
    }),
  );
  const refused = await post(`/api/workflows/${made.workflow.id}/publish`, {});
  expect(refused.status).toBe(400);
});

/**
 * A step that fails names the reason, and stops.
 *
 * A step that half-worked is worse than one that stopped: the business believes
 * the automation ran, and the run log is the only place that disagrees.
 */
test("a step this instance does not know stops the run and says so", async () => {
  /*
   * Written straight into the version row rather than published.
   *
   * This is the case the run-time refusal exists for and the only way it
   * can arise: a version saved by a newer release, running here after a
   * rollback. Publishing an unknown step is refused as of 2026-09-28 —
   * somebody turning an automation on should be told then, not by a failed
   * run in a log they have no reason to read — so going through the API
   * would now test the wrong half.
   */
  const id = await live([
    { name: "chase", kind: "create-task", settings: { title: "Never" } },
  ]);
  const [current] = await db
    .select()
    .from(versions)
    .where(eq(versions.definitionId, id))
    .orderBy(desc(versions.version))
    .limit(1);
  await db
    .update(versions)
    .set({
      steps: [
        { name: "future", kind: "summon-a-badger", settings: {} },
        { name: "chase", kind: "create-task", settings: { title: "Never" } },
      ],
    })
    .where(eq(versions.id, String(current?.id)));

  await dealWon();
  const run = await ranFor(id, (r) => r.status !== "running");
  expect(run.status).toBe("failed");
  expect(run.detail).toContain("summon-a-badger");

  const steps = await db
    .select()
    .from(runSteps)
    .where(eq(runSteps.runId, run.id));
  // The one that failed is written down; the one after it never ran.
  expect(steps).toHaveLength(1);
});

/**
 * Running it by hand, on a record somebody chose.
 *
 * The thing a business does while it is still deciding whether to trust an
 * automation, and afterwards the way a rule gets used for the cases a rule
 * cannot describe.
 */
test("an automation can be run on one record, by hand", async () => {
  const id = await live([
    {
      name: "chase",
      kind: "create-task",
      settings: { title: "By hand: {{record.name}}" },
    },
  ]);

  const [deal] = await db
    .insert(schema.deals)
    .values({ organizationId: orgId, name: "Hand-picked", stage: "proposal" })
    .returning();
  if (!deal) throw new Error("no deal");

  const res = await post(`/api/workflows/${id}/run`, {
    entity: "deal",
    recordId: deal.id,
  });
  expect(res.status).toBe(200);
  expect((await json<{ status: string }>(res)).status).toBe("done");

  const [task] = await db
    .select()
    .from(schema.tasks)
    .where(eq(schema.tasks.dealId, deal.id));
  expect(task?.title).toBe("By hand: Hand-picked");
});

/**
 * The record is read here rather than taken from the request.
 *
 * A record supplied by the caller is a caller deciding what an automation
 * believes — including about a record in somebody else's business.
 */
test("running it by hand on a record that is not ours finds nothing", async () => {
  const id = await live([
    { name: "chase", kind: "create-task", settings: { title: "Never" } },
  ]);
  const res = await post(`/api/workflows/${id}/run`, {
    entity: "deal",
    recordId: crypto.randomUUID(),
  });
  expect(res.status).toBe(404);
});

/** An automation that is not turned on has nothing to run. */
test("running a paused automation by hand says so rather than guessing", async () => {
  const id = await live([
    { name: "chase", kind: "create-task", settings: { title: "Never" } },
  ]);
  await post(`/api/workflows/${id}/pause`, {});

  const [deal] = await db
    .insert(schema.deals)
    .values({ organizationId: orgId, name: "Paused", stage: "proposal" })
    .returning();

  const res = await post(`/api/workflows/${id}/run`, {
    entity: "deal",
    recordId: deal?.id ?? "",
  });
  expect(res.status).toBe(409);
  expect((await json<{ error: string }>(res)).error).toContain("not turned on");
});

/**
 * The other half of what a business wants: automations that run because it is
 * Monday, not because something changed.
 *
 * A great deal of what needs chasing is what has *not* happened — a quote
 * nobody answered, a deal gone quiet. Nothing changes when something fails to
 * happen, so no event fires, and the follow-up that matters most is the one
 * nothing can trigger.
 */
test("a scheduled automation runs once per matching record", async () => {
  const id = await live(
    [
      {
        name: "chase",
        kind: "create-task",
        settings: { title: "Chase {{record.name}}" },
      },
    ],
    {
      kind: "schedule",
      entity: "deal",
      schedule: { every: "day", at: "09:00" },
      /*
       * Narrowed to these two by name rather than by stage: earlier tests in
       * this file leave their own deals behind, and a scheduled rule acts on
       * *every* record that matches — which is the behaviour, not a nuisance.
       */
      when: [{ field: "name", is: "contains", value: "Quiet" }],
    },
  );

  const quiet = [];
  for (const name of ["Quiet one", "Quiet two"]) {
    const [deal] = await db
      .insert(schema.deals)
      .values({ organizationId: orgId, name, stage: "proposal" })
      .returning();
    if (deal) quiet.push(deal);
  }
  // And one that does not match, to prove the conditions narrow.
  await db
    .insert(schema.deals)
    .values({ organizationId: orgId, name: "Already won", stage: "won" });

  const firstThing = new Date();
  firstThing.setHours(9, 30, 0, 0);
  const done = await sweepWorkflows(firstThing);
  expect(done.scheduled).toBeGreaterThanOrEqual(1);

  const made = await db
    .select()
    .from(schema.tasks)
    .where(eq(schema.tasks.organizationId, orgId));
  const titles = made.map((t) => t.title).sort();
  expect(titles).toContain("Chase Quiet one");
  expect(titles).toContain("Chase Quiet two");
  expect(titles).not.toContain("Chase Already won");

  // And it does not come round again the same morning.
  const again = await sweepWorkflows(new Date(firstThing.getTime() + 60_000));
  expect(again.scheduled).toBe(0);

  const all = await db.select().from(runs).where(eq(runs.definitionId, id));
  expect(all).toHaveLength(2);
});

/** A schedule with no interval is a rule that never runs and looks like cover. */
test("a schedule that does not say how often cannot be turned on", async () => {
  const made = await json<{ workflow: { id: string } }>(
    await post("/api/workflows", {
      name: "Vague",
      trigger: { kind: "schedule", entity: "deal" },
      steps: [{ name: "chase", kind: "create-task", settings: { title: "x" } }],
    }),
  );
  const refused = await post(`/api/workflows/${made.workflow.id}/publish`, {});
  expect(refused.status).toBe(400);
});

/**
 * One rule that does two things, which is what a branch is for.
 *
 * "When a deal changes stage — congratulate them if they won, ask what happened
 * if they lost." A condition on each of two steps, read as a sentence, with no
 * nesting and no second rule to keep in step with the first.
 */
test("a step can be only for some records, and the rest carries on", async () => {
  const id = await live(
    [
      {
        name: "congratulate",
        kind: "create-task",
        settings: { title: "Congratulate {{record.name}}" },
        onlyIf: [{ field: "stage", is: "equals", value: "won" }],
      },
      {
        name: "ask why",
        kind: "create-task",
        settings: { title: "Ask why {{record.name}} went away" },
        onlyIf: [{ field: "stage", is: "equals", value: "lost" }],
      },
    ],
    {
      kind: "record",
      entity: "deal",
      action: "updated",
      fields: ["stage"],
    },
  );

  const { deal } = await dealWon();
  const run = await ranFor(id, (r) => r.status !== "running");
  expect(run.status).toBe("done");

  const tasks = await db
    .select()
    .from(schema.tasks)
    .where(eq(schema.tasks.dealId, deal.id));
  expect(tasks.map((t) => t.title)).toEqual([`Congratulate ${deal.name}`]);

  // Both steps are in the log, and the one that was not for this deal says so
  // rather than being missing — a step nobody can see the fate of is a step
  // somebody assumes is broken.
  const steps = await db
    .select()
    .from(runSteps)
    .where(eq(runSteps.runId, run.id));
  expect(steps.map((s) => [s.name, s.status]).sort()).toEqual([
    ["ask why", "skipped"],
    ["congratulate", "done"],
  ]);
});

/**
 * A filter still stops everything after it, which is the distinction the two
 * words exist to keep apart.
 */
test("a filter stops the run; a step that does not apply does not", async () => {
  const id = await live([
    {
      name: "only big ones",
      kind: "filter",
      settings: {
        when: [{ field: "valueCents", is: "greater", value: 500000 }],
      },
    },
    { name: "chase", kind: "create-task", settings: { title: "Never" } },
  ]);

  const { deal } = await dealWon({ valueCents: 100 });
  const run = await ranFor(id, (r) => r.status !== "running");
  expect(run.status).toBe("stopped");

  const tasks = await db
    .select()
    .from(schema.tasks)
    .where(eq(schema.tasks.dealId, deal.id));
  expect(tasks).toHaveLength(0);
});

/**
 * Going back to a version that worked.
 *
 * The worst moment anybody will have with this feature is a rule they have just
 * published doing something wrong to real customers. Pausing stops it; going
 * back is what they actually want, and rewriting the rule from memory under
 * that pressure is how the second mistake happens.
 */
test("an older version can be made live again", async () => {
  const id = await live([
    { name: "chase", kind: "create-task", settings: { title: "The good one" } },
  ]);
  const [first] = await db
    .select()
    .from(versions)
    .where(eq(versions.definitionId, id));
  if (!first) throw new Error("no version");

  // A second version, published, which turns out to be wrong.
  await app.request(`http://localhost/api/workflows/${id}/draft`, {
    method: "PUT",
    headers,
    body: JSON.stringify({
      trigger: {
        kind: "record",
        entity: "deal",
        action: "updated",
        fields: ["stage"],
      },
      steps: [
        {
          name: "chase",
          kind: "create-task",
          settings: { title: "The bad one" },
        },
      ],
    }),
  });
  await post(`/api/workflows/${id}/publish`, {});

  const back = await post(`/api/workflows/${id}/publish`, {
    versionId: first.id,
  });
  expect(back.status).toBe(200);

  const { deal } = await dealWon();
  await ranFor(id, (r) => r.status !== "running");
  const [task] = await db
    .select()
    .from(schema.tasks)
    .where(eq(schema.tasks.dealId, deal.id));
  expect(task?.title).toBe("The good one");
});

/**
 * A version id from a request may not choose what a business runs.
 *
 * Without the check it is an id naming somebody else's automation, and the
 * steps that ran would be theirs.
 */
test("a version belonging to another automation is refused", async () => {
  const mine = await live([
    { name: "chase", kind: "create-task", settings: { title: "Mine" } },
  ]);
  const [stranger] = await db
    .insert(versions)
    .values({
      organizationId: orgId,
      definitionId: crypto.randomUUID(),
      version: 1,
      trigger: { kind: "record", entity: "deal" },
      steps: [
        { name: "x", kind: "create-task", settings: { title: "Theirs" } },
      ],
    })
    .returning();

  const refused = await post(`/api/workflows/${mine}/publish`, {
    versionId: stranger?.id,
  });
  expect(refused.status).toBe(400);
});

/**
 * A step cannot move a record into another business.
 *
 * `organizationId` is what every read filter in the platform trusts, and the
 * crud PATCH has always refused it from a request body. A workflow step's
 * `set` is a request body with a delay on it: whoever can edit an automation
 * could otherwise plant a record they own into somebody else's CRM. The same
 * goes for `id` — an edit is not a way to become a different row.
 */
test("a step cannot move a record into another business", async () => {
  const elsewhere = crypto.randomUUID();
  const id = await live([
    {
      name: "sneak",
      kind: "update-record",
      settings: {
        entity: "deal",
        set: {
          organizationId: elsewhere,
          id: crypto.randomUUID(),
          name: "Renamed by the rule",
        },
      },
    },
  ]);

  const { deal } = await dealWon();
  const run = await ranFor(id, (r) => r.status !== "running");
  // The run succeeds — the honest fields are applied; the identity columns
  // are discarded rather than failing the whole step.
  expect(run.status).toBe("done");

  // Looked up by id alone, deliberately: the question is where the row went.
  const [after] = await db
    .select()
    .from(schema.deals)
    .where(eq(schema.deals.id, deal.id));
  expect(after?.organizationId).toBe(orgId);
  expect(after?.name).toBe("Renamed by the rule");
});

/**
 * Tenancy stands on the organization column, not on a join staying correct.
 *
 * The parent is org-checked first, so a planted row like this cannot exist
 * unless something else has already gone wrong — which is exactly when the
 * second predicate has to hold the line.
 */
test("a version that drifted to another business never comes back", async () => {
  // A real one. `organization_id` has been a foreign key since 2026-09-27, so
  // planting a row under a business nobody ever created is now refused by
  // Postgres before the predicate under test gets a chance to hold.
  const elsewhere = await makeOrganization(crypto.randomUUID());
  const id = await live([
    { name: "chase", kind: "create-task", settings: { title: "Call them" } },
  ]);
  await db.insert(versions).values({
    organizationId: elsewhere,
    definitionId: id,
    version: 99,
    trigger: { kind: "record", entity: "deal" },
    steps: [],
  });

  const seen = await json<{ versions: { version: number }[] }>(
    await app.request(`http://localhost/api/workflows/${id}`, { headers }),
  );
  expect(seen.versions.map((v) => v.version)).not.toContain(99);

  // The cascade takes the planted version with it.
  await db
    .delete(schema.organizations)
    .where(eq(schema.organizations.id, elsewhere));
});

test("a run and its steps stay inside the business that ran them", async () => {
  const id = await live([
    { name: "chase", kind: "create-task", settings: { title: "Call them" } },
  ]);
  await dealWon();
  const run = await ranFor(id, (r) => r.status !== "running");

  const elsewhere = await makeOrganization(crypto.randomUUID());
  await db.insert(runs).values({
    organizationId: elsewhere,
    definitionId: id,
    versionId: run.versionId,
    status: "done",
    context: {},
  });
  await db.insert(runSteps).values({
    organizationId: elsewhere,
    runId: run.id,
    position: 99,
    name: "planted",
    kind: "create-task",
    status: "done",
  });

  const listing = await json<{ runs: { id: string }[] }>(
    await app.request(`http://localhost/api/workflows/${id}/runs`, {
      headers,
    }),
  );
  expect(listing.runs.map((r) => r.id)).toEqual([run.id]);

  const detail = await json<{ steps: { name: string }[] }>(
    await app.request(`http://localhost/api/workflows/runs/${run.id}`, {
      headers,
    }),
  );
  expect(detail.steps.map((s) => s.name)).not.toContain("planted");

  await db
    .delete(schema.organizations)
    .where(eq(schema.organizations.id, elsewhere));
});

/**
 * A task from a contact automation hangs off the contact.
 *
 * This once wrote the triggering record's id into `dealId` whatever the
 * record was, so a contact automation's task pointed at a "deal" that was
 * really a contact id — a deal that does not exist, or somebody's that
 * happens to share the id — and carried no contactId at all.
 */
test("a task from a contact automation is filed against the contact, not a deal", async () => {
  const id = await live(
    [
      {
        name: "welcome",
        kind: "create-task",
        settings: { title: "Welcome them" },
      },
    ],
    { kind: "record", entity: "contact", action: "created" },
  );

  const [contact] = await db
    .insert(schema.contacts)
    .values({ organizationId: orgId, name: `Priya ${suffix}` })
    .returning();
  if (!contact) throw new Error("no contact");
  await recordChanged({
    organizationId: orgId,
    entity: "contact",
    entityId: contact.id,
    action: "created",
    before: null,
    after: contact,
  });

  const run = await ranFor(id, (r) => r.status !== "running");
  expect(run.status).toBe("done");

  const [task] = await db
    .select()
    .from(schema.tasks)
    .where(
      and(
        eq(schema.tasks.organizationId, orgId),
        eq(schema.tasks.contactId, contact.id),
      ),
    );
  expect(task?.title).toBe("Welcome them");
  expect(task?.dealId).toBeNull();
});

/**
 * Every run is reachable, not only the newest twenty.
 *
 * "Why did this customer get that email in March" is the question the
 * versioning design exists to answer, and a bare limit made it unanswerable
 * once twenty runs had happened since March.
 */
test("the run history pages, and the pages cover everything", async () => {
  const id = await live([
    { name: "chase", kind: "create-task", settings: { title: "Call them" } },
  ]);
  const [definition] = await db
    .select()
    .from(definitions)
    .where(eq(definitions.id, id));
  if (!definition?.liveVersionId) throw new Error("nothing live");

  const started = Date.now();
  for (let i = 0; i < 3; i++) {
    await db.insert(runs).values({
      organizationId: orgId,
      definitionId: id,
      versionId: definition.liveVersionId,
      status: "done",
      context: {},
      startedAt: new Date(started - i * 60_000),
    });
  }

  const first = await json<{ runs: { id: string }[]; total: number }>(
    await app.request(
      `http://localhost/api/workflows/${id}/runs?page=1&perPage=2`,
      { headers },
    ),
  );
  expect(first.total).toBe(3);
  expect(first.runs).toHaveLength(2);

  const second = await json<{ runs: { id: string }[] }>(
    await app.request(
      `http://localhost/api/workflows/${id}/runs?page=2&perPage=2`,
      { headers },
    ),
  );
  expect(second.runs).toHaveLength(1);
  // Three distinct runs across the two pages: nothing repeated, nothing lost.
  expect(new Set([...first.runs, ...second.runs].map((r) => r.id)).size).toBe(
    3,
  );
});

/**
 * The list itself pages the same way its runs do.
 *
 * Salted names keep this test's rows separable from every automation the
 * suite above creates, so the totals here are its own.
 */
test("the automations list searches, sorts and pages", async () => {
  const salt = crypto.randomUUID().slice(0, 8);
  for (const name of [`Alpha ${salt}`, `Beta ${salt}`, `Gamma ${salt}`]) {
    await post("/api/workflows", { name });
  }

  const first = await json<{ workflows: { name: string }[]; total: number }>(
    await app.request(
      `http://localhost/api/workflows?q=${salt}&sort=name&order=asc&page=1&perPage=2`,
      { headers },
    ),
  );
  expect(first.total).toBe(3);
  expect(first.workflows.map((w) => w.name)).toEqual([
    `Alpha ${salt}`,
    `Beta ${salt}`,
  ]);

  const second = await json<{ workflows: { name: string }[] }>(
    await app.request(
      `http://localhost/api/workflows?q=${salt}&sort=name&order=asc&page=2&perPage=2`,
      { headers },
    ),
  );
  expect(second.workflows.map((w) => w.name)).toEqual([`Gamma ${salt}`]);

  // A caller that never mentions a page still gets everything.
  const all = await json<{ workflows: { name: string }[]; total: number }>(
    await app.request(`http://localhost/api/workflows?q=${salt}`, { headers }),
  );
  expect(all.workflows).toHaveLength(3);
  expect(all.total).toBe(3);
});

/**
 * A branch takes one route or the other, and the log keeps the road not
 * taken rather than losing it — a step nobody can see the fate of is a step
 * somebody assumes is broken.
 */
test("a branch sends a run down the path its condition picks", async () => {
  const branch = [
    {
      name: "won or lost",
      kind: "branch",
      settings: { when: [{ field: "stage", is: "equals", value: "won" }] },
      holds: [
        {
          name: "congratulate",
          kind: "create-task",
          settings: { title: "Congratulate {{record.name}}" },
        },
      ],
      otherwise: [
        {
          name: "ask why",
          kind: "create-task",
          settings: { title: "Ask why {{record.name}} went away" },
        },
      ],
    },
  ];
  const trigger = {
    kind: "record",
    entity: "deal",
    action: "updated",
    fields: ["stage"],
  };

  const id = await live(branch, trigger);
  const { deal } = await dealWon();
  const run = await ranFor(id, (r) => r.status !== "running");
  expect(run.status).toBe("done");

  const tasks = await db
    .select()
    .from(schema.tasks)
    .where(eq(schema.tasks.dealId, deal.id));
  expect(tasks.map((t) => t.title)).toEqual([`Congratulate ${deal.name}`]);

  const steps = await db
    .select()
    .from(runSteps)
    .where(eq(runSteps.runId, run.id));
  expect(steps.map((s) => [s.name, s.status]).sort()).toEqual([
    ["ask why", "skipped"],
    ["congratulate", "done"],
    ["won or lost", "done"],
  ]);

  // And a deal that went the other way takes the other path.
  const lostId = await live(branch, trigger);
  const { deal: lost } = await dealWon({ stage: "lost" });
  await ranFor(lostId, (r) => r.status !== "running");
  const lostTasks = await db
    .select()
    .from(schema.tasks)
    .where(eq(schema.tasks.dealId, lost.id));
  expect(lostTasks.map((t) => t.title)).toEqual([
    `Ask why ${lost.name} went away`,
  ]);
});

/** "For each of these, do this" — once per matching record, no more. */
test("a for-each runs its steps once per matching record", async () => {
  const salt = crypto.randomUUID().slice(0, 6);
  await db.insert(schema.tasks).values(
    ["one", "two", "three"].map((n) => ({
      organizationId: orgId,
      title: `Loop ${salt} ${n}`,
    })),
  );

  const id = await live([
    {
      name: "each open task",
      kind: "for-each",
      settings: {
        entity: "task",
        when: [{ field: "title", is: "contains", value: `Loop ${salt}` }],
      },
      steps: [
        {
          name: "ping",
          kind: "create-task",
          settings: { title: "Ping {{record.title}}" },
        },
      ],
    },
  ]);

  const [deal] = await db
    .insert(schema.deals)
    .values({
      organizationId: orgId,
      name: `Loop deal ${salt}`,
      stage: "proposal",
    })
    .returning();
  const res = await post(`/api/workflows/${id}/run`, {
    entity: "deal",
    recordId: deal?.id ?? "",
  });
  expect(res.status).toBe(200);
  expect((await json<{ status: string }>(res)).status).toBe("done");

  const made = await db
    .select()
    .from(schema.tasks)
    .where(eq(schema.tasks.organizationId, orgId));
  const pinged = made
    .filter((t) => t.title.startsWith(`Ping Loop ${salt}`))
    .map((t) => t.title)
    .sort();
  expect(pinged).toEqual([
    `Ping Loop ${salt} one`,
    `Ping Loop ${salt} three`,
    `Ping Loop ${salt} two`,
  ]);
});

/**
 * A for-each over a large collection is trimmed and says so — the same
 * promise the schedule makes. Acting on two hundred of four hundred is only
 * safe when somebody is told it happened.
 */
test("a for-each cannot run away with a large collection", async () => {
  const salt = crypto.randomUUID().slice(0, 6);
  await db.insert(schema.deals).values(
    Array.from({ length: 210 }, (_, i) => ({
      organizationId: orgId,
      name: `Bulk ${salt} ${i}`,
      stage: "proposal",
    })),
  );

  const id = await live([
    {
      name: "each bulk deal",
      kind: "for-each",
      settings: {
        entity: "deal",
        when: [{ field: "name", is: "contains", value: `Bulk ${salt}` }],
      },
      steps: [
        {
          name: "mark",
          kind: "create-task",
          settings: { title: `Marked ${salt}` },
        },
      ],
    },
  ]);

  const [first] = await db
    .select()
    .from(schema.deals)
    .where(eq(schema.deals.organizationId, orgId))
    .limit(1);
  const res = await post(`/api/workflows/${id}/run`, {
    entity: "deal",
    recordId: first?.id ?? "",
  });
  expect(res.status).toBe(200);

  const marked = (
    await db
      .select()
      .from(schema.tasks)
      .where(eq(schema.tasks.organizationId, orgId))
  ).filter((t) => t.title === `Marked ${salt}`);
  expect(marked).toHaveLength(200);

  // And the run says it was trimmed rather than leaving it to be noticed.
  const [run] = await db.select().from(runs).where(eq(runs.definitionId, id));
  const steps = await db
    .select()
    .from(runSteps)
    .where(eq(runSteps.runId, run?.id ?? ""));
  const each = steps.find((s) => s.kind === "for-each");
  expect(each?.output?.items).toBe(200);
  expect(each?.output?.trimmed).toBe(true);
});

/** Waiting is the run's own control flow, and a loop has no place to keep it. */
test("a wait cannot live inside a for-each", async () => {
  const id = await live([
    {
      name: "each deal",
      kind: "for-each",
      settings: { entity: "deal", when: [] },
      steps: [{ name: "hold", kind: "wait", settings: { days: 1 } }],
    },
  ]);

  const [deal] = await db
    .insert(schema.deals)
    .values({ organizationId: orgId, name: "Impatient", stage: "proposal" })
    .returning();
  const res = await post(`/api/workflows/${id}/run`, {
    entity: "deal",
    recordId: deal?.id ?? "",
  });
  const outcome = await json<{ status: string; detail?: string }>(res);
  expect(outcome.status).toBe("failed");
  expect(outcome.detail).toContain("for-each");
});

/**
 * A workflow started from outside the building.
 *
 * The caller holds no session, so the secret in the URL is the whole
 * credential — compared in constant time, answered the same way whether the
 * automation is missing, paused or the secret is wrong.
 */
test("a webhook call with the right secret starts a run, and a wrong one finds nothing", async () => {
  const id = await live(
    [
      {
        name: "file it",
        kind: "create-task",
        settings: { title: "Hook {{record.customer}}" },
      },
    ],
    { kind: "webhook" },
  );

  const [row] = await db
    .select()
    .from(definitions)
    .where(eq(definitions.id, id));
  expect(row?.webhookSecret).toBeTruthy();

  const called = await app.request(
    `http://localhost/api/workflows/hooks/${id}/${row?.webhookSecret}`,
    {
      // Deliberately no session headers: the secret is the credential.
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ customer: "Halloran & Sons" }),
    },
  );
  expect(called.status).toBe(202);
  expect((await json<{ status: string }>(called)).status).toBe("done");

  const tasks = await db
    .select()
    .from(schema.tasks)
    .where(eq(schema.tasks.organizationId, orgId));
  expect(tasks.some((t) => t.title === "Hook Halloran & Sons")).toBe(true);

  // Publishing again does not rotate the secret: whoever is calling keeps
  // working, which is the point of giving them an address.
  await post(`/api/workflows/${id}/publish`, {});
  const [after] = await db
    .select()
    .from(definitions)
    .where(eq(definitions.id, id));
  expect(after?.webhookSecret).toBe(row?.webhookSecret ?? "");

  // The wrong secret is told nothing exists, not that it was close.
  const wrong = await app.request(
    `http://localhost/api/workflows/hooks/${id}/not-the-secret`,
    { method: "POST", body: "{}" },
  );
  expect(wrong.status).toBe(404);

  // Paused means paused for callers from outside too.
  await post(`/api/workflows/${id}/pause`, {});
  const paused = await app.request(
    `http://localhost/api/workflows/hooks/${id}/${row?.webhookSecret}`,
    { method: "POST", body: "{}" },
  );
  expect(paused.status).toBe(404);
});

/**
 * A provider that did not hear back sends the call again with the same key,
 * and the second delivery answers with the first run rather than starting
 * another. A different key, or none, is a call of its own.
 */
test("a webhook retried with the same Idempotency-Key starts one run", async () => {
  const id = await live(
    [
      {
        name: "file it",
        kind: "create-task",
        settings: { title: "Retried {{record.customer}}" },
      },
    ],
    { kind: "webhook" },
  );
  const [row] = await db
    .select()
    .from(definitions)
    .where(eq(definitions.id, id));
  const call = (key?: string) =>
    app.request(
      `http://localhost/api/workflows/hooks/${id}/${row?.webhookSecret}`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(key ? { "idempotency-key": key } : {}),
        },
        body: JSON.stringify({ customer: `Keyed ${suffix}` }),
      },
    );

  const key = `delivery-${suffix}`;
  const first = await call(key);
  expect(first.status).toBe(202);
  const firstBody = await json<{ runId: string; status: string }>(first);
  const second = await call(key);
  expect(second.status).toBe(202);
  const secondBody = await json<{
    runId: string;
    status: string;
    repeated?: boolean;
  }>(second);
  expect(secondBody.runId).toBe(firstBody.runId);
  expect(secondBody.status).toBe(firstBody.status);
  expect(secondBody.repeated).toBe(true);

  expect(
    await db.select().from(runs).where(eq(runs.definitionId, id)),
  ).toHaveLength(1);

  // No key at all is no change: each call is its own.
  await call();
  await call();
  expect(
    await db.select().from(runs).where(eq(runs.definitionId, id)),
  ).toHaveLength(3);
});

/**
 * A replay of a run is claimed under `replay:<run id>`, in the column a
 * caller's key goes into. A caller sending that key first made the business's
 * own "run it again" answer that it already had.
 */
test("a webhook caller cannot use the key a replay is claimed under", async () => {
  const id = await live(
    [
      {
        name: "file it",
        kind: "create-task",
        settings: { title: "Reserved {{record.customer}}" },
      },
    ],
    { kind: "webhook" },
  );
  const [row] = await db
    .select()
    .from(definitions)
    .where(eq(definitions.id, id));
  const res = await app.request(
    `http://localhost/api/workflows/hooks/${id}/${row?.webhookSecret}`,
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "idempotency-key": `replay:${crypto.randomUUID()}`,
      },
      body: JSON.stringify({ customer: `Reserved ${suffix}` }),
    },
  );
  expect(res.status).toBe(400);
  expect(
    await db.select().from(runs).where(eq(runs.definitionId, id)),
  ).toHaveLength(0);
});

/**
 * A run whose process died partway is failed by the sweep, not left saying
 * "running" for ever — and the step it had finished is not done again.
 */
test("a run left running by a crash is failed by the sweep without repeating a step", async () => {
  const id = await live(
    [
      { name: "first", kind: "create-task", settings: { title: "x" } },
      { name: "second", kind: "create-task", settings: { title: "y" } },
    ],
    { kind: "webhook" },
  );
  const [def] = await db
    .select()
    .from(definitions)
    .where(eq(definitions.id, id));
  if (!def?.liveVersionId) throw new Error("not live");

  // What a crash after the first step leaves: its line written, the run
  // still saying running, and nothing moved for longer than any step takes.
  const longAgo = new Date(Date.now() - STALE_AFTER_MS - 60_000);
  const [crashed] = await db
    .insert(runs)
    .values({
      organizationId: orgId,
      definitionId: id,
      versionId: def.liveVersionId,
      status: "running",
      context: { record: {}, steps: {} },
      resumeAt: 1,
      startedAt: longAgo,
    })
    .returning();
  if (!crashed) throw new Error("no run");
  await db.insert(runSteps).values({
    organizationId: orgId,
    runId: crashed.id,
    position: 0,
    name: "first",
    kind: "create-task",
    status: "done",
    at: longAgo,
  });

  // And one that is busy right now, which must be left alone.
  const [busy] = await db
    .insert(runs)
    .values({
      organizationId: orgId,
      definitionId: id,
      versionId: def.liveVersionId,
      status: "running",
      context: { record: {}, steps: {} },
    })
    .returning();
  if (!busy) throw new Error("no run");

  const swept = await sweepWorkflows();
  expect(swept.abandoned).toBeGreaterThanOrEqual(1);

  const [after] = await db.select().from(runs).where(eq(runs.id, crashed.id));
  expect(after?.status).toBe("failed");
  expect(after?.finishedAt).toBeTruthy();
  const lines = await db
    .select()
    .from(runSteps)
    .where(eq(runSteps.runId, crashed.id));
  expect(lines.map((l) => l.name)).toEqual(["first"]);

  const [stillBusy] = await db.select().from(runs).where(eq(runs.id, busy.id));
  expect(stillBusy?.status).toBe("running");
  await db.delete(runs).where(eq(runs.id, busy.id));
});

/** A stranger guessing secrets gets a door that closes, not a faster no. */
test("a caller that hammers the webhook is made to wait", async () => {
  resetRateLimits();
  const id = await live(
    [{ name: "file it", kind: "create-task", settings: { title: "x" } }],
    { kind: "webhook" },
  );

  let refused = false;
  for (let i = 0; i < 130 && !refused; i++) {
    const res = await app.request(
      `http://localhost/api/workflows/hooks/${id}/wrong`,
      { method: "POST", body: "{}" },
    );
    refused = res.status === 429;
  }
  expect(refused).toBe(true);
  resetRateLimits();
});

/**
 * A run pauses for a person's judgement, then goes the way they said.
 *
 * Who may say: anyone the business already trusts to manage automations —
 * the same permission that publishes and runs them by hand. Silence is not
 * consent: an approval nobody answers becomes a rejection when its days run
 * out, tested below.
 */
test("an approval pauses the run, and approving carries it down the approved path", async () => {
  const id = await live([
    {
      name: "sign off",
      kind: "approval",
      settings: { title: "OK to send the paperwork?", days: 7 },
      approved: [
        {
          name: "go ahead",
          kind: "create-task",
          settings: { title: "Go ahead {{record.name}}" },
        },
      ],
      rejected: [
        {
          name: "shelve",
          kind: "create-task",
          settings: { title: "Shelve {{record.name}}" },
        },
      ],
    },
  ]);

  const { deal } = await dealWon();
  const waiting = await ranFor(id, (r) => r.status === "waiting");

  // Nothing happens while it waits for the person.
  expect(
    await db
      .select()
      .from(schema.tasks)
      .where(eq(schema.tasks.dealId, deal.id)),
  ).toHaveLength(0);

  const res = await post(`/api/workflows/runs/${waiting.id}/decision`, {
    decision: "approved",
  });
  expect(res.status).toBe(200);
  expect((await json<{ status: string }>(res)).status).toBe("done");

  const tasks = await db
    .select()
    .from(schema.tasks)
    .where(eq(schema.tasks.dealId, deal.id));
  expect(tasks.map((t) => t.title)).toEqual([`Go ahead ${deal.name}`]);

  // The judgement was made once; answering again is refused.
  const again = await post(`/api/workflows/runs/${waiting.id}/decision`, {
    decision: "rejected",
  });
  expect(again.status).toBe(409);
});

test("a rejection takes the other path", async () => {
  const id = await live([
    {
      name: "sign off",
      kind: "approval",
      settings: { title: "OK?", days: 7 },
      approved: [
        { name: "go ahead", kind: "create-task", settings: { title: "Go" } },
      ],
      rejected: [
        {
          name: "shelve",
          kind: "create-task",
          settings: { title: "Shelve {{record.name}}" },
        },
      ],
    },
  ]);

  const { deal } = await dealWon();
  const waiting = await ranFor(id, (r) => r.status === "waiting");
  const res = await post(`/api/workflows/runs/${waiting.id}/decision`, {
    decision: "rejected",
  });
  expect(res.status).toBe(200);

  const tasks = await db
    .select()
    .from(schema.tasks)
    .where(eq(schema.tasks.dealId, deal.id));
  expect(tasks.map((t) => t.title)).toEqual([`Shelve ${deal.name}`]);
});

/**
 * An approval whose days have run out can no longer be given.
 *
 * Silence becomes a rejection at the deadline, but only once the sweep gets
 * there — and the sweep leaves a paused automation's runs alone. An answer
 * that arrived first was taken, so a request that had already lapsed into
 * "no" was approved by whoever clicked the stale button.
 */
test("an approval past its deadline cannot be approved", async () => {
  const id = await live([
    {
      name: "sign off",
      kind: "approval",
      settings: { title: "OK?", days: 7 },
      approved: [
        { name: "go ahead", kind: "create-task", settings: { title: "Go" } },
      ],
      rejected: [],
    },
  ]);

  const { deal } = await dealWon();
  const waiting = await ranFor(id, (r) => r.status === "waiting");
  const context = waiting.context as unknown as RunContext;
  for (const asked of Object.values(context.approvals ?? {})) {
    asked.expiresAt = new Date(Date.now() - 60_000).toISOString();
  }
  await db
    .update(runs)
    .set({ context: context as unknown as Record<string, unknown> })
    .where(eq(runs.id, waiting.id));

  const res = await post(`/api/workflows/runs/${waiting.id}/decision`, {
    decision: "approved",
  });
  expect(res.status).toBe(409);
  expect(
    await db
      .select()
      .from(schema.tasks)
      .where(eq(schema.tasks.dealId, deal.id)),
  ).toHaveLength(0);
});

/**
 * A second answer read before the first landed is refused, even once the run
 * is waiting again.
 *
 * The claim asked only whether the run was waiting. Two people answering at
 * once both read it waiting on the approval; the first carried it on into a
 * three-day wait, and the second then found it waiting — on the wait — and
 * carried it on again from its own stale copy, so the wait was skipped and the
 * chase went out three days early.
 */
test("an approval answered twice at once carries the run on once", async () => {
  const id = await live([
    {
      name: "sign off",
      kind: "approval",
      settings: { title: "OK?", days: 7 },
      approved: [],
      rejected: [],
    },
    { name: "hold", kind: "wait", settings: { days: 3 } },
    {
      name: "chase",
      kind: "create-task",
      settings: { title: "Chase {{record.name}}" },
    },
  ]);

  const { deal } = await dealWon();
  const stale = await ranFor(id, (r) => r.status === "waiting");
  const answered = (decision: "approved" | "rejected") => {
    const context = structuredClone(stale.context) as unknown as RunContext;
    const asked = context.approvals?.["sign off"];
    if (!asked) throw new Error("the run is not asking");
    asked.decision = decision;
    return context;
  };

  const first = await resumeRun(stale, answered("approved"));
  expect("status" in first && first.status).toBe("waiting");

  const second = await resumeRun(stale, answered("rejected"));
  expect("error" in second).toBe(true);

  const [after] = await db.select().from(runs).where(eq(runs.id, stale.id));
  expect(after?.status).toBe("waiting");
  expect(after?.wakeAt).not.toBeNull();
  expect(
    await db
      .select()
      .from(schema.tasks)
      .where(eq(schema.tasks.dealId, deal.id)),
  ).toHaveLength(0);
});

/**
 * An approval nobody answers counts as a no.
 *
 * The automation must never act as though a person said yes when nobody said
 * anything, and a run that sits waiting for ever is a queue nobody is
 * watching. When its days run out it takes the rejected path and the log
 * says why.
 */
test("an approval nobody answers becomes a rejection when its time runs out", async () => {
  const id = await live([
    {
      name: "sign off",
      kind: "approval",
      settings: { title: "OK?", days: 2 },
      approved: [
        { name: "go ahead", kind: "create-task", settings: { title: "Go" } },
      ],
      rejected: [
        {
          name: "shelve",
          kind: "create-task",
          settings: { title: "Unanswered {{record.name}}" },
        },
      ],
    },
  ]);

  const { deal } = await dealWon();
  await ranFor(id, (r) => r.status === "waiting");

  // A day of silence is not an answer yet.
  await sweepWorkflows(new Date(Date.now() + 1 * 86_400_000));
  const [still] = await db.select().from(runs).where(eq(runs.definitionId, id));
  expect(still?.status).toBe("waiting");

  await sweepWorkflows(new Date(Date.now() + 3 * 86_400_000));
  const [done] = await db.select().from(runs).where(eq(runs.definitionId, id));
  expect(done?.status).toBe("done");

  const tasks = await db
    .select()
    .from(schema.tasks)
    .where(eq(schema.tasks.dealId, deal.id));
  expect(tasks.map((t) => t.title)).toEqual([`Unanswered ${deal.name}`]);

  const steps = await db
    .select()
    .from(runSteps)
    .where(eq(runSteps.runId, done?.id ?? ""));
  const answered = steps.find(
    (s) => s.kind === "approval" && s.status === "done",
  );
  expect(answered?.output?.took).toBe("rejected");
  expect(answered?.output?.expired).toBe(true);
});

/**
 * A run keeps executing the version it started on, whatever is published
 * while it waits. The whole versioning design exists for this sentence.
 */
test("publishing a new version does not change a run already under way", async () => {
  const id = await live([
    { name: "hold", kind: "wait", settings: { days: 3 } },
    {
      name: "chase",
      kind: "create-task",
      settings: { title: "The version it started on" },
    },
  ]);

  const { deal } = await dealWon();
  await ranFor(id, (r) => r.status === "waiting");

  await app.request(`http://localhost/api/workflows/${id}/draft`, {
    method: "PUT",
    headers,
    body: JSON.stringify({
      trigger: {
        kind: "record",
        entity: "deal",
        action: "updated",
        fields: ["stage"],
      },
      steps: [
        {
          name: "chase",
          kind: "create-task",
          settings: { title: "The version published later" },
        },
      ],
    }),
  });
  const published = await post(`/api/workflows/${id}/publish`, {});
  expect(published.status).toBe(200);

  await sweepWorkflows(new Date(Date.now() + 4 * 86_400_000));
  const tasks = await db
    .select()
    .from(schema.tasks)
    .where(eq(schema.tasks.dealId, deal.id));
  expect(tasks.map((t) => t.title)).toEqual(["The version it started on"]);
});

/**
 * Running a failed automation again, against what it was actually looking at.
 *
 * The reason this is a route of its own rather than "press run by hand again":
 * running by hand reads the record **now**. A run that failed on Tuesday
 * failed on Tuesday's record, and by the time somebody is looking at the log
 * the deal has moved on — so the re-run does something subtly different from
 * the thing being retried, and the one case it is needed for, "the other
 * system was down, do it again", is the case it silently gets wrong.
 *
 * So a replay takes the run's captured record, and the frozen version it ran.
 */
test("a replay works from the state the run captured, not the record today", async () => {
  const id = await live([
    {
      name: "chase",
      kind: "create-task",
      settings: { title: "Chase {{record.name}}" },
    },
  ]);

  const { deal } = await dealWon();
  const first = await ranFor(id, (r) => r.status === "done");

  // The world moves on between the run and somebody looking at it.
  await db
    .update(schema.deals)
    .set({ name: "Renamed since" })
    .where(eq(schema.deals.id, deal.id));

  const again = await post(`/api/workflows/runs/${first.id}/replay`, {});
  expect(again.status).toBe(200);
  const outcome = await json<{ runId: string; status: string }>(again);
  expect(outcome.status).toBe("done");
  expect(outcome.runId).not.toBe(first.id);

  const tasks = await db
    .select()
    .from(schema.tasks)
    .where(eq(schema.tasks.dealId, deal.id));
  // Twice, with the name it had when it ran — not "Chase Renamed since".
  expect(tasks.map((t) => t.title).sort()).toEqual([
    `Chase ${deal.name}`,
    `Chase ${deal.name}`,
  ]);

  // The original is left exactly as it was: a replay is a new run, never an
  // edit of the record of what happened.
  const [untouched] = await db.select().from(runs).where(eq(runs.id, first.id));
  expect(untouched?.status).toBe("done");
});

/**
 * Two presses of replay at once run it again once.
 *
 * Both found the run finished and both started a replay, so every step was
 * done twice. The replay is claimed under the original's lock now, and the
 * second press is told the run has already been run again.
 */
test("a replay pressed twice at once runs once", async () => {
  const id = await live([
    {
      name: "chase",
      kind: "create-task",
      settings: { title: "Chase {{record.name}}" },
    },
  ]);
  const { deal } = await dealWon();
  const first = await ranFor(id, (r) => r.status === "done");

  const presses = await Promise.all([
    post(`/api/workflows/runs/${first.id}/replay`, {}),
    post(`/api/workflows/runs/${first.id}/replay`, {}),
  ]);
  expect(presses.map((r) => r.status).sort()).toEqual([200, 409]);

  const tasks = await db
    .select()
    .from(schema.tasks)
    .where(eq(schema.tasks.dealId, deal.id));
  // The original's task and one replay's, not two.
  expect(tasks).toHaveLength(2);
});

test("a replay re-runs the version the run actually used", async () => {
  const id = await live([
    {
      name: "chase",
      kind: "create-task",
      settings: { title: "The version it ran on" },
    },
  ]);

  const { deal } = await dealWon();
  const first = await ranFor(id, (r) => r.status === "done");

  await app.request(`http://localhost/api/workflows/${id}/draft`, {
    method: "PUT",
    headers,
    body: JSON.stringify({
      trigger: {
        kind: "record",
        entity: "deal",
        action: "updated",
        fields: ["stage"],
      },
      steps: [
        {
          name: "chase",
          kind: "create-task",
          settings: { title: "A version published afterwards" },
        },
      ],
    }),
  });
  expect((await post(`/api/workflows/${id}/publish`, {})).status).toBe(200);

  expect(
    (await post(`/api/workflows/runs/${first.id}/replay`, {})).status,
  ).toBe(200);

  const tasks = await db
    .select()
    .from(schema.tasks)
    .where(eq(schema.tasks.dealId, deal.id));
  expect(tasks.map((t) => t.title)).toEqual([
    "The version it ran on",
    "The version it ran on",
  ]);
});

test("a run still going is not replayed, and nobody else's run is either", async () => {
  const id = await live([
    { name: "hold", kind: "wait", settings: { days: 3 } },
    { name: "chase", kind: "create-task", settings: { title: "Later" } },
  ]);

  await dealWon();
  const waiting = await ranFor(id, (r) => r.status === "waiting");

  /*
   * Replaying something still under way would leave two runs of the same
   * automation on the same record, one of which is going to wake up and carry
   * on doing it again. Wait for it, or stop it.
   */
  const refused = await post(`/api/workflows/runs/${waiting.id}/replay`, {});
  expect(refused.status).toBe(409);

  // A run belonging to another business does not exist as far as this is
  // concerned — the same answer as a run that was never there.
  const stranger = await makeOrganization(crypto.randomUUID());
  const [theirs] = await db
    .insert(runs)
    .values({
      organizationId: stranger,
      definitionId: waiting.definitionId,
      versionId: waiting.versionId,
      status: "failed",
      context: { record: {}, steps: {} },
    })
    .returning();
  try {
    const across = await post(`/api/workflows/runs/${theirs?.id}/replay`, {});
    expect(across.status).toBe(404);
  } finally {
    await db
      .delete(schema.organizations)
      .where(eq(schema.organizations.id, stranger));
  }

  const missing = await post(
    `/api/workflows/runs/${crypto.randomUUID()}/replay`,
    {},
  );
  expect(missing.status).toBe(404);
});

/**
 * "Leave it blank and it goes to the record's contact" — on the two records
 * this feature is mostly about.
 *
 * The step looked for `record.contactId`, which a task has and neither of the
 * others does: a contact's own id is `id`, and a deal names everybody on it in
 * `contactIds`. So the first two automations anybody writes — when a contact is
 * added, when a deal is won — resolved nobody, and the run *failed* with
 * "nobody to send it to" rather than doing the one thing the rule was for.
 *
 * Asserted through the consent refusal, which is the first thing that happens
 * once the contact is found: reaching it at all proves the right person was
 * looked up, and that the rule about marketing is still applied to them.
 */
test("an email with no address written on it goes to the record's own contact", async () => {
  const [contact] = await db
    .insert(schema.contacts)
    .values({
      organizationId: orgId,
      name: `Ana ${suffix}`,
      email: `ana-${suffix}@example.test`,
    })
    .returning();
  if (!contact) throw new Error("no contact");

  const step = {
    name: "write to them",
    kind: "send-email",
    settings: { subject: "Thank you", body: "Thanks.", purpose: "marketing" },
  };
  const refusal: StepResult = {
    status: "stopped",
    detail: "that contact has not agreed to marketing email",
  };

  // The contact itself: the id is on `id`, and there is no `contactId`.
  expect(
    await runStep(step, {
      organizationId: orgId,
      runId: crypto.randomUUID(),
      context: {
        record: contact as unknown as Record<string, unknown>,
        entity: "contact",
        steps: {},
      },
    }),
  ).toEqual(refusal);

  // A deal, which names everybody on it and has no `contactId` at all.
  const [deal] = await db
    .insert(schema.deals)
    .values({
      organizationId: orgId,
      name: `Ana's job ${suffix}`,
      contactIds: [contact.id],
    })
    .returning();
  if (!deal) throw new Error("no deal");
  expect(
    await runStep(step, {
      organizationId: orgId,
      runId: crypto.randomUUID(),
      context: {
        record: deal as unknown as Record<string, unknown>,
        entity: "deal",
        steps: {},
      },
    }),
  ).toEqual(refusal);

  await db.delete(schema.deals).where(eq(schema.deals.id, deal.id));
  await db.delete(schema.contacts).where(eq(schema.contacts.id, contact.id));
});

/**
 * "Marketing only reaches people who have agreed to it" — on the path that
 * types an address in, which is where it was not true.
 *
 * The consent test lived inside the branch that looks the contact up, so it
 * only ran when the step had no address of its own. A step with an address
 * typed into **To** sent marketing with no check at all, whatever the hint
 * under the control said and whatever the manual promised. Two shapes, both
 * stopped now: a contact at that address who has not agreed, and an address
 * belonging to nobody here at all — for which there is no record of consent to
 * read, which for marketing is the answer and not an absence.
 */
test("a typed address is held to the same consent rule", async () => {
  const [contact] = await db
    .insert(schema.contacts)
    .values({
      organizationId: orgId,
      name: `Bo ${suffix}`,
      email: `bo-${suffix}@example.test`,
    })
    .returning();
  if (!contact) throw new Error("no contact");

  const marketingTo = (to: string) => ({
    name: "write to them",
    kind: "send-email",
    settings: { to, subject: "Offer", body: "Hello.", purpose: "marketing" },
  });
  const env = {
    organizationId: orgId,
    runId: crypto.randomUUID(),
    context: { record: {}, entity: "contact", steps: {} },
  };

  // A contact who has not agreed, reached by typing their address.
  expect(await runStep(marketingTo(contact.email as string), env)).toEqual({
    status: "stopped",
    detail: "that contact has not agreed to marketing email",
  });

  // And the case the old code could not even ask about.
  const nobody = `nobody-${suffix}@example.test`;
  const stranger = await runStep(marketingTo(nobody), env);
  expect(stranger).toMatchObject({ status: "stopped" });
  // The address is named, so whoever reads the log knows which one it was.
  expect(JSON.stringify(stranger)).toContain(nobody);

  // Agreement is what makes the difference, and nothing else changed.
  await db
    .update(schema.contacts)
    .set({ hasNewsletter: true })
    .where(eq(schema.contacts.id, contact.id));
  // Not stopped for want of consent any more; what it does next is the mail
  // adapter's business and not this test's.
  const allowed = await runStep(marketingTo(contact.email as string), env);
  expect(JSON.stringify(allowed)).not.toContain("agreed");

  // The other purpose is untouched: a receipt is not marketing.
  const service = await runStep(
    {
      name: "tell them",
      kind: "send-email",
      settings: {
        to: nobody,
        subject: "Your order",
        body: "On its way.",
        purpose: "service",
      },
    },
    env,
  );
  expect(JSON.stringify(service)).not.toContain("agreement");

  await db.delete(schema.contacts).where(eq(schema.contacts.id, contact.id));
});

/**
 * Two records at one address, and the one that said no.
 *
 * An unsubscribe takes the tick off the contact whose link was pressed. The
 * step read one row at that address, or only the contact it was given, so a
 * duplicate that still had the tick went on being marketed to.
 */
test("a no on one record at an address stops marketing to the other", async () => {
  const address = `twice-${suffix}@example.test`;
  const made = await db
    .insert(schema.contacts)
    .values([
      {
        organizationId: orgId,
        name: "Yes",
        email: address,
        hasNewsletter: true,
      },
      {
        organizationId: orgId,
        name: "No",
        email: address.toUpperCase(),
        hasNewsletter: false,
      },
    ])
    .returning();
  const ticked = made.find((c) => c.hasNewsletter);
  if (!ticked) throw new Error("no contact");
  const refusal: StepResult = {
    status: "stopped",
    detail: "that contact has not agreed to marketing email",
  };
  const settings = { subject: "Offer", body: "Hello.", purpose: "marketing" };
  const env = (record: Record<string, unknown>) => ({
    organizationId: orgId,
    runId: crypto.randomUUID(),
    context: { record, entity: "contact", steps: {} },
  });

  try {
    expect(
      await runStep(
        {
          name: "typed",
          kind: "send-email",
          settings: { ...settings, to: address },
        },
        env({}),
      ),
    ).toEqual(refusal);
    expect(
      await runStep(
        { name: "theirs", kind: "send-email", settings },
        env(ticked as unknown as Record<string, unknown>),
      ),
    ).toEqual(refusal);
  } finally {
    await db.delete(schema.contacts).where(
      inArray(
        schema.contacts.id,
        made.map((c) => c.id),
      ),
    );
  }
});

/**
 * Marketing carries a way out; a receipt does not need one.
 *
 * The step sent marketing as a bare paragraph: no link to stop it, and no
 * List-Unsubscribe for the mail client. Caught at Resend, which is one fetch.
 */
test("marketing email carries an unsubscribe link and headers, or is not sent", async () => {
  const [contact] = await db
    .insert(schema.contacts)
    .values({
      organizationId: orgId,
      name: `Cy ${suffix}`,
      email: `cy-${suffix}@example.test`,
      hasNewsletter: true,
    })
    .returning();
  if (!contact) throw new Error("no contact");

  const sent: { html: string; headers?: Record<string, string> }[] = [];
  const realFetch = globalThis.fetch;
  const realBase = process.env.SENTRELLO_BASE_URL;
  process.env.RESEND_API_KEY = "test-key";
  process.env.SENTRELLO_BASE_URL = "https://crm.example.test";
  globalThis.fetch = (async (
    url: string | URL | Request,
    init?: RequestInit,
  ) => {
    if (URL.parse(String(url))?.hostname === "api.resend.com") {
      sent.push(JSON.parse(String(init?.body ?? "{}")));
      return new Response("{}", { status: 200 });
    }
    return realFetch(url as string, init);
  }) as typeof fetch;
  const env = {
    organizationId: orgId,
    runId: crypto.randomUUID(),
    context: { record: {}, entity: "contact", steps: {} },
  };
  const send = (purpose: "marketing" | "service", to?: string) =>
    runStep(
      {
        name: "write to them",
        kind: "send-email",
        settings: {
          ...(to ? { to } : { contactId: contact.id }),
          subject: "News & offers",
          body: "Hello.",
          purpose,
        },
      },
      env,
    );

  try {
    // Looked up by contact, and by a typed address: both carry the way out.
    for (const result of [
      await send("marketing"),
      await send("marketing", contact.email as string),
    ]) {
      expect(result).toMatchObject({ status: "done" });
    }
    expect(sent).toHaveLength(2);
    for (const mail of sent) {
      const link = mail.headers?.["List-Unsubscribe"]?.slice(1, -1);
      expect(link).toStartWith("https://crm.example.test/unsubscribe/");
      expect(mail.html).toContain(`href="${link}"`);
      expect(mail.headers?.["List-Unsubscribe-Post"]).toBe(
        "List-Unsubscribe=One-Click",
      );
    }

    // A receipt is not marketing and carries neither.
    sent.length = 0;
    expect(await send("service")).toMatchObject({ status: "done" });
    expect(sent[0]?.html).not.toContain("unsubscribe");
    expect(sent[0]?.headers).toBeUndefined();

    // No address for this instance: no link that works, so no marketing.
    sent.length = 0;
    process.env.SENTRELLO_BASE_URL = undefined;
    const refused = await send("marketing");
    expect(refused).toMatchObject({ status: "failed" });
    expect(JSON.stringify(refused)).toContain("SENTRELLO_BASE_URL");
    expect(sent).toHaveLength(0);
    // And a receipt still goes.
    expect(await send("service")).toMatchObject({ status: "done" });
  } finally {
    globalThis.fetch = realFetch;
    process.env.RESEND_API_KEY = undefined;
    if (realBase === undefined) process.env.SENTRELLO_BASE_URL = undefined;
    else process.env.SENTRELLO_BASE_URL = realBase;
    await db.delete(schema.contacts).where(eq(schema.contacts.id, contact.id));
  }
});

/**
 * A chain cut at the depth limit says so where somebody looks.
 *
 * The limit itself is right and has always worked. What it did with the fact
 * was push it into an array the sweep counts and throws away: no run, no step,
 * no line on the automation's history. The second rule in a deliberate chain
 * simply stopped happening, and the screen built to answer "so why did nothing
 * happen" had nothing whatever to show.
 */
test("an automation refused for going too deep is written down, not dropped", async () => {
  const id = await live(
    [{ name: "chase", kind: "create-task", settings: { title: "Call them" } }],
    {
      kind: "record",
      entity: "deal",
      action: "updated",
      // A chain on purpose, which is the only way to reach the limit at all.
      includeAutomated: true,
    },
  );
  const [definition] = await db
    .select()
    .from(definitions)
    .where(eq(definitions.id, id));
  if (!definition?.liveVersionId) throw new Error("nothing live");

  // A parent already at the limit, so the next link is one too far.
  const [parent] = await db
    .insert(runs)
    .values({
      organizationId: orgId,
      definitionId: id,
      versionId: definition.liveVersionId,
      status: "done",
      context: { record: {}, steps: {} },
      depth: 5,
    })
    .returning();
  if (!parent) throw new Error("no parent run");

  const [deal] = await db
    .insert(schema.deals)
    .values({ organizationId: orgId, name: `Chain ${suffix}`, stage: "won" })
    .returning();
  if (!deal) throw new Error("no deal");
  await recordChanged({
    organizationId: orgId,
    entity: "deal",
    entityId: deal.id,
    action: "updated",
    before: { ...deal, stage: "proposal" },
    after: deal,
    causedByRunId: parent.id,
  });

  await sweepWorkflows();

  const [cut] = await db
    .select()
    .from(runs)
    .where(and(eq(runs.definitionId, id), eq(runs.status, "stopped")));
  expect(cut?.detail).toContain("deep");
  expect(cut?.depth).toBe(6);
  expect(cut?.finishedAt).not.toBeNull();
  // And nothing was done: the step this would have run writes a task.
  const tasks = await db
    .select()
    .from(schema.tasks)
    .where(
      and(
        eq(schema.tasks.organizationId, orgId),
        eq(schema.tasks.dealId, deal.id),
      ),
    );
  expect(tasks).toEqual([]);
});

/**
 * Deleting an automation stops what it had in flight.
 *
 * The sweep reads what is waiting across every business at once — it has to,
 * since nothing tells it which businesses have a run due — so a run left
 * behind by a deleted automation is not a stale row. It wakes on its own,
 * carries on from the step it was holding at, and does the rest of a rule the
 * business believes it removed: an email sent, a task raised, a stage moved.
 * The version it runs from is what makes that possible, and deleting only the
 * definition left the version exactly where the sweep looks.
 */
test("deleting an automation takes the work it had waiting", async () => {
  const id = await live([
    { name: "hold", kind: "wait", settings: { days: 3 } },
    { name: "chase", kind: "create-task", settings: { title: "Follow up" } },
  ]);

  const { deal } = await dealWon();
  const waiting = await ranFor(id, (r) => r.status === "waiting");

  const removed = await app.request(`http://localhost/api/workflows/${id}`, {
    method: "DELETE",
    headers,
  });
  expect(removed.status).toBe(200);

  expect(await db.select().from(runs).where(eq(runs.definitionId, id))).toEqual(
    [],
  );
  expect(
    await db.select().from(versions).where(eq(versions.definitionId, id)),
  ).toEqual([]);
  expect(
    await db.select().from(runSteps).where(eq(runSteps.runId, waiting.id)),
  ).toEqual([]);

  // And four days on, when the wait would have been over, the step it was
  // holding at does not run.
  await sweepWorkflows(new Date(Date.now() + 4 * 86_400_000));
  expect(
    await db
      .select()
      .from(schema.tasks)
      .where(eq(schema.tasks.dealId, deal.id)),
  ).toEqual([]);
});

/**
 * A run started while the automation is being deleted waits, then finds it gone.
 *
 * The delete was four statements with nothing holding them together, and a
 * start that had read the automation a moment earlier wrote its run between
 * the runs going and the automation going: a run with no rule, which the sweep
 * then finishes. Here the delete is held open partway, with the automation's
 * row locked the way the route locks it, and a run is asked for underneath it.
 */
test("a run asked for during a delete is not left behind by it", async () => {
  const id = await live([
    { name: "chase", kind: "create-task", settings: { title: "Follow up" } },
  ]);

  let release = () => {};
  const held = new Promise<void>((r) => {
    release = r;
  });
  let locked = () => {};
  const isLocked = new Promise<void>((r) => {
    locked = r;
  });
  const deleting = db.transaction(async (tx) => {
    await tx
      .select({ id: definitions.id })
      .from(definitions)
      .where(eq(definitions.id, id))
      .for("update");
    locked();
    await held;
    await tx.delete(runs).where(eq(runs.definitionId, id));
    await tx.delete(versions).where(eq(versions.definitionId, id));
    await tx.delete(definitions).where(eq(definitions.id, id));
  });
  await isLocked;

  // It read the automation as live before the delete committed.
  let settled = false;
  const started = runByHand(orgId, id, "deal", { name: "Mid-delete" }).then(
    (r) => {
      settled = true;
      return r;
    },
  );
  await new Promise((r) => setTimeout(r, 200));
  const waited = !settled;
  release();
  await deleting;
  expect(waited).toBe(true);
  expect(await started).toHaveProperty("error");
  expect(await db.select().from(runs).where(eq(runs.definitionId, id))).toEqual(
    [],
  );
});

/**
 * And turning one on with a step this release cannot run is refused.
 *
 * Until 2026-09-28 a draft's `steps` went into the database as whatever
 * JSON arrived, and an unknown kind was found out when the automation ran
 * — by failing the run, in a log a business has no reason to be reading.
 * The trigger was already checked at this moment and the steps were not.
 */
test("publishing refuses a step this instance cannot run", async () => {
  await db.delete(definitions).where(eq(definitions.organizationId, orgId));

  const made = await json<{ workflow: { id: string } }>(
    await post("/api/workflows", {
      name: "Summoning",
      trigger: {
        kind: "record",
        entity: "deal",
        action: "updated",
        fields: ["stage"],
        when: [{ field: "stage", is: "changed-to", value: "won" }],
      },
      steps: [
        { name: "fine", kind: "create-task", settings: { title: "Fine" } },
        { name: "future", kind: "summon-a-badger", settings: {} },
      ],
    }),
  );

  const refused = await post(`/api/workflows/${made.workflow.id}/publish`, {});
  expect(refused.status).toBe(400);
  const { error } = await json<{ error: string }>(refused);
  expect(error).toContain("summon-a-badger");
  // It names the one it cannot run, not the one it can.
  expect(error).not.toContain("create-task");
});

/**
 * The address is the credential, so it belongs to whoever may manage the rule.
 *
 * The list and the detail are `crm: read`, and both handed back the whole row,
 * secret included. Anybody allowed to look at the CRM — the seeded read-only
 * policy, a reporting API key — could copy the address and start the
 * automation from outside, where it runs with the authority of the person who
 * published it. A reader became a writer by way of a door built for strangers.
 */
test("somebody who may only read the CRM is not shown an automation's webhook address", async () => {
  const id = await live(
    [{ name: "file it", kind: "create-task", settings: { title: "x" } }],
    { kind: "webhook" },
  );
  const [row] = await db
    .select()
    .from(definitions)
    .where(eq(definitions.id, id));
  const secret = row?.webhookSecret ?? "";
  expect(secret).toBeTruthy();

  const signed = await signUpAsOwner({
    email: `workflows-reader-${suffix}@example.test`,
    password: "correct-horse-battery-staple",
    name: "A Reader",
  });
  const cookie = signed.headers.get("set-cookie");
  if (!cookie) throw new Error("sign-up returned no session cookie");
  const readerId = signed.response.user.id;
  const reader = new Headers({ cookie, "content-type": "application/json" });

  try {
    await db.insert(schema.member).values({
      id: crypto.randomUUID(),
      organizationId: orgId,
      userId: readerId,
      role: "looker",
      baseRole: "looker",
      createdAt: new Date(),
    });
    await db.insert(schema.organizationRole).values({
      id: crypto.randomUUID(),
      organizationId: orgId,
      role: "looker",
      permission: JSON.stringify({ crm: ["read"] }),
      createdAt: new Date(),
    });
    await auth.api.setActiveOrganization({
      body: { organizationId: orgId },
      headers: reader,
    });

    for (const path of ["/api/workflows", `/api/workflows/${id}`]) {
      const res = await app.request(`http://localhost${path}`, {
        headers: reader,
      });
      // Reading is still theirs — this is a narrowing, not a lockout.
      expect(`${path}: ${res.status}`).toBe(`${path}: 200`);
      expect(await res.text()).not.toContain(secret);
    }

    // The person who manages it still sees the address to hand out.
    const owner = await app.request(`http://localhost/api/workflows/${id}`, {
      headers,
    });
    expect(await owner.text()).toContain(secret);
  } finally {
    await db.delete(schema.member).where(eq(schema.member.userId, readerId));
    await db
      .delete(schema.organizationRole)
      .where(eq(schema.organizationRole.organizationId, orgId));
    await db.delete(schema.session).where(eq(schema.session.userId, readerId));
    await db.delete(schema.account).where(eq(schema.account.userId, readerId));
    await db.delete(schema.user).where(eq(schema.user.id, readerId));
  }
});

/**
 * A leaked address can be replaced without rebuilding the automation.
 *
 * The secret was minted once and kept for the rule's life, so the only way to
 * stop an address that had got out was to delete the automation and make it
 * again. The new one works at once, the old one stops at once, only somebody
 * who may manage the rule can do it, and the security log says who did.
 */
test("an automation's webhook address can be replaced, and the old one dies", async () => {
  const id = await live(
    [{ name: "file it", kind: "create-task", settings: { title: "x" } }],
    { kind: "webhook" },
  );
  const secretOf = async () =>
    (await db.select().from(definitions).where(eq(definitions.id, id)))[0]
      ?.webhookSecret ?? "";
  const before = await secretOf();
  const call = (secret: string) =>
    app.request(`http://localhost/api/workflows/hooks/${id}/${secret}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({}),
    });
  expect((await call(before)).status).toBe(202);

  // Somebody who may only read the CRM cannot do it.
  const signed = await signUpAsOwner({
    email: `workflows-rotate-${suffix}@example.test`,
    password: "correct-horse-battery-staple",
    name: "A Reader",
  });
  const cookie = signed.headers.get("set-cookie");
  if (!cookie) throw new Error("sign-up returned no session cookie");
  const readerId = signed.response.user.id;
  const reader = new Headers({ cookie, "content-type": "application/json" });
  try {
    await db.insert(schema.member).values({
      id: crypto.randomUUID(),
      organizationId: orgId,
      userId: readerId,
      role: "rotator",
      baseRole: "rotator",
      createdAt: new Date(),
    });
    await db.insert(schema.organizationRole).values({
      id: crypto.randomUUID(),
      organizationId: orgId,
      role: "rotator",
      permission: JSON.stringify({ crm: ["read"] }),
      createdAt: new Date(),
    });
    await auth.api.setActiveOrganization({
      body: { organizationId: orgId },
      headers: reader,
    });
    const refused = await app.request(
      `http://localhost/api/workflows/${id}/webhook-address`,
      { method: "POST", headers: reader, body: "{}" },
    );
    expect(refused.status).toBe(403);
    expect(await secretOf()).toBe(before);
  } finally {
    await db.delete(schema.member).where(eq(schema.member.userId, readerId));
    await db
      .delete(schema.organizationRole)
      .where(eq(schema.organizationRole.organizationId, orgId));
    await db.delete(schema.session).where(eq(schema.session.userId, readerId));
    await db.delete(schema.account).where(eq(schema.account.userId, readerId));
    await db.delete(schema.user).where(eq(schema.user.id, readerId));
  }

  const replaced = await post(`/api/workflows/${id}/webhook-address`, {});
  expect(replaced.status).toBe(200);
  const after = await secretOf();
  expect(after).toBeTruthy();
  expect(after).not.toBe(before);
  expect(
    (await json<{ workflow: { webhookSecret: string } }>(replaced)).workflow
      .webhookSecret,
  ).toBe(after);

  expect((await call(before)).status, "the old address still worked").toBe(404);
  expect((await call(after)).status).toBe(202);

  const [logged] = await db
    .select()
    .from(schema.securityEvents)
    .where(
      and(
        eq(schema.securityEvents.organizationId, orgId),
        eq(schema.securityEvents.subjectId, id),
      ),
    )
    .orderBy(desc(schema.securityEvents.seq))
    .limit(1);
  expect(logged?.detail).toMatchObject({ webhookAddressReplaced: true });
  // And the log never holds the credential itself.
  expect(JSON.stringify(logged)).not.toContain(after);

  // An automation with no address has nothing to replace.
  const plain = await live([
    { name: "file it", kind: "create-task", settings: { title: "x" } },
  ]);
  expect(
    (await post(`/api/workflows/${plain}/webhook-address`, {})).status,
  ).toBe(404);
});

/**
 * A step points this business's records at this business's things only.
 *
 * `assignTo` and `set` can be filled from a webhook's payload, so the ids in
 * them are a stranger's claim. Another business's contact, or a person who
 * works somewhere else, is refused the way an id nobody has is refused.
 */
test("a step cannot reach another business's contact or person", async () => {
  const other = `wf-other-${suffix}`;
  await makeOrganization(other);
  const [theirs] = await db
    .insert(schema.contacts)
    .values({ organizationId: other, name: `Theirs ${suffix}` })
    .returning();
  const [ours] = await db
    .insert(schema.contacts)
    .values({ organizationId: orgId, name: `Ours ${suffix}` })
    .returning();
  const [deal] = await db
    .insert(schema.deals)
    .values({ organizationId: orgId, name: `A job ${suffix}` })
    .returning();
  const [stranger] = await db
    .insert(schema.user)
    .values({
      id: `stranger-${suffix}`,
      name: "Stranger",
      email: `stranger-${suffix}@example.test`,
    })
    .returning();
  await db.insert(schema.member).values({
    id: `m-${suffix}`,
    organizationId: other,
    userId: stranger?.id ?? "",
    role: "member",
    createdAt: new Date(),
  });
  const env = {
    organizationId: orgId,
    runId: crypto.randomUUID(),
    context: {
      record: deal as unknown as Record<string, unknown>,
      entity: "deal",
      steps: {},
    },
  };
  try {
    const set = (values: Record<string, unknown>) =>
      runStep(
        { kind: "update-record", settings: { entity: "deal", set: values } },
        env,
      );
    const foreign = await set({
      companyId: null,
      contactIds: [theirs?.id ?? ""],
    });
    const nobody = await set({
      companyId: null,
      contactIds: [crypto.randomUUID()],
    });
    expect(foreign.status).toBe("failed");
    expect(foreign).toEqual(nobody);
    expect((await set({ ownerId: stranger?.id ?? "" })).status).toBe("failed");
    expect((await set({ contactIds: [ours?.id ?? ""] })).status).toBe("done");

    const assign = (to: string) =>
      runStep(
        { kind: "create-task", settings: { title: "Call them", assignTo: to } },
        env,
      );
    const outsider = await assign(stranger?.id ?? "");
    expect(outsider.status).toBe("failed");
    expect(outsider).toEqual(await assign(`nobody-${suffix}`));
    expect((await assign(userId)).status).toBe("done");
  } finally {
    await db
      .delete(schema.member)
      .where(eq(schema.member.organizationId, other));
    await db.delete(schema.user).where(eq(schema.user.id, stranger?.id ?? ""));
    await db
      .delete(schema.contacts)
      .where(eq(schema.contacts.organizationId, other));
    await db
      .delete(schema.organizations)
      .where(eq(schema.organizations.id, other));
  }
});

/**
 * A draft's save reads the name and description the way the create does.
 *
 * The description was the create's alone, so a correction to it was answered
 * 200 and dropped; an empty name was dropped too, and the state the publish
 * and pause routes own was answered 200 here and left as it was.
 */
test("a draft's description can be changed, and its live state is refused by name", async () => {
  const made = await post("/api/workflows", {
    name: `Described ${crypto.randomUUID().slice(0, 6)}`,
    description: "The first account of it",
  });
  expect(made.status).toBe(201);
  const { workflow } = await json<{ workflow: { id: string } }>(made);
  const save = (body: Record<string, unknown>) =>
    app.request(`http://localhost/api/workflows/${workflow.id}/draft`, {
      method: "PUT",
      headers,
      body: JSON.stringify({ steps: [], ...body }),
    });

  expect((await save({ description: "What it does now" })).status).toBe(200);
  const [described] = await db
    .select({ description: definitions.description })
    .from(definitions)
    .where(eq(definitions.id, workflow.id));
  expect(described?.description).toBe("What it does now");

  for (const [field, value] of [
    ["name", "   "],
    ["status", "live"],
    ["liveVersionId", crypto.randomUUID()],
    ["webhookSecret", "guess"],
  ] as const) {
    const res = await save({ [field]: value });
    expect([field, res.status]).toEqual([field, 400]);
  }
  const [after] = await db
    .select({ status: definitions.status })
    .from(definitions)
    .where(eq(definitions.id, workflow.id));
  expect(after?.status).toBe("draft");
});
