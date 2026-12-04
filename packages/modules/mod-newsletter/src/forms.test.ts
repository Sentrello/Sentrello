import { afterAll, beforeAll, expect, test } from "bun:test";
import { auth } from "@sentrello/auth";
import { signUpAsOwner } from "@sentrello/auth/testing";
import { and, db, eq, inArray, schema } from "@sentrello/db";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import {
  HONEYPOT_FIELD,
  registerForTest,
  resetRateLimits,
} from "@sentrello/module-sdk";
import newsletter from "./index";
import {
  lists,
  newsletterSettings,
  subscribers,
  subscriptions,
} from "./schema";

/**
 * The subscription form, which is generated rather than stored.
 *
 * What matters: the markup only ever offers lists somebody is allowed to be
 * offered, it is safe to paste into a page we do not control, and a signup
 * through it reaches the CRM exactly when the list says so and never fails a
 * subscription when it cannot.
 */

const suffix = crypto.randomUUID().slice(0, 8);
const email = `newsforms-${suffix}@example.test`;

const app = registerForTest(newsletter, undefined, () => true);

/** The same module where the CRM is not installed — this one is sold alone. */
const noCrmApp = registerForTest(
  newsletter,
  undefined,
  (need) => !("module" in need && need.module === "crm"),
);

let orgId: string;
let headers: Headers;
let publicListId: string;
let feedingListId: string;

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
    body: { name: `News forms ${suffix}`, slug: `news-forms-${suffix}` },
    headers,
  });
  if (!org) throw new Error("could not create organization");
  orgId = org.id;
  await auth.api.setActiveOrganization({
    body: { organizationId: orgId },
    headers,
  });

  const [open] = await db
    .insert(lists)
    .values({
      organizationId: orgId,
      name: `Open ${suffix}`,
      visibility: "public",
      optin: "single",
      publicKey: `k-open-${suffix}`,
    })
    .returning();
  const [feeding] = await db
    .insert(lists)
    .values({
      organizationId: orgId,
      name: `Feeding ${suffix}`,
      visibility: "public",
      optin: "single",
      createContact: true,
      publicKey: `k-feed-${suffix}`,
    })
    .returning();
  // Neither of these may ever appear on somebody's website.
  await db.insert(lists).values([
    {
      organizationId: orgId,
      name: `Private ${suffix}`,
      visibility: "private",
      publicKey: `k-priv-${suffix}`,
    },
    {
      organizationId: orgId,
      name: `Archived ${suffix}`,
      visibility: "public",
      archived: true,
      publicKey: `k-arch-${suffix}`,
    },
  ]);
  if (!open || !feeding) throw new Error("could not create the test lists");
  publicListId = open.id;
  feedingListId = feeding.id;
});

