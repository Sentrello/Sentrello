import { afterAll, beforeAll, expect, test } from "bun:test";
import { auth } from "@sentrello/auth";
import { signUpAsOwner } from "@sentrello/auth/testing";
import { db, eq, inArray, schema } from "@sentrello/db";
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
 * A pass that died with rows in its hands.
 *
 * A batch claims its rows by moving them to `sending`. A deploy, a crash or
 * the OOM killer in the middle of that batch left them there for ever: the
 * only thing that put `sending` back was the pause, so those people never got
 * the campaign — and because `sending` counts as in flight, the campaign never
 * finished either.
 */
const suffix = crypto.randomUUID().slice(0, 8);
const app = registerForTest(newsletter);

let orgId: string;
let headers: Headers;

/** Every message that reached the provider, with the key it carried. */
const delivered: { to: string; key: string | null }[] = [];
/** Run while a message is with the provider, before the send returns. */
let duringSend: (() => Promise<void>) | null = null;

// The API-key adapter with `fetch` answering for the provider, as in
// throttle.test.ts, so a send is something this file can count.
const keyWas = process.env.RESEND_API_KEY;
const fromWas = process.env.EMAIL_FROM;
const realFetch = globalThis.fetch;

beforeAll(async () => {
  process.env.RESEND_API_KEY = "re_test_not_a_real_key";
  process.env.EMAIL_FROM = "Sentrello <tests@example.test>";
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    if (URL.parse(String(url))?.hostname !== "api.resend.com") {
      return realFetch(url as string, init);
    }
    const body = JSON.parse(String(init?.body ?? "{}")) as { to: string };
    const sent = new Headers(init?.headers);
    delivered.push({ to: body.to, key: sent.get("idempotency-key") });
    const now = duringSend;
    duringSend = null;
    if (now) await now();
    return new Response(JSON.stringify({ id: "test" }), { status: 200 });
  }) as unknown as typeof fetch;

  await runModuleMigrations(
    `${import.meta.dir}/../drizzle`,
    "__drizzle_migrations_newsletter",
  );

  const signUp = await signUpAsOwner({
    email: `stranded-${suffix}@example.test`,
    password: "correct-horse-battery-staple",
    name: "Owner",
  });
  const set = signUp.headers.get("set-cookie");
  if (!set) throw new Error("sign-up returned no session cookie");
  headers = new Headers({
    cookie: set,
    "content-type": "application/json",
  });

  const org = await auth.api.createOrganization({
    body: { name: `Stranded ${suffix}`, slug: `stranded-${suffix}` },
    headers,
  });
  if (!org) throw new Error("could not create organization");
  orgId = org.id;
  await auth.api.setActiveOrganization({
    body: { organizationId: orgId },
    headers,
  });

  await db
    .insert(newsletterSettings)
    .values({ organizationId: orgId, messageRate: 500, maxErrors: 0 });
});

