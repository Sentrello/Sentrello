import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { auth } from "@sentrello/auth";
import { signUpAsOwner } from "@sentrello/auth/testing";
import { db, eq, schema } from "@sentrello/db";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import { registerForTest } from "@sentrello/module-sdk";
import { sendExpiryNotices } from "./expiry-notices";
import documents from "./index";
import { documents as docs } from "./schema";

/**
 * The shouting the module never did.
 *
 * It has held an expiry date since it was written and the screen has drawn it
 * in red, and the published line says it "starts shouting a month before it
 * expires". It registered no notification of any kind, so the warning reached
 * the people who opened the app and scrolled to the right folder — which is
 * nobody, because the point of the feature is the certificate you have
 * forgotten about.
 */
const suffix = crypto.randomUUID().slice(0, 8);
registerForTest(documents);

let orgId: string;
let ownerId: string;
const sent: { to: string; subject: string }[] = [];
const hostWas = process.env.SMTP_HOST;
const resendWas = process.env.RESEND_API_KEY;
const fromWas = process.env.EMAIL_FROM;
const realFetch = globalThis.fetch;

beforeAll(async () => {
  await runModuleMigrations(
    `${import.meta.dir}/../drizzle`,
    "__drizzle_migrations_documents",
  );

  const signUp = await signUpAsOwner({
    email: `expiry-${suffix}@example.test`,
    password: "correct-horse-battery-staple",
    name: "Owner",
  });
  const set = signUp.headers.get("set-cookie");
  if (!set) throw new Error("sign-up returned no session cookie");
  const headers = new Headers({
    cookie: set,
    "content-type": "application/json",
  });

  const org = await auth.api.createOrganization({
    body: { name: `Expiry ${suffix}`, slug: `expiry-${suffix}` },
    headers,
  });
  if (!org) throw new Error("could not create organization");
  orgId = org.id;
  await auth.api.setActiveOrganization({
    body: { organizationId: orgId },
    headers,
  });

  const [owner] = await db
    .select({ id: schema.user.id })
    .from(schema.user)
    .where(eq(schema.user.email, `expiry-${suffix}@example.test`))
    .limit(1);
  ownerId = owner?.id ?? "";
});

/*
 * Put back after every test, not only at the end of the file.
 *
 * Bun runs test files in parallel in one process, so a stubbed `fetch` and a
 * mail key left set for the length of this file are a stubbed `fetch` and a
 * mail key for every other file running beside it — and a test elsewhere
 * would be told its message was delivered by a stub that belongs to this one.
 */
afterEach(() => {
  globalThis.fetch = realFetch;
  if (resendWas === undefined) {
    Reflect.deleteProperty(process.env, "RESEND_API_KEY");
  } else process.env.RESEND_API_KEY = resendWas;
  if (fromWas === undefined) Reflect.deleteProperty(process.env, "EMAIL_FROM");
  else process.env.EMAIL_FROM = fromWas;
});

afterAll(async () => {
  const tidy = async (run: () => Promise<unknown>) => {
    await run().catch(() => {});
  };
  await tidy(() => db.delete(docs).where(eq(docs.organizationId, orgId)));
  await tidy(() =>
    db.delete(schema.member).where(eq(schema.member.organizationId, orgId)),
  );
  await tidy(() =>
    db.delete(schema.organizations).where(eq(schema.organizations.id, orgId)),
  );

  globalThis.fetch = realFetch;
  if (hostWas === undefined) Reflect.deleteProperty(process.env, "SMTP_HOST");
  else process.env.SMTP_HOST = hostWas;
  if (resendWas === undefined) {
    Reflect.deleteProperty(process.env, "RESEND_API_KEY");
  } else process.env.RESEND_API_KEY = resendWas;
  if (fromWas === undefined) Reflect.deleteProperty(process.env, "EMAIL_FROM");
  else process.env.EMAIL_FROM = fromWas;
});

/**
 * A mail provider that records rather than sends.
 *
 * The API-key adapter rather than the SMTP one, because that one posts over
 * `fetch` and can be intercepted here. The point is to prove the job asks for
 * a message, not to prove somebody's mail server works — and an SMTP adapter
 * pointed at an invented host really does try to resolve it.
 */
