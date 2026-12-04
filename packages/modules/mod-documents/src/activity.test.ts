import { afterAll, beforeAll, expect, test } from "bun:test";
import { auth } from "@sentrello/auth";
import { signUpAsOwner } from "@sentrello/auth/testing";
import { db, eq, schema } from "@sentrello/db";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import { dropOrganization, makeOrganization } from "@sentrello/db/testing";
import { registerForTest } from "@sentrello/module-sdk";
import documentsModule from "./index";
import { documentEvents, documentFolders, documents } from "./schema";

/**
 * The activity log: who did what to which file, and when.
 *
 * It is read when something has gone wrong, so the tests are the questions an
 * investigation asks — did the upload land in the log with its uploader, does
 * the anonymous use of a share link show up at all, can the feed be narrowed
 * to a day and an action, and does one organization's history stay its own.
 */

const suffix = crypto.randomUUID().slice(0, 8);
// Was the literal "some-other-org", shared with six other suites. Nothing
// owned it, so nothing minded; with a foreign key behind the column it is a
// row several files would create and delete underneath each other.
const OTHER_ORG = `other-org-${suffix}`;
const email = `activity-${suffix}@example.test`;
const filesDir = `/tmp/sentrello-activity-test-${suffix}`;
process.env.SENTRELLO_FILES_DIR = filesDir;

const app = registerForTest(documentsModule);

let orgId: string;
let userId: string;
let headers: Headers;
let cookie: string;

const req = (path: string) =>
  app.request(`http://localhost${path}`, { headers });

interface EventRow {
  action: string;
  documentId: string;
  documentName: string;
  actorId: string | null;
  actorName: string | null;
  detail: Record<string, unknown> | null;
  at: string;
}

async function feed(
  query = "",
): Promise<{ activity: EventRow[]; total: number }> {
  const res = await req(`/api/documents/activity${query}`);
  expect(res.status).toBe(200);
  return (await res.json()) as { activity: EventRow[]; total: number };
}

async function upload(
  name: string,
  body = "some bytes",
): Promise<{ id: string }> {
  const form = new FormData();
  form.set("file", new File([body], `${name}.txt`, { type: "text/plain" }));
  form.set("name", name);
  const res = await app.request("http://localhost/api/documents", {
    method: "POST",
    headers: { cookie },
    body: form,
  });
  expect(res.status).toBe(201);
  const { document } = (await res.json()) as { document: { id: string } };
  return document;
}

beforeAll(async () => {
  // The other business has to be a real one: since 2026-09-27 every
  // organization_id in this module's tables has a foreign key behind it.
  await makeOrganization(OTHER_ORG);
  await runModuleMigrations(
    `${import.meta.dir}/../drizzle`,
    "__drizzle_migrations_documents",
  );

  const signUp = await signUpAsOwner({
    email,
    password: "correct-horse-battery-staple",
    name: "Casey Owner",
  });
  const set = signUp.headers.get("set-cookie");
  if (!set) throw new Error("sign-up returned no session cookie");
  cookie = set;
  headers = new Headers({ cookie, "content-type": "application/json" });

  const org = await auth.api.createOrganization({
    body: { name: `Activity ${suffix}`, slug: `activity-${suffix}` },
    headers,
  });
  if (!org) throw new Error("could not create organization");
  orgId = org.id;
  await auth.api.setActiveOrganization({
    body: { organizationId: orgId },
    headers,
  });

  const [u] = await db
    .select({ id: schema.user.id })
    .from(schema.user)
    .where(eq(schema.user.email, email));
  userId = u?.id ?? "";
});

afterAll(async () => {
  await dropOrganization(OTHER_ORG);
  await db
    .delete(documentEvents)
    .where(eq(documentEvents.organizationId, orgId));
  await db.delete(documents).where(eq(documents.organizationId, orgId));
  await db
    .delete(documentFolders)
    .where(eq(documentFolders.organizationId, orgId));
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
  await Bun.$`rm -rf ${filesDir}`.quiet().nothrow();
});

test("an upload lands in the log with its uploader's name", async () => {
  const doc = await upload("Public liability");

  const { activity } = await feed();
  const row = activity.find(
    (e) => e.action === "uploaded" && e.documentId === doc.id,
  );
  expect(row).toBeDefined();
  expect(row?.documentName).toBe("Public liability");
  expect(row?.actorId).toBe(userId);
  expect(row?.actorName).toBe("Casey Owner");
});

