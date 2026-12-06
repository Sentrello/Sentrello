import { afterAll, beforeAll, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { auth } from "@sentrello/auth";
import { signUpAsOwner } from "@sentrello/auth/testing";
import { db, eq, schema, sql } from "@sentrello/db";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import {
  isPrivateAddress,
  mayCall,
  registerForTest,
  secrets,
} from "@sentrello/module-sdk";
import links from "./index";
import {
  clicks,
  link as linkTable,
  visitorSalts,
  webhookDeliveries,
  webhooks,
} from "./schema";
import { deliverDue, fanOut, RETRY_MINUTES } from "./webhooks";

/**
 * The promise a webhook makes, proven: it fires when the thing happened, it
 * is signed so the receiver can tell it came from here, a dead endpoint is
 * retried on a schedule and then given up on rather than for ever, an
 * address inside our own network is never sent anything, and the business
 * can see all of it.
 */

const suffix = crypto.randomUUID().slice(0, 8);
process.env.SENTRELLO_SECRET_KEY ||= `test-secret-${suffix}`;

const app = registerForTest(links);

let orgId: string;
let headers: Headers;
const email = `webhooks-${suffix}@example.test`;

/** A public address that needs no DNS, so nothing here touches the network. */
const ENDPOINT = "https://1.1.1.1/hook";

let hookId: string;
let hookSecret: string;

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
    body: { name: `Webhooks ${suffix}`, slug: `webhooks-${suffix}` },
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
    .delete(webhookDeliveries)
    .where(eq(webhookDeliveries.organizationId, orgId));
  await db.delete(webhooks).where(eq(webhooks.organizationId, orgId));
  await db.delete(clicks).where(eq(clicks.organizationId, orgId));
  await db.delete(linkTable).where(eq(linkTable.organizationId, orgId));
  await db
    .delete(visitorSalts)
    .where(sql`${visitorSalts.window} like ${`${orgId}:%`}`);
  await db
    .delete(schema.securityEvents)
    .where(eq(schema.securityEvents.organizationId, orgId));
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

/** A sender that records what would have left the machine. */
function watcher(status = 200) {
  const calls: { url: string; init: RequestInit }[] = [];
  const send = async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return new Response("ok", { status });
  };
  return { calls, send };
}

// ---------------------------------------------------------------- the guard

test("an address inside our own network is not on the internet", () => {
  for (const address of [
    "127.0.0.1",
    "10.1.2.3",
    "192.168.1.1",
    "172.16.0.1",
    "169.254.169.254",
    "100.64.0.1",
    "0.0.0.0",
    "::1",
    "::",
    "fe80::1",
    "fd00::2",
    // The IPv4 loopback wearing an IPv6 hat, in both spellings.
    "::ffff:127.0.0.1",
    "::ffff:7f00:1",
  ]) {
    expect(isPrivateAddress(address), address).toBe(true);
  }
  // 2001:db8::/32 is documentation-only and refused since 4 December 2026,
  // so the public IPv6 example is a real resolver's address.
  // 203.0.113.0/24 is documentation-only and refused since 5 December 2026.
  for (const address of ["1.1.1.1", "8.8.8.8", "2001:4860:4860::8888"]) {
    expect(isPrivateAddress(address), address).toBe(false);
  }
});

test("a name is judged by what it resolves to, not by how it is spelt", async () => {
  // `localhost` resolves without any network, and to loopback.
  const refused = await mayCall("https://localhost/hook");
  expect(refused.ok).toBe(false);

  const notAUrl = await mayCall("javascript:alert(1)");
  expect(notAUrl.ok).toBe(false);

  const plain = await mayCall("http://1.1.1.1/hook");
  expect(plain.ok).toBe(false); // http needs saying so
  const knowingly = await mayCall("http://1.1.1.1/hook", {
    allowInsecure: true,
  });
  expect(knowingly.ok).toBe(true);
});

test("a webhook pointed at an internal address is refused at the door", async () => {
  for (const url of [
    "http://127.0.0.1:9/hook",
    "https://169.254.169.254/latest/meta-data",
    "https://[::1]/hook",
    "https://localhost/hook",
  ]) {
    const res = await app.request("http://localhost/api/links/webhooks", {
      method: "POST",
      headers,
      body: JSON.stringify({ url, allowInsecure: true }),
    });
    expect(res.status, url).toBe(400);
  }
  const none = await db
    .select()
    .from(webhooks)
    .where(eq(webhooks.organizationId, orgId));
  expect(none).toEqual([]);
});

