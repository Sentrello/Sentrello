import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { auth } from "@sentrello/auth";
import { signUpAsOwner } from "@sentrello/auth/testing";
import { db, eq, schema } from "@sentrello/db";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import type { EmailMessage } from "@sentrello/email";
import { registerForTest, resetRateLimits } from "@sentrello/module-sdk";
import newsletter from "./index";
import { privacyMailForTest } from "./privacy";
import { confirmPath } from "./render";
import {
  lists,
  newsletterSettings,
  privacyRequests,
  subscribers,
  subscriptions,
} from "./schema";
import { audienceIds } from "./segments";

/**
 * Settings → Privacy has claimed, since before this file existed, that a
 * subscriber can export or delete their own record from the footer of any
 * message with no account. These are the tests that make the claim true: a
 * stranger holding the footer link can start a request and learn nothing;
 * only the address on file, following a link mailed to it, can finish one.
 */

const suffix = crypto.randomUUID().slice(0, 8);
const email = `privacy-${suffix}@example.test`;
// A privacy confirmation carries a link only when the instance knows its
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
let sent: EmailMessage[] = [];

const post = (path: string, body: unknown) =>
  app.request(`http://localhost${path}`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });

const put = (path: string, body: unknown) =>
  app.request(`http://localhost${path}`, {
    method: "PUT",
    headers,
    body: JSON.stringify(body),
  });

async function makeList(
  name: string,
  optin = "single",
  visibility = "private",
) {
  const res = await post("/api/newsletter/lists", {
    name,
    optin,
    visibility,
  });
  const body = (await res.json()) as { list?: { id: string } };
  if (!body.list) throw new Error(`could not make ${name}`);
  return body.list.id;
}

async function makeSubscriber(addr: string, listId: string) {
  await post("/api/newsletter/subscribers", {
    email: addr,
    listIds: [listId],
  });
  const [person] = await db
    .select()
    .from(subscribers)
    .where(eq(subscribers.email, addr));
  if (!person) throw new Error(`${addr} was never created`);
  return person;
}

/** The link inside the last mail sent, pulled the way a reader would click it. */
function confirmUrlFrom(msg: EmailMessage | undefined): string {
  const match = msg?.html?.match(
    /href="([^"]*\/newsletter\/privacy\/confirm\/[^"]+)"/,
  );
  if (!match?.[1]) throw new Error("no confirmation link in the mail sent");
  return match[1];
}

beforeAll(async () => {
  await runModuleMigrations(
    `${import.meta.dir}/../drizzle`,
    "__drizzle_migrations_newsletter",
  );

  privacyMailForTest(async (msg) => {
    sent.push(msg);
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
    body: { name: `Privacy ${suffix}`, slug: `privacy-${suffix}` },
    headers,
  });
  if (!org) throw new Error("could not create organization");
  orgId = org.id;
  await auth.api.setActiveOrganization({
    body: { organizationId: orgId },
    headers,
  });
});

afterEach(() => {
  sent = [];
  resetRateLimits();
});

