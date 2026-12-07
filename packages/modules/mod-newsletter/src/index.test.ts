import { afterAll, beforeAll, expect, test } from "bun:test";
import { auth } from "@sentrello/auth";
import { signUpAsOwner } from "@sentrello/auth/testing";
import { and, db, eq, inArray, schema } from "@sentrello/db";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import { dropOrganization, makeOrganization } from "@sentrello/db/testing";
import {
  MARKETING_OPT_OUT,
  type MarketingOptOut,
  moduleService,
  registerForTest,
  resetRateLimits,
} from "@sentrello/module-sdk";
import newsletter from "./index";
import { confirmPath, signRedirect } from "./render";
import {
  bounces,
  campaignLists,
  campaignMessages,
  campaigns,
  campaignViews,
  lists,
  newsletterSettings,
  smtpServers,
  subscribers,
  subscriptions,
} from "./schema";
import { audienceIds } from "./segments";
import { recipientsFor, startCampaign } from "./sending";

/**
 * The mailing list, end to end.
 *
 * The things that must not be wrong, in the order they would hurt: who a
 * campaign reaches, that nobody is written to twice, and that unsubscribing
 * works from an email with no account.
 */

const suffix = crypto.randomUUID().slice(0, 8);
const email = `news-${suffix}@example.test`;
// A confirmation or a campaign carries links only when the instance knows its
// address.
const savedBase = process.env.SENTRELLO_BASE_URL;
process.env.SENTRELLO_BASE_URL ??= "http://localhost:3000";
afterAll(() => {
  if (savedBase === undefined)
    Reflect.deleteProperty(process.env, "SENTRELLO_BASE_URL");
  else process.env.SENTRELLO_BASE_URL = savedBase;
});
const app = registerForTest(newsletter);

let orgId: string;
let headers: Headers;

let smtpWasSet = false;

