import { afterAll, beforeAll, expect, test } from "bun:test";
import { auth } from "@sentrello/auth";
import { signUpAsOwner } from "@sentrello/auth/testing";
import { and, db, eq, inArray, schema } from "@sentrello/db";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import { registerForTest } from "@sentrello/module-sdk";
import proCore from "./index";
import { sweepMailboxes } from "./mailbox";
import { apps, connections, entries } from "./mailbox-schema";

/**
 * A mailbox connected, read, matched to a customer, and shown — against a
 * stand-in provider rather than a live account.
 *
 * The stand-in speaks the providers' own shapes and is reached by pointing
 * `SENTRELLO_MAILBOX_API_BASE` at it, so what runs here is the real adapter
 * doing its real parsing. A mock of our own interface would prove only that
 * our interface agrees with itself; the bug worth catching is a provider's
 * answer being a shape we read wrongly.
 *
 * The five things this has to hold, and each of them has a failure behind it
 * that is worse than the feature not existing:
 *
 *  - a message reaches the right customer's record;
 *  - a message that matches nobody is discarded, not filed against a guess;
 *  - the same message synced twice is one line, not two;
 *  - a revoked token is a broken connection somebody can see, not silence;
 *  - another business cannot read one word of any of it.
 *
 * And the one this feature is judged on: a colleague sees *that* mail was
 * exchanged and not what it said, until the owner of the mailbox says
 * otherwise.
 */

const suffix = crypto.randomUUID().slice(0, 8);
const ownerEmail = `mailbox-owner-${suffix}@example.test`;
const mateEmail = `mailbox-mate-${suffix}@example.test`;
const strangerEmail = `mailbox-stranger-${suffix}@example.test`;
const ownAddress = `owner-${suffix}@business.test`;
const contactAddress = `marguerite-${suffix}@example.test`;

const app = registerForTest(proCore);

let orgId: string;
let otherOrgId: string;
let ownerId: string;
let mateId: string;
let strangerId: string;
let headers: Headers;
let mateHeaders: Headers;
let strangerHeaders: Headers;
let contactId: string;
let connectionId: string;

/** What the stand-in provider will say when it is next asked. */
const stand = {
  refreshFails: false,
  messages: [] as Record<string, unknown>[],
  events: [] as Record<string, unknown>[],
  gmail: [] as Record<string, unknown>[],
  gevents: [] as Record<string, unknown>[],
};

const server = Bun.serve({
  port: 0,
  async fetch(req) {
    const path = new URL(req.url).pathname;

    // --- the OAuth servers, both of them ---
    if (path.endsWith("/oauth2/v2.0/token") || path === "/token") {
      const form = new URLSearchParams(await req.text());
      if (form.get("grant_type") === "refresh_token" && stand.refreshFails) {
        // Exactly what a provider says when consent has been withdrawn: a 400
        // with `invalid_grant`, not the 401 an expired token gets.
        return new Response(
          JSON.stringify({
            error: "invalid_grant",
            error_description: "Token has been expired or revoked.",
          }),
          { status: 400, headers: { "content-type": "application/json" } },
        );
      }
      return Response.json({
        access_token: `at-${crypto.randomUUID()}`,
        refresh_token: "rt-stand-in",
        expires_in: 3600,
      });
    }

    // --- Microsoft Graph ---
    if (path === "/v1.0/me") {
      return Response.json({ mail: ownAddress, displayName: "The Owner" });
    }
    if (path === "/v1.0/me/messages") {
      return Response.json({ value: stand.messages });
    }
    if (path === "/v1.0/me/calendarView") {
      return Response.json({ value: stand.events });
    }

    // --- Google ---
    if (path === "/gmail/v1/users/me/profile") {
      return Response.json({ emailAddress: ownAddress });
    }
    if (path === "/gmail/v1/users/me/messages") {
      return Response.json({
        messages: stand.gmail.map((m) => ({ id: m.id })),
      });
    }
    if (path.startsWith("/gmail/v1/users/me/messages/")) {
      const id = decodeURIComponent(path.split("/").pop() ?? "");
      return Response.json(stand.gmail.find((m) => m.id === id) ?? {});
    }
    if (path === "/calendar/v3/calendars/primary/events") {
      return Response.json({ items: stand.gevents });
    }

    return new Response("not found", { status: 404 });
  },
});

process.env.SENTRELLO_MAILBOX_API_BASE = `http://localhost:${server.port}`;

