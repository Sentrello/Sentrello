import { afterAll, beforeAll, expect, test } from "bun:test";
import { auth } from "@sentrello/auth";
import { signUpAsOwner } from "@sentrello/auth/testing";
import { db, eq, schema, sql } from "@sentrello/db";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import { dropOrganization, makeOrganization } from "@sentrello/db/testing";
import { registerForTest, resetRateLimits } from "@sentrello/module-sdk";
import { fakeDiskForTest } from "./disk";
import documentsModule, { withStoredBytes } from "./index";
import { documentFolders, documentShares, documents } from "./schema";
import { hashToken, newToken } from "./shares";
import { pathFor, store } from "./storage";

/**
 * The file-store half of the module: folders, moving, copying, previewing,
 * editing in place, archives and shared links.
 *
 * Against a real database and a real disk. Every failure this module can have
 * that matters — a file that lands outside the directory, a share that
 * outlives its document, an archive that will not open — is a failure of the
 * pieces meeting, and none of them show up against a stand-in.
 */

const suffix = crypto.randomUUID().slice(0, 8);
// Was the literal "some-other-org", shared with six other suites. Nothing
// owned it, so nothing minded; with a foreign key behind the column it is a
// row several files would create and delete underneath each other.
const OTHER_ORG = `other-org-${suffix}`;
const email = `store-${suffix}@example.test`;
const filesDir = `/tmp/sentrello-store-test-${suffix}`;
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
    body: { name: `Store ${suffix}`, slug: `store-${suffix}` },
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
    .delete(documentShares)
    .where(eq(documentShares.organizationId, orgId));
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

async function folder(name: string, parentId?: string): Promise<string> {
  const res = await app.request("http://localhost/api/documents/folders", {
    method: "POST",
    headers,
    body: JSON.stringify({ name, parentId }),
  });
  const body = (await res.json()) as { folder?: { id: string } };
  if (!body.folder) throw new Error(`could not make folder ${name}`);
  return body.folder.id;
}

async function upload(
  name: string,
  {
    folderId,
    body = "a certificate",
    type = "application/pdf",
    fileName = "scan.pdf",
  }: {
    folderId?: string;
    body?: string | Uint8Array<ArrayBuffer>;
    type?: string;
    fileName?: string;
  } = {},
): Promise<{ id: string; fileKey: string }> {
  const form = new FormData();
  form.set("file", new File([body], fileName, { type }));
  form.set("name", name);
  if (folderId) form.set("folderId", folderId);

  const res = await app.request("http://localhost/api/documents", {
    method: "POST",
    headers: { cookie },
    body: form,
  });
  const created = (await res.json()) as {
    document?: { id: string; fileKey: string };
  };
  if (!created.document) throw new Error(`upload of ${name} failed`);
  return created.document;
}

test("folders nest, and the same name twice in one place is refused", async () => {
  const admin = await folder("Admin");
  await folder("Certificates", admin);

  const clash = await app.request("http://localhost/api/documents/folders", {
    method: "POST",
    headers,
    body: JSON.stringify({ name: "Admin" }),
  });
  expect(clash.status).toBe(409);

  // The same name is fine somewhere else — that is what a folder is for.
  const nested = await app.request("http://localhost/api/documents/folders", {
    method: "POST",
    headers,
    body: JSON.stringify({ name: "Admin", parentId: admin }),
  });
  expect(nested.status).toBe(201);

  const tree = (await (
    await app.request("http://localhost/api/documents/folders", { headers })
  ).json()) as {
    folders: { name: string; children: { name: string }[] }[];
  };
  const top = tree.folders.find((f) => f.name === "Admin");
  expect(top?.children.map((c) => c.name)).toEqual(["Admin", "Certificates"]);
});

test("a folder cannot be moved inside its own child", async () => {
  const outer = await folder("Outer");
  const inner = await folder("Inner", outer);

  const res = await app.request(
    `http://localhost/api/documents/folders/${outer}`,
    { method: "PATCH", headers, body: JSON.stringify({ parentId: inner }) },
  );
  expect(res.status).toBe(400);
  // The tree survives: a ring here would take the folder and everything in it
  // out of every listing at once.
  const tree = (await (
    await app.request("http://localhost/api/documents/folders", { headers })
  ).json()) as { folders: { name: string }[] };
  expect(tree.folders.some((f) => f.name === "Outer")).toBe(true);
});

