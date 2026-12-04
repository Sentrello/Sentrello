import { afterAll, beforeAll, expect, test } from "bun:test";
import { db, eq, schema } from "@sentrello/db";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import { makeOrganization } from "@sentrello/db/testing";
import {
  allOnboarding,
  clearOnboarding,
  registerForTest,
} from "@sentrello/module-sdk";
import projectsModule from "./index";
import { project, task } from "./schema";

/**
 * The checklist Projects shows on a business's first job.
 *
 * What is pinned is the half that rots: a `done` predicate reads a table
 * directly, so a renamed column leaves a step answering "already done" on a
 * business that has done nothing — and a checklist that ticks itself is read
 * once and then never again.
 *
 * The nav is collected as the module registers so each step's `opens` is
 * checked against the pages this module actually has, rather than against a
 * list retyped here.
 */
const navIds = new Set<string>();
clearOnboarding();
registerForTest(projectsModule, undefined, undefined, {
  registerNav: (entry: { id: string }) => {
    navIds.add(entry.id);
  },
});

const orgId = `org-projects-${crypto.randomUUID().slice(0, 8)}`;

const guide = () => {
  const found = allOnboarding().find((g) => g.id === "projects");
  if (!found) throw new Error("Projects registered no onboarding guide");
  return found;
};

/**
 * The module's own tables, before anything reads them.
 *
 * Siblings in this package do it and this file did not, which is invisible on
 * a database some other file has already migrated and fails on a fresh one,
 * where test files run in parallel and this one may be first.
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
  await db.delete(task).where(eq(task.organizationId, orgId));
  await db.delete(project).where(eq(project.organizationId, orgId));
  await db
    .delete(schema.organizations)
    .where(eq(schema.organizations.id, orgId));
});

test("every step can be asked, and opens a page this module registers", () => {
  expect(guide().steps.length).toBeGreaterThan(0);
  for (const s of guide().steps) {
    expect(typeof s.done, `${s.id} cannot answer`).toBe("function");
    expect(
      navIds.has(s.opens ?? ""),
      `${s.id} opens ${s.opens}, which is not a page this module registers`,
    ).toBe(true);
  }
});

test("on a business with no work, nothing claims to be done", async () => {
  for (const s of guide().steps) {
    expect(await s.done?.(orgId), `${s.id} claimed to be done`).toBe(false);
  }
});

test("a project ticks its own step and not the two after it", async () => {
  const [made] = await db
    .insert(project)
    .values({
      organizationId: orgId,
      name: "A roof",
      key: `RF${Date.now() % 100000}`,
    })
    .returning({ id: project.id });
  const steps = guide().steps;
  expect(await steps[0]?.done?.(orgId)).toBe(true);
  expect(await steps[1]?.done?.(orgId)).toBe(false);

  if (!made) throw new Error("no project");
  await db.insert(task).values({
    organizationId: orgId,
    projectId: made.id,
    number: 1,
    subject: "Strip the old felt",
  });
  expect(await steps[1]?.done?.(orgId)).toBe(true);
  // Time is still nobody's, which is the step that makes the module answer
  // whether the job made money.
  expect(await steps[2]?.done?.(orgId)).toBe(false);
});

test("a step counts its own business only", async () => {
  const fresh = `org-fresh-${crypto.randomUUID().slice(0, 8)}`;
  for (const s of guide().steps) {
    expect(await s.done?.(fresh), `${s.id} read another business`).toBe(false);
  }
});
