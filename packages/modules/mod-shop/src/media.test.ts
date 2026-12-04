import { afterAll, beforeAll, expect, test } from "bun:test";
import { auth } from "@sentrello/auth";
import { signUpAsOwner } from "@sentrello/auth/testing";
import { db, eq, schema, sql } from "@sentrello/db";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import { registerForTest } from "@sentrello/module-sdk";
import shopModule from "./index";

/**
 * Putting a photograph on a product.
 *
 * A shop is pictures, and until now nothing exercised the route that accepts
 * one. It was found on 18 September 2026 by trying to seed the demo: every
 * upload came back `{"error":"no image was sent"}` — from curl with a correct
 * multipart body, and from the same shape the admin screen uses. A module
 * whose whole subject is selling things could not be given a product photo,
 * and no test disagreed.
 *
 * So this drives the real route with a real multipart body and a real image.
 * The picture is a PNG rather than an SVG on purpose: SVG support depends on
 * how the image library was built, and this is testing our upload path, not
 * theirs.
 */

const suffix = crypto.randomUUID().slice(0, 8);
const email = `media-${suffix}@example.test`;
process.env.SENTRELLO_FILES_DIR = `/tmp/sentrello-shop-media-${suffix}`;
process.env.SENTRELLO_DATA_DIR = `/tmp/sentrello-shop-media-${suffix}`;

const app = registerForTest(shopModule);
let headers: Headers;
let orgId: string;

/** 1×1 red PNG — the smallest thing the pipeline will accept as an image. */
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
  const set = signUp.headers.get("set-cookie");
  if (!set) throw new Error("sign-up returned no session cookie");
  headers = new Headers({ cookie: set, "content-type": "application/json" });

  const org = await auth.api.createOrganization({
    body: { name: `Media ${suffix}`, slug: `media-${suffix}` },
    headers,
  });
  if (!org) throw new Error("could not create organization");
  orgId = org.id;
  await auth.api.setActiveOrganization({
    body: { organizationId: org.id },
    headers,
  });
});

/**
 * Put the test database back.
 *
 * `scripts/verify.sh` counts organizations before and after, and a suite that
 * leaves one behind fails the run — which is how this was noticed. It matters
 * beyond tidiness: routes that resolve the shop with `soleOrganization()`
 * answer 404 once there is more than one, so a leftover org makes an unrelated
 * suite fail somewhere else entirely.
 */
afterAll(async () => {
  for (const table of ["media", "variants", "products", "settings"]) {
    await db.execute(
      sql`delete from shop.${sql.raw(table)} where organization_id = ${orgId}`,
    );
  }
  // The query builder, not a raw template: a table object does not
  // interpolate into `sql` as a name, and the delete it produced was
  // `delete from  where …` — which Postgres rejected rather than, mercifully,
  // running against everything.
  await db.delete(schema.member).where(eq(schema.member.organizationId, orgId));
  await db
    .delete(schema.organizations)
    .where(eq(schema.organizations.id, orgId));
});

async function aProduct(): Promise<string> {
  const res = await app.request("http://localhost/api/shop/products", {
    method: "POST",
    headers,
    body: JSON.stringify({
      name: `Thing ${crypto.randomUUID()}`,
      priceCents: 500,
    }),
  });
  const { product } = (await res.json()) as { product: { id: string } };
  return product.id;
}

/** The upload, sent exactly as a browser form would send it. */
async function upload(productId: string, file: File): Promise<Response> {
  const form = new FormData();
  form.append("image", file);
  // Only the cookie: the content-type must be the boundary FormData chooses,
  // and setting it by hand is how a multipart body stops being parseable.
  const cookie = headers.get("cookie");
  return app.request(`http://localhost/api/shop/products/${productId}/media`, {
    method: "POST",
    headers: cookie ? { cookie } : undefined,
    body: form,
  });
}

test("a photograph can be put on a product", async () => {
  const id = await aProduct();
  const res = await upload(
    id,
    new File([PNG], "photo.png", { type: "image/png" }),
  );
  expect(
    res.status,
    `the upload was refused: ${await res.clone().text()}`,
  ).toBe(201);
});

test("and it comes back without a session, because an img tag has none", async () => {
  const id = await aProduct();
  const made = await upload(
    id,
    new File([PNG], "photo.png", { type: "image/png" }),
  );
  expect(made.status).toBe(201);
  const { media } = (await made.json()) as { media: { id: string } };

  const served = await app.request(
    `http://localhost/api/shop/media/${media.id}`,
  );
  expect(served.status).toBe(200);
  expect(served.headers.get("content-type")).toContain("image/");
});

test("something that is not an image is refused, not stored", async () => {
  const id = await aProduct();
  const res = await upload(
    id,
    new File([new TextEncoder().encode("not a picture")], "x.png", {
      type: "image/png",
    }),
  );
  expect(res.status).toBe(400);
});

test("a request carrying no file at all says so", async () => {
  const id = await aProduct();
  const cookie = headers.get("cookie");
  const res = await app.request(
    `http://localhost/api/shop/products/${id}/media`,
    {
      method: "POST",
      headers: cookie ? { cookie } : undefined,
      body: new FormData(),
    },
  );
  expect(res.status).toBe(400);
});
