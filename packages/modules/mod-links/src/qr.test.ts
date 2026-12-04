import { afterAll, beforeAll, expect, test } from "bun:test";
import { auth } from "@sentrello/auth";
import { signUpAsOwner } from "@sentrello/auth/testing";
import { db, eq, schema, sql } from "@sentrello/db";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import { registerForTest } from "@sentrello/module-sdk";
import links from "./index";
import { qrSvg, qrTarget } from "./qr";
import { clicks, link as linkTable, visitorSalts } from "./schema";

/**
 * The printed half of a link: the image encodes the address people are
 * actually served on, and a scan is counted apart from a click — a poster
 * and an email running the same campaign are different questions.
 */

const suffix = crypto.randomUUID().slice(0, 8);
process.env.SENTRELLO_SECRET_KEY ||= `test-secret-${suffix}`;

const app = registerForTest(links);

let orgId: string;
let headers: Headers;
let linkId: string;
const email = `qr-${suffix}@example.test`;
const key = `printed-${suffix}`;

beforeAll(async () => {
  await runModuleMigrations(
    `${import.meta.dir}/../drizzle`,
    "__drizzle_migrations_pro_links",
  );

  const signUp = await signUpAsOwner({
    email,
    password: "correct-horse-battery-staple",
    name: "Owner",
  });
  const cookie = signUp.headers.get("set-cookie");
  if (!cookie) throw new Error("sign-up returned no session cookie");
  headers = new Headers({ cookie, "content-type": "application/json" });

  const org = await auth.api.createOrganization({
    body: { name: `QR ${suffix}`, slug: `qr-${suffix}` },
    headers,
  });
  if (!org) throw new Error("could not create organization");
  orgId = org.id;
  await auth.api.setActiveOrganization({
    body: { organizationId: orgId },
    headers,
  });

  const made = await app.request("http://localhost/api/links", {
    method: "POST",
    headers,
    body: JSON.stringify({ url: "https://example.com/spring", key }),
  });
  if (made.status !== 201) throw new Error("the link was not made");
  linkId = ((await made.json()) as { link: { id: string } }).link.id;
});

afterAll(async () => {
  await db.delete(clicks).where(eq(clicks.organizationId, orgId));
  await db.delete(linkTable).where(eq(linkTable.organizationId, orgId));
  await db
    .delete(visitorSalts)
    .where(sql`${visitorSalts.window} like ${`${orgId}:%`}`);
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

test("the code encodes the address people are served on", () => {
  // On the instance's own host, links live under the prefix — a code
  // encoding the bare path would print an address that answers nothing.
  expect(qrTarget("spring", null, "https://app.example.com/")).toBe(
    "https://app.example.com/l/spring?qr=1",
  );
  // On a verified domain, the bare path is what is served.
  expect(qrTarget("spring", "go.acme.com", "https://app.example.com")).toBe(
    "https://go.acme.com/spring?qr=1",
  );
});

test("the image is the link's own address, as an SVG", async () => {
  const before = process.env.SENTRELLO_BASE_URL;
  process.env.SENTRELLO_BASE_URL = "https://short.example.test";
  try {
    const res = await app.request(`http://localhost/api/links/${linkId}/qr`, {
      headers,
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("image/svg+xml");
    // Never a page on this origin: an SVG opened as one can carry script.
    expect(res.headers.get("content-disposition")).toStartWith("attachment");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");

    /**
     * Byte-for-byte what the encoder produces for the right target — which
     * pins both halves at once: the route encoded *this* URL, and it did so
     * through the library rather than something hand-rolled.
     */
    const svg = await res.text();
    expect(svg).toBe(qrSvg(`https://short.example.test/l/${key}?qr=1`));
    expect(svg.startsWith("<svg")).toBe(true);
  } finally {
    restoreBase(before);
  }
});

function restoreBase(before: string | undefined) {
  if (before === undefined)
    Reflect.deleteProperty(process.env, "SENTRELLO_BASE_URL");
  else process.env.SENTRELLO_BASE_URL = before;
}

test("no address configured prints no code, rather than one for a bare path", async () => {
  const before = process.env.SENTRELLO_BASE_URL;
  Reflect.deleteProperty(process.env, "SENTRELLO_BASE_URL");
  try {
    const res = await app.request(
      `http://evil.example/api/links/${linkId}/qr`,
      {
        headers: { cookie: headers.get("cookie") ?? "", host: "evil.example" },
      },
    );
    expect(res.status).toBe(409);
  } finally {
    restoreBase(before);
  }
});

test("a card drawn for a robot names our address, not the Host it was sent", async () => {
  const before = process.env.SENTRELLO_BASE_URL;
  process.env.SENTRELLO_BASE_URL = "https://short.example.test";
  await db
    .update(linkTable)
    .set({ previewTitle: "Spring" })
    .where(eq(linkTable.id, linkId));
  try {
    const res = await app.request(`http://evil.example/l/${key}`, {
      headers: { host: "evil.example", "user-agent": "Slackbot 1.0" },
    });
    expect(res.status).toBe(200);
    const page = await res.text();
    expect(page).toContain(
      `<meta property="og:url" content="https://short.example.test/l/${key}">`,
    );
    expect(page).not.toContain("evil.example");
  } finally {
    await db
      .update(linkTable)
      .set({ previewTitle: null })
      .where(eq(linkTable.id, linkId));
    // The robot's visit is a click, and the scan test below counts them.
    await db.delete(clicks).where(eq(clicks.linkId, linkId));
    restoreBase(before);
  }
});

test("somebody else's link has no QR code here", async () => {
  const res = await app.request(
    "http://localhost/api/links/00000000-0000-0000-0000-000000000000/qr",
    { headers },
  );
  expect(res.status).toBe(404);
});

test("a scan is counted as a scan, not as a click", async () => {
  const agent = { "user-agent": "Mozilla/5.0 (iPhone) Safari/605.1" };
  const scanned = await app.request(`http://localhost/l/${key}?qr=1`, {
    headers: agent,
  });
  expect(scanned.status).toBe(302);
  const pasted = await app.request(`http://localhost/l/${key}`, {
    headers: agent,
  });
  expect(pasted.status).toBe(302);

  const rows = await db
    .select()
    .from(clicks)
    .where(eq(clicks.organizationId, orgId));
  const triggers = rows.map((row) => row.trigger).sort();
  expect(triggers).toEqual(["link", "qr"]);
});
