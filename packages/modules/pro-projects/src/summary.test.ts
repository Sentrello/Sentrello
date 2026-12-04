import { afterAll, beforeAll, expect, test } from "bun:test";
import { db, eq, schema } from "@sentrello/db";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import { makeOrganization } from "@sentrello/db/testing";
import { project, task, taskStatus, timeEntry } from "./schema";
import { projectFigures } from "./summary";

/**
 * The Projects panel, and the two ways its figures lie.
 *
 * A board's last column is whatever the business called it — "Invoiced",
 * "Handed over" — and `isClosed` is the flag that says which columns mean
 * finished. A figure matching on a word counts every finished task in such a
 * business as overdue. And a task with no status yet is an open task: an
 * inner join to the status table leaves every one of them out of the count,
 * silently, on exactly the projects nobody has set up properly.
 */
const orgId = `org-projects-summary-${crypto.randomUUID().slice(0, 8)}`;
const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000)
  .toISOString()
  .slice(0, 10);

const figure = (fs: Awaited<ReturnType<typeof projectFigures>>, l: string) => {
  const found = fs.find((f) => f.label === l);
  if (!found) throw new Error(`no figure ${l}`);
  return found;
};

/**
 * The module's own tables, before anything reads them.
 *
 * Every other file in this package does this and this one did not, which is
 * invisible on a working database — some sibling has always already created
 * the schema — and fails on a fresh one, where test files run in parallel and
 * this one may be first. Pro's CI has been red since 19 September for exactly
 * that: `relation "projects.projects" does not exist`, five failures, none of
 * them anything to do with the figures being tested.
 */
beforeAll(async () => {
  await runModuleMigrations(
    `${import.meta.dir}/../drizzle`,
    "__drizzle_migrations_pro_projects",
  );
  // Every business table in this module now names its organization with a
  // foreign key, as of 2026-09-27. Before that an id invented here was just
  // text, and the rows it wrote outlived any business — found only by the
  // sweeps that walk every row regardless of organization.
  await makeOrganization(orgId);
});

afterAll(async () => {
  await db.delete(timeEntry).where(eq(timeEntry.organizationId, orgId));
  await db.delete(task).where(eq(task.organizationId, orgId));
  await db.delete(taskStatus).where(eq(taskStatus.organizationId, orgId));
  await db.delete(project).where(eq(project.organizationId, orgId));
  await db
    .delete(schema.organizations)
    .where(eq(schema.organizations.id, orgId));
});

test("an empty business reads as zero", async () => {
  expect((await projectFigures(orgId)).map((f) => f.value)).toEqual([0, 0, 0]);
});

test("archived jobs and templates are not work in hand", async () => {
  await db.insert(project).values([
    { organizationId: orgId, name: "Live", key: `L${Date.now() % 10000}` },
    {
      organizationId: orgId,
      name: "Done with",
      key: `A${Date.now() % 10000}`,
      archivedAt: new Date(),
    },
    {
      organizationId: orgId,
      name: "A pattern",
      key: `T${Date.now() % 10000}`,
      isTemplate: true,
    },
  ]);
  expect(figure(await projectFigures(orgId), "Live projects").value).toBe(1);
});

test("a task with no status is still open, and counts when it is late", async () => {
  const [made] = await db
    .select({ id: project.id })
    .from(project)
    .where(eq(project.organizationId, orgId))
    .limit(1);
  if (!made) throw new Error("no project");

  await db.insert(task).values({
    organizationId: orgId,
    projectId: made.id,
    number: 1,
    subject: "Nobody has triaged this",
    endsOn: yesterday,
  });
  const late = figure(await projectFigures(orgId), "Tasks past their date");
  expect(late.value).toBe(1);
  expect(late.tone).toBe("bad");
});

test("a closed column takes a task out of the overdue count", async () => {
  const [made] = await db
    .select({ id: project.id })
    .from(project)
    .where(eq(project.organizationId, orgId))
    .limit(1);
  if (!made) throw new Error("no project");

  // Named the way a business names it, not "done".
  const [closed] = await db
    .insert(taskStatus)
    .values({
      organizationId: orgId,
      projectId: made.id,
      label: "Invoiced",
      isClosed: true,
    })
    .returning({ id: taskStatus.id });
  if (!closed) throw new Error("no status");

  await db.insert(task).values({
    organizationId: orgId,
    projectId: made.id,
    number: 2,
    subject: "Finished last week",
    endsOn: yesterday,
    statusId: closed.id,
  });
  // Still one: the new task is late and finished, so only the untriaged one
  // is asking for anything.
  expect(
    figure(await projectFigures(orgId), "Tasks past their date").value,
  ).toBe(1);
});

/**
 * Every billable minute a business has logged, added up past 32 bits.
 *
 * The total was cast `::int`, so once a firm's lifetime of hours passed
 * 2,147,483,647 minutes the database refused the sum and the panel failed
 * instead of showing a figure. Two rows are enough to get there.
 */
test("billable hours past what 32 bits hold are still counted", async () => {
  const [p] = await db
    .insert(project)
    .values({ organizationId: orgId, name: "Long haul", key: "LH" })
    .returning();
  if (!p) throw new Error("no project");
  await db.insert(timeEntry).values(
    [1, 2].map((n) => ({
      organizationId: orgId,
      projectId: p.id,
      userId: "nobody",
      spentOn: `2026-09-0${n}`,
      minutes: 1_200_000_000,
      billable: true,
    })),
  );

  const hours = figure(await projectFigures(orgId), "Billable hours logged");
  expect(hours.value).toBe(Math.round(2_400_000_000 / 60));
});
