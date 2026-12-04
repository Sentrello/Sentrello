import { afterAll, beforeAll, expect, test } from "bun:test";
import { auth } from "@sentrello/auth";
import { signUpAsOwner } from "@sentrello/auth/testing";
import { db, eq, schema } from "@sentrello/db";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import { dropOrganization, makeOrganization } from "@sentrello/db/testing";
import { registerForTest } from "@sentrello/module-sdk";
import { fakeDiskForTest } from "./disk";
import documentsModule from "./index";
import { pruneTrash, pruneVersions, runRetention } from "./retention";
import { documentEvents, documentVersions, documents } from "./schema";
import { pathFor } from "./storage";

/**
 * Version history and the trash: an edit no longer destroys what it replaced,
 * and a deletion is somewhere a person can come back from.
 *
 * The other half of both features is retention, because every kept version
 * and every trashed file is the customer's own disk — the same disk the
 * full-disk guard protects. So the tests also prove the pruning: versions
 * beyond the configured count go, trash past its window goes, and a purge
 * genuinely frees the bytes.
 */

const suffix = crypto.randomUUID().slice(0, 8);
// Was the literal "some-other-org", shared with six other suites. Nothing
// owned it, so nothing minded; with a foreign key behind the column it is a
// row several files would create and delete underneath each other.
const OTHER_ORG = `other-org-${suffix}`;
const email = `versions-${suffix}@example.test`;
const filesDir = `/tmp/sentrello-versions-test-${suffix}`;
process.env.SENTRELLO_FILES_DIR = filesDir;

const app = registerForTest(documentsModule);

let orgId: string;
let headers: Headers;
let cookie: string;

const req = (path: string, init: RequestInit = {}) =>
  app.request(`http://localhost${path}`, { headers, ...init });

async function upload(
  name: string,
  body = "first draft",
): Promise<{
  id: string;
  fileKey: string;
}> {
  const form = new FormData();
  form.set("file", new File([body], `${name}.txt`, { type: "text/plain" }));
  form.set("name", name);
  const res = await app.request("http://localhost/api/documents", {
    method: "POST",
    headers: { cookie },
    body: form,
  });
  expect(res.status).toBe(201);
  const { document } = (await res.json()) as {
    document: { id: string; fileKey: string };
  };
  return document;
}

async function edit(id: string, text: string): Promise<Response> {
  return req(`/api/documents/${id}/text`, {
    method: "PUT",
    body: JSON.stringify({ text }),
  });
}

interface VersionRow {
  id: string;
  sizeBytes: number | null;
  replacedBy: string | null;
  replacedByName: string | null;
  replacedAt: string;
}

async function versionsOf(id: string): Promise<VersionRow[]> {
  const res = await req(`/api/documents/${id}/versions`);
  expect(res.status).toBe(200);
  return ((await res.json()) as { versions: VersionRow[] }).versions;
}

interface TrashRow {
  id: string;
  name: string;
  deletedAt: string;
  deletedByName: string | null;
}

