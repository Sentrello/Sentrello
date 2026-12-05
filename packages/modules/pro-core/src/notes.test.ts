import { afterAll, beforeAll, expect, test } from "bun:test";
import { join } from "node:path";
import { auth } from "@sentrello/auth";
import { signUpAsOwner } from "@sentrello/auth/testing";
import { db, eq, inArray, schema } from "@sentrello/db";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import {
  createModuleApp,
  registerForTest,
  type SentrelloModule,
  searchProviders,
} from "@sentrello/module-sdk";
import proCore from "./index";

/**
 * Notes, read across every record, and the formatting read with them.
 *
 * Written by Core's own note route, because that is where a note is written on
 * a real instance and a test that inserted the row itself would prove nothing
 * about the product. Nothing here writes a note any other way, which is the
 * design as much as the test: this module gave notes formatting without giving
 * them a second editor.
 */
const suffix = crypto.randomUUID().slice(0, 8);
const app = createModuleApp();

let headers: Headers;
let otherHeaders: Headers;
let orgId: string;
let otherOrgId: string;

const emails = {
  owner: `notes-${suffix}@example.test`,
  other: `notes-other-${suffix}@example.test`,
};

const req = (path: string, init?: RequestInit, who = headers) =>
  app.request(`http://localhost${path}`, { headers: who, ...init });
const post = (path: string, body: unknown, who = headers) =>
  req(path, { method: "POST", body: JSON.stringify(body) }, who);

async function contactWithNote(who: Headers, name: string, text: string) {
  const made = await post("/api/contacts", { name }, who);
  if (!made.ok) throw new Error(await made.text());
  const { contact } = (await made.json()) as { contact: { id: string } };
  const note = await post(
    "/api/notes",
    { entityType: "contact", entityId: contact.id, text },
    who,
  );
  if (!note.ok) throw new Error(await note.text());
  return contact;
}

beforeAll(async () => {
  await runModuleMigrations(
    `${import.meta.dir}/../drizzle`,
    "__drizzle_migrations_pro_core",
  );
  registerForTest(proCore, app);
  const core = join(import.meta.dir, "../../../..");
  const { default: crm } = (await import(
    join(core, "packages/modules-free/crm/src/index.ts")
  )) as { default: SentrelloModule };
  registerForTest(crm, app);

  const signUp = await signUpAsOwner({
    email: emails.owner,
    password: "correct-horse-battery-staple",
    name: "Owner",
  });
  const cookie = signUp.headers.get("set-cookie");
  if (!cookie) throw new Error("sign-up returned no session cookie");
  headers = new Headers({ cookie, "content-type": "application/json" });

  const org = await auth.api.createOrganization({
    body: { name: `Notes ${suffix}`, slug: `notes-${suffix}` },
    headers,
  });
  if (!org) throw new Error("could not create organization");
  orgId = org.id;
  await auth.api.setActiveOrganization({
    body: { organizationId: orgId },
    headers,
  });

  const otherSignUp = await signUpAsOwner({
    email: emails.other,
    password: "correct-horse-battery-staple",
    name: "Somebody else",
  });
  const otherCookie = otherSignUp.headers.get("set-cookie");
  if (!otherCookie) throw new Error("sign-up returned no session cookie");
  otherHeaders = new Headers({
    cookie: otherCookie,
    "content-type": "application/json",
  });
  const otherOrg = await auth.api.createOrganization({
    body: { name: `Notes other ${suffix}`, slug: `notes-other-${suffix}` },
    headers: otherHeaders,
  });
  if (!otherOrg) throw new Error("could not create organization");
  otherOrgId = otherOrg.id;
  await auth.api.setActiveOrganization({
    body: { organizationId: otherOrgId },
    headers: otherHeaders,
  });
});

afterAll(async () => {
  for (const org of [orgId, otherOrgId]) {
    await db
      .delete(schema.recordEvents)
      .where(eq(schema.recordEvents.organizationId, org));
    for (const table of [schema.notes, schema.contacts]) {
      await db.delete(table).where(eq(table.organizationId, org));
    }
    await db.delete(schema.member).where(eq(schema.member.organizationId, org));
    await db
      .delete(schema.organizations)
      .where(eq(schema.organizations.id, org));
  }
  const users = await db
    .select({ id: schema.user.id })
    .from(schema.user)
    .where(inArray(schema.user.email, [emails.owner, emails.other]));
  for (const u of users) {
    await db.delete(schema.session).where(eq(schema.session.userId, u.id));
    await db.delete(schema.account).where(eq(schema.account.userId, u.id));
    await db.delete(schema.user).where(eq(schema.user.id, u.id));
  }
});

interface Listed {
  notes: {
    id: string;
    entityName: string | null;
    opens: string | null;
    blocks: unknown[];
  }[];
  total: number;
}

test("a note written the way notes are written comes back formatted", async () => {
  await contactWithNote(
    headers,
    `Ruth ${suffix}`,
    "Rang **Ruth** about the boiler.\n\n- Quote sent\n- Deposit taken",
  );

  const listed = (await (
    await req(`/api/crm/notes?q=${encodeURIComponent("boiler")}`)
  ).json()) as Listed;

  expect(listed.total).toBe(1);
  expect(listed.notes[0]?.entityName).toBe(`Ruth ${suffix}`);
  expect(listed.notes[0]?.opens).toBe("contacts");
  expect(listed.notes[0]?.blocks).toEqual([
    {
      kind: "text",
      spans: [
        { text: "Rang " },
        { text: "Ruth", bold: true },
        { text: " about the boiler." },
      ],
    },
    {
      kind: "bullets",
      items: [[{ text: "Quote sent" }], [{ text: "Deposit taken" }]],
    },
  ]);
});