test("a folder holding documents is not deleted by accident", async () => {
  const jobs = await folder("Jobs");
  await upload("Quote", { folderId: jobs });

  const refused = await app.request(
    `http://localhost/api/documents/folders/${jobs}`,
    { method: "DELETE", headers },
  );
  expect(refused.status).toBe(409);
  expect((await refused.json()) as { documents: number }).toMatchObject({
    documents: 1,
  });

  const done = await app.request(
    `http://localhost/api/documents/folders/${jobs}?recursive=true`,
    { method: "DELETE", headers },
  );
  expect(done.status).toBe(200);
});

test("listing shows one folder's contents, and search looks everywhere", async () => {
  const site = await folder("Site");
  const deep = await folder("Deep", site);
  await upload("Method statement", { folderId: site });
  await upload("Risk assessment", { folderId: deep });

  const inSite = (await (
    await app.request(`http://localhost/api/documents?folderId=${site}`, {
      headers,
    })
  ).json()) as {
    documents: { name: string }[];
    folders: { name: string }[];
    breadcrumb: { name: string }[];
  };
  // What is *in* this folder, not what is under it: a listing that showed
  // descendants would show the same document at every level above it.
  expect(inSite.documents.map((d) => d.name)).toEqual(["Method statement"]);
  expect(inSite.folders.map((f) => f.name)).toEqual(["Deep"]);
  expect(inSite.breadcrumb.map((f) => f.name)).toEqual(["Site"]);

  const found = (await (
    await app.request("http://localhost/api/documents?q=risk", { headers })
  ).json()) as { documents: { name: string }[] };
  expect(found.documents.map((d) => d.name)).toEqual(["Risk assessment"]);
});

test("a document moves between folders and can be copied", async () => {
  const from = await folder("From");
  const to = await folder("To");
  const doc = await upload("Insurance", { folderId: from });

  const moved = await app.request(`http://localhost/api/documents/${doc.id}`, {
    method: "PATCH",
    headers,
    body: JSON.stringify({ folderId: to }),
  });
  expect(moved.status).toBe(200);

  const copied = await app.request(
    `http://localhost/api/documents/${doc.id}/copy`,
    { method: "POST", headers, body: JSON.stringify({ folderId: from }) },
  );
  expect(copied.status).toBe(201);
  const { document: copy } = (await copied.json()) as {
    document: { id: string; fileKey: string; name: string };
  };

  // Its own bytes, not a second row pointing at the first one's file:
  // otherwise deleting either copy takes the other one's contents with it.
  expect(copy.fileKey).not.toBe(doc.fileKey);
  expect(copy.name).toBe("Insurance (copy)");

  await app.request(`http://localhost/api/documents/${doc.id}`, {
    method: "DELETE",
    headers,
  });
  const stillThere = await app.request(
    `http://localhost/api/documents/${copy.id}/file`,
    { headers: new Headers({ cookie }) },
  );
  expect(stillThere.status).toBe(200);
  expect(await stillThere.text()).toBe("a certificate");
});

test("previewing is inline for a PDF and refused for anything that can script", async () => {
  const pdf = await upload("Readable", { body: "%PDF-1.4 a certificate" });
  const inline = await app.request(
    `http://localhost/api/documents/${pdf.id}/preview`,
    { headers: new Headers({ cookie }) },
  );
  expect(inline.status).toBe(200);
  expect(inline.headers.get("content-disposition")).toContain("inline");
  expect(inline.headers.get("x-content-type-options")).toBe("nosniff");
  expect(inline.headers.get("content-security-policy")).toContain("sandbox");

  // An SVG is a document that can carry a script, and a script served from
  // this origin runs against whoever is signed in.
  const svg = await upload("Logo", {
    fileName: "logo.svg",
    type: "image/svg+xml",
    body: "<svg xmlns='http://www.w3.org/2000/svg'></svg>",
  });
  const refused = await app.request(
    `http://localhost/api/documents/${svg.id}/preview`,
    { headers: new Headers({ cookie }) },
  );
  expect(refused.status).toBe(415);

  // It still downloads — refusing to render it is not refusing to keep it.
  const download = await app.request(
    `http://localhost/api/documents/${svg.id}/file`,
    { headers: new Headers({ cookie }) },
  );
  expect(download.status).toBe(200);
  expect(download.headers.get("content-disposition")).toContain("attachment");

  /*
   * And HTML, which this file's own promise named first and never refused.
   *
   * `previewable` excluded SVG by name and then fell through to `isText`, which
   * begins `type.startsWith("text/")` — so `text/html` was previewable, and
   * `application/javascript` and `application/xml` with it. The declared type is
   * the uploader's: on a public upload link a stranger chooses it.
   *
   * The sandbox header did stop the script running. A promise kept by one header
   * is a promise one edit away, and attacker-written HTML under this hostname is
   * still a convincing place to put a sign-in form.
   */
  for (const [name, file, type, body] of [
    ["Page", "page.html", "text/html", "<script>alert(1)</script>"],
    ["Script", "s.js", "application/javascript", "alert(1)"],
    ["Feed", "feed.xml", "application/xml", "<?xml version='1.0'?><x/>"],
  ] as const) {
    /*
     * The extension has to match the type, or this proves nothing.
     *
     * The first version of this uploaded every one as `.bin`, and the stored
     * `mimeType` came back `application/octet-stream` — so the 415 was
     * `previewable` refusing an unknown type and had nothing to do with HTML. It
     * passed with the fix reverted, which is the whole shape this file is full of
     * warnings about.
     */
    const risky = await upload(name, { fileName: file, type, body });
    const no = await app.request(
      `http://localhost/api/documents/${risky.id}/preview`,
      { headers: new Headers({ cookie }) },
    );
    expect(no.status, `${type} was rendered inline`).toBe(415);

    // Still downloadable, as an attachment, like the SVG.
    const got = await app.request(
      `http://localhost/api/documents/${risky.id}/file`,
      { headers: new Headers({ cookie }) },
    );
    expect(got.status).toBe(200);
    expect(got.headers.get("content-disposition")).toContain("attachment");
  }
});

