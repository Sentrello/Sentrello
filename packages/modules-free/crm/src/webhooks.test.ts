import { afterAll, beforeAll, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { auth } from "@sentrello/auth";
import { memberWith, signUpAsOwner } from "@sentrello/auth/testing";
import { db, schema } from "@sentrello/db";
import { dropOrganization, makeOrganization } from "@sentrello/db/testing";
import type { SentrelloEnv } from "@sentrello/module-sdk";
import { eq } from "drizzle-orm";
import { Hono } from "hono";
import crm from "./index";
import { deliverDue, fanOutDue, RETRY_MINUTES } from "./webhooks";

// Sealing the endpoint secret needs an instance key, which a bare test
// process does not have.
process.env.SENTRELLO_SECRET_KEY ||= "a-test-instance-key";

const suffix = crypto.randomUUID().slice(0, 8);
const email = `crm-webhooks-${suffix}@example.test`;
const staffEmail = `crm-webhooks-staff-${suffix}@example.test`;
const app = new Hono<SentrelloEnv>();

let orgId: string;
let headers: Headers;

/** A sender that records what would have left the machine, and answers as told. */
function fakeSender(status = 200) {
  const calls: { url: string; init: RequestInit }[] = [];
  const send = async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return new Response(status >= 400 ? "no" : "ok", { status });
  };
  return { calls, send };
}

