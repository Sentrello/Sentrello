import { afterAll, beforeAll, expect, test } from "bun:test";
import { auth } from "@sentrello/auth";
import { signUpAsOwner } from "@sentrello/auth/testing";
import { db, eq, schema } from "@sentrello/db";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import { setModuleEnabled } from "@sentrello/db/modules";
import { dropOrganization, makeOrganization } from "@sentrello/db/testing";
import { registerForTest } from "@sentrello/module-sdk";
import links from "./index";
import { customers } from "./schema";

/**
 * The CRM contact a conversion names, which nothing had ever checked.
 *
 * A business's own back end posts a signup to `/api/links/track/lead`, and it
 * may say which CRM contact the person is — the one thread between "this link
 * earned a customer" and the customer record the rest of the platform knows
 * about. `ownedContact` validates it, and no test anywhere touched it.
 *
 * What makes that worth a test rather than a shrug is what the check is *for*.
 * The caller is outside this instance, authenticated by a tracking key and
 * nothing else, and a contact id is somebody else's primary key. Written
 * unvalidated it would let one business point its conversions at another's
 * customer records — and the failure would be silent on both sides, because
 * nothing in either business's screens reads the column yet.
 *
 * So: a contact of the business's own is kept, and anything else becomes null
 * rather than an error. Null deliberately — the lead is the thing being
 * recorded, and losing a signup because a caller sent a stale id would trade a
 * real fault for a worse one.
 */
const suffix = crypto.randomUUID().slice(0, 8);
const app = registerForTest(links);
const email = `conv-contact-${suffix}@example.test`;
const OTHER_ORG = `conv-other-${suffix}`;

let orgId: string;
let headers: Headers;
let ours: string;
let theirs: string;
let key: string;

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
    body: { name: `Conv ${suffix}`, slug: `conv-${suffix}` },
    headers,
  });
  if (!org) throw new Error("could not create organization");
  orgId = org.id;
  await auth.api.setActiveOrganization({
    body: { organizationId: orgId },
    headers,
  });

  const issued = await app.request("http://localhost/api/links/tracking-key", {
    method: "POST",
    headers,
  });
  key = ((await issued.json()) as { trackingKey: string }).trackingKey;

  const [mine] = await db
    .insert(schema.contacts)
    .values({ organizationId: orgId, name: "Our Customer" })
    .returning();
  ours = mine?.id ?? "";

  // A second business, with a contact of its own. The whole point of the
  // check is that this id must not stick to our conversion.
  await makeOrganization(OTHER_ORG);
  const [other] = await db
    .insert(schema.contacts)
    .values({ organizationId: OTHER_ORG, name: "Somebody Else's Customer" })
    .returning();
  theirs = other?.id ?? "";
});

afterAll(async () => {
  await db.delete(customers).where(eq(customers.organizationId, orgId));
  await db
    .delete(schema.contacts)
    .where(eq(schema.contacts.organizationId, orgId));
  await dropOrganization(OTHER_ORG);
  await db.delete(schema.member).where(eq(schema.member.organizationId, orgId));
  await db
    .delete(schema.organizations)
    .where(eq(schema.organizations.id, orgId));
  await db.delete(schema.user).where(eq(schema.user.email, email));
});

/** A signup, the way a business's own back end posts one. */
async function lead(customerId: string, contactId: unknown) {
  const res = await app.request("http://localhost/api/links/track/lead", {
    method: "POST",
    headers: {
      authorization: `Bearer ${key}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ customerId, contactId }),
  });
  /*
   * The status carries the id in the message deliberately. Three of these run
   * in one test, and "expected 201, got 404" without the id sends whoever reads
   * the failure to the wrong one.
   */
  expect(`${customerId}: ${res.status}`).toBe(`${customerId}: 201`);
  const [row] = await db
    .select({ contactId: customers.contactId })
    .from(customers)
    .where(eq(customers.externalId, customerId));
  return row?.contactId ?? null;
}

test("a conversion can name one of the business's own contacts", async () => {
  expect(await lead(`mine-${suffix}`, ours)).toBe(ours);
});

test("links put away under Modules record no conversion for a key either", async () => {
  const report = () =>
    app.request("http://localhost/api/links/track/lead", {
      method: "POST",
      headers: {
        authorization: `Bearer ${key}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ customerId: `away-${suffix}` }),
    });
  await setModuleEnabled(orgId, "links", false);
  try {
    expect((await report()).status).toBe(401);
    const kept = await db
      .select({ id: customers.id })
      .from(customers)
      .where(eq(customers.externalId, `away-${suffix}`));
    expect(kept).toHaveLength(0);
  } finally {
    await setModuleEnabled(orgId, "links", true);
  }
  expect((await report()).status).toBe(201);
});

test("another business's contact does not stick to it", async () => {
  // The id is real, and it is not theirs to point at. Recorded as unattributed
  // rather than refused: the signup is what matters and it did happen.
  expect(await lead(`stolen-${suffix}`, theirs)).toBeNull();
});

test("an id that is nobody's, and no id at all, are both simply nothing", async () => {
  expect(await lead(`nobody-${suffix}`, crypto.randomUUID())).toBeNull();
  expect(await lead(`silent-${suffix}`, undefined)).toBeNull();
  // Not a uuid at all, which is the shape a caller sends when it has confused
  // its own customer id for ours.
  expect(await lead(`rubbish-${suffix}`, "not-an-id")).toBeNull();
});

/**
 * A figure too big for where it is kept: a sale's amount is a 32-bit column,
 * and one past $21,474,836.47 reached Postgres as "integer out of range" and
 * answered the business's back end with a server error, which it retries.
 */
test("a sale past what a column keeps is refused by name, not with a server error", async () => {
  await lead("whale", null);
  const res = await app.request("http://localhost/api/links/track/sale", {
    method: "POST",
    headers: {
      authorization: `Bearer ${key}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ customerId: "whale", amountCents: 3_000_000_000 }),
  });
  expect(res.status).toBe(400);
  expect(JSON.stringify(await res.json())).toContain("amountCents");
});
