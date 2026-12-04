import { afterAll, beforeAll, expect, test } from "bun:test";
import { auth } from "@sentrello/auth";
import { signUpAsOwner } from "@sentrello/auth/testing";
import { db, eq, schema } from "@sentrello/db";
import { createModuleApp, registerForTest } from "@sentrello/module-sdk";
import proCore from "./index";

/**
 * Defining custom fields is the paid half of the feature; the Free half
 * stores and returns values against whatever is defined. So what these pin
 * is the write: a definition lands on the business's own settings row, a bad
 * one is refused without half-saving, and the route stops existing the
 * moment the licence does.
 */
const suffix = crypto.randomUUID().slice(0, 8);
const email = `crmfields-${suffix}@example.test`;
const app = createModuleApp();

let orgId: string;
let headers: Headers;

const boiler = {
  id: "boiler_model",
  label: "Boiler model",
  type: "text" as const,
  appliesTo: "contact",
};

const put = (to: typeof app, customFields: unknown) =>
  to.request("http://localhost/api/crm/custom-fields", {
    method: "PUT",
    headers,
    body: JSON.stringify({ customFields }),
  });

beforeAll(async () => {
  registerForTest(proCore, app);

  const signUp = await signUpAsOwner({
    email,
    password: "correct-horse-battery-staple",
    name: "Owner",
  });
  const cookie = signUp.headers.get("set-cookie");
  if (!cookie) throw new Error("sign-up returned no session cookie");
  headers = new Headers({ cookie, "content-type": "application/json" });

  const org = await auth.api.createOrganization({
    body: { name: `CrmFields ${suffix}`, slug: `crmfields-${suffix}` },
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
  await db
    .delete(schema.crmSettings)
    .where(eq(schema.crmSettings.organizationId, orgId));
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

test("a definition lands on the row, and only touches the fields", async () => {
  // The pipeline is already on the same row. Writing a field must not be a
  // second way of writing the board.
  await db.insert(schema.crmSettings).values({
    organizationId: orgId,
    dealStages: [{ id: "quote", label: "Quote" }],
  });

  const res = await put(app, [boiler]);
  expect(res.status).toBe(200);
  expect((await res.json()) as Record<string, unknown>).toEqual({
    customFields: [boiler],
  });

  const [row] = await db
    .select()
    .from(schema.crmSettings)
    .where(eq(schema.crmSettings.organizationId, orgId));
  expect(row?.customFields).toEqual([boiler]);
  expect(row?.dealStages).toEqual([{ id: "quote", label: "Quote" }]);
});

test("a bad field definition is refused and changes nothing", async () => {
  // A list with nothing to choose is a field nobody can fill in.
  const res = await put(app, [
    { label: "Access", type: "select", options: [], appliesTo: "contact" },
  ]);
  expect(res.status).toBe(400);

  // And a subject the CRM has no records for. "invoice" is real elsewhere in
  // the product, which is exactly why it must be refused here — the value
  // would be stored and no CRM form would ever show it again.
  const wrongSubject = await put(app, [
    { label: "PO number", type: "text", appliesTo: "invoice" },
  ]);
  expect(wrongSubject.status).toBe(400);

  const [row] = await db
    .select({ customFields: schema.crmSettings.customFields })
    .from(schema.crmSettings)
    .where(eq(schema.crmSettings.organizationId, orgId));
  expect(row?.customFields).toEqual([boiler]);
});

/**
 * The route, gone on an unentitled instance.
 *
 * Checked with `entitled` forced false — an entitled-then-lapsed instance,
 * since a never-entitled boot never runs `register()` at all. 404 rather
 * than 403, so nothing about an instance's licence is inferable from the
 * shape of the refusal.
 */
test("defining a field does not exist without entitlement", async () => {
  const lapsed = registerForTest(proCore, createModuleApp(), () => false);
  const refused = await put(lapsed, [boiler]);
  expect(refused.status).toBe(404);

  // And the same request on the entitled app is answered, so the refusal
  // above is about the licence rather than about a route that never worked.
  const allowed = await put(app, [boiler]);
  expect(allowed.status).toBe(200);
});