/**
 * Inline on the word of the bytes, not of the uploader.
 *
 * `previewable` reads the type the multipart part declared, and the inline
 * response handed that type back. A page of HTML declared as a PDF — which is
 * all a stranger on an upload link has to type — went out inline as whatever
 * it claimed. It is shown in place only when its own first bytes say picture
 * or PDF, and as that type.
 */
test("a file is shown in place only when its own bytes are a picture or a PDF", async () => {
  const liar = await upload("Not a PDF", {
    fileName: "invoice.pdf",
    type: "application/pdf",
    body: "<html><script>alert(1)</script></html>",
  });
  const asked = await app.request(
    `http://localhost/api/documents/${liar.id}/preview`,
    { headers: new Headers({ cookie }) },
  );
  expect(asked.status).toBe(200);
  expect(asked.headers.get("content-disposition")).toStartWith("attachment");
  expect(asked.headers.get("content-type")).toBe("application/octet-stream");

  const png = await upload("A picture", {
    fileName: "shot.png",
    type: "image/png",
    body: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  });
  const shown = await app.request(
    `http://localhost/api/documents/${png.id}/preview`,
    { headers: new Headers({ cookie }) },
  );
  expect(shown.headers.get("content-disposition")).toStartWith("inline");
  expect(shown.headers.get("content-type")).toBe("image/png");
});

/**
 * Refused while it arrives.
 *
 * The size check read `file.size`, which exists only once the whole body has
 * been parsed into memory, so a body past the limit was held whole before it
 * was turned away. The limit counts the stream now and stops reading at it.
 */
test("an upload past the limit is refused before the body is read", async () => {
  const chunk = new Uint8Array(1024 * 1024);
  let sent = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (sent >= 160) return controller.close();
      sent += 1;
      controller.enqueue(chunk);
    },
  });
  const res = await app.request("http://localhost/api/documents", {
    method: "POST",
    headers: new Headers({
      cookie,
      "content-type": "multipart/form-data; boundary=x",
    }),
    body,
    duplex: "half",
  } as RequestInit);
  expect(res.status).toBe(413);
  // Stopped at the limit, not after reading everything that was offered.
  expect(sent).toBeLessThan(160);
});

test("a text file can be read and saved in place", async () => {
  const note = await upload("Notes", {
    fileName: "notes.txt",
    type: "text/plain",
    body: "first draft",
  });

  const read = (await (
    await app.request(`http://localhost/api/documents/${note.id}/text`, {
      headers,
    })
  ).json()) as { text: string };
  expect(read.text).toBe("first draft");

  const saved = await app.request(
    `http://localhost/api/documents/${note.id}/text`,
    { method: "PUT", headers, body: JSON.stringify({ text: "second draft" }) },
  );
  expect(saved.status).toBe(200);
  const { document: updated } = (await saved.json()) as {
    document: { fileKey: string; sizeBytes: number };
  };

  // New bytes under a new key: writing over the old one would change what a
  // share link points at, mid-download. The old bytes stay — they are the
  // version history now, bounded by retention rather than deleted on save.
  expect(updated.fileKey).not.toBe(note.fileKey);
  expect(await Bun.file(`${filesDir}/${note.fileKey}`).exists()).toBe(true);
  expect(updated.sizeBytes).toBe("second draft".length);

  const again = await app.request(
    `http://localhost/api/documents/${note.id}/file`,
    { headers: new Headers({ cookie }) },
  );
  expect(await again.text()).toBe("second draft");

  // A PDF is not something to edit as text.
  const pdf = await upload("Not text", {});
  const refused = await app.request(
    `http://localhost/api/documents/${pdf.id}/text`,
    { method: "PUT", headers, body: JSON.stringify({ text: "nope" }) },
  );
  expect(refused.status).toBe(415);
});

