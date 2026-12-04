import { afterAll, beforeAll, expect, test } from "bun:test";
import { auth } from "@sentrello/auth";
import { signUpAsOwner } from "@sentrello/auth/testing";
import { and, db, eq, schema } from "@sentrello/db";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import { registerForTest } from "@sentrello/module-sdk";
import proCore from "./index";
import { runByHand } from "./workflow-engine";
import { definitions, runSteps, runs, versions } from "./workflow-schema";

/**
 * An automation acts as the person who published it — and stops when they
 * no longer could.
 *
 * The published manual says an automation "can never do more than they can".
 * That was checked once, when they pressed publish. Removed from the business
 * or moved to a role without `crm: manage`, the person could do nothing, and
 * every rule they had published went on creating tasks and sending email in
 * their name for as long as nobody noticed — and the default assignee of
 * every task it made was somebody who had left.
 */

const suffix = crypto.randomUUID().slice(0, 8);
const app = registerForTest(proCore);

let orgId: string;
let headers: Headers;
let userId: string;
let contactId: string;

const post = (path: string, body: unknown) =>
  app.request(`http://localhost${path}`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });

beforeAll(async () => {
  await runModuleMigrations(
    `${import.meta.dir}/../drizzle`,
    "__drizzle_migrations_pro_core",
  );
  const signUp = await signUpAsOwner({
    email: `wf-left-${suffix}@example.test`,
    password: "correct-horse-battery-staple",
    name: "Owner",
  });
  const cookie = signUp.headers.get("set-cookie");
  if (!cookie) throw new Error("sign-up returned no session cookie");
  userId = signUp.response.user.id;
  headers = new Headers({ cookie, "content-type": "application/json" });
  const org = await auth.api.createOrganization({
    body: { name: `Left ${suffix}`, slug: `wf-left-${suffix}` },
    headers,
  });
  if (!org) throw new Error("could not create organization");
  orgId = org.id;
  await auth.api.setActiveOrganization({
    body: { organizationId: org.id },
    headers,
  });
  const [contact] = await db
    .insert(schema.contacts)
    .values({
      organizationId: orgId,
      name: "Ada",
      email: `ada-${suffix}@x.test`,
    })
    .returning();
  if (!contact) throw new Error("no contact");
  contactId = contact.id;
});

afterAll(async () => {
  for (const t of [
    runSteps,
    runs,
    versions,
    definitions,
    schema.recordEvents,
    schema.tasks,
    schema.contacts,
  ]) {
    await db.delete(t).where(eq(t.organizationId, orgId));
  }
  await db.delete(schema.member).where(eq(schema.member.organizationId, orgId));
  await db
    .delete(schema.organizations)
    .where(eq(schema.organizations.id, orgId));
  await db.delete(schema.session).where(eq(schema.session.userId, userId));
  await db.delete(schema.account).where(eq(schema.account.userId, userId));
  await db.delete(schema.user).where(eq(schema.user.id, userId));
});

async function published(title: string): Promise<string> {
  await db.delete(definitions).where(eq(definitions.organizationId, orgId));
  const made = await post("/api/workflows", {
    name: `Chase ${title}`,
    trigger: { kind: "record", entity: "contact", action: "created" },
    steps: [{ name: "chase", kind: "create-task", settings: { title } }],
  });
  if (made.status !== 201) throw new Error(await made.text());
  const { workflow } = (await made.json()) as { workflow: { id: string } };
  const live = await post(`/api/workflows/${workflow.id}/publish`, {});
  if (live.status !== 200) throw new Error(await live.text());
  return workflow.id;
}

async function tasksTitled(title: string) {
  return db
    .select()
    .from(schema.tasks)
    .where(
      and(
        eq(schema.tasks.organizationId, orgId),
        eq(schema.tasks.title, title),
      ),
    );
}

async function contact() {
  const [row] = await db
    .select()
    .from(schema.contacts)
    .where(eq(schema.contacts.id, contactId));
  return row as unknown as Record<string, unknown>;
}

async function setRole(role: string) {
  await db
    .update(schema.member)
    .set({ role })
    .where(
      and(
        eq(schema.member.organizationId, orgId),
        eq(schema.member.userId, userId),
      ),
    );
}

