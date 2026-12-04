import { and, db, desc, eq, isNull, ne } from "@sentrello/db";
import { configuredBaseUrl } from "@sentrello/db/base-url";
import type { ModuleContext, SummaryFigure } from "@sentrello/module-sdk";
import { project, projectShare } from "./schema";

/**
 * The customer's own jobs, on the one account page they have with a business.
 *
 * "Where are we with it" is the most common question a job attracts, and the
 * module already has the right answer in the right shape: a status in four
 * words rather than a percentage nobody can defend, and a read-only share
 * link for somebody with no account. What it did not have was anywhere for
 * that to surface without the business sending the link again.
 *
 * **What a customer is shown, and what they are not.** Live jobs, how many,
 * and the state of the one they are most likely asking about. Not the tasks,
 * not the budget, not who is assigned — the share page decides what a
 * customer sees of a project, and it has a `showMoney` flag precisely because
 * that is a per-project decision the business makes. This section never
 * outruns it: `href` points at a live share when the business made one, and
 * is null when they did not.
 *
 * Templates and archived jobs are excluded. A template is a shape, not work,
 * and an archived job is one the business has put away.
 */

const LIVE = (organizationId: string, contactId: string) =>
  and(
    eq(project.organizationId, organizationId),
    eq(project.contactId, contactId),
    eq(project.isTemplate, false),
    isNull(project.archivedAt),
  );

/** How a status reads to the person whose job it is. */
const SAYS: Record<string, string> = {
  on_track: "On track",
  at_risk: "At risk",
  off_track: "Behind",
  finished: "Finished",
};

export function registerProjectsAccountSection(ctx: ModuleContext): void {
  ctx.registerAccountSection({
    id: "projects",
    label: "Your jobs",
    icon: "clipboard",
    // Bought separately from Pro itself, so the licence has to say so.
    entitlement: { module: "pro-projects" },
    hasAny: async (organizationId, contactId) => {
      const [row] = await db
        .select({ id: project.id })
        .from(project)
        .where(LIVE(organizationId, contactId))
        .limit(1);
      return !!row;
    },
    load: async (organizationId, contactId) => {
      const rows = await db
        .select({
          id: project.id,
          name: project.name,
          status: project.status,
          endsOn: project.endsOn,
        })
        .from(project)
        .where(LIVE(organizationId, contactId))
        .orderBy(desc(project.createdAt));

      const open = rows.filter((r) => r.status !== "finished");
      const figures: SummaryFigure[] = [
        { label: "In progress", value: open.length, kind: "count" },
      ];

      /*
       * One job named rather than counted, when there is one job in progress.
       * A customer with a single job open is asking about that job, and
       * "In progress: 1" is the least useful true answer available.
       */
      const only = open.length === 1 ? open[0] : undefined;
      if (only) {
        figures.push({ label: "Which", value: only.name, kind: "text" });
        figures.push({
          label: "How it is going",
          value: SAYS[only.status] ?? only.status,
          kind: "text",
          // Finished is good news, on_track is fine, and the other two are
          // the ones somebody wants to read about before they ring up.
          tone:
            only.status === "on_track" || only.status === "finished"
              ? "good"
              : "bad",
        });
        if (only.endsOn) {
          figures.push({
            label: "Due",
            value: String(only.endsOn),
            kind: "text",
          });
        }
      }

      const finished = rows.length - open.length;
      if (finished > 0) {
        figures.push({ label: "Finished", value: finished, kind: "count" });
      }
      return figures;
    },
    href: async (organizationId, contactId) => {
      const base = configuredBaseUrl();
      if (!base) return null;

      /*
       * A live share, for a job of theirs — never minted here.
       *
       * Making a share link is the business deciding to show somebody a plan,
       * and `showMoney` on that row is them deciding how much of it. A
       * customer page that minted its own would be this module answering a
       * question only the business gets to answer.
       */
      const [share] = await db
        .select({ token: projectShare.token })
        .from(projectShare)
        .innerJoin(project, eq(project.id, projectShare.projectId))
        .where(
          and(
            eq(projectShare.organizationId, organizationId),
            isNull(projectShare.revokedAt),
            LIVE(organizationId, contactId),
            ne(project.status, "finished"),
          ),
        )
        .orderBy(desc(projectShare.createdAt))
        .limit(1);
      return share ? `${base.replace(/\/$/, "")}/p/${share.token}` : null;
    },
  });
}
