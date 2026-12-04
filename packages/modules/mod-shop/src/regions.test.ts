import { afterAll, beforeAll, expect, test } from "bun:test";
import { auth } from "@sentrello/auth";
import { signUpAsOwner } from "@sentrello/auth/testing";
import { db, eq, inArray, schema } from "@sentrello/db";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import { registerForTest } from "@sentrello/module-sdk";
import shop from "./index";
import { shopRegions, shopSettings } from "./schema";

/**
 * Where the shop sells, and in what money.
 *
 * A region groups countries and names the currency a buyer in them is priced
 * in. **Nothing could create one.** No route, no screen, no migration and no
 * seed — only a test, in another file, writing the row by hand. So `regionFor`
 * returned null for every shop in existence, every buyer was priced in the
 * shop's own currency, and the per-currency prices a variant can carry could
 * never be chosen for anybody. The site sells "a price per currency per
 * variant" and this product has four markets, three of them not in dollars.
 *
 * The onboarding step *Say where you deliver to* had been asking for this since
 * the module shipped, and pointed at a screen with no control on it.
 */
const suffix = crypto.randomUUID().slice(0, 8);
const email = `regions-${suffix}@x.test`;
const stranger = `regions-other-${suffix}@x.test`;
const app = registerForTest(shop);

let headers: Headers;
let orgId: string;

const req = (path: string, init?: RequestInit) =>
  app.request(`http://localhost${path}`, { headers, ...init });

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
    body: { name: `Regions ${suffix}`, slug: `regions-${suffix}` },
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
  for (const t of [shopRegions, shopSettings]) {
    await db.delete(t).where(eq(t.organizationId, orgId));
  }
  await db.delete(schema.member).where(eq(schema.member.organizationId, orgId));
  await db
    .delete(schema.organizations)
    .where(eq(schema.organizations.id, orgId));
  const users = await db
    .select({ id: schema.user.id })
    .from(schema.user)
    .where(inArray(schema.user.email, [email, stranger]));
  for (const { id } of users) {
    await db.delete(schema.session).where(eq(schema.session.userId, id));
    await db.delete(schema.account).where(eq(schema.account.userId, id));
    await db.delete(schema.user).where(eq(schema.user.id, id));
  }
});

const make = (body: Record<string, unknown>) =>
  req("/api/shop/regions", { method: "POST", body: JSON.stringify(body) });

test("a shop starts with none, which is the ordinary case", async () => {
  const res = await req("/api/shop/regions");
  expect(res.status).toBe(200);
  expect(((await res.json()) as { regions: unknown[] }).regions).toEqual([]);
});

test("a region can be made, and the first one is the default", async () => {
  // A country that is not a code is refused by name. It used to be dropped
  // with a 201, and the region sold to fewer places than it was told to.
  const typo = await make({
    name: "The euro states",
    currency: "eur",
    countries: ["de", "FR", "nl", "not-a-country"],
  });
  expect(typo.status).toBe(400);
  expect(((await typo.json()) as { error: string }).error).toContain(
    "countries[3]",
  );

  const res = await make({
    name: "The euro states",
    currency: "eur",
    countries: ["de", "FR", "nl"],
  });
  expect(res.status).toBe(201);
  const { region } = (await res.json()) as {
    region: {
      id: string;
      currency: string;
      countries: string[];
      isDefault: boolean;
    };
  };
  // Upper-cased, because a currency is a code and "eur" is a typo of one.
  expect(region.currency).toBe("EUR");
  // Two letters or nothing: a country list with rubbish in it prices nobody.
  expect(region.countries).toEqual(["DE", "FR", "NL"]);
  // The first region answers for a buyer from a country nobody listed.
  expect(region.isDefault).toBe(true);
});

test("a currency is demanded rather than guessed", async () => {
  /*
   * Three of the four markets this product sells into are not in dollars, and a
   * currency defaulted here is one the price, the tax and the ledger entry all
   * inherit silently.
   */
  for (const body of [
    { name: "No money named" },
    { name: "Nonsense", currency: "euros" },
    { name: "Empty", currency: "" },
  ]) {
    const res = await make(body);
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toContain(
      "currency",
    );
  }
  // A name is required too, and says so rather than saving an untitled row.
  const nameless = await make({ currency: "GBP" });
  expect(nameless.status).toBe(400);
});

test("exactly one default, however it is moved", async () => {
  const second = await make({
    name: "The United Kingdom",
    currency: "GBP",
    countries: ["GB"],
  });
  const { region } = (await second.json()) as { region: { id: string } };

  // A second region does not steal the default by existing.
  let rows = await db
    .select()
    .from(shopRegions)
    .where(eq(shopRegions.organizationId, orgId));
  expect(rows.filter((r) => r.isDefault)).toHaveLength(1);

  const moved = await req(`/api/shop/regions/${region.id}`, {
    method: "PATCH",
    body: JSON.stringify({ isDefault: true }),
  });
  expect(moved.status).toBe(200);

  rows = await db
    .select()
    .from(shopRegions)
    .where(eq(shopRegions.organizationId, orgId));
  expect(rows.filter((r) => r.isDefault)).toHaveLength(1);
  expect(rows.find((r) => r.isDefault)?.id).toBe(region.id);
});