beforeAll(async () => {
  /**
   * A campaign refuses to start on an instance with no mail provider — better
   * there than eleven thousand rows later. The adapter is a no-op without a
   * real host, so this makes the guard pass without sending anything.
   */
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
    body: { name: `Newsletter ${suffix}`, slug: `news-${suffix}` },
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
  if (!smtpWasSet) process.env.SMTP_HOST = undefined;
  const mine = await db
    .select({ id: campaigns.id })
    .from(campaigns)
    .where(eq(campaigns.organizationId, orgId));
  if (mine.length > 0) {
    await db.delete(campaignLists).where(
      inArray(
        campaignLists.campaignId,
        mine.map((m) => m.id),
      ),
    );
  }
  await db
    .delete(campaignMessages)
    .where(eq(campaignMessages.organizationId, orgId));
  await db.delete(campaigns).where(eq(campaigns.organizationId, orgId));
  await db.delete(subscriptions).where(eq(subscriptions.organizationId, orgId));
  await db.delete(subscribers).where(eq(subscribers.organizationId, orgId));
  await db.delete(lists).where(eq(lists.organizationId, orgId));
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

const post = (path: string, body: unknown) =>
  app.request(`http://localhost${path}`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });

async function makeList(name: string, optin: string, visibility = "private") {
  const res = await post("/api/newsletter/lists", { name, optin, visibility });
  const body = (await res.json()) as { list?: { id: string } };
  if (!body.list) throw new Error(`could not make ${name}`);
  return body.list.id;
}

test("a double opt-in list holds people back until they confirm", async () => {
  const single = await makeList(`Single ${suffix}`, "single");
  const double = await makeList(`Double ${suffix}`, "double");

  await post("/api/newsletter/subscribers", {
    email: `a-${suffix}@reader.test`,
    name: "Ada",
    listIds: [single],
  });
  await post("/api/newsletter/subscribers", {
    email: `b-${suffix}@reader.test`,
    name: "Bo",
    listIds: [double],
  });

  const made = await post("/api/newsletter/campaigns", {
    name: `Both ${suffix}`,
    subject: "Hello",
    bodyHtml: "<p>Hello</p>",
    listIds: [single, double],
  });
  const { campaign } = (await made.json()) as { campaign: { id: string } };

  /**
   * Only the confirmed on a double opt-in list, and that is the whole point of
   * the list being double opt-in.
   */
  const reach = await recipientsFor(orgId, campaign.id);
  expect(reach).toHaveLength(1);

  // Confirming brings them in.
  const [bo] = await db
    .select()
    .from(subscribers)
    .where(eq(subscribers.email, `b-${suffix}@reader.test`));
  if (!bo) throw new Error("Bo was never created");
  /*
   * A POST, because the link in the mail now shows a button and the button
   * confirms. A GET there used to do the writing, which meant Outlook Safe Links,
   * Proofpoint and Gmail's prefetch confirmed the subscription before the person
   * saw it — and filed the scanner's address as the evidence they held the mailbox.
   */
  await app.request(`http://localhost${confirmPath(bo.token)}`, {
    method: "POST",
  });

  expect(await recipientsFor(orgId, campaign.id)).toHaveLength(2);
});

test("somebody on two of a campaign's lists is one recipient", async () => {
  const one = await makeList(`One ${suffix}`, "single");
  const two = await makeList(`Two ${suffix}`, "single");

  const shared = `shared-${suffix}@reader.test`;
  await post("/api/newsletter/subscribers", {
    email: shared,
    listIds: [one, two],
  });

  const made = await post("/api/newsletter/campaigns", {
    name: `Overlap ${suffix}`,
    subject: "Hi",
    bodyHtml: "<p>Hi</p>",
    listIds: [one, two],
  });
  const { campaign } = (await made.json()) as { campaign: { id: string } };

  // Two lists, one letter. The unique index is what makes this true, and this
  // is the test that says so.
  expect(await recipientsFor(orgId, campaign.id)).toHaveLength(1);
});

test("a blocklisted person receives nothing, whatever list they are on", async () => {
  const list = await makeList(`Blocked ${suffix}`, "single");
  const res = await post("/api/newsletter/subscribers", {
    email: `blocked-${suffix}@reader.test`,
    listIds: [list],
  });
  const { subscriber } = (await res.json()) as { subscriber: { id: string } };

  await app.request(
    `http://localhost/api/newsletter/subscribers/${subscriber.id}`,
    {
      method: "PATCH",
      headers,
      body: JSON.stringify({ status: "blocklisted" }),
    },
  );

  const made = await post("/api/newsletter/campaigns", {
    name: `To blocked ${suffix}`,
    subject: "Hi",
    bodyHtml: "<p>Hi</p>",
    listIds: [list],
  });
  const { campaign } = (await made.json()) as { campaign: { id: string } };
  expect(await recipientsFor(orgId, campaign.id)).toHaveLength(0);
});

/**
 * The one that matters most.
 *
 * A job that crashes halfway through eleven thousand emails and restarts from
 * the top has written to five thousand people twice, and there is no apology
 * for that which works.
 */
test("starting a campaign twice does not queue anybody twice", async () => {
  const list = await makeList(`Once ${suffix}`, "single");
  for (const name of ["x", "y", "z"]) {
    await post("/api/newsletter/subscribers", {
      email: `${name}-once-${suffix}@reader.test`,
      listIds: [list],
    });
  }

  const made = await post("/api/newsletter/campaigns", {
    name: `Once ${suffix}`,
    subject: "Once",
    bodyHtml: "<p>Once</p>",
    listIds: [list],
  });
  const { campaign } = (await made.json()) as { campaign: { id: string } };

  const first = await startCampaign(orgId, campaign.id);
  expect(first).toEqual({ toSend: 3 });

  // A message that has already gone stays gone; the row is the record.
  await db
    .update(campaignMessages)
    .set({ status: "sent", sentAt: new Date() })
    .where(eq(campaignMessages.campaignId, campaign.id));

  // Pausing and starting again is the resume path.
  await db
    .update(campaigns)
    .set({ status: "paused" })
    .where(eq(campaigns.id, campaign.id));
  await startCampaign(orgId, campaign.id);

  const rows = await db
    .select()
    .from(campaignMessages)
    .where(eq(campaignMessages.campaignId, campaign.id));
  expect(rows).toHaveLength(3);
  expect(rows.every((r) => r.status === "sent")).toBe(true);
});

test("ten starts of one campaign at once start it once", async () => {
  const list = await makeList(`Race ${suffix}`, "single");
  for (const name of ["p", "q"]) {
    await post("/api/newsletter/subscribers", {
      email: `${name}-race-${suffix}@reader.test`,
      listIds: [list],
    });
  }
  const made = await post("/api/newsletter/campaigns", {
    name: `Race ${suffix}`,
    subject: "Race",
    bodyHtml: "<p>Race</p>",
    listIds: [list],
  });
  const { campaign } = (await made.json()) as { campaign: { id: string } };

  const results = await Promise.all(
    Array.from({ length: 10 }, () => startCampaign(orgId, campaign.id)),
  );
  expect(results.filter((r) => !("error" in r))).toEqual([{ toSend: 2 }]);
  expect(results.filter((r) => "error" in r)).toHaveLength(9);
  const rows = await db
    .select()
    .from(campaignMessages)
    .where(eq(campaignMessages.campaignId, campaign.id));
  expect(rows).toHaveLength(2);
});

test("a cancelled campaign cannot be sent", async () => {
  // Somebody to send to, so the refusal is the cancellation and not an
  // empty list.
  const list = await makeList(`Cancelled ${suffix}`, "single");
  await post("/api/newsletter/subscribers", {
    email: `c-cancelled-${suffix}@reader.test`,
    listIds: [list],
  });
  const made = await post("/api/newsletter/campaigns", {
    name: `Cancelled ${suffix}`,
    subject: "x",
    bodyHtml: "<p>x</p>",
    listIds: [list],
  });
  const { campaign } = (await made.json()) as { campaign: { id: string } };
  await db
    .update(campaigns)
    .set({ status: "cancelled" })
    .where(eq(campaigns.id, campaign.id));
  const res = await post(`/api/newsletter/campaigns/${campaign.id}/send`, {});
  expect(res.status).toBe(409);
  const [row] = await db
    .select({ status: campaigns.status })
    .from(campaigns)
    .where(eq(campaigns.id, campaign.id));
  expect(row?.status).toBe("cancelled");
});

test("a campaign that has been sent cannot be edited", async () => {
  const made = await post("/api/newsletter/campaigns", {
    name: `Gone ${suffix}`,
    subject: "Gone",
    bodyHtml: "<p>Gone</p>",
  });
  const { campaign } = (await made.json()) as { campaign: { id: string } };

  await db
    .update(campaigns)
    .set({ status: "finished" })
    .where(eq(campaigns.id, campaign.id));

  const res = await app.request(
    `http://localhost/api/newsletter/campaigns/${campaign.id}`,
    {
      method: "PATCH",
      headers,
      body: JSON.stringify({ bodyHtml: "<p>Changed</p>" }),
    },
  );
  // Half the recipients receiving one letter and half another, under the same
  // subject line, with no record of which.
  expect(res.status).toBe(409);
});

test("unsubscribing works from an email, with no account", async () => {
  const list = await makeList(`Leaving ${suffix}`, "single");
  await post("/api/newsletter/subscribers", {
    email: `leaving-${suffix}@reader.test`,
    listIds: [list],
  });

  const [person] = await db
    .select()
    .from(subscribers)
    .where(eq(subscribers.email, `leaving-${suffix}@reader.test`));
  if (!person) throw new Error("they were never created");

  // No cookie, no session: exactly what a mail client sends.
  const page = await app.request(
    `http://localhost/newsletter/unsubscribe/${person.token}`,
  );
  expect(page.status).toBe(200);
  const drawn = await page.text();
  expect(drawn).toContain(person.email);
  // The switch every customer-facing page carries, pointing back at this one.
  expect(drawn).toContain(`/newsletter/unsubscribe/${person.token}?theme=dark`);

  // And asking for it is answered in the colours asked for, with a cookie
  // that carries the choice on to the next module's page.
  const dark = await app.request(
    `http://localhost/newsletter/unsubscribe/${person.token}?theme=dark`,
  );
  expect(await dark.text()).toContain('data-theme="dark"');
  expect(dark.headers.get("set-cookie")).toContain("sentrello_theme=dark");

  const done = await app.request(
    `http://localhost/newsletter/unsubscribe/${person.token}`,
    { method: "POST", body: new URLSearchParams({ action: "all" }) },
  );
  expect(done.status).toBe(200);

  const [after] = await db
    .select()
    .from(subscriptions)
    .where(eq(subscriptions.subscriberId, person.id));
  expect(after?.status).toBe("unsubscribed");
});

/*
 * "No more marketing email" is one promise kept in two places: the lists here
 * and the CRM's tick, which automated mail reads. Each door shuts both.
 */
test("leaving every list takes the CRM's tick off as well", async () => {
  const list = await makeList(`Tick ${suffix}`, "single");
  const address = `ticked-${suffix}@reader.test`;
  const [contact] = await db
    .insert(schema.contacts)
    .values({
      organizationId: orgId,
      name: "Ticked",
      email: address,
      hasNewsletter: true,
    })
    .returning({ id: schema.contacts.id });
  await post("/api/newsletter/subscribers", {
    email: address,
    listIds: [list],
  });
  const [person] = await db
    .select()
    .from(subscribers)
    .where(eq(subscribers.email, address));
  if (!person || !contact) throw new Error("they were never created");

  await app.request(`http://localhost/newsletter/unsubscribe/${person.token}`, {
    method: "POST",
    body: new URLSearchParams({ action: "all" }),
  });

  const [after] = await db
    .select({ on: schema.contacts.hasNewsletter })
    .from(schema.contacts)
    .where(eq(schema.contacts.id, contact.id));
  expect(after?.on).toBe(false);
});

test("the CRM's unsubscribe link stops campaigns too", async () => {
  const list = await makeList(`Crm stop ${suffix}`, "single");
  const address = `crm-stop-${suffix}@reader.test`;
  await post("/api/newsletter/subscribers", {
    email: address,
    listIds: [list],
  });
  const [person] = await db
    .select()
    .from(subscribers)
    .where(eq(subscribers.email, address));
  if (!person) throw new Error("they were never created");

  // Found by address: this subscriber was never linked to the contact.
  await moduleService<MarketingOptOut>(MARKETING_OPT_OUT)(
    orgId,
    { contactId: crypto.randomUUID(), email: address.toUpperCase() },
    { page: "/unsubscribe" },
  );

  const [after] = await db
    .select()
    .from(subscriptions)
    .where(eq(subscriptions.subscriberId, person.id));
  expect(after?.status).toBe("unsubscribed");
  expect(
    await audienceIds(orgId, [{ listId: list, optin: "single" }]),
  ).not.toContain(person.id);
});

test("an import does not resubscribe somebody who asked to stop", async () => {
  const list = await makeList(`Reimport ${suffix}`, "single");
  const address = `stopped-${suffix}@reader.test`;

  await post("/api/newsletter/subscribers", {
    email: address,
    listIds: [list],
  });
  const [person] = await db
    .select()
    .from(subscribers)
    .where(eq(subscribers.email, address));
  if (!person) throw new Error("they were never created");

  await app.request(`http://localhost/newsletter/unsubscribe/${person.token}`, {
    method: "POST",
    body: new URLSearchParams({ action: "all" }),
  });

  // The business speaking, not the person. This is how a business ends up
  // mailing people who asked it to stop.
  const res = await post("/api/newsletter/import", {
    csv: `email,name\n${address},Stopped`,
    listIds: [list],
  });
  expect(res.status).toBe(200);

  const [after] = await db
    .select()
    .from(subscriptions)
    .where(eq(subscriptions.subscriberId, person.id));
  expect(after?.status).toBe("unsubscribed");
});

/**
 * A move to a new instance: the export, imported. Its status and lists columns
 * were kept as attributes, and everybody who had left was put back on.
 */
test("an export imported elsewhere keeps who left and who is blocklisted", async () => {
  const list = await makeList(`Moved ${suffix}`, "single", "private");
  const left = `left-${suffix}@reader.test`;
  const barred = `barred-${suffix}@reader.test`;
  const stays = `stays-${suffix}@reader.test`;
  const res = await post("/api/newsletter/import", {
    csv: [
      "Name,Address,Email,status,lists,city",
      `Left,1 Road,${left},enabled,Moved ${suffix} (unsubscribed),Leeds`,
      `Barred,2 Road,${barred},blocklisted,,York`,
      `Stays,3 Road,${stays},enabled,Moved ${suffix} (confirmed),Hull`,
    ].join("\n"),
    listIds: [list],
  });
  expect(res.status).toBe(200);

  const on = async (address: string) => {
    const [person] = await db
      .select()
      .from(subscribers)
      .where(eq(subscribers.email, address));
    const memberships = person
      ? await db
          .select()
          .from(subscriptions)
          .where(eq(subscriptions.subscriberId, person.id))
      : [];
    return { person, memberships };
  };
  expect((await on(left)).memberships).toHaveLength(0);
  const b = await on(barred);
  expect(b.person?.status).toBe("blocklisted");
  expect(b.memberships).toHaveLength(0);
  const s = await on(stays);
  expect(s.memberships).toHaveLength(1);
  // "Email" is the address, not "Address"; and status and lists are not
  // attributes to carry round.
  expect(s.person?.attribs).toEqual({ Address: "3 Road", city: "Hull" });
});

// The lists column is joined, not looked up from an id list per person: each
// row names its own lists, and only for people on the chosen list.
test("an export names each person's own lists", async () => {
  const list = await makeList(`Export ${suffix}`, "single", "private");
  const other = await makeList(`Other ${suffix}`, "single", "private");
  const one = `one-${suffix}@reader.test`;
  const two = `two-${suffix}@reader.test`;
  await post("/api/newsletter/import", {
    csv: `email\n${one}\n${two}`,
    listIds: [list],
  });
  await post("/api/newsletter/import", {
    csv: `email\n${two}\noff-${suffix}@reader.test`,
    listIds: [other],
  });

  const res = await app.request(
    `http://localhost/api/newsletter/export.csv?listId=${list}`,
    { headers },
  );
  expect(res.status).toBe(200);
  const lines = (await res.text()).trim().split(/\r?\n/).slice(1);
  expect(lines).toHaveLength(2);
  const row = (address: string) => lines.find((l) => l.startsWith(address));
  expect(row(one)).toContain(`Export ${suffix} (confirmed)`);
  expect(row(one)).not.toContain(`Other ${suffix}`);
  expect(row(two)).toContain(`Export ${suffix} (confirmed)`);
  expect(row(two)).toContain(`Other ${suffix} (confirmed)`);
});

// Past the ceiling it is refused before a row is written, not cut off half
// way through by the clock.
test("a list too long for one import is refused up front", async () => {
  const csv = [
    "email",
    ...Array.from({ length: 10_001 }, (_, i) => `n${i}@x.test`),
  ].join("\n");
  const res = await post("/api/newsletter/import", { csv, listIds: [] });
  expect(res.status).toBe(413);
  const [none] = await db
    .select()
    .from(subscribers)
    .where(eq(subscribers.email, "n0@x.test"));
  expect(none).toBeUndefined();
});

test("subscribing through the public page asks again, and that is allowed", async () => {
  const list = await makeList(`Public ${suffix}`, "single", "public");
  const address = `back-${suffix}@reader.test`;

  await post("/api/newsletter/subscribers", {
    email: address,
    listIds: [list],
  });
  const [person] = await db
    .select()
    .from(subscribers)
    .where(eq(subscribers.email, address));
  if (!person) throw new Error("they were never created");
  await app.request(`http://localhost/newsletter/unsubscribe/${person.token}`, {
    method: "POST",
    body: new URLSearchParams({ action: "all" }),
  });

  /*
   * They are standing here asking again, which is different from being imported
   * by the business — and different again from being *proved* to be them.
   *
   * This used to assert `confirmed`: a single opt-in list put a previously
   * unsubscribed address straight back on, on the strength of somebody typing it.
   * Nothing on that form proves who is typing, so the reversal was available to
   * anybody who knew the address. Asking again is still allowed and still
   * reinstates the row — as `unconfirmed`, until the inbox answers.
   *
   * A first-time subscriber to a single opt-in list is unaffected: there is
   * nothing to reverse, and making them confirm would be a different product.
   */
  const sent: { to?: string; html?: string }[] = [];
  const was = {
    key: process.env.RESEND_API_KEY,
    from: process.env.EMAIL_FROM,
    fetch: globalThis.fetch,
  };
  process.env.RESEND_API_KEY = "test-key-not-a-real-one";
  process.env.EMAIL_FROM = "fallback@example.test";
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    if (URL.parse(String(url))?.hostname !== "api.resend.com") {
      throw new Error(`a test asked the real network for ${url}`);
    }
    sent.push(JSON.parse(String(init.body)));
    return new Response("{}", { status: 200 });
  }) as unknown as typeof fetch;
  let res: Response;
  try {
    res = await app.request("http://localhost/newsletter/subscribe", {
      method: "POST",
      body: new URLSearchParams({ email: address, lists: list }),
    });
  } finally {
    globalThis.fetch = was.fetch;
    for (const [name, value] of [
      ["RESEND_API_KEY", was.key],
      ["EMAIL_FROM", was.from],
    ] as const) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
  expect(res.status).toBe(200);

  const [after] = await db
    .select()
    .from(subscriptions)
    .where(eq(subscriptions.subscriberId, person.id));
  expect(after?.status).toBe("unconfirmed");

  /*
   * And they are asked. Only double opt-in lists used to get a confirmation,
   * so a returning address on a single opt-in list sat unconfirmed for good,
   * waiting on a mail nobody sent.
   */
  expect(sent.map((m) => m.to)).toEqual([address]);
  const link = /href="([^"]*\/newsletter\/confirm\/[^"]*)"/
    .exec(String(sent[0]?.html))?.[1]
    ?.replaceAll("&amp;", "&")
    .replace(/^https?:\/\/[^/]*/, "http://localhost");
  expect(link, "no confirmation link in the message").toBeDefined();

  // Not written to until they answer: the form proves nothing about who typed.
  const reach = () => audienceIds(orgId, [{ listId: list, optin: "single" }]);
  expect(await reach()).not.toContain(person.id);

  // The bare token is the one in every newsletter's footer; it confirms nothing.
  await app.request(`http://localhost/newsletter/confirm/${person.token}`, {
    method: "POST",
  });
  expect(await reach()).not.toContain(person.id);

  // The link from the inbox does.
  const pressed = await app.request(link ?? "", { method: "POST" });
  expect(pressed.status).toBe(200);
  const [confirmed] = await db
    .select()
    .from(subscriptions)
    .where(eq(subscriptions.subscriberId, person.id));
  expect(confirmed?.status).toBe("confirmed");
  const [lifted] = await db
    .select()
    .from(subscribers)
    .where(eq(subscribers.id, person.id));
  expect(lifted?.status).toBe("enabled");
  expect(await reach()).toContain(person.id);
});