const json = async <T>(res: Response): Promise<T> => (await res.json()) as T;

const call = async (
  path: string,
  init: RequestInit & { as?: Headers } = {},
): Promise<Response> =>
  app.request(`http://localhost${path}`, {
    ...init,
    headers: init.as ?? headers,
  });

async function signUp(email: string, name: string) {
  const res = await signUpAsOwner({
    email,
    password: "correct-horse-battery-staple",
    name,
  });
  const cookie = res.headers.get("set-cookie");
  if (!cookie) throw new Error("sign-up returned no session cookie");
  return {
    id: res.response.user.id,
    headers: new Headers({ cookie, "content-type": "application/json" }),
  };
}

beforeAll(async () => {
  await runModuleMigrations(
    `${import.meta.dir}/../drizzle`,
    "__drizzle_migrations_pro_core",
  );

  const owner = await signUp(ownerEmail, "Owner");
  ownerId = owner.id;
  headers = owner.headers;

  const org = await auth.api.createOrganization({
    body: { name: `Mailbox ${suffix}`, slug: `mailbox-${suffix}` },
    headers,
  });
  if (!org) throw new Error("could not create organization");
  orgId = org.id;
  await auth.api.setActiveOrganization({
    body: { organizationId: orgId },
    headers,
  });

  // A colleague who can read the CRM: the person the privacy default is about.
  const mate = await signUp(mateEmail, "A Colleague");
  mateId = mate.id;
  mateHeaders = mate.headers;
  await db.insert(schema.member).values({
    id: crypto.randomUUID(),
    organizationId: orgId,
    userId: mateId,
    role: "admin",
    baseRole: "admin",
    createdAt: new Date(),
  });
  await auth.api.setActiveOrganization({
    body: { organizationId: orgId },
    headers: mateHeaders,
  });

  // Another business entirely, on the same instance.
  const stranger = await signUp(strangerEmail, "Another Business");
  strangerId = stranger.id;
  strangerHeaders = stranger.headers;
  const otherOrg = await auth.api.createOrganization({
    body: { name: `Other ${suffix}`, slug: `other-${suffix}` },
    headers: strangerHeaders,
  });
  if (!otherOrg) throw new Error("could not create the other organization");
  otherOrgId = otherOrg.id;
  await auth.api.setActiveOrganization({
    body: { organizationId: otherOrgId },
    headers: strangerHeaders,
  });

  const [contact] = await db
    .insert(schema.contacts)
    .values({
      organizationId: orgId,
      name: "Marguerite",
      email: contactAddress,
    })
    .returning();
  if (!contact) throw new Error("could not create the contact");
  contactId = contact.id;
}, 120_000);

afterAll(async () => {
  server.stop(true);
  /*
   * Emptied rather than set to undefined: assigning undefined to an
   * environment variable stores the *string* "undefined", which would point
   * every later suite in this process at a host that does not exist. Empty is
   * falsy, so the providers go back to their real addresses.
   */
  process.env.SENTRELLO_MAILBOX_API_BASE = "";

  await db.delete(entries).where(eq(entries.organizationId, orgId));
  await db.delete(connections).where(eq(connections.organizationId, orgId));
  await db
    .delete(apps)
    .where(inArray(apps.organizationId, [orgId, otherOrgId]));
  await db
    .delete(schema.contacts)
    .where(eq(schema.contacts.organizationId, orgId));
  await db
    .delete(schema.member)
    .where(inArray(schema.member.organizationId, [orgId, otherOrgId]));
  await db
    .delete(schema.organizations)
    .where(inArray(schema.organizations.id, [orgId, otherOrgId]));
  const users = [ownerId, mateId, strangerId];
  await db.delete(schema.session).where(inArray(schema.session.userId, users));
  await db.delete(schema.account).where(inArray(schema.account.userId, users));
  await db.delete(schema.user).where(inArray(schema.user.id, users));
});

