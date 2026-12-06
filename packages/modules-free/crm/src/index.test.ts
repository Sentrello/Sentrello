import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { unlink } from "node:fs/promises";
import { join } from "node:path";
import { auth } from "@sentrello/auth";
import { signUpAsOwner } from "@sentrello/auth/testing";
import { db, inArray, schema } from "@sentrello/db";
import { UNPAGED_MAX } from "@sentrello/db/list-query";
import { dropOrganization, makeOrganization } from "@sentrello/db/testing";
import {
  attachmentFile,
  deletionsCanBeRestored,
  type SentrelloEnv,
} from "@sentrello/module-sdk";
import { and, eq, like, sql } from "drizzle-orm";
import { Hono } from "hono";
import crm, { displayName, toCsv } from "./index";

const suffix = crypto.randomUUID().slice(0, 8);
const email = `crm-${suffix}@example.test`;
const app = new Hono<SentrelloEnv>();

let orgId: string;
let headers: Headers;

// Attachments are written under the data directory, which defaults to /data —
// not somewhere a test may write.
process.env.SENTRELLO_DATA_DIR = `/tmp/sentrello-test-${crypto.randomUUID().slice(0, 8)}`;

beforeAll(async () => {
  crm.register({
    app,
    registerNav: () => {},
    registerPermission: () => {},
    registerSummary: () => {},
    registerWidget: () => {},
    registerAccountSection: () => {},
    registerSearch: () => {},
    registerPersonalData: () => {},
    registerOnboarding: () => {},
    registerCrawlable: () => {},
    provide: () => {},
    registerJob: () => {},
  });

  const signUp = await signUpAsOwner({
    email,
    password: "correct-horse-battery-staple",
    name: "Owner",
  });
  const cookie = signUp.headers.get("set-cookie");
  if (!cookie) throw new Error("sign-up returned no session cookie");
  headers = new Headers({ cookie, "content-type": "application/json" });

  const org = await auth.api.createOrganization({
    body: { name: `CRM ${suffix}`, slug: `crm-${suffix}` },
    headers,
  });
  if (!org) throw new Error("could not create organization");
  orgId = org.id;
  await auth.api.setActiveOrganization({
    body: { organizationId: orgId },
    headers,
  });
});

afterAll(async () => {
  /**
   * Notes, tasks and activities as well as the contacts they hang from.
   *
   * They are keyed by organization but nothing deleted them, so a few hundred
   * accumulated across runs — invisible until another module's test asked the
   * database a question and got somebody else's rows back.
   */
  // Taggables are keyed by the tag rather than by the organization, so they go
  // with the tags they hang from.
  const tags = await db
    .select({ id: schema.tags.id })
    .from(schema.tags)
    .where(eq(schema.tags.organizationId, orgId));
  if (tags.length > 0) {
    await db.delete(schema.taggables).where(
      inArray(
        schema.taggables.tagId,
        tags.map((t) => t.id),
      ),
    );
  }

  for (const [table, column] of [
    [schema.notes, schema.notes.organizationId],
    [schema.tasks, schema.tasks.organizationId],
    [schema.activities, schema.activities.organizationId],
    [schema.consentRecords, schema.consentRecords.organizationId],
    [schema.tags, schema.tags.organizationId],
    [schema.deals, schema.deals.organizationId],
    [schema.companies, schema.companies.organizationId],
    [schema.contacts, schema.contacts.organizationId],
    [schema.crmSettings, schema.crmSettings.organizationId],
  ] as const) {
    await db.delete(table).where(eq(column, orgId));
  }
  await db.delete(schema.member).where(eq(schema.member.organizationId, orgId));
  await db
    .delete(schema.organizations)
    .where(eq(schema.organizations.id, orgId));
  const [u] = await db
    .select({ id: schema.user.id })
    .from(schema.user)
    .where(eq(schema.user.email, email));
  if (u) {
    await db.delete(schema.session).where(eq(schema.session.userId, u.id));
    await db.delete(schema.account).where(eq(schema.account.userId, u.id));
    await db.delete(schema.user).where(eq(schema.user.id, u.id));
  }
});

test("create returns the row under a singular key and scopes it to the org", async () => {
  const res = await app.request("http://localhost/api/contacts", {
    method: "POST",
    headers,
    body: JSON.stringify({ name: "Acme Ltd", email: "ap@acme.test" }),
  });
  expect(res.status).toBe(201);
  const body = (await res.json()) as {
    contact: { id: string; organizationId: string };
  };
  expect(body.contact.organizationId).toBe(orgId);
});

test("list returns rows under a plural key", async () => {
  const res = await app.request("http://localhost/api/contacts", { headers });
  const body = (await res.json()) as { contacts: { name: string }[] };
  expect(body.contacts.map((c) => c.name)).toContain("Acme Ltd");
});

test("a row belonging to another organization is invisible and unpatchable", async () => {
  // The other business is a row rather than a string: since 2026-09-27 an
  // organization id that names nobody cannot own a contact at all.
  const theirs = await makeOrganization(`other-org-${suffix}`);
  const [foreign] = await db
    .insert(schema.contacts)
    .values({ organizationId: theirs, name: "Not Yours" })
    .returning();
  if (!foreign) throw new Error("could not create foreign contact");

  const list = await app.request("http://localhost/api/contacts", { headers });
  const body = (await list.json()) as { contacts: { id: string }[] };
  expect(body.contacts.some((c) => c.id === foreign.id)).toBe(false);

  const patch = await app.request(
    `http://localhost/api/contacts/${foreign.id}`,
    { method: "PATCH", headers, body: JSON.stringify({ name: "Hijacked" }) },
  );
  expect(patch.status).toBe(404);

  const [after] = await db
    .select()
    .from(schema.contacts)
    .where(eq(schema.contacts.id, foreign.id));
  expect(after?.name).toBe("Not Yours");

  await dropOrganization(theirs);
});

test("a patch cannot move a row into another organization", async () => {
  const created = await app.request("http://localhost/api/contacts", {
    method: "POST",
    headers,
    body: JSON.stringify({ name: "Movable" }),
  });
  const { contact } = (await created.json()) as { contact: { id: string } };

  const res = await app.request(`http://localhost/api/contacts/${contact.id}`, {
    method: "PATCH",
    headers,
    body: JSON.stringify({ name: "Moved", organizationId: "somewhere-else" }),
  });
  expect(res.status).toBe(200);

  const [after] = await db
    .select()
    .from(schema.contacts)
    .where(eq(schema.contacts.id, contact.id));
  expect(after?.organizationId).toBe(orgId);
  expect(after?.name).toBe("Moved");
});

test("delete removes only this organization's row", async () => {
  const created = await app.request("http://localhost/api/contacts", {
    method: "POST",
    headers,
    body: JSON.stringify({ name: "Temporary" }),
  });
  const { contact } = (await created.json()) as { contact: { id: string } };

  const res = await app.request(`http://localhost/api/contacts/${contact.id}`, {
    method: "DELETE",
    headers,
  });
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ deleted: contact.id });

  const again = await app.request(
    `http://localhost/api/contacts/${contact.id}`,
    { method: "DELETE", headers },
  );
  expect(again.status).toBe(404);
});

test("a customer with no history deletes cleanly", async () => {
  const [contact] = await db
    .insert(schema.contacts)
    .values({ organizationId: orgId, name: "Mistyped entry" })
    .returning();

  const res = await app.request(
    `http://localhost/api/contacts/${contact?.id}`,
    { method: "DELETE", headers },
  );
  expect(res.status).toBe(200);

  const rows = await db
    .select()
    .from(schema.contacts)
    .where(eq(schema.contacts.id, contact?.id ?? ""));
  expect(rows).toHaveLength(0);
});

/**
 * JSON has no date type, so a client can only send a string — and the column
 * is a timestamp. Drizzle handed the string to the driver, which called
 * `.toISOString()` on it and threw, so every client that sent a date got a 500
 * and no indication why.
 */
test("a date sent as a string is accepted, because that is the only way to send one", async () => {
  const contact = await app.request("http://localhost/api/contacts", {
    method: "POST",
    headers,
    body: JSON.stringify({ name: "Date Test" }),
  });
  const { contact: c } = (await contact.json()) as { contact: { id: string } };

  const res = await app.request("http://localhost/api/activities", {
    method: "POST",
    headers,
    body: JSON.stringify({
      contactId: c.id,
      type: "note",
      body: "Called about the gutters",
      occurredAt: "2026-08-13T09:30:00.000Z",
    }),
  });
  expect(res.status).toBe(201);

  const { activity } = (await res.json()) as {
    activity: { occurredAt: string };
  };
  expect(new Date(activity.occurredAt).toISOString()).toBe(
    "2026-08-13T09:30:00.000Z",
  );
});

test("a date that is not a date is refused, not a 500", async () => {
  const res = await app.request("http://localhost/api/tasks", {
    method: "POST",
    headers,
    body: JSON.stringify({ title: "Bad date", dueAt: "next Tuesday-ish" }),
  });
  expect(res.status).toBe(400);
  expect(((await res.json()) as { error: string }).error).toContain("dueAt");
});

test("an omitted date is still omitted", async () => {
  const res = await app.request("http://localhost/api/tasks", {
    method: "POST",
    headers,
    body: JSON.stringify({ title: "No due date" }),
  });
  expect(res.status).toBe(201);
});

/** A task to act on, with a due date a week out. */
async function madeTask(title: string, dueInDays = 7) {
  const res = await app.request("http://localhost/api/tasks", {
    method: "POST",
    headers,
    body: JSON.stringify({
      title,
      dueAt: new Date(Date.now() + dueInDays * 86_400_000).toISOString(),
    }),
  });
  const { task } = (await res.json()) as {
    task: { id: string; dueAt: string; done: boolean };
  };
  return task;
}

test("ticking a task off records when it was done", async () => {
  const task = await madeTask("Send the engagement letter");
  expect(task.done).toBe(false);

  const res = await app.request(
    `http://localhost/api/tasks/${task.id}/complete`,
    { method: "POST", headers },
  );
  expect(res.status).toBe(200);

  const [row] = await db
    .select()
    .from(schema.tasks)
    .where(eq(schema.tasks.id, task.id));
  expect(row?.done).toBe(true);
  // Without the timestamp a finished task cannot be read back in order, and
  // "what did we get done last week" has no answer.
  expect(row?.doneAt).not.toBeNull();
});

test("a completed task can be put back", async () => {
  // Ticked the wrong row. Without this the only way back is the database.
  const task = await madeTask("Chase the searches");
  await app.request(`http://localhost/api/tasks/${task.id}/complete`, {
    method: "POST",
    headers,
  });

  const res = await app.request(
    `http://localhost/api/tasks/${task.id}/complete`,
    { method: "POST", headers, body: JSON.stringify({ done: false }) },
  );
  expect(res.status).toBe(200);

  const [row] = await db
    .select()
    .from(schema.tasks)
    .where(eq(schema.tasks.id, task.id));
  expect(row?.done).toBe(false);
  expect(row?.doneAt).toBeNull();
});

test("postponing moves the due date by a day or by a week", async () => {
  const task = await madeTask("Call about the lease", 3);
  const started = new Date(task.dueAt).getTime();

  const day = await app.request(
    `http://localhost/api/tasks/${task.id}/postpone`,
    { method: "POST", headers, body: JSON.stringify({ by: "day" }) },
  );
  expect(day.status).toBe(200);

  const [afterDay] = await db
    .select()
    .from(schema.tasks)
    .where(eq(schema.tasks.id, task.id));
  expect(afterDay?.dueAt?.getTime()).toBe(started + 86_400_000);

  await app.request(`http://localhost/api/tasks/${task.id}/postpone`, {
    method: "POST",
    headers,
    body: JSON.stringify({ by: "week" }),
  });
  const [afterWeek] = await db
    .select()
    .from(schema.tasks)
    .where(eq(schema.tasks.id, task.id));
  expect(afterWeek?.dueAt?.getTime()).toBe(started + 8 * 86_400_000);
});

test("postponing a task with no due date puts one on it", async () => {
  // Otherwise the button does nothing at all, silently, which reads as broken.
  const res = await app.request("http://localhost/api/tasks", {
    method: "POST",
    headers,
    body: JSON.stringify({ title: "Someday" }),
  });
  const { task } = (await res.json()) as { task: { id: string } };

  await app.request(`http://localhost/api/tasks/${task.id}/postpone`, {
    method: "POST",
    headers,
    body: JSON.stringify({ by: "week" }),
  });

  const [row] = await db
    .select()
    .from(schema.tasks)
    .where(eq(schema.tasks.id, task.id));
  expect(row?.dueAt).not.toBeNull();
});

test("postponing by something that is not a day or a week is refused", async () => {
  const task = await madeTask("Whatever");
  const res = await app.request(
    `http://localhost/api/tasks/${task.id}/postpone`,
    { method: "POST", headers, body: JSON.stringify({ by: "fortnight" }) },
  );
  expect(res.status).toBe(400);
});

test("task actions cannot reach into another organization", async () => {
  // The whole tenancy rule in one place: a task id is a uuid somebody could
  // hold, and holding it must not be enough.
  const theirOrg = await makeOrganization(`not-${orgId}`);
  const [theirs] = await db
    .insert(schema.tasks)
    .values({
      organizationId: theirOrg,
      title: "Someone else's business",
      dueAt: new Date(),
    })
    .returning();
  if (!theirs) throw new Error("could not create the other org's task");

  for (const action of ["complete", "postpone"]) {
    const res = await app.request(
      `http://localhost/api/tasks/${theirs.id}/${action}`,
      { method: "POST", headers, body: JSON.stringify({ by: "day" }) },
    );
    expect(res.status).toBe(404);
  }

  const [untouched] = await db
    .select()
    .from(schema.tasks)
    .where(eq(schema.tasks.id, theirs.id));
  expect(untouched?.done).toBe(false);
  expect(untouched?.title).toBe("Someone else's business");

  await dropOrganization(theirOrg);
});