/** And a first-time subscriber is still taken at their word. */
test("a new address on a single opt-in list is confirmed at once", async () => {
  const list = await makeList(`Fresh ${suffix}`, "single", "public");
  const address = `fresh-${suffix}@reader.test`;

  const res = await app.request("http://localhost/newsletter/subscribe", {
    method: "POST",
    body: new URLSearchParams({ email: address, lists: list }),
  });
  expect(res.status).toBe(200);

  const [person] = await db
    .select()
    .from(subscribers)
    .where(eq(subscribers.email, address));
  const [row] = await db
    .select()
    .from(subscriptions)
    .where(eq(subscriptions.subscriberId, person?.id as string));
  expect(row?.status).toBe("confirmed");
});

test("a private list is never offered on the public page", async () => {
  const hidden = await makeList(`Hidden ${suffix}`, "single", "private");
  const page = await app.request("http://localhost/newsletter/subscribe");
  const html = await page.text();
  // Otherwise somebody signs themselves up to the staff announcements.
  expect(html).not.toContain(hidden);
});

/*
 * Archived is closed on this page too.
 *
 * The embedded form refused an archived list; the hosted page asked only
 * whether a list was public, so an archived one was still offered and still
 * took signups.
 */
test("an archived list is neither offered nor joined on the public page", async () => {
  const shut = await makeList(`Shut ${suffix}`, "single", "public");
  await db.update(lists).set({ archived: true }).where(eq(lists.id, shut));

  const html = await (
    await app.request("http://localhost/newsletter/subscribe")
  ).text();
  expect(html, "an archived list was offered").not.toContain(shut);

  const address = `shut-${suffix}@reader.test`;
  await app.request("http://localhost/newsletter/subscribe", {
    method: "POST",
    body: new URLSearchParams({ email: address, lists: shut }),
  });
  const joined = await db
    .select({ id: subscriptions.id })
    .from(subscriptions)
    .innerJoin(subscribers, eq(subscribers.id, subscriptions.subscriberId))
    .where(and(eq(subscriptions.listId, shut), eq(subscribers.email, address)));
  expect(joined, "an archived list took a signup").toHaveLength(0);
});

test("an import reads a spreadsheet and keeps the extra columns", async () => {
  const list = await makeList(`Imported ${suffix}`, "single");
  const res = await post("/api/newsletter/import", {
    csv: [
      "Email Address,Name,Town",
      `imp1-${suffix}@reader.test,Marta,Leeds`,
      `imp2-${suffix}@reader.test,Wendell,Denver`,
      // A file exported from anywhere has a blank line at the end.
      "",
    ].join("\n"),
    listIds: [list],
  });
  expect(res.status).toBe(200);
  const body = (await res.json()) as { added: number; skipped: number };
  expect(body.added).toBe(2);

  const [person] = await db
    .select()
    .from(subscribers)
    .where(eq(subscribers.email, `imp1-${suffix}@reader.test`));
  expect(person?.name).toBe("Marta");
  // A fixed set of columns can only hold what we thought of.
  expect(person?.attribs.Town).toBe("Leeds");
});

test("the click redirect goes only where the campaign actually linked", async () => {
  const made = await post("/api/newsletter/campaigns", {
    name: `Redirect ${suffix}`,
    subject: "Hi",
    bodyHtml: "<p>Hi</p>",
  });
  const { campaign } = (await made.json()) as { campaign: { id: string } };

  const click = (url: string, key?: string) =>
    app.request(
      `http://localhost/newsletter/click/${campaign.id}?u=${encodeURIComponent(url)}${
        key === undefined ? "" : `&k=${key}`
      }`,
    );

  // `javascript:` and friends: not somewhere a browser should be sent at all.
  expect((await click("javascript:alert(1)")).status).toBe(404);

  // The one this test used to get wrong. It asserted that an unsigned
  // https URL redirected — which is an open redirect, written down as
  // expected behaviour. Anyone could send
  // `/newsletter/click/<id>?u=https://evil.example` and have the business's
  // own domain forward to it, which is the entire value of a phishing link.
  expect((await click("https://evil.example")).status).toBe(404);
  expect((await click("https://evil.example", "0000000000000000")).status).toBe(
    404,
  );

  // A link this campaign really produced carries the signature and works.
  const url = "https://shop.test/spring";
  const good = await click(url, signRedirect(campaign.id, url));
  expect(good.status).toBe(302);
  expect(good.headers.get("location")).toBe(url);

  // And the signature is bound to the campaign, so a link lifted out of one
  // newsletter cannot be replayed under another's id.
  const elsewhere = await app.request(
    `http://localhost/newsletter/click/${crypto.randomUUID()}?u=${encodeURIComponent(url)}&k=${signRedirect(campaign.id, url)}`,
  );
  expect(elsewhere.status).toBe(404);
});

/**
 * The three things a campaign screen exists to do beyond listing.
 *
 * Preview, copy and stop. Each was reachable only by editing a record by hand
 * before, which is not a feature — it is a database.
 */
test("a preview renders the campaign the way it will be sent", async () => {
  const made = await post("/api/newsletter/campaigns", {
    name: `Preview ${suffix}`,
    subject: "Hello {{ first_name }}",
    bodyHtml: "<p>Dear {{ first_name }}, here is the news.</p>",
    listIds: [],
  });
  const { campaign } = (await made.json()) as { campaign: { id: string } };

  const res = await app.request(
    `http://localhost/api/newsletter/campaigns/${campaign.id}/preview`,
    { headers },
  );
  expect(res.status).toBe(200);
  expect(res.headers.get("content-type")).toContain("text/html");

  const html = await res.text();
  // Filled, not left as braces: the question somebody previews to answer is
  // "does this read right", and it does not read right full of placeholders.
  expect(html).toContain("Dear Sam");
  expect(html).not.toContain("{{ first_name }}");
  // A preview must never count as a view of a campaign nobody has sent.
  expect(html).not.toContain("/newsletter/view/");
});

test("copying a campaign gives a draft that keeps its lists", async () => {
  const [list] = await db
    .insert(lists)
    .values({
      organizationId: orgId,
      name: `Copy target ${suffix}`,
      publicKey: `k-copy-${suffix}`,
    })
    .returning();
  if (!list) throw new Error("no list");

  const made = await post("/api/newsletter/campaigns", {
    name: `Original ${suffix}`,
    subject: "Original",
    bodyHtml: "<p>Original</p>",
    listIds: [list.id],
  });
  const { campaign } = (await made.json()) as { campaign: { id: string } };

  /**
   * The source is finished before it is copied, deliberately.
   *
   * Copying a draft proves nothing about the status rule: "draft" and "the
   * source's status" are the same answer. A finished campaign is the case
   * that matters — copying its status would produce something that can never
   * be sent, and copying a running one would start a second send to the same
   * people.
   */
  await db
    .update(campaigns)
    .set({ status: "finished", archiveSlug: `slug-${suffix}` })
    .where(eq(campaigns.id, campaign.id));

  const res = await app.request(
    `http://localhost/api/newsletter/campaigns/${campaign.id}/duplicate`,
    { method: "POST", headers },
  );
  expect(res.status).toBe(201);
  const { campaign: copy } = (await res.json()) as {
    campaign: { id: string; name: string; status: string; archiveSlug: null };
  };

  expect(copy.name).toContain("copy");
  // Always a draft: copying a running campaign's status would start sending a
  // second one to the same people.
  expect(copy.status).toBe("draft");
  // Two campaigns cannot share a public archive URL.
  expect(copy.archiveSlug).toBeNull();

  const carried = await db
    .select()
    .from(campaignLists)
    .where(eq(campaignLists.campaignId, copy.id));
  expect(carried.map((l) => l.listId)).toEqual([list.id]);
});