test("renaming one leaves its currency and countries alone", async () => {
  const [first] = await db
    .select()
    .from(shopRegions)
    .where(eq(shopRegions.organizationId, orgId));
  if (!first) throw new Error("no region to rename");

  const res = await req(`/api/shop/regions/${first.id}`, {
    method: "PATCH",
    body: JSON.stringify({ name: "The eurozone" }),
  });
  expect(res.status).toBe(200);
  const { region } = (await res.json()) as {
    region: { name: string; currency: string; countries: string[] };
  };
  expect(region.name).toBe("The eurozone");
  expect(region.currency).toBe(first.currency);
  expect(region.countries).toEqual(first.countries);
});

test("deleting the default hands it to what is left", async () => {
  const rows = await db
    .select()
    .from(shopRegions)
    .where(eq(shopRegions.organizationId, orgId));
  const current = rows.find((r) => r.isDefault);
  if (!current) throw new Error("no default to delete");

  const res = await req(`/api/shop/regions/${current.id}`, {
    method: "DELETE",
  });
  expect(res.status).toBe(200);

  const left = await db
    .select()
    .from(shopRegions)
    .where(eq(shopRegions.organizationId, orgId));
  expect(left).toHaveLength(rows.length - 1);
  // Somebody has to answer for an unlisted buyer, so the survivor takes it.
  expect(left.filter((r) => r.isDefault)).toHaveLength(1);
});

test("another business cannot see or touch them", async () => {
  const signUp = await signUpAsOwner({
    email: stranger,
    password: "correct-horse-battery-staple",
    name: "Stranger",
  });
  const cookie = signUp.headers.get("set-cookie");
  if (!cookie) throw new Error("no cookie");
  const theirs = new Headers({ cookie, "content-type": "application/json" });
  const org = await auth.api.createOrganization({
    body: { name: `Other ${suffix}`, slug: `regions-other-${suffix}` },
    headers: theirs,
  });
  if (!org) throw new Error("no organization");
  await auth.api.setActiveOrganization({
    body: { organizationId: org.id },
    headers: theirs,
  });

  const mine = await db
    .select()
    .from(shopRegions)
    .where(eq(shopRegions.organizationId, orgId));
  const target = mine[0];
  if (!target) throw new Error("no region of ours to aim at");

  const list = await app.request("http://localhost/api/shop/regions", {
    headers: theirs,
  });
  expect(((await list.json()) as { regions: unknown[] }).regions).toEqual([]);

  const patch = await app.request(
    `http://localhost/api/shop/regions/${target.id}`,
    {
      method: "PATCH",
      headers: theirs,
      body: JSON.stringify({ name: "Taken" }),
    },
  );
  expect(patch.status).toBe(404);

  const gone = await app.request(
    `http://localhost/api/shop/regions/${target.id}`,
    { method: "DELETE", headers: theirs },
  );
  expect(gone.status).toBe(404);

  // And ours is untouched by either attempt.
  const [after] = await db
    .select()
    .from(shopRegions)
    .where(eq(shopRegions.id, target.id));
  expect(after?.name).toBe(target.name);

  for (const t of [shopRegions, shopSettings]) {
    await db.delete(t).where(eq(t.organizationId, org.id));
  }
  await db
    .delete(schema.member)
    .where(eq(schema.member.organizationId, org.id));
  await db
    .delete(schema.organizations)
    .where(eq(schema.organizations.id, org.id));
});

/**
 * A region's edit refuses what it would otherwise quietly keep.
 *
 * An emptied name kept the old one, `isDefault: false` changed nothing, and
 * a country that is not a code was dropped — each with a 200.
 */
test("a region's edit refuses an empty name, a demotion and a country that is not a code", async () => {
  const made = await make({
    name: `Edited ${suffix}`,
    currency: "GBP",
    countries: ["GB"],
  });
  const { region } = (await made.json()) as { region: { id: string } };
  await req(`/api/shop/regions/${region.id}`, {
    method: "PATCH",
    body: JSON.stringify({ isDefault: true }),
  });
  for (const [field, body] of [
    ["name", { currency: "GBP", name: "  " }],
    ["isDefault", { isDefault: false }],
    ["countries[1]", { countries: ["GB", "England"] }],
  ] as const) {
    const res = await req(`/api/shop/regions/${region.id}`, {
      method: "PATCH",
      body: JSON.stringify(body),
    });
    expect([field, res.status]).toEqual([field, 400]);
    expect(((await res.json()) as { error: string }).error).toContain(field);
  }
});
