import { db, eq } from "@sentrello/db";
import type { ModuleContext } from "@sentrello/module-sdk";
import { project, task, timeEntry } from "./schema";

/**
 * Its own file, matching the modules repository's convention: a guard there
 * reads `index.ts` as text and takes an `id`/`label` pair for a nav entry,
 * and an onboarding step is written in exactly that shape.
 */
export function registerProjectsOnboarding(ctx: ModuleContext): void {
  /**
   * What has to exist before a project is worth opening twice.
   *
   * The order is the order the work happens in, not the order the screens
   * are listed in: something to do, the pieces it breaks into, and then the
   * hours against them — which is the step that turns the module from a
   * to-do list into something that can answer whether a job made money.
   */
  ctx.registerOnboarding({
    id: "projects",
    label: "Running a job",
    icon: "boxes",
    requires: { projects: ["create"] },
    steps: [
      {
        id: "first-project",
        label: "Start a project",
        detail:
          "A job, for a customer, with a budget if you have one. Everything else here hangs off it.",
        opens: "projects-list",
        done: async (orgId) => {
          const [row] = await db
            .select({ id: project.id })
            .from(project)
            .where(eq(project.organizationId, orgId))
            .limit(1);
          return Boolean(row);
        },
      },
      {
        id: "first-task",
        label: "Break it into tasks",
        detail:
          "What actually has to be done, and by whom. The board and the plan are both drawn from these.",
        opens: "projects-board",
        done: async (orgId) => {
          const [row] = await db
            .select({ id: task.id })
            .from(task)
            .where(eq(task.organizationId, orgId))
            .limit(1);
          return Boolean(row);
        },
      },
      {
        id: "first-time",
        label: "Put an hour against one",
        detail:
          "Time is what turns a to-do list into an answer to whether the job made money — and what an invoice for the work is raised from.",
        opens: "projects-time",
        done: async (orgId) => {
          const [row] = await db
            .select({ id: timeEntry.id })
            .from(timeEntry)
            .where(eq(timeEntry.organizationId, orgId))
            .limit(1);
          return Boolean(row);
        },
      },
    ],
  });
}