/** A message from the customer, and one from somebody who is not a customer. */
function twoMessages() {
  stand.messages = [
    {
      id: "msg-1",
      conversationId: "thread-1",
      subject: "About the quote",
      receivedDateTime: "2026-09-10T09:00:00Z",
      from: { emailAddress: { address: contactAddress } },
      toRecipients: [{ emailAddress: { address: ownAddress } }],
    },
    {
      id: "msg-2",
      conversationId: "thread-2",
      subject: "Your delivery is on its way",
      receivedDateTime: "2026-09-10T10:00:00Z",
      from: { emailAddress: { address: `noreply-${suffix}@nobody.test` } },
      toRecipients: [{ emailAddress: { address: ownAddress } }],
    },
  ];
  stand.events = [
    {
      id: "evt-1",
      subject: "Site visit",
      start: { dateTime: "2026-09-12T13:00:00Z" },
      end: { dateTime: "2026-09-12T14:00:00Z" },
      organizer: { emailAddress: { address: ownAddress } },
      attendees: [{ emailAddress: { address: contactAddress } }],
    },
  ];
}

test("nothing connects until the business has registered an application", async () => {
  const refused = await call("/api/mailbox/connect/microsoft", {
    method: "POST",
    body: "{}",
  });
  expect(refused.status).toBe(409);
});

test("an application is registered, tested and switched on from the screen", async () => {
  const saved = await call("/api/mailbox/apps/microsoft/test", {
    method: "PUT",
    body: JSON.stringify({
      clientId: "client-abc",
      clientSecret: "shh-secret-value",
      tenant: "common",
      enabled: true,
    }),
  });
  expect(saved.status).toBe(200);

  const listed = await json<{
    apps: { provider: string; secretHint: string; enabled: boolean }[];
    redirectUris: Record<string, string>;
  }>(await call("/api/mailbox/apps"));

  const one = listed.apps.find((a) => a.provider === "microsoft");
  expect(one?.enabled).toBe(true);
  // The secret goes in and never comes back out; the last four is what a
  // screen gets, which is enough to recognise your own.
  expect(one?.secretHint).toBe("…alue");
  expect(JSON.stringify(listed)).not.toContain("shh-secret-value");
  expect(listed.redirectUris.microsoft).toContain(
    "/api/mailbox/callback/microsoft",
  );
});

test("a provider name every object inherits is not a provider", async () => {
  for (const name of ["constructor", "__proto__", "toString"]) {
    const saved = await call(`/api/mailbox/apps/${name}/test`, {
      method: "PUT",
      body: JSON.stringify({ clientId: "x", clientSecret: "y", enabled: true }),
    });
    expect(saved.status).toBe(404);
    const connect = await call(`/api/mailbox/connect/${name}`, {
      method: "POST",
      body: "{}",
    });
    expect(connect.status).toBe(404);
  }
});

test("connecting a mailbox authorises, names the address, and stays switched off", async () => {
  const started = await json<{ authorizeUrl: string }>(
    await call("/api/mailbox/connect/microsoft", {
      method: "POST",
      body: "{}",
    }),
  );
  const state = new URL(started.authorizeUrl).searchParams.get("state");
  expect(state).toBeTruthy();

  // A code that does not belong to this attempt is refused before anything is
  // exchanged for it.
  const wrong = await call(
    `/api/mailbox/callback/microsoft?code=abc&state=${"x".repeat(32)}`,
  );
  expect(wrong.status).toBe(400);

  const back = await call(
    `/api/mailbox/callback/microsoft?code=abc&state=${state}`,
  );
  expect(back.status).toBe(302);

  const listed = await json<{
    connections: {
      id: string;
      address: string;
      enabled: boolean;
      status: string;
      visibility: string;
    }[];
  }>(await call("/api/mailbox/connections"));

  const mine = listed.connections[0];
  if (!mine) throw new Error("no connection was made");
  connectionId = mine.id;
  expect(mine.address).toBe(ownAddress);
  expect(mine.status).toBe("ok");
  // Authorised and still reading nothing. Somebody has to look at the address
  // and press the button.
  expect(mine.enabled).toBe(false);
  // The conservative answer, without anybody choosing it.
  expect(mine.visibility).toBe("metadata");
  expect(JSON.stringify(listed)).not.toContain("rt-stand-in");
});

/**
 * The address a provider sends the authorisation code to is this instance's
 * own, never the one the request arrived on.
 *
 * The Host header is the caller's to choose. Built from it, the code that
 * opens somebody's mailbox went to whatever site the caller named.
 */
