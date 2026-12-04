import { afterAll, beforeAll, expect, test } from "bun:test";
import { auth } from "@sentrello/auth";
import { memberWith, signUpAsOwner } from "@sentrello/auth/testing";
import { and, db, eq, inArray, schema } from "@sentrello/db";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import { recordChanged } from "@sentrello/db/record-events";
import { registerForTest } from "@sentrello/module-sdk";
import proCore from "./index";
import { definitions, runSteps, runs, versions } from "./workflow-schema";

/**
 * A customer's portal link is not something an automation can say out loud.
 *
 * `portalToken` is the whole of a customer's portal login: anybody holding it
 * reads that customer's invoices with no session at all. The CRM's own routes
 * strip it from every row they answer with, so nobody with `crm` rights alone
 * ever sees one. An automation read the row whole, though, and three things
 * followed from that:
 *
 * - `{{record.portalToken}}` filled in, so a rule written by somebody with no
 *   invoicing rights could put a customer's invoices into a task title, an
 *   email or a call to anywhere;
 * - the run log kept the row as the run's context, and the run log is read on
 *   `crm: read` — the seeded read-only policy included;
 * - so did every step's input.
 *
 * Asserted as the person who could not see it before: a colleague with
 * `crm: read` and nothing else.
 */

const suffix = crypto.randomUUID().slice(0, 8);
const app = registerForTest(proCore);

let orgId: string;
let headers: Headers;
let userId: string;
let reader: { headers: Headers; userId: string };

const TOKEN = `portal-${crypto.randomUUID()}`;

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
    email: `wf-credentials-${suffix}@example.test`,
    password: "correct-horse-battery-staple",
    name: "Owner",
  });
  const cookie = signUp.headers.get("set-cookie");
  if (!cookie) throw new Error("sign-up returned no session cookie");
  userId = signUp.response.user.id;
  headers = new Headers({ cookie, "content-type": "application/json" });

  const org = await auth.api.createOrganization({
    body: { name: `Credentials ${suffix}`, slug: `wf-cred-${suffix}` },
    headers,
  });
  if (!org) throw new Error("could not create organization");
  orgId = org.id;
  await auth.api.setActiveOrganization({
    body: { organizationId: org.id },
    headers,
  });

  reader = await memberWith({
    organizationId: orgId,
    ownerHeaders: headers,
    permission: { crm: ["read"] },
    email: `wf-credentials-reader-${suffix}@example.test`,
  });
});

afterAll(async () => {
  for (const t of [
    runSteps,
    runs,
    versions,
    definitions,
    schema.recordEvents,
    schema.tasks,
    schema.contacts,
  ]) {
    await db.delete(t).where(eq(t.organizationId, orgId));
  }
  await db.delete(schema.member).where(eq(schema.member.organizationId, orgId));
  await db
    .delete(schema.organizations)
    .where(eq(schema.organizations.id, orgId));
  const people = [userId, reader.userId];
  await db.delete(schema.session).where(inArray(schema.session.userId, people));
  await db.delete(schema.account).where(inArray(schema.account.userId, people));
  await db.delete(schema.user).where(inArray(schema.user.id, people));
});