test("a rename records both names, a move records both places", async () => {
  const doc = await upload("Draft contract");

  const renamed = await app.request(
    `http://localhost/api/documents/${doc.id}`,
    {
      method: "PATCH",
      headers,
      body: JSON.stringify({ name: "Signed contract" }),
    },
  );
  expect(renamed.status).toBe(200);

  const folder = await app.request("http://localhost/api/documents/folders", {
    method: "POST",
    headers,
    body: JSON.stringify({ name: `Legal ${suffix}` }),
  });
  const { folder: made } = (await folder.json()) as {
    folder: { id: string };
  };
  const moved = await app.request(`http://localhost/api/documents/${doc.id}`, {
    method: "PATCH",
    headers,
    body: JSON.stringify({ folderId: made.id }),
  });
  expect(moved.status).toBe(200);

  const { activity } = await feed(`?documentId=${doc.id}`);
  const rename = activity.find((e) => e.action === "renamed");
  expect(rename?.detail).toEqual({
    from: "Draft contract",
    to: "Signed contract",
  });
  // The log carries the name the file had when the thing happened.
  expect(rename?.documentName).toBe("Draft contract");

  const move = activity.find((e) => e.action === "moved");
  expect(move?.detail).toEqual({
    from: "All documents",
    to: `Legal ${suffix}`,
  });
});

test("a download is written down — reads are what an investigation asks about", async () => {
  const doc = await upload("Payroll");
  const res = await req(`/api/documents/${doc.id}/file`);
  expect(res.status).toBe(200);

  const { activity } = await feed(`?documentId=${doc.id}&action=downloaded`);
  expect(activity.length).toBe(1);
  expect(activity[0]?.actorId).toBe(userId);
});

test("a deletion is logged, and the log line outlives the document", async () => {
  const doc = await upload("Temporary");
  const res = await app.request(`http://localhost/api/documents/${doc.id}`, {
    method: "DELETE",
    headers,
  });
  expect(res.status).toBe(200);

  const { activity } = await feed(`?documentId=${doc.id}&action=deleted`);
  expect(activity.length).toBe(1);
  expect(activity[0]?.documentName).toBe("Temporary");
  expect(activity[0]?.actorId).toBe(userId);
});

test("a share link's making and its anonymous use are both in the log", async () => {
  const doc = await upload("For the accountant", "the certificate");
  const made = await app.request(
    `http://localhost/api/documents/${doc.id}/shares`,
    { method: "POST", headers, body: JSON.stringify({}) },
  );
  expect(made.status).toBe(201);
  const { share } = (await made.json()) as {
    share: { id: string; url: string };
  };

  // A stranger with the link, no cookie anywhere near the request.
  const taken = await app.request(`http://localhost${share.url}`, {
    method: "POST",
    body: new FormData(),
  });
  expect(taken.status).toBe(200);

  const { activity } = await feed(`?documentId=${doc.id}`);
  const created = activity.find((e) => e.action === "share.created");
  expect(created?.actorId).toBe(userId);
  expect(created?.detail).toEqual({ shareId: share.id });

  // The most investigated line in the log: an access by nobody signed in.
  const used = activity.find((e) => e.action === "share.downloaded");
  expect(used).toBeDefined();
  expect(used?.actorId).toBeNull();
  expect(used?.actorName).toBeNull();
  expect(used?.documentName).toBe("For the accountant");
  expect(used?.detail?.shareId).toBe(share.id);
});

test("editing a text file in place is logged", async () => {
  const doc = await upload("Notes");
  const res = await app.request(
    `http://localhost/api/documents/${doc.id}/text`,
    {
      method: "PUT",
      headers,
      body: JSON.stringify({ text: "rewritten" }),
    },
  );
  expect(res.status).toBe(200);

  const { activity } = await feed(`?documentId=${doc.id}&action=edited`);
  expect(activity.length).toBe(1);
});

test("the feed narrows by action and by day, and pages with a total", async () => {
  const doc = await upload("Filtered");

  const everything = await feed(`?documentId=${doc.id}`);
  expect(everything.total).toBeGreaterThanOrEqual(1);

  const uploads = await feed(`?documentId=${doc.id}&action=uploaded`);
  expect(uploads.activity.every((e) => e.action === "uploaded")).toBe(true);
  expect(uploads.activity.length).toBe(1);

  // A window that has not happened yet holds nothing.
  const tomorrow = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
  const later = await feed(`?documentId=${doc.id}&from=${tomorrow}`);
  expect(later.total).toBe(0);

  // "To today" means the whole of today, not its first second.
  const today = new Date().toISOString().slice(0, 10);
  const upToNow = await feed(`?documentId=${doc.id}&to=${today}`);
  expect(upToNow.total).toBe(everything.total);

  const paged = await feed("?perPage=1&page=1");
  expect(paged.activity.length).toBe(1);
  expect(paged.total).toBeGreaterThan(1);
});

test("one organization's history is not another's", async () => {
  await db.insert(documentEvents).values({
    organizationId: OTHER_ORG,
    documentId: crypto.randomUUID(),
    documentName: "Not ours",
    action: "uploaded",
  });

  const { activity } = await feed();
  expect(activity.some((e) => e.documentName === "Not ours")).toBe(false);

  await db
    .delete(documentEvents)
    .where(eq(documentEvents.organizationId, OTHER_ORG));
});

test("without the licence the feed does not exist", async () => {
  const dark = registerForTest(documentsModule, undefined, () => false);
  const res = await dark.request("http://localhost/api/documents/activity", {
    headers,
  });
  expect(res.status).toBe(404);
});