beforeAll(async () => {
  crm.register({
    app,
    registerNav: () => {},
    registerPermission: () => {},
    registerSummary: () => {},
    registerWidget: () => {},
    registerAccountSection: () => {},
    registerSearch: () => {},
    registerPersonalData: () => {},
    registerOnboarding: () => {},
    registerCrawlable: () => {},
    provide: () => {},
    registerJob: () => {},
  });

  const signUp = await signUpAsOwner({
    email,
    password: "correct-horse-battery-staple",
    name: "Owner",
  });
  const cookie = signUp.headers.get("set-cookie");
  if (!cookie) throw new Error("sign-up returned no session cookie");
  headers = new Headers({ cookie, "content-type": "application/json" });

  const org = await auth.api.createOrganization({
    body: { name: `Hooks ${suffix}`, slug: `hooks-${suffix}` },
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
  for (const [table, column] of [
    [schema.crmWebhookDeliveries, schema.crmWebhookDeliveries.organizationId],
    [schema.crmWebhooks, schema.crmWebhooks.organizationId],
    [schema.recordEvents, schema.recordEvents.organizationId],
    [schema.securityEvents, schema.securityEvents.organizationId],
    [schema.contacts, schema.contacts.organizationId],
    [schema.companies, schema.companies.organizationId],
  ] as const) {
    await db.delete(table).where(eq(column, orgId));
  }
  await db.delete(schema.member).where(eq(schema.member.organizationId, orgId));
  await db
    .delete(schema.organizations)
    .where(eq(schema.organizations.id, orgId));
  for (const address of [email, staffEmail]) {
    const [u] = await db
      .select({ id: schema.user.id })
      .from(schema.user)
      .where(eq(schema.user.email, address));
    if (u) {
      await db.delete(schema.session).where(eq(schema.session.userId, u.id));
      await db.delete(schema.account).where(eq(schema.account.userId, u.id));
      await db.delete(schema.user).where(eq(schema.user.id, u.id));
    }
  }
});

/**
 * Where the CRM's records go is an administrator's decision.
 *
 * A webhook sends every contact, company and deal change to an outside
 * address, and the capture URL lets one write notes onto contacts. All of it
 * asked only `crm: update`, which a member holds to edit a contact.
 */
test("someone who edits contacts cannot send them elsewhere", async () => {
  const staff = await memberWith({
    organizationId: orgId,
    ownerHeaders: headers,
    permission: { crm: ["read", "create", "update"] },
    email: staffEmail,
  });
  const settings = await (
    await app.request("http://localhost/api/crm/settings", { headers })
  ).json();
  const ask = (h: Headers, method: string, path: string, body?: unknown) =>
    app.request(`http://localhost${path}`, {
      method,
      headers: h,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const hook = { url: "https://93.184.216.34/staff", entities: ["contact"] };

  expect(
    (await ask(staff.headers, "PUT", "/api/crm/settings", settings)).status,
  ).toBe(403);
  expect(
    (await ask(staff.headers, "POST", "/api/crm/webhooks", hook)).status,
  ).toBe(403);
  expect((await ask(staff.headers, "GET", "/api/crm/inbound")).status).toBe(
    403,
  );
  expect(
    (await ask(staff.headers, "POST", "/api/crm/inbound", {})).status,
  ).toBe(403);
  expect((await ask(staff.headers, "DELETE", "/api/crm/inbound")).status).toBe(
    403,
  );

  // The owner still can, and the member still cannot take the owner's away.
  expect(
    (await ask(headers, "PUT", "/api/crm/settings", settings)).status,
  ).toBe(200);
  const made = await ask(headers, "POST", "/api/crm/webhooks", hook);
  expect(made.status).toBe(201);
  const { webhook } = (await made.json()) as { webhook: { id: string } };
  expect(
    (await ask(staff.headers, "DELETE", `/api/crm/webhooks/${webhook.id}`))
      .status,
  ).toBe(403);
  expect(
    (await ask(headers, "DELETE", `/api/crm/webhooks/${webhook.id}`)).status,
  ).toBe(200);
});

test("an endpoint inside our own network is refused at the door", async () => {
  for (const url of [
    "https://127.0.0.1/hook",
    "https://169.254.169.254/latest/meta-data",
    "https://localhost/hook",
  ]) {
    const res = await app.request("http://localhost/api/crm/webhooks", {
      method: "POST",
      headers,
      body: JSON.stringify({ url, entities: ["contact"] }),
    });
    expect(res.status).toBe(400);
  }
});

test("plain http is refused unless the business says it knows", async () => {
  const refused = await app.request("http://localhost/api/crm/webhooks", {
    method: "POST",
    headers,
    body: JSON.stringify({
      url: "http://93.184.216.34/hook",
      entities: ["contact"],
      allowInsecure: false,
    }),
  });
  expect(refused.status).toBe(400);
});

let webhookId: string;
let secret: string;

test("creating an endpoint returns the secret once and never again", async () => {
  const res = await app.request("http://localhost/api/crm/webhooks", {
    method: "POST",
    headers,
    body: JSON.stringify({
      url: "https://93.184.216.34/hook",
      entities: ["contact", "deal"],
      allowInsecure: false,
    }),
  });
  expect(res.status).toBe(201);
  const body = (await res.json()) as {
    webhook: { id: string; secret?: string };
    secret: string;
  };
  expect(body.secret).toStartWith("crmwh_");
  expect(body.webhook.secret).toBeUndefined();
  webhookId = body.webhook.id;
  secret = body.secret;

  const list = await app.request("http://localhost/api/crm/webhooks", {
    headers,
  });
  const listed = (await list.json()) as {
    webhooks: { id: string; secret?: string }[];
  };
  const mine = listed.webhooks.find((w) => w.id === webhookId);
  expect(mine).toBeDefined();
  expect(mine?.secret).toBeUndefined();
});

test("a contact change reaches the endpoint, signed verifiably", async () => {
  const created = await app.request("http://localhost/api/contacts", {
    method: "POST",
    headers,
    body: JSON.stringify({ name: "Signed Delivery", email: "sd@example.test" }),
  });
  expect(created.status).toBe(201);
  const { contact } = (await created.json()) as { contact: { id: string } };

  const { calls, send } = fakeSender();
  await fanOutDue();
  const outcome = await deliverDue(new Date(), send);
  expect(outcome.delivered).toBe(1);
  expect(calls).toHaveLength(1);

  const call = calls[0];
  if (!call) throw new Error("nothing was sent");
  expect(call.url).toBe("https://93.184.216.34/hook");

  const sent = JSON.parse(String(call.init.body)) as {
    event: string;
    entityId: string;
    after: Record<string, unknown> | null;
  };
  expect(sent.event).toBe("contact.created");
  expect(sent.entityId).toBe(contact.id);
  // The portal token is a credential, not a fact about the contact.
  expect(sent.after?.portalToken).toBeUndefined();

  const headerValue = new Headers(call.init.headers).get(
    "x-sentrello-signature",
  );
  expect(headerValue).toBeTruthy();
  const [t, v1] = String(headerValue).split(",");
  const timestamp = String(t).slice(2);
  const mac = createHmac("sha256", secret)
    .update(`${timestamp}.${String(call.init.body)}`)
    .digest("hex");
  expect(v1).toBe(`v1=${mac}`);
});

/**
 * Two sweeps over the same minute, as two instances or a sweep that overran.
 *
 * A hundred slow receivers at ten seconds each is longer than pg-boss lets one
 * job run, so it hands the same minute to another worker while the first is
 * still sending. Both read the delivery as pending and both posted it.
 */
test("two sweeps at once deliver one change once", async () => {
  const created = await app.request("http://localhost/api/contacts", {
    method: "POST",
    headers,
    body: JSON.stringify({ name: "Sent Once", email: "once@example.test" }),
  });
  expect(created.status).toBe(201);
  const { contact } = (await created.json()) as { contact: { id: string } };

  const calls: string[] = [];
  const slow = async (_url: string, init: RequestInit) => {
    calls.push(String(init.body));
    await Bun.sleep(50);
    return new Response("ok", { status: 200 });
  };
  await fanOutDue();
  const now = new Date();
  await Promise.all([deliverDue(now, slow), deliverDue(now, slow)]);

  const mine = calls.filter((body) => body.includes(contact.id));
  expect(mine).toHaveLength(1);
});

test("an entity the endpoint did not ask about is not delivered", async () => {
  const created = await app.request("http://localhost/api/companies", {
    method: "POST",
    headers,
    body: JSON.stringify({ name: "Quiet Company" }),
  });
  expect(created.status).toBe(201);

  const { calls, send } = fakeSender();
  await fanOutDue();
  await deliverDue(new Date(), send);
  expect(calls).toHaveLength(0);
});

/**
 * The bug this exists to stop coming back.
 *
 * An endpoint asked about companies was told about nothing, for ever, because
 * the feed announced a company as "companie" — the resource name with its last
 * letter taken off — while everything that subscribes says "company". Two
 * halves that never met, no error anywhere, and a business whose integration
 * simply never fired.
 *
 * So this drives both halves for real: subscribe the way a person does, create
 * a company the way a person does, and read what left the machine.
 */
test("an endpoint asked about companies is told about a company", async () => {
  const made = await app.request("http://localhost/api/crm/webhooks", {
    method: "POST",
    headers,
    body: JSON.stringify({
      url: "https://93.184.216.35/hook",
      entities: ["company"],
      allowInsecure: false,
    }),
  });
  expect(made.status).toBe(201);
  const { webhook } = (await made.json()) as { webhook: { id: string } };

  const created = await app.request("http://localhost/api/companies", {
    method: "POST",
    headers,
    body: JSON.stringify({ name: "Told About Us" }),
  });
  expect(created.status).toBe(201);
  const { company } = (await created.json()) as { company: { id: string } };

  const { calls, send } = fakeSender();
  await fanOutDue();
  await deliverDue(new Date(), send);

  const sent = calls.map(
    (call) =>
      JSON.parse(String(call.init.body)) as { event: string; entityId: string },
  );
  expect(sent.map((s) => s.event)).toContain("company.created");
  expect(sent.find((s) => s.event === "company.created")?.entityId).toBe(
    company.id,
  );

  // Taken away again so the retry test below still finds the delivery it means.
  await app.request(`http://localhost/api/crm/webhooks/${webhook.id}`, {
    method: "DELETE",
    headers,
  });
});

test("another organization's events never reach this endpoint", async () => {
  // A real second business, because a feed row has named one with a foreign
  // key since 2026-09-27 — the invented id owned nothing.
  const foreign = await makeOrganization(`foreign-${suffix}`);
  await db.insert(schema.recordEvents).values({
    organizationId: foreign,
    entity: "contact",
    entityId: crypto.randomUUID(),
    action: "created",
    changed: [],
    after: { name: "Somebody Else's" },
  });

  const { calls, send } = fakeSender();
  await fanOutDue();
  await deliverDue(new Date(), send);
  expect(calls).toHaveLength(0);

  await dropOrganization(foreign);
});

test("a URL that now resolves inside is refused again at send time", async () => {
  // The endpoint was accepted when its name pointed outside; DNS has since
  // been re-pointed at loopback. The judgement at the door cannot see that,
  // which is why it runs again before every send.
  await db
    .update(schema.crmWebhooks)
    .set({ url: "https://127.0.0.1/hook" })
    .where(eq(schema.crmWebhooks.id, webhookId));

  const created = await app.request("http://localhost/api/contacts", {
    method: "POST",
    headers,
    body: JSON.stringify({ name: "Rebound", email: "rb@example.test" }),
  });
  expect(created.status).toBe(201);

  const { calls, send } = fakeSender();
  await fanOutDue();
  const outcome = await deliverDue(new Date(), send);
  expect(calls).toHaveLength(0);
  expect(outcome.delivered).toBe(0);
  expect(outcome.retried).toBe(1);

  await db
    .update(schema.crmWebhooks)
    .set({ url: "https://93.184.216.34/hook" })
    .where(eq(schema.crmWebhooks.id, webhookId));
});

test("a failing endpoint is retried on the schedule, then abandoned", async () => {
  const [delivery] = await db
    .select()
    .from(schema.crmWebhookDeliveries)
    .where(eq(schema.crmWebhookDeliveries.status, "pending"))
    .limit(1);
  if (!delivery) throw new Error("the previous test left no pending delivery");

  // Fail every attempt, jumping the clock to each recorded retry time, and
  // check each failure books the next try on the published schedule — 1, 5,
  // 30, 120, 720 minutes — until the schedule runs out and the log says
  // abandoned rather than booking a forever job.
  for (let guard = 0; guard <= RETRY_MINUTES.length + 1; guard++) {
    const [row] = await db
      .select()
      .from(schema.crmWebhookDeliveries)
      .where(eq(schema.crmWebhookDeliveries.id, delivery.id));
    if (!row) throw new Error("the delivery vanished");
    if (row.status !== "pending") break;
    if (guard > RETRY_MINUTES.length) {
      throw new Error("the delivery is being retried for ever");
    }

    const due = row.nextAttemptAt;
    const { send } = fakeSender(500);
    await deliverDue(due, send);

    const [after] = await db
      .select()
      .from(schema.crmWebhookDeliveries)
      .where(eq(schema.crmWebhookDeliveries.id, delivery.id));
    if (!after) throw new Error("the delivery vanished");
    expect(after.attempts).toBe(row.attempts + 1);
    expect(after.lastStatus).toBe(500);
    const minutes = RETRY_MINUTES[after.attempts - 1];
    if (minutes === undefined) {
      expect(after.status).toBe("abandoned");
    } else {
      expect(after.status).toBe("pending");
      expect(after.nextAttemptAt.getTime()).toBe(
        due.getTime() + minutes * 60_000,
      );
    }
  }

  const [abandoned] = await db
    .select()
    .from(schema.crmWebhookDeliveries)
    .where(eq(schema.crmWebhookDeliveries.id, delivery.id));
  expect(abandoned?.status).toBe("abandoned");
  expect(abandoned?.attempts).toBe(RETRY_MINUTES.length + 1);

  const log = await app.request(
    `http://localhost/api/crm/webhooks/${webhookId}/deliveries`,
    { headers },
  );
  expect(log.status).toBe(200);
  const seen = (await log.json()) as {
    deliveries: { id: string; status: string }[];
    counts: { abandoned: number };
  };
  expect(seen.deliveries.some((d) => d.id === delivery.id)).toBe(true);
  expect(seen.counts.abandoned).toBeGreaterThanOrEqual(1);
});

test("deleting the endpoint takes its history with it", async () => {
  const res = await app.request(
    `http://localhost/api/crm/webhooks/${webhookId}`,
    { method: "DELETE", headers },
  );
  expect(res.status).toBe(200);
  const gone = await db
    .select()
    .from(schema.crmWebhookDeliveries)
    .where(eq(schema.crmWebhookDeliveries.webhookId, webhookId));
  expect(gone).toHaveLength(0);
});

/**
 * The same credential, on the route everybody actually uses.
 *
 * The webhook payload has stripped `portalToken` since it was written, and
 * the CSV export never had it — so the field was understood to be a
 * credential in two places out of three. The third was the generic resource
 * factory that serves `/api/contacts`, which selects the row and returns it.
 * Every list answered to anybody with `crm:read` carried one portal login
 * per customer, and `PATCH` let `crm:update` choose one.
 *
 * A portal token is a session-free door to that customer's invoices, so
 * both directions are asserted here rather than left to the factory's own
 * tests.
 */
test("a portal token never leaves through the contacts API", async () => {
  const created = await app.request("http://localhost/api/contacts", {
    method: "POST",
    headers,
    body: JSON.stringify({ name: "Portal Holder", email: "ph@example.test" }),
  });
  expect(created.status).toBe(201);
  const { contact } = (await created.json()) as { contact: { id: string } };

  /*
   * Put a real credential on the row.
   *
   * Minting it properly is `POST /api/contacts/:id/portal-link`, which
   * belongs to invoicing and is not mounted in this app. What matters here
   * is the field, not who wrote it.
   */
  await db
    .update(schema.contacts)
    .set({ portalToken: "tok_a_real_looking_credential" })
    .where(eq(schema.contacts.id, contact.id));

  // The list anybody with crm:read can ask for.
  const listed = await app.request("http://localhost/api/contacts", {
    headers,
  });
  const { contacts } = (await listed.json()) as {
    contacts: Record<string, unknown>[];
  };
  const row = contacts.find((c) => c.id === contact.id);
  expect(row).toBeDefined();
  expect(row).not.toHaveProperty("portalToken");

  // And it cannot be chosen: a token somebody picks is a guessable door
  // that outlives whoever made it.
  const chosen = await app.request(
    `http://localhost/api/contacts/${contact.id}`,
    {
      method: "PATCH",
      headers,
      body: JSON.stringify({ portalToken: "guess-me", name: "Portal Holder" }),
    },
  );
  expect(chosen.status).toBe(200);

  const after = await db
    .select({ portalToken: schema.contacts.portalToken })
    .from(schema.contacts)
    .where(eq(schema.contacts.id, contact.id));
  expect(after[0]?.portalToken).not.toBe("guess-me");
});

/**
 * More changes in one instant than one sweep takes.
 *
 * `at` is the transaction's clock, so an import that writes 600 companies in
 * one transaction stamps 600 events with the same instant. The sweep took 500,
 * moved its cursor to that instant, and read from it with `>=` — the same 500
 * again, in whatever order the database chose, every minute for ever. The
 * other hundred never left, and neither did anything written after them.
 */
test("a sweep reaches every event when more share an instant than it takes", async () => {
  const at = new Date(Date.now() + 60_000);
  const [hook] = await db
    .insert(schema.crmWebhooks)
    .values({
      organizationId: orgId,
      url: "https://93.184.216.34/many",
      secret: "unused",
      entities: ["company"],
      cursorAt: new Date(at.getTime() - 1000),
    })
    .returning({ id: schema.crmWebhooks.id });
  if (!hook) throw new Error("could not create the endpoint");

  const events = await db
    .insert(schema.recordEvents)
    .values(
      Array.from({ length: 600 }, () => ({
        organizationId: orgId,
        entity: "company",
        entityId: crypto.randomUUID(),
        action: "created",
        changed: [],
        at,
      })),
    )
    .returning({ id: schema.recordEvents.id });

  for (let sweep = 0; sweep < 3; sweep++) await fanOutDue();

  const queued = await db
    .select({ eventId: schema.crmWebhookDeliveries.eventId })
    .from(schema.crmWebhookDeliveries)
    .where(eq(schema.crmWebhookDeliveries.webhookId, hook.id));
  const reached = new Set(queued.map((q) => q.eventId));
  expect(queued).toHaveLength(events.length);
  expect(events.filter((e) => !reached.has(e.id))).toHaveLength(0);

  await db
    .delete(schema.crmWebhookDeliveries)
    .where(eq(schema.crmWebhookDeliveries.webhookId, hook.id));
  await db.delete(schema.crmWebhooks).where(eq(schema.crmWebhooks.id, hook.id));
});