test("the way back from a provider is the configured address, whatever Host was sent", async () => {
  const previous = process.env.SENTRELLO_BASE_URL;
  const fromElsewhere = (path: string, init: RequestInit = {}) => {
    const h = new Headers(headers);
    h.set("host", "evil.example");
    return app.request(`http://evil.example${path}`, { ...init, headers: h });
  };
  const sentBack = async () => {
    const started = await json<{ authorizeUrl: string }>(
      await fromElsewhere("/api/mailbox/connect/microsoft", {
        method: "POST",
        body: "{}",
      }),
    );
    return new URL(started.authorizeUrl).searchParams.get("redirect_uri");
  };

  try {
    process.env.SENTRELLO_BASE_URL = "https://books.example";
    expect(await sentBack()).toBe(
      "https://books.example/api/mailbox/callback/microsoft",
    );
    const listed = await json<{ redirectUris: Record<string, string> }>(
      await fromElsewhere("/api/mailbox/apps"),
    );
    expect(listed.redirectUris.google).toBe(
      "https://books.example/api/mailbox/callback/google",
    );

    // Unset is not a reason to trust the caller either.
    Reflect.deleteProperty(process.env, "SENTRELLO_BASE_URL");
    const unset = await sentBack();
    expect(unset).not.toContain("evil.example");
    expect(unset).toBe("http://localhost:3000/api/mailbox/callback/microsoft");
  } finally {
    if (previous === undefined) {
      Reflect.deleteProperty(process.env, "SENTRELLO_BASE_URL");
    } else process.env.SENTRELLO_BASE_URL = previous;
  }
});

test("the test button reads what a sync would read and writes nothing", async () => {
  twoMessages();
  const dry = await json<{
    ok: boolean;
    stored: number;
    skipped: number;
    address: string;
  }>(
    await call(`/api/mailbox/connections/${connectionId}/test`, {
      method: "POST",
      body: "{}",
    }),
  );

  expect(dry.ok).toBe(true);
  expect(dry.address).toBe(ownAddress);
  // The message and the meeting with the customer in it; the delivery notice
  // from a stranger is not among them.
  expect(dry.stored).toBe(2);
  expect(dry.skipped).toBe(1);

  const written = await db
    .select()
    .from(entries)
    .where(eq(entries.organizationId, orgId));
  expect(written).toEqual([]);
});

test("a sync files the message on the right contact, and discards the rest", async () => {
  await call(`/api/mailbox/connections/${connectionId}`, {
    method: "PATCH",
    body: JSON.stringify({ enabled: true }),
  });
  const result = await json<{ stored: number; skipped: number }>(
    await call(`/api/mailbox/connections/${connectionId}/sync`, {
      method: "POST",
      body: "{}",
    }),
  );
  expect(result.skipped).toBe(1);

  const shown = await json<{
    entries: {
      kind: string;
      subject: string | null;
      direction: string | null;
      mine: boolean;
      openUrl: string | null;
    }[];
  }>(await call(`/api/mailbox/contacts/${contactId}`));

  expect(shown.entries.map((e) => e.kind).sort()).toEqual(["email", "meeting"]);
  const email = shown.entries.find((e) => e.kind === "email");
  expect(email?.subject).toBe("About the quote");
  expect(email?.direction).toBe("in");
  // The message itself is never copied here; the link opens it where it lives.
  expect(email?.openUrl).toContain("outlook.office.com");

  // The stranger's message matched nobody and is nowhere — not filed against a
  // guess, and not stored "just in case".
  const all = await db
    .select()
    .from(entries)
    .where(eq(entries.organizationId, orgId));
  expect(all).toHaveLength(2);
  expect(JSON.stringify(all)).not.toContain("Your delivery is on its way");
});

test("the same message synced twice is one line", async () => {
  const again = await call(`/api/mailbox/connections/${connectionId}/sync`, {
    method: "POST",
    body: "{}",
  });
  expect(again.status).toBe(200);

  const all = await db
    .select()
    .from(entries)
    .where(eq(entries.organizationId, orgId));
  expect(all).toHaveLength(2);
});

test("a colleague sees that mail was exchanged, and not what it said", async () => {
  const seen = await json<{
    entries: { subject: string | null; withheld: boolean; by: string | null }[];
  }>(await call(`/api/mailbox/contacts/${contactId}`, { as: mateHeaders }));

  expect(seen.entries).toHaveLength(2);
  for (const entry of seen.entries) {
    expect(entry.withheld).toBe(true);
    expect(entry.subject).toBeNull();
    expect(entry.by).toBe("Owner");
  }
  expect(JSON.stringify(seen)).not.toContain("About the quote");
});

