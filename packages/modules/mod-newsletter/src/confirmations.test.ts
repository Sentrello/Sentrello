import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { auth } from "@sentrello/auth";
import { signUpAsOwner } from "@sentrello/auth/testing";
import { db, eq } from "@sentrello/db";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import { dropOrganization, makeOrganization } from "@sentrello/db/testing";
import { registerForTest } from "@sentrello/module-sdk";
import newsletter from "./index";
import { subscribers, subscriptions } from "./schema";
import { fromHeader } from "./sending";

/**
 * The opt-in email that could only ever be sent once, and by a stranger.
 *
 * `sendConfirmation` was called from exactly two places — the public
 * subscribe page and the embedded form. A subscriber added by a member of
 * staff, or imported onto a double opt-in list, landed `unconfirmed` with no
 * mail sent, and there was no screen and no route that could send one. They
 * were permanently unmailable, which the business discovers in the week
 * after it imports its spreadsheet: the first thing anybody does here.
 *
 * And what did go out went out anonymously. `from_name` has been a column on
 * the settings and on every campaign since the module was written and
 * nothing read it, so every message this module has ever sent arrived as a
 * bare address.
 */

const suffix = crypto.randomUUID().slice(0, 8);
// A confirmation carries a link only when the instance knows its address.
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
let doubleList: string;
let singleList: string;

const OTHER_ORG = `confirm-other-${suffix}`;
const saved = {
  key: process.env.RESEND_API_KEY,
  from: process.env.EMAIL_FROM,
};
const realFetch = globalThis.fetch;

/**
 * What actually left the building.
 *
 * The Resend adapter posts JSON, so stubbing `fetch` is the one way to read
 * a real `from` and a real recipient rather than trusting that a function
 * was called. Core's own header-injection test reads its messages the same
 * way. Both are put back afterwards: Bun runs the whole suite in one
 * process, and an instance left with a Resend key is an instance whose next
 * test file tries to bill somebody.
 */
function capture(): { sent: Record<string, unknown>[] } {
  const sent: Record<string, unknown>[] = [];
  process.env.RESEND_API_KEY = "test-key-not-a-real-one";
  process.env.EMAIL_FROM = "fallback@example.test";
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    if (URL.parse(String(url))?.hostname === "api.resend.com") {
      sent.push(JSON.parse(String(init.body)));
      return new Response("{}", { status: 200 });
    }
    return realFetch(url, init);
  }) as unknown as typeof fetch;
  return { sent };
}