/**
 * A task that belongs to the account rather than to a person.
 *
 * "Renew the retainer" is owed by the company. Filed against whichever contact
 * answered the phone last time, it disappears the day that person leaves.
 */
test("a task can belong to a company, and lists under that company", async () => {
  const madeCompany = async (name: string) => {
    const res = await app.request("http://localhost/api/companies", {
      method: "POST",
      headers,
      body: JSON.stringify({ name }),
    });
    const { company } = (await res.json()) as { company: { id: string } };
    return company.id;
  };

  const mine = await madeCompany("Retainer Holdings");
  const theirs = await madeCompany("Somebody Else Ltd");

  const created = await app.request("http://localhost/api/tasks", {
    method: "POST",
    headers,
    body: JSON.stringify({ title: "Renew the retainer", companyId: mine }),
  });
  expect(created.status).toBe(201);
  const { task } = (await created.json()) as {
    task: { id: string; companyId: string };
  };
  expect(task.companyId).toBe(mine);

  const listed = await app.request(
    `http://localhost/api/tasks?companyId=${mine}`,
    { headers },
  );
  const { tasks } = (await listed.json()) as { tasks: { id: string }[] };
  expect(tasks.map((t) => t.id)).toContain(task.id);

  // And it does not show up under a company it has nothing to do with.
  const other = await app.request(
    `http://localhost/api/tasks?companyId=${theirs}`,
    { headers },
  );
  const elsewhere = (await other.json()) as { tasks: { id: string }[] };
  expect(elsewhere.tasks.map((t) => t.id)).not.toContain(task.id);
});

/**
 * The display name is written, not computed.
 *
 * Invoices, quotes and the customer portal select `name` directly, so an
 * invoice addressed to nobody because somebody edited a surname would surface
 * far from the CRM that caused it.
 */
test("a contact's display name follows its first and last name", () => {
  expect(displayName({ firstName: "Ada", lastName: "Lovelace" })).toBe(
    "Ada Lovelace",
  );
  expect(displayName({ firstName: "  Ada  ", lastName: "" })).toBe("Ada");
});

test("an edit that never mentions a name does not wipe it", () => {
  // Most existing contacts are a single string with no first or last name at
  // all; a PATCH changing a phone number must leave that alone.
  expect(displayName({ name: "Redwood Handyman Co." })).toBe(
    "Redwood Handyman Co.",
  );
  expect(displayName({ phone: "0117 496 0000" })).toBeUndefined();
});

/**
 * Moving a card on the kanban. Stage and position travel together because
 * dragging is one action — two calls would leave a card that changed column
 * but not order if the second failed.
 */
test("a deal moves column and position in one call", async () => {
  const created = await app.request("http://localhost/api/deals", {
    method: "POST",
    headers,
    body: JSON.stringify({ name: "Roof repair", amountCents: 120_000 }),
  });
  expect(created.status).toBe(201);
  const { deal } = (await created.json()) as { deal: { id: string } };

  const moved = await app.request(
    `http://localhost/api/deals/${deal.id}/move`,
    {
      method: "PATCH",
      headers,
      body: JSON.stringify({ stage: "won", position: 2 }),
    },
  );
  expect(moved.status).toBe(200);
  const body = (await moved.json()) as {
    deal: { stage: string; position: number };
  };
  expect(body.deal.stage).toBe("won");
  expect(body.deal.position).toBe(2);
});

test("a move that says nothing is refused rather than silently doing nothing", async () => {
  const created = await app.request("http://localhost/api/deals", {
    method: "POST",
    headers,
    body: JSON.stringify({ name: "Gutter clean" }),
  });
  const { deal } = (await created.json()) as { deal: { id: string } };

  const res = await app.request(`http://localhost/api/deals/${deal.id}/move`, {
    method: "PATCH",
    headers,
    body: JSON.stringify({}),
  });
  expect(res.status).toBe(400);
});

/**
 * A contact that cannot show what it is attached to is a row in a table. This
 * endpoint is what the UI reads to stop the application looking like unrelated
 * parts.
 */
test("a contact comes back with everything it connects to", async () => {
  const madeContact = await app.request("http://localhost/api/contacts", {
    method: "POST",
    headers,
    body: JSON.stringify({ firstName: "Ada", lastName: "Lovelace" }),
  });
  const { contact } = (await madeContact.json()) as {
    contact: { id: string; name: string };
  };
  expect(contact.name).toBe("Ada Lovelace");

  await app.request("http://localhost/api/notes", {
    method: "POST",
    headers,
    body: JSON.stringify({
      entityType: "contact",
      entityId: contact.id,
      text: "Wants a quote for the roof",
    }),
  });
  await app.request("http://localhost/api/deals", {
    method: "POST",
    headers,
    body: JSON.stringify({ name: "Roof", contactIds: [contact.id] }),
  });

  const res = await app.request(
    `http://localhost/api/contacts/${contact.id}/related`,
    { headers },
  );
  expect(res.status).toBe(200);
  const related = (await res.json()) as {
    notes: unknown[];
    deals: { name: string }[];
  };
  expect(related.notes).toHaveLength(1);
  expect(related.deals.map((d) => d.name)).toEqual(["Roof"]);
});

test("another organisation's contact is not found", async () => {
  // The org filter is the tenant boundary; a related-records endpoint that
  // spans five tables is exactly where forgetting it would leak most.
  const res = await app.request(
    "http://localhost/api/contacts/00000000-0000-0000-0000-000000000000/related",
    { headers },
  );
  expect(res.status).toBe(404);
});

test("a deal is created with the fields the caller sent", async () => {
  // The demo seed hit a 500 here: every column inserted as its default, so the
  // NOT NULL name failed. Worth pinning the whole body rather than one field.
  const res = await app.request("http://localhost/api/deals", {
    method: "POST",
    headers,
    body: JSON.stringify({
      name: "Cellar damp works",
      companyId: null,
      contactIds: [],
      stage: "proposal",
      amountCents: 220_000,
      category: "Repair",
      position: 0,
    }),
  });
  expect(res.status).toBe(201);
  const { deal } = (await res.json()) as {
    deal: { name: string; stage: string; amountCents: number };
  };
  expect(deal.name).toBe("Cellar damp works");
  expect(deal.stage).toBe("proposal");
  expect(deal.amountCents).toBe(220_000);
});

/**
 * The far side of the link on a contact. A company name that opened a list of
 * every company would look like a connection and behave like a dead end.
 */
test("a company comes back with its people and its deals", async () => {
  const madeCo = await app.request("http://localhost/api/companies", {
    method: "POST",
    headers,
    body: JSON.stringify({ name: "Ellesmere Dental", sector: "Healthcare" }),
  });
  const { company } = (await madeCo.json()) as { company: { id: string } };

  await app.request("http://localhost/api/contacts", {
    method: "POST",
    headers,
    body: JSON.stringify({
      firstName: "Sunniva",
      lastName: "Restrepo",
      companyId: company.id,
    }),
  });
  await app.request("http://localhost/api/deals", {
    method: "POST",
    headers,
    body: JSON.stringify({
      name: "Surgery 3 fit-out",
      companyId: company.id,
      amountCents: 1_150_000,
    }),
  });

  const res = await app.request(
    `http://localhost/api/companies/${company.id}/related`,
    { headers },
  );
  expect(res.status).toBe(200);
  const body = (await res.json()) as {
    contacts: { name: string }[];
    deals: { name: string }[];
  };
  expect(body.contacts.map((p) => p.name)).toEqual(["Sunniva Restrepo"]);
  expect(body.deals.map((d) => d.name)).toEqual(["Surgery 3 fit-out"]);
});

/**
 * Tags. `taggables` has no organizationId of its own — it is scoped through
 * the tag it points at, so these routes are the only thing standing between a
 * guessed id and labelling another business's records.
 */
test("a tag can be put on a contact and taken off again", async () => {
  const madeTag = await app.request("http://localhost/api/tags", {
    method: "POST",
    headers,
    body: JSON.stringify({ name: "Repeat customer", color: "#22c55e" }),
  });
  const { tag } = (await madeTag.json()) as { tag: { id: string } };

  const madeContact = await app.request("http://localhost/api/contacts", {
    method: "POST",
    headers,
    body: JSON.stringify({ firstName: "Vernon", lastName: "Achebe" }),
  });
  const { contact } = (await madeContact.json()) as {
    contact: { id: string };
  };

  const attached = await app.request(
    `http://localhost/api/contacts/${contact.id}/tags`,
    { method: "POST", headers, body: JSON.stringify({ tagId: tag.id }) },
  );
  expect(attached.status).toBe(201);

  let related = (await (
    await app.request(`http://localhost/api/contacts/${contact.id}/related`, {
      headers,
    })
  ).json()) as { tags: { id: string }[] };
  expect(related.tags.map((t) => t.id)).toEqual([tag.id]);

  const removed = await app.request(
    `http://localhost/api/contacts/${contact.id}/tags/${tag.id}`,
    { method: "DELETE", headers },
  );
  expect(removed.status).toBe(204);

  related = (await (
    await app.request(`http://localhost/api/contacts/${contact.id}/related`, {
      headers,
    })
  ).json()) as { tags: { id: string }[] };
  expect(related.tags).toHaveLength(0);
});

test("tagging twice does not label the record twice", async () => {
  // Somebody clicks twice. A duplicate row would show the same label on the
  // record two times over.
  const madeTag = await app.request("http://localhost/api/tags", {
    method: "POST",
    headers,
    body: JSON.stringify({ name: "Urgent" }),
  });
  const { tag } = (await madeTag.json()) as { tag: { id: string } };
  const madeContact = await app.request("http://localhost/api/contacts", {
    method: "POST",
    headers,
    body: JSON.stringify({ firstName: "Twice", lastName: "Clicked" }),
  });
  const { contact } = (await madeContact.json()) as { contact: { id: string } };

  for (let i = 0; i < 2; i += 1) {
    await app.request(`http://localhost/api/contacts/${contact.id}/tags`, {
      method: "POST",
      headers,
      body: JSON.stringify({ tagId: tag.id }),
    });
  }

  const related = (await (
    await app.request(`http://localhost/api/contacts/${contact.id}/related`, {
      headers,
    })
  ).json()) as { tags: unknown[] };
  expect(related.tags).toHaveLength(1);
});

test("a tag that is not this organisation's cannot be attached", async () => {
  const madeContact = await app.request("http://localhost/api/contacts", {
    method: "POST",
    headers,
    body: JSON.stringify({ firstName: "Someone", lastName: "Else" }),
  });
  const { contact } = (await madeContact.json()) as { contact: { id: string } };

  const res = await app.request(
    `http://localhost/api/contacts/${contact.id}/tags`,
    {
      method: "POST",
      headers,
      body: JSON.stringify({
        tagId: "00000000-0000-0000-0000-000000000000",
      }),
    },
  );
  expect(res.status).toBe(404);
});

/**
 * The board links to a deal, so this endpoint is what stops every card being a
 * dead end — the same failure a contact's company link had before companies
 * got a screen.
 */
test("a deal comes back with its company and the people on it", async () => {
  const madeCo = await app.request("http://localhost/api/companies", {
    method: "POST",
    headers,
    body: JSON.stringify({ name: "The Brixton Tap" }),
  });
  const { company } = (await madeCo.json()) as { company: { id: string } };

  const madePerson = await app.request("http://localhost/api/contacts", {
    method: "POST",
    headers,
    body: JSON.stringify({ firstName: "Dermot", lastName: "Kavanagh" }),
  });
  const { contact } = (await madePerson.json()) as { contact: { id: string } };

  const madeDeal = await app.request("http://localhost/api/deals", {
    method: "POST",
    headers,
    body: JSON.stringify({
      name: "Cellar damp works",
      companyId: company.id,
      contactIds: [contact.id],
      amountCents: 220_000,
    }),
  });
  const { deal } = (await madeDeal.json()) as { deal: { id: string } };

  const res = await app.request(
    `http://localhost/api/deals/${deal.id}/related`,
    { headers },
  );
  expect(res.status).toBe(200);
  const body = (await res.json()) as {
    company: { name: string } | null;
    contacts: { name: string }[];
  };
  expect(body.company?.name).toBe("The Brixton Tap");
  expect(body.contacts.map((p) => p.name)).toEqual(["Dermot Kavanagh"]);
});

test("a deal only returns the contacts actually on it", async () => {
  // Contacts are gathered in memory from a jsonb array, so the filter is the
  // thing doing the work — get it wrong and every contact appears on every
  // deal.
  await app.request("http://localhost/api/contacts", {
    method: "POST",
    headers,
    body: JSON.stringify({ firstName: "Not", lastName: "Involved" }),
  });
  const madeDeal = await app.request("http://localhost/api/deals", {
    method: "POST",
    headers,
    body: JSON.stringify({ name: "Nobody's deal", contactIds: [] }),
  });
  const { deal } = (await madeDeal.json()) as { deal: { id: string } };

  const res = await app.request(
    `http://localhost/api/deals/${deal.id}/related`,
    { headers },
  );
  const body = (await res.json()) as { contacts: unknown[] };
  expect(body.contacts).toHaveLength(0);
});

/**
 * Editing has to be able to clear a field as well as set one. An empty string
 * where a null belongs leaves "" in the database, which reads back as a value
 * and prints as a blank line on an invoice.
 */
