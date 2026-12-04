import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { auth } from "@sentrello/auth";
import { signUpAsOwner } from "@sentrello/auth/testing";
import { and, db, eq, inArray, schema, sql } from "@sentrello/db";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import {
  type SentrelloModule,
  attachmentFile,
  createModuleApp,
  personalDataSources,
  registerForTest,
  retentionText,
  searchProviders,
} from "@sentrello/module-sdk";
import proCore from "./index";
import { entries } from "./mailbox-schema";
import { purgeExpired } from "./trash";
import { records } from "./trash-schema";

/**
 * Delete, restore, erase — the three operations, and the promises each makes.
 *
 * The Free CRM is loaded beside the bundle, as an instance runs them, because
 * the delete this is about is Core's own: the button on the contacts screen,
 * the route the screen calls, the change feed it announces on. A test that
 * deleted the row itself would prove nothing about the product.
 *
 * The first test is the one that matters most and the one most easily faked.
 * It enumerates the read paths rather than sampling them: a record that has
 * gone from the list and stayed in one report is worse than no soft delete at
 * all, because the business believes it is gone.
 */
const suffix = crypto.randomUUID().slice(0, 8);
const app = createModuleApp();

let headers: Headers;
let otherHeaders: Headers;
let orgId: string;
let otherOrgId: string;

const emails = {
  owner: `trash-${suffix}@example.test`,
  other: `trash-other-${suffix}@example.test`,
  subject: `marguerite-${suffix}@example.test`,
};

const req = (path: string, init?: RequestInit, who = headers) =>
  app.request(`http://localhost${path}`, { headers: who, ...init });
const post = (path: string, body: unknown, who = headers) =>
  req(path, { method: "POST", body: JSON.stringify(body) }, who);
const json = async <T>(path: string, who = headers): Promise<T> =>
  (await (await req(path, undefined, who)).json()) as T;

interface Contact {
  id: string;
  name: string;
  email: string | null;
}

/**
 * A contact with everything that hangs off one.
 *
 * Every write is checked, because a fixture that quietly failed to attach a
 * note would make the assertion about notes pass by having nothing to find.
 */
async function person(
  who: Headers,
  name: string,
  email: string,
): Promise<Contact> {
  const made = await post("/api/contacts", { name, email }, who);
  if (!made.ok) throw new Error(await made.text());
  const { contact } = (await made.json()) as { contact: Contact };

  const attach: [string, unknown][] = [
    [
      "/api/notes",
      { entityType: "contact", entityId: contact.id, text: `About ${name}` },
    ],
    [
      "/api/activities",
      { contactId: contact.id, type: "call", body: `Rang ${name}` },
    ],
    ["/api/tasks", { title: `Ring ${name} back`, contactId: contact.id }],
  ];
  for (const [path, body] of attach) {
    const res = await post(path, body, who);
    if (!res.ok) throw new Error(`${path}: ${await res.text()}`);
  }

  const tag = await post("/api/tags", { name: `vip-${name}` }, who);
  if (!tag.ok) throw new Error(await tag.text());
  const { tag: made_ } = (await tag.json()) as { tag: { id: string } };
  const linked = await post(
    `/api/contacts/${contact.id}/tags`,
    { tagId: made_.id },
    who,
  );
  if (!linked.ok) throw new Error(await linked.text());

  // A piece of correspondence, written the way a sync writes one.
  await db.insert(entries).values({
    organizationId: (contact as unknown as { organizationId: string })
      .organizationId,
    connectionId: crypto.randomUUID(),
    userId: "whoever",
    contactId: contact.id,
    kind: "email",
    externalId: crypto.randomUUID(),
    direction: "in",
    address: email,
    subject: `Quote for ${name}`,
    occurredAt: new Date(),
  });

  return contact;
}