test("sharing subject lines is the owner's deliberate choice", async () => {
  const shared = await call(`/api/mailbox/connections/${connectionId}`, {
    method: "PATCH",
    body: JSON.stringify({ visibility: "subject" }),
  });
  expect(shared.status).toBe(200);

  const seen = await json<{
    entries: { subject: string | null; withheld: boolean }[];
  }>(await call(`/api/mailbox/contacts/${contactId}`, { as: mateHeaders }));
  expect(seen.entries.some((e) => e.subject === "About the quote")).toBe(true);

  // Put it back, so the rest of the file reasons about the default.
  await call(`/api/mailbox/connections/${connectionId}`, {
    method: "PATCH",
    body: JSON.stringify({ visibility: "metadata" }),
  });
});

/**
 * What the provider and the sync write, refused by name.
 *
 * The address, the name and the sync's own state were answered 200 by the
 * edit and left as they were, as were a test's results and a secret's last
 * four on the application. The setting sent beside one does not go through.
 */
test("a mailbox's provider-given and sync-given fields are refused by name", async () => {
  for (const [field, value] of [
    ["address", "someone@else.test"],
    ["label", "Somebody Else"],
    ["status", "ok"],
    ["lastSyncedAt", "2026-01-01T00:00:00Z"],
  ] as const) {
    const res = await call(`/api/mailbox/connections/${connectionId}`, {
      method: "PATCH",
      body: JSON.stringify({ visibility: "subject", [field]: value }),
    });
    expect([field, res.status]).toEqual([field, 400]);
    expect((await json<{ error: string }>(res)).error).toContain(field);
  }
  const [still] = await db
    .select({ visibility: connections.visibility })
    .from(connections)
    .where(eq(connections.id, connectionId));
  expect(still?.visibility).toBe("metadata");

  for (const field of ["secretHint", "lastTestOk"]) {
    const res = await call("/api/mailbox/apps/microsoft/test", {
      method: "PUT",
      body: JSON.stringify({
        clientId: "client-abc",
        tenant: "common",
        enabled: true,
        [field]: field === "lastTestOk" ? true : "…1234",
      }),
    });
    expect([field, res.status]).toEqual([field, 400]);
  }
});

test("the conversation reaches the contact's own timeline", async () => {
  const timeline = await json<{
    timeline: { kind: string; summary: string | null }[];
  }>(await call(`/api/contacts/${contactId}/timeline`));

  expect(
    timeline.timeline.some(
      (row) => row.kind === "email" && row.summary === "About the quote",
    ),
  ).toBe(true);
  expect(timeline.timeline.some((row) => row.kind === "meeting")).toBe(true);
});

test("another business cannot read one word of it", async () => {
  // A real contact id, from a real organization, asked for by somebody in a
  // different one. The answer is the same as for an id that does not exist.
  const refused = await call(`/api/mailbox/contacts/${contactId}`, {
    as: strangerHeaders,
  });
  expect(refused.status).toBe(404);

  const theirs = await json<{ contacts: unknown[] }>(
    await call("/api/mailbox/recent", { as: strangerHeaders }),
  );
  expect(theirs.contacts).toEqual([]);

  // And they cannot reach the connection itself, by its own id.
  const notTheirs = await call(`/api/mailbox/connections/${connectionId}`, {
    method: "PATCH",
    body: JSON.stringify({ enabled: false }),
    as: strangerHeaders,
  });
  expect(notTheirs.status).toBe(404);
});

test("a revoked token becomes a broken connection somebody can see", async () => {
  stand.refreshFails = true;
  // The access token has run out, so the next sync has to refresh — which is
  // the moment a withdrawn consent actually surfaces.
  await db
    .update(connections)
    .set({ expiresAt: new Date(Date.now() - 60_000) })
    .where(eq(connections.id, connectionId));

  const failed = await call(`/api/mailbox/connections/${connectionId}/sync`, {
    method: "POST",
    body: "{}",
  });
  expect(failed.status).toBe(502);

  const listed = await json<{
    connections: { status: string; lastError: string | null }[];
  }>(await call("/api/mailbox/connections"));
  const mine = listed.connections[0];
  expect(mine?.status).toBe("broken");
  // In words the person whose mailbox it is can act on, not a status code.
  expect(mine?.lastError).toContain("Reconnect");

  stand.refreshFails = false;
});