test("a folder downloads as an archive a real unzip can open", async () => {
  const box = await folder("Box");
  const inner = await folder("Inner", box);
  await upload("One", { folderId: box, body: "first", fileName: "one.txt" });
  await upload("Two", { folderId: inner, body: "second", fileName: "two.txt" });

  const res = await app.request(
    `http://localhost/api/documents/archive?folderId=${box}`,
    { headers: new Headers({ cookie }) },
  );
  expect(res.status).toBe(200);
  expect(res.headers.get("content-type")).toBe("application/zip");

  const archive = `${filesDir}/box.zip`;
  await Bun.write(archive, await res.bytes());
  const listed = await new Response(
    Bun.spawn(["unzip", "-Z1", archive]).stdout,
  ).text();
  // Paths inside are relative to the folder that was downloaded, and the
  // subfolder is a subfolder rather than a flattened name.
  expect(listed.split("\n").filter(Boolean).sort()).toEqual([
    "Inner/Two",
    "One",
  ]);

  const extracted = await new Response(
    Bun.spawn(["unzip", "-p", archive, "Inner/Two"]).stdout,
  ).text();
  expect(extracted).toBe("second");
});

test("a shared link hands the file to somebody with no account", async () => {
  const doc = await upload("For the accountant", { body: "the certificate" });

  const made = await app.request(
    `http://localhost/api/documents/${doc.id}/shares`,
    { method: "POST", headers, body: JSON.stringify({}) },
  );
  expect(made.status).toBe(201);
  const { share } = (await made.json()) as {
    share: { id: string; url: string };
  };

  // No cookie anywhere below: this is a stranger with a link.
  const page = await app.request(`http://localhost${share.url}`);
  expect(page.status).toBe(200);
  expect(await page.text()).toContain("For the accountant");

  const file = await app.request(`http://localhost${share.url}`, {
    method: "POST",
    body: new FormData(),
  });
  expect(file.status).toBe(200);
  expect(await file.text()).toBe("the certificate");

  // Revoked means revoked, immediately.
  const revoked = await app.request(
    `http://localhost/api/documents/shares/${share.id}`,
    { method: "DELETE", headers },
  );
  expect(revoked.status).toBe(200);
  expect((await app.request(`http://localhost${share.url}`)).status).toBe(404);
});

test("a password-protected link asks, and a wrong one gets nothing", async () => {
  const doc = await upload("Payroll", { body: "confidential" });
  const made = await app.request(
    `http://localhost/api/documents/${doc.id}/shares`,
    {
      method: "POST",
      headers,
      body: JSON.stringify({ password: "open sesame" }),
    },
  );
  const { share } = (await made.json()) as { share: { url: string } };

  const asked = await app.request(`http://localhost${share.url}`);
  expect(await asked.text()).toContain("password");

  const wrong = new FormData();
  wrong.set("password", "guess");
  const refused = await app.request(`http://localhost${share.url}`, {
    method: "POST",
    body: wrong,
  });
  expect(refused.status).toBe(401);
  expect(await refused.text()).not.toContain("confidential");

  const right = new FormData();
  right.set("password", "open sesame");
  const allowed = await app.request(`http://localhost${share.url}`, {
    method: "POST",
    body: right,
  });
  expect(allowed.status).toBe(200);
  expect(await allowed.text()).toBe("confidential");
});

test("an expired link is as good as no link", async () => {
  const doc = await upload("Old news", {});
  const made = await app.request(
    `http://localhost/api/documents/${doc.id}/shares`,
    {
      method: "POST",
      headers,
      body: JSON.stringify({ expiresAt: "2020-01-01T00:00:00.000Z" }),
    },
  );
  const { share } = (await made.json()) as { share: { url: string } };

  // A 404 rather than a 403: telling a stranger a link is real but stale
  // tells them the link was real.
  expect((await app.request(`http://localhost${share.url}`)).status).toBe(404);
  expect(
    (
      await app.request(`http://localhost${share.url}`, {
        method: "POST",
        body: new FormData(),
      })
    ).status,
  ).toBe(404);
});