test("a contact's details can be corrected, including cleared", async () => {
  const made = await app.request("http://localhost/api/contacts", {
    method: "POST",
    headers,
    body: JSON.stringify({
      firstName: "Marguerite",
      lastName: "Osei",
      title: "Owner",
      phone: "503 555 0142",
    }),
  });
  const { contact } = (await made.json()) as { contact: { id: string } };

  const res = await app.request(`http://localhost/api/contacts/${contact.id}`, {
    method: "PATCH",
    headers,
    body: JSON.stringify({
      firstName: "Marguerite",
      lastName: "Osei-Bonsu",
      title: null,
      phones: [{ label: "mobile", value: "503 555 0187" }],
    }),
  });
  expect(res.status).toBe(200);

  const body = (await res.json()) as {
    contact: {
      name: string;
      title: string | null;
      phones: { value: string }[] | null;
    };
  };
  // The display name follows the surname change, because invoices read it.
  expect(body.contact.name).toBe("Marguerite Osei-Bonsu");
  expect(body.contact.title).toBeNull();
  expect(body.contact.phones?.[0]?.value).toBe("503 555 0187");
});

test("a company can be corrected after it is created", async () => {
  const made = await app.request("http://localhost/api/companies", {
    method: "POST",
    headers,
    body: JSON.stringify({ name: "Brixton Tap" }),
  });
  const { company } = (await made.json()) as { company: { id: string } };

  const res = await app.request(
    `http://localhost/api/companies/${company.id}`,
    {
      method: "PATCH",
      headers,
      body: JSON.stringify({ name: "The Brixton Tap", size: 12, sector: null }),
    },
  );
  expect(res.status).toBe(200);
  const body = (await res.json()) as {
    company: { name: string; size: number | null; sector: string | null };
  };
  expect(body.company.name).toBe("The Brixton Tap");
  expect(body.company.size).toBe(12);
  expect(body.company.sector).toBeNull();
});

test("a deal's company and people can be changed after it exists", async () => {
  // They could only be set at creation, so a deal recorded against the wrong
  // customer could not be fixed — only deleted, taking its notes with it.
  const co = (await (
    await app.request("http://localhost/api/companies", {
      method: "POST",
      headers,
      body: JSON.stringify({ name: "Right Company" }),
    })
  ).json()) as { company: { id: string } };

  const person = (await (
    await app.request("http://localhost/api/contacts", {
      method: "POST",
      headers,
      body: JSON.stringify({ firstName: "Late", lastName: "Addition" }),
    })
  ).json()) as { contact: { id: string } };

  const made = (await (
    await app.request("http://localhost/api/deals", {
      method: "POST",
      headers,
      body: JSON.stringify({ name: "Misfiled job", contactIds: [] }),
    })
  ).json()) as { deal: { id: string } };

  const res = await app.request(`http://localhost/api/deals/${made.deal.id}`, {
    method: "PATCH",
    headers,
    body: JSON.stringify({
      companyId: co.company.id,
      contactIds: [person.contact.id],
    }),
  });
  expect(res.status).toBe(200);

  const related = (await (
    await app.request(`http://localhost/api/deals/${made.deal.id}/related`, {
      headers,
    })
  ).json()) as {
    company: { name: string } | null;
    contacts: { name: string }[];
  };
  expect(related.company?.name).toBe("Right Company");
  expect(related.contacts.map((p) => p.name)).toEqual(["Late Addition"]);
});

test("a contact can be moved to a different company", async () => {
  const first = (await (
    await app.request("http://localhost/api/companies", {
      method: "POST",
      headers,
      body: JSON.stringify({ name: "Old Employer" }),
    })
  ).json()) as { company: { id: string } };
  const second = (await (
    await app.request("http://localhost/api/companies", {
      method: "POST",
      headers,
      body: JSON.stringify({ name: "New Employer" }),
    })
  ).json()) as { company: { id: string } };

  const made = (await (
    await app.request("http://localhost/api/contacts", {
      method: "POST",
      headers,
      body: JSON.stringify({
        firstName: "Moved",
        lastName: "Jobs",
        companyId: first.company.id,
      }),
    })
  ).json()) as { contact: { id: string } };

  await app.request(`http://localhost/api/contacts/${made.contact.id}`, {
    method: "PATCH",
    headers,
    body: JSON.stringify({ companyId: second.company.id }),
  });

  const related = (await (
    await app.request(
      `http://localhost/api/contacts/${made.contact.id}/related`,
      { headers },
    )
  ).json()) as { company: { name: string } | null };
  expect(related.company?.name).toBe("New Employer");
});

/**
 * CSV quoting. A note reading `Called, no answer` becomes two columns without
 * it, and every row from there down is shifted by one — which looks like the
 * export lost data rather than mangled it.
 */
test("fields containing commas, quotes or newlines survive the round trip", () => {
  const csv = toCsv(
    ["Name", "Note"],
    [
      ["Osei", "Called, no answer"],
      ["Kavanagh", 'Said "next week"'],
      ["Achebe", "Line one\nLine two"],
    ],
  );
  expect(csv).toContain('"Called, no answer"');
  expect(csv).toContain('"Said ""next week"""');
  expect(csv).toContain('"Line one\nLine two"');
});

test("empty and missing values are blank, not the word null", () => {
  expect(toCsv(["A", "B"], [[null, undefined]])).toBe("A,B\r\n,\r\n");
});

test("rows end with CRLF, which is what a spreadsheet expects", () => {
  // A bare newline opens as one long row in Excel on some platforms.
  expect(toCsv(["A"], [["x"]])).toBe("A\r\nx\r\n");
});

test("contacts export as something a person could read", async () => {
  const co = (await (
    await app.request("http://localhost/api/companies", {
      method: "POST",
      headers,
      body: JSON.stringify({ name: "Ellesmere Dental" }),
    })
  ).json()) as { company: { id: string } };

  await app.request("http://localhost/api/contacts", {
    method: "POST",
    headers,
    body: JSON.stringify({
      firstName: "Sunniva",
      lastName: "Restrepo",
      companyId: co.company.id,
      email: "office@ellesmere.example",
      phones: [{ label: "mobile", value: "503 555 0187" }],
    }),
  });

  const res = await app.request("http://localhost/api/contacts/export.csv", {
    headers,
  });
  expect(res.status).toBe(200);
  expect(res.headers.get("content-type")).toContain("text/csv");

  const body = await res.text();
  expect(body).toContain("Sunniva,Restrepo");
  // The company's name, not its id: a spreadsheet of uuids is unreadable and
  // cannot be imported anywhere else.
  expect(body).toContain("Ellesmere Dental");
  expect(body).not.toContain(co.company.id);
  expect(body).toContain("mobile: 503 555 0187");
});

/**
 * A name typed into the public form is a formula by the time somebody opens
 * the export, unless the writer says otherwise. The whole route, not only the
 * helper: a route that built its own rows would pass the helper's test.
 */
test("a contact named as a formula exports as text", async () => {
  await app.request("http://localhost/api/contacts", {
    method: "POST",
    headers,
    body: JSON.stringify({ firstName: "=1+1", lastName: "Formulaic" }),
  });
  const res = await app.request("http://localhost/api/contacts/export.csv", {
    headers,
  });
  const body = await res.text();
  expect(body).toContain("'=1+1,Formulaic");
  expect(body).not.toMatch(/(^|,)=1\+1/m);
});

/**
 * Import. Without it a trial starts with an empty CRM and a re-typing job,
 * which is where most trials end.
 */
/**
 * Export, edit, import back: every contact came in as a second copy of
 * itself, and the second addresses and phones the export writes were lost.
 */
test("an import skips addresses already here and keeps the other ones", async () => {
  const send = (rows: Record<string, string>[]) =>
    app.request("http://localhost/api/contacts/import", {
      method: "POST",
      headers,
      body: JSON.stringify({ rows }),
    });
  const first = await send([
    {
      firstName: "Oona",
      lastName: "Lindqvist",
      email: "Oona@Example.test",
      otherEmails: "Work: oona@work.test; Home: oona@home.test",
      otherPhones: "mobile: 503 555 0101",
    },
    { firstName: "Oona", lastName: "Again", email: "oona@example.test" },
    // One name column, as most systems export it, and an opt-out date as
    // Excel writes it once the file has been opened.
    {
      fullName: "Pádraig Ó Sé",
      email: "padraig@example.test",
      doNotSell: "DO NOT SELL OR SHARE",
      doNotSellOn: "3/4/2026",
    },
  ]);
  const one = (await first.json()) as {
    imported: number;
    skipped: { why: string }[];
  };
  expect(one.imported).toBe(2);
  expect(one.skipped[0]?.why).toBe("already a contact with this email");

  const again = (await (
    await send([{ firstName: "Oona", email: "OONA@example.test" }])
  ).json()) as { imported: number };
  expect(again.imported).toBe(0);

  const [made] = await db
    .select()
    .from(schema.contacts)
    .where(
      and(
        eq(schema.contacts.organizationId, orgId),
        eq(schema.contacts.email, "Oona@Example.test"),
      ),
    );
  expect(made?.emails).toEqual([
    { label: "Work", value: "oona@work.test" },
    { label: "Home", value: "oona@home.test" },
  ]);
  expect(made?.phones).toEqual([{ label: "mobile", value: "503 555 0101" }]);
  const [padraig] = await db
    .select()
    .from(schema.contacts)
    .where(
      and(
        eq(schema.contacts.organizationId, orgId),
        eq(schema.contacts.email, "padraig@example.test"),
      ),
    );
  expect(padraig?.name).toBe("Pádraig Ó Sé");
  // Read by the business's country, and never as today. This one has none
  // set, so day first, as the bank import reads it: 3 April.
  expect(padraig?.doNotSellOn?.toISOString().slice(0, 10)).toBe("2026-04-03");
});

test("a spreadsheet of contacts comes in, creating companies as it goes", async () => {
  const res = await app.request("http://localhost/api/contacts/import", {
    method: "POST",
    headers,
    body: JSON.stringify({
      rows: [
        {
          firstName: "Dermot",
          lastName: "Kavanagh",
          company: "Brixton Tap Ltd",
          email: "d@example.com",
        },
        // Same company, spelled differently. Matching on the exact string
        // would create it twice and split the customer in two.
        {
          firstName: "Nuala",
          lastName: "Byrne",
          company: "brixton tap ltd",
        },
      ],
    }),
  });
  expect(res.status).toBe(200);

  const body = (await res.json()) as {
    imported: number;
    companiesCreated: number;
  };
  expect(body.imported).toBe(2);
  expect(body.companiesCreated).toBe(1);
});

test("nameless rows are reported, not silently dropped", async () => {
  // The blank lines at the bottom of every spreadsheet. Saying nothing about
  // them means somebody imports 500 rows, gets 480 contacts, and cannot tell
  // which twenty are missing.
  const res = await app.request("http://localhost/api/contacts/import", {
    method: "POST",
    headers,
    body: JSON.stringify({
      rows: [
        { firstName: "Real", lastName: "Person" },
        { firstName: "", lastName: "", email: "" },
      ],
    }),
  });
  const body = (await res.json()) as {
    imported: number;
    skipped: { row: number; why: string }[];
  };
  expect(body.imported).toBe(1);
  expect(body.skipped).toEqual([{ row: 3, why: "no name" }]);
});

test("an import that would take too long is refused rather than hanging", async () => {
  const rows = Array.from({ length: 5001 }, (_, i) => ({
    firstName: "A",
    lastName: String(i),
  }));
  const res = await app.request("http://localhost/api/contacts/import", {
    method: "POST",
    headers,
    body: JSON.stringify({ rows }),
  });
  expect(res.status).toBe(413);
});

test("an empty import says so instead of reporting success", async () => {
  const res = await app.request("http://localhost/api/contacts/import", {
    method: "POST",
    headers,
    body: JSON.stringify({ rows: [] }),
  });
  expect(res.status).toBe(400);
});

/**
 * Attachments end to end. The upload path is where a filename could reach the
 * filesystem, and the download path is where an uploaded file could execute
 * against this origin — so both are exercised rather than only the happy one.
 */
test("a file attaches to a note and comes back as a download", async () => {
  // A real contact of this organisation: a note now refuses to attach to a
  // record that is not ours, and a made-up id is not ours.
  const contactId = await makeContact({ name: "Has Attachments" });
  const made = (await (
    await app.request("http://localhost/api/notes", {
      method: "POST",
      headers,
      body: JSON.stringify({
        entityType: "contact",
        entityId: contactId,
        text: "Quote attached",
      }),
    })
  ).json()) as { note: { id: string } };

  const form = new FormData();
  form.append(
    "file",
    new File(["<script>alert(1)</script>"], "../../evil.html", {
      type: "text/html",
    }),
  );
  const up = await app.request(
    `http://localhost/api/notes/${made.note.id}/attachments`,
    // Only the cookie: FormData sets its own content-type with the multipart
    // boundary, and overriding it makes the body unparseable.
    {
      method: "POST",
      headers: { cookie: headers.get("cookie") ?? "" },
      body: form,
    },
  );
  expect(up.status).toBe(201);

  const body = (await up.json()) as {
    note: { attachments: { name: string; path: string }[] };
  };
  const [file] = body.note.attachments;
  // The displayed name loses its directory, and the stored path is ours.
  expect(file?.name).toBe("evil.html");
  expect(file?.path).not.toContain("..");

  const down = await app.request(
    `http://localhost/api/notes/${made.note.id}/attachments/0`,
    { headers },
  );
  expect(down.status).toBe(200);
  // Never text/html, whatever was uploaded — otherwise this runs as us.
  expect(down.headers.get("content-type")).toBe("application/octet-stream");
  expect(down.headers.get("content-disposition")).toContain("attachment");
  expect(down.headers.get("x-content-type-options")).toBe("nosniff");
});

