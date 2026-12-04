import { and, db, eq, isNull, sql } from "@sentrello/db";
import { dayIn } from "@sentrello/db/day";
import { centsFromDriver } from "@sentrello/db/money";
import { timezoneFor } from "@sentrello/db/timezone";
import type { ModuleContext, SummaryFigure } from "@sentrello/module-sdk";
import { project, task, taskStatus, timeEntry } from "./schema";

/**
 * Projects on the dashboard.
 *
 * The overdue figure reads the business's own columns rather than a status
 * name. A board's last column is whatever a business called it — "Invoiced",
 * "Handed over" — and `isClosed` is the flag that says which of them mean
 * finished. Matching on a word would count every finished task in a business
 * that renamed its board as still overdue.
 */
export async function projectFigures(
  organizationId: string,
): Promise<SummaryFigure[]> {
  /*
   * Today where the business is, as a date the column can be compared with.
   *
   * `current_date` is the *database's* today, which on our containers is UTC — so
   * for a business in New York a task due today counted as late from seven the
   * evening before, while the board it sits on says it is not. One question, two
   * answers, five hours a day.
   */
  const dayText = dayIn(new Date(), await timezoneFor(organizationId))
    .toISOString()
    .slice(0, 10);

  const [projects] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(project)
    .where(
      and(
        eq(project.organizationId, organizationId),
        // Archived jobs and templates are not work in hand. Counting them
        // makes the figure grow for ever and stop meaning anything.
        isNull(project.archivedAt),
        eq(project.isTemplate, false),
      ),
    );

  const [overdue] = await db
    .select({
      n: sql<number>`count(*) filter (
        where ${task.endsOn} is not null
          and ${task.endsOn} < ${dayText}
          and coalesce(${taskStatus.isClosed}, false) = false
      )::int`,
    })
    .from(task)
    // Left, not inner: a task with no status yet is an open task, and an
    // inner join would quietly leave every one of them out of the count.
    .leftJoin(taskStatus, eq(taskStatus.id, task.statusId))
    .where(eq(task.organizationId, organizationId));

  const [hours] = await db
    .select({
      // Every billable minute the business has ever logged, so not `::int`:
      // a large firm's lifetime runs past 32 bits, and then the dashboard
      // tile answered 500 instead of a figure.
      minutes: sql`coalesce(sum(${timeEntry.minutes}) filter (
        where ${timeEntry.billable}
      ), 0)::bigint`.mapWith(centsFromDriver),
    })
    .from(timeEntry)
    .where(eq(timeEntry.organizationId, organizationId));

  return [
    { label: "Live projects", value: projects?.n ?? 0, kind: "count" },
    {
      label: "Tasks past their date",
      value: overdue?.n ?? 0,
      kind: "count",
      tone: (overdue?.n ?? 0) > 0 ? "bad" : "plain",
    },
    {
      label: "Billable hours logged",
      // Whole hours: a dashboard figure of 4,317 minutes is a number
      // somebody has to divide before it means anything.
      value: Math.round((hours?.minutes ?? 0) / 60),
      kind: "count",
    },
  ];
}

export function registerProjectsSummary(ctx: ModuleContext): void {
  ctx.registerSummary({
    id: "projects",
    label: "Projects",
    icon: "boxes",
    opens: "projects-list",
    requires: { projects: ["read"] },
    load: projectFigures,
  });
}