test("cancelling stops what is pending and never rewrites what was sent", async () => {
  const made = await post("/api/newsletter/campaigns", {
    name: `Cancel ${suffix}`,
    subject: "Stop",
    bodyHtml: "<p>Stop</p>",
    listIds: [],
  });
  const { campaign } = (await made.json()) as { campaign: { id: string } };

  await db.insert(campaignMessages).values([
    {
      organizationId: orgId,
      campaignId: campaign.id,
      subscriberId: crypto.randomUUID(),
      status: "sent",
    },
    {
      organizationId: orgId,
      campaignId: campaign.id,
      subscriberId: crypto.randomUUID(),
      status: "pending",
    },
  ]);

  const res = await app.request(
    `http://localhost/api/newsletter/campaigns/${campaign.id}/cancel`,
    { method: "POST", headers },
  );
  expect(res.status).toBe(200);

  const rows = await db
    .select()
    .from(campaignMessages)
    .where(eq(campaignMessages.campaignId, campaign.id));
  const byStatus = rows.map((r) => r.status).sort();
  // The record of who received what is the one thing that must never be
  // rewritten.
  expect(byStatus).toEqual(["cancelled", "sent"]);

  // And it cannot be cancelled twice.
  const again = await app.request(
    `http://localhost/api/newsletter/campaigns/${campaign.id}/cancel`,
    { method: "POST", headers },
  );
  expect(again.status).toBe(409);
});

test("analytics counts only this business's campaigns", async () => {
  const res = await app.request(
    "http://localhost/api/newsletter/analytics?days=30",
    { headers },
  );
  expect(res.status).toBe(200);
  const body = (await res.json()) as {
    campaigns: { id: string }[];
    totals: { views: number; clicks: number; bounces: number };
  };
  expect(Array.isArray(body.campaigns)).toBe(true);
  expect(body.totals.views).toBeGreaterThanOrEqual(0);

  // An id belonging to somebody else reports nothing rather than their numbers.
  const theirs = await app.request(
    `http://localhost/api/newsletter/analytics?ids=${crypto.randomUUID()}`,
    { headers },
  );
  const other = (await theirs.json()) as { campaigns: unknown[] };
  expect(other.campaigns).toEqual([]);
});

/**
 * The dashboard's figures, which are numbers somebody acts on.
 *
 * Measured as deltas rather than absolutes: this file shares a database with
 * its own earlier tests, so "at least one" is the only absolute assertion that
 * is safe — and "at least one" is exactly the assertion that cannot tell a
 * working counter from a broken one. Reading before and after says precisely
 * what the change did.
 */
test("the dashboard breaks its figures down, and counts orphans", async () => {
  const read = async () => {
    const res = await app.request("http://localhost/api/newsletter/dashboard", {
      headers,
    });
    expect(res.status).toBe(200);
    return (await res.json()) as {
      lists: { total: number; public: number; double: number };
      subscribers: { orphans: number };
      campaignCounts: { total: number };
    };
  };

  const before = await read();

  // One public double opt-in list, and one archived one.
  await db.insert(lists).values([
    {
      organizationId: orgId,
      name: `Dash public ${suffix}`,
      visibility: "public",
      optin: "double",
      publicKey: `k-dash-a-${suffix}`,
    },
    {
      organizationId: orgId,
      name: `Dash archived ${suffix}`,
      visibility: "public",
      optin: "double",
      archived: true,
      publicKey: `k-dash-b-${suffix}`,
    },
  ]);

  const afterLists = await read();
  // Exactly one, not two. An archived list is hidden from campaigns and from
  // forms, so counting it would overstate what this business can reach.
  expect(afterLists.lists.public - before.lists.public).toBe(1);
  expect(afterLists.lists.double - before.lists.double).toBe(1);

  // One person on a list, one on nothing at all.
  const [joined] = await db
    .insert(subscribers)
    .values({
      organizationId: orgId,
      email: `dash-on-${suffix}@example.test`,
      token: `t-on-${suffix}`,
    })
    .returning();
  /**
   * Two orphans against one joined person, deliberately.
   *
   * With one of each, inverting the check — counting people who *are* on a
   * list instead of people who are not — moves the number by one either way,
   * and the test cannot tell the two apart. Asymmetry is what makes the
   * assertion mean something.
   */
  await db.insert(subscribers).values([
    {
      organizationId: orgId,
      email: `dash-orphan-a-${suffix}@example.test`,
      token: `t-orphan-a-${suffix}`,
    },
    {
      organizationId: orgId,
      email: `dash-orphan-b-${suffix}@example.test`,
      token: `t-orphan-b-${suffix}`,
    },
  ]);
  if (!joined) throw new Error("no subscriber");

  const [anyList] = await db
    .select()
    .from(lists)
    .where(eq(lists.organizationId, orgId))
    .limit(1);
  if (!anyList) throw new Error("no list");
  await db.insert(subscriptions).values({
    organizationId: orgId,
    subscriberId: joined.id,
    listId: anyList.id,
    status: "confirmed",
  });

  const afterPeople = await read();
  // Exactly the two on no list. Somebody on a list is not an orphan, and a
  // check that counted them instead would move this by one.
  expect(afterPeople.subscribers.orphans - afterLists.subscribers.orphans).toBe(
    2,
  );
});

test("turning the subscribe page off closes it to posts as well", async () => {
  // Otherwise turning it off hides the door and leaves it unlocked: the page
  // stops rendering and the form it used to show still works.
  await app.request("http://localhost/api/newsletter/settings", {
    method: "PUT",
    headers,
    body: JSON.stringify({ subscribePageEnabled: false }),
  });

  const page = await app.request("http://localhost/newsletter/subscribe");
  expect(page.status).toBe(404);

  const posted = await app.request("http://localhost/newsletter/subscribe", {
    method: "POST",
    body: new FormData(),
  });
  expect(posted.status).toBe(404);

  await app.request("http://localhost/api/newsletter/settings", {
    method: "PUT",
    headers,
    body: JSON.stringify({ subscribePageEnabled: true }),
  });
  const back = await app.request("http://localhost/newsletter/subscribe");
  expect(back.status).toBe(200);
});

/**
 * And a module put away under Modules takes no new addresses either.
 *
 * Switching a module off hid its section and left every public door open, so a
 * signup form kept collecting addresses for a list nobody was looking at. Only
 * a deliberate "off" does this — a module nobody has set up yet is unchanged —
 * and nothing here touches a link already sent: confirm, unsubscribe and a
 * privacy request all keep working.
 */
test("a newsletter put away under Modules takes no addresses", async () => {
  const away = async (enabled: boolean) => {
    await db
      .insert(schema.moduleState)
      .values({ organizationId: orgId, moduleId: "newsletter", enabled })
      .onConflictDoUpdate({
        target: [
          schema.moduleState.organizationId,
          schema.moduleState.moduleId,
        ],
        set: { enabled },
      });
  };

  try {
    await away(false);
    expect(
      (await app.request("http://localhost/newsletter/subscribe")).status,
    ).toBe(404);
    expect(
      (
        await app.request("http://localhost/newsletter/subscribe", {
          method: "POST",
          body: new FormData(),
        })
      ).status,
    ).toBe(404);

    await away(true);
    expect(
      (await app.request("http://localhost/newsletter/subscribe")).status,
    ).toBe(200);
  } finally {
    // Off the org whatever happened above: a module left switched off here is
    // every later test in this file failing for a reason none of them names.
    await db
      .delete(schema.moduleState)
      .where(eq(schema.moduleState.organizationId, orgId));
  }
});

test("an allowlist beats a blocklist, and both are enforced in one place", async () => {
  const { domainAllowed } = await import("./lists");

  // A blocklist alone refuses the named domains and nothing else.
  expect(
    domainAllowed("someone@spam.test", {
      domainAllowlist: [],
      domainBlocklist: ["spam.test"],
    }),
  ).toBe(false);
  expect(
    domainAllowed("someone@fine.test", {
      domainAllowlist: [],
      domainBlocklist: ["spam.test"],
    }),
  ).toBe(true);

  // An allowlist means only those, so a domain absent from it is refused even
  // though no blocklist mentions it.
  expect(
    domainAllowed("someone@fine.test", {
      domainAllowlist: ["staff.test"],
      domainBlocklist: [],
    }),
  ).toBe(false);
  expect(
    domainAllowed("someone@staff.test", {
      domainAllowlist: ["staff.test"],
      domainBlocklist: [],
    }),
  ).toBe(true);
});

test("a refused domain cannot subscribe by any door", async () => {
  await app.request("http://localhost/api/newsletter/settings", {
    method: "PUT",
    headers,
    body: JSON.stringify({ domainBlocklist: ["Blocked.test"] }),
  });

  const { upsertSubscriber } = await import("./lists");
  // Enforced inside upsertSubscriber, which every door goes through — the
  // public page, the embed, the import and the admin screen. A rule enforced
  // at three of four is a rule with a way round it.
  await expect(
    upsertSubscriber(orgId, { email: "nope@blocked.test" }, "stranger"),
  ).rejects.toThrow();

  // And the domain is matched case-insensitively, because it was typed by hand.
  await expect(
    upsertSubscriber(orgId, { email: "nope@BLOCKED.test" }, "stranger"),
  ).rejects.toThrow();

  await app.request("http://localhost/api/newsletter/settings", {
    method: "PUT",
    headers,
    body: JSON.stringify({ domainBlocklist: [] }),
  });
});