test("the Google adapter reads a Gmail answer into the same shape", async () => {
  stand.gmail = [
    {
      id: "g-1",
      threadId: "g-thread-1",
      internalDate: String(Date.parse("2026-09-11T08:00:00Z")),
      payload: {
        headers: [
          { name: "From", value: `Marguerite <${contactAddress}>` },
          { name: "To", value: `Owner <${ownAddress}>` },
          { name: "Subject", value: "Sent from the other one" },
        ],
      },
    },
  ];

  await call("/api/mailbox/apps/google/live", {
    method: "PUT",
    body: JSON.stringify({
      clientId: "google-client",
      clientSecret: "google-secret-1234",
      enabled: true,
    }),
  });
  const started = await json<{ authorizeUrl: string }>(
    await call("/api/mailbox/connect/google", { method: "POST", body: "{}" }),
  );
  const state = new URL(started.authorizeUrl).searchParams.get("state");
  await call(`/api/mailbox/callback/google?code=abc&state=${state}`);

  const [google] = await db
    .select()
    .from(connections)
    .where(eq(connections.provider, "google"));
  if (!google) throw new Error("the Google mailbox did not connect");

  const dry = await json<{ ok: boolean; stored: number }>(
    await call(`/api/mailbox/connections/${google.id}/test`, {
      method: "POST",
      body: "{}",
    }),
  );
  expect(dry.ok).toBe(true);
  expect(dry.stored).toBe(1);
});

/**
 * The meeting the customer called.
 *
 * Every event above is one the mailbox's owner organised, with the customer
 * among the attendees — so the organiser field was never the thing that had to
 * match anybody. A customer sending the invite is at least as common, and then
 * their address arrives in `organizer` with nobody a CRM knows in `attendees`.
 * Read wrongly, that meeting matches nobody, is counted as discarded, and
 * never reaches the record it is about: the sync looks like it is working and
 * half the calendar silently is not.
 */
test("a meeting the customer organised reaches them, on both adapters", async () => {
  stand.messages = [];
  stand.events = [
    {
      id: "evt-theirs",
      subject: "They called the meeting",
      start: { dateTime: "2026-09-14T10:00:00Z" },
      end: { dateTime: "2026-09-14T11:00:00Z" },
      organizer: { emailAddress: { address: contactAddress } },
      attendees: [{ emailAddress: { address: ownAddress } }],
    },
  ];

  const swept = await json<{ stored: number; skipped: number }>(
    await call(`/api/mailbox/connections/${connectionId}/sync`, {
      method: "POST",
      body: "{}",
    }),
  );
  expect(swept.skipped).toBe(0);

  const [filed] = await db
    .select()
    .from(entries)
    .where(
      and(
        eq(entries.organizationId, orgId),
        eq(entries.externalId, "evt-theirs"),
      ),
    );
  expect(filed?.contactId).toBe(contactId);
  // The address it is filed under is theirs, not the first letter of it.
  expect(filed?.address).toBe(contactAddress);

  // The same shape through Google's own fields, which read the organiser the
  // same way and would have been wrong in the same place.
  stand.gmail = [];
  stand.gevents = [
    {
      id: "gevt-theirs",
      summary: "They called this one too",
      start: { dateTime: "2026-09-15T10:00:00Z" },
      end: { dateTime: "2026-09-15T11:00:00Z" },
      organizer: { email: contactAddress },
      attendees: [{ email: ownAddress }],
    },
  ];
  const [google] = await db
    .select()
    .from(connections)
    .where(eq(connections.provider, "google"));
  if (!google) throw new Error("the Google mailbox did not connect");
  const dry = await json<{ stored: number; skipped: number }>(
    await call(`/api/mailbox/connections/${google.id}/test`, {
      method: "POST",
      body: "{}",
    }),
  );
  expect(dry.skipped).toBe(0);
  expect(dry.stored).toBe(1);
});

/**
 * A contact's other addresses count too.
 *
 * A contact has one `email` and a list of the others — work and personal, and
 * the address a folded-in duplicate was known by, since merging two contacts
 * keeps one address and puts the rest in that list. Matching on the primary
 * alone dropped mail to any of the others in silence: counted as skipped,
 * which on the screen is indistinguishable from mail to somebody who is not a
 * customer at all. The commonest way to meet it is to merge two contacts and
 * watch a live conversation stop appearing.
 */
