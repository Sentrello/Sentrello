import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { auth } from "@sentrello/auth";
import { newApiKey } from "@sentrello/auth/api-keys";
import { signUpAsOwner } from "@sentrello/auth/testing";
import { db, eq, schema } from "@sentrello/db";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import type { EmailMessage } from "@sentrello/email";
import { createModuleApp, registerForTest } from "@sentrello/module-sdk";
import newsletter from "./index";
import { newsletterSettings, subscribers, templates } from "./schema";
import { deliverForTest } from "./transactional";

/**
 * The transactional send: a machine posts a template name and an address,
 * and one message goes out.
 *
 * The property this file exists to hold is the consent boundary. This route
 * is the one door mail leaves through without the campaign machinery's
 * consent checks, so every way of pointing it at more than one person who
 * acted — a list parameter, a campaign template, a blocklisted address —
 * must be refused, visibly, with the reason.
 */

const suffix = crypto.randomUUID().slice(0, 8);
const email = `newstx-${suffix}@example.test`;
const app = registerForTest(newsletter);

let orgId: string;
let headers: Headers;
let key: string;

/** What the wire would have carried. */
let delivered: EmailMessage[] = [];

const send = (body: unknown, auth?: string) =>
  app.request("http://localhost/api/newsletter/transactional", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(auth ? { authorization: `Bearer ${auth}` } : {}),
    },
    body: JSON.stringify(body),
  });

let smtpWasSet = false;

beforeAll(async () => {
  /*
   * Restored afterwards, because this is one process.
   *
   * Bun runs every test file in the same process, so a variable set here is
   * set for the whole repository's suite — and the scheduling reminder sweep,
   * which sends for real when one is configured, then spent its run trying to
   * reach an SMTP server that does not exist. Set it if nobody else has, and
   * put it back.
   */
  smtpWasSet = process.env.SMTP_HOST !== undefined;
  process.env.SMTP_HOST ??= "localhost";
  await runModuleMigrations(
    `${import.meta.dir}/../drizzle`,
    "__drizzle_migrations_newsletter",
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
    body: { name: `News tx ${suffix}`, slug: `news-tx-${suffix}` },
    headers,
  });
  if (!org) throw new Error("could not create organization");
  orgId = org.id;
  await auth.api.setActiveOrganization({
    body: { organizationId: orgId },
    headers,
  });

  // One transactional template and one campaign template, so the boundary
  // between the two kinds has something on both sides.
  for (const t of [
    {
      kind: "transactional",
      name: "Order shipped",
      subject: "Your order {{ attribs.order }} is on its way",
      body: `<!doctype html><html><body>
<p>Hi {{ first_name }},</p>
<p>Order {{ attribs.order }} left for {{ attribs.city }} today.</p>
</body></html>`,
    },
    {
      kind: "campaign",
      name: "Monthly letter",
      body: "<!doctype html><html><body>{{ content }}</body></html>",
    },
  ]) {
    const res = await app.request("http://localhost/api/newsletter/templates", {
      method: "POST",
      headers,
      body: JSON.stringify(t),
    });
    if (res.status !== 201) {
      throw new Error(`could not create template: ${await res.text()}`);
    }
  }

  const made = await app.request(
    "http://localhost/api/newsletter/transactional-key",
    { method: "POST", headers },
  );
  if (made.status !== 200) {
    throw new Error(`could not make a key: ${await made.text()}`);
  }
  key = ((await made.json()) as { key: string }).key;

  deliverForTest(async (msg) => {
    delivered.push(msg);
  });
});

afterEach(() => {
  delivered = [];
});

