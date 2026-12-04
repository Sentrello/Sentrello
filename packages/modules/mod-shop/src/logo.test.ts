import { afterAll, beforeAll, expect, test } from "bun:test";
import { auth } from "@sentrello/auth";
import { signUpAsOwner } from "@sentrello/auth/testing";
import { db, eq, schema, sql } from "@sentrello/db";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import { registerForTest } from "@sentrello/module-sdk";
import shopModule from "./index";
import { listingPage } from "./storefront-pages";

/**
 * The storefront wears the business's logo.
 *
 * It showed the shop's name in plain text and nothing else, while the same
 * business's invoices carried its logo at the head of every page. So the
 * storefront takes the logo from the default invoice template — the one its
 * customers already know — and a shop that sells under another name can upload
 * its own in its settings.
 */

const suffix = crypto.randomUUID().slice(0, 8);
const email = `logo-${suffix}@example.test`;
const filesDir = `/tmp/sentrello-shop-logo-${suffix}`;
process.env.SENTRELLO_DATA_DIR = filesDir;

const app = registerForTest(shopModule);
let headers: Headers;
let orgId: string;

/** 1×1 PNG, the smallest thing the pipeline will accept as an image. */
const PNG = Uint8Array.from(
  atob(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  ),
  (ch) => ch.charCodeAt(0),
);

beforeAll(async () => {
  await runModuleMigrations(
    `${import.meta.dir}/../drizzle`,
    "__drizzle_migrations_mod_shop",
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
    body: { name: `Logo ${suffix}`, slug: `logo-${suffix}` },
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
  await db.execute(
    sql`delete from shop.settings where organization_id = ${orgId}`,
  );
  await db
    .delete(schema.documentTemplates)
    .where(eq(schema.documentTemplates.organizationId, orgId));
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

const logoUrl = async () =>
  (
    (await (
      await app.request("http://localhost/api/shop/settings", { headers })
    ).json()) as { logoUrl: string | null }
  ).logoUrl;

test("the header draws the logo it is given, and nothing when there is none", () => {
  expect(
    listingPage("Hollow Oak", "USD", [], "en-US", { logo: "/x/logo.webp" }),
  ).toContain('<img class="logo" src="/x/logo.webp" alt="">');
  expect(listingPage("Hollow Oak", "USD", [])).not.toContain('class="logo"');
});

/**
 * And it wraps on a phone. Beside a long business name, the logo left the name
 * a column one word wide and pushed Cart off the right edge at 390px — the
 * name has to be free to drop under the logo, and the tools to keep their room.
 */
test("the header lets a long name wrap under the logo", () => {
  const page = listingPage("Hollow Oak", "USD", [], "en-US", {
    logo: "/x/logo.webp",
  });
  expect(page).toMatch(/header h1 a \{[^}]*flex-wrap: wrap/);
  expect(page).toMatch(/header h1 \{[^}]*min-width: 0/);
  expect(page).toMatch(/header \.head-tools \{[^}]*flex: none/);
});

test("with no logo of its own, the shop shows the one on the invoices", async () => {
  expect(await logoUrl()).toBeNull();

  const [template] = await db
    .insert(schema.documentTemplates)
    .values({
      organizationId: orgId,
      name: "Letterhead",
      logoPath: "letterhead.webp",
      isDefault: true,
    })
    .returning();
  expect(await logoUrl()).toBe(`/share/template/${template?.id}/logo`);

  // And the storefront API says the same to a front end built elsewhere.
  const shop = await app.request("http://localhost/api/shop/storefront/shop", {
    headers: { origin: "http://localhost" },
  });
  expect(shop.status).toBe(200);
  expect(((await shop.json()) as { logoUrl: string }).logoUrl).toBe(
    `/share/template/${template?.id}/logo`,
  );
});

test("a shop's own logo wins, is served, is on the page, and can be taken off", async () => {
  const form = new FormData();
  form.append("image", new File([PNG], "logo.png", { type: "image/png" }));
  const cookie = headers.get("cookie");
  const uploaded = await app.request(
    "http://localhost/api/shop/settings/logo",
    { method: "POST", headers: cookie ? { cookie } : undefined, body: form },
  );
  expect(uploaded.status).toBe(201);
  const own = ((await uploaded.json()) as { logoUrl: string }).logoUrl;
  expect(own).toMatch(/^\/api\/shop\/logo\/[0-9a-f-]{36}\.webp$/);
  expect(await logoUrl()).toBe(own);

  const served = await app.request(`http://localhost${own}`);
  expect(served.status).toBe(200);
  expect(served.headers.get("content-type")).toBe("image/webp");

  const page = await app.request("http://localhost/shop");
  expect(page.status).toBe(200);
  expect(await page.text()).toContain(`<img class="logo" src="${own}"`);

  const reset = await app.request("http://localhost/api/shop/settings/logo", {
    method: "DELETE",
    headers,
  });
  expect(reset.status).toBe(200);
  expect(await logoUrl()).toMatch(/^\/share\/template\//);
  // The old file is no longer a logo anybody holds.
  expect((await app.request(`http://localhost${own}`)).status).toBe(404);
});

test("the logo route serves logos and nothing else", async () => {
  expect(
    (
      await app.request(
        `http://localhost/api/shop/logo/${crypto.randomUUID()}.webp`,
      )
    ).status,
  ).toBe(404);
  expect(
    (await app.request("http://localhost/api/shop/logo/..%2Fsecret")).status,
  ).toBe(404);
});

test("a logo needs the shop's update permission", async () => {
  const res = await app.request("http://localhost/api/shop/settings/logo", {
    method: "DELETE",
  });
  expect(res.status).toBe(401);
});