test("mail to a contact's other address is filed against them, not discarded", async () => {
  const other = `dave-work-${suffix}@example.test`;
  const [dave] = await db
    .insert(schema.contacts)
    .values({
      organizationId: orgId,
      name: "Dave",
      email: `dave-${suffix}@example.test`,
      emails: [{ label: "Work", value: other }],
    })
    .returning();
  if (!dave) throw new Error("could not create the second contact");

  stand.messages = [
    {
      id: "msg-other-address",
      conversationId: "thread-other",
      subject: "From the work one",
      receivedDateTime: "2026-09-16T09:00:00Z",
      from: { emailAddress: { address: other } },
      toRecipients: [{ emailAddress: { address: ownAddress } }],
    },
  ];
  stand.events = [];

  const swept = await json<{ stored: number; skipped: number }>(
    await call(`/api/mailbox/connections/${connectionId}/sync`, {
      method: "POST",
      body: "{}",
    }),
  );
  expect(swept.skipped).toBe(0);

  const [filed] = await db
    .select()
    .from(entries)
    .where(
      and(
        eq(entries.organizationId, orgId),
        eq(entries.externalId, "msg-other-address"),
      ),
    );
  expect(filed?.contactId).toBe(dave.id);
  expect(filed?.address).toBe(other);
});

/**
 * The sweep asks the database only for the contacts holding one of the
 * window's addresses, rather than reading every contact. The stored address
 * is still read the way it always was: a capitalised primary, and another
 * address kept as "Name <address>" with stray space, both still match.
 */
test("an address stored with capitals or a display name still matches", async () => {
  const primary = `Erin-${suffix}@Example.TEST`;
  const kept = `erin-home-${suffix}@example.test`;
  const [erin] = await db
    .insert(schema.contacts)
    .values({
      organizationId: orgId,
      name: "Erin",
      email: primary,
      emails: [{ label: "Home", value: `  Erin H <${kept.toUpperCase()}> ` }],
    })
    .returning();
  if (!erin) throw new Error("could not create the contact");

  stand.messages = [
    {
      id: "msg-capital-primary",
      conversationId: "thread-capital",
      subject: "Primary",
      receivedDateTime: "2026-09-16T10:00:00Z",
      from: { emailAddress: { address: primary.toLowerCase() } },
      toRecipients: [{ emailAddress: { address: ownAddress } }],
    },
    {
      id: "msg-display-name",
      conversationId: "thread-capital",
      subject: "Home",
      receivedDateTime: "2026-09-16T11:00:00Z",
      from: { emailAddress: { address: kept } },
      toRecipients: [{ emailAddress: { address: ownAddress } }],
    },
  ];
  stand.events = [];

  const swept = await json<{ stored: number; skipped: number }>(
    await call(`/api/mailbox/connections/${connectionId}/sync`, {
      method: "POST",
      body: "{}",
    }),
  );
  expect(swept.skipped).toBe(0);
  const filed = await db
    .select({ contactId: entries.contactId })
    .from(entries)
    .where(
      and(
        eq(entries.organizationId, orgId),
        inArray(entries.externalId, [
          "msg-capital-primary",
          "msg-display-name",
        ]),
      ),
    );
  expect(filed.map((row) => row.contactId)).toEqual([erin.id, erin.id]);
});

/**
 * Reading the business's correspondence is not the same as deciding where it
 * comes from.
 *
 * Every route in this file was `crm: ["read"]`, connecting and disconnecting
 * included. The seeded read-only policy — described on its own screen as
 * "Sees everything across the business, and changes little" — could therefore
 * disconnect the mail the CRM runs on, and the person who noticed would be
 * looking at a CRM that had quietly stopped syncing, which this file's own
 * opening comment calls indistinguishable from a CRM with nothing to sync.
 */