beforeAll(async () => {
  await runModuleMigrations(
    `${import.meta.dir}/../drizzle`,
    "__drizzle_migrations_pro_core",
  );
  registerForTest(proCore, app);
  const core = join(import.meta.dir, "../../../..");
  const { default: crm } = (await import(
    join(core, "packages/modules-free/crm/src/index.ts")
  )) as { default: SentrelloModule };
  registerForTest(crm, app);
  const { default: money } = (await import(
    join(core, "packages/modules-free/money/src/index.ts")
  )) as { default: SentrelloModule };
  registerForTest(money, app);

  const signUp = await signUpAsOwner({
    email: emails.owner,
    password: "correct-horse-battery-staple",
    name: "Owner",
  });
  const cookie = signUp.headers.get("set-cookie");
  if (!cookie) throw new Error("sign-up returned no session cookie");
  headers = new Headers({ cookie, "content-type": "application/json" });

  const org = await auth.api.createOrganization({
    body: { name: `Trash ${suffix}`, slug: `trash-${suffix}` },
    headers,
  });
  if (!org) throw new Error("could not create organization");
  orgId = org.id;
  await auth.api.setActiveOrganization({
    body: { organizationId: orgId },
    headers,
  });

  // A second business, for the two questions that matter most about scoping:
  // whose deletion can be restored, and whose can be erased.
  const otherSignUp = await signUpAsOwner({
    email: emails.other,
    password: "correct-horse-battery-staple",
    name: "Somebody else",
  });
  const otherCookie = otherSignUp.headers.get("set-cookie");
  if (!otherCookie) throw new Error("sign-up returned no session cookie");
  otherHeaders = new Headers({
    cookie: otherCookie,
    "content-type": "application/json",
  });
  const otherOrg = await auth.api.createOrganization({
    body: { name: `Trash other ${suffix}`, slug: `trash-other-${suffix}` },
    headers: otherHeaders,
  });
  if (!otherOrg) throw new Error("could not create organization");
  otherOrgId = otherOrg.id;
  await auth.api.setActiveOrganization({
    body: { organizationId: otherOrgId },
    headers: otherHeaders,
  });
});

afterAll(async () => {
  for (const org of [orgId, otherOrgId]) {
    await db.delete(records).where(eq(records.organizationId, org));
    await db.delete(entries).where(eq(entries.organizationId, org));
    await db
      .delete(schema.recordEvents)
      .where(eq(schema.recordEvents.organizationId, org));
    // Tags join to an organization through the records they are on, so they
    // are cleared by the tag rather than by a column of their own.
    const tags = await db
      .select({ id: schema.tags.id })
      .from(schema.tags)
      .where(eq(schema.tags.organizationId, org));
    if (tags.length) {
      await db.delete(schema.taggables).where(
        inArray(
          schema.taggables.tagId,
          tags.map((t) => t.id),
        ),
      );
    }
    for (const table of [
      schema.tasks,
      schema.activities,
      schema.notes,
      schema.invoices,
      schema.contacts,
      schema.tags,
    ]) {
      await db.delete(table).where(eq(table.organizationId, org));
    }
    await db.delete(schema.member).where(eq(schema.member.organizationId, org));
    await db
      .delete(schema.organizations)
      .where(eq(schema.organizations.id, org));
  }
  const users = await db
    .select({ id: schema.user.id })
    .from(schema.user)
    .where(inArray(schema.user.email, [emails.owner, emails.other]));
  for (const u of users) {
    await db.delete(schema.session).where(eq(schema.session.userId, u.id));
    await db.delete(schema.account).where(eq(schema.account.userId, u.id));
    await db.delete(schema.user).where(eq(schema.user.id, u.id));
  }
});

/**
 * Everywhere a contact can be read from, named rather than sampled.
 *
 * Every one of these is Core's, which is the point of deleting for real
 * instead of hiding behind a `deleted_at` column: there is no read path here
 * that had to be taught about deletion, and so none that can forget.
 */
