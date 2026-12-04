import { afterAll, beforeAll, expect, test } from "bun:test";
import { auth } from "@sentrello/auth";
import { signUpAsOwner } from "@sentrello/auth/testing";
import { db, eq, schema } from "@sentrello/db";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import { dropOrganization, makeOrganization } from "@sentrello/db/testing";
import { registerForTest } from "@sentrello/module-sdk";
import documentsModule from "./index";
import { documents } from "./schema";

/**
 * The paperwork a business has to be able to produce, and the file handling
 * underneath it — which is where uploads go wrong.
 */

const suffix = crypto.randomUUID().slice(0, 8);
// Was the literal "some-other-org", shared with six other suites. Nothing
// owned it, so nothing minded; with a foreign key behind the column it is a
// row several files would create and delete underneath each other.
const OTHER_ORG = `other-org-${suffix}`;
const email = `documents-${suffix}@example.test`;
const filesDir = `/tmp/sentrello-documents-test-${suffix}`;
process.env.SENTRELLO_FILES_DIR = filesDir;

const app = registerForTest(documentsModule);

let orgId: string;
let headers: Headers;
let cookie: string;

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
    name: "Owner",
  });
  const set = signUp.headers.get("set-cookie");
  if (!set) throw new Error("sign-up returned no session cookie");
  cookie = set;
  headers = new Headers({ cookie, "content-type": "application/json" });

  const org = await auth.api.createOrganization({
    body: { name: `Docs ${suffix}`, slug: `docs-${suffix}` },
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
  await dropOrganization(OTHER_ORG);
  await db.delete(documents).where(eq(documents.organizationId, orgId));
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

async function upload(
  fields: Record<string, string>,
  name = "cert.pdf",
  body = "a certificate",
) {
  const form = new FormData();
  form.set("file", new File([body], name, { type: "application/pdf" }));
  for (const [k, v] of Object.entries(fields)) form.set(k, v);
  return app.request("http://localhost/api/documents", {
    method: "POST",
    headers: { cookie },
    body: form,
  });
}

test("a document is stored and comes back with its expiry", async () => {
  const res = await upload({
    name: "Public liability",
    category: "insurance",
    expiresOn: "2099-01-01",
  });
  expect(res.status).toBe(201);

  const body = (await res.json()) as {
    document: { fileKey: string; sizeBytes: number };
    expiry: { state: string };
  };
  expect(body.expiry.state).toBe("valid");
  expect(body.document.sizeBytes).toBeGreaterThan(0);
  // Stored under the module's own prefix, with a random component.
  expect(body.document.fileKey.startsWith("documents/")).toBe(true);
});

test("a hostile filename cannot escape the files directory", async () => {
  // The name is stripped rather than trusted; nothing may land outside.
  const res = await upload({ name: "Nasty" }, "../../../etc/passwd");
  expect(res.status).toBe(201);

  const body = (await res.json()) as { document: { fileKey: string } };
  expect(body.document.fileKey).not.toContain("..");
  expect(body.document.fileKey).not.toContain("/etc/");
  expect(body.document.fileKey.startsWith("documents/")).toBe(true);
});

test("the file downloads as an attachment, never inline", async () => {
  // An uploaded file rendered inline could run a script against a signed-in
  // session on the instance's own origin.
  const created = await upload({ name: "Gas safety" });
  const { document } = (await created.json()) as { document: { id: string } };

  const res = await app.request(
    `http://localhost/api/documents/${document.id}/file`,
    { headers: new Headers({ cookie }) },
  );
  expect(res.status).toBe(200);
  expect(res.headers.get("content-disposition")).toContain("attachment");
  expect(await res.text()).toBe("a certificate");
});

test("a file with no session is refused", async () => {
  const created = await upload({ name: "Private" });
  const { document } = (await created.json()) as { document: { id: string } };

  const res = await app.request(
    `http://localhost/api/documents/${document.id}/file`,
  );
  expect(res.status).toBe(401);
});

test("the list puts what has lapsed first and counts it", async () => {
  await upload({ name: "Lapsed licence", expiresOn: "2020-01-01" });

  const res = await app.request("http://localhost/api/documents", { headers });
  const body = (await res.json()) as {
    documents: { name: string; expiry: { state: string } }[];
    expiredCount: number;
  };

  expect(body.documents[0]?.expiry.state).toBe("expired");
  expect(body.expiredCount).toBeGreaterThanOrEqual(1);
});

test("an empty upload is refused", async () => {
  const form = new FormData();
  form.set("file", new File([], "nothing.pdf"));
  const res = await app.request("http://localhost/api/documents", {
    method: "POST",
    headers: { cookie },
    body: form,
  });
  expect(res.status).toBe(400);
});

test("an unreadable expiry date is refused rather than stored", async () => {
  const res = await upload({
    name: "Bad date",
    expiresOn: "the first of never",
  });
  expect(res.status).toBe(400);
});

test("a contact from another organization cannot be attached", async () => {
  const [stranger] = await db
    .insert(schema.contacts)
    .values({ organizationId: OTHER_ORG, name: "Not Yours" })
    .returning();

  const res = await upload({ name: "Theirs", contactId: stranger?.id ?? "" });
  expect(res.status).toBe(400);

  await db
    .delete(schema.contacts)
    .where(eq(schema.contacts.id, stranger?.id ?? ""));
});

test("deleting puts the file in the trash; only a purge frees the bytes", async () => {
  const created = await upload({ name: "Temporary" });
  const { document } = (await created.json()) as {
    document: { id: string; fileKey: string };
  };
  const path = `${filesDir}/${document.fileKey}`;
  expect(await Bun.file(path).exists()).toBe(true);

  const res = await app.request(
    `http://localhost/api/documents/${document.id}`,
    { method: "DELETE", headers },
  );
  expect(res.status).toBe(200);
  // Out of reach, but recoverable: the bytes wait in the trash.
  expect(
    (
      await app.request(`http://localhost/api/documents/${document.id}/file`, {
        headers,
      })
    ).status,
  ).toBe(404);
  expect(await Bun.file(path).exists()).toBe(true);

  const purged = await app.request(
    `http://localhost/api/documents/${document.id}/purge`,
    { method: "DELETE", headers },
  );
  expect(purged.status).toBe(200);
  expect(await Bun.file(path).exists()).toBe(false);
});

test("another organization's document is not readable", async () => {
  const [theirs] = await db
    .insert(documents)
    .values({
      organizationId: OTHER_ORG,
      name: "Theirs",
      fileKey: "documents/theirs.pdf",
    })
    .returning();

  const res = await app.request(
    `http://localhost/api/documents/${theirs?.id}/file`,
    { headers },
  );
  expect(res.status).toBe(404);

  await db.delete(documents).where(eq(documents.id, theirs?.id ?? ""));
});

test("a row whose file has vanished says so", async () => {
  const [orphan] = await db
    .insert(documents)
    .values({
      organizationId: orgId,
      name: "Ghost",
      fileKey: "documents/never-written.pdf",
    })
    .returning();

  const res = await app.request(
    `http://localhost/api/documents/${orphan?.id}/file`,
    { headers },
  );
  // Not an empty download that looks like a corrupt certificate.
  expect(res.status).toBe(410);
});

/**
 * Whose file this is — a column the product could not reach.
 *
 * `contactId` has been on a document since the module was written, and
 * `docs/site/05-modules/index.md` says "a document attaches to the customer it
 * belongs to". Nothing in the product could set it: no picker, no field, no
 * endpoint a screen could read a list of customers from. Reachable only by
 * somebody writing their own multipart request, which is to say: by nobody.
 *
 * SEO had the identical fault on a project's client and it was fixed there on
 * the 26th; this module was the other half nobody went back to. Four things
 * have to hold for the claim to be true, so there are four assertions: a list
 * to pick from, the pick landing, the pick coming back with a name a screen can
 * draw, and the pick being changeable afterwards — because most filing happens
 * later than the upload.
 */
test("a document can be filed against a customer, and says whose it is", async () => {
  const [contact] = await db
    .insert(schema.contacts)
    .values({
      organizationId: orgId,
      name: "Ridgeline Roofing",
      email: `ridgeline-${suffix}@example.test`,
    })
    .returning();
  if (!contact) throw new Error("the contact was not written");

  // 1. A list to pick from, which is what SEO's fix turned out to need too:
  // the CRM's own list is gated on `crm: read`, and the filing cabinet's
  // keeper has no reason to hold it.
  const offered = await app.request("http://localhost/api/documents/contacts", {
    headers,
  });
  expect(offered.status).toBe(200);
  const { contacts } = (await offered.json()) as {
    contacts: { id: string; name: string }[];
  };
  expect(contacts.some((c) => c.id === contact.id)).toBe(true);

  // …and it is searchable, because the list stops at five hundred names and a
  // business with ten thousand contacts would be offered five hundred A's.
  const narrowed = await app.request(
    "http://localhost/api/documents/contacts?q=ridgeline",
    { headers },
  );
  const found = (await narrowed.json()) as { contacts: { id: string }[] };
  expect(found.contacts.map((c) => c.id)).toEqual([contact.id]);

  // 2. The pick lands.
  const made = await upload({
    name: "Roof warranty",
    category: "contract",
    contactId: contact.id,
  });
  expect(made.status).toBe(201);
  const { document } = (await made.json()) as {
    document: { id: string; contactId: string | null };
  };
  expect(document.contactId).toBe(contact.id);

  // 3. And comes back with a name, because an id is not something a screen can
  // draw. This is the half that was missing even from the API.
  const listed = await app.request("http://localhost/api/documents?q=Roof", {
    headers,
  });
  const { documents: rows } = (await listed.json()) as {
    documents: { id: string; contactName: string | null }[];
  };
  expect(rows.find((d) => d.id === document.id)?.contactName).toBe(
    "Ridgeline Roofing",
  );

  // 4. Changeable afterwards. A contract is uploaded the day it is signed and
  // filed when somebody goes looking for it.
  const cleared = await app.request(
    `http://localhost/api/documents/${document.id}`,
    {
      method: "PATCH",
      headers: {
        ...Object.fromEntries(headers),
        "content-type": "application/json",
      },
      body: JSON.stringify({ contactId: null }),
    },
  );
  expect(cleared.status).toBe(200);
  const [after] = await db
    .select({ contactId: documents.contactId })
    .from(documents)
    .where(eq(documents.id, document.id));
  expect(after?.contactId).toBeNull();

  // And somebody else's contact is refused rather than filed.
  const stranger = await app.request(
    `http://localhost/api/documents/${document.id}`,
    {
      method: "PATCH",
      headers: {
        ...Object.fromEntries(headers),
        "content-type": "application/json",
      },
      body: JSON.stringify({ contactId: crypto.randomUUID() }),
    },
  );
  expect(stranger.status).toBe(400);

  await db.delete(schema.contacts).where(eq(schema.contacts.id, contact.id));
});
