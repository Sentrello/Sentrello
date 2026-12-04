import { afterAll, beforeAll, expect, test } from "bun:test";
import { auth } from "@sentrello/auth";
import { signUpAsOwner } from "@sentrello/auth/testing";
import { db, eq, schema } from "@sentrello/db";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import { registerForTest } from "@sentrello/module-sdk";
import seo from "./index";
import { aiMentions, aiPrompts, auditIssues, audits, projects } from "./schema";

/**
 * Two reads that answered a page of rows as if it were all of them.
 *
 * The AI screen took the newest 500 answers across the whole business and
 * filtered them per prompt, so a project checked last month showed "Not asked
 * yet" once another project had been checked a few hundred times since. And an
 * audit stored up to 5,000 findings and read back 2,000 in no order, so a big
 * crawl lost findings — errors included — from the grouped list.
 */
const suffix = crypto.randomUUID().slice(0, 8);
const app = registerForTest(seo);

let headers: Headers;
let orgId: string;

const req = (path: string) =>
  app.request(`http://localhost${path}`, { headers });

beforeAll(async () => {
  await runModuleMigrations(
    `${import.meta.dir}/../drizzle`,
    "__drizzle_migrations_mod_seo",
  );
  const signUp = await signUpAsOwner({
    email: `seocut-${suffix}@x.test`,
    password: "correct-horse-battery-staple",
    name: "Owner",
  });
  const cookie = signUp.headers.get("set-cookie");
  if (!cookie) throw new Error("sign-up returned no session cookie");
  headers = new Headers({ cookie, "content-type": "application/json" });
  const org = await auth.api.createOrganization({
    body: { name: `Seo ${suffix}`, slug: `seocut-${suffix}` },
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
  for (const t of [aiMentions, aiPrompts, audits, projects]) {
    await db.delete(t).where(eq(t.organizationId, orgId));
  }
  await db.delete(schema.member).where(eq(schema.member.organizationId, orgId));
  await db
    .delete(schema.organizations)
    .where(eq(schema.organizations.id, orgId));
});

test("a project's last answer survives another project's six hundred newer ones", async () => {
  const [quiet, busy] = await db
    .insert(projects)
    .values([
      { organizationId: orgId, name: "Quiet", domain: "quiet.test" },
      { organizationId: orgId, name: "Busy", domain: "busy.test" },
    ])
    .returning();
  if (!quiet || !busy) throw new Error("no projects");
  const [asked, chatty] = await db
    .insert(aiPrompts)
    .values([
      { organizationId: orgId, projectId: quiet.id, prompt: "best plumber" },
      { organizationId: orgId, projectId: busy.id, prompt: "best joiner" },
    ])
    .returning();
  if (!asked || !chatty) throw new Error("no prompts");

  const month = Date.now() - 30 * 86_400_000;
  await db.insert(aiMentions).values([
    {
      organizationId: orgId,
      promptId: asked.id,
      model: "model-a",
      mentioned: true,
      checkedAt: new Date(month),
    },
    ...Array.from({ length: 600 }, (_, n) => ({
      organizationId: orgId,
      promptId: chatty.id,
      model: "model-a",
      checkedAt: new Date(month + (n + 1) * 60_000),
    })),
  ]);

  const body = (await (
    await req(`/api/seo/ai-prompts?projectId=${quiet.id}`)
  ).json()) as { prompts: { id: string; mentions: { model: string }[] }[] };
  const row = body.prompts.find((p) => p.id === asked.id);
  expect(row?.mentions.map((m) => m.model)).toEqual(["model-a"]);
});

test("an audit's errors are all read back, however many notices it found", async () => {
  const [site] = await db
    .insert(projects)
    .values({ organizationId: orgId, name: "Big", domain: "big.test" })
    .returning();
  if (!site) throw new Error("no project");
  const [audit] = await db
    .insert(audits)
    .values({
      organizationId: orgId,
      projectId: site.id,
      finishedAt: new Date(),
    })
    .returning();
  if (!audit) throw new Error("no audit");

  // 3,000 notices written first, then 500 errors: a read of 2,000 in
  // insertion order sees none of the errors at all.
  await db.insert(auditIssues).values([
    ...Array.from({ length: 3_000 }, (_, n) => ({
      auditId: audit.id,
      url: `https://big.test/n/${n}`,
      code: "no-alt",
      severity: "notice",
    })),
    ...Array.from({ length: 500 }, (_, n) => ({
      auditId: audit.id,
      url: `https://big.test/e/${n}`,
      code: "broken-link",
      severity: "error",
    })),
  ]);

  const body = (await (await req(`/api/seo/audits/${audit.id}`)).json()) as {
    issues: { code: string; pages: string[] }[];
  };
  const pages = (code: string) =>
    body.issues.find((i) => i.code === code)?.pages.length ?? 0;
  expect(pages("broken-link")).toBe(500);
  expect(pages("no-alt")).toBe(3_000);
});