// ------------------------------------------------------------- the delivery

test("a click fires the webhook, signed so the receiver can verify it", async () => {
  const made = await app.request("http://localhost/api/links/webhooks", {
    method: "POST",
    headers,
    body: JSON.stringify({ url: ENDPOINT, events: ["click", "lead", "sale"] }),
  });
  expect(made.status).toBe(201);
  const issued = (await made.json()) as {
    webhook: { id: string; secret?: string };
    secret: string;
  };
  hookId = issued.webhook.id;
  hookSecret = issued.secret;
  expect(hookSecret.startsWith("srws_")).toBe(true);
  // The secret is beside the endpoint, never inside it.
  expect(issued.webhook.secret).toBeUndefined();

  const link = await app.request("http://localhost/api/links", {
    method: "POST",
    headers,
    body: JSON.stringify({
      url: "https://example.com/landing",
      key: `hooked-${suffix}`,
    }),
  });
  expect(link.status).toBe(201);

  const followed = await app.request(`http://localhost/l/hooked-${suffix}`, {
    headers: { "user-agent": "Mozilla/5.0 (Macintosh) Safari/605.1" },
  });
  expect(followed.status).toBe(302);

  const { calls, send } = watcher();
  const swept = await deliverDue(new Date(), send);
  expect(swept.delivered).toBe(1);
  expect(calls.length).toBe(1);
  const call = calls[0];
  if (!call) throw new Error("nothing was sent");
  expect(call.url).toBe(ENDPOINT);

  const sent = new Headers(call.init.headers);
  expect(sent.get("x-sentrello-event")).toBe("click");

  /**
   * The receiver's side of the handshake, done the way their code would do
   * it: parse the header, recompute the HMAC over `<timestamp>.<body>` with
   * the secret they were shown once, compare.
   */
  const signature = sent.get("x-sentrello-signature") ?? "";
  const parsed = signature.match(/^t=(\d+),v1=([0-9a-f]{64})$/);
  expect(parsed, signature).not.toBeNull();
  if (!parsed) throw new Error("unsigned");
  const body = String(call.init.body);
  const expected = createHmac("sha256", hookSecret)
    .update(`${parsed[1]}.${body}`)
    .digest("hex");
  expect(parsed[2]).toBe(expected);

  // And a wrong secret does not verify, or the check above proves nothing.
  const wrong = createHmac("sha256", "srws_not_the_secret")
    .update(`${parsed[1]}.${body}`)
    .digest("hex");
  expect(parsed[2]).not.toBe(wrong);

  const payload = JSON.parse(body) as Record<string, unknown>;
  expect(payload.event).toBe("click");
  expect(payload.key).toBe(`hooked-${suffix}`);
  expect(typeof payload.clickId).toBe("string");
  // What the business's own systems were never given stays not given.
  expect(payload.visitorIp).toBeUndefined();
  expect(payload.visitorHash).toBeUndefined();

  const [row] = await db
    .select()
    .from(webhookDeliveries)
    .where(eq(webhookDeliveries.webhookId, hookId));
  expect(row?.status).toBe("delivered");
  expect(row?.deliveredAt).not.toBeNull();
});

test("a failing endpoint is retried on the schedule, then given up on", async () => {
  await fanOut(orgId, "lead", { customerId: `lead-${suffix}` });

  const t0 = new Date();
  const first = await deliverDue(t0, watcher(500).send);
  expect(first.retried).toBe(1);

  const pending = () =>
    db
      .select()
      .from(webhookDeliveries)
      .where(eq(webhookDeliveries.event, "lead"))
      .then((rows) => rows.find((row) => row.organizationId === orgId));

  let row = await pending();
  if (!row) throw new Error("the delivery vanished");
  expect(row.status).toBe("pending");
  expect(row.attempts).toBe(1);
  expect(row.lastStatus).toBe(500);
  expect(row.lastError).toContain("500");
  expect(row.nextAttemptAt.getTime()).toBe(t0.getTime() + 60_000);

  // Not due yet: half a minute later, nothing is tried.
  const early = watcher(500);
  const tooSoon = await deliverDue(new Date(t0.getTime() + 30_000), early.send);
  expect(tooSoon).toEqual({ delivered: 0, retried: 0, abandoned: 0 });
  expect(early.calls.length).toBe(0);

  /**
   * The whole schedule, walked failure by failure: each retry waits the
   * next entry in RETRY_MINUTES, and after the last one the delivery is
   * abandoned rather than retried for ever.
   */
  for (let attempt = 2; attempt <= RETRY_MINUTES.length + 1; attempt += 1) {
    const now = row.nextAttemptAt;
    const swept = await deliverDue(now, watcher(500).send);
    row = await pending();
    if (!row) throw new Error("the delivery vanished");
    expect(row.attempts).toBe(attempt);
    const minutes = RETRY_MINUTES[attempt - 1];
    if (minutes === undefined) {
      expect(swept.abandoned).toBe(1);
      expect(row.status).toBe("abandoned");
    } else {
      expect(swept.retried).toBe(1);
      expect(row.status).toBe("pending");
      expect(row.nextAttemptAt.getTime()).toBe(
        now.getTime() + minutes * 60_000,
      );
    }
  }
});