const READ_PATHS = (id: string, name: string): [string, string][] => [
  ["the list", "/api/contacts"],
  ["the search box on the list", `/api/contacts?q=${encodeURIComponent(name)}`],
  ["the record itself", `/api/contacts/${id}`],
  ["the CSV export", "/api/contacts/export.csv"],
  ["duplicate detection", "/api/contacts/duplicates"],
  ["what else is attached to it", `/api/contacts/${id}/related`],
  ["the CRM dashboard", "/api/crm/dashboard"],
  ["the history feed", "/api/crm/history"],
  ["its notes", `/api/notes?entityType=contact&entityId=${id}`],
  ["its calls and activities", "/api/activities"],
  ["its follow-up tasks", "/api/tasks"],
  ["the Pro timeline", `/api/contacts/${id}/timeline`],
  ["who has been in touch lately", "/api/mailbox/recent"],
];

test("a deleted contact is gone from every read path, not most of them", async () => {
  const contact = await person(headers, `Marguerite ${suffix}`, emails.subject);

  const before = await json<{ total: number }>("/api/contacts");
  const deleted = await req(`/api/contacts/${contact.id}`, {
    method: "DELETE",
  });
  expect(deleted.status).toBe(200);

  // The screen's own route, which is also what takes the copy.
  await req("/api/crm/trash");

  const missing: string[] = [];
  for (const [what, path] of READ_PATHS(contact.id, contact.name)) {
    const res = await req(path);
    const body = await res.text();
    if (body.includes(contact.id) || body.includes(contact.name)) {
      missing.push(`${what} (${path}) still knows`);
    }
  }
  expect(missing).toEqual([]);

  const after = await json<{ total: number }>("/api/contacts");
  expect(after.total).toBe(before.total - 1);

  // Global search is a provider rather than a path, and asking it directly is
  // what the host's own /api/search does.
  for (const provider of searchProviders()) {
    const hits = await provider.find({
      organizationId: orgId,
      q: contact.name,
      limit: 20,
    });
    expect(hits.map((h) => h.opens.recordId ?? h.title)).not.toContain(
      contact.id,
    );
  }

  // The rows that existed only because the contact did leave with it. A note
  // about somebody the business believes it has deleted is the same surprise
  // in a smaller table.
  const [leftovers] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(schema.activities)
    .where(
      and(
        eq(schema.activities.organizationId, orgId),
        eq(schema.activities.contactId, contact.id),
      ),
    );
  expect(leftovers?.n).toBe(0);

  /*
   * The one place it is still known, on purpose: a subject access request is
   * answered honestly or not at all, and "we hold a copy for another 29 days"
   * is the true answer. Everything else in the product has forgotten them.
   */
  const trash = personalDataSources().find((s) => s.id === "pro-crm-trash");
  const held = await trash?.export(orgId, { email: emails.subject });
  expect(held?.length).toBe(1);
});

