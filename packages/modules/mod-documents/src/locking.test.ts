import { afterAll, beforeAll, expect, test } from "bun:test";
import { auth } from "@sentrello/auth";
import { signUpAsOwner } from "@sentrello/auth/testing";
import { db, eq, schema } from "@sentrello/db";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import { dropOrganization, dropUsers } from "@sentrello/db/testing";
import { registerForTest } from "@sentrello/module-sdk";
import documentsModule from "./index";
import { documentEvents, documents, documentVersions } from "./schema";

/**
 * A file somebody is working on, and what that stops.
 *
 * The lock is one nullable column and three refusals. It is deliberately not
 * a permission: an administrator holds every grant this module has and still
 * cannot save over a file a colleague has open, because the question a lock
 * answers is "is anybody else in this right now", which no role can know.
 *
 * Two people, on purpose. Vera is an administrator; Finn can file documents
 * and nothing else, which is the ordinary shape of the person who actually
 * locks a file. Both halves need him: an administrator releasing a lock only
 * means something if somebody who is not one cannot.
 */

const suffix = crypto.randomUUID().slice(0, 8);
const ownerEmail = `locking-owner-${suffix}@example.test`;
const mateEmail = `locking-mate-${suffix}@example.test`;
const filesDir = `/tmp/sentrello-locking-test-${suffix}`;
process.env.SENTRELLO_FILES_DIR = filesDir;

const app = registerForTest(documentsModule);

let orgId: string;
/** Vera: the administrator who claimed the instance. */
let owner: Headers;
let ownerCookie: string;
/** Finn: documents, and nothing else. Not an administrator. */
let mate: Headers;
let mateId: string;

const as = (who: Headers, path: string, init: RequestInit = {}) =>
  app.request(`http://localhost${path}`, { headers: who, ...init });

async function upload(name: string, body = "first draft"): Promise<string> {
  const form = new FormData();
  form.set("file", new File([body], `${name}.txt`, { type: "text/plain" }));
  form.set("name", name);
  const res = await app.request("http://localhost/api/documents", {
    method: "POST",
    headers: { cookie: ownerCookie },
    body: form,
  });
  expect(res.status).toBe(201);
  return ((await res.json()) as { document: { id: string } }).document.id;
}

const edit = (who: Headers, id: string, text: string) =>
  as(who, `/api/documents/${id}/text`, {
    method: "PUT",
    body: JSON.stringify({ text }),
  });

const lock = (who: Headers, id: string) =>
  as(who, `/api/documents/${id}/lock`, { method: "POST" });

const unlock = (who: Headers, id: string) =>
  as(who, `/api/documents/${id}/lock`, { method: "DELETE" });

const said = async (res: Response) =>
  ((await res.json()) as { error?: string }).error ?? "";

beforeAll(async () => {
  await runModuleMigrations(
    `${import.meta.dir}/../drizzle`,
    "__drizzle_migrations_documents",
  );

  const signUp = await signUpAsOwner({
    email: ownerEmail,
    password: "correct-horse-battery-staple",
    name: "Vera Owner",
  });
  const set = signUp.headers.get("set-cookie");
  if (!set) throw new Error("sign-up returned no session cookie");
  ownerCookie = set;
  owner = new Headers({ cookie: set, "content-type": "application/json" });

  const org = await auth.api.createOrganization({
    body: { name: `Locking ${suffix}`, slug: `locking-${suffix}` },
    headers: owner,
  });
  if (!org) throw new Error("could not create organization");
  orgId = org.id;
  await auth.api.setActiveOrganization({
    body: { organizationId: orgId },
    headers: owner,
  });

  /*
   * A role the business defined for itself: everything in Documents, nothing
   * in Settings. Written straight into the table Better Auth reads, because
   * the endpoint that writes it belongs to the Users module and this suite
   * is testing neither.
   */
  await db.insert(schema.organizationRole).values({
    id: crypto.randomUUID(),
    organizationId: orgId,
    role: "filing",
    permission: JSON.stringify({
      documents: ["read", "create", "update", "delete"],
    }),
  });

  const second = await signUpAsOwner({
    email: mateEmail,
    password: "correct-horse-battery-staple",
    name: "Finn Filer",
  });
  const mateSet = second.headers.get("set-cookie");
  if (!mateSet) throw new Error("sign-up returned no session cookie");
  mateId = second.response.user.id;
  mate = new Headers({ cookie: mateSet, "content-type": "application/json" });
  await db.insert(schema.member).values({
    id: crypto.randomUUID(),
    organizationId: orgId,
    userId: mateId,
    role: "filing",
    baseRole: "filing",
    createdAt: new Date(),
  });
  // The membership was written after his session existed, so the hook that
  // picks an active organization at sign-in never saw it. Without this every
  // permission check on his session fails for that reason rather than the
  // one under test.
  await auth.api.setActiveOrganization({
    body: { organizationId: orgId },
    headers: mate,
  });
});

