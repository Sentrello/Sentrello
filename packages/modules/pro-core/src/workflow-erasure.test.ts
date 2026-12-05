import { afterAll, beforeAll, expect, test } from "bun:test";
import { auth } from "@sentrello/auth";
import { signUpAsOwner } from "@sentrello/auth/testing";
import { and, db, eq, schema } from "@sentrello/db";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import { recordChanged } from "@sentrello/db/record-events";
import {
  personalDataSources,
  type RegisteredPersonalData,
  registerForTest,
} from "@sentrello/module-sdk";
import proCore from "./index";
import { definitions, runSteps, runs, versions } from "./workflow-schema";

/**
 * Erasing somebody out of the automation logs, without erasing the automation.
 *
 * This is the half of an erasure request that was left undone: the contact
 * went, and a full copy of them stayed in every run that had ever worked on
 * them — the record in the run's context, and the address in what each step
 * produced. The privacy screen reported the erasure as finished, which is
 * worse than the gap itself, because a shortfall becomes a written statement
 * to a data subject that is not true.
 *
 * So both halves are asserted here, and neither on its own would do. That the
 * person is gone — checked against the whole row, every column, rather than
 * the two the fix happens to touch. And that the run is still *readable*: that
 * it happened, which automation and version, its steps, their order, their
 * outcomes and its timings. Destroying a run log to satisfy an erasure would
 * pass the first assertion and cost the business the only answer it has when
 * somebody asks why an email went out in March.
 */

const suffix = crypto.randomUUID().slice(0, 8);
const app = registerForTest(proCore);

let orgId: string;
let otherOrgId: string;
let headers: Headers;
let otherHeaders: Headers;
let userId: string;
let otherUserId: string;

const emails = {
  owner: `wf-erase-${suffix}@example.test`,
  other: `wf-erase-other-${suffix}@example.test`,
  subject: `marguerite-${suffix}@example.test`,
};

const post = (path: string, body: unknown, who = headers) =>
  app.request(`http://localhost${path}`, {
    method: "POST",
    headers: who,
    body: JSON.stringify(body),
  });

/** The source under test, found the way the privacy screen finds it. */
function source(): RegisteredPersonalData {
  const found = personalDataSources().find((s) => s.id === "pro-workflows");
  if (!found) {
    throw new Error(
      "the workflows module registered no personal data source; run logs would be missed",
    );
  }
  return found;
}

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
  return { headers: who, orgId: org.id, userId: signUp.response.user.id };
}

beforeAll(async () => {
  await runModuleMigrations(
    `${import.meta.dir}/../drizzle`,
    "__drizzle_migrations_pro_core",
  );

  const mine = await organization(emails.owner, `WfErase ${suffix}`);
  headers = mine.headers;
  orgId = mine.orgId;
  userId = mine.userId;

  const theirs = await organization(emails.other, `WfEraseOther ${suffix}`);
  otherHeaders = theirs.headers;
  otherOrgId = theirs.orgId;
  otherUserId = theirs.userId;
});