test("a binned document's link answers like a revoked one, and comes back on restore", async () => {
  const doc = await upload("Superseded", {});
  const made = await app.request(
    `http://localhost/api/documents/${doc.id}/shares`,
    { method: "POST", headers, body: JSON.stringify({}) },
  );
  const { share } = (await made.json()) as { share: { url: string } };
  expect((await app.request(`http://localhost${share.url}`)).status).toBe(200);

  await app.request(`http://localhost/api/documents/${doc.id}`, {
    method: "DELETE",
    headers,
  });
  // A document in the trash whose link still works has not been deleted in
  // any sense the person meant. The page and the bytes both answer exactly as
  // a token nobody ever issued does.
  const unknown = await app.request(
    `http://localhost/documents/shared/${newToken()}`,
  );
  const page = await app.request(`http://localhost${share.url}`);
  expect(page.status).toBe(404);
  expect(await page.text()).toBe(await unknown.text());
  const bytes = await app.request(`http://localhost${share.url}`, {
    method: "POST",
    body: new FormData(),
  });
  expect(bytes.status).toBe(404);

  // Restoring is the undo, so the link somebody already sent works again.
  const restored = await app.request(
    `http://localhost/api/documents/${doc.id}/restore`,
    { method: "POST", headers },
  );
  expect(restored.status).toBe(200);
  expect((await app.request(`http://localhost${share.url}`)).status).toBe(200);

  // Purged, the rows go too, not merely the answer.
  await app.request(`http://localhost/api/documents/${doc.id}`, {
    method: "DELETE",
    headers,
  });
  await app.request(`http://localhost/api/documents/${doc.id}/purge`, {
    method: "DELETE",
    headers,
  });
  const left = await db
    .select()
    .from(documentShares)
    .where(eq(documentShares.documentId, doc.id));
  expect(left).toEqual([]);
});

test("another organization's document is not reachable by id", async () => {
  const [theirs] = await db
    .insert(documents)
    .values({
      organizationId: OTHER_ORG,
      name: "Not yours",
      fileKey: "documents/not-yours",
    })
    .returning();

  for (const path of ["", "/file", "/preview", "/text", "/shares"]) {
    const res = await app.request(
      `http://localhost/api/documents/${theirs?.id}${path}`,
      { headers },
    );
    expect(res.status).toBe(404);
  }

  await db.delete(documents).where(eq(documents.id, theirs?.id ?? ""));
});

// --- the security review's five ---------------------------------------------

test("the database keeps the token's hash, and the link resolves through it", async () => {
  const doc = await upload("Hashed", { body: "hashed token" });
  const made = await app.request(
    `http://localhost/api/documents/${doc.id}/shares`,
    { method: "POST", headers, body: JSON.stringify({}) },
  );
  const { share } = (await made.json()) as { share: { url: string } };
  const token = share.url.split("/").pop() as string;

  // The row is found by the hash, and holds nothing that opens the link.
  const [row] = await db
    .select()
    .from(documentShares)
    .where(eq(documentShares.tokenHash, hashToken(token)));
  expect(row).toBeDefined();
  expect(row?.tokenHash).toMatch(/^[0-9a-f]{64}$/);
  expect(row?.tokenHash).not.toBe(token);
  expect(Object.keys(row ?? {})).not.toContain("token");

  // And the visitor's experience is unchanged.
  expect((await app.request(`http://localhost${share.url}`)).status).toBe(200);
});

test("a link issued before hashing survives the migration", async () => {
  // The migration hashes existing plaintext tokens with Postgres's sha256.
  // A row hashed exactly that way must resolve for the original link, or
  // every link already in somebody's inbox died the day we migrated.
  const doc = await upload("Migrated", { body: "an old link" });
  const token = newToken();
  const rows = await db.execute<{ h: string }>(
    sql`select encode(sha256(convert_to(${token}, 'UTF8')), 'hex') as h`,
  );
  const migrated = rows[0]?.h as string;
  expect(migrated).toBe(hashToken(token));

  await db.insert(documentShares).values({
    organizationId: orgId,
    documentId: doc.id,
    tokenHash: migrated,
  });
  const res = await app.request(`http://localhost/documents/shared/${token}`, {
    method: "POST",
    body: new FormData(),
  });
  expect(res.status).toBe(200);
  expect(await res.text()).toBe("an old link");
});