afterEach(() => {
  globalThis.fetch = realFetch;
  for (const [name, value] of [
    ["RESEND_API_KEY", saved.key],
    ["EMAIL_FROM", saved.from],
  ] as const) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

beforeAll(async () => {
  await makeOrganization(OTHER_ORG);
  await runModuleMigrations(
    `${import.meta.dir}/../drizzle`,
    "__drizzle_migrations_newsletter",
  );

  const signUp = await signUpAsOwner({
    email: `confirmations-${suffix}@example.test`,
    password: "correct-horse-battery-staple",
    name: "Owner",
  });
  const cookie = signUp.headers.get("set-cookie");
  if (!cookie) throw new Error("sign-up returned no session cookie");
  headers = new Headers({ cookie, "content-type": "application/json" });

  const org = await auth.api.createOrganization({
    body: { name: `Confirmations ${suffix}`, slug: `confirmations-${suffix}` },
    headers,
  });
  if (!org) throw new Error("could not create organization");
  orgId = org.id;
  await auth.api.setActiveOrganization({
    body: { organizationId: orgId },
    headers,
  });

  doubleList = await makeList(`Newsletter ${suffix}`, "double");
  singleList = await makeList(`Announcements ${suffix}`, "single");

  // The sender the business set on its settings screen, and could not see in
  // a single message it had ever sent. Through the route, because the
  // settings row does not exist until something asks for it.
  await app.request("http://localhost/api/newsletter/settings", {
    method: "PUT",
    headers,
    body: JSON.stringify({
      fromName: "Bickerstaff Joinery",
      fromEmail: `hello-${suffix}@bickerstaff.test`,
    }),
  });
});

afterAll(async () => {
  await dropOrganization(OTHER_ORG);
  await db.delete(subscriptions).where(eq(subscriptions.organizationId, orgId));
  await db.delete(subscribers).where(eq(subscribers.organizationId, orgId));
  const { schema } = await import("@sentrello/db");
  await db.delete(schema.member).where(eq(schema.member.organizationId, orgId));
  await db
    .delete(schema.organizations)
    .where(eq(schema.organizations.id, orgId));
});

const post = (path: string, body?: unknown) =>
  app.request(`http://localhost${path}`, {
    method: "POST",
    headers,
    body: JSON.stringify(body ?? {}),
  });

async function makeList(name: string, optin: string) {
  const res = await post("/api/newsletter/lists", {
    name,
    optin,
    visibility: "private",
  });
  const body = (await res.json()) as { list?: { id: string } };
  if (!body.list) throw new Error(`could not make ${name}`);
  return body.list.id;
}

/** Somebody the business put on a list, which is how the trap is sprung. */
async function addByStaff(email: string, listId: string) {
  const res = await post("/api/newsletter/subscribers", {
    email,
    listIds: [listId],
  });
  const body = (await res.json()) as { subscriber?: { id: string } };
  if (!body.subscriber) throw new Error(`could not add ${email}`);
  return body.subscriber.id;
}

test("a staff-added subscriber can be asked to confirm, in the business's name", async () => {
  const email = `staff-added-${suffix}@reader.test`;
  const id = await addByStaff(email, doubleList);

  // Nothing has been sent to them: that is the whole of the bug.
  const [row] = await db
    .select()
    .from(subscriptions)
    .where(eq(subscriptions.subscriberId, id));
  expect(row?.status).toBe("unconfirmed");

  const { sent } = capture();
  const res = await post(`/api/newsletter/subscribers/${id}/confirmation`);
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ sent: 1 });

  expect(sent).toHaveLength(1);
  expect(sent[0]?.to).toBe(email);
  // The name in front of the address, which no message this module sent has
  // ever carried.
  expect(sent[0]?.from).toBe(
    `"Bickerstaff Joinery" <hello-${suffix}@bickerstaff.test>`,
  );
  // And it says which list, so somebody who has forgotten knows what they
  // are agreeing to.
  expect(String(sent[0]?.html)).toContain(`Newsletter ${suffix}`);
});

test("nobody is asked to confirm something they are not waiting on", async () => {
  const id = await addByStaff(`single-only-${suffix}@reader.test`, singleList);

  const { sent } = capture();
  const res = await post(`/api/newsletter/subscribers/${id}/confirmation`);
  // A single opt-in list confirms nobody, so there is nothing to send and a
  // route that pretended otherwise would put mail in front of somebody for
  // no reason at all.
  expect(res.status).toBe(409);
  expect(sent).toHaveLength(0);
});

test("a blocklisted address is never asked again", async () => {
  const id = await addByStaff(`blocked-${suffix}@reader.test`, doubleList);
  await db
    .update(subscribers)
    .set({ status: "blocklisted" })
    .where(eq(subscribers.id, id));

  const { sent } = capture();
  const res = await post(`/api/newsletter/subscribers/${id}/confirmation`);
  expect(res.status).toBe(409);
  // Somebody who asked to be left alone is not somebody to remind about a
  // list they never joined.
  expect(sent).toHaveLength(0);
});

test("another business's subscriber cannot be mailed from here", async () => {
  const [theirs] = await db
    .insert(subscribers)
    .values({
      organizationId: OTHER_ORG,
      email: `not-yours-${suffix}@reader.test`,
      token: `t-not-yours-${suffix}`,
    })
    .returning();
  if (!theirs) throw new Error("no subscriber");

  const { sent } = capture();
  const res = await post(
    `/api/newsletter/subscribers/${theirs.id}/confirmation`,
  );
  expect(res.status).toBe(404);
  expect(sent).toHaveLength(0);
});

test("everybody still waiting on a list can be asked again at once", async () => {
  const list = await makeList(`Imported ${suffix}`, "double");
  const waiting = [
    `bulk-a-${suffix}@reader.test`,
    `bulk-b-${suffix}@reader.test`,
    `bulk-c-${suffix}@reader.test`,
  ];
  for (const email of waiting) await addByStaff(email, list);

  // One of them has asked never to be written to, and the sweep must not
  // reach past that.
  const blocked = await addByStaff(`bulk-blocked-${suffix}@reader.test`, list);
  await db
    .update(subscribers)
    .set({ status: "blocklisted" })
    .where(eq(subscribers.id, blocked));

  const { sent } = capture();
  const res = await post(`/api/newsletter/lists/${list}/confirmations`);
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ sent: 3, remaining: 0 });

  expect(new Set(sent.map((m) => m.to))).toEqual(new Set(waiting));
});