afterAll(async () => {
  if (!smtpWasSet) process.env.SMTP_HOST = undefined;
  const people = await db
    .select({ id: subscribers.id })
    .from(subscribers)
    .where(eq(subscribers.organizationId, orgId));
  const ids = people.map((p) => p.id);
  if (ids.length > 0) {
    await db
      .delete(subscriptions)
      .where(inArray(subscriptions.subscriberId, ids));
  }
  await db
    .delete(schema.consentRecords)
    .where(eq(schema.consentRecords.organizationId, orgId));
  await db.delete(subscribers).where(eq(subscribers.organizationId, orgId));
  await db.delete(lists).where(eq(lists.organizationId, orgId));
  await db
    .delete(schema.contacts)
    .where(eq(schema.contacts.organizationId, orgId));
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

test("only public, unarchived lists are offered for a website form", async () => {
  const res = await app.request("http://localhost/api/newsletter/forms", {
    headers,
  });
  expect(res.status).toBe(200);
  const body = (await res.json()) as {
    lists: { id: string; name: string }[];
    subscriptionPage: string;
  };

  const names = body.lists.map((l) => l.name);
  expect(names).toContain(`Open ${suffix}`);
  expect(names).toContain(`Feeding ${suffix}`);
  // A private list on somebody's public website is a list the business chose
  // to keep off it, and an archived one is finished with.
  expect(names).not.toContain(`Private ${suffix}`);
  expect(names).not.toContain(`Archived ${suffix}`);
  expect(body.subscriptionPage).toContain("/newsletter/subscribe");
});

test("the embed script is served and names the attribute it reads", async () => {
  const res = await app.request("http://localhost/newsletter/embed.js");
  expect(res.status).toBe(200);
  expect(res.headers.get("content-type")).toContain("javascript");
  const js = await res.text();
  expect(js).toContain("data-sentrello-list");
  // It renders on somebody else's page, so it must never carry a session.
  expect(js).toContain('credentials: "omit"');
});

test("a list's form answers from an allowed site and nowhere else", async () => {
  await db
    .update(lists)
    .set({ allowedOrigins: ["shop.test"] })
    .where(eq(lists.id, publicListId));
  const [list] = await db
    .select()
    .from(lists)
    .where(eq(lists.id, publicListId));
  if (!list) throw new Error("no list");

  const allowed = await app.request(
    `http://localhost/api/embed/newsletter/${list.publicKey}`,
    { headers: { origin: "https://shop.test" } },
  );
  expect(allowed.status).toBe(200);
  expect(allowed.headers.get("access-control-allow-origin")).toBe(
    "https://shop.test",
  );

  // Somebody else's site, with a key they could have read off the first one.
  const elsewhere = await app.request(
    `http://localhost/api/embed/newsletter/${list.publicKey}`,
    { headers: { origin: "https://not-theirs.test" } },
  );
  expect(elsewhere.status).toBe(404);

  await db
    .update(lists)
    .set({ allowedOrigins: [] })
    .where(eq(lists.id, publicListId));
});

/**
 * And the form on that very site can still read itself.
 *
 * A browser sends no `Origin` on a same-origin GET, and a site rendered at
 * build time sends none at all. The origin rule treated both as unlisted
 * callers, so naming the website a form lives on stopped the form being able
 * to draw itself there. Nothing was protected by refusing those: this answers
 * what the subscribe page shows anybody. Subscribing — the write — is the one
 * the allow-list is for, and it stays strict.
 */
test("a form with a list of sites can still be read without an Origin", async () => {
  await db
    .update(lists)
    .set({ allowedOrigins: ["shop.test"] })
    .where(eq(lists.id, publicListId));
  const [list] = await db
    .select()
    .from(lists)
    .where(eq(lists.id, publicListId));
  if (!list) throw new Error("no list");

  // Restored even when an expectation throws, or every later test in the file
  // runs against a list that refuses it.
  try {
    const read = await app.request(
      `http://localhost/api/embed/newsletter/${list.publicKey}`,
    );
    expect(read.status).toBe(200);

    const wrote = await app.request(
      `http://localhost/api/embed/newsletter/${list.publicKey}`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email: "nobody@example.test" }),
      },
    );
    expect(wrote.status).toBe(404);
  } finally {
    await db
      .update(lists)
      .set({ allowedOrigins: [] })
      .where(eq(lists.id, publicListId));
  }
});

test("a private or archived list has no form at all", async () => {
  const rows = await db
    .select()
    .from(lists)
    .where(eq(lists.organizationId, orgId));
  const hidden = rows.filter((l) => l.visibility !== "public" || l.archived);
  expect(hidden.length).toBeGreaterThan(0);

  for (const l of hidden) {
    const res = await app.request(
      `http://localhost/api/embed/newsletter/${l.publicKey}`,
    );
    expect(res.status).toBe(404);
  }
});

