import { afterAll, beforeAll, expect, test } from "bun:test";
import { auth } from "@sentrello/auth";
import { signUpAsOwner } from "@sentrello/auth/testing";
import { db, eq, schema } from "@sentrello/db";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import { tellTheOffice } from "./notices";
import { newsletterSettings } from "./schema";

/**
 * "Tell these addresses" tells them.
 *
 * `settings.notifyEmails` says of itself "told when an import finishes, a
 * campaign lands, or sending fails", the settings screen offers a box with that
 * sentence as its hint, and nothing had ever sent any of the three. A business
 * typed its own address in and heard nothing — worse than having no field, because
 * whoever filled it in stopped watching for the thing it promised.
 */
const suffix = crypto.randomUUID().slice(0, 8);
const email = `notices-${suffix}@example.test`;
let orgId: string;

/** Every message the stubbed provider accepted. */
const sent: { to: string; subject: string }[] = [];
/** The markup of every message, in the order they were accepted. */
const html: string[] = [];
const realFetch = globalThis.fetch;
let smtpWasSet = false;

beforeAll(async () => {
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
  const headers = new Headers({ cookie, "content-type": "application/json" });

  const org = await auth.api.createOrganization({
    body: { name: `Notices ${suffix}`, slug: `notices-${suffix}` },
    headers,
  });
  if (!org) throw new Error("could not create organization");
  orgId = org.id;

  /*
   * A provider that answers, so this asks whether a notice is sent rather than
   * whether a socket opens. The same stub the documents module's expiry digest
   * uses, and for the same reason.
   */
  smtpWasSet = process.env.SMTP_HOST !== undefined;
  Reflect.deleteProperty(process.env, "SMTP_HOST");
  process.env.RESEND_API_KEY = "re_test_not_a_real_key";
  process.env.EMAIL_FROM = "Sentrello <tests@example.test>";
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    if (URL.parse(String(url))?.hostname === "api.resend.com") {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        to?: string;
        subject?: string;
        html?: string;
      };
      sent.push({ to: body.to ?? "", subject: body.subject ?? "" });
      html.push(body.html ?? "");
      return new Response(JSON.stringify({ id: "test" }), { status: 200 });
    }
    return realFetch(url as string, init);
  }) as unknown as typeof fetch;
});

afterAll(async () => {
  globalThis.fetch = realFetch;
  Reflect.deleteProperty(process.env, "RESEND_API_KEY");
  if (!smtpWasSet) Reflect.deleteProperty(process.env, "SMTP_HOST");
  await db.delete(schema.member).where(eq(schema.member.organizationId, orgId));
  await db
    .delete(schema.organizations)
    .where(eq(schema.organizations.id, orgId));
  await db.delete(schema.user).where(eq(schema.user.email, email));
});

const listen = async (addresses: string[]) => {
  await db
    .insert(newsletterSettings)
    .values({ organizationId: orgId, notifyEmails: addresses })
    .onConflictDoUpdate({
      target: newsletterSettings.organizationId,
      set: { notifyEmails: addresses },
    });
};

test("nobody listed means nothing sent, and no complaint", async () => {
  await listen([]);
  sent.length = 0;
  expect(await tellTheOffice(orgId, "Anything", "Anything at all")).toBe(0);
  expect(sent).toHaveLength(0);
});

test("everybody listed is told, one message each", async () => {
  await listen([`one-${suffix}@office.test`, `two-${suffix}@office.test`]);
  sent.length = 0;

  const count = await tellTheOffice(orgId, "An import finished", "12 added.");
  expect(count).toBe(2);
  expect(sent.map((m) => m.to).sort()).toEqual([
    `one-${suffix}@office.test`,
    `two-${suffix}@office.test`,
  ]);
  expect(sent[0]?.subject).toBe("An import finished");
});

/**
 * One message each, not one with everybody on it.
 *
 * Three colleagues on a notice is three people who can read each other's
 * addresses, and a business that lists a shared inbox beside a personal one has
 * not agreed to that.
 */
test("nobody can read anybody else's address", async () => {
  await listen([`a-${suffix}@office.test`, `b-${suffix}@office.test`]);
  sent.length = 0;
  await tellTheOffice(orgId, "Sending stopped", "Paused.");
  for (const message of sent) {
    expect(message.to).not.toContain(",");
  }
});

/** A line that is not an address is not mailed, rather than failing the notice. */
test("a broken line is skipped and the rest still go", async () => {
  await listen(["not an address", `good-${suffix}@office.test`]);
  sent.length = 0;
  expect(await tellTheOffice(orgId, "Still goes", "Yes.")).toBe(1);
  expect(sent[0]?.to).toBe(`good-${suffix}@office.test`);
});

/**
 * A notice is text. Its body carries a campaign's subject, which staff type,
 * and the reason sending stopped, which a provider's server wrote; neither is
 * markup somebody's inbox should render.
 */
test("a subject with markup in it arrives as the words typed", async () => {
  await listen([`html-${suffix}@office.test`]);
  html.length = 0;
  await tellTheOffice(
    orgId,
    "Sending stopped",
    'The campaign "Prices <b>down</b> & up" has landed.',
  );
  expect(html[0]).toContain("Prices &lt;b&gt;down&lt;/b&gt; &amp; up");
  expect(html[0]).not.toContain("<b>");
});