/**
 * A domain list of the wrong shape is refused, naming it. `{}` kept the old
 * list and said saved, and an entry sent as an object was stored as the
 * domain "[object object]", which nothing could ever match.
 */
test("a domain or address list of the wrong shape is refused", async () => {
  for (const [field, value] of [
    ["domainBlocklist", { spam: true }],
    ["domainAllowlist", [{ host: "staff.test" }]],
    ["notifyEmails", "ops@example.test"],
  ] as const) {
    const res = await app.request("http://localhost/api/newsletter/settings", {
      method: "PUT",
      headers,
      body: JSON.stringify({ [field]: value }),
    });
    expect([field, res.status]).toEqual([field, 400]);
    expect(((await res.json()) as { error: string }).error).toContain(field);
  }
});

test("a complaint is acted on sooner than a soft bounce", async () => {
  await app.request("http://localhost/api/newsletter/settings", {
    method: "PUT",
    headers,
    body: JSON.stringify({
      bounceProcessing: true,
      softBounceCount: 5,
      softBounceAction: "none",
      complaintCount: 1,
      complaintAction: "blocklist",
    }),
  });

  const [person] = await db
    .insert(subscribers)
    .values({
      organizationId: orgId,
      email: `bouncer-${suffix}@example.test`,
      token: `t-bounce-${suffix}`,
    })
    .returning();
  if (!person) throw new Error("no subscriber");
  // The same person in the CRM, ticked for marketing and never linked here.
  const [contact] = await db
    .insert(schema.contacts)
    .values({
      organizationId: orgId,
      name: "Bouncer",
      email: person.email,
      hasNewsletter: true,
    })
    .returning({ id: schema.contacts.id });
  const ticked = async () =>
    (
      await db
        .select({ on: schema.contacts.hasNewsletter })
        .from(schema.contacts)
        .where(eq(schema.contacts.id, contact?.id ?? ""))
    )[0]?.on;

  // A soft bounce is a full mailbox. One of them changes nothing.
  await app.request("http://localhost/api/newsletter/bounces", {
    method: "POST",
    headers,
    body: JSON.stringify({ email: person.email, kind: "soft" }),
  });
  const [afterSoft] = await db
    .select()
    .from(subscribers)
    .where(eq(subscribers.id, person.id));
  expect(afterSoft?.status).toBe("enabled");
  expect(await ticked()).toBe(true);

  // A complaint is somebody pressing "this is spam". Once is enough.
  await app.request("http://localhost/api/newsletter/bounces", {
    method: "POST",
    headers,
    body: JSON.stringify({ email: person.email, kind: "complaint" }),
  });
  const [afterComplaint] = await db
    .select()
    .from(subscribers)
    .where(eq(subscribers.id, person.id));
  expect(afterComplaint?.status).toBe("blocklisted");
  // And no follow-up from the CRM's automated mail either.
  expect(await ticked()).toBe(false);
});

/**
 * The bounce table, read back.
 *
 * Recording a bounce and acting on it were both built and both tested, and
 * the only thing that ever read `newsletter.bounces` again was a daily count
 * on the dashboard. So the rules blocklisted people correctly and the one
 * question a business is actually asked — why did you stop mailing this
 * customer — had its answer sitting in a table no screen could open.
 */
test("every bounce can be read back, and only this business's", async () => {
  const address = `readback-${suffix}@example.test`;
  const [person] = await db
    .insert(subscribers)
    .values({
      organizationId: orgId,
      email: address,
      token: `t-readback-${suffix}`,
    })
    .returning();
  if (!person) throw new Error("no subscriber");

  await app.request("http://localhost/api/newsletter/bounces", {
    method: "POST",
    headers,
    body: JSON.stringify({
      email: address,
      kind: "hard",
      detail: "mailbox does not exist",
      source: "typed in by hand",
    }),
  });

  // Another business's bounce, against a subscriber of theirs, which must
  // never appear in this answer however the query is widened later.
  const other = await makeOrganization(`bounce-not-${orgId}`);
  try {
    await readBackBounces(other, person.id, address);
  } finally {
    /*
     * Dropped whatever happened above.
     *
     * A failing assertion that strands an organization fails the
     * `leftovers` gate — and then every public route in the next run,
     * because a page with no session finds its business by there being
     * exactly one of them.
     */
    await db.delete(bounces).where(eq(bounces.organizationId, orgId));
    await dropOrganization(other);
  }
});

async function readBackBounces(
  other: string,
  subscriberId: string,
  address: string,
) {
  const [theirs] = await db
    .insert(subscribers)
    .values({
      organizationId: other,
      email: `theirs-bounce-${suffix}@example.test`,
      token: `t-theirs-bounce-${suffix}`,
    })
    .returning();
  if (!theirs) throw new Error("no subscriber");
  await db.insert(bounces).values({
    organizationId: other,
    subscriberId: theirs.id,
    kind: "complaint",
    source: "theirs",
  });

  const res = await app.request(
    `http://localhost/api/newsletter/bounces?subscriberId=${subscriberId}`,
    { headers },
  );
  expect(res.status).toBe(200);
  const body = (await res.json()) as {
    bounces: { email: string; kind: string; detail: string | null }[];
    total: number;
  };
  expect(body.total).toBe(1);
  // Joined to the person, because an id is not an answer to "who was this".
  expect(body.bounces[0]?.email).toBe(address);
  expect(body.bounces[0]?.kind).toBe("hard");
  expect(body.bounces[0]?.detail).toBe("mailbox does not exist");

  const all = await app.request("http://localhost/api/newsletter/bounces", {
    headers,
  });
  const everything = (await all.json()) as {
    bounces: { email: string }[];
  };
  expect(everything.bounces.some((row) => row.email === theirs.email)).toBe(
    false,
  );
}

/**
 * A withdrawal is a withdrawal, whichever door it comes through.
 *
 * Unsubscribing from an email leaves a consent record — see `withdraw` in
 * `public.ts`. A bounce that blocklists someone did not, even though a
 * complaint blocklisting on the first occurrence is the more common way
 * somebody actually leaves. A regulator asking "prove this person was
 * withdrawn, and when" deserves the same answer from both.
 */
test("a bounce that blocklists somebody leaves the same trail an unsubscribe would", async () => {
  await app.request("http://localhost/api/newsletter/settings", {
    method: "PUT",
    headers,
    body: JSON.stringify({
      bounceProcessing: true,
      complaintCount: 1,
      complaintAction: "blocklist",
    }),
  });

  const list = await makeList(`Complained ${suffix}`, "single");
  const address = `complainer-${suffix}@example.test`;
  await post("/api/newsletter/subscribers", {
    email: address,
    listIds: [list],
  });
  const [person] = await db
    .select()
    .from(subscribers)
    .where(eq(subscribers.email, address));
  if (!person) throw new Error("they were never created");

  await app.request("http://localhost/api/newsletter/bounces", {
    method: "POST",
    headers,
    body: JSON.stringify({ email: address, kind: "complaint" }),
  });

  const [withdrawal] = await db
    .select()
    .from(schema.consentRecords)
    .where(
      and(
        eq(schema.consentRecords.subjectId, person.id),
        eq(schema.consentRecords.granted, false),
      ),
    );
  expect(withdrawal?.source).toBe("api");
  expect((withdrawal?.evidence as { list?: string } | null)?.list).toBe(list);
});

/**
 * The module's own mail servers.
 *
 * Separate from the platform's on purpose: a campaign that draws complaints
 * must not be able to take down the reputation carrying password resets, and
 * the two are usually bought from different providers.
 */
test("a mail server's password is never returned, only a hint", async () => {
  const res = await app.request("http://localhost/api/newsletter/smtp", {
    method: "POST",
    headers,
    body: JSON.stringify({
      host: "10.0.0.21",
      port: 587,
      username: "postmaster",
      password: "hunter2-the-real-one",
    }),
  });
  expect(res.status).toBe(201);
  const { server } = (await res.json()) as {
    server: Record<string, unknown>;
  };

  // The screen learns that a password is set and enough to recognise which
  // one, and never the password itself.
  expect(server.password).toBeUndefined();
  expect(server.hasPassword).toBe(true);
  expect(String(server.passwordHint)).not.toContain("hunter2");

  // And it is not sitting in the table as typed. A database ends up in
  // backups, on a replica, and in whatever a support engineer is looking at.
  const [row] = await db
    .select()
    .from(smtpServers)
    .where(eq(smtpServers.id, String(server.id)));
  expect(row?.password).not.toBe("hunter2-the-real-one");
  expect(row?.password ?? "").not.toContain("hunter2");
});

/**
 * Extra headers, which the sender has always applied and nothing could set.
 *
 * Postmark routes on `X-PM-Message-Stream` and SES bills on
 * `X-SES-CONFIGURATION-SET`; a business on either was sending without the
 * header its provider expects, and `sending.ts` has read the column since it
 * was written.
 */
test("a mail server carries the extra headers it was given", async () => {
  const res = await app.request("http://localhost/api/newsletter/smtp", {
    method: "POST",
    headers,
    body: JSON.stringify({
      host: "10.0.0.22",
      customHeaders: {
        "X-PM-Message-Stream": "broadcast",
        "  ": "dropped, because a blank name is not a header",
        "X-Empty": "   ",
      },
    }),
  });
  expect(res.status).toBe(201);
  const { server } = (await res.json()) as {
    server: { id: string; customHeaders: Record<string, string> };
  };
  expect(server.customHeaders).toEqual({ "X-PM-Message-Stream": "broadcast" });

  // Replaced as a whole, so removing one on the screen removes it here.
  const edited = await app.request(
    `http://localhost/api/newsletter/smtp/${server.id}`,
    {
      method: "PATCH",
      headers,
      body: JSON.stringify({ customHeaders: {} }),
    },
  );
  expect(edited.status).toBe(200);
  const [row] = await db
    .select()
    .from(smtpServers)
    .where(eq(smtpServers.id, server.id));
  expect(row?.customHeaders).toEqual({});
});