test("subscribing through the embed joins that list", async () => {
  resetRateLimits();
  const [list] = await db
    .select()
    .from(lists)
    .where(eq(lists.id, publicListId));
  if (!list) throw new Error("no list");

  const res = await app.request(
    `http://localhost/api/embed/newsletter/${list.publicKey}`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        email: `embed-${suffix}@example.test`,
        name: "Ada Lovelace",
      }),
    },
  );
  expect(res.status).toBe(201);

  const [person] = await db
    .select()
    .from(subscribers)
    .where(
      and(
        eq(subscribers.organizationId, orgId),
        eq(subscribers.email, `embed-${suffix}@example.test`),
      ),
    );
  expect(person?.name).toBe("Ada Lovelace");

  const joined = await db
    .select()
    .from(subscriptions)
    .where(eq(subscriptions.subscriberId, person?.id ?? ""));
  expect(joined).toHaveLength(1);
  expect(joined[0]?.listId).toBe(publicListId);
});

/*
 * Put away takes no addresses through somebody else's website either.
 *
 * The embed's GET refused once the module was put away, and the POST it fronts
 * went on subscribing whoever a script sent.
 */
test("a newsletter put away takes no addresses through the embed", async () => {
  resetRateLimits();
  const [list] = await db
    .select()
    .from(lists)
    .where(eq(lists.id, publicListId));
  if (!list) throw new Error("no list");
  await db
    .insert(schema.moduleState)
    .values({ organizationId: orgId, moduleId: "newsletter", enabled: false })
    .onConflictDoUpdate({
      target: [schema.moduleState.organizationId, schema.moduleState.moduleId],
      set: { enabled: false },
    });
  try {
    const res = await app.request(
      `http://localhost/api/embed/newsletter/${list.publicKey}`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email: `away-${suffix}@example.test` }),
      },
    );
    expect(res.status, "a put-away module took an address").toBe(404);
    const [person] = await db
      .select()
      .from(subscribers)
      .where(eq(subscribers.email, `away-${suffix}@example.test`));
    expect(person).toBeUndefined();
  } finally {
    await db
      .delete(schema.moduleState)
      .where(eq(schema.moduleState.organizationId, orgId));
  }
});

test("a bot that fills the honeypot is accepted and ignored", async () => {
  resetRateLimits();
  const [list] = await db
    .select()
    .from(lists)
    .where(eq(lists.id, publicListId));
  if (!list) throw new Error("no list");

  const res = await app.request(
    `http://localhost/api/embed/newsletter/${list.publicKey}`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        email: `bot-${suffix}@example.test`,
        [HONEYPOT_FIELD]: "http://spam.example",
      }),
    },
  );
  // Silently accepted: telling a bot it was caught teaches it to adapt.
  expect(res.status).toBe(202);

  const none = await db
    .select()
    .from(subscribers)
    .where(
      and(
        eq(subscribers.organizationId, orgId),
        eq(subscribers.email, `bot-${suffix}@example.test`),
      ),
    );
  expect(none).toHaveLength(0);
});

/** Subscribing through the form the markup posts to. */ /** Subscribing through the form the markup posts to. */
async function subscribeVia(
  listIds: string[],
  values: Record<string, string>,
  on = app,
): Promise<Response> {
  const body = new FormData();
  for (const [k, v] of Object.entries(values)) body.append(k, v);
  for (const id of listIds) body.append("lists", id);
  return await on.request("http://localhost/newsletter/subscribe", {
    method: "POST",
    body,
  });
}

test("a list that asks for it puts the signup in the CRM", async () => {
  resetRateLimits();
  await subscribeVia([feedingListId], {
    email: `crm-${suffix}@example.test`,
    name: "Grace Hopper",
  });

  const [contact] = await db
    .select()
    .from(schema.contacts)
    .where(
      and(
        eq(schema.contacts.organizationId, orgId),
        eq(schema.contacts.email, `crm-${suffix}@example.test`),
      ),
    );
  expect(contact?.name).toBe("Grace Hopper");
  // They gave an address on a signup form, which is the consent this column
  // exists to record.
  expect(contact?.hasNewsletter).toBe(true);

  const [person] = await db
    .select()
    .from(subscribers)
    .where(
      and(
        eq(subscribers.organizationId, orgId),
        eq(subscribers.email, `crm-${suffix}@example.test`),
      ),
    );
  // One person on two screens, not two people.
  expect(person?.contactId).toBe(contact?.id ?? "");
});

