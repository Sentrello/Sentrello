/**
 * What a job was meant to cost, and what it has cost so far.
 *
 * Its own file for a dull but real reason: `budgets.ts` already imports from
 * `projects.ts`, so having the projects list import back from `budgets.ts`
 * would close an import cycle. Both now import from here, which imports only
 * the schema.
 *
 * One query pair, used by the money report, by the moment a cost is recorded,
 * and by the job list — so the figure that warns somebody and the figure on the
 * report cannot disagree. Two implementations of "is this job over budget" is
 * how a screen says one thing and a report says another about the same job.
 *
 * Every figure is integer cents.
 */
import { and, db, eq, inArray, schema, sql } from "@sentrello/db";
import { sumCents } from "@sentrello/db/money";
import { fits } from "./helpers";
import { budget, costEntry, timeEntry } from "./schema";

/**
 * An hour no live invoice is billing: never put on one, or put on one that
 * has since been voided.
 *
 * The invoice run marks each hour with the line it became, and every reader
 * took a marked hour to be billed for good. The invoice's void route belongs
 * to the invoicing module and knows nothing of hours, so a job invoiced by
 * mistake and voided kept its hours on a dead bill: off Ready to invoice,
 * refused by the next run, and locked against editing. Asked of the invoice
 * itself, so the void is the release and nothing has to remember to do it.
 *
 * Known limit: editing a draft's lines writes new lines, so hours raised onto
 * a draft that was then edited point at a line that no longer exists and stay
 * held whatever happens to the draft. Held is the safe side — billing them
 * again while the draft still stands is the same hour on two bills.
 */
export const unbilledHour = sql`(${timeEntry.invoiceLineId} is null or exists (
  select 1 from ${schema.invoiceLines}
  join ${schema.invoices} on ${schema.invoices.id} = ${schema.invoiceLines.invoiceId}
  where ${schema.invoiceLines.id} = ${timeEntry.invoiceLineId}
    and ${schema.invoices.status} = 'void'))`;

/**
 * What a number of minutes is worth at an hourly rate, in whole cents.
 *
 * Multiplied in integers and divided once. Turning the minutes into a
 * fraction of an hour first rounds twice: eleven minutes at 13.50 is exactly
 * 247.5 cents, but 11 / 60 is not exact in floating point, so the product
 * lands just under the half and the entry was priced at 247.
 *
 * Refused by name, under `field`, when the price is more than a record holds:
 * a day at a rate typed with three zeros too many was a 500 at the insert.
 */
export function priceMinutes(
  rateCents: number,
  minutes: number,
  field = "minutes",
): number {
  return fits(Math.round((rateCents * minutes) / 60), field);
}

export type JobMoney = {
  plannedCents: number;
  actualCents: number;
  overByCents: number;
};

const NO_MONEY: JobMoney = {
  plannedCents: 0,
  actualCents: 0,
  overByCents: 0,
};

/**
 * The same question asked about a list of jobs, in three queries rather than
 * three per job.
 *
 * This exists because the job list needs it. Calling `jobMoney` per row would
 * be nine queries for a three-job list and sixty for twenty, which is the kind
 * of thing that works on the developer's seeded database and is noticed by the
 * customer with the most jobs — the one who can least afford it.
 *
 * `jobMoney` delegates here, so there is still exactly one definition of what
 * "over budget" means. Writing a second, set-based one beside it is how a list
 * comes to disagree with the job it links to.
 */
export async function jobMoneyMany(
  orgId: string,
  projectIds: string[],
): Promise<Map<string, JobMoney>> {
  const out = new Map<string, JobMoney>();
  if (!projectIds.length) return out;

  const planned = await db
    .select({
      projectId: budget.projectId,
      cents: sumCents(
        sql`${budget.plannedLabourCents}::bigint + ${budget.plannedUnitCents}`,
      ),
    })
    .from(budget)
    .where(
      and(
        eq(budget.organizationId, orgId),
        inArray(budget.projectId, projectIds),
      ),
    )
    .groupBy(budget.projectId);

  const labour = await db
    .select({
      projectId: timeEntry.projectId,
      cents: sumCents(timeEntry.costCents),
    })
    .from(timeEntry)
    .where(
      and(
        eq(timeEntry.organizationId, orgId),
        inArray(timeEntry.projectId, projectIds),
      ),
    )
    .groupBy(timeEntry.projectId);

  const spent = await db
    .select({
      projectId: costEntry.projectId,
      cents: sumCents(costEntry.costCents),
    })
    .from(costEntry)
    .where(
      and(
        eq(costEntry.organizationId, orgId),
        inArray(costEntry.projectId, projectIds),
      ),
    )
    .groupBy(costEntry.projectId);

  const sum = (rows: { projectId: string | null; cents: number }[]) => {
    const m = new Map<string, number>();
    for (const r of rows) if (r.projectId) m.set(r.projectId, r.cents);
    return m;
  };
  const plannedBy = sum(planned);
  const labourBy = sum(labour);
  const spentBy = sum(spent);

  for (const id of projectIds) {
    const plannedCents = plannedBy.get(id) ?? 0;
    const actualCents = (labourBy.get(id) ?? 0) + (spentBy.get(id) ?? 0);
    out.set(id, {
      plannedCents,
      actualCents,
      /**
       * Nought where there is no budget, not "over by everything".
       *
       * A job nobody has budgeted is not a job that has overspent, and saying
       * so would put a warning on every job in a business that does not budget.
       */
      overByCents: plannedCents ? Math.max(0, actualCents - plannedCents) : 0,
    });
  }
  return out;
}

export async function jobMoney(
  orgId: string,
  projectId: string,
): Promise<JobMoney> {
  return (await jobMoneyMany(orgId, [projectId])).get(projectId) ?? NO_MONEY;
}