test("somebody who may only read the CRM cannot disconnect its mailbox", async () => {
  const reader = await signUp(
    `mailbox-reader-${suffix}@example.test`,
    "A Reader",
  );
  await db.insert(schema.member).values({
    id: crypto.randomUUID(),
    organizationId: orgId,
    userId: reader.id,
    // The shape of the seeded read-only policy: the whole business, no writes.
    role: "looker",
    baseRole: "looker",
    createdAt: new Date(),
  });
  await auth.api.setActiveOrganization({
    body: { organizationId: orgId },
    headers: reader.headers,
  });
  // A name Better Auth has not compiled, so the stored row is the whole
  // definition and there is no floor under it to widen the grant.
  await db.insert(schema.organizationRole).values({
    id: crypto.randomUUID(),
    organizationId: orgId,
    role: "looker",
    permission: JSON.stringify({ crm: ["read"] }),
    createdAt: new Date(),
  });

  // Reading is still theirs — this is a narrowing, not a lockout.
  expect(
    (await call("/api/mailbox/connections", { as: reader.headers })).status,
  ).toBe(200);

  // Everything that changes where the mail comes from is not.
  for (const [method, path] of [
    ["POST", "/api/mailbox/connect/imap"],
    ["DELETE", "/api/mailbox/connections/anything"],
    ["PATCH", "/api/mailbox/connections/anything"],
    ["POST", "/api/mailbox/connections/anything/sync"],
    ["POST", "/api/mailbox/connections/anything/test"],
  ] as const) {
    const res = await call(path, {
      method,
      as: reader.headers,
      body: JSON.stringify({}),
    });
    expect(`${method} ${path}: ${res.status}`).toBe(`${method} ${path}: 403`);
  }
});

test("somebody who has left the business has their mailbox left alone", async () => {
  const [mine] = await db
    .select()
    .from(connections)
    .where(eq(connections.id, connectionId));
  if (!mine) throw new Error("no connection");
  // The same inbox, held by somebody who is not a member here.
  const { id: _id, ...rest } = mine;
  const [left] = await db
    .insert(connections)
    .values({ ...rest, userId: strangerId, lastSyncedAt: null, enabled: true })
    .returning({ id: connections.id });
  try {
    await sweepMailboxes();
    const [after] = await db
      .select({ at: connections.lastSyncedAt })
      .from(connections)
      .where(eq(connections.id, left?.id ?? ""));
    expect(after?.at).toBeNull();
    const [ours] = await db
      .select({ at: connections.lastSyncedAt })
      .from(connections)
      .where(eq(connections.id, connectionId));
    expect(ours?.at).not.toBeNull();
  } finally {
    await db.delete(connections).where(eq(connections.id, left?.id ?? ""));
  }
});

/**
 * The people on the Conversations screen are people, not the newest mail.
 *
 * The route read the newest two hundred entries and kept the contacts among
 * them, so one busy correspondent with two hundred messages this week was the
 * only person the screen offered, and everybody else was unreachable from it.
 */
test("one busy correspondent does not crowd everybody else off the list", async () => {
  if (!connectionId) throw new Error("no connection from the tests above");
  const [quiet] = await db
    .insert(schema.contacts)
    .values({ organizationId: orgId, name: `Quiet ${suffix}` })
    .returning();
  if (!quiet) throw new Error("no contact");
  const base = {
    organizationId: orgId,
    connectionId,
    userId: ownerId,
    kind: "email",
  };
  await db.insert(entries).values({
    ...base,
    contactId: quiet.id,
    externalId: `quiet-${suffix}`,
    occurredAt: new Date(Date.now() - 365 * 86_400_000),
  });
  await db.insert(entries).values(
    Array.from({ length: 200 }, (_, i) => ({
      ...base,
      contactId,
      externalId: `busy-${suffix}-${i}`,
      occurredAt: new Date(),
    })),
  );

  const res = await call("/api/mailbox/recent");
  const { contacts } = await json<{ contacts: { id: string }[] }>(res);
  expect(contacts.map((c) => c.id)).toContain(quiet.id);
});

/**
 * A `state` is good for one return from the provider, not one success.
 *
 * It was cleared only when a code was exchanged, so a cancelled attempt left
 * it standing: the same state, carried back later with a code from anywhere,
 * was still accepted and connected whatever mailbox that code belonged to.
 */
test("an authorisation state is spent by its first return, even a cancelled one", async () => {
  const started = await json<{ authorizeUrl: string }>(
    await call("/api/mailbox/connect/microsoft", {
      method: "POST",
      body: "{}",
    }),
  );
  const state = new URL(started.authorizeUrl).searchParams.get("state");
  expect(state).toBeTruthy();

  // The person pressed Cancel at the provider.
  const cancelled = await call(
    `/api/mailbox/callback/microsoft?error=access_denied&state=${state}`,
  );
  expect(cancelled.status).toBe(302);

  const replayed = await call(
    `/api/mailbox/callback/microsoft?code=abc&state=${state}`,
  );
  expect(replayed.status).toBe(400);
});
