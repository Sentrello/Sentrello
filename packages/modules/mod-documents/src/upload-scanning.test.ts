import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { type Server, createServer } from "node:net";
import { auth } from "@sentrello/auth";
import { signUpAsOwner } from "@sentrello/auth/testing";
import { db, eq, schema } from "@sentrello/db";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import { registerForTest, resetRateLimits } from "@sentrello/module-sdk";
import documentsModule from "./index";
import {
  documentEvents,
  documentFolders,
  documentUploadLinks,
  documents,
} from "./schema";

/**
 * Every door that takes foreign bytes, with a scanner behind it.
 *
 * `/documents/upload/:token` is the one write on this instance that needs no
 * account: anybody with the link writes to the business's own disk, and
 * somebody in that business opens the result later with no reason to distrust
 * a file that came through their own door. It stored whatever it was handed.
 *
 * The scanner is opt-in — no `CLAMAV_HOST`, no change — so what has to be
 * proven is the configured case, and three things in particular:
 *
 *   1. a clean file still goes in;
 *   2. an infected one does not, AND does not spend the link's allowance,
 *      because the check runs before the ceilings are taken;
 *   3. a scanner that cannot be reached refuses the upload rather than
 *      waving it through, which is the whole difference between a security
 *      control and a decoration.
 *
 * And the same three questions are asked of the two signed-in doors, because
 * the first version of this scanned only the public one. That is the fault it
 * was written against wearing different clothes: an instance with scanning on,
 * refusing a stranger's file and keeping the identical file from somebody
 * logged in. A guard that answers half its question reports success.
 *
 * clamd is faked here — a socket speaking just enough of INSTREAM to answer.
 * A real daemon in a test suite is a second thing to install before anybody
 * can run `bun test`.
 */

const suffix = crypto.randomUUID().slice(0, 8);
const email = `upscan-${suffix}@example.test`;
const filesDir = `/tmp/sentrello-upscan-test-${suffix}`;
process.env.SENTRELLO_FILES_DIR = filesDir;

const app = registerForTest(documentsModule);

let orgId: string;
let headers: Headers;
let cookie: string;

/**
 * A clamd that always says the same thing.
 *
 * It reads until the zero-length chunk that ends an INSTREAM, then answers in
 * one line and closes — which is the whole of the protocol the client reads.
 */
function fakeClamd(reply: string): Promise<{ server: Server; port: number }> {
  return new Promise((resolve) => {
    const server = createServer((socket) => {
      socket.on("data", (chunk: Buffer) => {
        // The terminator: four zero bytes at the end of a write.
        if (chunk.length >= 4 && chunk.subarray(-4).every((b) => b === 0)) {
          socket.end(`${reply}\0`);
        }
      });
      socket.on("error", () => {});
    });
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      resolve({ server, port });
    });
  });
}

function useScanner(port: number): void {
  process.env.CLAMAV_HOST = "127.0.0.1";
  process.env.CLAMAV_PORT = String(port);
}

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
    body: { name: `Upscan ${suffix}`, slug: `upscan-${suffix}` },
    headers,
  });
  if (!org) throw new Error("could not create organization");
  orgId = org.id;
  await auth.api.setActiveOrganization({
    body: { organizationId: orgId },
    headers,
  });
});

afterEach(() => {
  // The scanner is per-test. Leaving it set would turn every later suite in
  // the same process into one that fails closed against a dead socket —
  // this runtime shares a module-scope global across the whole run.
  // Emptied rather than deleted: `scannerAddress()` reads an empty host as no
  // scanner, and assigning `undefined` to a process.env key is the string
  // "undefined" on some runtimes — which would leave every later test pointed
  // at a host by that name and failing closed against it.
  process.env.CLAMAV_HOST = "";
  process.env.CLAMAV_PORT = "";
  resetRateLimits();
});

afterAll(async () => {
  // Everything this suite made, by organization, in foreign-key order. The
  // verify gate fails on a left-behind organization, and rightly: the sign-in
  // log resolves an unknown address to the oldest one on the instance, so a
  // stranded row silently becomes another suite's.
  await db
    .delete(documentUploadLinks)
    .where(eq(documentUploadLinks.organizationId, orgId));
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
});

async function makeLink(): Promise<{ url: string; id: string }> {
  const res = await app.request("http://localhost/api/documents/upload-links", {
    method: "POST",
    headers,
    body: JSON.stringify({
      label: `Receipts ${crypto.randomUUID().slice(0, 6)}`,
    }),
  });
  expect(res.status).toBe(201);
  return (await res.json()).uploadLink;
}

async function deposit(url: string, name: string, body: string) {
  const form = new FormData();
  form.append("file", new File([body], name));
  return app.request(`http://localhost${url}`, { method: "POST", body: form });
}

const spent = async (id: string) => {
  const [row] = await db
    .select()
    .from(documentUploadLinks)
    .where(eq(documentUploadLinks.id, id));
  return { files: row?.fileCount ?? -1, bytes: row?.totalBytes ?? -1 };
};

test("a clean file still goes in when a scanner is watching", async () => {
  const { server, port } = await fakeClamd("stream: OK");
  useScanner(port);
  try {
    const link = await makeLink();
    const res = await deposit(
      link.url,
      "clean-receipt.pdf",
      "an honest receipt",
    );
    expect(res.status).toBe(200);
    const [doc] = await db
      .select()
      .from(documents)
      .where(eq(documents.name, "clean-receipt.pdf"));
    expect(doc).toBeDefined();
  } finally {
    server.close();
  }
});