function catchMail() {
  Reflect.deleteProperty(process.env, "SMTP_HOST");
  process.env.RESEND_API_KEY = "re_test_not_a_real_key";
  process.env.EMAIL_FROM = "Sentrello <tests@example.test>";
  sent.length = 0;
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    if (URL.parse(String(url))?.hostname === "api.resend.com") {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        to?: string;
        subject?: string;
      };
      sent.push({ to: body.to ?? "", subject: body.subject ?? "" });
      return new Response(JSON.stringify({ id: "test" }), { status: 200 });
    }
    return realFetch(url as string, init);
  }) as unknown as typeof fetch;
}

async function document(name: string, expiresOn: Date, notifiedAt?: Date) {
  const [row] = await db
    .insert(docs)
    .values({
      organizationId: orgId,
      name,
      expiresOn,
      expiryNotifiedAt: notifiedAt ?? null,
      uploadedBy: ownerId,
      fileKey: `test/${crypto.randomUUID()}`,
    })
    .returning();
  if (!row) throw new Error("could not create the document");
  return row;
}

test("with no mail provider the job says so rather than failing quietly", async () => {
  Reflect.deleteProperty(process.env, "SMTP_HOST");
  Reflect.deleteProperty(process.env, "RESEND_API_KEY");
  const out = await sendExpiryNotices();
  expect(out.skipped).toBe("no email provider");
});

test("a certificate inside the window is mentioned, and then left alone", async () => {
  catchMail();
  const now = new Date("2026-06-01T09:00:00Z");

  const soon = await document("Public liability", new Date("2026-06-20"));
  const far = await document("Lease", new Date("2027-06-20"));

  const first = await sendExpiryNotices(now);
  expect(first.documents).toBe(1);

  const [marked] = await db.select().from(docs).where(eq(docs.id, soon.id));
  expect(marked?.expiryNotifiedAt).toBeTruthy();
  const [untouched] = await db.select().from(docs).where(eq(docs.id, far.id));
  expect(untouched?.expiryNotifiedAt).toBeNull();

  /*
   * And not again tomorrow. Thirty daily emails about one certificate is how
   * somebody learns to filter mail from their own software, and then misses
   * the one that mattered.
   */
  const tomorrow = new Date("2026-06-02T09:00:00Z");
  expect((await sendExpiryNotices(tomorrow)).documents).toBe(0);

  // A week later it is worth saying again, because it is closer.
  const nextWeek = new Date("2026-06-09T09:00:00Z");
  expect((await sendExpiryNotices(nextWeek)).documents).toBe(1);

  await db.delete(docs).where(eq(docs.id, soon.id));
  await db.delete(docs).where(eq(docs.id, far.id));
});

test("one already expired is mentioned too, and named as expired", async () => {
  catchMail();
  const now = new Date("2026-06-01T09:00:00Z");
  const lapsed = await document("Employers liability", new Date("2026-05-01"));

  const out = await sendExpiryNotices(now);
  expect(out.documents).toBe(1);
  expect(out.businesses).toBe(1);

  // Named as expired rather than as expiring, because the two want different
  // reactions and a digest that blurs them is a digest nobody acts on.
  expect(sent).toHaveLength(1);
  expect(sent[0]?.subject).toContain("expired");
  expect(sent[0]?.to).toContain(`expiry-${suffix}@example.test`);

  await db.delete(docs).where(eq(docs.id, lapsed.id));
});

test("one expiring today is expiring, not expired", async () => {
  /*
   * A certificate is good for the whole of the day it names.
   *
   * `expiresOn < now` called it expired from one second past midnight — and
   * from the evening before on a host west of Greenwich, which is every
   * American one. This mail is what a business acts on: told their insurance
   * has expired while it is still good, somebody rings a broker, and the next
   * digest gets less attention than this one.
   */
  catchMail();
  const today = await document(
    "Public liability",
    new Date("2026-06-01T00:00:00Z"),
  );

  const out = await sendExpiryNotices(new Date("2026-06-01T15:00:00Z"));
  expect(out.documents).toBe(1);
  expect(sent).toHaveLength(1);
  // The subject is the half a business reads in a list of mail, and it is the
  // half that was wrong: "expired" where it should say "expiring soon".
  expect(sent[0]?.subject).toContain("expiring soon");
  expect(sent[0]?.subject).not.toContain("expired");

  await db.delete(docs).where(eq(docs.id, today.id));
});

