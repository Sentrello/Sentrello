import { afterAll, beforeAll, expect, test } from "bun:test";
import { auth } from "@sentrello/auth";
import { signUpAsOwner } from "@sentrello/auth/testing";
import { db, eq, schema } from "@sentrello/db";
import { personalDataSources, registerForTest } from "@sentrello/module-sdk";
import proAccounting from "./index";

/**
 * The contractor tax details source is registered by `contractors.ts`, the
 * file that owns `contractorTaxDetails`.
 *
 * These are the tests that matter: a subject-access or erasure request must
 * still work correctly regardless of which file owns the registration, and
 * the registration must never quietly vanish once it has happened.
 */

const suffix = crypto.randomUUID().slice(0, 8);
let freeOrgId: string;
let proOrgId: string;
let headers: Headers;

const source = () => personalDataSources().find((s) => s.id === "accounting");

beforeAll(async () => {
  const pro = registerForTest(proAccounting);

  const signUp = await signUpAsOwner({
    email: `personal-data-${suffix}@example.test`,
    password: "correct-horse-battery-staple",
    name: "Owner",
  });
  const cookie = signUp.headers.get("set-cookie");
  if (!cookie) throw new Error("sign-up returned no session cookie");
  headers = new Headers({ cookie, "content-type": "application/json" });

  const freeOrg = await auth.api.createOrganization({
    body: { name: `Other ${suffix}`, slug: `pd-other-${suffix}` },
    headers,
  });
  if (!freeOrg) throw new Error("could not create the other organization");
  freeOrgId = freeOrg.id;

  const proOrg = await auth.api.createOrganization({
    body: { name: `Books ${suffix}`, slug: `pd-books-${suffix}` },
    headers,
  });
  if (!proOrg) throw new Error("could not create the organization");
  proOrgId = proOrg.id;

  await auth.api.setActiveOrganization({
    body: { organizationId: proOrgId },
    headers,
  });

  // Write a real contractor row through the route, the only way this table is
  // ever written in production.
  const [contact] = await db
    .insert(schema.contacts)
    .values({ organizationId: proOrgId, name: "Sam the joiner" })
    .returning();
  if (!contact) throw new Error("the contact was not written");

  const saved = await pro.request(
    `http://localhost/api/contractors/${contact.id}`,
    {
      method: "PUT",
      headers,
      body: JSON.stringify({
        legalName: "Samuel Carpenter",
        entityType: "sole-proprietor",
        taxId: "123-45-6789",
        addressLine1: "1 High Street",
        city: "Leeds",
        region: "NY",
        postalCode: "10001",
      }),
    },
  );
  if (saved.status !== 200) {
    throw new Error(`could not save contractor details: ${saved.status}`);
  }

  // A contact in the other organisation, which has no contractor row.
  const [freeContact] = await db
    .insert(schema.contacts)
    .values({ organizationId: freeOrgId, name: "Someone else" })
    .returning();
  if (!freeContact) throw new Error("the other contact was not written");
});

afterAll(async () => {
  for (const orgId of [freeOrgId, proOrgId]) {
    await db
      .delete(schema.contractorTaxDetails)
      .where(eq(schema.contractorTaxDetails.organizationId, orgId));
    await db
      .delete(schema.contacts)
      .where(eq(schema.contacts.organizationId, orgId));
    await db
      .delete(schema.securityEvents)
      .where(eq(schema.securityEvents.organizationId, orgId));
    await db
      .delete(schema.member)
      .where(eq(schema.member.organizationId, orgId));
    await db
      .delete(schema.organizations)
      .where(eq(schema.organizations.id, orgId));
  }
});

test("a subject-access request still includes contractor tax details", async () => {
  const registered = source();
  expect(registered).toBeDefined();

  const [contact] = await db
    .select({ id: schema.contacts.id })
    .from(schema.contacts)
    .where(eq(schema.contacts.organizationId, proOrgId));
  if (!contact) throw new Error("no contact to look up");

  const records = await registered?.export(proOrgId, { id: contact.id });
  expect(records).toHaveLength(1);
  expect(records?.[0]?.kind).toBe("Contractor tax details");
  expect(records?.[0]?.data.legalName).toBe("Samuel Carpenter");
  // Sealed everywhere else in the platform; an access request does not
  // re-expose it either.
  expect(records?.[0]?.data.taxId).toBe(
    "held, not shown — ask if they need it",
  );
});

test("an erasure request still accounts for contractor tax details, kept rather than silently missing", () => {
  const registered = source();
  expect(registered).toBeDefined();

  // No `erase`: the retention obligation is the business's own and cannot be
  // waived by the person asking. What matters for compliance is that the
  // source is registered at all — so the erasure sweep in
  // `@sentrello/module-settings`'s /api/privacy/erase reports it as kept,
  // with a reason, rather than never mentioning it.
  expect(registered?.erase).toBeUndefined();
  expect(registered?.label).toBe("Contractor tax details");
  expect(registered?.retention.length).toBeGreaterThan(0);
});