afterAll(async () => {
  privacyMailForTest(null);
  await db
    .delete(privacyRequests)
    .where(eq(privacyRequests.organizationId, orgId));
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

test("the landing page needs no account and offers both actions by default", async () => {
  const list = await makeList(`Landing ${suffix}`);
  const person = await makeSubscriber(`landing-${suffix}@reader.test`, list);

  const res = await app.request(
    `http://localhost/newsletter/privacy/${person.token}`,
  );
  expect(res.status).toBe(200);
  const html = await res.text();
  expect(html).toContain(person.email);
  expect(html).toContain('value="export"');
  expect(html).toContain('value="erase"');
});

test("a guessable or tampered token on the landing page gets nothing", async () => {
  const res = await app.request(
    "http://localhost/newsletter/privacy/not-a-real-token",
  );
  expect(res.status).toBe(404);
});

test("exporting requires no account and the export carries the consent record", async () => {
  const list = await makeList(`Export ${suffix}`, "double");
  const person = await makeSubscriber(`export-${suffix}@reader.test`, list);
  // Confirmed, so there is a consent record on file to find.
  await app.request(`http://localhost${confirmPath(person.token)}`, {
    method: "POST",
  });

  const start = await app.request(
    `http://localhost/newsletter/privacy/${person.token}`,
    { method: "POST", body: new URLSearchParams({ action: "export" }) },
  );
  expect(start.status).toBe(200);
  expect(sent).toHaveLength(1);
  expect(sent[0]?.to).toBe(person.email);

  const confirmUrl = confirmUrlFrom(sent[0]);
  const shown = await app.request(confirmUrl, { method: "POST" });
  expect(shown.status).toBe(200);
  const html = await shown.text();
  expect(html).toContain(person.email);
  // The record of how and when they agreed, not only that they are on a list.
  expect(html).toContain("Consent");
  expect(html).toContain("List subscription");

  // Single-use: the same link does not work twice.
  const again = await app.request(confirmUrl, { method: "POST" });
  expect(again.status).toBe(404);
});

test("deleting removes the person but leaves suppression and proof it happened", async () => {
  const list = await makeList(`Erase ${suffix}`);
  const person = await makeSubscriber(`erase-${suffix}@reader.test`, list);

  const start = await app.request(
    `http://localhost/newsletter/privacy/${person.token}`,
    { method: "POST", body: new URLSearchParams({ action: "erase" }) },
  );
  expect(start.status).toBe(200);
  const confirmUrl = confirmUrlFrom(sent[0]);

  /*
   * A mail scanner opens the link first. It used to do the work on that GET, so
   * the scanner erased the record and the person found the link dead. Now the
   * GET draws a button and touches nothing.
   */
  const scanned = await app.request(confirmUrl);
  expect(scanned.status).toBe(200);
  expect(await scanned.text()).toContain('method="post"');
  const [untouched] = await db
    .select()
    .from(subscribers)
    .where(eq(subscribers.id, person.id));
  expect(untouched?.status, "opening the link erased the record").toBe(
    "enabled",
  );
  const [unused] = await db
    .select()
    .from(privacyRequests)
    .where(eq(privacyRequests.subscriberId, person.id));
  expect(unused?.confirmedAt, "opening the link used it up").toBeNull();

  const done = await app.request(confirmUrl, { method: "POST" });
  expect(done.status).toBe(200);
  const html = await done.text();
  expect(html).toContain("deleted");

  const [after] = await db
    .select()
    .from(subscribers)
    .where(eq(subscribers.id, person.id));
  // The suppression record: gone from view, but not mailable again either.
  expect(after?.name).toBeNull();
  expect(after?.status).toBe("blocklisted");

  // The subscription itself is gone — they are on no list any more.
  const remainingSubs = await db
    .select()
    .from(subscriptions)
    .where(eq(subscriptions.subscriberId, person.id));
  expect(remainingSubs).toHaveLength(0);

  // The proof the business acted: the request row survives the erasure it
  // performed, timestamped, naming no name.
  const [request] = await db
    .select()
    .from(privacyRequests)
    .where(eq(privacyRequests.subscriberId, person.id));
  expect(request?.kind).toBe("erase");
  expect(request?.confirmedAt).not.toBeNull();

  // A deleted person is not resurrected by a later import: audienceIds is
  // what a send actually asks, and blocklisting is why it still says no even
  // once a fresh subscription row exists for a list they were never on.
  await post("/api/newsletter/subscribers", {
    email: person.email,
    listIds: [list],
  });
  const reach = await audienceIds(orgId, [{ listId: list, optin: "single" }]);
  expect(reach).not.toContain(person.id);
});

test("a tampered confirmation token gets nothing, and the request stays unconfirmed", async () => {
  const list = await makeList(`Tamper ${suffix}`);
  const person = await makeSubscriber(`tamper-${suffix}@reader.test`, list);

  await app.request(`http://localhost/newsletter/privacy/${person.token}`, {
    method: "POST",
    body: new URLSearchParams({ action: "export" }),
  });
  const real = confirmUrlFrom(sent[0]);
  const tampered = `${real.slice(0, -4)}0000`;

  expect((await app.request(tampered)).status).toBe(404);
  const res = await app.request(tampered, { method: "POST" });
  expect(res.status).toBe(404);

  const [row] = await db
    .select()
    .from(privacyRequests)
    .where(eq(privacyRequests.subscriberId, person.id));
  expect(row?.confirmedAt).toBeNull();
});

test("one business's link cannot reach another business's subscriber", async () => {
  const signUp2 = await signUpAsOwner({
    email: `other-${suffix}@example.test`,
    password: "correct-horse-battery-staple",
    name: "Other Owner",
  });
  const cookie2 = signUp2.headers.get("set-cookie");
  if (!cookie2) throw new Error("second sign-up returned no cookie");
  const headers2 = new Headers({
    cookie: cookie2,
    "content-type": "application/json",
  });
  const org2 = await auth.api.createOrganization({
    body: { name: `Other ${suffix}`, slug: `other-${suffix}` },
    headers: headers2,
  });
  if (!org2) throw new Error("could not create second organization");
  await auth.api.setActiveOrganization({
    body: { organizationId: org2.id },
    headers: headers2,
  });

  const list = await makeList(`Mine ${suffix}`);
  const person = await makeSubscriber(`mine-${suffix}@reader.test`, list);

  // A token is unique across the whole table, so there is no address on the
  // other business's instance to even try — this is the test that says so.
  const [clash] = await db
    .select()
    .from(subscribers)
    .where(eq(subscribers.token, person.token));
  expect(clash?.organizationId).toBe(orgId);

  try {
    const res = await app.request(
      `http://localhost/newsletter/privacy/${person.token}`,
    );
    const html = await res.text();
    // The page that answers is the one whose subscriber the token names —
    // never the second organization's.
    expect(html).not.toContain(`Other ${suffix}`);
  } finally {
    await db
      .delete(schema.member)
      .where(eq(schema.member.organizationId, org2.id));
    await db
      .delete(schema.organizations)
      .where(eq(schema.organizations.id, org2.id));
    const [u2] = await db
      .select({ id: schema.user.id })
      .from(schema.user)
      .where(eq(schema.user.email, `other-${suffix}@example.test`));
    if (u2) {
      await db.delete(schema.session).where(eq(schema.session.userId, u2.id));
      await db.delete(schema.account).where(eq(schema.account.userId, u2.id));
      await db.delete(schema.user).where(eq(schema.user.id, u2.id));
    }
  }
});

test("a business that turns export or deletion off says so, and does neither", async () => {
  const list = await makeList(`Toggled off ${suffix}`);
  const person = await makeSubscriber(`toggled-${suffix}@reader.test`, list);

  await put("/api/newsletter/settings", {
    allowExport: false,
    allowWipe: false,
  });

  const landing = await app.request(
    `http://localhost/newsletter/privacy/${person.token}`,
  );
  const html = await landing.text();
  expect(html).not.toContain('value="export"');
  expect(html).not.toContain('value="erase"');

  const res = await app.request(
    `http://localhost/newsletter/privacy/${person.token}`,
    { method: "POST", body: new URLSearchParams({ action: "export" }) },
  );
  expect(res.status).toBe(403);
  expect(sent).toHaveLength(0);

  /*
   * And the refusal names the business, which is a value somebody typed.
   *
   * It was the one interpolation on these pages that went in raw, so an
   * organisation whose name contained a tag wrote that tag into a page served
   * to whoever followed the link in its own newsletter. Set by staff rather
   * than by a stranger, which makes it the kind that is stored once and served
   * to everybody.
   */
  const [org] = await db
    .select({ name: schema.organizations.name })
    .from(schema.organizations)
    .where(eq(schema.organizations.id, orgId));
  await db
    .update(schema.organizations)
    .set({ name: "Acme <script>alert(1)</script>" })
    .where(eq(schema.organizations.id, orgId));
  resetRateLimits();
  const refused = await app.request(
    `http://localhost/newsletter/privacy/${person.token}`,
    { method: "POST", body: new URLSearchParams({ action: "export" }) },
  );
  const page = await refused.text();
  expect(page).not.toContain("<script>alert(1)</script>");
  expect(page).toContain("Acme &lt;script&gt;");
  await db
    .update(schema.organizations)
    .set({ name: org?.name ?? "Acme" })
    .where(eq(schema.organizations.id, orgId));

  await put("/api/newsletter/settings", { allowExport: true, allowWipe: true });
});

test("the request-creation endpoint is rate limited", async () => {
  const list = await makeList(`Ratelimited ${suffix}`);
  const person = await makeSubscriber(`rl-${suffix}@reader.test`, list);

  let sawLimit = false;
  for (let i = 0; i < 8; i += 1) {
    const res = await app.request(
      `http://localhost/newsletter/privacy/${person.token}`,
      { method: "POST", body: new URLSearchParams({ action: "export" }) },
    );
    if (res.status === 429) sawLimit = true;
  }
  expect(sawLimit).toBe(true);
});

test("allowPreferences off drops the per-list form; allowBlocklisting off skips the stronger stop", async () => {
  const list = await makeList(`Toggle unsub ${suffix}`);
  const person = await makeSubscriber(
    `unsub-toggle-${suffix}@reader.test`,
    list,
  );

  await put("/api/newsletter/settings", {
    allowPreferences: false,
    allowBlocklisting: false,
  });

  const landing = await app.request(
    `http://localhost/newsletter/unsubscribe/${person.token}`,
  );
  const html = await landing.text();
  expect(html).not.toContain('name="action" value="save"');
  // The base action always stays: one step, no account.
  expect(html).toContain('name="action" value="all"');

  const done = await app.request(
    `http://localhost/newsletter/unsubscribe/${person.token}`,
    { method: "POST", body: new URLSearchParams({ action: "all" }) },
  );
  expect(done.status).toBe(200);

  const [after] = await db
    .select()
    .from(subscribers)
    .where(eq(subscribers.id, person.id));
  expect(after?.status).toBe("enabled"); // not escalated to blocklisted

  await put("/api/newsletter/settings", {
    allowPreferences: true,
    allowBlocklisting: true,
  });
});

test("with allowBlocklisting on, stopping everything also blocks a future list, and asking again lifts it", async () => {
  const list = await makeList(`Blocklist ${suffix}`);
  const addr = `blocklist-${suffix}@reader.test`;
  const person = await makeSubscriber(addr, list);

  await app.request(`http://localhost/newsletter/unsubscribe/${person.token}`, {
    method: "POST",
    body: new URLSearchParams({ action: "all" }),
  });

  const [afterStop] = await db
    .select()
    .from(subscribers)
    .where(eq(subscribers.id, person.id));
  expect(afterStop?.status).toBe("blocklisted");

  // A brand new list this person was never on: blocklisting protects them
  // from it even though no per-list unsubscribe was ever recorded for it.
  const freshList = await makeList(`Fresh ${suffix}`);
  await post("/api/newsletter/subscribers", {
    email: addr,
    listIds: [freshList],
  });
  const reach = await audienceIds(orgId, [
    { listId: freshList, optin: "single" },
  ]);
  expect(reach).not.toContain(person.id);

  /*
   * Asking again is allowed, and it takes a click.
   *
   * This used to assert that the form alone lifted the blocklist. Nothing on that
   * form proves who is typing, so the strongest stop the product offers was
   * undoable by anybody who knew the address — and the consent log would then say
   * the person had asked to come back. The lift moved to the confirmation, which is
   * the one step that reaches the inbox.
   */
  const list2 = await makeList(`Rejoin ${suffix}`, "single", "public");
  await app.request("http://localhost/newsletter/subscribe", {
    method: "POST",
    body: new URLSearchParams({ email: addr, lists: list2 }),
  });
  const [stillStopped] = await db
    .select()
    .from(subscribers)
    .where(eq(subscribers.id, person.id));
  expect(
    stillStopped?.status,
    "the form lifted a blocklist with no proof of the address",
  ).toBe("blocklisted");

  // And the click does lift it.
  // The button, not the link: a GET there draws a page and writes nothing.
  const confirmed = await app.request(
    `http://localhost${confirmPath(person.token, [list2])}`,
    { method: "POST" },
  );
  expect(confirmed.status).toBe(200);
  const [afterConfirming] = await db
    .select()
    .from(subscribers)
    .where(eq(subscribers.id, person.id));
  expect(afterConfirming?.status).toBe("enabled");
});