test("an attachment on another organisation's note is not found", async () => {
  const res = await app.request(
    "http://localhost/api/notes/00000000-0000-0000-0000-000000000000/attachments/0",
    { headers },
  );
  expect(res.status).toBe(404);
});

test("an index that does not exist is not found rather than a crash", async () => {
  const contactId = await makeContact({ name: "Has No Files" });
  const made = (await (
    await app.request("http://localhost/api/notes", {
      method: "POST",
      headers,
      body: JSON.stringify({
        entityType: "contact",
        entityId: contactId,
        text: "No files here",
      }),
    })
  ).json()) as { note: { id: string } };

  const res = await app.request(
    `http://localhost/api/notes/${made.note.id}/attachments/7`,
    { headers },
  );
  expect(res.status).toBe(404);
});

/** A note on a fresh contact, for the file tests below. */
async function makeNote(text: string): Promise<string> {
  const contactId = await makeContact({ name: text });
  const made = await app.request("http://localhost/api/notes", {
    method: "POST",
    headers,
    body: JSON.stringify({ entityType: "contact", entityId: contactId, text }),
  });
  return ((await made.json()) as { note: { id: string } }).note.id;
}

/**
 * Refused while it arrives, not once it is all in memory.
 *
 * The body carries no file under the name the route reads, so a route that
 * parsed it first answers "a file is required"; only a cap on the stream
 * answers 413 before parsing anything. The server's own ceiling is half a
 * gigabyte, which is what each of these held before saying no.
 */
test("an upload over the cap is refused before its body is parsed", async () => {
  const noteId = await makeNote("Too Big To Read");
  const big = () => {
    const form = new FormData();
    form.append("padding", new File([new Uint8Array(11 * 1024 * 1024)], "x"));
    return form;
  };
  const cookie = { cookie: headers.get("cookie") ?? "" };

  const note = await app.request(
    `http://localhost/api/notes/${noteId}/attachments`,
    { method: "POST", headers: cookie, body: big() },
  );
  expect(note.status).toBe(413);

  const contactId = await makeContact({ name: "Too Big A Face" });
  const face = await app.request(
    `http://localhost/api/crm/contacts/${contactId}/image`,
    { method: "POST", headers: cookie, body: big() },
  );
  expect(face.status).toBe(413);
});

/**
 * A row's path is data, and is checked against the directory with its
 * separator. The check compared a bare prefix, so a path into a sibling
 * folder whose name merely begins with `attachments` was served.
 */