test("a list that does not ask for it creates no contact", async () => {
  resetRateLimits();
  await subscribeVia([publicListId], {
    email: `nocrm-${suffix}@example.test`,
  });

  const none = await db
    .select()
    .from(schema.contacts)
    .where(
      and(
        eq(schema.contacts.organizationId, orgId),
        eq(schema.contacts.email, `nocrm-${suffix}@example.test`),
      ),
    );
  expect(none).toHaveLength(0);
});

test("with no CRM installed the signup still works and makes no contact", async () => {
  // The case the design turns on: this module is sold on its own.
  resetRateLimits();
  const res = await subscribeVia(
    [feedingListId],
    { email: `nocrmmod-${suffix}@example.test` },
    noCrmApp,
  );
  expect(res.status).toBeLessThan(400);

  const [person] = await db
    .select()
    .from(subscribers)
    .where(
      and(
        eq(subscribers.organizationId, orgId),
        eq(subscribers.email, `nocrmmod-${suffix}@example.test`),
      ),
    );
  expect(person).toBeDefined();
  expect(person?.contactId).toBeNull();
});

test("somebody already in the book is linked, not duplicated", async () => {
  resetRateLimits();
  await db.insert(schema.contacts).values({
    organizationId: orgId,
    name: "Already Known",
    email: `known-${suffix}@example.test`,
  });

  await subscribeVia([feedingListId], {
    email: `known-${suffix}@example.test`,
  });

  const all = await db
    .select()
    .from(schema.contacts)
    .where(
      and(
        eq(schema.contacts.organizationId, orgId),
        eq(schema.contacts.email, `known-${suffix}@example.test`),
      ),
    );
  expect(all).toHaveLength(1);
  expect(all[0]?.name).toBe("Already Known");
});

/**
 * Proving somebody asked to be on the list.
 *
 * A subscription's status says they are on it. GDPR Article 7(1) asks the
 * business to show they agreed, and until now the module could not: the
 * settings screen has offered "record the opt-in address" since it was
 * written and **nothing has ever read that flag**, so a business that switched
 * it on got nothing for it.
 */
test("signing up is written down, and so is leaving", async () => {
  resetRateLimits();
  const email = `consent-${suffix}@example.test`;
  const res = await subscribeVia([feedingListId], { email, name: "Ada" });
  expect(res.status).toBe(200);

  const [person] = await db
    .select()
    .from(subscribers)
    .where(eq(subscribers.email, email));
  if (!person) throw new Error("the subscriber went missing");

  const records = () =>
    db
      .select()
      .from(schema.consentRecords)
      .where(eq(schema.consentRecords.subjectId, person.id));

  const given = await records();
  expect(given).toHaveLength(1);
  expect(given[0]?.granted).toBe(true);
  expect(given[0]?.source).toBe("form");
  // Which list, because "agreed to marketing" is not what anybody consented
  // to — they consented to this one.
  expect((given[0]?.evidence as { list?: string })?.list).toBeTruthy();

  /*
   * The address is not kept unless the business asked for it. It is personal
   * data in its own right, and collecting it by default to prove a point
   * about privacy would be its own small joke.
   */
  expect((given[0]?.evidence as { ip?: string })?.ip).toBeUndefined();

  // Leaving is the fact that defends every message sent before it.
  const body = new FormData();
  body.append("action", "all");
  const off = await app.request(
    `http://localhost/newsletter/unsubscribe/${person.token}`,
    { method: "POST", body },
  );
  expect(off.status).toBe(200);

  const after = await records();
  expect(after).toHaveLength(2);
  expect(after.filter((r) => !r.granted)).toHaveLength(1);
});

