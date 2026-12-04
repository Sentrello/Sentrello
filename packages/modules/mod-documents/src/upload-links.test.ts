import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { auth } from "@sentrello/auth";
import { signUpAsOwner } from "@sentrello/auth/testing";
import { db, eq, schema } from "@sentrello/db";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import { dropOrganization, makeOrganization } from "@sentrello/db/testing";
import { registerForTest, resetRateLimits } from "@sentrello/module-sdk";
import { fakeDiskForTest } from "./disk";
import documentsModule from "./index";
import {
  documentEvents,
  documentFolders,
  documentShares,
  documentUploadLinks,
  documents,
} from "./schema";

/**
 * The inverse of a share link: a way for somebody outside the business to
 * put a file in without an account. An accountant collecting receipts, a
 * customer sending artwork.
 *
 * It is the most exposed thing this module has — an unauthenticated write —
 * so the tests here are mostly about what it refuses: reading anything,
 * exceeding its limits, outliving its expiry, and writing to a full disk.
 */

const suffix = crypto.randomUUID().slice(0, 8);
// Was the literal "some-other-org", shared with six other suites. Nothing
// owned it, so nothing minded; with a foreign key behind the column it is a
// row several files would create and delete underneath each other.
const OTHER_ORG = `other-org-${suffix}`;
const email = `uplinks-${suffix}@example.test`;
const filesDir = `/tmp/sentrello-uplinks-test-${suffix}`;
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
    body: { name: `Uplinks ${suffix}`, slug: `uplinks-${suffix}` },
    headers,
  });
  if (!org) throw new Error("could not create organization");
  orgId = org.id;
  await auth.api.setActiveOrganization({
    body: { organizationId: orgId },
    headers,
  });
});

beforeEach(() => resetRateLimits());

afterAll(async () => {
  await dropOrganization(OTHER_ORG);
  await db
    .delete(documentUploadLinks)
    .where(eq(documentUploadLinks.organizationId, orgId));
  await db
    .delete(documentShares)
    .where(eq(documentShares.organizationId, orgId));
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
  fakeDiskForTest(null);
  resetRateLimits();
});

interface MadeLink {
  id: string;
  url: string;
}

async function makeLink(
  options: Record<string, unknown> = {},
): Promise<MadeLink> {
  const res = await app.request("http://localhost/api/documents/upload-links", {
    method: "POST",
    headers,
    body: JSON.stringify({ label: "Receipts", ...options }),
  });
  expect(res.status).toBe(201);
  const { uploadLink } = (await res.json()) as { uploadLink: MadeLink };
  return uploadLink;
}

/** A stranger's deposit: no cookie anywhere near it. */
async function deposit(
  url: string,
  files: [string, string][],
): Promise<Response> {
  const form = new FormData();
  for (const [name, body] of files) {
    form.append("file", new File([body], name));
  }
  return app.request(`http://localhost${url}`, { method: "POST", body: form });
}

test("a stranger with the link can put a file in, and it lands where it was aimed", async () => {
  const made = await app.request("http://localhost/api/documents/folders", {
    method: "POST",
    headers,
    body: JSON.stringify({ name: `Inbox ${suffix}` }),
  });
  const { folder } = (await made.json()) as { folder: { id: string } };

  const link = await makeLink({ label: "Artwork", folderId: folder.id });
  const res = await deposit(link.url, [["logo.png", "the artwork"]]);
  expect(res.status).toBe(200);

  const [doc] = await db
    .select()
    .from(documents)
    .where(eq(documents.folderId, folder.id));
  expect(doc).toBeDefined();
  expect(doc?.organizationId).toBe(orgId);
  expect(doc?.name).toBe("logo.png");
  // Nobody signed in put it there, and the row says so.
  expect(doc?.uploadedBy).toBeNull();
  expect(await Bun.file(`${filesDir}/${doc?.fileKey}`).text()).toBe(
    "the artwork",
  );
});

test("every deposit is in the activity log, attributed to the link and its caller", async () => {
  const link = await makeLink({ label: "March receipts" });
  await deposit(link.url, [["receipt-1.pdf", "a receipt"]]);

  const res = await app.request("http://localhost/api/documents/activity", {
    headers,
  });
  const { activity } = (await res.json()) as {
    activity: {
      action: string;
      documentName: string;
      actorId: string | null;
      detail: Record<string, unknown> | null;
    }[];
  };
  const line = activity.find(
    (e) => e.action === "uploaded" && e.documentName === "receipt-1.pdf",
  );
  expect(line).toBeDefined();
  expect(line?.actorId).toBeNull();
  expect(line?.detail?.uploadLinkId).toBe(link.id);
  expect(line?.detail?.label).toBe("March receipts");
  expect(typeof line?.detail?.ip).toBe("string");
  expect(line?.detail?.ip).not.toBe("");
});