afterAll(async () => {
  for (const t of [documentVersions, documentEvents, documents]) {
    await db.delete(t).where(eq(t.organizationId, orgId));
  }
  await dropOrganization(orgId);
  await dropUsers(ownerEmail, mateEmail);
  await Bun.$`rm -rf ${filesDir}`.quiet().nothrow();
});

test("the role this suite leans on really does stop short of settings", async () => {
  // If Finn could reach Settings, "an administrator released it" below would
  // be proving nothing at all.
  expect(
    await auth.api.hasPermission({
      headers: mate,
      body: { permissions: { documents: ["update"] } },
    }),
  ).toMatchObject({ success: true });
  expect(
    await auth.api.hasPermission({
      headers: mate,
      body: { permissions: { settings: ["update"] } },
    }),
  ).toMatchObject({ success: false });
});

test("a file nobody has locked is saved by anybody who may save it", async () => {
  const id = await upload("Open", "as it was");
  expect((await edit(mate, id, "as Finn left it")).status).toBe(200);
  expect((await edit(owner, id, "as Vera left it")).status).toBe(200);
});

test("a second person's overwrite is refused, and told whose it is", async () => {
  const id = await upload("Payroll letter", "draft one");
  expect((await lock(mate, id)).status).toBe(200);

  const refused = await edit(owner, id, "Vera's version");
  expect(refused.status).toBe(423);
  expect(await said(refused)).toContain("Finn Filer");

  // And the bytes are genuinely untouched, not merely the response unhappy.
  const still = (await (
    await as(owner, `/api/documents/${id}/text`)
  ).json()) as { text: string };
  expect(still.text).toBe("draft one");
});

test("the person holding the lock saves over it as normal", async () => {
  const id = await upload("Held", "draft one");
  expect((await lock(mate, id)).status).toBe(200);
  expect((await edit(mate, id, "draft two")).status).toBe(200);
});

test("a locked file cannot be trashed or rolled back by anybody else", async () => {
  const id = await upload("Contract", "draft one");
  expect((await edit(mate, id, "draft two")).status).toBe(200);
  expect((await lock(mate, id)).status).toBe(200);

  const versions = (await (
    await as(owner, `/api/documents/${id}/versions`)
  ).json()) as { versions: { id: string }[] };
  const versionId = versions.versions[0]?.id as string;
  expect(versionId).toBeTruthy();

  const rolledBack = await as(
    owner,
    `/api/documents/${id}/versions/${versionId}/restore`,
    { method: "POST" },
  );
  expect(rolledBack.status).toBe(423);

  const trashed = await as(owner, `/api/documents/${id}`, { method: "DELETE" });
  expect(trashed.status).toBe(423);
});

/*
 * The folder is the other door into the trash.
 *
 * Deleting a file refuses one somebody else holds, and clears the holder's
 * lock when it is theirs to bin. Deleting the folder around it did neither: a
 * colleague's open file went to the trash under them, and came back out of it
 * still locked to them.
 */