test("a single opt-in list has nothing to confirm and says so", async () => {
  const { sent } = capture();
  const res = await post(`/api/newsletter/lists/${singleList}/confirmations`);
  expect(res.status).toBe(409);
  expect(sent).toHaveLength(0);
});

/**
 * The header itself, at the one place this module builds one.
 *
 * `from` is a header like any other and Core's mail package guards the
 * others, not this one — so a business name with a line break in it would
 * have ended the header and started whatever came after it.
 */
test("a From header carries the name, quoted, and never a second header", () => {
  expect(fromHeader("Bickerstaff Joinery", "hello@example.test")).toBe(
    '"Bickerstaff Joinery" <hello@example.test>',
  );
  // A comma in a business's name splits an address list unless it is quoted,
  // and "Bickerstaff, Joinery" is a name people really type.
  expect(fromHeader("Bickerstaff, Joinery", "hello@example.test")).toBe(
    '"Bickerstaff, Joinery" <hello@example.test>',
  );
  // No name is the address on its own, exactly as before.
  expect(fromHeader(null, "hello@example.test")).toBe("hello@example.test");
  // No address is no header: the adapter's own default takes over, which is
  // what happened before any of this existed.
  expect(fromHeader("Bickerstaff Joinery", null)).toBeUndefined();
  // And the injection. Dropped rather than half-delivered.
  expect(
    fromHeader("Acme\r\nBcc: everyone@example.test", "a@example.test"),
  ).toBe("a@example.test");
  expect(
    fromHeader("Acme", "a@example.test\r\nBcc: everyone@example.test"),
  ).toBeUndefined();
});

/**
 * A confirmation link confirms what its message was about.
 *
 * The token in it is per-subscriber and the link carried nothing else, so
 * pressing the button confirmed *every* list the person had pending — including
 * one they were put on a month after the mail went out, by an import or by
 * somebody at the business. A double opt-in is a person agreeing to a named
 * thing, and a link that agrees to whatever has accumulated since is not that.
 *
 * The ids in the link only narrow: a subscription still has to exist and still
 * has to be pending, so nothing can be confirmed that was not already waiting
 * for this person's answer.
 */
test("pressing an old confirmation does not sweep in a list added since", async () => {
  const email = `narrow-${suffix}@reader.test`;
  const later = await makeList(`Added later ${suffix}`, "double");
  const id = await addByStaff(email, doubleList);

  const { sent } = capture();
  await post(`/api/newsletter/subscribers/${id}/confirmation`);
  const link = /href="([^"]*\/newsletter\/confirm\/[^"]*)"/
    .exec(String(sent[0]?.html))?.[1]
    ?.replaceAll("&amp;", "&");
  expect(link, "no confirmation link in the message").toBeDefined();

  // And then the business adds them to something else.
  await post("/api/newsletter/subscribers", {
    email,
    listIds: [doubleList, later],
  });

  const press = await app.request(
    (link ?? "").replace(/^https?:\/\/[^/]*/, "http://localhost"),
    { method: "POST" },
  );
  expect(press.status).toBe(200);

  const rows = await db
    .select()
    .from(subscriptions)
    .where(eq(subscriptions.subscriberId, id));
  const byList = new Map(rows.map((r) => [r.listId, r.status]));
  expect(byList.get(doubleList)).toBe("confirmed");
  expect(
    byList.get(later),
    "a list added after the message was sent was confirmed by it",
  ).toBe("unconfirmed");
});

/**
 * The token in a newsletter's footer cannot confirm anything.
 *
 * One token used to serve both the confirmation and the unsubscribe, and the
 * unsubscribe one rides in every newsletter — so anybody holding a forwarded
 * copy could confirm that person's pending lists. A confirmation now needs the
 * keyed link that went to the inbox. The footer token still unsubscribes: mail
 * already sent has to keep working for that.
 */