test("a publisher moved to a role without manage stops their automations", async () => {
  const [before] = await db
    .select({ role: schema.member.role })
    .from(schema.member)
    .where(
      and(
        eq(schema.member.organizationId, orgId),
        eq(schema.member.userId, userId),
      ),
    );
  const id = await published("Demoted");

  // While they may, it does.
  const first = await runByHand(orgId, id, "contact", await contact());
  expect("status" in first && first.status).toBe("done");
  expect(await tasksTitled("Demoted")).toHaveLength(1);

  await setRole("customer");
  try {
    const second = await runByHand(orgId, id, "contact", await contact());
    expect("status" in second && second.status).toBe("failed");
    expect(await tasksTitled("Demoted")).toHaveLength(1);
  } finally {
    await setRole(before?.role ?? "owner");
  }
});

test("a publisher removed from the business stops their automations", async () => {
  const id = await published("Gone");
  const [kept] = await db
    .select()
    .from(schema.member)
    .where(
      and(
        eq(schema.member.organizationId, orgId),
        eq(schema.member.userId, userId),
      ),
    );
  if (!kept) throw new Error("no membership");
  await db.delete(schema.member).where(eq(schema.member.id, kept.id));
  try {
    const outcome = await runByHand(orgId, id, "contact", await contact());
    expect("status" in outcome && outcome.status).toBe("failed");
    expect("detail" in outcome && outcome.detail).toContain("publish it again");
    // Nothing was done, and nothing was handed to somebody who has left.
    expect(await tasksTitled("Gone")).toHaveLength(0);
  } finally {
    await db.insert(schema.member).values(kept);
  }
});

/**
 * And somebody hears about it.
 *
 * The runs failed and said why, in a log nobody opens for a rule they think
 * is working. Now the first failure of a version writes to everybody who
 * could publish it again — once, however many runs fail after it.
 */
test("the people who could publish it again are told, once", async () => {
  const realFetch = globalThis.fetch;
  const was = {
    smtp: process.env.SMTP_HOST,
    resend: process.env.RESEND_API_KEY,
    from: process.env.EMAIL_FROM,
  };
  const sent: { to: string; subject: string }[] = [];
  Reflect.deleteProperty(process.env, "SMTP_HOST");
  process.env.RESEND_API_KEY = "re_test_not_a_real_key";
  process.env.EMAIL_FROM = "Sentrello <tests@example.test>";
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    if (URL.parse(String(url))?.hostname === "api.resend.com") {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        to?: string | string[];
        subject?: string;
      };
      sent.push({ to: String(body.to ?? ""), subject: body.subject ?? "" });
      return new Response(JSON.stringify({ id: "test" }), { status: 200 });
    }
    return realFetch(url as string, init);
  }) as unknown as typeof fetch;

  const other = `wf-left-admin-${suffix}@example.test`;
  const signUp = await signUpAsOwner({
    email: other,
    password: "correct-horse-battery-staple",
    name: "Admin",
  });
  const adminId = signUp.response.user.id;
  await db.insert(schema.member).values({
    id: crypto.randomUUID(),
    organizationId: orgId,
    userId: adminId,
    role: "admin",
    createdAt: new Date(),
  });

  const [before] = await db
    .select({ role: schema.member.role })
    .from(schema.member)
    .where(
      and(
        eq(schema.member.organizationId, orgId),
        eq(schema.member.userId, userId),
      ),
    );
  const id = await published("Told");
  await setRole("customer");
  try {
    await runByHand(orgId, id, "contact", await contact());
    await runByHand(orgId, id, "contact", await contact());
    expect(sent).toEqual([
      { to: other, subject: "Automation stopped: Chase Told" },
    ]);
  } finally {
    await setRole(before?.role ?? "owner");
    globalThis.fetch = realFetch;
    for (const [key, value] of [
      ["SMTP_HOST", was.smtp],
      ["RESEND_API_KEY", was.resend],
      ["EMAIL_FROM", was.from],
    ] as const) {
      if (value === undefined) Reflect.deleteProperty(process.env, key);
      else process.env[key] = value;
    }
    await db.delete(schema.member).where(eq(schema.member.userId, adminId));
    await db.delete(schema.session).where(eq(schema.session.userId, adminId));
    await db.delete(schema.account).where(eq(schema.account.userId, adminId));
    await db.delete(schema.user).where(eq(schema.user.id, adminId));
  }
});
