import { afterAll, beforeAll, expect, test } from "bun:test";
import { auth } from "@sentrello/auth";
import { memberWith, signUpAsOwner } from "@sentrello/auth/testing";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import { dropOrganization, dropUsers } from "@sentrello/db/testing";
import {
  createModuleApp,
  registerForTest,
  type SentrelloModule,
} from "@sentrello/module-sdk";

/**
 * Where a module's data goes, and what it holds the keys to, is an
 * administrator's decision.
 *
 * Every route here stores a credential or points the business's records at
 * another address. Each asked only for the module's own verb, which a
 * marketing assistant or a member of staff holds to do their ordinary work,
 * so any of them could connect the module to an outside service of their
 * own choosing. They now ask for `settings: update` as well.
 */

const suffix = crypto.randomUUID().slice(0, 8);
process.env.SENTRELLO_SECRET_KEY ||= `test-secret-${suffix}`;
const ownerEmail = `creds-owner-${suffix}@example.test`;
const memberEmail = `creds-member-${suffix}@example.test`;
const MODULES = `${import.meta.dir}/../../../packages/modules`;

const app = createModuleApp();
/*
 * By name, the way the host loads them: a static import would pull each
 * module's own ambient declarations into this package's type check.
 */
for (const name of [
  "@sentrello/module-invoicing",
  "@sentrello/module-accounting",
  "@sentrello/mod-docs",
  "@sentrello/mod-links",
  "@sentrello/mod-seo",
  "@sentrello/mod-newsletter",
  "@sentrello/mod-scheduling",
  "@sentrello/pro-core",
]) {
  const loaded = (await import(name)) as { default: SentrelloModule };
  registerForTest(loaded.default, app);
}

let orgId: string;
let owner: Headers;
let member: Headers;

const NOBODY = "00000000-0000-4000-8000-000000000000";

/** Every gated write, with a body that is enough to get past the door. */
const GATED: [method: string, path: string, body?: unknown][] = [
  ["PUT", "/api/einvoice/connection", {}],
  ["DELETE", "/api/einvoice/connection"],
  ["POST", "/api/accounting/mtd/authorise", {}],
  ["POST", "/api/accounting/mtd/finish", {}],
  ["DELETE", "/api/accounting/mtd"],
  ["PUT", "/api/docs/connection", {}],
  ["POST", "/api/links/webhooks", {}],
  ["DELETE", `/api/links/webhooks/${NOBODY}`],
  ["POST", "/api/links/tracking-key", {}],
  ["PUT", "/api/seo/settings/account", {}],
  ["DELETE", "/api/seo/settings/account"],
  ["POST", "/api/seo/agent-key", {}],
  ["DELETE", "/api/seo/agent-key"],
  ["POST", "/api/newsletter/smtp", {}],
  ["PATCH", `/api/newsletter/smtp/${NOBODY}`, {}],
  ["DELETE", `/api/newsletter/smtp/${NOBODY}`],
  ["POST", "/api/newsletter/transactional-key", {}],
  ["PUT", "/api/newsletter/settings", { bounceWebhookKey: "a-signing-key" }],
  ["PUT", "/api/newsletter/settings", { bounceWebhookKey: null }],
  ["POST", "/api/scheduling/calendars", {}],
  ["DELETE", `/api/scheduling/calendars/${NOBODY}`],
  ["POST", "/api/scheduling/calendar", {}],
  ["PUT", "/api/mailbox/apps/google/live", {}],
  ["POST", "/api/mailbox/connect/google", {}],
  ["PATCH", `/api/mailbox/connections/${NOBODY}`, {}],
  ["DELETE", `/api/mailbox/connections/${NOBODY}`],
];

function ask(h: Headers, method: string, path: string, body?: unknown) {
  return app.request(`http://localhost${path}`, {
    method,
    headers: h,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

beforeAll(async () => {
  for (const [dir, table] of [
    ["mod-docs", "__drizzle_migrations_docs"],
    ["mod-links", "__drizzle_migrations_pro_links"],
    ["mod-seo", "__drizzle_migrations_mod_seo"],
    ["mod-newsletter", "__drizzle_migrations_newsletter"],
    ["mod-scheduling", "__drizzle_migrations_scheduling"],
    ["pro-core", "__drizzle_migrations_pro_core"],
  ] as const) {
    await runModuleMigrations(`${MODULES}/${dir}/drizzle`, table);
  }

  const signUp = await signUpAsOwner({
    email: ownerEmail,
    password: "correct-horse-battery-staple",
    name: "Owner",
  });
  const cookie = signUp.headers.get("set-cookie");
  if (!cookie) throw new Error("sign-up returned no session cookie");
  owner = new Headers({ cookie, "content-type": "application/json" });
  const org = await auth.api.createOrganization({
    body: { name: `Credentials ${suffix}`, slug: `credentials-${suffix}` },
    headers: owner,
  });
  if (!org) throw new Error("could not create organization");
  orgId = org.id;
  await auth.api.setActiveOrganization({
    body: { organizationId: orgId },
    headers: owner,
  });

  // Every module verb these routes asked for before, and settings to read.
  member = (
    await memberWith({
      organizationId: orgId,
      ownerHeaders: owner,
      email: memberEmail,
      permission: {
        invoicing: ["read", "update"],
        bookkeeping: ["read", "update"],
        docs: ["read", "update"],
        links: ["read", "update"],
        seo: ["read", "update"],
        newsletter: ["read", "update"],
        scheduling: ["read", "update"],
        crm: ["read", "update", "manage"],
        settings: ["read"],
      },
    })
  ).headers;
});

afterAll(async () => {
  await dropOrganization(orgId);
  await dropUsers(ownerEmail, memberEmail);
});

test("the module's own verb no longer connects it to anything", async () => {
  const letThrough: string[] = [];
  for (const [method, path, body] of GATED) {
    const res = await ask(member, method, path, body);
    if (res.status !== 403) letThrough.push(`${method} ${path} ${res.status}`);
  }
  expect(letThrough).toEqual([]);
});

/*
 * Past the door and answered by the route itself: most of these bodies are
 * deliberately incomplete, so a 400 or a 404 is the route doing its job, and
 * only a refusal or a crash is a failure.
 */
test("an owner is still let through every one of them", async () => {
  const refused: string[] = [];
  for (const [method, path, body] of GATED) {
    const res = await ask(owner, method, path, body);
    if (res.status === 403 || res.status >= 500) {
      refused.push(`${method} ${path} ${res.status}`);
    }
  }
  expect(refused).toEqual([]);
});

test("the module's ordinary preferences stay with its own verb", async () => {
  // The newsletter's settings without the key are the list's own business.
  const res = await ask(member, "PUT", "/api/newsletter/settings", {});
  expect(res.status).toBe(200);
});