test("the uploader can add, and read nothing — not the API, not the folder, not the page", async () => {
  const secret = "Confidential payroll";
  const form = new FormData();
  form.set("file", new File(["private"], "payroll.pdf"));
  form.set("name", secret);
  await app.request("http://localhost/api/documents", {
    method: "POST",
    headers: { cookie },
    body: form,
  });

  const link = await makeLink({ label: "Drop box" });

  // The page shows the link's own name and room left, never what is inside.
  const page = await app.request(`http://localhost${link.url}`);
  expect(page.status).toBe(200);
  const pageText = await page.text();
  expect(pageText).toContain("Drop box");
  expect(pageText).not.toContain(secret);

  // A deposit's answer names nothing the business holds — no ids, no keys.
  const res = await deposit(link.url, [["mine.txt", "mine"]]);
  const answer = await res.text();
  const [mine] = await db
    .select()
    .from(documents)
    .where(eq(documents.name, "mine.txt"));
  expect(answer).not.toContain(mine?.id ?? "impossible");
  expect(answer).not.toContain(mine?.fileKey ?? "impossible");

  // And the API itself still wants a session, link or no link.
  expect((await app.request("http://localhost/api/documents")).status).toBe(
    401,
  );
});

test("past its expiry the link is as good as no link", async () => {
  const link = await makeLink({ expiresAt: "2020-01-01T00:00:00.000Z" });
  expect((await app.request(`http://localhost${link.url}`)).status).toBe(404);
  expect((await deposit(link.url, [["late.txt", "late"]])).status).toBe(404);
});

/**
 * A day picked off a calendar lasts the whole of that day.
 *
 * The screen offers a `type="date"` control, so what arrives is a bare day, and
 * `new Date("2026-10-10")` is midnight UTC. Compared with `now` — which is what
 * the lookup does — the link was dead for the entire day the person chose, and
 * from the evening before for a business west of Greenwich. Picking today gave
 * them a link that had already expired.
 *
 * `dates-are-days.test.ts` could not see it: that sweep reads names, and a column
 * called `expiresAt` reads as an instant. It is one — the bug was feeding it a
 * day. So this asks the question behaviourally instead, which is the only way it
 * was ever going to be asked.
 */
test("a link expiring today still works today", async () => {
  const today = new Date().toISOString().slice(0, 10);
  const link = await makeLink({ expiresAt: today });
  expect((await app.request(`http://localhost${link.url}`)).status).toBe(200);
  expect((await deposit(link.url, [["in-time.txt", "here"]])).status).toBe(200);
});

/** And the day before today is still over. */
test("a link that expired yesterday is gone", async () => {
  const yesterday = new Date(Date.now() - 86_400_000)
    .toISOString()
    .slice(0, 10);
  const link = await makeLink({ expiresAt: yesterday });
  expect((await app.request(`http://localhost${link.url}`)).status).toBe(404);
});

test("the file-count limit holds at exactly its number", async () => {
  const link = await makeLink({ maxFiles: 2 });
  expect((await deposit(link.url, [["one.txt", "1"]])).status).toBe(200);
  expect((await deposit(link.url, [["two.txt", "2"]])).status).toBe(200);
  expect((await deposit(link.url, [["three.txt", "3"]])).status).toBe(409);
  // A batch that would cross the line is refused whole, not half-taken.
  const wide = await makeLink({ maxFiles: 2 });
  expect(
    (
      await deposit(wide.url, [
        ["a.txt", "a"],
        ["b.txt", "b"],
        ["c.txt", "c"],
      ])
    ).status,
  ).toBe(409);
});

test("the size limit holds, counted across everything the link took", async () => {
  const link = await makeLink({ maxTotalBytes: 10 });
  expect((await deposit(link.url, [["small.txt", "123456"]])).status).toBe(200);
  // Six bytes down, four left: a five-byte file is one too many.
  expect((await deposit(link.url, [["more.txt", "12345"]])).status).toBe(409);
});

test("a full disk refuses deposits the same way it refuses uploads", async () => {
  fakeDiskForTest(async () => ({ blocks: 1000, bfree: 50, bavail: 50 }));
  try {
    const link = await makeLink({});
    expect((await deposit(link.url, [["nope.txt", "x"]])).status).toBe(507);
  } finally {
    fakeDiskForTest(null);
  }
});

test("a closed link is closed immediately, and to everyone", async () => {
  const link = await makeLink({});
  expect((await deposit(link.url, [["in.txt", "in"]])).status).toBe(200);

  const closed = await app.request(
    `http://localhost/api/documents/upload-links/${link.id}`,
    { method: "DELETE", headers },
  );
  expect(closed.status).toBe(200);
  expect((await app.request(`http://localhost${link.url}`)).status).toBe(404);
  expect((await deposit(link.url, [["out.txt", "out"]])).status).toBe(404);
});