test("an address that has turned internal since it was accepted is never sent", async () => {
  /**
   * The door check passed the day this endpoint was made; the row below is
   * what a DNS answer changing underneath us amounts to. The sweep judges
   * the address again on every attempt.
   */
  await db.insert(webhooks).values({
    organizationId: orgId,
    url: "https://[::1]/hook",
    secret: secrets.seal("srws_rebound"),
    events: ["sale"],
  });
  await fanOut(orgId, "sale", { amountCents: 4900 });

  const { calls, send } = watcher();
  await deliverDue(new Date(), send);

  // The good endpoint got its sale; the internal one got nothing, ever.
  expect(calls.map((call) => call.url)).toEqual([ENDPOINT]);
  const [held] = await db
    .select()
    .from(webhookDeliveries)
    .innerJoin(webhooks, eq(webhookDeliveries.webhookId, webhooks.id))
    .where(eq(webhooks.url, "https://[::1]/hook"));
  expect(held?.webhook_deliveries.lastError).toContain(
    "inside this server's own network",
  );
  expect(held?.webhook_deliveries.status).toBe("pending");
});

// ------------------------------------------------------------------ the log

test("the delivery log shows what fired, what happened, what is retrying", async () => {
  const res = await app.request(
    `http://localhost/api/links/webhooks/${hookId}/deliveries`,
    { headers },
  );
  expect(res.status).toBe(200);
  const log = (await res.json()) as {
    deliveries: {
      event: string;
      status: string;
      attempts: number;
      lastStatus: number | null;
      lastError: string | null;
    }[];
    counts: { delivered: number; pending: number; abandoned: number };
  };

  const click = log.deliveries.find((row) => row.event === "click");
  expect(click?.status).toBe("delivered");
  const lead = log.deliveries.find((row) => row.event === "lead");
  expect(lead?.status).toBe("abandoned");
  expect(lead?.attempts).toBe(RETRY_MINUTES.length + 1);
  expect(lead?.lastStatus).toBe(500);
  expect(lead?.lastError).toContain("that server answered 500");
  expect(log.counts.delivered).toBeGreaterThanOrEqual(1);
  expect(log.counts.abandoned).toBe(1);

  // The endpoint list never shows the secret again.
  const listed = await app.request("http://localhost/api/links/webhooks", {
    headers,
  });
  expect(listed.status).toBe(200);
  const { webhooks: endpoints } = (await listed.json()) as {
    webhooks: Record<string, unknown>[];
  };
  expect(endpoints.length).toBeGreaterThanOrEqual(1);
  for (const endpoint of endpoints) {
    expect(endpoint.secret).toBeUndefined();
  }
});

// --------------------------------------------------------------- the ledger

test("an endpoint's life is in the security ledger, its secret is not", async () => {
  const gone = await app.request(
    `http://localhost/api/links/webhooks/${hookId}`,
    { method: "DELETE", headers },
  );
  expect(gone.status).toBe(200);

  const events = await db
    .select()
    .from(schema.securityEvents)
    .where(eq(schema.securityEvents.organizationId, orgId));
  const created = events.find((e) => e.action === "links.webhook.created");
  const deleted = events.find((e) => e.action === "links.webhook.deleted");
  expect((created?.detail as { url: string } | undefined)?.url).toBe(ENDPOINT);
  expect((deleted?.detail as { url: string } | undefined)?.url).toBe(ENDPOINT);
  // Enough to investigate with, never enough to sign with.
  for (const event of events) {
    expect(JSON.stringify(event.detail)).not.toContain(hookSecret);
  }
});