test("a forwarded newsletter's token cannot confirm, and still unsubscribes", async () => {
  const email = `forwarded-${suffix}@reader.test`;
  const id = await addByStaff(email, doubleList);
  const [person] = await db
    .select()
    .from(subscribers)
    .where(eq(subscribers.id, id));
  if (!person) throw new Error("they were never created");

  const status = async () =>
    (
      await db
        .select()
        .from(subscriptions)
        .where(eq(subscriptions.subscriberId, id))
    )[0]?.status;

  const { sent } = capture();
  for (const tried of [
    `/newsletter/confirm/${person.token}`,
    `/newsletter/confirm/${person.token}?l=${doubleList}`,
    `/newsletter/confirm/${person.token}?l=${doubleList}&k=${"0".repeat(32)}`,
  ]) {
    const res = await app.request(`http://localhost${tried}`, {
      method: "POST",
    });
    expect(res.status).toBe(200);
    expect(await status(), `${tried} confirmed a subscription`).toBe(
      "unconfirmed",
    );
  }

  // What it does instead is mail a fresh link to the address on file.
  expect(sent.length).toBeGreaterThan(0);
  expect(sent.every((m) => m.to === email)).toBe(true);

  // And the same token still unsubscribes.
  const left = await app.request(
    `http://localhost/newsletter/unsubscribe/${person.token}`,
    { method: "POST", body: new URLSearchParams({ action: "all" }) },
  );
  expect(left.status).toBe(200);
  expect(await status()).toBe("unsubscribed");
});

test("the confirm link names our address, never the Host it was asked on", async () => {
  const id = await addByStaff(`no-base-${suffix}@reader.test`, doubleList);
  const before = process.env.SENTRELLO_BASE_URL;
  const ask = () =>
    app.request(
      `http://evil.example/api/newsletter/subscribers/${id}/confirmation`,
      {
        method: "POST",
        headers: { cookie: headers.get("cookie") ?? "", host: "evil.example" },
        body: "{}",
      },
    );
  try {
    process.env.SENTRELLO_BASE_URL = "https://news.example";
    const { sent } = capture();
    expect((await ask()).status).toBe(200);
    expect(String(sent[0]?.html)).toContain(
      'href="https://news.example/newsletter/confirm/',
    );
    expect(String(sent[0]?.html)).not.toContain("evil.example");

    // And with none configured, nothing goes: the request's own origin stood
    // in, which is whatever Host the caller sent.
    Reflect.deleteProperty(process.env, "SENTRELLO_BASE_URL");
    const none = capture();
    const res = await ask();
    expect(res.status).toBe(409);
    expect(none.sent).toHaveLength(0);
  } finally {
    if (before === undefined)
      Reflect.deleteProperty(process.env, "SENTRELLO_BASE_URL");
    else process.env.SENTRELLO_BASE_URL = before;
  }
});

/**
 * A confirmation pressed twice at once is one confirmation.
 *
 * The lists waiting on an answer were read, then confirmed, as two statements.
 * Two presses together — a double click, or a mail scanner and a person — both
 * read the same waiting lists, and the consent history recorded the person
 * agreeing twice to each. A record of consent is evidence; it has to say what
 * happened, once.
 */
test("a confirmation pressed twice at once records consent once", async () => {
  const email = `twice-${suffix}@reader.test`;
  const id = await addByStaff(email, doubleList);

  const { sent } = capture();
  await post(`/api/newsletter/subscribers/${id}/confirmation`);
  const link = /href="([^"]*\/newsletter\/confirm\/[^"]*)"/
    .exec(String(sent[0]?.html))?.[1]
    ?.replaceAll("&amp;", "&");
  expect(link, "no confirmation link in the message").toBeDefined();
  const at = (link ?? "").replace(/^https?:\/\/[^/]*/, "http://localhost");

  const presses = await Promise.all(
    [0, 1, 2, 3].map(() => app.request(at, { method: "POST" })),
  );
  expect(presses.every((p) => p.status === 200)).toBe(true);

  const { schema, and } = await import("@sentrello/db");
  const records = await db
    .select()
    .from(schema.consentRecords)
    .where(
      and(
        eq(schema.consentRecords.organizationId, orgId),
        eq(schema.consentRecords.subjectId, id),
        eq(schema.consentRecords.granted, true),
        eq(schema.consentRecords.source, "form"),
      ),
    );
  expect(records).toHaveLength(1);
});