test("an infected file is refused, and never reaches the disk", async () => {
  const { server, port } = await fakeClamd(
    "stream: Eicar-Test-Signature FOUND",
  );
  useScanner(port);
  try {
    const link = await makeLink();
    const res = await deposit(link.url, "invoice.doc", "not really an invoice");
    expect(res.status).toBe(400);
    expect(await res.text()).toContain("malware scan");

    const [doc] = await db
      .select()
      .from(documents)
      .where(eq(documents.name, "invoice.doc"));
    expect(doc).toBeUndefined();
  } finally {
    server.close();
  }
});

test("a refused file costs the link none of its allowance", async () => {
  const { server, port } = await fakeClamd(
    "stream: Eicar-Test-Signature FOUND",
  );
  useScanner(port);
  try {
    const link = await makeLink();
    const before = await spent(link.id);
    expect((await deposit(link.url, "bad.bin", "0123456789")).status).toBe(400);
    // The whole reason the scan runs before the ceilings are taken: a link
    // with ten deposits in it must not be emptied by ten rejected files.
    expect(await spent(link.id)).toEqual(before);
  } finally {
    server.close();
  }
});

test("a scanner that cannot be reached refuses the upload rather than skipping the check", async () => {
  // A port with nothing behind it. Fail closed: an operator who turned
  // scanning on did not turn on "unless the scanner is down".
  const { server, port } = await fakeClamd("stream: OK");
  await new Promise<void>((done) => server.close(() => done()));
  useScanner(port);

  const link = await makeLink();
  const res = await deposit(link.url, "unreachable.pdf", "an honest receipt");
  expect(res.status).toBe(400);
  expect(await res.text()).toContain("cannot be accepted right now");

  const [doc] = await db
    .select()
    .from(documents)
    .where(eq(documents.name, "unreachable.pdf"));
  expect(doc).toBeUndefined();
});

test("with no scanner configured, nothing about the door changes", async () => {
  const link = await makeLink();
  const res = await deposit(link.url, "plain.txt", "no scanner here");
  expect(res.status).toBe(200);
});

/**
 * The two signed-in doors: `POST /api/documents` files something new, and
 * `POST /api/documents/:id/content` replaces what is inside something already
 * filed. The second is the more dangerous of the two — a bad file arrives
 * wearing a name people already trust and have already shared.
 */
async function upload(name: string, body: string): Promise<Response> {
  const form = new FormData();
  form.append("file", new File([body], name));
  return app.request("http://localhost/api/documents", {
    method: "POST",
    headers: new Headers({ cookie }),
    body: form,
  });
}

async function replaceContent(id: string, body: string): Promise<Response> {
  const form = new FormData();
  form.append("file", new File([body], "whatever.bin"));
  return app.request(`http://localhost/api/documents/${id}/content`, {
    method: "POST",
    headers: new Headers({ cookie }),
    body: form,
  });
}

test("a signed-in upload is scanned too, and an infected one is refused", async () => {
  const { server, port } = await fakeClamd(
    "stream: Eicar-Test-Signature FOUND",
  );
  useScanner(port);
  try {
    const res = await upload("staff-list.xlsx", "not really a spreadsheet");
    expect(res.status).toBe(400);
    expect(await res.text()).toContain("malware scan");
    const [doc] = await db
      .select()
      .from(documents)
      .where(eq(documents.name, "staff-list.xlsx"));
    expect(doc).toBeUndefined();
  } finally {
    server.close();
  }
});

test("a clean signed-in upload still goes in", async () => {
  const { server, port } = await fakeClamd("stream: OK");
  useScanner(port);
  try {
    const res = await upload("clean-notes.txt", "ordinary notes");
    expect(res.status).toBe(201);
  } finally {
    server.close();
  }
});

test("replacing a file's contents is scanned, and the original survives a refusal", async () => {
  // Filed clean first, with no scanner at all.
  const made = await upload("contract.pdf", "the real contract");
  expect(made.status).toBe(201);
  const { document } = (await made.json()) as { document: { id: string } };

  const { server, port } = await fakeClamd(
    "stream: Eicar-Test-Signature FOUND",
  );
  useScanner(port);
  try {
    const res = await replaceContent(document.id, "not the real contract");
    expect(res.status).toBe(400);
  } finally {
    server.close();
  }

  // The bytes people already filed and shared are still the bytes they filed.
  const [row] = await db
    .select()
    .from(documents)
    .where(eq(documents.id, document.id));
  expect(await Bun.file(`${filesDir}/${row?.fileKey}`).text()).toBe(
    "the real contract",
  );
});

test("a scanner that cannot be reached refuses a signed-in upload as well", async () => {
  const { server, port } = await fakeClamd("stream: OK");
  await new Promise<void>((done) => server.close(() => done()));
  useScanner(port);

  const res = await upload("unreachable-signed-in.txt", "anything");
  // 503 rather than 400 on this side: nothing is wrong with the request, and
  // a client that retries in a minute is doing the right thing.
  expect(res.status).toBe(503);
  const [doc] = await db
    .select()
    .from(documents)
    .where(eq(documents.name, "unreachable-signed-in.txt"));
  expect(doc).toBeUndefined();
});

test("a file too big to scan is refused rather than waved through", async () => {
  const { server, port } = await fakeClamd("stream: OK");
  // One byte is scannable; two are not. The point is the boundary, not the
  // size — a 25MB fixture in a test suite is a minute of nothing.
  process.env.SENTRELLO_MAX_SCAN_BYTES = "1";
  useScanner(port);
  try {
    const res = await upload("too-big-to-check.bin", "ab");
    expect(res.status).toBe(413);
    expect(await res.text()).toContain("checked before they are kept");
  } finally {
    process.env.SENTRELLO_MAX_SCAN_BYTES = "";
    server.close();
  }
});