test("deleting the folder a link points at closes the link", async () => {
  const made = await app.request("http://localhost/api/documents/folders", {
    method: "POST",
    headers,
    body: JSON.stringify({ name: `Doomed ${suffix}` }),
  });
  const { folder } = (await made.json()) as { folder: { id: string } };
  const link = await makeLink({ folderId: folder.id });

  await app.request(
    `http://localhost/api/documents/folders/${folder.id}?recursive=true`,
    { method: "DELETE", headers },
  );
  // A link into a place that no longer exists must not quietly file
  // strangers' uploads somewhere nobody asked for.
  expect((await deposit(link.url, [["lost.txt", "x"]])).status).toBe(404);
});

test("another organization's link is not ours to close, or even to see", async () => {
  const [theirs] = await db
    .insert(documentUploadLinks)
    .values({
      organizationId: OTHER_ORG,
      label: "Not ours",
      tokenHash: "0".repeat(64),
      expiresAt: new Date(Date.now() + 86_400_000),
    })
    .returning();

  const res = await app.request(
    `http://localhost/api/documents/upload-links/${theirs?.id}`,
    { method: "DELETE", headers },
  );
  expect(res.status).toBe(404);

  const listed = await app.request(
    "http://localhost/api/documents/upload-links",
    { headers },
  );
  const { uploadLinks } = (await listed.json()) as {
    uploadLinks: { id: string }[];
  };
  expect(uploadLinks.some((l) => l.id === theirs?.id)).toBe(false);

  await db
    .delete(documentUploadLinks)
    .where(eq(documentUploadLinks.id, theirs?.id ?? ""));
});

test("a lapsed licence closes upload links but leaves share links standing", async () => {
  // A share link honours something already handed out — a read. An upload
  // link asks the module to keep doing new work: unauthenticated writes onto
  // the instance's disk. When the licence lapses, the first survives and the
  // second stops existing.
  const form = new FormData();
  form.set("file", new File(["held"], "held.txt"));
  const up = await app.request("http://localhost/api/documents", {
    method: "POST",
    headers: { cookie },
    body: form,
  });
  const { document } = (await up.json()) as { document: { id: string } };
  const sharedRes = await app.request(
    `http://localhost/api/documents/${document.id}/shares`,
    { method: "POST", headers, body: JSON.stringify({}) },
  );
  const { share } = (await sharedRes.json()) as { share: { url: string } };
  const link = await makeLink({});

  const dark = registerForTest(documentsModule, undefined, () => false);
  expect((await dark.request(`http://localhost${share.url}`)).status).toBe(200);
  expect((await dark.request(`http://localhost${link.url}`)).status).toBe(404);
  const refused = await dark.request(`http://localhost${link.url}`, {
    method: "POST",
    body: (() => {
      const f = new FormData();
      f.append("file", new File(["x"], "x.txt"));
      return f;
    })(),
  });
  expect(refused.status).toBe(404);
});

test("a flood of deposits meets a door", async () => {
  const link = await makeLink({ maxFiles: 1000 });
  let throttled = false;
  for (let i = 0; i < 40; i += 1) {
    const res = await deposit(link.url, [[`f${i}.txt`, "x"]]);
    if (res.status === 429) {
      throttled = true;
      break;
    }
  }
  expect(throttled).toBe(true);
});

/**
 * A module put away under Modules is shut, not merely hidden.
 *
 * The licence closing this surface was reasoned about when it was built: a share
 * link honours a read already handed out, while an upload link asks the module to
 * keep accepting unauthenticated writes onto the instance's disk. A business
 * switching the module off itself is the same act with the same consequence — and
 * it only took the screens away. The door a stranger writes through stayed open,
 * onto the disk of a module its owner had just switched off, which is the harm
 * `putAway` exists to stop and names in those words.
 */
test("a drop-off point closes when the module is put away", async () => {
  const link = await makeLink({ label: "Closed for the winter" });

  const away = async (enabled: boolean) => {
    await db
      .insert(schema.moduleState)
      .values({ organizationId: orgId, moduleId: "documents", enabled })
      .onConflictDoUpdate({
        target: [
          schema.moduleState.organizationId,
          schema.moduleState.moduleId,
        ],
        set: { enabled },
      });
  };

  try {
    await away(false);
    const page = await app.request(`http://localhost${link.url}`);
    expect(page.status, "the drop-off page still opened").toBe(404);
    const put = await deposit(link.url, [["late.txt", "after hours"]]);
    expect(put.status, "a module that is put away took a file").toBe(404);

    // Set up again and the same door answers, because a module nobody has
    // decided about is not a module switched off.
    await away(true);
    expect((await app.request(`http://localhost${link.url}`)).status).toBe(200);
  } finally {
    await db
      .delete(schema.moduleState)
      .where(eq(schema.moduleState.organizationId, orgId));
  }
});
