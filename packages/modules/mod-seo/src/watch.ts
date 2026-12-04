import { db, desc, eq, sql } from "@sentrello/db";
import { putAway } from "@sentrello/db/modules";
import type { ModuleContext } from "@sentrello/module-sdk";
import { checkAiVisibility, checkBacklinks } from "./insight";
import { aiMentions, aiPrompts, backlinkSnapshots, projects } from "./schema";

/**
 * The two things that were only ever checked by somebody remembering to.
 *
 * Rank tracking has run overnight since the module was written. A link
 * profile and an AI answer did not: both were written by a button and by
 * nothing else, so "kept as a line over time" meant a line with a point on it
 * for each afternoon somebody thought about it. A trend that depends on
 * somebody's memory is not a trend.
 *
 * **Off unless a business turns it on, per site.** Every check here is bought
 * from the provider, and a schedule is a standing instruction to spend. The
 * monthly limit still applies — it is checked inside `spend`, before each
 * call, for a job exactly as for a person.
 */

type Project = typeof projects.$inferSelect;

/** How long between checks, by what the site was set to. */
const EVERY: Record<string, number> = {
  weekly: 7,
  monthly: 30,
};

/** Whether enough days have passed since the last one of these. */
function due(cadence: string, last: Date | null | undefined): boolean {
  const days = EVERY[cadence];
  if (!days) return false;
  if (!last) return true;
  return Date.now() - last.getTime() >= days * 86_400_000 - 3_600_000;
}

export function registerSeoWatch(ctx: ModuleContext) {
  ctx.registerJob({
    name: "seo-watch",
    /*
     * An hour after rank tracking, and once a day. Whether a given site is
     * due is decided from its own last check rather than from the calendar,
     * so a night the instance was off does not skip a month.
     */
    cron: "40 5 * * *",
    handler: async () => {
      if (!ctx.entitled({ module: "seo" })) return { skipped: "not entitled" };
      return watchEverything();
    },
  });
}

export async function watchEverything(): Promise<{
  links: number;
  ai: number;
  failed: number;
}> {
  const sites = await db
    .select()
    .from(projects)
    .where(
      sql`${projects.archivedAt} is null and (${projects.linkCadence} <> 'off' or ${projects.aiCadence} <> 'off')`,
    );

  let links = 0;
  let ai = 0;
  let failed = 0;

  for (const project of sites) {
    // Put away under Modules is put away overnight as well: both checks spend.
    if (await putAway(project.organizationId, "seo")) continue;
    if (await runLinks(project)) links += 1;
    else if (project.linkCadence !== "off") failed += 1;

    if (await runAi(project)) ai += 1;
    else if (project.aiCadence !== "off") failed += 1;
  }

  return { links, ai, failed };
}

/**
 * One site's link check, if it is due.
 *
 * A hundred links rather than a thousand: this is asking "is the profile
 * growing", which the summary answers, and the individual links are not kept
 * anyway. Somebody who wants to read them presses the button and chooses.
 */
async function runLinks(project: Project): Promise<boolean> {
  if (project.linkCadence === "off") return false;

  const [last] = await db
    .select({ takenAt: backlinkSnapshots.takenAt })
    .from(backlinkSnapshots)
    .where(eq(backlinkSnapshots.projectId, project.id))
    .orderBy(desc(backlinkSnapshots.takenAt))
    .limit(1);
  if (!due(project.linkCadence, last?.takenAt)) return false;

  const out = await checkBacklinks(project.organizationId, project, 100);
  if ("error" in out) {
    /*
     * One business's problem is not another's. Over a limit, or credentials
     * that stopped working, must not stop the run for everybody else.
     */
    console.error(`[seo] ${project.domain}: link check stopped — ${out.error}`);
    return false;
  }
  return true;
}

/** One site's AI questions, if they are due. */
async function runAi(project: Project): Promise<boolean> {
  if (project.aiCadence === "off") return false;

  /*
   * The last answer for any of this site's questions. Asked as one batch and
   * billed as one, so one date is the honest "when were we last asked".
   */
  const [last] = await db
    .select({ checkedAt: aiMentions.checkedAt })
    .from(aiMentions)
    .innerJoin(aiPrompts, eq(aiPrompts.id, aiMentions.promptId))
    .where(eq(aiPrompts.projectId, project.id))
    .orderBy(desc(aiMentions.checkedAt))
    .limit(1);
  if (!due(project.aiCadence, last?.checkedAt)) return false;

  /*
   * One model, not the four the screen offers. A schedule multiplies whatever
   * it is given by twelve a year, and the dearest call in the module is not
   * the place to be generous on somebody's behalf. Asking more of them is a
   * button, pressed by a person who has seen the price.
   */
  const out = await checkAiVisibility(project.organizationId, project, [
    "gpt-4o-mini",
  ]);
  if ("error" in out) {
    // No questions watched yet is the ordinary state of a site somebody has
    // just switched this on for, and is not worth a line in the log.
    if (out.error !== "no questions are being watched yet") {
      console.error(`[seo] ${project.domain}: AI check stopped — ${out.error}`);
    }
    return false;
  }
  return true;
}