afterAll(async () => {
  if (!smtpWasSet) process.env.SMTP_HOST = undefined;
  deliverForTest(null);
  await db.delete(templates).where(eq(templates.organizationId, orgId));
  await db.delete(subscribers).where(eq(subscribers.organizationId, orgId));
  await db
    .delete(newsletterSettings)
    .where(eq(newsletterSettings.organizationId, orgId));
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

test("a template sends by name, with the caller's data substituted", async () => {
  const res = await send(
    {
      template: "Order shipped",
      to: `pat-${suffix}@example.test`,
      name: "Pat Doe",
      data: { order: "1042", city: "Reno" },
    },
    key,
  );
  expect(res.status).toBe(200);

  expect(delivered).toHaveLength(1);
  const msg = delivered[0];
  expect(msg?.to).toBe(`pat-${suffix}@example.test`);
  // The subject is the template's own, filled from the same data.
  expect(msg?.subject).toBe("Your order 1042 is on its way");
  expect(msg?.html).toContain("Hi Pat,");
  expect(msg?.html).toContain("left for Reno today");
  // No pixel and no rewritten links: tracking is a marketing obligation and
  // this message is not marketing.
  expect(msg?.html).not.toContain("/newsletter/view/");
  expect(msg?.html).not.toContain("/newsletter/click/");
});

test("a value is escaped on the way in, not trusted as HTML", async () => {
  await send(
    {
      template: "Order shipped",
      to: `pat-${suffix}@example.test`,
      data: { order: "<script>alert(1)</script>", city: "Reno" },
    },
    key,
  );
  expect(delivered[0]?.html).not.toContain("<script>");
  expect(delivered[0]?.html).toContain("&lt;script&gt;");
});

test("a template name nobody has fails cleanly, and nothing goes", async () => {
  const res = await send(
    { template: "No such thing", to: `pat-${suffix}@example.test` },
    key,
  );
  expect(res.status).toBe(404);
  expect(((await res.json()) as { error: string }).error).toContain(
    "No such thing",
  );
  expect(delivered).toHaveLength(0);
});

test("a campaign template does not send through the transactional door", async () => {
  const res = await send(
    { template: "Monthly letter", to: `pat-${suffix}@example.test` },
    key,
  );
  expect(res.status).toBe(400);
  const { error } = (await res.json()) as { error: string };
  expect(error).toContain("campaign");
  expect(delivered).toHaveLength(0);
});

test("a body that names a list is refused with the reason", async () => {
  for (const extra of [
    { lists: ["everyone"] },
    { listId: "abc" },
    { segment: "all" },
  ]) {
    const res = await send(
      {
        template: "Order shipped",
        to: `pat-${suffix}@example.test`,
        data: { order: "1", city: "x" },
        ...extra,
      },
      key,
    );
    expect(res.status).toBe(400);
    const { error } = (await res.json()) as { error: string };
    expect(error).toContain("campaign");
  }
  expect(delivered).toHaveLength(0);
});

test("a blocklisted address is refused, whatever the message", async () => {
  await db.insert(subscribers).values({
    organizationId: orgId,
    email: `blocked-${suffix}@example.test`,
    token: `t-blocked-${suffix}`,
    status: "blocklisted",
  });

  const res = await send(
    {
      template: "Order shipped",
      to: `blocked-${suffix}@example.test`,
      data: { order: "1", city: "x" },
    },
    key,
  );
  expect(res.status).toBe(403);
  expect(delivered).toHaveLength(0);
});

test("no key, a wrong key, and a session all stay outside", async () => {
  const body = {
    template: "Order shipped",
    to: `pat-${suffix}@example.test`,
  };

  expect((await send(body)).status).toBe(401);
  expect((await send(body, "nk_not-the-key")).status).toBe(401);

  // A session is a person at a screen; this door is for machines. The two
  // answers are identical so a stolen cookie learns nothing here either.
  const asSession = await app.request(
    "http://localhost/api/newsletter/transactional",
    { method: "POST", headers, body: JSON.stringify(body) },
  );
  expect(asSession.status).toBe(401);
  expect(delivered).toHaveLength(0);
});

test("making a new key puts the old one down", async () => {
  const rotated = await app.request(
    "http://localhost/api/newsletter/transactional-key",
    { method: "POST", headers },
  );
  const next = ((await rotated.json()) as { key: string }).key;
  expect(next).not.toBe(key);

  const body = {
    template: "Order shipped",
    to: `pat-${suffix}@example.test`,
    data: { order: "2", city: "Reno" },
  };
  expect((await send(body, key)).status).toBe(401);
  expect((await send(body, next)).status).toBe(200);
  key = next;
});

test("the settings responses carry no credential, only that one is set", async () => {
  const res = await app.request("http://localhost/api/newsletter/settings", {
    headers,
  });
  const { settings } = (await res.json()) as {
    settings: Record<string, unknown>;
  };
  expect(settings.transactionalKeyHash).toBeUndefined();
  expect(settings.bounceWebhookKey).toBeUndefined();
  expect(settings.transactionalKeySet).toBe(true);
  expect(settings.bounceWebhookKeySet).toBe(false);
});

test("a lapsed licence makes the route stop existing", async () => {
  const lapsed = registerForTest(newsletter, createModuleApp(), () => false);
  const res = await lapsed.request(
    "http://localhost/api/newsletter/transactional",
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${key}`,
      },
      body: JSON.stringify({
        template: "Order shipped",
        to: `pat-${suffix}@example.test`,
      }),
    },
  );
  expect(res.status).toBe(404);
  expect(delivered).toHaveLength(0);
});

/** A platform API key carrying `{ newsletter: ["read", "update"] }`, made by this business's owner. */
async function platformKey(): Promise<string> {
  const [owner] = await db
    .select({ userId: schema.member.userId })
    .from(schema.member)
    .where(eq(schema.member.organizationId, orgId));
  if (!owner) throw new Error("no owner");
  const made = newApiKey();
  await db.insert(schema.apiKeys).values({
    organizationId: orgId,
    name: "Script",
    prefix: made.prefix,
    tokenHash: made.hash,
    permissions: { newsletter: ["read", "update"] },
    createdBy: owner.userId,
  });
  return made.key;
}

test("a platform API key cannot mint the transactional key", async () => {
  /*
   * The transactional key answers for itself, so one minted by a platform key would
   * outlive that key being revoked and its maker leaving.
   */
  const res = await app.request(
    "http://localhost/api/newsletter/transactional-key",
    {
      method: "POST",
      headers: {
        authorization: `Bearer ${await platformKey()}`,
        "content-type": "application/json",
      },
    },
  );
  expect(res.status).toBe(403);
});