test("wrong passwords are throttled long before the hash is the cost", async () => {
  resetRateLimits();
  try {
    const doc = await upload("Guarded", { body: "not for guessing" });
    const made = await app.request(
      `http://localhost/api/documents/${doc.id}/shares`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({ password: "correct horse" }),
      },
    );
    const { share } = (await made.json()) as { share: { url: string } };

    let refused = 0;
    let throttled: Response | null = null;
    for (let i = 0; i < 12; i += 1) {
      const wrong = new FormData();
      wrong.set("password", `guess ${i}`);
      const res = await app.request(`http://localhost${share.url}`, {
        method: "POST",
        body: wrong,
      });
      if (res.status === 401) refused += 1;
      if (res.status === 429) {
        throttled = res;
        break;
      }
    }
    // Ten guesses got an answer; the eleventh got a door.
    expect(refused).toBe(10);
    expect(throttled).not.toBeNull();
    expect(Number(throttled?.headers.get("retry-after"))).toBeGreaterThan(0);

    // The throttle answers before the password is even looked at: the right
    // password is told to wait too, rather than proving the limit skippable.
    const right = new FormData();
    right.set("password", "correct horse");
    const still = await app.request(`http://localhost${share.url}`, {
      method: "POST",
      body: right,
    });
    expect(still.status).toBe(429);
  } finally {
    resetRateLimits();
  }
});

test("a file's key names the organization that owns it", async () => {
  const doc = await upload("Keyed to us");
  expect(doc.fileKey.startsWith(`documents/${orgId}/`)).toBe(true);
});

test("a key from before the org prefix still serves, a mismatched one never", async () => {
  // Rows written before keys carried an organization keep working untouched.
  const legacyKey = `documents/legacy-${suffix}.txt`;
  await Bun.write(`${filesDir}/${legacyKey}`, "from before the prefix");
  const [legacy] = await db
    .insert(documents)
    .values({
      organizationId: orgId,
      name: "Legacy",
      fileKey: legacyKey,
      mimeType: "text/plain",
    })
    .returning();
  const ok = await app.request(
    `http://localhost/api/documents/${legacy?.id}/file`,
    { headers },
  );
  expect(ok.status).toBe(200);
  expect(await ok.text()).toBe("from before the prefix");

  // A row whose key names some other organization is refused even though the
  // row itself passed the query's org filter — the path is the second lock.
  const strayKey = `documents/some-other-org/stray-${suffix}.txt`;
  await Bun.write(`${filesDir}/${strayKey}`, "not this organization's bytes");
  const [stray] = await db
    .insert(documents)
    .values({
      organizationId: orgId,
      name: "Stray",
      fileKey: strayKey,
      mimeType: "text/plain",
    })
    .returning();
  const refused = await app.request(
    `http://localhost/api/documents/${stray?.id}/file`,
    { headers },
  );
  expect(refused.status).toBe(404);
});

test("an archive past the limit is refused with a reason, not attempted", async () => {
  const big = await folder("Too big");
  await upload("First", { folderId: big, body: "well over ten bytes" });
  await upload("Second", { folderId: big, body: "and then some more" });

  process.env.SENTRELLO_MAX_ARCHIVE_BYTES = "10";
  try {
    const res = await app.request(
      `http://localhost/api/documents/archive?folderId=${big}`,
      { headers },
    );
    expect(res.status).toBe(413);
    const body = (await res.json()) as { error: string };
    expect(body.error).toContain("archive");
  } finally {
    process.env.SENTRELLO_MAX_ARCHIVE_BYTES = "";
  }

  // With the limit back to normal the same folder downloads fine.
  const again = await app.request(
    `http://localhost/api/documents/archive?folderId=${big}`,
    { headers },
  );
  expect(again.status).toBe(200);
});

test("a search for % or _ means the characters, not any-string", async () => {
  await upload("100% cotton");
  await upload("fully cotton");
  await upload("a_b");
  await upload("acb");

  const percent = (await (
    await app.request(
      `http://localhost/api/documents?q=${encodeURIComponent("100%")}`,
      { headers },
    )
  ).json()) as { documents: { name: string }[] };
  expect(percent.documents.map((d) => d.name)).toEqual(["100% cotton"]);

  const underscore = (await (
    await app.request(
      `http://localhost/api/documents?q=${encodeURIComponent("a_b")}`,
      { headers },
    )
  ).json()) as { documents: { name: string }[] };
  expect(underscore.documents.map((d) => d.name)).toEqual(["a_b"]);
});

test("a name a header would refuse still downloads, with the name intact", async () => {
  const doc = await upload('Q3 "final"\nreçu.pdf');
  const res = await app.request(
    `http://localhost/api/documents/${doc.id}/file`,
    { headers },
  );
  expect(res.status).toBe(200);
  const disposition = res.headers.get("content-disposition") ?? "";
  // Printable ASCII for every client, the real name for the ones that ask.
  expect(disposition).toContain('filename="Q3 final re u.pdf"');
  expect(disposition).toContain(
    "filename*=UTF-8''Q3%20%22final%22%20re%C3%A7u.pdf",
  );
});

// --- the disk-space guard ---------------------------------------------------

/** A filesystem made to order — filling a real disk would be the bug itself. */
const diskAt = (usedPercent: number) => async () => {
  const free = Math.round(1000 - usedPercent * 10);
  return { blocks: 1000, bfree: free, bavail: free };
};