test("the opt-in address is kept when the business asks for it", async () => {
  resetRateLimits();
  await db
    .insert(newsletterSettings)
    .values({ organizationId: orgId, recordOptinIp: true })
    .onConflictDoUpdate({
      target: newsletterSettings.organizationId,
      set: { recordOptinIp: true },
    });

  const email = `consent-ip-${suffix}@example.test`;
  const body = new FormData();
  body.append("email", email);
  body.append("lists", feedingListId);
  const res = await app.request("http://localhost/newsletter/subscribe", {
    method: "POST",
    body,
    headers: { "x-real-ip": "203.0.113.7" },
  });
  expect(res.status).toBe(200);

  const [person] = await db
    .select()
    .from(subscribers)
    .where(eq(subscribers.email, email));
  if (!person) throw new Error("the subscriber went missing");

  const [row] = await db
    .select()
    .from(schema.consentRecords)
    .where(eq(schema.consentRecords.subjectId, person.id));
  expect((row?.evidence as { ip?: string })?.ip).toBe("203.0.113.7");
});

/**
 * The question a browser asks before it will post anything.
 *
 * A cross-origin POST carrying JSON is not a simple request: the browser sends
 * OPTIONS first and gives up if that is not answered. This endpoint had no
 * OPTIONS handler, so a website could read the list and never subscribe anybody
 * — and the failure shows up as a network error in the browser with nothing at
 * all in the server's log, because the POST was never sent.
 *
 * It hid behind the embed script, whose own request shape avoided a preflight.
 * The one caller that existed worked, and the endpoint was unusable by every
 * other caller.
 */
test("a browser's preflight is answered for an allowed site, and refused elsewhere", async () => {
  await db
    .update(lists)
    .set({ allowedOrigins: ["shop.test"] })
    .where(eq(lists.id, publicListId));
  const [list] = await db
    .select()
    .from(lists)
    .where(eq(lists.id, publicListId));
  if (!list) throw new Error("no list");

  const asked = await app.request(
    `http://localhost/api/embed/newsletter/${list.publicKey}`,
    {
      method: "OPTIONS",
      headers: {
        origin: "https://shop.test",
        "access-control-request-method": "POST",
        "access-control-request-headers": "content-type",
      },
    },
  );
  expect(asked.status).toBe(204);
  expect(asked.headers.get("access-control-allow-origin")).toBe(
    "https://shop.test",
  );

  const elsewhere = await app.request(
    `http://localhost/api/embed/newsletter/${list.publicKey}`,
    { method: "OPTIONS", headers: { origin: "https://not-theirs.test" } },
  );
  expect(elsewhere.status).toBe(403);

  await db
    .update(lists)
    .set({ allowedOrigins: [] })
    .where(eq(lists.id, publicListId));
});

/** A public list of this business's, for the snippet tests below. */
async function makeList(name: string, opts: { createContact?: boolean } = {}) {
  const [row] = await db
    .insert(lists)
    .values({
      organizationId: orgId,
      name,
      visibility: "public",
      optin: "single",
      createContact: opts.createContact ?? false,
      publicKey: `k-${crypto.randomUUID().slice(0, 12)}`,
    })
    .returning();
  if (!row) throw new Error("could not create the list");
  return row;
}

/** A signed-in GET, which is what the Forms screen makes. */
const req = (path: string) =>
  app.request(`http://localhost${path}`, { headers });

/**
 * One form, several lists — and whether it asks for a name.
 *
 * The published page says "build one, choose the lists a signup joins" and
 * "the builder tells you which of the two you have". The generator existed
 * and nothing called it, so the first was true of a function and of no
 * screen; the embed config hardcoded `askName: true`, so the second was a
 * choice nobody could make.
 */