test("restoring within the window brings the record back intact", async () => {
  const { deleted } = await json<{
    deleted: { id: string; entityId: string; canRestore: boolean }[];
  }>("/api/crm/trash");
  const entry = deleted.find((d) => d.canRestore);
  if (!entry) throw new Error("nothing to restore");

  const res = await post(`/api/crm/trash/${entry.id}/restore`, {});
  expect(res.status).toBe(200);

  const [back] = await db
    .select()
    .from(schema.contacts)
    .where(
      and(
        eq(schema.contacts.id, entry.entityId),
        eq(schema.contacts.organizationId, orgId),
      ),
    );
  expect(back?.email).toBe(emails.subject);
  expect(back?.name).toBe(`Marguerite ${suffix}`);

  const list = await json<{ contacts: { id: string }[] }>("/api/contacts");
  expect(list.contacts.map((c) => c.id)).toContain(entry.entityId);

  /*
   * And everything that travelled with it — counted, not sampled.
   *
   * This is the assertion the module exists for. Core's delete takes the
   * notes, calls, follow-ups and tag links in the transaction that takes the
   * contact, so by the time anything here runs there is nothing left to go and
   * find; a restore built on looking afterwards brought the contact back bare,
   * silently, every time. What comes back is what the delete said it took.
   */
  const related = await json<{
    notes?: unknown[];
    activities?: unknown[];
    tasks?: unknown[];
  }>(`/api/contacts/${entry.entityId}/related`);
  expect(JSON.stringify(related)).toContain("About Marguerite");

  const [notes] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(schema.notes)
    .where(
      and(
        eq(schema.notes.organizationId, orgId),
        eq(schema.notes.entityType, "contact"),
        eq(schema.notes.entityId, entry.entityId),
      ),
    );
  expect(notes?.n).toBe(1);

  const [tasks] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(schema.tasks)
    .where(
      and(
        eq(schema.tasks.organizationId, orgId),
        eq(schema.tasks.contactId, entry.entityId),
      ),
    );
  expect(tasks?.n).toBe(1);

  const [tags] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(schema.taggables)
    .where(
      and(
        eq(schema.taggables.entityType, "contact"),
        eq(schema.taggables.entityId, entry.entityId),
      ),
    );
  expect(tags?.n).toBe(1);

  const [calls] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(schema.activities)
    .where(
      and(
        eq(schema.activities.organizationId, orgId),
        eq(schema.activities.contactId, entry.entityId),
      ),
    );
  expect(calls?.n).toBe(1);

  // And the email filed against them, which a module's own table holds: the
  // delete removed it, and said so on its event.
  const [filed] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(entries)
    .where(
      and(
        eq(entries.organizationId, orgId),
        eq(entries.contactId, entry.entityId),
      ),
    );
  expect(filed?.n).toBe(1);

  // Restoring twice does not make two of them.
  const again = await post(`/api/crm/trash/${entry.id}/restore`, {});
  expect(again.status).toBe(409);
});

test("when the window runs out the copy is purged, and cannot be restored", async () => {
  const contact = await person(
    headers,
    `Ephemeral ${suffix}`,
    `ephemeral-${suffix}@example.test`,
  );
  await req(`/api/contacts/${contact.id}`, { method: "DELETE" });
  await req("/api/crm/trash");

  const [entry] = await db
    .select()
    .from(records)
    .where(
      and(eq(records.organizationId, orgId), eq(records.entityId, contact.id)),
    );
  if (!entry) throw new Error("the deletion was not captured");

  // Thirty days later, without waiting thirty days.
  await db
    .update(records)
    .set({ expiresAt: new Date(Date.now() - 1000) })
    .where(eq(records.id, entry.id));

  // Before the purge runs, the business is told the promise is overdue.
  const overdue = await json<{ overdue: number }>("/api/crm/trash");
  expect(overdue.overdue).toBeGreaterThan(0);

  const swept = await purgeExpired();
  expect(swept.purged).toBeGreaterThan(0);
  expect(swept.overdue).toBe(0);

  const [after] = await db
    .select()
    .from(records)
    .where(eq(records.id, entry.id));
  expect(after?.payload).toBeNull();
  expect(after?.purgedFor).toBe("window");

  const refused = await post(`/api/crm/trash/${entry.id}/restore`, {});
  expect(refused.status).toBe(409);

  // The change feed kept a whole copy of the record in `before`. A purge that
  // emptied one table and left that alone would have moved the personal data,
  // not removed it.
  const feed = await db
    .select()
    .from(schema.recordEvents)
    .where(
      and(
        eq(schema.recordEvents.organizationId, orgId),
        eq(schema.recordEvents.entityId, contact.id),
      ),
    );
  expect(feed.length).toBeGreaterThan(0);
  expect(
    feed.every(
      (e) => e.before === null && e.after === null && e.related === null,
    ),
  ).toBe(true);
});