async function ranFor(definitionId: string) {
  for (let i = 0; i < 60; i++) {
    const [run] = await db
      .select()
      .from(runs)
      .where(eq(runs.definitionId, definitionId));
    if (run && run.status !== "running") return run;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error("the automation never ran");
}

test("an automation cannot read a customer's portal link out to a crm reader", async () => {
  const made = await post("/api/workflows", {
    name: `Welcome ${suffix}`,
    trigger: { kind: "record", entity: "contact", action: "created" },
    steps: [
      {
        name: "welcome",
        kind: "create-task",
        settings: { title: "Link: {{record.portalToken}}." },
      },
    ],
  });
  expect(made.status).toBe(201);
  const id = (await json<{ workflow: { id: string } }>(made)).workflow.id;
  expect((await post(`/api/workflows/${id}/publish`, {})).status).toBe(200);

  // The row as the CRM writes it and announces it: credential and all.
  const [contact] = await db
    .insert(schema.contacts)
    .values({
      organizationId: orgId,
      name: `Priya ${suffix}`,
      portalToken: TOKEN,
    })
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

  const run = await ranFor(id);
  expect(run.status).toBe("done");

  // The message the automation wrote, where a crm reader reads it.
  const [task] = await db
    .select({ title: schema.tasks.title })
    .from(schema.tasks)
    .where(
      and(
        eq(schema.tasks.organizationId, orgId),
        eq(schema.tasks.contactId, contact.id),
      ),
    );
  expect(task?.title).toBe("Link: .");

  // And the run log, read by somebody with `crm: read` and nothing else.
  const log = await app.request(
    `http://localhost/api/workflows/runs/${run.id}`,
    {
      headers: reader.headers,
    },
  );
  expect(log.status).toBe(200);
  expect(await log.text()).not.toContain(TOKEN);

  // Run by hand reads the row itself, which is the other way in.
  const byHand = await post(`/api/workflows/${id}/run`, {
    entity: "contact",
    recordId: contact.id,
  });
  expect(byHand.status).toBe(200);
  const all = await db.select().from(runs).where(eq(runs.definitionId, id));
  expect(all).toHaveLength(2);
  expect(JSON.stringify(all)).not.toContain(TOKEN);
  const steps = await db
    .select()
    .from(runSteps)
    .where(eq(runSteps.organizationId, orgId));
  expect(JSON.stringify(steps)).not.toContain(TOKEN);
});

/**
 * A call-out's headers are the other end's password.
 *
 * `Authorization: Bearer …` is how a call-out says who it is to the service
 * it calls, and the rule and its run log are read on `crm: read`. The webhook
 * secret was taken out of those answers for the same reason; the headers a
 * manager typed for the other end were still there, on the version and on
 * every step the run wrote down. A reader sees which headers are sent, not
 * what is in them.
 */
test("a crm reader sees a call-out's header names, not their values", async () => {
  const SECRET = `Bearer ${crypto.randomUUID()}`;
  const made = await post("/api/workflows", {
    name: `Tell the warehouse ${suffix}`,
    trigger: { kind: "record", entity: "deal", action: "updated" },
    steps: [
      {
        name: "tell",
        kind: "call-out",
        settings: {
          url: "https://warehouse.example.test/orders",
          headers: { Authorization: SECRET },
        },
      },
    ],
  });
  expect(made.status).toBe(201);
  const id = (await json<{ workflow: { id: string } }>(made)).workflow.id;
  const [version] = await db
    .select()
    .from(versions)
    .where(eq(versions.definitionId, id));
  if (!version) throw new Error("no version");

  const [run] = await db
    .insert(runs)
    .values({
      organizationId: orgId,
      definitionId: id,
      versionId: version.id,
      status: "failed",
      context: { record: null, steps: {} },
    })
    .returning();
  if (!run) throw new Error("no run");
  await db.insert(runSteps).values({
    organizationId: orgId,
    runId: run.id,
    position: 0,
    name: "tell",
    kind: "call-out",
    status: "failed",
    input: version.steps[0]?.settings as Record<string, unknown>,
  });

  const as = (headers: Headers, path: string) =>
    app.request(`http://localhost${path}`, { headers });

  for (const path of [
    `/api/workflows/${id}`,
    `/api/workflows/runs/${run.id}`,
  ]) {
    const read = await as(reader.headers, path);
    expect(read.status).toBe(200);
    const text = await read.text();
    expect(text).toContain("Authorization");
    expect(text).not.toContain(SECRET);

    // Whoever may manage it still reads it whole, to correct it.
    expect(await (await as(headers, path)).text()).toContain(SECRET);
  }
});

/**
 * Runs written before the credential was taken off still hold it, so the log
 * takes it off again on the way out — the list and the single run alike.
 */
test("a run logged before the fix does not hand its portal link to a reader", async () => {
  const made = await post("/api/workflows", {
    name: `Old runs ${suffix}`,
    trigger: { kind: "record", entity: "contact", action: "created" },
    steps: [{ name: "note", kind: "create-task", settings: { title: "Hi" } }],
  });
  expect(made.status).toBe(201);
  const id = (await json<{ workflow: { id: string } }>(made)).workflow.id;
  const [version] = await db
    .select()
    .from(versions)
    .where(eq(versions.definitionId, id));
  if (!version) throw new Error("no version");
  const OLD = `portal-${crypto.randomUUID()}`;
  const [run] = await db
    .insert(runs)
    .values({
      organizationId: orgId,
      definitionId: id,
      versionId: version.id,
      status: "done",
      context: {
        record: { id: "x", name: "Old", portalToken: OLD },
        entity: "contact",
        steps: {},
      },
    })
    .returning();
  if (!run) throw new Error("no run");

  for (const path of [
    `/api/workflows/${id}/runs`,
    `/api/workflows/${id}/runs?page=1`,
    `/api/workflows/runs/${run.id}`,
  ]) {
    const res = await app.request(`http://localhost${path}`, {
      headers: reader.headers,
    });
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).toContain("Old");
    expect(text).not.toContain(OLD);
  }
});