test("editing a server without sending a password keeps the stored one", async () => {
  const made = await app.request("http://localhost/api/newsletter/smtp", {
    method: "POST",
    headers,
    body: JSON.stringify({
      host: "10.0.0.23",
      username: "u",
      password: "keep-me",
    }),
  });
  const { server } = (await made.json()) as { server: { id: string } };

  const [before] = await db
    .select()
    .from(smtpServers)
    .where(eq(smtpServers.id, server.id));

  /**
   * A blank password field, which is what the form actually sends.
   *
   * The screen never receives the password, so its input starts empty every
   * time. Writing that empty value over a working credential would break
   * sending whenever somebody edited the port — and a test that simply omits
   * the key never reaches the branch that decides.
   */
  await app.request(`http://localhost/api/newsletter/smtp/${server.id}`, {
    method: "PATCH",
    headers,
    body: JSON.stringify({ port: 2525, password: "" }),
  });

  const [row] = await db
    .select()
    .from(smtpServers)
    .where(eq(smtpServers.id, server.id));
  expect(row?.port).toBe(2525);
  // Byte for byte what was there: sealing an empty string would also be
  // "truthy", so anything less than this passes for the wrong reason.
  expect(row?.password).toBe(before?.password ?? null);
});

/**
 * A relay may be on the office network or this machine, but never on the
 * link-local range a cloud host keeps its credentials on.
 */
test("a mail server on a link-local address is refused everywhere", async () => {
  const before = await db
    .select({ id: smtpServers.id })
    .from(smtpServers)
    .where(eq(smtpServers.organizationId, orgId));

  const made = await app.request("http://localhost/api/newsletter/smtp", {
    method: "POST",
    headers,
    body: JSON.stringify({ host: "169.254.169.254" }),
  });
  expect(made.status).toBe(400);
  expect(((await made.json()) as { error: string }).error).toContain("host");
  const after = await db
    .select({ id: smtpServers.id })
    .from(smtpServers)
    .where(eq(smtpServers.organizationId, orgId));
  expect(after.length).toBe(before.length);

  // An office relay is fine, and cannot be edited onto the metadata range.
  const ok = await app.request("http://localhost/api/newsletter/smtp", {
    method: "POST",
    headers,
    body: JSON.stringify({ host: "10.0.0.25" }),
  });
  expect(ok.status).toBe(201);
  const { server } = (await ok.json()) as { server: { id: string } };
  const edited = await app.request(
    `http://localhost/api/newsletter/smtp/${server.id}`,
    { method: "PATCH", headers, body: JSON.stringify({ host: "fe80::1" }) },
  );
  expect(edited.status).toBe(400);
  const [kept] = await db
    .select()
    .from(smtpServers)
    .where(eq(smtpServers.id, server.id));
  expect(kept?.host).toBe("10.0.0.25");
  await db.delete(smtpServers).where(eq(smtpServers.id, server.id));

  // A row that got in some other way is not connected to by the test either,
  // and is not sent through: the platform's mail is used instead.
  const [stored] = await db
    .insert(smtpServers)
    .values({ organizationId: orgId, host: "::ffff:169.254.169.254" })
    .returning();
  if (!stored) throw new Error("no server");
  const tested = await app.request(
    `http://localhost/api/newsletter/smtp/${stored.id}/test`,
    { method: "POST", headers },
  );
  expect(tested.status).toBe(400);
  expect(((await tested.json()) as { error: string }).error).toContain(
    "link-local",
  );
  const { ownAdapter } = await import("./smtp");
  expect(await ownAdapter(stored)).toBeNull();
  await db.delete(smtpServers).where(eq(smtpServers.id, stored.id));
});

test("a from-address picks the server named for it", async () => {
  const { serverFor } = await import("./smtp");

  const [general] = await db
    .insert(smtpServers)
    .values({
      organizationId: orgId,
      host: "general.example.test",
      fromAddresses: [],
    })
    .returning();
  const [special] = await db
    .insert(smtpServers)
    .values({
      organizationId: orgId,
      host: "special.example.test",
      fromAddresses: ["news.example.com"],
    })
    .returning();
  if (!general || !special) throw new Error("no servers");

  // A server that names the domain is more specific and wins over the one
  // that names nothing.
  const chosen = await serverFor(orgId, "hello@news.example.com");
  expect(chosen?.host).toBe("special.example.test");

  // Anything else falls to a server that carries whatever it is given.
  const other = await serverFor(orgId, "hello@somewhere.else");
  expect(other?.fromAddresses).toEqual([]);

  await db.delete(smtpServers).where(eq(smtpServers.id, special.id));
});

test("a disabled server is not used at all", async () => {
  const { serverFor } = await import("./smtp");
  await db
    .update(smtpServers)
    .set({ enabled: false })
    .where(eq(smtpServers.organizationId, orgId));

  // Nothing enabled means the platform's mail, which is what an instance that
  // has never configured this relies on.
  expect(await serverFor(orgId, "anyone@example.test")).toBeNull();

  await db
    .update(smtpServers)
    .set({ enabled: true })
    .where(eq(smtpServers.organizationId, orgId));
});

test("a mail server falls back rather than taking the module down", async () => {
  /**
   * The failure this exists to prevent, seen on the demo: the bundle imported
   * an export the running Core did not have, and the whole module failed to
   * load — every screen gone, not just this feature.
   *
   * `ownAdapter` asks for it at the moment it is needed and treats absence as
   * "use the platform's mail", which is what an instance with no servers
   * configured does anyway.
   */
  const { ownAdapter } = await import("./smtp");

  // No server configured is the ordinary case, and must be null rather than a
  // throw — the caller reads it as "use the platform's".
  expect(await ownAdapter(null)).toBeNull();

  const [server] = await db
    .insert(smtpServers)
    .values({ organizationId: orgId, host: "10.0.0.24" })
    .returning();
  if (!server) throw new Error("no server");

  // A real one resolves to something that can send.
  const adapter = await ownAdapter(server);
  expect(typeof adapter?.send).toBe("function");

  await db.delete(smtpServers).where(eq(smtpServers.id, server.id));
});

/**
 * Maintenance deletes things, so the tests are about what it must not touch.
 *
 * A tidy-up that reaches another business's data is the worst bug this file
 * could have, and it is invisible on an instance with one organization — which
 * is every instance today.
 */
test("tidying up never reaches another business's rows", async () => {
  const other = await makeOrganization(`not-${orgId}`);
  const [theirOrphan] = await db
    .insert(subscribers)
    .values({
      organizationId: other,
      email: `theirs-${suffix}@example.test`,
      token: `t-theirs-${suffix}`,
    })
    .returning();
  const [mineOrphan] = await db
    .insert(subscribers)
    .values({
      organizationId: orgId,
      email: `mine-orphan-${suffix}@example.test`,
      token: `t-mine-${suffix}`,
    })
    .returning();
  if (!theirOrphan || !mineOrphan) throw new Error("no subscribers");

  const res = await app.request(
    "http://localhost/api/newsletter/maintenance/subscribers",
    { method: "POST", headers, body: JSON.stringify({ what: "orphans" }) },
  );
  expect(res.status).toBe(200);

  // Mine is gone…
  const [gone] = await db
    .select()
    .from(subscribers)
    .where(eq(subscribers.id, mineOrphan.id));
  expect(gone).toBeUndefined();

  // …and theirs is untouched.
  const [kept] = await db
    .select()
    .from(subscribers)
    .where(eq(subscribers.id, theirOrphan.id));
  expect(kept).toBeDefined();

  // The organization goes too: it is real now, and the leftovers gate counts
  // organizations that outlive the suite that made them.
  await dropOrganization(other);
});

test("an unconfirmed opt-in is removed without removing the person", async () => {
  const [list] = await db
    .insert(lists)
    .values({
      organizationId: orgId,
      name: `Maint ${suffix}`,
      optin: "double",
      publicKey: `k-maint-${suffix}`,
    })
    .returning();
  const [person] = await db
    .insert(subscribers)
    .values({
      organizationId: orgId,
      email: `maint-${suffix}@example.test`,
      token: `t-maint-${suffix}`,
    })
    .returning();
  if (!list || !person) throw new Error("no fixtures");

  const [recentList] = await db
    .insert(lists)
    .values({
      organizationId: orgId,
      name: `Maint recent ${suffix}`,
      optin: "double",
      publicKey: `k-maint2-${suffix}`,
    })
    .returning();
  if (!recentList) throw new Error("no list");

  /**
   * One old opt-in and one from this morning.
   *
   * With only the old one, "delete unconfirmed older than 30 days" and "delete
   * every unconfirmed" remove the same row and the age rule is held by
   * nothing. Somebody who signed up an hour ago and has not opened their email
   * yet is exactly who must not be swept away.
   */
  await db.insert(subscriptions).values([
    {
      organizationId: orgId,
      subscriberId: person.id,
      listId: list.id,
      status: "unconfirmed",
      createdAt: new Date(Date.now() - 90 * 24 * 60 * 60 * 1000),
    },
    {
      organizationId: orgId,
      subscriberId: person.id,
      listId: recentList.id,
      status: "unconfirmed",
      createdAt: new Date(),
    },
  ]);

  await app.request(
    "http://localhost/api/newsletter/maintenance/subscriptions",
    {
      method: "POST",
      headers,
      body: JSON.stringify({ olderThanDays: "30" }),
    },
  );

  const left = await db
    .select()
    .from(subscriptions)
    .where(eq(subscriptions.subscriberId, person.id));
  // The one from this morning stays. Only the stale one goes.
  expect(left).toHaveLength(1);
  expect(left[0]?.listId).toBe(recentList.id);

  // The person stays. They may be confirmed on another list, and losing them
  // because one double opt-in went unanswered would lose a real subscriber.
  const [stillHere] = await db
    .select()
    .from(subscribers)
    .where(eq(subscribers.id, person.id));
  expect(stillHere).toBeDefined();
});

