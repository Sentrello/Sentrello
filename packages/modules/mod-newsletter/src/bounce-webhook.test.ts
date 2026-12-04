import { afterAll, beforeAll, expect, test } from "bun:test";
import { auth } from "@sentrello/auth";
import { signUpAsOwner } from "@sentrello/auth/testing";
import { db, eq, schema } from "@sentrello/db";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import {
  createModuleApp,
  registerForTest,
  resetRateLimits,
  secrets,
} from "@sentrello/module-sdk";
import newsletter from "./index";
import {
  bounces,
  newsletterSettings,
  subscribers,
  subscriptions,
} from "./schema";

/**
 * The provider's bounce webhook: an unauthenticated door on the internet
 * that, done wrong, lets anyone blocklist a business's whole subscriber
 * file one forged event at a time.
 *
 * So the properties tested here are the hostile ones: an unsigned or
 * mis-signed call is indistinguishable from a path that does not exist, a
 * replay from last week is refused, the rate limit holds, and — because a
 * lapse must not corrupt deliverability data — the door stays open when the
 * licence does not.
 */

const suffix = crypto.randomUUID().slice(0, 8);
const email = `newsbwh-${suffix}@example.test`;
const app = registerForTest(newsletter);

const SIGNING_KEY = `whk-${suffix}`;

let orgId: string;
let headers: Headers;

/** The provider's half of the handshake, for a payload of our choosing. */
function signed(
  event: Record<string, unknown>,
  args: { key?: string; at?: number } = {},
) {
  const timestamp = String(Math.floor((args.at ?? Date.now()) / 1000));
  const token = crypto.randomUUID();
  const signature = new Bun.CryptoHasher("sha256", args.key ?? SIGNING_KEY)
    .update(`${timestamp}${token}`)
    .digest("hex");
  return {
    signature: { timestamp, token, signature },
    "event-data": event,
  };
}

const post = (body: unknown, on = app, ip = `10.1.2.${suffix.charCodeAt(0)}`) =>
  on.request("http://localhost/newsletter/bounces/webhook", {
    method: "POST",
    headers: { "content-type": "application/json", "x-real-ip": ip },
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
    body: { name: `News bwh ${suffix}`, slug: `news-bwh-${suffix}` },
    headers,
  });
  if (!org) throw new Error("could not create organization");
  orgId = org.id;
  await auth.api.setActiveOrganization({
    body: { organizationId: orgId },
    headers,
  });

  await db.insert(subscribers).values([
    {
      organizationId: orgId,
      email: `dead-${suffix}@example.test`,
      token: `t-dead-${suffix}`,
    },
    {
      organizationId: orgId,
      email: `full-${suffix}@example.test`,
      token: `t-full-${suffix}`,
    },
  ]);
});

afterAll(async () => {
  if (!smtpWasSet) process.env.SMTP_HOST = undefined;
  resetRateLimits();
  await db.delete(bounces).where(eq(bounces.organizationId, orgId));
  await db.delete(subscriptions).where(eq(subscriptions.organizationId, orgId));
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

test("with no signing key configured, the endpoint does not exist", async () => {
  resetRateLimits();
  const unknown = await app.request(
    "http://localhost/newsletter/no-such-path",
    { method: "POST" },
  );
  const res = await post(
    signed({ event: "failed", severity: "permanent", recipient: "x@y.test" }),
  );
  expect(res.status).toBe(404);
  expect(await res.text()).toBe(await unknown.text());
});

test("a signed hard bounce is recorded and the rules run", async () => {
  resetRateLimits();
  await app.request("http://localhost/api/newsletter/settings", {
    method: "PUT",
    headers,
    body: JSON.stringify({
      bounceWebhookKey: SIGNING_KEY,
      bounceProcessing: true,
      hardBounceCount: 1,
      hardBounceAction: "blocklist",
      softBounceCount: 5,
      softBounceAction: "none",
    }),
  });

  const res = await post(
    signed({
      event: "failed",
      severity: "permanent",
      recipient: `dead-${suffix}@example.test`,
      reason: "550 no such user",
    }),
  );
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ ok: true, acted: "blocklisted" });

  const [person] = await db
    .select()
    .from(subscribers)
    .where(eq(subscribers.email, `dead-${suffix}@example.test`));
  expect(person?.status).toBe("blocklisted");

  const recorded = await db
    .select()
    .from(bounces)
    .where(eq(bounces.subscriberId, person?.id ?? ""));
  expect(recorded).toHaveLength(1);
  expect(recorded[0]?.kind).toBe("hard");
  expect(recorded[0]?.source).toBe("webhook");
  expect(recorded[0]?.detail).toBe("550 no such user");
});

test("a temporary failure is a soft bounce, and patience holds", async () => {
  resetRateLimits();
  const res = await post(
    signed({
      event: "failed",
      severity: "temporary",
      recipient: `full-${suffix}@example.test`,
      reason: "mailbox full",
    }),
  );
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ ok: true });

  const [person] = await db
    .select()
    .from(subscribers)
    .where(eq(subscribers.email, `full-${suffix}@example.test`));
  expect(person?.status).toBe("enabled");
  const recorded = await db
    .select()
    .from(bounces)
    .where(eq(bounces.subscriberId, person?.id ?? ""));
  expect(recorded[0]?.kind).toBe("soft");
});