async function trashListing(): Promise<TrashRow[]> {
  const res = await req("/api/documents/trash");
  expect(res.status).toBe(200);
  return ((await res.json()) as { trash: TrashRow[] }).trash;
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
    name: "Vera Owner",
  });
  const set = signUp.headers.get("set-cookie");
  if (!set) throw new Error("sign-up returned no session cookie");
  cookie = set;
  headers = new Headers({ cookie, "content-type": "application/json" });

  const org = await auth.api.createOrganization({
    body: { name: `Versions ${suffix}`, slug: `versions-${suffix}` },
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
  await db
    .delete(documentVersions)
    .where(eq(documentVersions.organizationId, orgId));
  await db
    .delete(documentEvents)
    .where(eq(documentEvents.organizationId, orgId));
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

// --- versions ----------------------------------------------------------------

test("an edit keeps what it replaced, and the old bytes stay on disk", async () => {
  const doc = await upload("Terms", "the first wording");
  const saved = await edit(doc.id, "the second wording");
  expect(saved.status).toBe(200);

  const versions = await versionsOf(doc.id);
  expect(versions.length).toBe(1);
  expect(versions[0]?.replacedByName).toBe("Vera Owner");

  // The superseded bytes are still readable where the version row points.
  const [row] = await db
    .select()
    .from(documentVersions)
    .where(eq(documentVersions.documentId, doc.id));
  const path = pathFor(row?.fileKey ?? "");
  expect(path).not.toBeNull();
  expect(await Bun.file(path as string).text()).toBe("the first wording");
});

test("a version restores, and the replaced text becomes a version itself", async () => {
  const doc = await upload("Quote", "what we quoted in March");
  await edit(doc.id, "what it says now");

  const [before] = await versionsOf(doc.id);
  const res = await req(
    `/api/documents/${doc.id}/versions/${before?.id}/restore`,
    { method: "POST" },
  );
  expect(res.status).toBe(200);

  const text = (await (await req(`/api/documents/${doc.id}/text`)).json()) as {
    text: string;
  };
  expect(text.text).toBe("what we quoted in March");

  // Nothing was lost in the swap: today's wording is now the version.
  const after = await versionsOf(doc.id);
  expect(after.length).toBe(1);
  const [swapped] = await db
    .select()
    .from(documentVersions)
    .where(eq(documentVersions.documentId, doc.id));
  expect(await Bun.file(pathFor(swapped?.fileKey ?? "") as string).text()).toBe(
    "what it says now",
  );

  // And the restore is in the activity log.
  const feed = (await (
    await req(`/api/documents/activity?documentId=${doc.id}`)
  ).json()) as { activity: { action: string }[] };
  expect(feed.activity.some((e) => e.action === "version.restored")).toBe(true);
});

test("retention keeps the configured number of versions and frees the rest", async () => {
  process.env.SENTRELLO_STORAGE_KEEP_VERSIONS = "2";
  try {
    const doc = await upload("Churned", "v1");
    for (const text of ["v2", "v3", "v4", "v5"]) {
      expect((await edit(doc.id, text)).status).toBe(200);
    }
    expect((await versionsOf(doc.id)).length).toBe(4);

    const keys = (
      await db
        .select()
        .from(documentVersions)
        .where(eq(documentVersions.documentId, doc.id))
    ).map((v) => v.fileKey);

    await pruneVersions();

    const left = await versionsOf(doc.id);
    expect(left.length).toBe(2);

    // The pruned rows' bytes are actually gone — retention that keeps the
    // rows out of sight but the bytes on disk frees nothing.
    const kept = (
      await db
        .select()
        .from(documentVersions)
        .where(eq(documentVersions.documentId, doc.id))
    ).map((v) => v.fileKey);
    for (const key of keys) {
      const path = pathFor(key) as string;
      expect(await Bun.file(path).exists()).toBe(kept.includes(key));
    }
  } finally {
    process.env.SENTRELLO_STORAGE_KEEP_VERSIONS = "";
  }
});

test("a version older than the window is pruned regardless of count", async () => {
  const doc = await upload("Ancient", "current");
  await edit(doc.id, "still current");

  // Age the one version far past the default year.
  await db
    .update(documentVersions)
    .set({ replacedAt: new Date("2020-01-01") })
    .where(eq(documentVersions.documentId, doc.id));

  await pruneVersions();
  expect((await versionsOf(doc.id)).length).toBe(0);
});

// --- trash -------------------------------------------------------------------

test("a deleted file lands in the trash, out of every listing but not gone", async () => {
  const doc = await upload("Old lease", "the lease");
  const res = await req(`/api/documents/${doc.id}`, { method: "DELETE" });
  expect(res.status).toBe(200);

  // Out of the listing and out of reach…
  const listing = (await (await req("/api/documents")).json()) as {
    documents: { id: string }[];
  };
  expect(listing.documents.some((d) => d.id === doc.id)).toBe(false);
  expect((await req(`/api/documents/${doc.id}/file`)).status).toBe(404);

  // …but in the trash, with its bytes still on disk.
  const trash = await trashListing();
  expect(trash.some((d) => d.id === doc.id)).toBe(true);
  expect(await Bun.file(pathFor(doc.fileKey) as string).exists()).toBe(true);
});

/**
 * The question the trash screen exists to answer.
 *
 * Several people share one store, and "who put this in the trash" is the first
 * thing anybody asks about a file that has gone. Every delete has written
 * `deletedBy` since the column existed and nothing ever read it — not the
 * route, not the screen — so the answer was in the table and out of reach.
 *
 * Both halves are asserted, because either one alone leaves the column inert:
 * the route has to answer a name rather than an id, and the screen has to put
 * it in a column.
 */
test("the trash says who deleted each file, by name and not by id", async () => {
  const doc = await upload("Signed off", "who binned this");
  expect(
    (await req(`/api/documents/${doc.id}`, { method: "DELETE" })).status,
  ).toBe(200);

  const row = (await trashListing()).find((d) => d.id === doc.id);
  expect(row?.deletedByName).toBe("Vera Owner");

  // And an id is never what reaches the screen.
  const [stored] = await db
    .select({ deletedBy: documents.deletedBy })
    .from(documents)
    .where(eq(documents.id, doc.id));
  expect(stored?.deletedBy).toBeTruthy();
  expect(row?.deletedByName).not.toBe(stored?.deletedBy);

  const screen = await Bun.file(
    `${import.meta.dir}/../ui/src/index.tsx`,
  ).text();
  expect(screen).toContain('"Deleted", "By"');
  expect(screen).toContain('{d.deletedByName ?? "\u2014"}');
});

test("restoring brings the file back, readable as it was", async () => {
  const doc = await upload("Wrong bin", "not rubbish after all");
  await req(`/api/documents/${doc.id}`, { method: "DELETE" });

  const res = await req(`/api/documents/${doc.id}/restore`, {
    method: "POST",
  });
  expect(res.status).toBe(200);

  expect((await trashListing()).some((d) => d.id === doc.id)).toBe(false);
  const back = await req(`/api/documents/${doc.id}/file`);
  expect(back.status).toBe(200);
  expect(await back.text()).toBe("not rubbish after all");

  // Both steps are in the activity log.
  const feed = (await (
    await req(`/api/documents/activity?documentId=${doc.id}`)
  ).json()) as { activity: { action: string }[] };
  expect(feed.activity.some((e) => e.action === "deleted")).toBe(true);
  expect(feed.activity.some((e) => e.action === "restored")).toBe(true);
});

test("a purge frees the space — the row, the bytes and the versions", async () => {
  const doc = await upload("Gone for good", "big and old");
  await edit(doc.id, "bigger and newer");
  const versionKeys = (
    await db
      .select()
      .from(documentVersions)
      .where(eq(documentVersions.documentId, doc.id))
  ).map((v) => v.fileKey);
  const [current] = await db
    .select()
    .from(documents)
    .where(eq(documents.id, doc.id));

  await req(`/api/documents/${doc.id}`, { method: "DELETE" });
  const res = await req(`/api/documents/${doc.id}/purge`, {
    method: "DELETE",
  });
  expect(res.status).toBe(200);

  for (const key of [current?.fileKey ?? "", ...versionKeys]) {
    expect(await Bun.file(pathFor(key) as string).exists()).toBe(false);
  }
  const rows = await db
    .select()
    .from(documents)
    .where(eq(documents.id, doc.id));
  expect(rows).toEqual([]);
  expect(
    await db
      .select()
      .from(documentVersions)
      .where(eq(documentVersions.documentId, doc.id)),
  ).toEqual([]);
});

test("emptying the trash purges everything in it, and only what is in it", async () => {
  const kept = await upload("Still wanted");
  const one = await upload("First out");
  const two = await upload("Second out");
  await req(`/api/documents/${one.id}`, { method: "DELETE" });
  await req(`/api/documents/${two.id}`, { method: "DELETE" });

  const res = await req("/api/documents/trash", { method: "DELETE" });
  expect(res.status).toBe(200);

  expect(await trashListing()).toEqual([]);
  expect(await Bun.file(pathFor(one.fileKey) as string).exists()).toBe(false);
  expect(await Bun.file(pathFor(two.fileKey) as string).exists()).toBe(false);
  // The live file was never touched.
  expect((await req(`/api/documents/${kept.id}/file`)).status).toBe(200);
});

test("trash past its window is purged by retention", async () => {
  const doc = await upload("Forgotten", "long forgotten");
  await req(`/api/documents/${doc.id}`, { method: "DELETE" });

  // Age the deletion past the default thirty days.
  await db
    .update(documents)
    .set({ deletedAt: new Date(Date.now() - 40 * 86_400_000) })
    .where(eq(documents.id, doc.id));

  await pruneTrash();

  expect((await trashListing()).some((d) => d.id === doc.id)).toBe(false);
  expect(await Bun.file(pathFor(doc.fileKey) as string).exists()).toBe(false);
});

/**
 * The nightly job itself, which is what actually runs.
 *
 * Both halves are proved above and the wrapper that calls them was not — it is
 * one of twenty-eight registered jobs across the three repositories and, until
 * now, the only one no test mentioned. A wrapper is exactly where a half goes
 * missing: `runRetention` returning `{versions, trashed}` with one of them
 * quietly always zero looks like a quiet night rather than a bug.
 */
test("the nightly sweep does both halves, and says how much of each", async () => {
  process.env.SENTRELLO_STORAGE_KEEP_VERSIONS = "1";
  try {
    const churned = await upload("Swept versions", "v1");
    for (const text of ["v2", "v3"]) {
      expect((await edit(churned.id, text)).status).toBe(200);
    }

    const binned = await upload("Swept trash", "gone");
    await req(`/api/documents/${binned.id}`, { method: "DELETE" });
    await db
      .update(documents)
      .set({ deletedAt: new Date(Date.now() - 40 * 86_400_000) })
      .where(eq(documents.id, binned.id));

    const swept = await runRetention();
    expect(swept.versions).toBeGreaterThan(0);
    expect(swept.trashed).toBeGreaterThan(0);

    expect((await trashListing()).some((d) => d.id === binned.id)).toBe(false);
    expect((await versionsOf(churned.id)).length).toBe(1);
  } finally {
    process.env.SENTRELLO_STORAGE_KEEP_VERSIONS = "";
  }
});

// --- the disk-full guard, and the way out ------------------------------------

test("on a full disk deleting, restoring and purging all still work; edits do not", async () => {
  const doc = await upload("Through the drought", "kept text");
  const trapped = await upload("To be freed");

  const diskAt = (usedPercent: number) => async () => {
    const free = Math.round(1000 - usedPercent * 10);
    return { blocks: 1000, bfree: free, bavail: free };
  };
  fakeDiskForTest(diskAt(95));
  try {
    // An edit writes new bytes and now keeps the old ones — on a full disk
    // it is refused the same way an upload is.
    expect((await edit(doc.id, "new text")).status).toBe(507);

    // But every way of freeing space answers: trash, restore, purge.
    expect(
      (await req(`/api/documents/${trapped.id}`, { method: "DELETE" })).status,
    ).toBe(200);
    expect(
      (await req(`/api/documents/${trapped.id}/restore`, { method: "POST" }))
        .status,
    ).toBe(200);
    expect(
      (await req(`/api/documents/${trapped.id}`, { method: "DELETE" })).status,
    ).toBe(200);
    expect(
      (await req(`/api/documents/${trapped.id}/purge`, { method: "DELETE" }))
        .status,
    ).toBe(200);
  } finally {
    fakeDiskForTest(null);
  }
});

// --- boundaries --------------------------------------------------------------

test("another organization's trash is not ours to see or restore", async () => {
  const [theirs] = await db
    .insert(documents)
    .values({
      organizationId: OTHER_ORG,
      name: "Their secret",
      fileKey: `documents/${OTHER_ORG}/secret.txt`,
      deletedAt: new Date(),
    })
    .returning();

  expect((await trashListing()).some((d) => d.id === theirs?.id)).toBe(false);
  expect(
    (await req(`/api/documents/${theirs?.id}/restore`, { method: "POST" }))
      .status,
  ).toBe(404);

  await db.delete(documents).where(eq(documents.id, theirs?.id ?? ""));
});

test("without the licence none of it exists", async () => {
  const dark = registerForTest(documentsModule, undefined, () => false);
  for (const [path, method] of [
    ["/api/documents/trash", "GET"],
    ["/api/documents/trash", "DELETE"],
    [`/api/documents/${crypto.randomUUID()}/restore`, "POST"],
    [`/api/documents/${crypto.randomUUID()}/purge`, "DELETE"],
    [`/api/documents/${crypto.randomUUID()}/versions`, "GET"],
  ] as const) {
    const res = await dark.request(`http://localhost${path}`, {
      method,
      headers,
    });
    expect(res.status).toBe(404);
  }
});

/**
 * A file that is not text can have a second version.
 *
 * Versioning was real and reachable by exactly one path: the text editor.
 * Save a note twice and the first save was kept; replace a contract, a scan
 * or a spreadsheet and there was no way to do it at all — the only upload
 * route creates a document, so the new copy arrived as a second file beside
 * the old one with the same name and no connection to it. A store that keeps
 * the history of a note and not of a signed PDF has it exactly backwards.
 *
 * Found 2026-09-28.
 */
async function replace(
  id: string,
  bytes: string,
  name = "contract.pdf",
  type = "application/pdf",
): Promise<Response> {
  const form = new FormData();
  form.set("file", new File([bytes], name, { type }));
  return app.request(`http://localhost/api/documents/${id}/content`, {
    method: "POST",
    headers: { cookie },
    body: form,
  });
}

test("a PDF replaced in place keeps the copy it replaced", async () => {
  const form = new FormData();
  form.set(
    "file",
    new File(["v1 bytes"], "contract.pdf", {
      type: "application/pdf",
    }),
  );
  form.set("name", "Contract");
  const made = await app.request("http://localhost/api/documents", {
    method: "POST",
    headers: { cookie },
    body: form,
  });
  expect(made.status).toBe(201);
  const { document } = (await made.json()) as {
    document: { id: string; fileKey: string; sizeBytes: number };
  };

  const replaced = await replace(document.id, "v2 bytes, rather longer");
  expect(replaced.status).toBe(200);

  // The name is untouched. What was replaced is the contents of a file
  // somebody has already filed, shared and linked to.
  const [row] = await db
    .select()
    .from(documents)
    .where(eq(documents.id, document.id));
  expect(row?.name).toBe("Contract");
  expect(row?.fileKey).not.toBe(document.fileKey);
  expect(row?.sizeBytes).toBe("v2 bytes, rather longer".length);

  // And the old bytes are a version, with the old key, still on the disk.
  const history = await db
    .select()
    .from(documentVersions)
    .where(eq(documentVersions.documentId, document.id));
  expect(history).toHaveLength(1);
  expect(history[0]?.fileKey).toBe(document.fileKey);
  const kept = pathFor(history[0]?.fileKey ?? "");
  expect(kept).not.toBeNull();
  expect(await Bun.file(kept ?? "").exists()).toBe(true);

  // Which the history route offers, so the panel has something to draw.
  const listed = await req(`/api/documents/${document.id}/versions`);
  expect(listed.status).toBe(200);
  expect(
    ((await listed.json()) as { versions: unknown[] }).versions,
  ).toHaveLength(1);

  // Restoring swaps them back, exactly as it does for a note.
  const back = await req(
    `/api/documents/${document.id}/versions/${history[0]?.id}/restore`,
    { method: "POST" },
  );
  expect(back.status).toBe(200);
  const [after] = await db
    .select()
    .from(documents)
    .where(eq(documents.id, document.id));
  expect(after?.fileKey).toBe(document.fileKey);
});

test("replacing a file somebody else is holding is refused", async () => {
  const doc = await upload("held");
  // Locked by another member, which is the one thing that stops a save.
  await db
    .update(documents)
    .set({ lockedBy: "somebody-else" })
    .where(eq(documents.id, doc.id));

  const refused = await replace(doc.id, "sneaked in");
  expect(refused.status).toBe(423);

  // And nothing was written: a refused replacement is not a version.
  const history = await db
    .select()
    .from(documentVersions)
    .where(eq(documentVersions.documentId, doc.id));
  expect(history).toHaveLength(0);

  await db
    .update(documents)
    .set({ lockedBy: null })
    .where(eq(documents.id, doc.id));
});