afterAll(async () => {
  globalThis.fetch = realFetch;
  if (keyWas === undefined)
    Reflect.deleteProperty(process.env, "RESEND_API_KEY");
  else process.env.RESEND_API_KEY = keyWas;
  if (fromWas === undefined) Reflect.deleteProperty(process.env, "EMAIL_FROM");
  else process.env.EMAIL_FROM = fromWas;

  const tidy = async (run: () => Promise<unknown>) => {
    await run().catch(() => {});
  };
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
    lists,
    subscribers,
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

/** A running campaign, one real person per message, in the states given. */
async function campaignWith(
  messages: { status: "pending" | "sending"; claimedAt: Date | null }[],
) {
  const [campaign] = await db
    .insert(campaigns)
    .values({
      organizationId: orgId,
      name: `Stranded ${crypto.randomUUID().slice(0, 6)}`,
      subject: "Autumn opening hours",
      bodyHtml: "<p>We open at eight from Monday.</p>",
      status: "running",
      toSend: messages.length,
    })
    .returning();
  if (!campaign) throw new Error("could not create the campaign");

  const people = await db
    .insert(subscribers)
    .values(
      messages.map(() => ({
        organizationId: orgId,
        email: `reader-${crypto.randomUUID().slice(0, 8)}@example.test`,
        status: "enabled",
        token: crypto.randomUUID(),
      })),
    )
    .returning();

  // On a list the campaign goes to, confirmed: the send asks again whether
  // each person still wants it, and somebody on no list does not.
  const [list] = await db
    .insert(lists)
    .values({
      organizationId: orgId,
      name: `Readers ${campaign.id.slice(0, 6)}`,
      publicKey: crypto.randomUUID(),
    })
    .returning();
  if (!list) throw new Error("could not create the list");
  await db
    .insert(campaignLists)
    .values({ campaignId: campaign.id, listId: list.id });
  await db.insert(subscriptions).values(
    people.map((person) => ({
      organizationId: orgId,
      subscriberId: person.id,
      listId: list.id,
      status: "confirmed",
    })),
  );

  const rows = await db
    .insert(campaignMessages)
    .values(
      messages.map((m, i) => ({
        organizationId: orgId,
        campaignId: campaign.id,
        subscriberId: people[i]?.id ?? crypto.randomUUID(),
        status: m.status,
        claimedAt: m.claimedAt,
      })),
    )
    .returning();
  return { campaign, people, rows, list };
}

const run = (campaignId: string) =>
  sendBatch({
    organizationId: orgId,
    campaignId,
    baseUrl: "http://localhost:3000",
    businessName: "Stranded",
  });

test("rows a dead pass left sending are sent by the next one, once each", async () => {
  const anHourAgo = new Date(Date.now() - 60 * 60 * 1000);
  const { campaign, people, rows } = await campaignWith([
    { status: "sending", claimedAt: anHourAgo },
    // Stranded before the claim was stamped at all.
    { status: "sending", claimedAt: null },
    { status: "pending", claimedAt: null },
  ]);
  delivered.length = 0;

  const out = await run(campaign.id);
  expect(out.sent).toBe(3);
  expect(out.done).toBe(true);

  const [after] = await db
    .select({ status: campaigns.status, sent: campaigns.sent })
    .from(campaigns)
    .where(eq(campaigns.id, campaign.id));
  expect(after).toEqual({ status: "finished", sent: 3 });

  const addresses = people.map((p) => p.email).sort();
  expect(delivered.map((d) => d.to).sort()).toEqual(addresses);

  /*
   * The key is the row, so a row put back after the provider had already
   * taken it is recognised as the same message rather than a second one.
   */
  expect(delivered.map((d) => d.key).sort()).toEqual(
    rows.map((r) => `newsletter/${r.id}`).sort(),
  );

  // And another pass sends nothing more.
  delivered.length = 0;
  await run(campaign.id);
  expect(delivered).toEqual([]);
});

test("a row a live pass claimed a moment ago is left to that pass", async () => {
  const { campaign, rows } = await campaignWith([
    { status: "sending", claimedAt: new Date() },
    { status: "pending", claimedAt: null },
  ]);
  delivered.length = 0;

  const out = await run(campaign.id);
  expect(out.sent).toBe(1);
  expect(out.done).toBe(false);
  expect(delivered).toHaveLength(1);

  const [live] = await db
    .select({ status: campaignMessages.status })
    .from(campaignMessages)
    .where(eq(campaignMessages.id, rows[0]?.id ?? ""));
  expect(live?.status).toBe("sending");

  const [after] = await db
    .select({ status: campaigns.status })
    .from(campaigns)
    .where(eq(campaigns.id, campaign.id));
  expect(after?.status).toBe("running");
});

test("a claim is stamped when it is taken", async () => {
  // A rate of nothing would leave the claim unstamped and the row looking
  // stranded to the very next pass; this is what stops that.
  const { campaign, rows } = await campaignWith([
    { status: "pending", claimedAt: null },
  ]);
  const before = Date.now();
  await run(campaign.id);

  const [row] = await db
    .select({ claimedAt: campaignMessages.claimedAt })
    .from(campaignMessages)
    .where(eq(campaignMessages.id, rows[0]?.id ?? ""));
  expect(row?.claimedAt?.getTime() ?? 0).toBeGreaterThanOrEqual(before - 1000);
});

/*
 * Consent is asked again when the message goes, not only when it was queued.
 *
 * The queue is written when a campaign starts, and nothing took anybody off it
 * afterwards: an unsubscribe, a blocklist or an archived list after the start
 * — or during a pause of a week — and the campaign still reached them.
 */
test("somebody who stopped after the campaign was queued is not written to", async () => {
  const { campaign, people, rows } = await campaignWith([
    { status: "pending", claimedAt: null },
    { status: "pending", claimedAt: null },
    { status: "pending", claimedAt: null },
  ]);
  const [stays, unsubscribed, blocklisted] = people;
  if (!stays || !unsubscribed || !blocklisted) throw new Error("no people");
  await db
    .update(subscriptions)
    .set({ status: "unsubscribed" })
    .where(eq(subscriptions.subscriberId, unsubscribed.id));
  await db
    .update(subscribers)
    .set({ status: "blocklisted" })
    .where(eq(subscribers.id, blocklisted.id));

  delivered.length = 0;
  await run(campaign.id);

  expect(delivered.map((d) => d.to)).toEqual([stays.email]);
  const after = await db
    .select()
    .from(campaignMessages)
    .where(
      inArray(
        campaignMessages.id,
        rows.map((r) => r.id),
      ),
    );
  const statusOf = (id: string) =>
    after.find((r) => r.subscriberId === id)?.status;
  expect(statusOf(unsubscribed.id)).toBe("cancelled");
  expect(statusOf(blocklisted.id)).toBe("cancelled");
  const [done] = await db
    .select({ status: campaigns.status })
    .from(campaigns)
    .where(eq(campaigns.id, campaign.id));
  expect(done?.status).toBe("finished");
});

test("a list archived after the campaign was queued is not sent to", async () => {
  const { campaign, list } = await campaignWith([
    { status: "pending", claimedAt: null },
  ]);
  await db.update(lists).set({ archived: true }).where(eq(lists.id, list.id));

  delivered.length = 0;
  await run(campaign.id);
  expect(delivered, "an archived list was still written to").toEqual([]);
});

/*
 * A pause or a cancel reaches the batch already going out.
 *
 * The batch read the campaign's status once, before its first message, and
 * then sent all it had claimed whatever happened next. And the pause put
 * those same rows back in the queue while the batch was still sending them,
 * so a resume in that window had a second pass send them again.
 */
const press = (campaignId: string, what: "pause" | "cancel") =>
  app.request(`/api/newsletter/campaigns/${campaignId}/${what}`, {
    method: "POST",
    headers,
  });

test("a pause stops the batch in flight, and what it did not reach waits", async () => {
  const { campaign, rows } = await campaignWith([
    { status: "pending", claimedAt: null },
    { status: "pending", claimedAt: null },
    { status: "pending", claimedAt: null },
  ]);
  delivered.length = 0;
  duringSend = async () => {
    expect((await press(campaign.id, "pause")).status).toBe(200);
  };
  await run(campaign.id);

  expect(delivered, "the batch sent on after the pause").toHaveLength(1);
  const after = await db
    .select({ status: campaignMessages.status })
    .from(campaignMessages)
    .where(
      inArray(
        campaignMessages.id,
        rows.map((r) => r.id),
      ),
    );
  expect(after.map((r) => r.status).sort()).toEqual([
    "pending",
    "pending",
    "sent",
  ]);
});

test("a cancel stops the batch in flight, and nothing it held stays queued", async () => {
  const { campaign, rows } = await campaignWith([
    { status: "pending", claimedAt: null },
    { status: "pending", claimedAt: null },
    { status: "pending", claimedAt: null },
  ]);
  delivered.length = 0;
  duringSend = async () => {
    expect((await press(campaign.id, "cancel")).status).toBe(200);
  };
  await run(campaign.id);

  expect(delivered, "the batch sent on after the cancel").toHaveLength(1);
  const after = await db
    .select({ status: campaignMessages.status })
    .from(campaignMessages)
    .where(
      inArray(
        campaignMessages.id,
        rows.map((r) => r.id),
      ),
    );
  expect(after.map((r) => r.status).sort()).toEqual([
    "cancelled",
    "cancelled",
    "sent",
  ]);
});

test("a resume while the paused batch is still sending writes to nobody twice", async () => {
  const { campaign, people } = await campaignWith([
    { status: "pending", claimedAt: null },
    { status: "pending", claimedAt: null },
    { status: "pending", claimedAt: null },
  ]);
  delivered.length = 0;
  duringSend = async () => {
    expect((await press(campaign.id, "pause")).status).toBe(200);
    const resumed = await startCampaign(orgId, campaign.id);
    expect("error" in resumed).toBe(false);
    // The resume's own first pass, while the first is still mid-message.
    await run(campaign.id);
  };
  await run(campaign.id);
  // And the job's next ticks, until it lands.
  for (let i = 0; i < 3; i++) await run(campaign.id);

  expect(delivered.map((d) => d.to).sort()).toEqual(
    people.map((p) => p.email).sort(),
  );
  const [after] = await db
    .select({ status: campaigns.status, sent: campaigns.sent })
    .from(campaigns)
    .where(eq(campaigns.id, campaign.id));
  expect(after).toEqual({ status: "finished", sent: 3 });
});