afterAll(async () => {
  for (const org of [orgId, otherOrgId]) {
    await db.delete(runSteps).where(eq(runSteps.organizationId, org));
    await db.delete(runs).where(eq(runs.organizationId, org));
    await db.delete(versions).where(eq(versions.organizationId, org));
    await db.delete(definitions).where(eq(definitions.organizationId, org));
    await db.delete(schema.tasks).where(eq(schema.tasks.organizationId, org));
    await db
      .delete(schema.contacts)
      .where(eq(schema.contacts.organizationId, org));
    await db
      .delete(schema.recordEvents)
      .where(eq(schema.recordEvents.organizationId, org));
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
 * A live automation on contacts, with a step that writes the person down.
 *
 * The step title carries the address through a placeholder, which is how an
 * address gets into a run log in the ordinary course of business: the engine
 * fills it in before the step runs and files what came out. Nothing here
 * pretends the log was written by the test.
 */
async function automation(who: Headers) {
  const made = await post(
    "/api/workflows",
    {
      name: `Welcome a contact ${crypto.randomUUID().slice(0, 6)}`,
      trigger: {
        kind: "record",
        entity: "contact",
        action: "updated",
        fields: ["status"],
        when: [{ field: "status", is: "changed-to", value: "customer" }],
      },
      steps: [
        {
          kind: "create-task",
          name: "ring them",
          settings: { title: "Ring {{record.name}} on {{record.email}}" },
        },
      ],
    },
    who,
  );
  if (made.status !== 201) {
    throw new Error(`making it answered ${made.status}: ${await made.text()}`);
  }
  const { workflow } = (await made.json()) as { workflow: { id: string } };
  const published = await post(
    `/api/workflows/${workflow.id}/publish`,
    {},
    who,
  );
  if (published.status !== 200) {
    throw new Error(`publishing answered ${published.status}`);
  }
  return workflow.id;
}

/** A contact changing, and the run the change sets off. */
async function ranOn(
  org: string,
  definitionId: string,
  email: string,
): Promise<typeof runs.$inferSelect> {
  const [contact] = await db
    .insert(schema.contacts)
    .values({
      organizationId: org,
      name: `Marguerite ${suffix}`,
      email,
      phone: "+1 555 0100",
      status: "customer",
    })
    .returning();
  if (!contact) throw new Error("no contact");

  await recordChanged({
    organizationId: org,
    entity: "contact",
    entityId: contact.id,
    action: "updated",
    before: { ...contact, status: "lead" },
    after: contact,
  });

  for (let i = 0; i < 60; i++) {
    const [run] = await db
      .select()
      .from(runs)
      .where(
        and(
          eq(runs.definitionId, definitionId),
          eq(runs.organizationId, org),
          eq(runs.status, "done"),
        ),
      );
    if (run) return run;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error("the automation never ran");
}

/** Everything the log holds about a run, as one string to search. */
async function logOf(runId: string): Promise<string> {
  const [run] = await db.select().from(runs).where(eq(runs.id, runId));
  const steps = await db
    .select()
    .from(runSteps)
    .where(eq(runSteps.runId, runId));
  return JSON.stringify({ run, steps });
}

test("an erased person leaves no trace in a run log, and the run stays readable", async () => {
  const definitionId = await automation(headers);
  const run = await ranOn(orgId, definitionId, emails.subject);

  // The gap, before it is closed: the log really does hold them whole.
  const before = await logOf(run.id);
  expect(before).toContain(emails.subject);
  expect(before).toContain(`Marguerite ${suffix}`);
  expect(before).toContain("+1 555 0100");

  const outcome = await source().erase?.(orgId, {
    email: emails.subject,
    phone: "+1 555 0100",
  });
  if (!outcome) throw new Error("the workflows source cannot erase");

  // Not one field of them, in any column of the run or of any of its steps.
  const after = await logOf(run.id);
  expect(after).not.toContain(emails.subject);
  expect(after).not.toContain(`Marguerite ${suffix}`);
  expect(after).not.toContain("+1 555 0100");

  // And the run is still a run: the same row, the same shape, still legible.
  const [kept] = await db.select().from(runs).where(eq(runs.id, run.id));
  expect(kept?.status).toBe("done");
  expect(kept?.definitionId).toBe(definitionId);
  expect(kept?.versionId).toBe(run.versionId);
  expect(kept?.startedAt).toEqual(run.startedAt);
  expect(kept?.finishedAt).toBeTruthy();
  // The kind of record survives, so the log still says what it was about.
  expect((kept?.context as { entity?: string } | null)?.entity).toBe("contact");

  const steps = await db
    .select()
    .from(runSteps)
    .where(eq(runSteps.runId, run.id));
  expect(steps.length).toBeGreaterThan(0);
  expect(steps[0]?.name).toBe("ring them");
  expect(steps[0]?.kind).toBe("create-task");
  expect(steps[0]?.status).toBe("done");
  expect(steps[0]?.position).toBe(0);
  expect(steps[0]?.at).toBeTruthy();

  /*
   * And the screen's answer is true in both directions: it says what went, and
   * it says what is still there rather than implying a clean sweep.
   */
  expect(outcome.removed.join(" ")).toContain("automation run");
  expect(outcome.removed.join(" ")).toContain("automation step");
  expect(outcome.kept.length).toBeGreaterThan(0);
  expect(outcome.kept.map((k) => k.what).join(" ")).toContain(
    "which automation and version",
  );
  for (const line of outcome.kept) expect(line.why).toBeTruthy();
});

/**
 * A handmade run, for the cases the engine cannot be talked into producing.
 *
 * The one below nests the person three keys deep under a name nothing in this
 * product knows — which is the point: a webhook-triggered run carries whatever
 * the caller sent it.
 */
async function handmade(
  org: string,
  definitionId: string,
  versionId: string,
  context: Record<string, unknown>,
) {
  const [run] = await db
    .insert(runs)
    .values({
      organizationId: org,
      definitionId,
      versionId,
      status: "done",
      context,
      finishedAt: new Date(),
    })
    .returning();
  if (!run) throw new Error("no run");
  return run;
}

test("the person is found nested under a key nothing knows the name of", async () => {
  const definitionId = await automation(headers);
  const [version] = await db
    .select()
    .from(versions)
    .where(eq(versions.definitionId, definitionId));
  if (!version) throw new Error("no version");

  const address = `deeply-${suffix}@example.test`;
  const run = await handmade(orgId, definitionId, version.id, {
    record: {
      order: { buyer: { emailAddress: address }, reference: "SO-4021" },
    },
    steps: {},
  });

  await source().erase?.(orgId, { email: address });

  const [after] = await db.select().from(runs).where(eq(runs.id, run.id));
  expect(JSON.stringify(after)).not.toContain(address);
  // Matched on the value, not on `record` being a contact-shaped object — and
  // the reference goes with it, because it was inside the copy.
  expect((after?.context as { record?: unknown } | null)?.record).toBeNull();
});

test("a subject nobody can name clears nothing at all", async () => {
  const definitionId = await automation(headers);
  const [version] = await db
    .select()
    .from(versions)
    .where(eq(versions.definitionId, definitionId));
  if (!version) throw new Error("no version");

  const run = await handmade(orgId, definitionId, version.id, {
    record: { id: crypto.randomUUID(), name: "Somebody else entirely" },
    steps: { "ring them": { title: "Ring somebody else" } },
  });

  /*
   * The bug this guards against wipes every customer's logs at once.
   *
   * An empty subject matches nothing, so the right answer is to change
   * nothing. A `where` built from no tests is a `where` that is true of every
   * row, and this is the single worst thing this file could do.
   */
  for (const nobody of [{}, { email: "" }, { email: "   ", phone: "" }]) {
    const outcome = await source().erase?.(orgId, nobody);
    expect(outcome?.removed).toEqual([]);
  }

  const [untouched] = await db.select().from(runs).where(eq(runs.id, run.id));
  expect(JSON.stringify(untouched?.context)).toContain("Somebody else");
});

test("an erasure in one business does not reach another's run logs", async () => {
  const address = `shared-${suffix}@example.test`;

  const mine = await automation(headers);
  const theirs = await automation(otherHeaders);
  const ours = await ranOn(orgId, mine, address);
  const not_ours = await ranOn(otherOrgId, theirs, address);

  // The same person, known to both businesses, erased by one of them.
  const outcome = await source().erase?.(orgId, { email: address });
  expect(outcome?.removed.length).toBeGreaterThan(0);

  expect(await logOf(ours.id)).not.toContain(address);
  expect(await logOf(not_ours.id)).toContain(address);
});

/**
 * A copy of what the run logs hold is every run, not the newest two hundred.
 *
 * The export stopped at two hundred while the erasure, beside it, reached
 * every run. A person the automations had worked on three hundred times was
 * handed two hundred of them as the whole of it.
 */
test("a personal data export holds every run about the person", async () => {
  const address = `many-${suffix}@example.test`;
  const definitionId = await automation(headers);
  const first = await ranOn(orgId, definitionId, address);
  const { id: _id, ...copy } = first;
  await db
    .insert(runs)
    .values(Array.from({ length: 250 }, () => ({ ...copy, eventId: null })));

  // Every automation this file has published fires on the same change, so
  // only this one's runs are counted.
  const [made] = await db
    .select({ name: definitions.name })
    .from(definitions)
    .where(eq(definitions.id, definitionId));
  const records = await source().export?.(orgId, { email: address });
  expect(
    (records ?? []).filter((r) => r.data.automation === made?.name),
  ).toHaveLength(251);
});