async function rawUpload(name: string): Promise<Response> {
  const form = new FormData();
  form.set(
    "file",
    new File(["a certificate"], "scan.pdf", { type: "application/pdf" }),
  );
  form.set("name", name);
  return app.request("http://localhost/api/documents", {
    method: "POST",
    headers: { cookie },
    body: form,
  });
}

test("a full disk stops uploads, and every way out stays open", async () => {
  // While the disk is healthy: a document, and a link to it in a stranger's
  // hands. The guard must never take either away.
  const doc = await upload("Kept through the drought");
  const shared = await app.request(
    `http://localhost/api/documents/${doc.id}/shares`,
    { method: "POST", headers, body: JSON.stringify({}) },
  );
  const { share } = (await shared.json()) as { share: { url: string } };

  fakeDiskForTest(diskAt(92));
  try {
    // The upload is refused with the problem and the way out, not a mystery.
    const refused = await rawUpload("One too many");
    expect(refused.status).toBe(507);
    const why = ((await refused.json()) as { error: string }).error;
    expect(why).toContain("92% full");
    expect(why).toContain("delete");

    // A copy is new bytes on the same disk, so it is refused the same way.
    const copied = await app.request(
      `http://localhost/api/documents/${doc.id}/copy`,
      { method: "POST", headers, body: JSON.stringify({}) },
    );
    expect(copied.status).toBe(507);

    // Browsing says so before anybody hits the wall.
    const listing = (await (
      await app.request("http://localhost/api/documents", { headers })
    ).json()) as { disk: { state: string } | null };
    expect(listing.disk?.state).toBe("full");

    // Downloading still works: full is not gone.
    const download = await app.request(
      `http://localhost/api/documents/${doc.id}/file`,
      { headers },
    );
    expect(download.status).toBe(200);

    // The shared link still hands over the file.
    const outside = await app.request(`http://localhost${share.url}`, {
      method: "POST",
      body: new FormData(),
    });
    expect(outside.status).toBe(200);

    // And deleting — the thing that fixes a full disk — works to the last.
    const gone = await app.request(`http://localhost/api/documents/${doc.id}`, {
      method: "DELETE",
      headers,
    });
    expect(gone.status).toBe(200);
  } finally {
    fakeDiskForTest(null);
  }
});

test("the threshold is the operator's, and warning comes before refusal", async () => {
  fakeDiskForTest(diskAt(91));
  process.env.SENTRELLO_STORAGE_FULL_PERCENT = "95";
  try {
    // 91% is over the default line but under the operator's: still working,
    // and already warning — the state shows up while there is room to act.
    const listing = (await (
      await app.request("http://localhost/api/documents", { headers })
    ).json()) as { disk: { state: string; fullAtPercent: number } | null };
    expect(listing.disk?.state).toBe("nearly-full");
    expect(listing.disk?.fullAtPercent).toBe(95);

    const allowed = await rawUpload("Room to spare");
    expect(allowed.status).toBe(201);

    // Past the operator's own line, the refusal stands.
    fakeDiskForTest(diskAt(96));
    const refused = await rawUpload("Over the line");
    expect(refused.status).toBe(507);
  } finally {
    fakeDiskForTest(null);
    process.env.SENTRELLO_STORAGE_FULL_PERCENT = "";
  }
});

test("an upload below the threshold is none the wiser", async () => {
  fakeDiskForTest(diskAt(50));
  try {
    const res = await rawUpload("Plenty of room");
    expect(res.status).toBe(201);
  } finally {
    fakeDiskForTest(null);
  }
});

/**
 * A download does not hand the uploader's content type back.
 *
 * `mimeType` is whatever the multipart part declared, and on a public upload link
 * that is whatever a stranger declared. Echoing it on an attachment gives a
 * browser a reason to treat somebody else's bytes as something; a file going to
 * disk needs no type at all. The SDK's own `attachmentHeaders` has forced
 * `application/octet-stream` since it was written, and this store did not.
 */
test("an attachment is octet-stream whatever the uploader called it", async () => {
  const claimed = await upload("Claimed", {
    fileName: "notes.html",
    type: "text/html",
    body: "<b>hello</b>",
  });

  const download = await app.request(
    `http://localhost/api/documents/${claimed.id}/file`,
    { headers: new Headers({ cookie }) },
  );
  expect(download.status).toBe(200);
  expect(download.headers.get("content-disposition")).toContain("attachment");
  expect(download.headers.get("content-type")).toBe("application/octet-stream");
  expect(download.headers.get("x-content-type-options")).toBe("nosniff");
});