test("unsigned, mis-signed and stale calls all look like no route at all", async () => {
  resetRateLimits();
  const unknown = await app.request(
    "http://localhost/newsletter/no-such-path",
    { method: "POST" },
  );
  const unknownBody = await unknown.text();
  const event = {
    event: "failed",
    severity: "permanent",
    recipient: `full-${suffix}@example.test`,
  };

  const cases = [
    { "event-data": event }, // no signature at all
    signed(event, { key: "not-the-signing-key" }), // wrong key
    signed(event, { at: Date.now() - 10 * 60_000 }), // replayed
    "not even json",
  ];
  for (const body of cases) {
    const res = await post(body);
    expect(res.status).toBe(404);
    expect(await res.text()).toBe(unknownBody);
  }

  // And none of them left a mark.
  const [person] = await db
    .select()
    .from(subscribers)
    .where(eq(subscribers.email, `full-${suffix}@example.test`));
  const recorded = await db
    .select()
    .from(bounces)
    .where(eq(bounces.subscriberId, person?.id ?? ""));
  expect(recorded).toHaveLength(1);
});

test("an address this module never mailed is acknowledged, not retried", async () => {
  resetRateLimits();
  const res = await post(
    signed({
      event: "failed",
      severity: "permanent",
      recipient: `stranger-${suffix}@example.test`,
    }),
  );
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ ok: true, ignored: true });
});

test("the rate limit holds", async () => {
  resetRateLimits();
  const ip = "203.0.113.9";
  for (let i = 0; i < 120; i += 1) {
    const res = await post({ probe: i }, app, ip);
    expect(res.status).toBe(404);
  }
  const over = await post(
    signed({
      event: "failed",
      severity: "permanent",
      recipient: `full-${suffix}@example.test`,
    }),
    app,
    ip,
  );
  expect(over.status).toBe(429);
  // A hundred and twenty requests, for the same reason the till's display test
  // carries a timeout: the shape of the assertion is the loop, and Bun's default
  // is a bet on a quiet machine.
}, 30_000);

test("the webhook outlives the licence", async () => {
  resetRateLimits();
  // The working routes 404 on a lapse; this one keeps listening, because a
  // bounce describes mail that already went, and losing it means resuming
  // sends to dead addresses after renewal.
  const lapsed = registerForTest(newsletter, createModuleApp(), () => false);
  const res = await post(
    signed({
      event: "failed",
      severity: "temporary",
      recipient: `full-${suffix}@example.test`,
      reason: "still full",
    }),
    lapsed,
  );
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ ok: true });
});

/**
 * One signature, one event.
 *
 * The signature covers the timestamp and the token and not the event — that is
 * the provider's scheme, and it means a signature seen once could be stapled to
 * any recipient for five minutes and blocklist them. Remembering the tokens
 * already taken closes it, which is what the provider's own guidance asks of a
 * receiver. Found 10 October 2026.
 */
test("a signature already used cannot carry a second event", async () => {
  resetRateLimits();
  const first = signed({
    event: "failed",
    severity: "temporary",
    recipient: `full-${suffix}@example.test`,
  });
  expect((await post(first)).status).toBe(200);

  const replayed = {
    signature: first.signature,
    "event-data": {
      event: "complained",
      recipient: `full-${suffix}@example.test`,
    },
  };
  expect((await post(replayed)).status).toBe(404);

  const [person] = await db
    .select()
    .from(subscribers)
    .where(eq(subscribers.email, `full-${suffix}@example.test`));
  const complaints = await db
    .select()
    .from(bounces)
    .where(eq(bounces.subscriberId, person?.id ?? ""));
  expect(complaints.filter((b) => b.kind === "complaint")).toHaveLength(0);
});

/**
 * A key of nothing is a key everybody has.
 *
 * The screen trims and refuses a blank one, but the row is what this door
 * trusts — and an HMAC under an empty or blank key is one any stranger can
 * compute.
 */
test("a blank stored key refuses even a call signed with it", async () => {
  resetRateLimits();
  const [before] = await db
    .select({ key: newsletterSettings.bounceWebhookKey })
    .from(newsletterSettings)
    .where(eq(newsletterSettings.organizationId, orgId));
  await db
    .update(newsletterSettings)
    .set({ bounceWebhookKey: secrets.seal("   ") })
    .where(eq(newsletterSettings.organizationId, orgId));
  try {
    const res = await post(
      signed(
        {
          event: "complained",
          recipient: `blank-${suffix}@example.test`,
        },
        { key: "   " },
      ),
    );
    expect(res.status).toBe(404);
  } finally {
    await db
      .update(newsletterSettings)
      .set({ bounceWebhookKey: before?.key ?? null })
      .where(eq(newsletterSettings.organizationId, orgId));
  }
});

test("a signature that is not text is a miss, not a failure", async () => {
  resetRateLimits();
  const call = signed({ event: "complained", recipient: "x@y.test" });
  const res = await post({
    ...call,
    signature: { ...call.signature, signature: 12345 },
  });
  expect(res.status).toBe(404);
});