test("a purge takes the files on the deleted record's notes off the disk", async () => {
  const contact = await person(
    headers,
    `Filed ${suffix}`,
    `filed-${suffix}@example.test`,
  );
  const faces = join(process.env.SENTRELLO_DATA_DIR ?? "", "crm-images");
  mkdirSync(faces, { recursive: true });
  const face = join(faces, `${crypto.randomUUID()}.webp`);
  writeFileSync(face, "face");
  await db
    .update(schema.contacts)
    .set({ avatarPath: face.slice(faces.length + 1) })
    .where(eq(schema.contacts.id, contact.id));
  const made = await post("/api/notes", {
    entityType: "contact",
    entityId: contact.id,
    text: "Signed sheet attached",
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
  if (!up.ok) throw new Error(`${up.status} ${await up.text()}`);
  const uploaded = (await up.json()) as {
    note: { attachments: { path: string }[] };
  };
  const file =
    attachmentFile(uploaded.note.attachments[0]?.path ?? "")?.name ?? "";
  expect(existsSync(file)).toBe(true);

  // A delete keeps the file, so a restore can bring the note back whole.
  await req(`/api/contacts/${contact.id}`, { method: "DELETE" });
  await req("/api/crm/trash");
  expect(existsSync(file)).toBe(true);
  expect(existsSync(face)).toBe(true);

  await db
    .update(records)
    .set({ expiresAt: new Date(Date.now() - 1000) })
    .where(
      and(eq(records.organizationId, orgId), eq(records.entityId, contact.id)),
    );
  await purgeExpired();
  expect(existsSync(file)).toBe(false);
  expect(existsSync(face)).toBe(false);
});

test("erasure purges at once and beats a restore that was still possible", async () => {
  const address = `erase-me-${suffix}@example.test`;
  const contact = await person(headers, `Erasable ${suffix}`, address);
  await req(`/api/contacts/${contact.id}`, { method: "DELETE" });
  await req("/api/crm/trash");

  const [entry] = await db
    .select()
    .from(records)
    .where(
      and(eq(records.organizationId, orgId), eq(records.entityId, contact.id)),
    );
  if (!entry?.payload) throw new Error("the deletion was not captured");
  expect(entry.expiresAt.getTime()).toBeGreaterThan(Date.now());

  // Every source, in one pass, which is what the privacy screen does.
  const answers = new Map<string, string[]>();
  for (const source of personalDataSources()) {
    const outcome = await source.erase?.(orgId, { email: address });
    if (outcome) answers.set(source.id, outcome.removed);
  }
  expect(answers.get("pro-crm-trash")?.join(" ")).toContain(
    "could have been restored",
  );

  // Their correspondence goes with them. It would have come back on a restore,
  // so an erasure that left it would have left the copy it was removing.
  const [mail] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(entries)
    .where(
      and(eq(entries.organizationId, orgId), eq(entries.contactId, contact.id)),
    );
  expect(mail?.n).toBe(0);

  const [erased] = await db
    .select()
    .from(records)
    .where(eq(records.id, entry.id));
  expect(erased?.payload).toBeNull();
  expect(erased?.label).toBeNull();
  expect(erased?.purgedFor).toBe("erasure");

  const refused = await post(`/api/crm/trash/${entry.id}/restore`, {});
  expect(refused.status).toBe(409);
  expect(await refused.text()).toContain("erased");

  const [gone] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(schema.contacts)
    .where(
      and(
        eq(schema.contacts.organizationId, orgId),
        eq(schema.contacts.id, contact.id),
      ),
    );
  expect(gone?.n).toBe(0);

  /*
   * And no trace of them in the change feed's third payload.
   *
   * The deletion event carries the rows that went with the contact — their
   * notes, what was said to them on the telephone, the follow-ups about them.
   * An erasure that emptied `before` and `after` and left that standing would
   * have moved a complete copy of the person rather than removed one, while
   * the privacy screen said the request was answered.
   */
  const feed = await db
    .select()
    .from(schema.recordEvents)
    .where(
      and(
        eq(schema.recordEvents.organizationId, orgId),
        eq(schema.recordEvents.entityId, contact.id),
      ),
    );
  expect(feed.length).toBeGreaterThan(0);
  expect(feed.some((e) => e.action === "deleted")).toBe(true);
  expect(
    feed.every(
      (e) => e.before === null && e.after === null && e.related === null,
    ),
  ).toBe(true);

  // What remains of them is the fact of the deletion and the people who acted
  // on it: an audit trail that names staff, not the person who asked to go.
  expect(erased?.deletedBy).toBeTruthy();
  expect(erased?.entity).toBe("contact");
});

/**
 * The decision, asserted: an invoice is not a CRM record.
 *
 * A contact with financial history cannot be deleted at all — Core refuses it,
 * because an invoice with no customer is a document the business cannot
 * attribute — so no such person ever reaches the restore window. Erasure is
 * the only route, and it takes the person out of the CRM and leaves the
 * document standing: same number, same total, same ledger, and the name it
 * was issued to, because an invoice has to say who it was for. That is what
 * the business is required to keep and all that it is required to keep.
 */
test("an erased person's invoice survives them, without them on it", async () => {
  const address = `billed-${suffix}@example.test`;
  const contact = await person(headers, `Billed ${suffix}`, address);

  const [invoice] = await db
    .insert(schema.invoices)
    .values({
      organizationId: orgId,
      contactId: contact.id,
      number: `INV-${suffix}`,
      status: "open",
      totalCents: 120_00,
    })
    .returning();
  if (!invoice) throw new Error("no invoice");

  // Not deletable, so never restorable: the everyday button refuses.
  const refused = await req(`/api/contacts/${contact.id}`, {
    method: "DELETE",
  });
  expect(refused.status).toBe(409);

  for (const source of personalDataSources()) {
    await source.erase?.(orgId, { email: address });
  }

  const [kept] = await db
    .select()
    .from(schema.invoices)
    .where(
      and(
        eq(schema.invoices.organizationId, orgId),
        eq(schema.invoices.id, invoice.id),
      ),
    );
  expect(kept?.number).toBe(`INV-${suffix}`);
  expect(kept?.totalCents).toBe(120_00);

  const [person_] = await db
    .select()
    .from(schema.contacts)
    .where(
      and(
        eq(schema.contacts.organizationId, orgId),
        eq(schema.contacts.id, contact.id),
      ),
    );
  expect(person_?.name).toBe(`Billed ${suffix}`);
  expect(person_?.email).toBeNull();

  // And the business is told so in writing, by the module that holds it.
  const invoicing = personalDataSources().find((s) => s.id === "invoicing");
  expect(invoicing?.erase).toBeUndefined();
  // Resolved the way the screens resolve it: `retention` became a function
  // of the country on 26 September, because how long a business must keep
  // its accounts is its own country's rule and this sentence is what it
  // copies into a privacy notice. The part asserted here is true everywhere.
  expect(invoicing ? retentionText(invoicing, "GB") : "").toContain(
    "not deleted on request",
  );
  expect(invoicing?.label).toBe("Invoices and quotes");
});

test("a merge is not a deletion the trash offers back", async () => {
  const kept = await person(
    headers,
    `Kept ${suffix}`,
    `kept-${suffix}@example.test`,
  );
  const folded = await person(
    headers,
    `Folded ${suffix}`,
    `folded-${suffix}@example.test`,
  );
  const merged = await post(`/api/contacts/${kept.id}/merge`, {
    mergedId: folded.id,
  });
  expect(merged.status).toBe(200);

  const { deleted } = await json<{ deleted: { entityId: string }[] }>(
    "/api/crm/trash",
  );
  expect(deleted.map((d) => d.entityId)).not.toContain(folded.id);
});

test("one organisation cannot restore or erase another's deletion", async () => {
  const address = `theirs-${suffix}@example.test`;
  const contact = await person(otherHeaders, `Theirs ${suffix}`, address);
  await req(`/api/contacts/${contact.id}`, { method: "DELETE" }, otherHeaders);
  await req("/api/crm/trash", undefined, otherHeaders);

  const [entry] = await db
    .select()
    .from(records)
    .where(eq(records.entityId, contact.id));
  if (!entry) throw new Error("the deletion was not captured");
  expect(entry.organizationId).toBe(otherOrgId);

  // The neighbour, holding the id, asking for it back into their own business.
  const restore = await post(`/api/crm/trash/${entry.id}/restore`, {}, headers);
  expect(restore.status).toBe(404);

  const [contacts] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(schema.contacts)
    .where(eq(schema.contacts.id, contact.id));
  expect(contacts?.n).toBe(0);

  // And an erasure run in the neighbour's business leaves it restorable in the
  // business that actually holds it.
  const source = personalDataSources().find((s) => s.id === "pro-crm-trash");
  const outcome = await source?.erase?.(orgId, { email: address });
  expect(outcome?.removed).toEqual([]);

  const [still] = await db
    .select()
    .from(records)
    .where(eq(records.id, entry.id));
  expect(still?.payload).not.toBeNull();

  const theirs = await post(
    `/api/crm/trash/${entry.id}/restore`,
    {},
    otherHeaders,
  );
  expect(theirs.status).toBe(200);
});

test("without the licence the screen does not exist", async () => {
  // Answered 200 for this session throughout the tests above, so a 404 here is
  // the gate and not a route that was never there.
  expect((await req("/api/crm/trash")).status).toBe(200);

  const lapsed = registerForTest(proCore, createModuleApp(), () => false);
  const res = await lapsed.request("http://localhost/api/crm/trash", {
    headers,
  });
  expect(res.status).toBe(404);
});

/**
 * The bin past its first two hundred rows.
 *
 * The screen read the newest two hundred deletions and counted the overdue
 * ones among them. An overdue copy is the oldest by definition, so the warning
 * that the purge has stopped read nothing on exactly the business busy enough
 * to have deleted two hundred things since; and a bulk delete of three hundred
 * contacts left a hundred that could not be found to be restored.
 */
test("the bin counts and reaches what is past its first page", async () => {
  const day = 86_400_000;
  const now = Date.now();
  const [late] = await db
    .insert(records)
    .values({
      organizationId: orgId,
      entity: "contact",
      entityId: crypto.randomUUID(),
      eventId: crypto.randomUUID(),
      label: `Long gone ${suffix}`,
      payload: {},
      deletedAt: new Date(now - 40 * day),
      expiresAt: new Date(now - 10 * day),
    })
    .returning();
  await db.insert(records).values(
    Array.from({ length: 200 }, (_, i) => ({
      organizationId: orgId,
      entity: "contact",
      entityId: crypto.randomUUID(),
      eventId: crypto.randomUUID(),
      label: `Today ${suffix} ${i}`,
      payload: {},
      deletedAt: new Date(now),
      expiresAt: new Date(now + 30 * day),
    })),
  );
  const [held] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(records)
    .where(eq(records.organizationId, orgId));

  const first = await json<{ overdue: number; total: number }>(
    "/api/crm/trash?page=1&perPage=25",
  );
  expect(first.overdue).toBeGreaterThanOrEqual(1);
  expect(first.total).toBe(held?.n ?? -1);

  const last = Math.ceil((held?.n ?? 0) / 25);
  const end = await json<{ deleted: { id: string }[] }>(
    `/api/crm/trash?page=${last}&perPage=25`,
  );
  expect(end.deleted.map((d) => d.id)).toContain(late?.id ?? "");
});