test("a document in the trash is not shouted about", async () => {
  catchMail();
  const now = new Date("2026-06-01T09:00:00Z");
  const binned = await document("Old certificate", new Date("2026-06-10"));
  await db
    .update(docs)
    .set({ deletedAt: new Date("2026-05-20") })
    .where(eq(docs.id, binned.id));

  expect((await sendExpiryNotices(now)).documents).toBe(0);

  await db.delete(docs).where(eq(docs.id, binned.id));
});

/**
 * Early in the morning where the business is.
 *
 * The schedule said `20 7 * * *` and the comment beside it said "early" — twenty
 * past seven **UTC**, which is twenty past one in the morning in Denver. A digest
 * a business is meant to act on arrived in the night and was at the bottom of an
 * inbox by the time anybody read it, which is how a message about an insurance
 * certificate about to lapse gets missed.
 *
 * A floor rather than an exact hour, and nothing is marked told on the way past:
 * whether a document is due to be mentioned is decided from when it was last
 * mentioned, so the first hour at or after seven sends one digest and every later
 * hour finds nothing due.
 */
test("nothing is sent before the morning where the business is", async () => {
  catchMail();
  await db
    .update(schema.organizations)
    .set({ timezone: "America/Denver" })
    .where(eq(schema.organizations.id, orgId));
  const soon = await document("Employers liability", new Date("2026-06-10"));

  try {
    // 09:00 UTC is three in the morning in Denver — past the old 07:20 UTC, and
    // the middle of the night where this business is.
    expect(
      (await sendExpiryNotices(new Date("2026-06-01T09:00:00Z"))).documents,
    ).toBe(0);
    expect(sent).toHaveLength(0);

    // 15:00 UTC is nine in Denver.
    expect(
      (await sendExpiryNotices(new Date("2026-06-01T15:00:00Z"))).documents,
    ).toBe(1);
    expect(sent).toHaveLength(1);

    // And nothing again an hour later, because it has been told.
    expect(
      (await sendExpiryNotices(new Date("2026-06-01T16:00:00Z"))).documents,
    ).toBe(0);
  } finally {
    await db
      .update(schema.organizations)
      .set({ timezone: null })
      .where(eq(schema.organizations.id, orgId));
    await db.delete(docs).where(eq(docs.id, soon.id));
  }
});

test("thirty days are counted in the business's own days", async () => {
  /*
   * The window ended thirty days from the moment the job ran, so for a
   * business east of Greenwich a certificate exactly thirty days out was left
   * out of the digest while the Storage list already showed it as expiring.
   */
  catchMail();
  await db
    .update(schema.organizations)
    .set({ timezone: "Asia/Tokyo" })
    .where(eq(schema.organizations.id, orgId));
  // Seven in the morning on 2 June in Tokyo; thirty days on is 2 July.
  const edge = await document("Vehicle insurance", new Date("2026-07-02"));
  const past = await document("Fire certificate", new Date("2026-07-03"));

  try {
    const out = await sendExpiryNotices(new Date("2026-06-01T22:00:00Z"));
    expect(out.documents).toBe(1);
  } finally {
    await db
      .update(schema.organizations)
      .set({ timezone: null })
      .where(eq(schema.organizations.id, orgId));
    await db.delete(docs).where(eq(docs.id, edge.id));
    await db.delete(docs).where(eq(docs.id, past.id));
  }
});