test("a locked file cannot be binned with its folder either", async () => {
  const folder = (await (
    await as(owner, "/api/documents/folders", {
      method: "POST",
      body: JSON.stringify({ name: `Deals ${suffix}` }),
    })
  ).json()) as { folder: { id: string } };
  const form = new FormData();
  form.set("file", new File(["terms"], "Terms.txt", { type: "text/plain" }));
  form.set("name", "Terms");
  form.set("folderId", folder.folder.id);
  const up = await app.request("http://localhost/api/documents", {
    method: "POST",
    headers: { cookie: ownerCookie },
    body: form,
  });
  expect(up.status).toBe(201);
  const id = ((await up.json()) as { document: { id: string } }).document.id;
  expect((await lock(mate, id)).status).toBe(200);

  const gone = await as(
    owner,
    `/api/documents/folders/${folder.folder.id}?recursive=true`,
    { method: "DELETE" },
  );
  expect(gone.status).toBe(423);
  const [row] = await db
    .select({ deletedAt: documents.deletedAt, lockedBy: documents.lockedBy })
    .from(documents)
    .where(eq(documents.id, id));
  expect(row?.deletedAt).toBeNull();

  // Binned by the person holding it, the lock goes with it.
  const own = await as(
    mate,
    `/api/documents/folders/${folder.folder.id}?recursive=true`,
    { method: "DELETE" },
  );
  expect(own.status).toBe(200);
  const [after] = await db
    .select({ deletedAt: documents.deletedAt, lockedBy: documents.lockedBy })
    .from(documents)
    .where(eq(documents.id, id));
  expect(after?.deletedAt).not.toBeNull();
  expect(after?.lockedBy).toBeNull();
});

test("locking a file somebody else already holds is refused, not stolen", async () => {
  const id = await upload("Contested", "draft one");
  expect((await lock(mate, id)).status).toBe(200);
  const stolen = await lock(owner, id);
  expect(stolen.status).toBe(423);
  expect(await said(stolen)).toContain("Finn Filer");
  // Locking one you already hold is not an error — it is what the screen
  // does when somebody opens the same file twice.
  expect((await lock(mate, id)).status).toBe(200);
});

test("the listing names whoever is holding a file", async () => {
  const id = await upload("Named", "draft one");
  expect((await lock(mate, id)).status).toBe(200);
  const listing = (await (await as(owner, "/api/documents")).json()) as {
    documents: { id: string; lockedBy: string | null; lockedByName?: string }[];
  };
  const row = listing.documents.find((d) => d.id === id);
  expect(row?.lockedBy).toBe(mateId);
  expect(row?.lockedByName).toBe("Finn Filer");
});

test("the holder releases their own lock, and the file opens up again", async () => {
  const id = await upload("Released", "draft one");
  expect((await lock(mate, id)).status).toBe(200);
  expect((await edit(owner, id, "Vera's version")).status).toBe(423);

  expect((await unlock(mate, id)).status).toBe(200);
  expect((await edit(owner, id, "Vera's version")).status).toBe(200);
});

test("an administrator releases somebody else's lock; nobody else can", async () => {
  const id = await upload("Fortnight", "draft one");
  expect((await lock(owner, id)).status).toBe(200);

  // Finn may edit every document in the business and is still not the person
  // who gets to lift somebody else's lock.
  const refused = await unlock(mate, id);
  expect(refused.status).toBe(403);
  expect((await edit(mate, id, "Finn's version")).status).toBe(423);

  // Vera holds this one herself, so prove the administrator's release on a
  // lock that is not hers.
  expect((await unlock(owner, id)).status).toBe(200);
  expect((await lock(mate, id)).status).toBe(200);
  expect((await unlock(owner, id)).status).toBe(200);
  expect((await edit(owner, id, "Vera's version")).status).toBe(200);
});

test("releasing a lock nobody holds is not an error", async () => {
  const id = await upload("Quiet", "draft one");
  expect((await unlock(owner, id)).status).toBe(200);
});
