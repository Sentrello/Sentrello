import { afterAll, beforeAll, expect, test } from "bun:test";
import { auth } from "@sentrello/auth";
import { signUpAsOwner } from "@sentrello/auth/testing";
import { db, eq, schema } from "@sentrello/db";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import { registerForTest } from "@sentrello/module-sdk";
import links from "./index";
import { clicks, events, link as linkTable } from "./schema";

/**
 * A lead the platform's own form produced, counted in the funnel.
 *
 * The module's whole argument is that a shortener answers "how many clicks"
 * and this answers "how many of them became customers". Until 2026-09-28 a
 * lead reached the funnel by exactly one route: an API a business's
 * **external** back end had to call with a tracking key. So a business using
 * the platform's own embedded form — the one thing here that is ours end to
 * end — had a funnel that counted clicks and never a lead.
 *
 * The redirect already put the click id on the destination URL; Core now
 * stores what the embed carried back, and the join is made here because that
 * is the only direction that can work: Core knows nothing about this module.
 */
const suffix = crypto.randomUUID().slice(0, 8);
const app = registerForTest(links);
let orgId: string;
let headers: Headers;
let linkId: string;
let formId: string;

const CLICKED = `click-${suffix}`;
const ALSO_CLICKED = `click-two-${suffix}`;

beforeAll(async () => {
  await runModuleMigrations(
    `${import.meta.dir}/../drizzle`,
    "__drizzle_migrations_pro_links",
  );
  const signUp = await signUpAsOwner({
    email: `funnel-${suffix}@example.test`,
    password: "correct-horse-battery-staple",
    name: "Owner",
  });
  const cookie = signUp.headers.get("set-cookie");
  if (!cookie) throw new Error("sign-up returned no session cookie");
  headers = new Headers({ cookie, "content-type": "application/json" });

  const org = await auth.api.createOrganization({
    body: { name: `Funnel ${suffix}`, slug: `funnel-${suffix}` },
    headers,
  });
  if (!org) throw new Error("could not create organization");
  orgId = org.id;
  await auth.api.setActiveOrganization({
    body: { organizationId: orgId },
    headers,
  });

  const [made] = await db
    .insert(linkTable)
    .values({
      organizationId: orgId,
      key: `spring-${suffix}`,
      url: "https://example.test/spring",
    })
    .returning();
  linkId = made?.id ?? "";

  // Two people followed it.
  for (const clickId of [CLICKED, ALSO_CLICKED]) {
    await db.insert(clicks).values({
      organizationId: orgId,
      linkId,
      clickId,
      visitorHash: clickId,
      // Not a robot: the funnel excludes those, and a click with no device
      // at all is excluded with them.
      device: "desktop",
    });
  }

  const [form] = await db
    .insert(schema.forms)
    .values({
      organizationId: orgId,
      name: "Get in touch",
      kind: "contact",
      key: `key-${suffix}`,
    })
    .returning();
  formId = form?.id ?? "";
});

afterAll(async () => {
  await db.delete(schema.member).where(eq(schema.member.organizationId, orgId));
  await db
    .delete(schema.organizations)
    .where(eq(schema.organizations.id, orgId));
  await db
    .delete(schema.user)
    .where(eq(schema.user.email, `funnel-${suffix}@example.test`));
});

const funnel = async () => {
  const res = await app.request("http://localhost/api/links/analytics/funnel", {
    headers,
  });
  expect(res.status).toBe(200);
  return (await res.json()) as { clicks: number; leads: number };
};

test("a form submission carrying a click is a lead in the funnel", async () => {
  const before = await funnel();
  expect(before.clicks).toBe(2);
  expect(before.leads).toBe(0);

  await db.insert(schema.formSubmissions).values({
    organizationId: orgId,
    formId,
    payload: { message: "I saw your post" },
    clickId: CLICKED,
  });

  const after = await funnel();
  expect(after.leads).toBe(1);

  /*
   * And a submission that arrived by some other route is not one.
   *
   * A business takes enquiries from people who never touched a link, and
   * counting those would make every funnel look perfect.
   */
  await db.insert(schema.formSubmissions).values({
    organizationId: orgId,
    formId,
    payload: { message: "Found you myself" },
  });
  expect((await funnel()).leads).toBe(1);
});

test("a business doing both does not see its leads doubled", async () => {
  // The same visit reported through the API as well, which is what a business
  // running its own back end beside the platform's form would do.
  await db.insert(events).values({
    organizationId: orgId,
    kind: "lead",
    linkId,
    clickId: ALSO_CLICKED,
    eventName: "Signup",
  });
  await db.insert(schema.formSubmissions).values({
    organizationId: orgId,
    formId,
    payload: { message: "and again" },
    clickId: ALSO_CLICKED,
  });

  // Two leads in total: one from the form, one reported — not three.
  expect((await funnel()).leads).toBe(2);
});
