import { afterAll, beforeAll, expect, test } from "bun:test";
import { db, eq, schema } from "@sentrello/db";
import { baseUrl } from "@sentrello/db/base-url";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import { ensurePortalToken } from "@sentrello/db/portal";
import { makeOrganization } from "@sentrello/db/testing";
import { allAccountSections, registerForTest } from "@sentrello/module-sdk";
import projectsModule from "./index";
import { project, projectShare } from "./schema";

/**
 * Projects' slice of the customer's own account page.
 *
 * What it must not do is outrun the share link: the business decides whether
 * a customer sees a plan at all, and `showMoney` on that row decides how much
 * of it. This section reports status and points at a share the business
 * already made — never one it mints.
 */

registerForTest(projectsModule);
const section = allAccountSections().find((s) => s.id === "projects");
if (!section) throw new Error("projects section did not register");

const orgId = `proj-account-${crypto.randomUUID().slice(0, 8)}`;
let contactId = "";
let strangerId = "";
let liveId = "";

beforeAll(async () => {
  await runModuleMigrations(
    `${import.meta.dir}/../drizzle`,
    "__drizzle_migrations_pro_projects",
  );
  process.env.SENTRELLO_BASE_URL ??= "http://localhost:3000";
  // Every business table in this module now names its organization with a
  // foreign key, as of 2026-09-27. Before that an id invented here was just
  // text, and the rows it wrote outlived any business — found only by the
  // sweeps that walk every row regardless of organization.
  await makeOrganization(orgId);

  const [contact] = await db
    .insert(schema.contacts)
    .values({
      organizationId: orgId,
      name: "Dana Pike",
      email: "dana@client.test",
      kind: "person",
    })
    .returning();
  const [stranger] = await db
    .insert(schema.contacts)
    .values({
      organizationId: orgId,
      name: "No Jobs Here",
      email: "none@client.test",
      kind: "person",
    })
    .returning();
  if (!contact || !stranger) throw new Error("contact insert returned no row");
  contactId = contact.id;
  strangerId = stranger.id;

  const [live] = await db
    .insert(project)
    .values({
      organizationId: orgId,
      name: "Kitchen refit",
      key: `KR${Math.floor(Math.random() * 9000) + 1000}`,
      contactId,
      status: "at_risk",
      endsOn: "2026-11-30",
    })
    .returning();
  if (!live) throw new Error("project insert returned no row");
  liveId = live.id;

  // A template and an archived job, neither of which is work in progress.
  await db.insert(project).values({
    organizationId: orgId,
    name: "Standard refit",
    key: `TPL${Math.floor(Math.random() * 9000) + 1000}`,
    contactId,
    isTemplate: true,
  });
  await db.insert(project).values({
    organizationId: orgId,
    name: "Last year's job",
    key: `OLD${Math.floor(Math.random() * 9000) + 1000}`,
    contactId,
    archivedAt: new Date(),
  });
});

afterAll(async () => {
  await db.delete(projectShare).where(eq(projectShare.organizationId, orgId));
  await db.delete(project).where(eq(project.organizationId, orgId));
  await db
    .delete(schema.contacts)
    .where(eq(schema.contacts.organizationId, orgId));
  await db
    .delete(schema.organizations)
    .where(eq(schema.organizations.id, orgId));
});

test("a customer with no jobs has no section at all", async () => {
  expect(await section.hasAny(orgId, strangerId)).toBe(false);
});

test("one job in progress is named, with how it is going and when it is due", async () => {
  expect(await section.hasAny(orgId, contactId)).toBe(true);

  const figures = await section.load(orgId, contactId);
  const by = (label: string) => figures.find((f) => f.label === label);
  expect(by("In progress")?.value).toBe(1);
  expect(by("Which")?.value).toBe("Kitchen refit");
  expect(by("How it is going")?.value).toBe("At risk");
  // At risk is the one somebody rings up about, so it is not drawn as good news.
  expect(by("How it is going")?.tone).toBe("bad");
  expect(by("Due")?.value).toBe("2026-11-30");
});

test("a template and an archived job are not work in progress", async () => {
  const figures = await section.load(orgId, contactId);
  // Three rows exist for this contact; one of them is the job.
  expect(figures.find((f) => f.label === "In progress")?.value).toBe(1);
  expect(figures.find((f) => f.label === "Finished")).toBeUndefined();
});

test("no share link means no link, rather than one this page invented", async () => {
  expect(await section.href?.(orgId, contactId)).toBeNull();
});

test("a share the business made is the link, and revoking it takes it away", async () => {
  const token = `${crypto.randomUUID().replace(/-/g, "")}abcdefgh`;
  await db.insert(projectShare).values({
    organizationId: orgId,
    projectId: liveId,
    token,
  });
  expect(await section.href?.(orgId, contactId)).toBe(
    // The instance's own address, whatever this run configured.
    `${baseUrl()}/p/${token}`,
  );

  await db
    .update(projectShare)
    .set({ revokedAt: new Date() })
    .where(eq(projectShare.token, token));
  expect(await section.href?.(orgId, contactId)).toBeNull();
});

test("another business's job is not this customer's", async () => {
  const other = `proj-other-${crypto.randomUUID().slice(0, 8)}`;
  expect(await section.hasAny(other, contactId)).toBe(false);
});

test("the plan a customer was sent says where the rest of it is", async () => {
  /*
   * A customer holding a share link may also have invoices, a subscription
   * and a booking with the same business. Every other customer-facing page
   * says so; this one did not. Reported by James, 21 September.
   */
  const token = `${crypto.randomUUID().replace(/-/g, "")}sharelink`;
  await db.insert(projectShare).values({
    organizationId: orgId,
    projectId: liveId,
    token,
  });

  const app = registerForTest(projectsModule);

  /*
   * No token, no link — deliberately. The page never mints one: a project
   * share is trust to see one job, and a portal token opens the invoices too.
   */
  const before = await (
    await app.request(`http://localhost/p/${token}`)
  ).text();
  expect(before).toContain("Kitchen refit");
  expect(before).not.toContain("Everything you have with us");

  const [row] = await db
    .select()
    .from(schema.contacts)
    .where(eq(schema.contacts.id, contactId));
  if (!row) throw new Error("the contact went missing");
  const portalToken = await ensurePortalToken(row);

  const html = await (await app.request(`http://localhost/p/${token}`)).text();
  expect(html).toContain("Everything you have with us");
  // And it is their own page, not a guess at one.
  expect(html).toContain(`/account/${portalToken}`);
});

test("a customer's colours follow them onto the plan", async () => {
  const token = `${crypto.randomUUID().replace(/-/g, "")}themedplan`;
  await db.insert(projectShare).values({
    organizationId: orgId,
    projectId: liveId,
    token,
  });
  const app = registerForTest(projectsModule);

  const asked = await app.request(`http://localhost/p/${token}?theme=dark`);
  expect(asked.headers.get("set-cookie")).toContain("sentrello_theme=dark");
  expect(await asked.text()).toContain('data-theme="dark"');

  const carried = await app.request(`http://localhost/p/${token}`, {
    headers: { cookie: "sentrello_theme=dark" },
  });
  const html = await carried.text();
  expect(html).toContain('data-theme="dark"');
  expect(html).toContain(`/p/${token}?theme=light`);
});
