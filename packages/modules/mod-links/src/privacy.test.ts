import { afterAll, beforeAll, expect, test } from "bun:test";
import { auth } from "@sentrello/auth";
import { signUpAsOwner } from "@sentrello/auth/testing";
import { db, eq, schema } from "@sentrello/db";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import { personalDataSources, registerForTest } from "@sentrello/module-sdk";
import links from "./index";
import { clicks, customers } from "./schema";

/**
 * What this module answers when somebody asks what is held about them.
 *
 * It answered wrongly until 2026-09-27, and the reason is worth keeping:
 * the handler was written when this module held nothing but records of
 * visits, and it said so out loud — "these are records of visits and can
 * only be found by IP address". Then conversion tracking arrived,
 * `/track/lead` began writing a name and an email into `links.customers`,
 * and nobody went back to the sentence. A subject access request against a
 * live instance would have exported nothing and erased nothing, while the
 * business held that person's name and email.
 *
 * Two halves, and they are answered differently on purpose. A *lead* is a
 * person: matched by email or by the CRM contact, exported in full, and
 * erased by taking the person off the row while the row stays — the
 * business's own record that a campaign produced a customer is still true
 * once the name is gone. A *click* is not: it can only be found by address,
 * and a list of "visits from this IP" is as often a household or an office
 * as it is a person.
 */
const suffix = crypto.randomUUID().slice(0, 8);
process.env.SENTRELLO_SECRET_KEY ||= `test-secret-${suffix}`;
const app = registerForTest(links);

let headers: Headers;
let orgId: string;

/** The registration this module makes with the platform. */
function source() {
  const registered = personalDataSources().find((s) => s.moduleId === "links");
  if (!registered)
    throw new Error("the links module registered no data source");
  return registered;
}

beforeAll(async () => {
  await runModuleMigrations(
    `${import.meta.dir}/../drizzle`,
    "__drizzle_migrations_pro_links",
  );

  const signUp = await signUpAsOwner({
    email: `linkprivacy-${suffix}@x.test`,
    password: "correct-horse-battery-staple",
    name: "Owner",
  });
  const cookie = signUp.headers.get("set-cookie");
  if (!cookie) throw new Error("sign-up returned no session cookie");
  headers = new Headers({ cookie, "content-type": "application/json" });

  const org = await auth.api.createOrganization({
    body: { name: `LinkPrivacy ${suffix}`, slug: `linkprivacy-${suffix}` },
    headers,
  });
  if (!org) throw new Error("could not create organization");
  orgId = org.id;

  await db.insert(customers).values({
    organizationId: orgId,
    externalId: `cust-${suffix}`,
    name: "Dana Reyes",
    email: "dana@example.test",
  });
});

afterAll(async () => {
  for (const t of [customers, clicks]) {
    await db.delete(t).where(eq(t.organizationId, orgId));
  }
  await db.delete(schema.member).where(eq(schema.member.organizationId, orgId));
  await db
    .delete(schema.organizations)
    .where(eq(schema.organizations.id, orgId));
});

test("a lead is exported, by the email the request arrived with", async () => {
  const records = await source().export(orgId, { email: "dana@example.test" });
  expect(records).toHaveLength(1);
  expect(records[0]?.data.name).toBe("Dana Reyes");
  expect(records[0]?.data.email).toBe("dana@example.test");
});

/** The mistake that would hand somebody else's records over. */
test("a request with nothing to match on matches nobody", async () => {
  expect(await source().export(orgId, {})).toEqual([]);
  expect(await source().export(orgId, { address: "203.0.113.9" })).toEqual([]);
});

test("erasing takes the person off the lead and leaves the attribution", async () => {
  const outcome = await source().erase?.(orgId, {
    email: "dana@example.test",
  });
  expect(outcome?.removed.join(" ")).toContain("name and email");

  const [row] = await db
    .select()
    .from(customers)
    .where(eq(customers.organizationId, orgId));
  // The person is gone.
  expect(row?.name).toBeNull();
  expect(row?.email).toBeNull();
  // The record that a campaign produced a customer is not.
  expect(row?.externalId).toBe(`cust-${suffix}`);
});

/**
 * And the sentence a business copies into its own privacy notice has to
 * mention the thing it holds. It described addresses on clicks and nothing
 * else, while a name and an email sat in another table.
 */
test("the retention sentence says a name and an email are kept too", () => {
  const { retention } = source();
  const said = typeof retention === "function" ? retention(null) : retention;
  expect(said).toContain("name and email");
});