/**
 * The open pixel, fetched in a loop.
 *
 * Its address is in every message the business sends, so every recipient has
 * one and so does anything that scans their mail. A row per request, with
 * nothing bounding it, is a disk somebody else can fill — and before that, an
 * open rate anybody can set to whatever they like, on the figures a business
 * reads its campaign by.
 *
 * The image is still served every time. Only the counting stops.
 */
test("counting one caller's opens stops; serving the image does not", async () => {
  const [campaign] = await db
    .insert(campaigns)
    .values({
      organizationId: orgId,
      name: `Hammered ${suffix}`,
      subject: "x",
      bodyHtml: "<p>x</p>",
    })
    .returning();
  if (!campaign) throw new Error("no campaign");

  resetRateLimits();
  for (let i = 0; i < 40; i += 1) {
    const res = await app.request(
      `http://localhost/newsletter/view/${campaign.id}.gif`,
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/gif");
  }

  const counted = await db
    .select()
    .from(campaignViews)
    .where(eq(campaignViews.campaignId, campaign.id));
  expect(counted.length).toBeLessThanOrEqual(20);
  // And it counted the first ones rather than nothing at all: the figures still
  // mean something for an ordinary reader.
  expect(counted.length).toBeGreaterThan(0);
});

/**
 * Nine in the morning means nine where the business is.
 *
 * The control is `datetime-local`, which sends `2026-10-12T09:00` and says
 * nothing about a zone — and a zone-less date-time is parsed in the *runtime's*
 * zone, which in the shipped container is UTC. So a business in Denver that
 * scheduled a campaign for nine in the morning had nine UTC stored: three in the
 * morning where they are, to their whole list, and the screen then read three
 * back to them because the browser renders the instant in its own zone. Typed one
 * time, saved, a different one shown.
 */
test("a campaign scheduled for nine goes at nine where the business is", async () => {
  const [campaign] = await db
    .insert(campaigns)
    .values({
      organizationId: orgId,
      name: `Timed ${suffix}`,
      subject: "x",
      bodyHtml: "<p>x</p>",
    })
    .returning();
  if (!campaign) throw new Error("no campaign");

  await db
    .update(schema.organizations)
    .set({ timezone: "America/Denver" })
    .where(eq(schema.organizations.id, orgId));

  try {
    const res = await post(`/api/newsletter/campaigns/${campaign.id}/send`, {
      sendAt: "2027-06-14T09:00",
    });
    expect(res.status).toBeLessThan(300);

    const [row] = await db
      .select({ sendAt: campaigns.sendAt })
      .from(campaigns)
      .where(eq(campaigns.id, campaign.id));
    // Nine in Denver in June is 15:00 UTC.
    expect(row?.sendAt?.toISOString()).toBe("2027-06-14T15:00:00.000Z");
  } finally {
    await db
      .update(schema.organizations)
      .set({ timezone: null })
      .where(eq(schema.organizations.id, orgId));
  }
});

test("a campaign that has gone out cannot be scheduled again", async () => {
  const [campaign] = await db
    .insert(campaigns)
    .values({
      organizationId: orgId,
      name: `Resend ${suffix}`,
      subject: "x",
      bodyHtml: "<p>x</p>",
      status: "finished",
    })
    .returning();
  if (!campaign) throw new Error("no campaign");

  const res = await post(`/api/newsletter/campaigns/${campaign.id}/send`, {
    sendAt: "2027-06-14T09:00",
  });
  expect(res.status).toBe(409);
  const [row] = await db
    .select({ status: campaigns.status, sendAt: campaigns.sendAt })
    .from(campaigns)
    .where(eq(campaigns.id, campaign.id));
  expect(row?.status).toBe("finished");
  expect(row?.sendAt).toBeNull();
});

/**
 * Scheduling asks the question a test send asks.
 *
 * A test send refused with "no email provider configured", and the same
 * campaign scheduled for later was accepted without a word, then paused itself
 * at the time it was due. Refused now, while somebody is looking.
 */
test("a campaign with no mail to go out through cannot be scheduled", async () => {
  const [campaign] = await db
    .insert(campaigns)
    .values({
      organizationId: orgId,
      name: `No mail ${suffix}`,
      subject: "x",
      bodyHtml: "<p>x</p>",
    })
    .returning();
  if (!campaign) throw new Error("no campaign");

  // No platform mail, and none of the business's own servers either: earlier
  // tests in this file leave some behind, and each one is a way out.
  const was = { smtp: process.env.SMTP_HOST, key: process.env.RESEND_API_KEY };
  delete process.env.SMTP_HOST;
  delete process.env.RESEND_API_KEY;
  const own = await db
    .update(smtpServers)
    .set({ enabled: false })
    .where(
      and(eq(smtpServers.organizationId, orgId), eq(smtpServers.enabled, true)),
    )
    .returning({ id: smtpServers.id });
  try {
    const res = await post(`/api/newsletter/campaigns/${campaign.id}/send`, {
      sendAt: "2027-06-14T09:00",
    });
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toBe(
      "this instance has no email provider configured",
    );
  } finally {
    for (const [name, value] of [
      ["SMTP_HOST", was.smtp],
      ["RESEND_API_KEY", was.key],
    ] as const) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    if (own.length > 0) {
      await db
        .update(smtpServers)
        .set({ enabled: true })
        .where(
          inArray(
            smtpServers.id,
            own.map((server) => server.id),
          ),
        );
    }
  }

  const [row] = await db
    .select({ status: campaigns.status, sendAt: campaigns.sendAt })
    .from(campaigns)
    .where(eq(campaigns.id, campaign.id));
  expect(row?.status).toBe("draft");
  expect(row?.sendAt).toBeNull();
});

test("pruning analytics keeps what is inside the window", async () => {
  const [campaign] = await db
    .insert(campaigns)
    .values({
      organizationId: orgId,
      name: `Prune ${suffix}`,
      subject: "x",
      bodyHtml: "<p>x</p>",
    })
    .returning();
  if (!campaign) throw new Error("no campaign");

  await db.insert(campaignViews).values([
    {
      organizationId: orgId,
      campaignId: campaign.id,
      at: new Date(Date.now() - 400 * 24 * 60 * 60 * 1000),
    },
    { organizationId: orgId, campaignId: campaign.id, at: new Date() },
  ]);

  const res = await app.request(
    "http://localhost/api/newsletter/maintenance/analytics",
    {
      method: "POST",
      headers,
      body: JSON.stringify({ what: "views", olderThanDays: "365" }),
    },
  );
  const { deleted } = (await res.json()) as { deleted: number };
  expect(deleted).toBe(1);

  // The recent one survives, which is the whole point of "older than".
  const left = await db
    .select()
    .from(campaignViews)
    .where(eq(campaignViews.campaignId, campaign.id));
  expect(left).toHaveLength(1);
});

test("a date in the future is refused rather than clamped", async () => {
  const { cutoff } = await import("./maintenance");
  const tomorrow = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);

  // Clamping a future date to "now" would delete everything and report
  // success, which is the worst possible way to be wrong about a delete.
  expect(cutoff(tomorrow, 30)).toBeNull();
  expect(cutoff("not-a-date", 30)).toBeNull();

  // The boundary is the end of the chosen day, so "older than the 1st" does
  // not silently exclude most of the 1st.
  const at = cutoff("2026-01-01", 30);
  expect(at?.toISOString()).toBe("2026-01-01T23:59:59.999Z");

  // No date at all falls back to the default window rather than failing.
  expect(cutoff(undefined, 30)).toBeInstanceOf(Date);
});

test("vacuum is refused until somebody turns it on", async () => {
  await app.request("http://localhost/api/newsletter/settings", {
    method: "PUT",
    headers,
    body: JSON.stringify({ vacuumEnabled: false }),
  });

  const refused = await app.request(
    "http://localhost/api/newsletter/maintenance/vacuum",
    { method: "POST", headers },
  );
  // The setting is the safety: vacuuming is quick on a small list and slow on
  // a large one, and a button that works without anybody having agreed to
  // that is a button pressed at the worst moment.
  expect(refused.status).toBe(409);

  await app.request("http://localhost/api/newsletter/settings", {
    method: "PUT",
    headers,
    body: JSON.stringify({ vacuumEnabled: true }),
  });
  const allowed = await app.request(
    "http://localhost/api/newsletter/maintenance/vacuum",
    { method: "POST", headers },
  );
  expect(allowed.status).toBe(200);

  await app.request("http://localhost/api/newsletter/settings", {
    method: "PUT",
    headers,
    body: JSON.stringify({ vacuumEnabled: false }),
  });
});

/**
 * Why they left, asked after they have already gone.
 *
 * `unsubscribed_reason` has been a column since the module was written and
 * nothing ever wrote it, so the one thing a business can act on after
 * somebody leaves was asked of nobody.
 *
 * Asked on the confirmation page rather than before the button, for two
 * reasons: a question in the way of unsubscribing is a dark pattern, and the
 * unsubscribe itself is legally load-bearing in a way a courtesy must never
 * be able to break.
 */
test("somebody who leaves can say why, after they have left", async () => {
  const list = await makeList(`Why ${suffix}`, "single");
  await post("/api/newsletter/subscribers", {
    email: `why-${suffix}@reader.test`,
    listIds: [list],
  });
  const [person] = await db
    .select()
    .from(subscribers)
    .where(eq(subscribers.email, `why-${suffix}@reader.test`));
  if (!person) throw new Error("they were never created");

  const gone = await app.request(
    `http://localhost/newsletter/unsubscribe/${person.token}`,
    {
      method: "POST",
      body: new URLSearchParams({ action: "all" }),
    },
  );
  expect(gone.status).toBe(200);
  const done = await gone.text();
  // They are already out before the question is put.
  expect(done).toContain("Nothing further will be sent");
  expect(done).toContain(`/newsletter/unsubscribe/${person.token}/reason`);

  const said = await app.request(
    `http://localhost/newsletter/unsubscribe/${person.token}/reason`,
    {
      method: "POST",
      body: new URLSearchParams({ reason: "Too many of them" }),
    },
  );
  expect(said.status).toBe(200);

  const [after] = await db
    .select()
    .from(subscribers)
    .where(eq(subscribers.id, person.id));
  expect(after?.unsubscribedReason).toBe("Too many of them");

  // Skipping it changes nothing: an empty box does not overwrite what was
  // said, and it does not undo anything either.
  await app.request(
    `http://localhost/newsletter/unsubscribe/${person.token}/reason`,
    { method: "POST", body: new URLSearchParams({ reason: "   " }) },
  );
  const [still] = await db
    .select()
    .from(subscribers)
    .where(eq(subscribers.id, person.id));
  expect(still?.unsubscribedReason).toBe("Too many of them");
});