test("each person gets their own digest, never a list of the others", async () => {
  catchMail();
  const second = await signUpAsOwner({
    email: `expiry-admin-${suffix}@example.test`,
    password: "correct-horse-battery-staple",
    name: "Second admin",
  });
  if (!second.headers.get("set-cookie")) throw new Error("no second user");
  const [admin] = await db
    .select({ id: schema.user.id })
    .from(schema.user)
    .where(eq(schema.user.email, `expiry-admin-${suffix}@example.test`))
    .limit(1);
  if (!admin) throw new Error("no second user");
  const memberId = crypto.randomUUID();
  await db.insert(schema.member).values({
    id: memberId,
    organizationId: orgId,
    userId: admin.id,
    role: "admin",
    createdAt: new Date(),
  });
  const lapsed = await document("Gas safety", new Date("2026-05-01"));

  try {
    await sendExpiryNotices(new Date("2026-06-01T09:00:00Z"));
    // One message each, addressed to one person: a shared `to` showed every
    // administrator's address to all the others.
    expect(sent.map((m) => m.to).sort()).toEqual(
      [
        `expiry-${suffix}@example.test`,
        `expiry-admin-${suffix}@example.test`,
      ].sort(),
    );
  } finally {
    await db.delete(schema.member).where(eq(schema.member.id, memberId));
    await db.delete(docs).where(eq(docs.id, lapsed.id));
  }
});

test("every administrator hears, and a suspended one does not", async () => {
  catchMail();
  const people = [
    { who: "grouped", role: "sales,admin", disabledAt: null },
    { who: "seeded", role: "admins", disabledAt: null },
    { who: "suspended", role: "admin", disabledAt: new Date() },
  ];
  const memberIds: string[] = [];
  for (const p of people) {
    const signed = await signUpAsOwner({
      email: `expiry-${p.who}-${suffix}@example.test`,
      password: "correct-horse-battery-staple",
      name: p.who,
    });
    if (!signed.headers.get("set-cookie")) throw new Error("no user");
    const [user] = await db
      .select({ id: schema.user.id })
      .from(schema.user)
      .where(eq(schema.user.email, `expiry-${p.who}-${suffix}@example.test`))
      .limit(1);
    if (!user) throw new Error("no user");
    const id = crypto.randomUUID();
    memberIds.push(id);
    await db.insert(schema.member).values({
      id,
      organizationId: orgId,
      userId: user.id,
      role: p.role,
      disabledAt: p.disabledAt,
      createdAt: new Date(),
    });
  }
  const lapsed = await document("Boiler", new Date("2026-05-01"));

  try {
    await sendExpiryNotices(new Date("2026-06-01T09:00:00Z"));
    const to = sent.map((m) => m.to);
    expect(to).toContain(`expiry-grouped-${suffix}@example.test`);
    expect(to).toContain(`expiry-seeded-${suffix}@example.test`);
    expect(to).not.toContain(`expiry-suspended-${suffix}@example.test`);
  } finally {
    for (const id of memberIds) {
      await db.delete(schema.member).where(eq(schema.member.id, id));
    }
    await db.delete(docs).where(eq(docs.id, lapsed.id));
  }
});

test("two runs at once send one digest, and a failed send is tried again", async () => {
  /*
   * Marked after sending, two runs that overlapped both read the certificate
   * as due and both sent it. Claimed first, the second finds nothing to say.
   */
  catchMail();
  const now = new Date("2026-06-01T09:00:00Z");
  const soon = await document("Van insurance", new Date("2026-06-15"));

  try {
    // The second run starts while the first is in the middle of sending.
    const recording = globalThis.fetch;
    let second: Promise<{ documents: number }> | undefined;
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      if (!second) {
        second = sendExpiryNotices(now);
        await second;
      }
      return recording(url, init);
    }) as unknown as typeof fetch;
    const first = await sendExpiryNotices(now);
    const overlapped = await second;
    expect(first.documents + (overlapped?.documents ?? 0)).toBe(1);
    expect(sent).toHaveLength(1);

    // Nobody got it, so the claim is given back for the next run.
    const later = new Date("2026-06-09T09:00:00Z");
    const [before] = await db.select().from(docs).where(eq(docs.id, soon.id));
    globalThis.fetch = (async () =>
      new Response("down", { status: 503 })) as unknown as typeof fetch;
    expect((await sendExpiryNotices(later)).documents).toBe(0);
    const [after] = await db.select().from(docs).where(eq(docs.id, soon.id));
    expect(after?.expiryNotifiedAt?.getTime()).toBe(
      before?.expiryNotifiedAt?.getTime(),
    );
  } finally {
    await db.delete(docs).where(eq(docs.id, soon.id));
  }
});