/** And the file on disk is the owner's alone. */
test("a stored document is not world-readable", async () => {
  const kept = await upload("Private");
  const [row] = await db
    .select({ fileKey: documents.fileKey })
    .from(documents)
    .where(eq(documents.id, kept.id));
  const onDisk = pathFor(row?.fileKey ?? "");
  expect(onDisk, "no path for the stored file").toBeTruthy();
  const { statSync } = await import("node:fs");
  const mode = statSync(onDisk as string).mode & 0o777;
  expect(
    mode.toString(8),
    "a customer's documents are readable by anything else on the machine",
  ).toBe("600");
});

/**
 * A name is cut to the length a name may be.
 *
 * The reported reason for this was that an over-long name breaks its own download
 * for ever: it reaches a `Content-Disposition` header, and a header the runtime
 * refuses is a 500 for that document, permanently, because the name is stored.
 * **That part did not reproduce** — Bun served a 5,000-character disposition
 * without complaining, and a test written around the 500 passed with the bound
 * taken out, which is no test at all.
 *
 * The bound stays, for the reasons that do hold: folders have been cut to 120
 * since they were written, a proxy in front of an instance may have its own header
 * limit, and a name a stranger supplies through an upload link should not be
 * unbounded in a column. So this asserts the bound rather than a failure it does
 * not cause.
 */
test("a name is cut to the length a name may be", async () => {
  const long = "x".repeat(5_000);
  const made = await upload(long);

  const [row] = await db
    .select({ name: documents.name })
    .from(documents)
    .where(eq(documents.id, made.id));
  expect(row?.name.length).toBeLessThanOrEqual(120);

  // And a rename cannot put a longer one back.
  const renamed = await app.request(
    `http://localhost/api/documents/${made.id}`,
    {
      method: "PATCH",
      headers: new Headers({ cookie, "content-type": "application/json" }),
      body: JSON.stringify({ name: long }),
    },
  );
  expect(renamed.status).toBeLessThan(300);
  const [after] = await db
    .select({ name: documents.name })
    .from(documents)
    .where(eq(documents.id, made.id));
  expect(after?.name.length).toBeLessThanOrEqual(120);

  // The download still works, which is the half that was always true.
  const download = await app.request(
    `http://localhost/api/documents/${made.id}/file`,
    { headers: new Headers({ cookie }) },
  );
  expect(download.status).toBe(200);
});

/**
 * If the row fails, the bytes do not stay behind.
 *
 * `store()` has to run before the insert, because the row carries the key it
 * returns — so a statement that throws after it leaves bytes on disk that no row
 * names. Nothing in this module reads the files directory and `retention.ts` only
 * ever walks rows, so an orphan is permanent and still counts against the disk
 * guard that refuses uploads at 90%.
 */
test("a row that fails takes its bytes with it", async () => {
  const key = await store(orgId, "doomed.pdf", "some bytes");
  const path = pathFor(key);
  expect(await Bun.file(path as string).exists()).toBe(true);

  await expect(
    withStoredBytes(key, async () => {
      throw new Error("the insert failed");
    }),
  ).rejects.toThrow("the insert failed");

  expect(
    await Bun.file(path as string).exists(),
    "the bytes outlived the row that failed to name them",
  ).toBe(false);
});

/**
 * A files folder that cannot be written says which folder, not "something
 * went wrong".
 *
 * Pointed under a plain file, the folder can never be made, which is the
 * same failure as a missing /data on a host that will not let us create it.
 * The answer is 503, names the configured folder, and nothing is kept.
 */
test("an unwritable files folder is named in the answer", async () => {
  const blocker = `${filesDir}-blocker`;
  await Bun.write(blocker, "a file where a folder should be");
  process.env.SENTRELLO_FILES_DIR = `${blocker}/files`;
  const quiet = console.error;
  console.error = () => {};
  try {
    const form = new FormData();
    form.set("file", new File(["a certificate"], "scan.pdf"));
    form.set("name", `Nowhere ${suffix}`);
    const res = await app.request("http://localhost/api/documents", {
      method: "POST",
      headers: { cookie },
      body: form,
    });
    expect(res.status).toBe(503);
    expect(((await res.json()) as { error: string }).error).toBe(
      `Files can't be saved: the storage folder ${blocker}/files is missing or not writable on the server. Whoever runs this server needs to create it or let Sentrello write to it.`,
    );
  } finally {
    console.error = quiet;
    process.env.SENTRELLO_FILES_DIR = filesDir;
    await Bun.file(blocker).delete();
  }

  const [kept] = await db
    .select({ id: documents.id })
    .from(documents)
    .where(eq(documents.name, `Nowhere ${suffix}`));
  expect(kept).toBeUndefined();
});