test("a note's file path into a sibling folder is not served", async () => {
  const noteId = await makeNote("Points Next Door");
  const sibling = join(process.env.SENTRELLO_DATA_DIR ?? "", "attachments-old");
  mkdirSync(sibling, { recursive: true });
  writeFileSync(join(sibling, "secret.txt"), "not a note's file");
  try {
    await db
      .update(schema.notes)
      .set({
        attachments: [
          {
            name: "secret.txt",
            path: `${orgId}/../../attachments-old/secret.txt`,
            size: 17,
            type: "text/plain",
          },
        ],
      })
      .where(eq(schema.notes.id, noteId));

    const res = await app.request(
      `http://localhost/api/notes/${noteId}/attachments/0`,
      { headers },
    );
    expect(res.status).toBe(404);
  } finally {
    rmSync(sibling, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Searching, filtering, sorting and paging the lists
// ---------------------------------------------------------------------------

/** A contact, straight through the route the browser uses. */
async function makeContact(body: Record<string, unknown>): Promise<string> {
  const res = await app.request("http://localhost/api/contacts", {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
  const made = (await res.json()) as { contact: { id: string } };
  return made.contact.id;
}

async function listContacts(query: string) {
  const res = await app.request(`http://localhost/api/contacts?${query}`, {
    headers,
  });
  return (await res.json()) as {
    contacts: { id: string; name: string; status: string }[];
    total: number;
    page?: number;
    perPage?: number;
  };
}

test("a contact list search looks through background, not only the name", async () => {
  // The sentence somebody actually remembers is rarely in the name field.
  const id = await makeContact({
    firstName: "Priya",
    lastName: "Raman",
    background: "Met at the Denver trade show, introduced by Dave",
  });

  const byName = await listContacts("q=Priya");
  expect(byName.contacts.map((c) => c.id)).toContain(id);

  const byBackground = await listContacts("q=Denver+trade+show");
  expect(byBackground.contacts.map((c) => c.id)).toContain(id);
});

test("a search term containing % matches that character, not everything", async () => {
  // "50% Ltd" is a real name, and % is ilike's wildcard. Searching for a bare
  // "%" is the case that tells the two apart: escaped, it finds only the names
  // actually containing one; unescaped, it matches every row in the table
  // while looking like a search that worked.
  const withPercent = await makeContact({
    firstName: "Fifty",
    lastName: "50% Ltd",
  });
  const withoutPercent = await makeContact({
    firstName: "Unrelated",
    lastName: "Person",
  });

  const found = await listContacts("q=%25");
  const ids = found.contacts.map((c) => c.id);
  expect(ids).toContain(withPercent);
  expect(ids).not.toContain(withoutPercent);
});

test("a search term containing _ matches that character, not any character", async () => {
  // The other wildcard, and the one people hit by pasting a database key or a
  // file name into the search box.
  const underscored = await makeContact({
    firstName: "Ops",
    lastName: "back_office",
  });
  const decoy = await makeContact({
    firstName: "Ops",
    lastName: "backXoffice",
  });

  const found = await listContacts("q=back_office");
  const ids = found.contacts.map((c) => c.id);
  expect(ids).toContain(underscored);
  expect(ids).not.toContain(decoy);
});

test("the status filter narrows to that status", async () => {
  const hot = await makeContact({
    firstName: "Hot",
    lastName: "Lead",
    status: "hot",
  });
  const cold = await makeContact({
    firstName: "Cold",
    lastName: "Lead",
    status: "cold",
  });

  const found = await listContacts("status=hot");
  const ids = found.contacts.map((c) => c.id);
  expect(ids).toContain(hot);
  expect(ids).not.toContain(cold);
});

test("a sort field the server does not know is ignored, not obeyed", async () => {
  // The sort arrives from the browser. Anything not on the allow-list has to
  // fall back to the default rather than reach the query builder.
  const res = await app.request(
    "http://localhost/api/contacts?sort=name%3B+drop+table+contacts&order=asc",
    { headers },
  );
  expect(res.status).toBe(200);

  // And the table is still there.
  const after = await listContacts("");
  expect(after.contacts.length).toBeGreaterThan(0);
});

test("paging returns a page and the total behind it", async () => {
  for (let i = 0; i < 3; i++) {
    await makeContact({ firstName: `Page${i}`, lastName: "Tester" });
  }

  const page = await listContacts("page=1&perPage=2");
  expect(page.contacts).toHaveLength(2);
  expect(page.page).toBe(1);
  expect(page.perPage).toBe(2);
  // The total counts everything matching, not what fitted on the page.
  expect(page.total).toBeGreaterThan(2);
});

test("a page past the end still reports how many there are", async () => {
  // A window function would return no rows and therefore no count here,
  // leaving the browser unable to say "you are past the end of 40".
  const page = await listContacts("page=9999&perPage=25");
  expect(page.contacts).toHaveLength(0);
  expect(page.total).toBeGreaterThan(0);
});

test("asking for no page still returns everything, for the callers that need it", async () => {
  // The deal board and the invoicing customer picker read the whole list. A
  // silent default page would truncate both without any error.
  const all = await listContacts("");
  expect(all.page).toBeUndefined();
  expect(all.contacts.length).toBe(all.total);
  expect(all.total).toBeGreaterThan(3);
});

test("a deal is found by its company's name, not only its own", async () => {
  const company = (await (
    await app.request("http://localhost/api/companies", {
      method: "POST",
      headers,
      body: JSON.stringify({ name: "Henderson Roofing" }),
    })
  ).json()) as { company: { id: string } };

  const deal = (await (
    await app.request("http://localhost/api/deals", {
      method: "POST",
      headers,
      body: JSON.stringify({
        name: "Phase two",
        companyId: company.company.id,
      }),
    })
  ).json()) as { deal: { id: string } };

  const res = await app.request("http://localhost/api/deals?q=Henderson", {
    headers,
  });
  const found = (await res.json()) as { deals: { id: string }[] };
  expect(found.deals.map((d) => d.id)).toContain(deal.deal.id);
});

test("a deal is found by a contact attached to it", async () => {
  const contactId = await makeContact({
    firstName: "Marguerite",
    lastName: "Okonkwo",
  });

  const deal = (await (
    await app.request("http://localhost/api/deals", {
      method: "POST",
      headers,
      body: JSON.stringify({
        name: "Unmemorable name",
        contactIds: [contactId],
      }),
    })
  ).json()) as { deal: { id: string } };

  const res = await app.request("http://localhost/api/deals?q=Okonkwo", {
    headers,
  });
  const found = (await res.json()) as { deals: { id: string }[] };
  expect(found.deals.map((d) => d.id)).toContain(deal.deal.id);
});

test("archived deals stay off the board unless asked for", async () => {
  const deal = (await (
    await app.request("http://localhost/api/deals", {
      method: "POST",
      headers,
      body: JSON.stringify({ name: "Finished last year" }),
    })
  ).json()) as { deal: { id: string } };

  await db
    .update(schema.deals)
    .set({ archivedAt: new Date() })
    .where(eq(schema.deals.id, deal.deal.id));

  const board = (await (
    await app.request("http://localhost/api/deals", { headers })
  ).json()) as { deals: { id: string }[] };
  expect(board.deals.map((d) => d.id)).not.toContain(deal.deal.id);

  const archived = (await (
    await app.request("http://localhost/api/deals?archived=1", { headers })
  ).json()) as { deals: { id: string }[] };
  expect(archived.deals.map((d) => d.id)).toContain(deal.deal.id);
});

test("an export carries only the rows the filter left on screen", async () => {
  // The list route and the export used to build their own conditions. The
  // export ignored every filter, so somebody who narrowed to nine hot leads
  // and clicked Export was handed the whole table with nothing to say so.
  const hot = await makeContact({
    firstName: "Exportable",
    lastName: "Hotlead",
    status: "hot",
  });
  await makeContact({
    firstName: "Excluded",
    lastName: "Coldlead",
    status: "cold",
  });

  const res = await app.request(
    "http://localhost/api/contacts/export.csv?status=hot",
    { headers },
  );
  const csv = await res.text();
  expect(csv).toContain("Hotlead");
  expect(csv).not.toContain("Coldlead");
  expect(hot).toBeTruthy();
});

test("a deal export is filtered the same way the board is", async () => {
  const deal = (await (
    await app.request("http://localhost/api/deals", {
      method: "POST",
      headers,
      body: JSON.stringify({
        name: "Exportable deal",
        stage: "proposal",
        amountCents: 125_00,
      }),
    })
  ).json()) as { deal: { id: string } };

  await app.request("http://localhost/api/deals", {
    method: "POST",
    headers,
    body: JSON.stringify({ name: "Other stage deal", stage: "opportunity" }),
  });

  const res = await app.request(
    "http://localhost/api/deals/export.csv?stage=proposal",
    { headers },
  );
  const csv = await res.text();
  expect(csv).toContain("Exportable deal");
  expect(csv).not.toContain("Other stage deal");
  // Money leaves as a decimal, because every spreadsheet would read cents as
  // whole currency units.
  expect(csv).toContain("125.00");
  expect(deal.deal.id).toBeTruthy();
});

test("a blank status falls back to the default rather than being stored", async () => {
  // NOT NULL DEFAULT only covers an absent field, not a present blank one —
  // and a blank one is exactly what an unfilled select sends. Stored, it
  // renders as "—" and matches none of the status filters, so the contact is
  // invisible to every one of them while looking normal in the list.
  const id = await makeContact({
    firstName: "Blank",
    lastName: "Status",
    status: "",
  });

  const [row] = await db
    .select()
    .from(schema.contacts)
    .where(eq(schema.contacts.id, id));
  expect(row?.status).toBe("cold");

  const found = await listContacts("status=cold");
  expect(found.contacts.map((c) => c.id)).toContain(id);
});

/**
 * Email capture, end to end.
 *
 * The endpoint holds no session, so these are the tests that matter: the
 * secret, what happens when nobody matches, and that turning it off actually
 * turns it off.
 */
async function captureOn(address: string): Promise<string> {
  const res = await app.request("http://localhost/api/crm/inbound", {
    method: "POST",
    headers,
    body: JSON.stringify({ address }),
  });
  const { webhookUrl } = (await res.json()) as { webhookUrl: string };
  return webhookUrl;
}

const post = (url: string, payload: Record<string, unknown>) =>
  app.request(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });

test("a CC'd email lands on the customer's record", async () => {
  const made = await app.request("http://localhost/api/contacts", {
    method: "POST",
    headers,
    body: JSON.stringify({ name: "Dave Nunn", email: "dave@example.test" }),
  });
  const { contact } = (await made.json()) as { contact: { id: string } };

  const webhookUrl = await captureOn("capture@ours.test");
  const res = await post(webhookUrl, {
    From: "Dave Nunn <dave@example.test>",
    To: "sales@ours.test",
    Cc: "capture@ours.test",
    Subject: "Re: the quote",
    TextBody: "Looks fine, go ahead.",
    Attachments: [
      {
        Name: "signed.pdf",
        ContentType: "application/pdf",
        Content: Buffer.from("a signed job sheet").toString("base64"),
      },
    ],
  });
  expect(res.status).toBe(200);
  expect((await res.json()).matched).toBe(true);

  const notes = await db
    .select()
    .from(schema.notes)
    .where(eq(schema.notes.entityId, contact.id));
  expect(notes).toHaveLength(1);
  expect(notes[0]?.text).toContain("Re: the quote");
  expect(notes[0]?.text).toContain("Looks fine, go ahead.");
  // The file is on disk under a name we generated, not the one sent.
  expect(notes[0]?.attachments?.[0]?.name).toBe("signed.pdf");
  expect(notes[0]?.attachments?.[0]?.path).not.toContain("signed.pdf");

  const activity = await db
    .select()
    .from(schema.activities)
    .where(eq(schema.activities.contactId, contact.id));
  expect(activity.some((a) => a.type === "email")).toBe(true);
});

test("a wrong secret is a 404 and writes nothing", async () => {
  const webhookUrl = await captureOn("capture@ours.test");
  const before = await db
    .select()
    .from(schema.notes)
    .where(eq(schema.notes.organizationId, orgId));

  const guessed = `${webhookUrl.slice(0, -1)}${webhookUrl.endsWith("a") ? "b" : "a"}`;
  const res = await post(guessed, {
    From: "dave@example.test",
    Subject: "Should not land",
    TextBody: "…",
  });
  expect(res.status).toBe(404);

  // A prefix of the real secret is not a match either.
  const short = await post(webhookUrl.slice(0, -8), {
    From: "dave@example.test",
  });
  expect(short.status).toBe(404);

  const after = await db
    .select()
    .from(schema.notes)
    .where(eq(schema.notes.organizationId, orgId));
  expect(after).toHaveLength(before.length);
});

test("mail that matches nobody is dropped, not filed against a guess", async () => {
  // A private conversation on the wrong customer's record is a breach with a
  // paper trail. 200 so the provider stops rather than retrying for ever.
  const webhookUrl = await captureOn("capture@ours.test");
  const before = await db
    .select()
    .from(schema.notes)
    .where(eq(schema.notes.organizationId, orgId));

  const res = await post(webhookUrl, {
    From: "stranger@nowhere.test",
    To: "capture@ours.test",
    Subject: "Who is this",
    TextBody: "…",
  });
  expect(res.status).toBe(200);
  expect((await res.json()).matched).toBe(false);

  const after = await db
    .select()
    .from(schema.notes)
    .where(eq(schema.notes.organizationId, orgId));
  expect(after).toHaveLength(before.length);
});

test("turning capture off stops the URL that was already handed out", async () => {
  const webhookUrl = await captureOn("capture@ours.test");
  expect((await post(webhookUrl, { From: "dave@example.test" })).status).toBe(
    200,
  );

  await app.request("http://localhost/api/crm/inbound", {
    method: "DELETE",
    headers,
  });
  expect((await post(webhookUrl, { From: "dave@example.test" })).status).toBe(
    404,
  );

  // And rotating gives a different URL, which is how a leaked one is revoked.
  const rotated = await captureOn("capture@ours.test");
  expect(rotated).not.toBe(webhookUrl);
  expect((await post(webhookUrl, { From: "dave@example.test" })).status).toBe(
    404,
  );
  expect((await post(rotated, { From: "dave@example.test" })).status).toBe(200);
});

test("a contact's history is everything that happened, newest first", async () => {
  const made = await app.request("http://localhost/api/contacts", {
    method: "POST",
    headers,
    body: JSON.stringify({ name: "Ada History", email: "ada@history.test" }),
  });
  const { contact } = (await made.json()) as { contact: { id: string } };

  await db.insert(schema.notes).values({
    organizationId: orgId,
    entityType: "contact",
    entityId: contact.id,
    text: "Talked through the quote",
    createdAt: new Date("2026-03-01T10:00:00Z"),
  });
  await db.insert(schema.activities).values({
    organizationId: orgId,
    contactId: contact.id,
    type: "email",
    body: "Re: the quote",
    occurredAt: new Date("2026-03-05T09:00:00Z"),
  });
  await db.insert(schema.tasks).values({
    organizationId: orgId,
    contactId: contact.id,
    title: "Call about the second unit",
    done: true,
    doneAt: new Date("2026-03-03T12:00:00Z"),
  });

  const res = await app.request(
    `http://localhost/api/crm/history?contactId=${contact.id}`,
    { headers },
  );
  expect(res.status).toBe(200);
  const { history } = (await res.json()) as {
    history: { at: string; kind: string; title: string }[];
  };

  expect(history.map((h) => h.kind)).toEqual(["email", "task", "note"]);
  expect(history[1]?.title).toBe("Done: Call about the second unit");
});

/**
 * The bug only exists once a business has more deals than the page.
 *
 * The history used to load a hundred of the organization's deals and keep the
 * matching ones in JavaScript. On an empty database that is the same answer; on
 * a real book the hundred it loaded are not this person's hundred, so the panel
 * showed the wrong deals or none — and it would have reached a customer long
 * before it reached us. So the fixture is deliberately over the page size, and
 * the one deal that matters is created first so a limit without a filter would
 * miss it.
 */
test("a contact's deals are found however many the business has", async () => {
  const made = await app.request("http://localhost/api/contacts", {
    method: "POST",
    headers,
    body: JSON.stringify({ name: "Bea Deals", email: "bea@deals.test" }),
  });
  const { contact } = (await made.json()) as { contact: { id: string } };

  await db.insert(schema.deals).values({
    organizationId: orgId,
    name: "Bea's conservatory",
    contactIds: [contact.id],
    // A stage this business actually has: the settings test further down saves
    // the pipeline back unchanged and is refused if a deal stands in a stage
    // the pipeline does not name.
    stage: "proposal",
    createdAt: new Date("2020-01-01T09:00:00Z"),
  });
  // A hundred and twenty belonging to other people, all newer, so any limit
  // applied before the filter takes the whole page and leaves hers out.
  await db.insert(schema.deals).values(
    Array.from({ length: 120 }, (_, n) => ({
      organizationId: orgId,
      name: `Somebody else ${n}`,
      contactIds: [crypto.randomUUID()],
      stage: "proposal",
      createdAt: new Date(2026, 0, 1 + n),
    })),
  );

  const res = await app.request(
    `http://localhost/api/crm/history?contactId=${contact.id}`,
    { headers },
  );
  const { history } = (await res.json()) as {
    history: { kind: string; title: string }[];
  };
  const deals = history.filter((h) => h.kind === "deal");
  expect(deals.map((d) => d.title)).toEqual([
    "Deal opened: Bea's conservatory",
  ]);
});

test("a company's history is its people's history", async () => {
  // Nothing hangs off a company directly, so without gathering its contacts
  // the panel is permanently empty.
  const madeCompany = await app.request("http://localhost/api/companies", {
    method: "POST",
    headers,
    body: JSON.stringify({ name: "History Ltd" }),
  });
  const { company } = (await madeCompany.json()) as {
    company: { id: string };
  };
  const madeContact = await app.request("http://localhost/api/contacts", {
    method: "POST",
    headers,
    body: JSON.stringify({
      name: "Bez Works-There",
      companyId: company.id,
    }),
  });
  const { contact } = (await madeContact.json()) as { contact: { id: string } };

  await db.insert(schema.notes).values({
    organizationId: orgId,
    entityType: "contact",
    entityId: contact.id,
    text: "Site visit booked",
  });

  const res = await app.request(
    `http://localhost/api/crm/history?companyId=${company.id}`,
    { headers },
  );
  const { history } = (await res.json()) as { history: { title: string }[] };
  expect(history.some((h) => h.title === "Site visit booked")).toBe(true);
});

test("history never crosses a company boundary", async () => {
  const theirOrg = await makeOrganization(crypto.randomUUID());
  const [theirContact] = await db
    .insert(schema.contacts)
    .values({ organizationId: theirOrg, name: "Not ours" })
    .returning();
  await db.insert(schema.notes).values({
    organizationId: theirOrg,
    entityType: "contact",
    entityId: theirContact?.id ?? "",
    text: "Their private note",
  });

  const res = await app.request(
    `http://localhost/api/crm/history?contactId=${theirContact?.id}`,
    { headers },
  );
  const { history } = (await res.json()) as { history: { title: string }[] };
  expect(history.some((h) => h.title === "Their private note")).toBe(false);

  await dropOrganization(theirOrg);
});

test("somebody's history holds their deals and nobody else's", async () => {
  // The first version returned every deal the business had ever opened,
  // because a deal keeps its contacts in a JSON column and the query could
  // not filter on it. On an empty database that looked right.
  const made = await app.request("http://localhost/api/contacts", {
    method: "POST",
    headers,
    body: JSON.stringify({ name: "Quiet Contact" }),
  });
  const { contact } = (await made.json()) as { contact: { id: string } };

  await db.insert(schema.deals).values([
    {
      organizationId: orgId,
      name: "Their own job",
      contactIds: [contact.id],
    },
    {
      organizationId: orgId,
      name: "Somebody else's job",
      contactIds: [crypto.randomUUID()],
    },
  ]);

  const res = await app.request(
    `http://localhost/api/crm/history?contactId=${contact.id}`,
    { headers },
  );
  const { history } = (await res.json()) as { history: { title: string }[] };
  expect(history.some((h) => h.title.includes("Their own job"))).toBe(true);
  expect(history.some((h) => h.title.includes("Somebody else's job"))).toBe(
    false,
  );
});

test("a business's own fields are stored on the record, and nothing else is", async () => {
  // Defined through `pro-core`'s own route in production. Planted on the
  // settings row here, because what this file owns is the CRM's half — the
  // values-on-records path, which runs against whatever is defined.
  const defined = [
    {
      id: "boiler_model",
      label: "Boiler model",
      type: "text" as const,
      appliesTo: "contact",
    },
    {
      id: "units",
      label: "Units",
      type: "number" as const,
      appliesTo: "contact",
    },
  ];
  await db
    .insert(schema.crmSettings)
    .values({ organizationId: orgId, customFields: defined })
    .onConflictDoUpdate({
      target: schema.crmSettings.organizationId,
      set: { customFields: defined },
    });

  const made = await app.request("http://localhost/api/contacts", {
    method: "POST",
    headers,
    body: JSON.stringify({
      name: "Custom Fields",
      customValues: {
        boiler_model: "Worcester 4000",
        units: "12",
        // No definition behind it: the request body is not a schema.
        smuggled: "should not be stored",
      },
    }),
  });
  const { contact } = (await made.json()) as {
    contact: { id: string; customValues: Record<string, unknown> };
  };
  expect(contact.customValues).toEqual({
    boiler_model: "Worcester 4000",
    units: 12,
  });

  // And the same on the way through an update, not only on the way in.
  const patched = await app.request(
    `http://localhost/api/contacts/${contact.id}`,
    {
      method: "PATCH",
      headers,
      body: JSON.stringify({
        customValues: { units: 30, smuggled: "still no" },
      }),
    },
  );
  const updated = (await patched.json()) as {
    contact: { customValues: Record<string, unknown> };
  };
  expect(updated.contact.customValues).toEqual({ units: 30 });

  // A form that knows nothing about custom fields must not wipe them.
  const renamed = await app.request(
    `http://localhost/api/contacts/${contact.id}`,
    { method: "PATCH", headers, body: JSON.stringify({ name: "Renamed" }) },
  );
  const after = (await renamed.json()) as {
    contact: { customValues: Record<string, unknown> };
  };
  expect(after.contact.customValues).toEqual({ units: 30 });
});

test("an instance without the custom field editor keeps the fields it has", async () => {
  // The pipeline is sent back exactly as it stands, which is what the settings
  // screen does and what keeps this test from removing a stage other tests in
  // this file have deals standing in.
  const settings = (await (
    await app.request("http://localhost/api/crm/settings", { headers })
  ).json()) as Record<string, unknown>;
  const save = (to: typeof app, customFields: Record<string, unknown>[]) =>
    to.request("http://localhost/api/crm/settings", {
      method: "PUT",
      headers,
      body: JSON.stringify({ ...settings, customFields }),
    });

  const boiler = {
    id: "boiler_model",
    label: "Boiler model",
    type: "text" as const,
    appliesTo: "contact",
  };

  // Defined through `pro-core`'s own route in production — which is the
  // state an instance is in after that package is taken away.
  await db
    .insert(schema.crmSettings)
    .values({ organizationId: orgId, customFields: [boiler] })
    .onConflictDoUpdate({
      target: schema.crmSettings.organizationId,
      set: { customFields: [boiler] },
    });

  // This suite's `app` is the CRM alone: nothing here registers the editor's
  // route, which is what an instance without `pro-core` looks like.
  const free = app;

  // Still readable, which is the half a gate most easily breaks by accident.
  const read = await free.request("http://localhost/api/crm/settings", {
    headers,
  });
  expect(read.status).toBe(200);
  expect((await read.json()) as { customFields: unknown[] }).toMatchObject({
    customFields: [{ id: "boiler_model" }],
  });

  // Saving anything else still works, with the fields sent back unchanged the
  // way the real screen does. Refusing this would take away six other things
  // to guard one — and it is the case `jsonb` key reordering silently breaks.
  expect((await save(free, [boiler])).status).toBe(200);

  // Adding one is refused, and says why rather than dropping the write.
  const added = await save(free, [
    boiler,
    {
      id: "site_access",
      label: "Site access",
      type: "text",
      appliesTo: "deal",
    },
  ]);
  expect(added.status).toBe(403);
  expect(((await added.json()) as { error: string }).error).toContain(
    "not installed",
  );

  // Renaming one is a change too, and the label is the tempting thing to let
  // through because nothing about the shape of the data moves.
  const renamed = await save(free, [{ ...boiler, label: "Boiler make" }]);
  expect(renamed.status).toBe(403);

  // And nothing was written: a refusal that half-saved would be worse than
  // either answer.
  const after = await free.request("http://localhost/api/crm/settings", {
    headers,
  });
  expect(
    ((await after.json()) as { customFields: { label: string }[] })
      .customFields,
  ).toEqual([expect.objectContaining({ label: "Boiler model" })]);

  // Where the editor's route is registered the request is refused here too,
  // and pointed at the route that does write them. The pipeline route never
  // writes the column, whoever asks.
  const withEditor = new Hono<SentrelloEnv>();
  crm.register({
    app: withEditor,
    registerNav: () => {},
    registerPermission: () => {},
    registerSummary: () => {},
    registerWidget: () => {},
    registerAccountSection: () => {},
    registerSearch: () => {},
    registerPersonalData: () => {},
    registerOnboarding: () => {},
    registerCrawlable: () => {},
    provide: () => {},
    registerJob: () => {},
  });
  withEditor.put("/api/crm/custom-fields", (c) => c.json({}));
  const licensed = await save(withEditor, [
    boiler,
    {
      id: "site_access",
      label: "Site access",
      type: "text",
      appliesTo: "deal",
    },
  ]);
  expect(licensed.status).toBe(403);
  expect(((await licensed.json()) as { error: string }).error).toContain(
    "/api/crm/custom-fields",
  );
});

/**
 * "Do not sell or share my personal information", and the moment it matters.
 *
 * The CCPA right, and the place a business loses it is not the database — it is
 * the export. A contact list becomes something a person can hand to an agency
 * the moment it is a file, and somebody who objected has to be identifiable
 * *in that file*, or the choice was recorded and then dropped at the one point
 * it counted.
 *
 * Marked rather than filtered out, deliberately. Silently dropping rows makes a
 * business believe it has a complete list when it does not, and they still need
 * the row — it is the sharing the person objected to, not the business knowing
 * who they are.
 */
test("a contact who opted out is marked in the export, not removed from it", async () => {
  /*
   * The file's own `post`/`req` helpers further up are the unauthenticated
   * ones, used by the tests about what a stranger cannot do. This test needs
   * the session, so it builds its requests with `headers` directly.
   */
  const call = (path: string, init?: RequestInit) =>
    app.request(`http://localhost${path}`, { headers, ...init });

  const made = await call("/api/contacts", {
    method: "POST",
    body: JSON.stringify({
      firstName: "Ada",
      lastName: `Optout${suffix}`,
      email: `optout-${suffix}@example.test`,
    }),
  });
  expect(made.status).toBe(201);
  const { contact } = (await made.json()) as { contact: { id: string } };

  await call(`/api/contacts/${contact.id}`, {
    method: "PATCH",
    body: JSON.stringify({ doNotSell: true }),
  });

  const readBack = async () => {
    const { contacts } = (await (await call("/api/contacts")).json()) as {
      contacts: {
        id: string;
        doNotSell: boolean;
        doNotSellOn: string | null;
      }[];
    };
    const found = contacts.find((x) => x.id === contact.id);
    if (!found) throw new Error("the contact went missing");
    return found;
  };

  const stored = await readBack();
  expect(stored.doNotSell).toBe(true);
  /*
   * Stamped by the server. The obligation is to act within fifteen business
   * days of the request arriving, and a browser is in no position to assert
   * when that was.
   */
  expect(stored.doNotSellOn).toBeTruthy();

  const csv = await (await call("/api/contacts/export.csv")).text();
  expect(csv).toContain("Do not sell or share");
  expect(csv).toContain("Do not sell recorded on");
  const row = csv.split("\n").find((l) => l.includes(`Optout${suffix}`));
  expect(row).toBeTruthy();
  expect(row).toContain("DO NOT SELL OR SHARE");
  /*
   * And the date beside it. The flag answers "may we share this row"; the
   * date answers "since when", which is the question a regulator asks and the
   * one nobody can reconstruct from a spreadsheet. The published page has
   * said it is carried into every export since before it was.
   */
  expect(row).toContain(new Date().toISOString().slice(0, 10));

  // Reversing it clears the date, so the field never describes a request that
  // is no longer in force.
  await call(`/api/contacts/${contact.id}`, {
    method: "PATCH",
    body: JSON.stringify({ doNotSell: false }),
  });
  expect((await readBack()).doNotSellOn).toBeNull();
});

/**
 * Proving somebody agreed, rather than asserting they did.
 *
 * `hasNewsletter` was a tick with no history, and a tick is not evidence. GDPR
 * Article 7(1) puts the burden of demonstrating consent on the business,
 * Quebec's Law 25 asks for the record, and the CCPA asks when an opt-out
 * arrived. So both directions are written down, with who recorded them.
 */
test("a change of consent is written down, and an unchanged one is not", async () => {
  const call = (path: string, init?: RequestInit) =>
    app.request(`http://localhost${path}`, { headers, ...init });

  const made = await call("/api/contacts", {
    method: "POST",
    body: JSON.stringify({
      firstName: "Grace",
      lastName: `Consent${suffix}`,
      email: `consent-${suffix}@example.test`,
    }),
  });
  expect(made.status).toBe(201);
  const { contact } = (await made.json()) as { contact: { id: string } };

  const records = () =>
    db
      .select()
      .from(schema.consentRecords)
      .where(eq(schema.consentRecords.subjectId, contact.id));

  // Agreeing.
  await call(`/api/contacts/${contact.id}`, {
    method: "PATCH",
    body: JSON.stringify({ hasNewsletter: true }),
  });
  let rows = await records();
  expect(rows).toHaveLength(1);
  expect(rows[0]?.purpose).toBe("marketing.email");
  expect(rows[0]?.granted).toBe(true);
  expect(rows[0]?.source).toBe("staff");
  // Who recorded it, because "somebody ticked a box" is not a defence.
  expect(rows[0]?.actorId).toBeTruthy();
  expect(rows[0]?.subjectLabel).toContain("Grace");
  // The business that ticked the box is the business that holds the evidence.
  // Read unscoped above on purpose — a record in anybody else's name would be
  // invisible to a query that already assumed the answer.
  expect(rows[0]?.organizationId).toBe(orgId);

  /*
   * Saving the contact again without touching consent must not write another.
   * A history full of unchanged ticks is a history nobody reads, and it would
   * make the date somebody actually agreed impossible to find.
   */
  await call(`/api/contacts/${contact.id}`, {
    method: "PATCH",
    body: JSON.stringify({ phone: "0113 496 0000", hasNewsletter: true }),
  });
  expect(await records()).toHaveLength(1);

  // Withdrawing is as much a fact worth proving as agreeing: it is what
  // defends the mail sent the week before.
  await call(`/api/contacts/${contact.id}`, {
    method: "PATCH",
    body: JSON.stringify({ hasNewsletter: false }),
  });
  rows = await records();
  expect(rows).toHaveLength(2);
  expect(rows.filter((r) => !r.granted)).toHaveLength(1);

  /*
   * "Do not sell" reads backwards from the others: ticking it is a refusal.
   * Recording that as consent *given* would put the wrong answer in front of
   * whoever handles the next access request.
   */
  await call(`/api/contacts/${contact.id}`, {
    method: "PATCH",
    body: JSON.stringify({ doNotSell: true }),
  });
  const sale = (await records()).find((r) => r.purpose === "data.sale");
  expect(sale).toBeTruthy();
  expect(sale?.granted).toBe(false);
});

/**
 * The feed an automation fires on.
 *
 * Nothing in the CRM reads it, and it is written here anyway: a workflow that
 * sends a follow-up when a deal is won has to learn that a deal was won, and
 * the fact of a row changing used to exist only for the length of the request.
 *
 * Written from the one place that writes these records, rather than at each
 * route. The history screen was built the other way round — derived rather than
 * logged — on the reasoning that a second write path starts lying the first
 * time somebody forgets one. That reasoning is right; this is how to hold it.
 */
/**
 * Every kind of record, announced by the word it is offered under.
 *
 * The word used to be computed — the resource name with a trailing "s" taken
 * off — and a computed word is a word that can disagree with the one on the
 * screen. It did: a company went out as "companie" and an activity as
 * "activitie", so every subscription and every automation built on either was
 * a thing that could never fire. No error, no warning, nothing at all.
 *
 * Driven through the routes rather than asserting two constants match, because
 * two constants matching is exactly what the unit tests said while the product
 * was broken.
 */
test("every kind of record announces itself by the word it is offered under", async () => {
  const anchorContact = await app.request("http://localhost/api/contacts", {
    method: "POST",
    headers,
    body: JSON.stringify({ name: `Announcer ${suffix}` }),
  });
  const { contact: anchorRow } = (await anchorContact.json()) as {
    contact: { id: string };
  };

  const made: { path: string; body: Record<string, unknown>; word: string }[] =
    [
      {
        path: "contacts",
        body: { name: `Announced ${suffix}` },
        word: "contact",
      },
      {
        path: "companies",
        body: { name: `Announced Co ${suffix}` },
        word: "company",
      },
      {
        path: "activities",
        body: { contactId: anchorRow.id, type: "note", body: "Announced" },
        word: "activity",
      },
      {
        path: "tasks",
        body: { title: `Announced task ${suffix}` },
        word: "task",
      },
      { path: "tags", body: { name: `announced-${suffix}` }, word: "tag" },
      {
        path: "deals",
        body: { name: `Announced deal ${suffix}`, stage: "lead" },
        word: "deal",
      },
      {
        path: "notes",
        body: {
          entityType: "contact",
          entityId: anchorRow.id,
          text: "Announced",
        },
        word: "note",
      },
    ];

  for (const kind of made) {
    const res = await app.request(`http://localhost/api/${kind.path}`, {
      method: "POST",
      headers,
      body: JSON.stringify(kind.body),
    });
    expect(res.status).toBe(201);
    const created = (await res.json()) as Record<string, { id: string }>;
    const row = created[kind.word];
    // The key the route answers under is the same word, so a screen and the
    // feed cannot drift apart either.
    expect(row?.id).toBeTruthy();

    const events = await db
      .select()
      .from(schema.recordEvents)
      .where(eq(schema.recordEvents.entityId, String(row?.id)));
    expect(events).toHaveLength(1);
    expect(events[0]?.entity).toBe(kind.word);
  }
});

test("changing a deal is written down, with what changed", async () => {
  const made = await app.request("http://localhost/api/deals", {
    method: "POST",
    headers,
    body: JSON.stringify({ name: `Henderson job ${suffix}`, stage: "lead" }),
  });
  const { deal } = (await made.json()) as { deal: { id: string } };

  const born = await db
    .select()
    .from(schema.recordEvents)
    .where(eq(schema.recordEvents.entityId, deal.id));
  expect(born).toHaveLength(1);
  // The word somebody would use out loud, not the table's name.
  expect(born[0]?.entity).toBe("deal");
  expect(born[0]?.action).toBe("created");
  /*
   * No fields are named on a creation, deliberately. Naming them all would be
   * defensible and useless: a rule narrowed to "when the stage changes" would
   * then fire on every new deal, because every deal is created with one.
   */
  expect(born[0]?.changed).toEqual([]);

  await app.request(`http://localhost/api/deals/${deal.id}/move`, {
    method: "PATCH",
    headers,
    body: JSON.stringify({ stage: "won" }),
  });

  const after = await db
    .select()
    .from(schema.recordEvents)
    .where(eq(schema.recordEvents.entityId, deal.id));
  const moved = after.find((e) => e.action === "updated");
  expect(moved).toBeDefined();
  // The one thing a rule would be narrowed to, and now the only thing named:
  // `updatedAt` moves on every save and is left out of the comparison, because
  // it records the change rather than being one of them.
  expect(moved?.changed).toEqual(["stage"]);
  expect((moved?.before as { stage?: string } | null)?.stage).toBe("lead");
  expect((moved?.after as { stage?: string } | null)?.stage).toBe("won");

  // Nobody has looked at it yet, which is what the sweep asks for.
  expect(moved?.handledAt).toBeNull();
});

/**
 * A save that changes nothing still says so, and names nothing.
 *
 * The alternative — reporting every field because the comparison is by
 * reference — makes "narrow this rule to one field" useless exactly where
 * records are richest, which is the case the narrowing exists for.
 */
test("re-saving a contact unchanged names no fields", async () => {
  const made = await app.request("http://localhost/api/contacts", {
    method: "POST",
    headers,
    body: JSON.stringify({ firstName: "Ruth", lastName: "Adeyemi" }),
  });
  const { contact } = (await made.json()) as { contact: { id: string } };

  await app.request(`http://localhost/api/contacts/${contact.id}`, {
    method: "PATCH",
    headers,
    body: JSON.stringify({ firstName: "Ruth" }),
  });

  const events = await db
    .select()
    .from(schema.recordEvents)
    .where(eq(schema.recordEvents.entityId, contact.id));
  const saved = events.find((e) => e.action === "updated");
  expect(saved).toBeDefined();
  expect(saved?.changed).toEqual([]);
});

/**
 * A partial edit does not take half the name with it.
 *
 * `name` is built from the two parts, and it was built from whatever the
 * request mentioned — so a PATCH carrying only `firstName` rewrote it to just
 * that, leaving a contact called "Ruth" with "Adeyemi" still in `lastName`
 * beside it. The record disagreed with itself, and the surname was gone from
 * every list and search that reads `name`.
 *
 * The edit screen sends both fields, so nobody had met it. Anything talking to
 * the API directly would have, and sending only what changed is the entire
 * point of a PATCH.
 */
test("editing one part of a name keeps the other", async () => {
  const made = await app.request("http://localhost/api/contacts", {
    method: "POST",
    headers,
    body: JSON.stringify({ firstName: "Ruth", lastName: "Adeyemi" }),
  });
  const { contact } = (await made.json()) as {
    contact: { id: string; name: string };
  };
  expect(contact.name).toBe("Ruth Adeyemi");

  const edited = await app.request(
    `http://localhost/api/contacts/${contact.id}`,
    {
      method: "PATCH",
      headers,
      body: JSON.stringify({ firstName: "Ruthie" }),
    },
  );
  const after = (await edited.json()) as {
    contact: { name: string; firstName: string; lastName: string };
  };
  expect(after.contact.name).toBe("Ruthie Adeyemi");
  expect(after.contact.lastName).toBe("Adeyemi");
});

/**
 * Links in the body, checked against the organization before they are
 * written.
 *
 * The generic create and patch spread whatever the body carries into the
 * row, and `companyId`, `contactId` and `dealId` are ids the caller chose.
 * Unverified, they let one business's record name another's — which every
 * later screen would then follow.
 */
test("a record can never link to another organization's records", async () => {
  const foreignOrg = await makeOrganization(`intruder-target-${suffix}`);
  const [theirCompany] = await db
    .insert(schema.companies)
    .values({ organizationId: foreignOrg, name: "Their Company" })
    .returning();
  const [theirContact] = await db
    .insert(schema.contacts)
    .values({ organizationId: foreignOrg, name: "Their Person" })
    .returning();
  if (!theirCompany || !theirContact) throw new Error("seed failed");

  // A contact naming their company.
  const contactRes = await app.request("http://localhost/api/contacts", {
    method: "POST",
    headers,
    body: JSON.stringify({ name: "Mole", companyId: theirCompany.id }),
  });
  expect(contactRes.status).toBe(404);

  // A deal naming their company.
  const dealRes = await app.request("http://localhost/api/deals", {
    method: "POST",
    headers,
    body: JSON.stringify({
      name: "Sold to strangers",
      companyId: theirCompany.id,
    }),
  });
  expect(dealRes.status).toBe(404);

  // A deal listing their contact keeps the deal and drops the stranger:
  // stale ids of deleted contacts pass through here too, and losing one id
  // is right where failing the save is not.
  const filtered = await app.request("http://localhost/api/deals", {
    method: "POST",
    headers,
    body: JSON.stringify({
      name: "Half honest",
      contactIds: [theirContact.id],
    }),
  });
  expect(filtered.status).toBe(201);
  const { deal } = (await filtered.json()) as {
    deal: { id: string; contactIds: string[] };
  };
  expect(deal.contactIds).toEqual([]);

  // A task about their contact.
  const taskRes = await app.request("http://localhost/api/tasks", {
    method: "POST",
    headers,
    body: JSON.stringify({ title: "Call them", contactId: theirContact.id }),
  });
  expect(taskRes.status).toBe(404);

  await db.delete(schema.deals).where(eq(schema.deals.id, deal.id));
  await dropOrganization(foreignOrg);
});

/**
 * A note names the record it hangs from with a free pair of fields.
 *
 * `entityId` used to be written as given — so a note could be attached to
 * another organisation's contact, and that contact's detail screen would then
 * show it to strangers.
 */
/** The kind is the caller's text, and a plain object answers `constructor`. */
test("a note cannot attach to a kind every object inherits", async () => {
  for (const entityType of ["constructor", "__proto__", "toString"]) {
    const created = await app.request("http://localhost/api/notes", {
      method: "POST",
      headers,
      body: JSON.stringify({
        entityType,
        entityId: crypto.randomUUID(),
        text: "nowhere",
      }),
    });
    expect(created.status).toBe(404);
  }
});

test("a note cannot attach to another organization's record", async () => {
  const foreignOrg = await makeOrganization(`intruder-notes-${suffix}`);
  const [theirContact] = await db
    .insert(schema.contacts)
    .values({ organizationId: foreignOrg, name: "Theirs" })
    .returning();
  if (!theirContact) throw new Error("seed failed");

  const created = await app.request("http://localhost/api/notes", {
    method: "POST",
    headers,
    body: JSON.stringify({
      entityType: "contact",
      entityId: theirContact.id,
      text: "planted",
    }),
  });
  expect(created.status).toBe(404);

  // Nor can an existing note be walked over to one.
  const [mine] = await db
    .insert(schema.contacts)
    .values({ organizationId: orgId, name: "Mine" })
    .returning();
  if (!mine) throw new Error("seed failed");
  const ownRes = await app.request("http://localhost/api/notes", {
    method: "POST",
    headers,
    body: JSON.stringify({
      entityType: "contact",
      entityId: mine.id,
      text: "honest",
    }),
  });
  expect(ownRes.status).toBe(201);
  const { note } = (await ownRes.json()) as { note: { id: string } };

  const moved = await app.request(`http://localhost/api/notes/${note.id}`, {
    method: "PATCH",
    headers,
    body: JSON.stringify({
      entityType: "contact",
      entityId: theirContact.id,
    }),
  });
  expect(moved.status).toBe(404);

  await db.delete(schema.notes).where(eq(schema.notes.id, note.id));
  await db.delete(schema.contacts).where(eq(schema.contacts.id, mine.id));
  await dropOrganization(foreignOrg);
});

/**
 * A caller that never asked for a page gets a long list, not the whole book.
 *
 * "Callers that do not ask for a page still get everything" was the documented
 * behaviour, and five screens fill a customer picker that way. Everything is a
 * number that grows: at 100,000 contacts the request stopped working at all —
 * not slowly, but with a wire-protocol error, because the tags hung off the
 * rows bind one parameter per row and the protocol counts them in a signed
 * 16-bit field. Capped at a thousand, and it says when it has cut.
 */
test("an unpaged list is capped, and says so", async () => {
  const many = Array.from({ length: UNPAGED_MAX + 5 }, (_, n) => ({
    organizationId: orgId,
    name: `Bulk ${suffix} ${String(n).padStart(5, "0")}`,
  }));
  await db.insert(schema.contacts).values(many);

  const res = await app.request("http://localhost/api/contacts", { headers });
  expect(res.status).toBe(200);
  const body = (await res.json()) as {
    contacts: { id: string }[];
    total: number;
    truncated?: boolean;
  };
  expect(body.contacts).toHaveLength(UNPAGED_MAX);
  expect(body.total).toBe(UNPAGED_MAX);
  // Said rather than implied: a screen that quietly shows a thousand of a
  // hundred thousand contacts is a screen telling somebody their business is
  // smaller than it is.
  expect(body.truncated).toBe(true);

  // And a caller that does ask for a page is unaffected, and still told the
  // real total.
  const paged = await app.request(
    "http://localhost/api/contacts?page=1&perPage=25",
    { headers },
  );
  const pagedBody = (await paged.json()) as {
    contacts: unknown[];
    total: number;
    truncated?: boolean;
  };
  expect(pagedBody.contacts).toHaveLength(25);
  expect(pagedBody.total).toBeGreaterThan(UNPAGED_MAX);
  expect(pagedBody.truncated).toBeUndefined();

  await db
    .delete(schema.contacts)
    .where(
      and(
        eq(schema.contacts.organizationId, orgId),
        like(schema.contacts.name, `Bulk ${suffix} %`),
      ),
    );
});

/**
 * The activities list used to have no list spec, which in this route means
 * every row, unordered.
 *
 * At 150,084 activities that was a 40 MB response and three quarters of a
 * gigabyte of process memory to draw a panel that shows a handful — and
 * because the rows were unordered, a caller that took the first fifty took
 * fifty the database chose rather than the fifty most recent.
 */
test("activities page, newest first, and a contact's are found by the database", async () => {
  const [mine] = await db
    .insert(schema.contacts)
    .values({ organizationId: orgId, name: `Timeline ${suffix}` })
    .returning();
  const [other] = await db
    .insert(schema.contacts)
    .values({ organizationId: orgId, name: `Someone else ${suffix}` })
    .returning();
  if (!mine || !other) throw new Error("could not create the contacts");

  // Earlier tests in this file logged calls of their own; this one counts.
  await db
    .delete(schema.activities)
    .where(eq(schema.activities.organizationId, orgId));

  const day = 86_400_000;
  await db.insert(schema.activities).values(
    Array.from({ length: 30 }, (_, n) => ({
      organizationId: orgId,
      // Two thirds belong to somebody else, so a route that filtered a page
      // in JavaScript would come back short.
      contactId: n % 3 === 0 ? mine.id : other.id,
      type: "note",
      body: `Entry ${String(n).padStart(2, "0")}`,
      occurredAt: new Date(Date.now() - (30 - n) * day),
    })),
  );

  try {
    const page = async (query: string) => {
      const res = await app.request(
        `http://localhost/api/activities?${query}`,
        { headers },
      );
      expect(res.status).toBe(200);
      return (await res.json()) as {
        activities: { body: string; contactId: string | null }[];
        total: number;
      };
    };

    const first = await page("page=1&perPage=10");
    expect(first.total).toBe(30);
    expect(first.activities).toHaveLength(10);
    // Newest first, which is the only order a list of what happened is read in.
    expect(first.activities[0]?.body).toBe("Entry 29");
    expect(first.activities.at(-1)?.body).toBe("Entry 20");

    const third = await page("page=3&perPage=10");
    expect(third.activities.map((a) => a.body)).toEqual(
      Array.from(
        { length: 10 },
        (_, n) => `Entry ${String(9 - n).padStart(2, "0")}`,
      ),
    );

    // One person's, asked of the database rather than sifted afterwards: ten
    // of the thirty are theirs, and all ten come back on one page of ten.
    const theirs = await page(`contactId=${mine.id}&page=1&perPage=10`);
    expect(theirs.total).toBe(10);
    expect(theirs.activities).toHaveLength(10);
    expect(theirs.activities.every((a) => a.contactId === mine.id)).toBe(true);

    // And a caller that still asks for no page gets the list ordered and
    // bounded, rather than the whole table in whatever order it was stored.
    const unpaged = await page("");
    expect(unpaged.activities[0]?.body).toBe("Entry 29");
    expect(unpaged.activities.length).toBeLessThanOrEqual(UNPAGED_MAX);
  } finally {
    await db
      .delete(schema.activities)
      .where(eq(schema.activities.organizationId, orgId));
    await db
      .delete(schema.contacts)
      .where(inArray(schema.contacts.id, [mine.id, other.id]));
  }
});

/** Notes were on the same unpaged path, for the same reason. */
test("notes page too, newest first", async () => {
  const [contact] = await db
    .insert(schema.contacts)
    .values({ organizationId: orgId, name: `Noted ${suffix}` })
    .returning();
  if (!contact) throw new Error("could not create the contact");
  const day = 86_400_000;
  await db.insert(schema.notes).values(
    Array.from({ length: 5 }, (_, n) => ({
      organizationId: orgId,
      entityType: "contact",
      entityId: contact.id,
      text: `Note ${n}`,
      createdAt: new Date(Date.now() - (5 - n) * day),
    })),
  );

  try {
    const res = await app.request(
      `http://localhost/api/notes?entityType=contact&entityId=${contact.id}&page=1&perPage=2`,
      { headers },
    );
    const body = (await res.json()) as {
      notes: { text: string }[];
      total: number;
    };
    expect(body.total).toBe(5);
    expect(body.notes.map((n) => n.text)).toEqual(["Note 4", "Note 3"]);
  } finally {
    await db.delete(schema.notes).where(eq(schema.notes.organizationId, orgId));
    await db.delete(schema.contacts).where(eq(schema.contacts.id, contact.id));
  }
});

/**
 * A deal cannot be moved into a stage the board does not have.
 *
 * The move route validated the stage name against nothing. A card is drawn
 * per stage, so a deal in a stage that is not on the board vanishes from it
 * while the row sits in the database, in a stage nobody can see or move it
 * back out of. The settings route already guarded the opposite direction —
 * it refuses to delete a stage that still holds deals — so this was the one
 * path around a rule that already existed.
 *
 * Found on 2026-09-27 behind the deal record page, which offered the five
 * stages we ship with rather than the ones this business configured, so on
 * any instance that had renamed a stage the picker itself was the way in.
 */
test("a deal cannot be moved into a stage this business does not have", async () => {
  const created = await app.request("http://localhost/api/deals", {
    method: "POST",
    headers,
    body: JSON.stringify({ name: "Chimney survey" }),
  });
  const { deal } = (await created.json()) as { deal: { id: string } };

  const nowhere = await app.request(
    `http://localhost/api/deals/${deal.id}/move`,
    {
      method: "PATCH",
      headers,
      body: JSON.stringify({ stage: "renamed-last-year" }),
    },
  );
  expect(nowhere.status).toBe(400);
  const { error } = (await nowhere.json()) as { error: string };
  // The message names the stages there are, because the caller that got
  // this wrong is a screen showing somebody else's list.
  expect(error).toContain("renamed-last-year");
  expect(error).toContain("opportunity");

  // And the deal did not move.
  const [row] = await db
    .select({ stage: schema.deals.stage })
    .from(schema.deals)
    .where(eq(schema.deals.id, deal.id));
  expect(row?.stage).not.toBe("renamed-last-year");
});

/**
 * Who wrote a note.
 *
 * `notes.author_id` has been a column since the CRM was written and nothing
 * ever set it, so a shared timeline showed four notes from four people as
 * four notes from nobody — and "who said we would call them back" is exactly
 * the question the second person on an account asks.
 */
test("a note records who wrote it, and the timeline says so", async () => {
  const call = (path: string, init?: RequestInit) =>
    app.request(`http://localhost${path}`, { headers, ...init });

  const [contact] = await db
    .insert(schema.contacts)
    .values({ organizationId: orgId, name: `Author test ${suffix}` })
    .returning();
  if (!contact) throw new Error("could not create the contact");

  const made = await call("/api/notes", {
    method: "POST",
    body: JSON.stringify({
      entityType: "contact",
      entityId: contact.id,
      text: "Rang them back about the quote",
      // Offered by the browser and ignored: who wrote something is the
      // session's answer, not the caller's.
      authorId: "somebody-else-entirely",
    }),
  });
  expect(made.status).toBe(201);
  const { note } = (await made.json()) as { note: { id: string } };

  const [stored] = await db
    .select()
    .from(schema.notes)
    .where(eq(schema.notes.id, note.id))
    .limit(1);
  expect(stored?.authorId).toBeTruthy();
  expect(stored?.authorId).not.toBe("somebody-else-entirely");

  // And it reaches the screen, which is the half that was missing.
  const page = (await (
    await call(`/api/contacts/${contact.id}/related`)
  ).json()) as {
    notes: { id: string; authorName: string | null }[];
  };
  const shown = page.notes.find((n) => n.id === note.id);
  expect(shown?.authorName).toBeTruthy();

  await db.delete(schema.notes).where(eq(schema.notes.id, note.id));
  await db.delete(schema.contacts).where(eq(schema.contacts.id, contact.id));
});

/**
 * An opt-out survives the move, because losing one is not a tidy failure.
 *
 * `doNotSell` is a CCPA opt-out and the export writes it with the day it was
 * made. The importer had no field for either, so a business moving its contacts
 * between instances — a self-host changing servers, or a business splitting in
 * two — brought everybody across with nobody opted out, and then sold or shared
 * their data. `merge.ts` keeps the stricter of two records for exactly this
 * reason; the asymmetry between the two paths is what gave it away.
 */
test("an imported opt-out arrives as an opt-out", async () => {
  const res = await app.request("http://localhost/api/contacts/import", {
    method: "POST",
    headers,
    body: JSON.stringify({
      rows: [
        {
          firstName: "Opted",
          lastName: "Out",
          email: "optout@example.com",
          doNotSell: "DO NOT SELL OR SHARE",
          doNotSellOn: "2026-03-04",
        },
        {
          firstName: "Dated",
          lastName: "Nowhere",
          email: "undated@example.com",
          doNotSell: "yes",
        },
        { firstName: "Ordinary", lastName: "Contact", email: "ok@example.com" },
      ],
    }),
  });
  expect(res.status).toBe(200);

  const [out] = await db
    .select({
      doNotSell: schema.contacts.doNotSell,
      doNotSellOn: schema.contacts.doNotSellOn,
    })
    .from(schema.contacts)
    .where(
      and(
        eq(schema.contacts.organizationId, orgId),
        eq(schema.contacts.email, "optout@example.com"),
      ),
    );
  expect(out?.doNotSell).toBe(true);
  // A day, stored as midnight UTC, because it stands for the whole day the
  // opt-out was made rather than for an instant in it.
  expect(out?.doNotSellOn?.toISOString()).toBe("2026-03-04T00:00:00.000Z");

  // An opt-out with no date is still an opt-out, dated today.
  const [undated] = await db
    .select({
      doNotSell: schema.contacts.doNotSell,
      doNotSellOn: schema.contacts.doNotSellOn,
    })
    .from(schema.contacts)
    .where(
      and(
        eq(schema.contacts.organizationId, orgId),
        eq(schema.contacts.email, "undated@example.com"),
      ),
    );
  expect(undated?.doNotSell).toBe(true);
  expect(undated?.doNotSellOn).not.toBeNull();

  /*
   * And a blank cell is a spreadsheet nobody filled in, not consent. The
   * importer may only ever restrict: it can set an opt-out and must never be
   * able to clear one.
   */
  const [plain] = await db
    .select({ doNotSell: schema.contacts.doNotSell })
    .from(schema.contacts)
    .where(
      and(
        eq(schema.contacts.organizationId, orgId),
        eq(schema.contacts.email, "ok@example.com"),
      ),
    );
  expect(plain?.doNotSell).toBe(false);
});

/**
 * A deleted note takes its files with it.
 *
 * The confirmation has always said so, and the row went while the file stayed
 * under the data directory for ever. And a file that is already gone — a
 * half-restored backup, somebody tidying the disk — must not stop the note
 * being deleted.
 */
test("deleting a note removes its file from the disk, and a missing one is no obstacle", async () => {
  const contactId = await makeContact({ name: "Leaves Files" });
  const note = async () =>
    (
      (await (
        await app.request("http://localhost/api/notes", {
          method: "POST",
          headers,
          body: JSON.stringify({
            entityType: "contact",
            entityId: contactId,
            text: "Signed sheet attached",
          }),
        })
      ).json()) as { note: { id: string } }
    ).note.id;
  const attach = async (noteId: string) => {
    const form = new FormData();
    form.append("file", new File(["signed"], "sheet.pdf"));
    const up = await app.request(
      `http://localhost/api/notes/${noteId}/attachments`,
      {
        method: "POST",
        headers: { cookie: headers.get("cookie") ?? "" },
        body: form,
      },
    );
    const body = (await up.json()) as {
      note: { attachments: { path: string }[] };
    };
    // The path on disk, asked afresh each time: a `Bun.file` remembers the
    // answer it gave the first time it was asked whether it exists.
    return attachmentFile(body.note.attachments[0]?.path ?? "")?.name ?? "";
  };

  const kept = await note();
  const file = await attach(kept);
  expect(existsSync(file)).toBe(true);

  const gone = await app.request(`http://localhost/api/notes/${kept}`, {
    method: "DELETE",
    headers,
  });
  expect(gone.status).toBe(200);
  expect(existsSync(file)).toBe(false);

  // The file went first, by some other hand: the delete still goes through.
  const orphan = await note();
  const lost = await attach(orphan);
  await unlink(lost);
  const still = await app.request(`http://localhost/api/notes/${orphan}`, {
    method: "DELETE",
    headers,
  });
  expect(still.status).toBe(200);
});

/**
 * Without a trash nothing can bring a deleted contact back, and nothing would
 * ever remove its files later: they go with it.
 */
test("deleting a contact with no trash to restore it takes its picture and note files", async () => {
  // Said rather than assumed. The switch is one variable in one process, and
  // a suite that registered the module with the trash before this one ran
  // leaves it on.
  deletionsCanBeRestored(false);
  const contactId = await makeContact({ name: "Leaves A Face" });
  const dir = join(process.env.SENTRELLO_DATA_DIR ?? "", "crm-images");
  mkdirSync(dir, { recursive: true });
  const face = `${crypto.randomUUID()}.webp`;
  writeFileSync(join(dir, face), "face");
  await db
    .update(schema.contacts)
    .set({ avatarPath: face })
    .where(eq(schema.contacts.id, contactId));

  const made = await app.request("http://localhost/api/notes", {
    method: "POST",
    headers,
    body: JSON.stringify({
      entityType: "contact",
      entityId: contactId,
      text: "Signed sheet attached",
    }),
  });
  const { note } = (await made.json()) as { note: { id: string } };
  const form = new FormData();
  form.append("file", new File(["signed"], "sheet.pdf"));
  const up = await app.request(
    `http://localhost/api/notes/${note.id}/attachments`,
    {
      method: "POST",
      headers: { cookie: headers.get("cookie") ?? "" },
      body: form,
    },
  );
  const uploaded = (await up.json()) as {
    note: { attachments: { path: string }[] };
  };
  const file =
    attachmentFile(uploaded.note.attachments[0]?.path ?? "")?.name ?? "";
  expect(existsSync(file)).toBe(true);

  const gone = await app.request(`http://localhost/api/contacts/${contactId}`, {
    method: "DELETE",
    headers,
  });
  expect(gone.status).toBe(200);
  expect(existsSync(file)).toBe(false);
  expect(existsSync(join(dir, face))).toBe(false);
});

/**
 * A contact made with a box already ticked has consented — or, for "do not
 * sell", refused — at the moment it was made. Only a change was written down,
 * so the evidence existed for a tick moved later and not for one that arrived
 * ticked, which is how most of them arrive.
 */
test("a contact created with consent ticked has it on record, and one without has nothing", async () => {
  const consents = (id: string) =>
    db
      .select()
      .from(schema.consentRecords)
      .where(
        and(
          eq(schema.consentRecords.organizationId, orgId),
          eq(schema.consentRecords.subjectId, id),
        ),
      );

  const ticked = await app.request("http://localhost/api/contacts", {
    method: "POST",
    headers,
    body: JSON.stringify({
      name: "Ticked Both",
      hasNewsletter: true,
      doNotSell: true,
    }),
  });
  expect(ticked.status).toBe(201);
  const { contact } = (await ticked.json()) as {
    contact: { id: string; doNotSellOn: string | null };
  };
  // And the day of the opt-out, stamped as the change path stamps it.
  expect(contact.doNotSellOn).not.toBeNull();

  const rows = await consents(contact.id);
  expect(rows).toHaveLength(2);
  const mail = rows.find((r) => r.purpose === "marketing.email");
  expect(mail?.granted).toBe(true);
  expect(mail?.source).toBe("staff");
  expect(mail?.actorId).toBeTruthy();
  // Ticking "do not sell" is consent withheld, never consent given.
  expect(rows.find((r) => r.purpose === "data.sale")?.granted).toBe(false);

  const plain = await makeContact({
    name: "Ticked Nothing",
    hasNewsletter: false,
  });
  expect(await consents(plain)).toEqual([]);
});

test("an opt-out brought in by an import is on record as imported", async () => {
  const address = `imported-optout-${suffix}@example.com`;
  const res = await app.request("http://localhost/api/contacts/import", {
    method: "POST",
    headers,
    body: JSON.stringify({
      rows: [
        {
          firstName: "Imported",
          lastName: "Refusal",
          email: address,
          doNotSell: "yes",
          doNotSellOn: "2026-03-04",
        },
        {
          firstName: "Imported",
          lastName: "Plainly",
          email: `imported-plain-${suffix}@example.com`,
        },
      ],
    }),
  });
  expect(res.status).toBe(200);

  const records = await db
    .select({
      email: schema.contacts.email,
      purpose: schema.consentRecords.purpose,
      granted: schema.consentRecords.granted,
      source: schema.consentRecords.source,
      evidence: schema.consentRecords.evidence,
    })
    .from(schema.consentRecords)
    .innerJoin(
      schema.contacts,
      sql`${schema.contacts.id}::text = ${schema.consentRecords.subjectId}`,
    )
    .where(
      and(
        eq(schema.consentRecords.organizationId, orgId),
        like(schema.contacts.email, "imported-%"),
      ),
    );
  expect(records).toEqual([
    {
      email: address,
      purpose: "data.sale",
      granted: false,
      source: "import",
      // The day the spreadsheet gave, kept as a day.
      evidence: { optedOutOn: "2026-03-04" },
    },
  ]);
});

/**
 * The fields a business added for itself come out with everything else.
 *
 * They were left out of all three exports, so the one thing a business keeps
 * that no other does was the one thing a spreadsheet could not hold.
 */
test("every export carries the business's own fields, under their own labels", async () => {
  const defined = [
    {
      id: "boiler_model",
      label: "Boiler model",
      type: "text" as const,
      appliesTo: "contact",
    },
    {
      id: "serviced",
      label: "Serviced",
      type: "checkbox" as const,
      appliesTo: "contact",
    },
    {
      id: "account_no",
      label: "Account number",
      type: "text" as const,
      appliesTo: "company",
    },
    {
      id: "site_visit",
      label: "Site visit",
      type: "date" as const,
      appliesTo: "deal",
    },
  ];
  await db
    .insert(schema.crmSettings)
    .values({ organizationId: orgId, customFields: defined })
    .onConflictDoUpdate({
      target: schema.crmSettings.organizationId,
      set: { customFields: defined },
    });

  await makeContact({
    firstName: "Custom",
    lastName: `Export${suffix}`,
    customValues: { boiler_model: "Vaillant ecoTEC", serviced: true },
  });
  await app.request("http://localhost/api/companies", {
    method: "POST",
    headers,
    body: JSON.stringify({
      name: `Custom Export Co ${suffix}`,
      customValues: { account_no: "ACC-0042" },
    }),
  });
  await app.request("http://localhost/api/deals", {
    method: "POST",
    headers,
    body: JSON.stringify({
      name: `Custom Export Deal ${suffix}`,
      customValues: { site_visit: "2026-11-03" },
    }),
  });

  const read = async (path: string) =>
    (await app.request(`http://localhost${path}`, { headers })).text();

  const contacts = await read("/api/contacts/export.csv");
  const [contactHead] = contacts.split("\r\n");
  expect(contactHead).toEndWith("Boiler model,Serviced");
  expect(contacts).toContain("Vaillant ecoTEC,Yes");

  const companies = await read("/api/companies/export.csv");
  expect(companies.split("\r\n")[0]).toEndWith("Account number");
  expect(companies).toContain("ACC-0042");

  const deals = await read("/api/deals/export.csv");
  expect(deals.split("\r\n")[0]).toEndWith("Site visit");
  expect(deals).toContain("2026-11-03");
});