test("a note written before any of this reads exactly as it always did", async () => {
  const written = "Rang about the 2*3 discount on the boiler_model_number 44.";
  await contactWithNote(headers, `Ted ${suffix}`, written);

  // The stored column is untouched: no migration, no rewrite, no upgrade step.
  const stored = await db
    .select({ text: schema.notes.text })
    .from(schema.notes)
    .where(eq(schema.notes.organizationId, orgId));
  expect(stored.map((n) => n.text)).toContain(written);

  const listed = (await (
    await req(`/api/crm/notes?q=${encodeURIComponent("discount")}`)
  ).json()) as Listed;
  expect(listed.notes[0]?.blocks).toEqual([
    { kind: "text", spans: [{ text: written }] },
  ]);
});

test("one business's notes are never in another's list", async () => {
  await contactWithNote(
    otherHeaders,
    `Their contact ${suffix}`,
    "Rang about the boiler at the other place.",
  );

  const ours = (await (
    await req(`/api/crm/notes?q=${encodeURIComponent("boiler")}`)
  ).json()) as Listed;
  expect(ours.notes.some((n) => n.entityName?.startsWith("Their"))).toBe(false);

  const theirs = (await (
    await req(
      `/api/crm/notes?q=${encodeURIComponent("boiler")}`,
      undefined,
      otherHeaders,
    )
  ).json()) as Listed;
  expect(theirs.total).toBe(1);
  expect(theirs.notes[0]?.entityName).toBe(`Their contact ${suffix}`);
});

test("in the search box a note degrades to words, with no markers left in it", async () => {
  await contactWithNote(
    headers,
    `Marguerite ${suffix}`,
    "**Urgent** — see [the spec](https://example.test/spec) before the visit.",
  );

  const provider = searchProviders().find(
    (p) => p.moduleId === "pro-core" || p.moduleId === undefined,
  );
  expect(provider).toBeDefined();
  const hits = await provider?.find({
    organizationId: orgId,
    q: "spec",
    limit: 5,
  });
  const hit = hits?.find((h) => h.kind === "Note");

  expect(hit?.title).toBe(`Marguerite ${suffix}`);
  // The line under a search result is one line of Core's own chrome. Asterisks
  // and brackets leaking into it would be this feature making somebody else's
  // screen worse.
  expect(hit?.subtitle).toBe(
    "Urgent — see the spec (https://example.test/spec) before the visit.",
  );
  expect(hit?.opens.moduleId).toBe("contacts");

  // And it finds nothing at all in the other business's books.
  const none = await provider?.find({
    organizationId: otherOrgId,
    q: "spec",
    limit: 5,
  });
  expect(none?.length ?? 0).toBe(0);
});

test("notes written in the same instant are each on exactly one page", async () => {
  const contact = await contactWithNote(
    headers,
    `Paged ${suffix}`,
    "Pagenote 0 about the gutters.",
  );
  for (let n = 1; n < 12; n++) {
    const note = await post("/api/notes", {
      entityType: "contact",
      entityId: contact.id,
      text: `Pagenote ${n} about the gutters.`,
    });
    if (!note.ok) throw new Error(await note.text());
  }
  // An import, or one save that wrote several: every note at one timestamp.
  await db
    .update(schema.notes)
    .set({ createdAt: new Date("2026-10-01T09:00:00Z") })
    .where(eq(schema.notes.entityId, contact.id));

  for (const order of ["desc", "asc"]) {
    const seen: string[] = [];
    for (let page = 1; page <= 4; page++) {
      const listed = (await (
        await req(
          `/api/crm/notes?q=Pagenote&order=${order}&perPage=3&page=${page}`,
        )
      ).json()) as Listed;
      expect(listed.total).toBe(12);
      seen.push(...listed.notes.map((n) => n.id));
      // Somebody tidies a note they have just read. Its words change and
      // its timestamp does not, so it must stay where the list put it.
      for (const read of listed.notes) {
        await db
          .update(schema.notes)
          .set({ text: `Pagenote read ${read.id}` })
          .where(eq(schema.notes.id, read.id));
      }
    }
    expect(seen.length).toBe(12);
    expect(new Set(seen).size).toBe(12);
  }
});

test("a search for 50% finds the fifty per cent, not the five hundred", async () => {
  await contactWithNote(
    headers,
    `Percent ${suffix}`,
    "Agreed 50% deposit on the zinc roof.",
  );
  await contactWithNote(
    headers,
    `Litres ${suffix}`,
    "Ordered 500 litres of zinc primer.",
  );

  const listed = (await (
    await req(`/api/crm/notes?q=${encodeURIComponent("50%")}`)
  ).json()) as Listed;
  expect(listed.notes.map((n) => n.entityName)).toEqual([`Percent ${suffix}`]);

  // And the global search reads the term the same way.
  const provider = searchProviders().find(
    (p) => p.moduleId === "pro-core" || p.moduleId === undefined,
  );
  const hits = await provider?.find({
    organizationId: orgId,
    q: "50%",
    limit: 5,
  });
  expect(hits?.filter((h) => h.kind === "Note").map((h) => h.title)).toEqual([
    `Percent ${suffix}`,
  ]);
});
