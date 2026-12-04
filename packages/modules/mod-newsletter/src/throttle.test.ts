import { afterAll, beforeAll, expect, test } from "bun:test";
import { auth } from "@sentrello/auth";
import { signUpAsOwner } from "@sentrello/auth/testing";
import { db, eq, inArray, schema, sql } from "@sentrello/db";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import { registerForTest } from "@sentrello/module-sdk";
import newsletter from "./index";
import {
  campaignLists,
  campaignMessages,
  campaigns,
  lists,
  newsletterSettings,
  subscribers,
  subscriptions,
} from "./schema";
import { sendBatch, startCampaign } from "./sending";

/**
 * The two settings that were saved, shown, and read by nothing.
 *
 * "Messages a second" and "Stop after this many errors" both persisted and
 * neither reached the sender: a campaign went out as fast as the loop could
 * turn, and a dead mail server took the whole list down with it before
 * anybody looked. The batch size was doing the entire job on its own.
 *
 * This is the module's own recurring bug — a control that saves, displays,
 * and decides nothing — so both halves are pinned here rather than trusted.
 */
const suffix = crypto.randomUUID().slice(0, 8);
const app = registerForTest(newsletter);

let orgId: string;
let headers: Headers;

/**
 * A mail provider for the length of this file.
 *
 * Both doors now ask whether this instance can send at all before they try:
 * `startCampaign` so nobody writes eleven thousand rows for nothing, and
 * `sendBatch` because the adapter it used to fall back to *drops* mail with a
 * line in the log — a campaign whose mail server was taken away read as sent
 * to every one of them. So the throttle tests, which want the sender to run
 * and fail on absent subscribers, have to look like an instance that can send.
 *
 * The API-key adapter rather than SMTP, with `fetch` answering for Resend: an
 * SMTP adapter pointed at an invented host really does try to resolve it, and
 * a DNS lookup that hangs in CI is a suite that hangs in CI.
 */
const keyWas = process.env.RESEND_API_KEY;
const fromWas = process.env.EMAIL_FROM;
const realFetch = globalThis.fetch;