test("a reason from somebody still subscribed is not recorded", async () => {
  const list = await makeList(`Still here ${suffix}`, "single");
  await post("/api/newsletter/subscribers", {
    email: `staying-${suffix}@reader.test`,
    listIds: [list],
  });
  const [person] = await db
    .select()
    .from(subscribers)
    .where(eq(subscribers.email, `staying-${suffix}@reader.test`));
  if (!person) throw new Error("they were never created");

  /*
   * The token reaches the route whether or not the unsubscribe happened, and
   * "too many of them" in quotation marks beside an active address on a
   * business's own list is a record that means the wrong thing.
   */
  const said = await app.request(
    `http://localhost/newsletter/unsubscribe/${person.token}/reason`,
    { method: "POST", body: new URLSearchParams({ reason: "I love these" }) },
  );
  expect(said.status).toBe(200);

  const [after] = await db
    .select()
    .from(subscribers)
    .where(eq(subscribers.id, person.id));
  expect(after?.unsubscribedReason).toBeNull();
});

/**
 * A mail scanner opening the link confirms nothing.
 *
 * The confirmation used to happen on the GET, and a GET in an email is fetched by
 * things that are not the person: Outlook Safe Links, Proofpoint, Barracuda and
 * Gmail's prefetch open every URL in a message. So double opt-in confirmed itself
 * before the human had seen it, and the consent row filed the scanner's address as
 * the proof that somebody held the mailbox — the evidence a regulator asks for
 * first, written about a machine.
 *
 * The GET draws a button now. This is the scanner's half of the pair: fetch it and
 * the subscription stays unconfirmed. The other half — that the button works — is
 * every other test in this file that confirms anything.
 */
test("fetching the confirmation link does not confirm the subscription", async () => {
  const list = await makeList(`Scanner ${suffix}`, "double", "public");
  const address = `scanner-${suffix}@reader.test`;

  await app.request("http://localhost/newsletter/subscribe", {
    method: "POST",
    body: new URLSearchParams({ email: address, lists: list }),
  });
  const [person] = await db
    .select()
    .from(subscribers)
    .where(eq(subscribers.email, address));
  if (!person) throw new Error("they were never created");

  const before = await db
    .select()
    .from(subscriptions)
    .where(eq(subscriptions.subscriberId, person.id));
  expect(before[0]?.status).toBe("unconfirmed");

  // The scanner: it follows links, and that is all it does.
  const fetched = await app.request(
    `http://localhost${confirmPath(person.token, [list])}`,
  );
  expect(fetched.status).toBe(200);

  const after = await db
    .select()
    .from(subscriptions)
    .where(eq(subscriptions.subscriberId, person.id));
  expect(
    after[0]?.status,
    "something that only fetches links confirmed a subscription",
  ).toBe("unconfirmed");

  // And the person, who presses the button.
  const pressed = await app.request(
    `http://localhost${confirmPath(person.token, [list])}`,
    { method: "POST" },
  );
  expect(pressed.status).toBe(200);
  const done = await db
    .select()
    .from(subscriptions)
    .where(eq(subscriptions.subscriberId, person.id));
  expect(done[0]?.status).toBe("confirmed");
});

/**
 * A refused domain looks exactly like a successful subscribe.
 *
 * `upsertSubscriber` throws when a domain is off the allow-list or on the
 * blocklist, and the public form did not catch it — so a visitor whose employer's
 * domain the business had excluded got a 500, and the difference between that and a
 * 200 told anybody probing which domains the business had decided about. The policy
 * was readable from outside, one address at a time.
 *
 * It answers what a success answers now, which is the same reasoning that makes a
 * new and an existing address give an identical page: the form never says who is
 * already on the list, and it should not say whose domain is refused either.
 */
test("a refused domain is answered like any other subscribe", async () => {
  const list = await makeList(`Domains ${suffix}`, "single", "public");
  await db
    .insert(newsletterSettings)
    .values({ organizationId: orgId, domainBlocklist: ["refused.test"] })
    .onConflictDoUpdate({
      target: newsletterSettings.organizationId,
      set: { domainBlocklist: ["refused.test"] },
    });

  const refused = await app.request("http://localhost/newsletter/subscribe", {
    method: "POST",
    body: new URLSearchParams({
      email: `somebody-${suffix}@refused.test`,
      lists: list,
    }),
  });
  const allowed = await app.request("http://localhost/newsletter/subscribe", {
    method: "POST",
    body: new URLSearchParams({
      email: `somebody-${suffix}@allowed.test`,
      lists: list,
    }),
  });

  expect(refused.status, "a refused domain answered with a server error").toBe(
    allowed.status,
  );
  expect(await refused.text()).toBe(await allowed.text());

  // And it is genuinely not on the list.
  const [person] = await db
    .select()
    .from(subscribers)
    .where(eq(subscribers.email, `somebody-${suffix}@refused.test`));
  expect(person, "a refused domain was subscribed anyway").toBeUndefined();

  await db
    .update(newsletterSettings)
    .set({ domainBlocklist: [] })
    .where(eq(newsletterSettings.organizationId, orgId));
});

const send = (path: string, method: string, body: unknown) =>
  app.request(`http://localhost${path}`, {
    method,
    headers,
    body: JSON.stringify(body),
  });

/**
 * An emptied name or subject is refused, as the create refuses it.
 *
 * Each was kept as it was and answered 200, so a box emptied on the way past
 * came back on the next load and nobody was told why.
 */
test("a campaign's name or subject emptied is refused, not quietly kept", async () => {
  const made = await post("/api/newsletter/campaigns", {
    name: `Kept ${suffix}`,
    subject: "Spring",
    bodyHtml: "<p>Hi</p>",
  });
  const { campaign } = (await made.json()) as { campaign: { id: string } };
  for (const field of ["name", "subject"]) {
    const res = await send(
      `/api/newsletter/campaigns/${campaign.id}`,
      "PATCH",
      {
        fromName: "Half saved",
        [field]: "",
      },
    );
    expect([field, res.status]).toEqual([field, 400]);
    expect(((await res.json()) as { error: string }).error).toContain(field);
  }
  const [row] = await db
    .select()
    .from(campaigns)
    .where(eq(campaigns.id, campaign.id));
  expect(row?.subject).toBe("Spring");
  expect(row?.fromName).toBeNull();
});

/**
 * Which lists somebody is on is not this edit's to change.
 *
 * The create takes `listIds`, and the edit answered 200 for them and added
 * nobody to anything; the lists route records each list's consent.
 */
test("a subscriber's lists sent to their edit are refused by name", async () => {
  const listId = await makeList(`Edit lists ${suffix}`, "single");
  const made = await post("/api/newsletter/subscribers", {
    email: `lists-${suffix}@reader.test`,
    name: "Cy",
  });
  const { subscriber } = (await made.json()) as { subscriber: { id: string } };
  const res = await send(
    `/api/newsletter/subscribers/${subscriber.id}`,
    "PATCH",
    { name: "Half saved", listIds: [listId] },
  );
  expect(res.status).toBe(400);
  expect(((await res.json()) as { error: string }).error).toContain("listIds");
  const [row] = await db
    .select()
    .from(subscribers)
    .where(eq(subscribers.id, subscriber.id));
  expect(row?.name).toBe("Cy");
});

/**
 * A bounce action or a clean-up interval it does not know is refused.
 *
 * Each kept the old value and answered 200, so "block" looked saved and
 * blocked nobody. And a sender's name sent as null now clears it, as the
 * emptied box always did; null was read as "keep".
 */
test("the settings refuse an action they do not know, and null clears the sender", async () => {
  expect(
    (await send("/api/newsletter/settings", "PUT", { fromName: "Acme" }))
      .status,
  ).toBe(200);
  for (const field of [
    "softBounceAction",
    "hardBounceAction",
    "complaintAction",
    "vacuumInterval",
  ]) {
    const res = await send("/api/newsletter/settings", "PUT", {
      [field]: "block",
    });
    expect([field, res.status]).toEqual([field, 400]);
    expect(((await res.json()) as { error: string }).error).toContain(field);
  }
  expect(
    (await send("/api/newsletter/settings", "PUT", { fromName: null })).status,
  ).toBe(200);
  const [row] = await db
    .select()
    .from(newsletterSettings)
    .where(eq(newsletterSettings.organizationId, orgId));
  expect(row?.fromName).toBeNull();

  // The screen sends the whole settings back; that still saves.
  const read = (await (
    await app.request("http://localhost/api/newsletter/settings", { headers })
  ).json()) as { settings: Record<string, unknown> };
  const echoed = await send("/api/newsletter/settings", "PUT", {
    ...read.settings,
    trackViews: true,
  });
  expect(echoed.status).toBe(200);
});

/**
 * Which template is the default moves at its own route.
 *
 * Sent to the edit it was answered 200 and changed nothing.
 */
test("a template's default flag sent to its edit is refused by name", async () => {
  const made = await post("/api/newsletter/templates", {
    name: `Plain ${suffix}`,
    kind: "campaign",
    body: "<html><body>{{ content }}</body></html>",
  });
  const madeBody = (await made.json()) as { template?: { id: string } };
  if (!madeBody.template) throw new Error(`template: ${made.status}`);
  const res = await send(
    `/api/newsletter/templates/${madeBody.template.id}`,
    "PATCH",
    { isDefault: true },
  );
  expect(res.status).toBe(400);
  expect(((await res.json()) as { error: string }).error).toContain(
    "isDefault",
  );
});