test("the markup joins every list that was ticked, and only this business's", async () => {
  const mine = await makeList(`Snippet A ${suffix}`);
  const alsoMine = await makeList(`Snippet B ${suffix}`);

  const res = await req(
    `/api/newsletter/forms/html?lists=${mine.id},${alsoMine.id}`,
  );
  expect(res.status).toBe(200);
  const body = (await res.json()) as { html: string; askName: boolean };

  expect(body.html).toContain(`value="${mine.id}"`);
  expect(body.html).toContain(`value="${alsoMine.id}"`);
  expect(body.html).toContain('name="email"');
  // It posts where the subscription page posts, so there is one endpoint and
  // one set of rules rather than two.
  expect(body.html).toContain("/newsletter/subscribe");

  // A form with no lists subscribes nobody, so it is refused rather than
  // handed over as markup that silently does nothing.
  expect((await req("/api/newsletter/forms/html?lists=")).status).toBe(400);
});

test("the name field can be turned off, unless the list feeds the CRM", async () => {
  const plain = await makeList(`Plain ${suffix}`);

  const asked = (await (
    await req(`/api/newsletter/forms/html?lists=${plain.id}`)
  ).json()) as { html: string };
  expect(asked.html).toContain('name="name"');

  const short = (await (
    await req(`/api/newsletter/forms/html?lists=${plain.id}&askName=false`)
  ).json()) as { html: string; askName: boolean };
  expect(short.askName).toBe(false);
  expect(short.html).not.toContain('name="name"');

  /*
   * A list that feeds the CRM keeps asking whatever the query says: a contact
   * with only an address is the thin row the CRM screen warns about, and one
   * form cannot ask for a name for one list and not another.
   */
  const feeds = await makeList(`Feeds ${suffix}`, { createContact: true });
  const forced = (await (
    await req(`/api/newsletter/forms/html?lists=${feeds.id}&askName=false`)
  ).json()) as { html: string; askName: boolean };
  expect(forced.askName).toBe(true);
  expect(forced.html).toContain('name="name"');
});

test("the embedded form asks for a name only where the list says so", async () => {
  const quiet = await makeList(`Quiet ${suffix}`);
  await db.update(lists).set({ askName: false }).where(eq(lists.id, quiet.id));

  const config = (await (
    await app.request(
      `http://localhost/api/embed/newsletter/${quiet.publicKey}`,
    )
  ).json()) as { askName: boolean };
  // Hardcoded true until 28 September, so the setting existed on no screen
  // and the form asked for a name whatever anybody wanted.
  expect(config.askName).toBe(false);

  /*
   * And a list that feeds the CRM asks regardless of the setting: an address
   * with no name is the thin contact row the CRM screen warns about.
   */
  const feeds = await makeList(`Embed feeds ${suffix}`, {
    createContact: true,
  });
  await db.update(lists).set({ askName: false }).where(eq(lists.id, feeds.id));
  const forced = (await (
    await app.request(
      `http://localhost/api/embed/newsletter/${feeds.publicKey}`,
    )
  ).json()) as { askName: boolean };
  expect(forced.askName).toBe(true);
});

/**
 * A stranger typing an existing subscriber's address does not rename them.
 *
 * The name is what `{{ name }}` and `{{ first_name }}` print at the top of
 * every campaign the business sends that person, and nothing on a public form
 * proves who is typing — so anybody could put words of their choosing into the
 * business's own mail to its own subscriber, from either door. A name fills an
 * empty one and changes nothing else. Found 10 October 2026.
 */
test("a public signup does not rename somebody already on the list", async () => {
  resetRateLimits();
  const address = `named-${suffix}@example.test`;
  const [list] = await db
    .select()
    .from(lists)
    .where(eq(lists.id, publicListId));
  if (!list) throw new Error("no list");

  await app.request(`http://localhost/api/embed/newsletter/${list.publicKey}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: address, name: "Grace Hopper" }),
  });

  await app.request(`http://localhost/api/embed/newsletter/${list.publicKey}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: address, name: "Your account is locked" }),
  });
  await subscribeVia([publicListId], {
    email: address,
    name: "Click here to unlock it",
  });

  const [person] = await db
    .select()
    .from(subscribers)
    .where(
      and(
        eq(subscribers.organizationId, orgId),
        eq(subscribers.email, address),
      ),
    );
  expect(person?.name).toBe("Grace Hopper");
});