beforeAll(async () => {
  process.env.RESEND_API_KEY = "re_test_not_a_real_key";
  process.env.EMAIL_FROM = "Sentrello <tests@example.test>";
  globalThis.fetch = (async (url: string, init?: RequestInit) =>
    URL.parse(String(url))?.hostname === "api.resend.com"
      ? new Response(JSON.stringify({ id: "test" }), { status: 200 })
      : realFetch(url as string, init)) as unknown as typeof fetch;

  await runModuleMigrations(
    `${import.meta.dir}/../drizzle`,
    "__drizzle_migrations_newsletter",
  );

  const signUp = await signUpAsOwner({
    email: `throttle-${suffix}@example.test`,
    password: "correct-horse-battery-staple",
    name: "Owner",
  });
  const set = signUp.headers.get("set-cookie");
  if (!set) throw new Error("sign-up returned no session cookie");
  headers = new Headers({ cookie: set, "content-type": "application/json" });

  const org = await auth.api.createOrganization({
    body: { name: `Throttle ${suffix}`, slug: `throttle-${suffix}` },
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
  // The suite shares one process, so this must not outlive the file.
  globalThis.fetch = realFetch;
  if (keyWas === undefined)
    Reflect.deleteProperty(process.env, "RESEND_API_KEY");
  else process.env.RESEND_API_KEY = keyWas;
  if (fromWas === undefined) Reflect.deleteProperty(process.env, "EMAIL_FROM");
  else process.env.EMAIL_FROM = fromWas;

  const tidy = async (run: () => Promise<unknown>) => {
    await run().catch(() => {});
  };

  // `campaign_lists` is keyed on the campaign rather than the business, so it
  // goes first and by campaign; everything else is scoped the usual way.
  const mine = db
    .select({ id: campaigns.id })
    .from(campaigns)
    .where(eq(campaigns.organizationId, orgId));
  await tidy(() =>
    db.delete(campaignLists).where(inArray(campaignLists.campaignId, mine)),
  );
  for (const table of [
    campaignMessages,
    campaigns,
    subscriptions,
    subscribers,
    lists,
    newsletterSettings,
  ]) {
    await tidy(() => db.delete(table).where(eq(table.organizationId, orgId)));
  }
  await tidy(() =>
    db.delete(schema.member).where(eq(schema.member.organizationId, orgId)),
  );
  await tidy(() =>
    db.delete(schema.organizations).where(eq(schema.organizations.id, orgId)),
  );
});

/** Settings for this business, with the two knobs set where the test wants. */
async function settings(messageRate: number, maxErrors: number) {
  await db
    .insert(newsletterSettings)
    .values({ organizationId: orgId, messageRate, maxErrors })
    .onConflictDoUpdate({
      target: newsletterSettings.organizationId,
      set: { messageRate, maxErrors },
    });
}

/**
 * A campaign of `count` messages whose subscribers do not exist.
 *
 * Every one of them fails, immediately and without a mail server, which is
 * what makes the threshold testable without anything to stub. The rows carry
 * a subscriber id that was never inserted.
 */
async function campaignOf(count: number) {
  const [campaign] = await db
    .insert(campaigns)
    .values({
      organizationId: orgId,
      name: `Throttle ${crypto.randomUUID().slice(0, 6)}`,
      subject: "Anything",
      bodyHtml: "<p>Anything</p>",
      status: "running",
      toSend: count,
    })
    .returning();
  if (!campaign) throw new Error("could not create the campaign");

  await db.insert(campaignMessages).values(
    Array.from({ length: count }, () => ({
      organizationId: orgId,
      campaignId: campaign.id,
      subscriberId: crypto.randomUUID(),
    })),
  );
  return campaign;
}

const run = (campaignId: string) =>
  sendBatch({
    organizationId: orgId,
    campaignId,
    baseUrl: "http://localhost:3000",
    businessName: "Throttle",
  });

test("the error threshold stops a campaign and says what stopped it", async () => {
  await settings(500, 3);
  const campaign = await campaignOf(10);

  const out = await run(campaign.id);
  expect(out.failed).toBe(3);
  expect(out.paused).toContain("paused after 3 failures");
  expect(out.paused).toContain("the subscriber has gone");

  const [after] = await db
    .select()
    .from(campaigns)
    .where(eq(campaigns.id, campaign.id))
    .limit(1);
  expect(after?.status).toBe("paused");
  expect(after?.pausedReason).toBe(out.paused ?? "");

  /*
   * The seven it claimed and never tried are pending again, not stuck in
   * `sending` for ever. A row left in flight by a stopped pass is a message
   * nobody sends and nobody can see.
   */
  const [counts] = await db
    .select({
      pending: sql<number>`count(*) filter (where status = 'pending')::int`,
      sending: sql<number>`count(*) filter (where status = 'sending')::int`,
      failed: sql<number>`count(*) filter (where status = 'failed')::int`,
    })
    .from(campaignMessages)
    .where(eq(campaignMessages.campaignId, campaign.id));
  expect(counts).toMatchObject({ pending: 7, sending: 0, failed: 3 });
});

test("a threshold of nothing means it never stops itself", async () => {
  await settings(500, 0);
  const campaign = await campaignOf(5);

  const out = await run(campaign.id);
  expect(out.failed).toBe(5);
  expect(out.paused).toBeUndefined();

  const [after] = await db
    .select()
    .from(campaigns)
    .where(eq(campaigns.id, campaign.id))
    .limit(1);
  // Nothing pending and nothing in flight, so the pass finished it.
  expect(after?.status).toBe("finished");
});

test("the rate is a floor on the gap between messages", async () => {
  // Fifty a second is a 20ms gap. Four of them is three gaps, so 60ms is the
  // floor — generous enough not to be a clock test, and impossible to reach
  // at all if the setting is read by nothing, which is the bug.
  await settings(50, 0);
  const campaign = await campaignOf(4);

  const started = Date.now();
  const out = await run(campaign.id);
  const took = Date.now() - started;

  expect(out.failed).toBe(4);
  expect(took).toBeGreaterThanOrEqual(55);
});

test("resuming a stopped campaign tries the ones that failed", async () => {
  await settings(500, 2);

  /*
   * A real list with one real person on it, because resuming goes through
   * the same door as sending and that door refuses a campaign nobody would
   * receive. The rest of the messages carry ids belonging to nobody, which
   * is what makes them fail.
   */
  const [list] = await db
    .insert(lists)
    .values({
      organizationId: orgId,
      name: `Resume ${suffix}`,
      optin: "single",
      publicKey: crypto.randomUUID().replace(/-/g, ""),
    })
    .returning();
  const [person] = await db
    .insert(subscribers)
    .values({
      organizationId: orgId,
      email: `resumed-${suffix}@example.test`,
      // `enabled` is the subscriber's own state; `confirmed` below is the
      // subscription's. The audience query reads both, and they are not the
      // same word for the same thing.
      status: "enabled",
      token: crypto.randomUUID(),
    })
    .returning();
  if (!list || !person) throw new Error("could not set the list up");
  await db.insert(subscriptions).values({
    organizationId: orgId,
    listId: list.id,
    subscriberId: person.id,
    status: "confirmed",
  });

  const campaign = await campaignOf(6);
  await db
    .insert(campaignLists)
    .values({ campaignId: campaign.id, listId: list.id });

  const stopped = await run(campaign.id);
  expect(stopped.paused).toContain("paused after 2 failures");

  /*
   * Those two messages were never delivered — the send threw — so putting
   * them back is the first copy, not a second one. Without it a resumed
   * campaign starts life over the threshold and stops at the next failure,
   * having fixed nothing.
   */
  // The file's own mail provider is what makes this door open; see beforeAll.
  const resumed = await startCampaign(orgId, campaign.id);
  expect(resumed).not.toHaveProperty("error");

  const [counts] = await db
    .select({
      failed: sql<number>`count(*) filter (where status = 'failed')::int`,
      pending: sql<number>`count(*) filter (where status = 'pending')::int`,
    })
    .from(campaignMessages)
    .where(eq(campaignMessages.campaignId, campaign.id));
  expect(counts?.failed).toBe(0);
  // The six that were there, plus the one real person the list adds.
  expect(counts?.pending).toBe(7);

  const [after] = await db
    .select()
    .from(campaigns)
    .where(eq(campaigns.id, campaign.id))
    .limit(1);
  expect(after?.status).toBe("running");
  // And the reason goes with it, or a stale one outlives what it named.
  expect(after?.pausedReason).toBeNull();
});

/**
 * No test in this repository may point a mail adapter at a hostname that has
 * to be resolved.
 *
 * `smtp.invalid.test` cost a CI run forty-five minutes: the suite passes in
 * seconds on a laptop, where an unknown host fails immediately, and hangs on
 * a machine whose resolver blackholes rather than refusing. The existing
 * tests all use `127.0.0.1` or `localhost`, which fail on connect and take no
 * DNS at all — that convention was already here and this is what keeps it.
 */
test("no test sends a mail adapter looking for a host that does not exist", async () => {
  const root = `${import.meta.dir}/../../../..`;
  const offenders: string[] = [];

  for await (const path of new Bun.Glob("packages/*/src/*.test.ts").scan({
    cwd: root,
    absolute: true,
  })) {
    const source = await Bun.file(path).text();
    for (const [, host] of source.matchAll(
      /SMTP_HOST\s*=\s*["']([^"']+)["']/g,
    )) {
      if (host !== "127.0.0.1" && host !== "localhost" && host !== "::1") {
        offenders.push(`${path.split("/packages/")[1]}: ${host}`);
      }
    }
  }

  expect(offenders).toEqual([]);
});
