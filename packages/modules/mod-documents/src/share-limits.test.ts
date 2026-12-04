import { afterAll, beforeAll, expect, test } from "bun:test";
import { auth } from "@sentrello/auth";
import { signUpAsOwner } from "@sentrello/auth/testing";
import { db, eq, schema } from "@sentrello/db";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import { registerForTest, resetRateLimits } from "@sentrello/module-sdk";
import documentsModule from "./index";
import { documentFolders, documentShares, documents } from "./schema";

/**
 * The controls a business needs on a link once it has left the building:
 * a link that stops working after so many downloads, and a link that shows
 * the file without handing it over.
 */

const suffix = crypto.randomUUID().slice(0, 8);
const email = `sharelimits-${suffix}@example.test`;
const filesDir = `/tmp/sentrello-sharelimits-test-${suffix}`;
process.env.SENTRELLO_FILES_DIR = filesDir;

const app = registerForTest(documentsModule);

let orgId: string;
let headers: Headers;
let cookie: string;

beforeAll(async () => {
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
    body: { name: `Limits ${suffix}`, slug: `sharelimits-${suffix}` },
    headers,
  });
  if (!org) throw new Error("could not create organization");
  orgId = org.id;
  await auth.api.setActiveOrganization({
    body: { organizationId: orgId },
    headers,
  });
  resetRateLimits();
});

afterAll(async () => {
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
  resetRateLimits();
});

