import { afterAll, beforeAll, expect, test } from "bun:test";
import { auth } from "@sentrello/auth";
import { signUpAsOwner } from "@sentrello/auth/testing";
import { db, eq, inArray } from "@sentrello/db";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import {
  campaignLists,
  campaignMessages,
  campaigns,
  lists,
  smtpServers,
  subscribers,
  subscriptions,
} from "./schema";
import { startCampaign } from "./sending";
import { bulkMail } from "./smtp";

/**
 * A business whose only mail is the one it connected here.
 *
 * Which is the arrangement this module's settings are built around — a bulk
 * server of its own, so a campaign cannot damage the reputation carrying
 * password resets. Both doors asked `mailConfigured()`, which reads the
 * platform's environment and knows nothing about the row the business saved,
 * so "Send" and "Send a test" both answered *this instance has no email
 * provider configured* with a perfectly good server sitting behind them.
 */
const suffix = crypto.randomUUID().slice(0, 8);
let orgId: string;

const keyWas = process.env.RESEND_API_KEY;
const hostWas = process.env.SMTP_HOST;

beforeAll(async () => {
  // The point of the test: no platform mail at all. The suite shares one
  // process, so whichever file ran first may have left one behind.
  Reflect.deleteProperty(process.env, "RESEND_API_KEY");
  Reflect.deleteProperty(process.env, "SMTP_HOST");

  await runModuleMigrations(
    `${import.meta.dir}/../drizzle`,
    "__drizzle_migrations_newsletter",
  );

  const signUp = await signUpAsOwner({
    email: `own-server-${suffix}@example.test`,
    password: "correct-horse-battery-staple",
    name: "Owner",
  });
  const cookie = signUp.headers.get("set-cookie");
  if (!cookie) throw new Error("sign-up returned no session cookie");
  const headers = new Headers({ cookie, "content-type": "application/json" });
  const org = await auth.api.createOrganization({
    body: { name: `Own server ${suffix}`, slug: `own-server-${suffix}` },
    headers,
  });
  if (!org) throw new Error("could not create organization");
  orgId = org.id;
});

afterAll(async () => {
  if (keyWas !== undefined) process.env.RESEND_API_KEY = keyWas;
  if (hostWas !== undefined) process.env.SMTP_HOST = hostWas;
  if (!orgId) return;
  const mine = db
    .select({ id: campaigns.id })
    .from(campaigns)
    .where(eq(campaigns.organizationId, orgId));
  await db
    .delete(campaignLists)
    .where(inArray(campaignLists.campaignId, mine))
    .catch(() => {});
  for (const table of [
    campaignMessages,
    campaigns,
    subscriptions,
    subscribers,
    lists,
    smtpServers,
  ]) {
    await db
      .delete(table)
      .where(eq(table.organizationId, orgId))
      .catch(() => {});
  }

  // And the organisation itself. A leftover one is not litter: every public
  // page in this repo refuses to answer on an instance holding more than one,
  // so a file that keeps its own organisation fails 80 tests in three other
  // modules the next time the suite runs, naming none of them.
  const { schema } = await import("@sentrello/db");
  await db.delete(schema.member).where(eq(schema.member.organizationId, orgId));
  await db
    .delete(schema.organizations)
    .where(eq(schema.organizations.id, orgId));
  const [owner] = await db
    .select({ id: schema.user.id })
    .from(schema.user)
    .where(eq(schema.user.email, `own-server-${suffix}@example.test`));
  if (owner) {
    await db.delete(schema.session).where(eq(schema.session.userId, owner.id));
    await db.delete(schema.account).where(eq(schema.account.userId, owner.id));
    await db.delete(schema.user).where(eq(schema.user.id, owner.id));
  }
});

test("no mail anywhere means no way to send, and the door says so", async () => {
  expect(await bulkMail(orgId, "hello@example.test")).toBeNull();
});

test("a server of the module's own is a way to send", async () => {
  await db.insert(smtpServers).values({
    organizationId: orgId,
    name: "Bulk",
    host: "smtp.example.test",
    port: 587,
    username: "postmaster",
    password: "unsealed-in-a-test",
    enabled: true,
  });

  const bulk = await bulkMail(orgId, "hello@example.test");
  expect(bulk?.server?.host).toBe("smtp.example.test");

  // And the door opens: a real list with a real person on it, and a campaign
  // that has something to say. Nothing is sent — `startCampaign` writes the
  // rows and hands the sending to the queue.
  const [list] = await db
    .insert(lists)
    .values({
      organizationId: orgId,
      name: `Own ${suffix}`,
      optin: "single",
      publicKey: crypto.randomUUID().replace(/-/g, ""),
    })
    .returning();
  const [person] = await db
    .insert(subscribers)
    .values({
      organizationId: orgId,
      email: `own-${suffix}@example.test`,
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
  const [campaign] = await db
    .insert(campaigns)
    .values({
      organizationId: orgId,
      name: `Own ${suffix}`,
      subject: "Anything",
      bodyHtml: "<p>Anything</p>",
      status: "draft",
    })
    .returning();
  if (!campaign) throw new Error("could not create the campaign");
  await db
    .insert(campaignLists)
    .values({ campaignId: campaign.id, listId: list.id });

  expect(await startCampaign(orgId, campaign.id)).toEqual({ toSend: 1 });
});