async function upload(
  name: string,
  // The runtime types a File by its extension, whatever the constructor was
  // told — so the name is what picks the stored mime type here.
  {
    body = "the bytes",
    fileName = "scan.pdf",
  }: { body?: string | Uint8Array<ArrayBuffer>; fileName?: string } = {},
): Promise<{ id: string }> {
  const form = new FormData();
  form.set("file", new File([body], fileName));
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

async function link(
  documentId: string,
  options: Record<string, unknown> = {},
): Promise<Response> {
  return app.request(`http://localhost/api/documents/${documentId}/shares`, {
    method: "POST",
    headers,
    body: JSON.stringify(options),
  });
}

const take = (url: string) =>
  app.request(`http://localhost${url}`, {
    method: "POST",
    body: new FormData(),
  });

test("a download limit stops the link at exactly that many", async () => {
  const doc = await upload("Rationed");
  const made = await link(doc.id, { maxDownloads: 2 });
  expect(made.status).toBe(201);
  const { share } = (await made.json()) as { share: { url: string } };

  expect((await take(share.url)).status).toBe(200);
  expect((await take(share.url)).status).toBe(200);
  // The third visitor gets what a stranger with a dead link gets: nothing,
  // and no hint that the link was ever real.
  expect((await take(share.url)).status).toBe(404);
  expect((await app.request(`http://localhost${share.url}`)).status).toBe(404);
});

test("the limit must be a whole number of downloads", async () => {
  const doc = await upload("Strict");
  for (const nonsense of [0, -1, 1.5, "many"]) {
    expect((await link(doc.id, { maxDownloads: nonsense })).status).toBe(400);
  }
});

test("a view-only link shows the file and never hands it over", async () => {
  // A real picture: a file is shown in place only when its own bytes say so.
  const doc = await upload("Look, don't take", {
    body: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    fileName: "photo.png",
  });
  const made = await link(doc.id, { mode: "view" });
  expect(made.status).toBe(201);
  const { share } = (await made.json()) as { share: { url: string } };

  // The page offers a view, not a download.
  const page = await app.request(`http://localhost${share.url}`);
  expect(await page.text()).toContain("View");

  // The bytes arrive to be rendered, never as an attachment.
  const shown = await take(share.url);
  expect(shown.status).toBe(200);
  expect(shown.headers.get("content-disposition")).toContain("inline");
  expect(shown.headers.get("content-disposition")).not.toContain("attachment");
  expect(shown.headers.get("content-security-policy")).toContain("sandbox");
});

test("a view-only link to something the browser cannot show is refused at creation", async () => {
  const doc = await upload("Opaque", { fileName: "archive.zip" });
  const res = await link(doc.id, { mode: "view" });
  expect(res.status).toBe(400);
});

test("a mode that is neither view nor download is refused", async () => {
  const doc = await upload("Confused");
  expect((await link(doc.id, { mode: "edit" })).status).toBe(400);
});

test("the list shows each link's mode and how much of its limit is spent", async () => {
  const doc = await upload("Accounted", { fileName: "poster.png" });
  const made = await link(doc.id, { mode: "view", maxDownloads: 5 });
  const { share } = (await made.json()) as { share: { url: string } };
  await take(share.url);

  const res = await app.request(
    `http://localhost/api/documents/${doc.id}/shares`,
    { headers },
  );
  const { shares } = (await res.json()) as {
    shares: {
      mode: string;
      maxDownloads: number | null;
      downloadCount: number;
    }[];
  };
  expect(shares).toHaveLength(1);
  expect(shares[0]?.mode).toBe("view");
  expect(shares[0]?.maxDownloads).toBe(5);
  expect(shares[0]?.downloadCount).toBe(1);
});

/**
 * A share expiring today still works today.
 *
 * The screen offers a `type="date"` control, so a bare day arrives and
 * `new Date("2026-10-10")` is midnight UTC. `shareByToken` compares it with
 * `now`, so the link was dead for the whole day somebody chose — and from the
 * previous evening for a business west of Greenwich. Choosing today handed out a
 * link that had already expired.
 *
 * The column is an instant and its name says so, which is exactly why
 * `dates-are-days.test.ts` could not see this: that sweep reads names, and
 * `expiresAt` reads as a moment. It is one. The bug was feeding it a day, and the
 * only way to ask about it is to ask the link.
 */
test("a share expiring today still works today", async () => {
  const doc = await upload("Dated");
  const today = new Date().toISOString().slice(0, 10);
  const made = await link(doc.id, { mode: "download", expiresAt: today });
  expect(made.status).toBe(201);
  const { share } = (await made.json()) as { share: { url: string } };

  const page = await app.request(`http://localhost${share.url}`);
  expect(page.status).toBe(200);
  const got = await take(share.url);
  expect(got.status).toBe(200);
});

test("a share that expired yesterday is gone", async () => {
  const doc = await upload("Lapsed");
  const yesterday = new Date(Date.now() - 86_400_000)
    .toISOString()
    .slice(0, 10);
  const made = await link(doc.id, { mode: "download", expiresAt: yesterday });
  expect(made.status).toBe(201);
  const { share } = (await made.json()) as { share: { url: string } };
  expect((await app.request(`http://localhost${share.url}`)).status).toBe(404);
});

/**
 * An unknown token is refused before its body is read.
 *
 * This handler used to parse the multipart body and only then look the token up,
 * and the body belongs to a stranger. Neither limiter in front of it helps: the
 * per-link bucket is keyed on the token the caller chose, so a fresh random token
 * is a fresh bucket, and the per-caller bucket is keyed on a header a caller can
 * set. So an anonymous request could ask this process to hold a very large body,
 * again and again, with nothing counting it.
 *
 * Measured on the handler rather than on the wire. The first attempt sent a
 * `ReadableStream` and watched whether it was pulled, which proved nothing: the
 * stream is drained when the `Request` is constructed, so it read `true` whatever
 * the handler did. This replaces `formData` on the request itself, so the only
 * thing that can set the flag is the handler asking for the body.
 */
test("a token that does not exist is refused without reading the body", async () => {
  let asked = false;
  const req = new Request("http://localhost/documents/shared/nothing", {
    method: "POST",
    headers: { "content-type": "multipart/form-data; boundary=x" },
    body: "--x--\r\n",
  });
  Object.defineProperty(req, "formData", {
    value: () => {
      asked = true;
      return Promise.resolve(new FormData());
    },
  });

  const res = await app.fetch(req);
  expect(res.status).toBe(404);
  expect(asked, "the body was read before the token was checked").toBe(false);
});

/*
 * One caveat, written down rather than left to be rediscovered: the body limit in
 * front of these routes compares `content-length` when there is one — the case
 * above, and the case every browser and every client library produces. A request
 * that declares no length is counted off the stream instead, so *that* shape is
 * drained before the token is looked at. Bounded at a quarter of a megabyte,
 * which is the trade: a quarter of a megabyte read for an unknown token, against
 * no bound at all on a known one.
 */

/**
 * And a real token still gets its password read, or nothing would work.
 *
 * Asserted on the answer rather than on a patched `formData`, which is what this
 * did until a body limit was put in front of these routes: when a request
 * carries no `content-length` the limit counts the stream and hands the handler a
 * *rebuilt* request, so the method the test had replaced was no longer the one
 * being called. The flag read false while the page answered perfectly.
 *
 * The right password opens it and the wrong one does not, which can only be true
 * if the handler read what was sent.
 */
test("a real token does read the body it was sent", async () => {
  const doc = await upload("Guarded");
  const made = await link(doc.id, { mode: "download", password: "a-real-one" });
  const { share } = (await made.json()) as { share: { url: string } };

  const ask = (password: string) => {
    const form = new FormData();
    form.set("password", password);
    return app.request(`http://localhost${share.url}`, {
      method: "POST",
      body: form,
    });
  };

  expect((await ask("a-real-one")).status).toBe(200);
  const wrong = await ask("not-the-one");
  expect(wrong.status).not.toBe(200);
});
