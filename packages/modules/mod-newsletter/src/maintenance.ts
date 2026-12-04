import {
  activeOrganizationId,
  requirePermission,
  requireSession,
} from "@sentrello/auth/hono";
import { and, at, db, eq, inArray, lt, sql } from "@sentrello/db";
import { asChoice } from "@sentrello/db/request-values";
import type { ModuleContext, RouteContext } from "@sentrello/module-sdk";
import { csvDownload, toCsv } from "@sentrello/module-sdk";
import type { ModuleOnly } from "./helpers";
import {
  campaignClicks,
  campaignViews,
  newsletterSettings,
  subscribers,
  subscriptions,
} from "./schema";
import { settingsFor } from "./sending";

/**
 * Tidying up, on a screen rather than in a database client.
 *
 * A mailing list accumulates: people who joined nothing, people who were
 * blocklisted years ago, opt-ins nobody ever confirmed, and view rows at a few
 * per message per campaign forever. None of it is reachable through the normal
 * screens and all of it is somebody's disk.
 *
 * Everything here deletes, so two rules hold throughout. Every statement
 * carries the organization filter — a maintenance job that tidies the wrong
 * business's data is the worst bug this file could have. And every one reports
 * how many rows it touched, because "done" is not an answer somebody can check
 * against what they expected.
 */

/**
 * The date somebody picked, or a sensible default.
 *
 * A calendar date rather than a number of days, because "older than
 * 2026-01-01" is a thing somebody can check against what they meant and
 * "older than 365" is arithmetic they have to do in their head first.
 *
 * Anchored at the end of the chosen day, so "older than the 1st" does not
 * silently include most of the 1st — the boundary a person means is the one
 * they would draw on a calendar.
 *
 * A date in the future is refused rather than clamped. Clamping would delete
 * everything and report success.
 */
export function cutoff(
  value: string | undefined,
  fallbackDays: number,
): Date | null {
  if (!value) {
    return new Date(Date.now() - fallbackDays * 24 * 60 * 60 * 1000);
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value.trim())) return null;
  const at = new Date(`${value.trim()}T23:59:59.999Z`);
  if (Number.isNaN(at.getTime())) return null;
  if (at.getTime() > Date.now()) return null;
  return at;
}

/** How long between scheduled vacuums, for each interval a business can pick. */
const EVERY: Record<string, number> = {
  daily: 1,
  weekly: 7,
  monthly: 30,
};

/**
 * The scheduled vacuum, for businesses that turned it on.
 *
 * Checked hourly and run when it is actually due, rather than fired by a cron
 * expression somebody typed. A business picks daily, weekly or monthly; a
 * mistyped cron string is a support call, and the three answers anybody
 * actually wants are these.
 *
 * Runs in the small hours by default because vacuuming a large list is slow,
 * and slow is fine at four in the morning and not at eleven.
 */
export async function runDueVacuums(): Promise<number> {
  const rows = await db
    .select()
    .from(newsletterSettings)
    .where(eq(newsletterSettings.vacuumEnabled, true));

  let ran = 0;
  for (const settings of rows) {
    const days = EVERY[settings.vacuumInterval] ?? 7;
    const due =
      !settings.vacuumLastRunAt ||
      Date.now() - settings.vacuumLastRunAt.getTime() >=
        days * 24 * 60 * 60 * 1000;
    if (!due) continue;

    try {
      for (const table of VACUUM_TABLES) {
        await db.execute(sql.raw(`VACUUM (ANALYZE) ${table}`));
      }
      ran += 1;
    } catch (err) {
      // One organization's database refusing this must not stop the next
      // one's, and it is certainly not a reason to fail the job.
      console.warn(
        `[newsletter] vacuum skipped: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }

    // Stamped whether it worked or not, so a database that always refuses is
    // not retried every hour forever.
    await db
      .update(newsletterSettings)
      .set({ vacuumLastRunAt: new Date() })
      .where(eq(newsletterSettings.organizationId, settings.organizationId));
  }
  return ran;
}

/**
 * This module's tables, named one at a time.
 *
 * The one place a table name reaches SQL, and it is never going to come from a
 * request. A newsletter screen has no business vacuuming the invoices.
 */
const VACUUM_TABLES = [
  "newsletter.subscribers",
  "newsletter.subscriptions",
  "newsletter.campaign_views",
  "newsletter.campaign_clicks",
  "newsletter.campaign_messages",
  "newsletter.bounces",
];

export function registerMaintenance(
  ctx: ModuleContext,
  moduleOnly: ModuleOnly,
) {
  /**
   * How much of each thing there is, before anybody deletes any of it.
   *
   * A delete button with no number beside it asks somebody to guess whether
   * they are removing four rows or four hundred thousand.
   */
  ctx.app.get(
    "/api/newsletter/maintenance",
    requireSession(),
    requirePermission({ newsletter: ["update"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const count = async (
        table: typeof subscribers | typeof campaignViews,
        where: ReturnType<typeof and>,
      ) => {
        const [row] = await db
          .select({ total: sql<number>`count(*)::int` })
          .from(table)
          .where(where);
        return row?.total ?? 0;
      };

      const [orphans, blocklisted, unconfirmed, views, clicks] =
        await Promise.all([
          count(
            subscribers,
            and(
              eq(subscribers.organizationId, orgId),
              sql`not exists (
                select 1 from ${subscriptions}
                where ${subscriptions.subscriberId} = ${subscribers.id}
              )`,
            ),
          ),
          count(
            subscribers,
            and(
              eq(subscribers.organizationId, orgId),
              eq(subscribers.status, "blocklisted"),
            ),
          ),
          (async () => {
            const [row] = await db
              .select({ total: sql<number>`count(*)::int` })
              .from(subscriptions)
              .where(
                and(
                  eq(subscriptions.organizationId, orgId),
                  eq(subscriptions.status, "unconfirmed"),
                ),
              );
            return row?.total ?? 0;
          })(),
          count(campaignViews, eq(campaignViews.organizationId, orgId)),
          (async () => {
            const [row] = await db
              .select({ total: sql<number>`count(*)::int` })
              .from(campaignClicks)
              .where(eq(campaignClicks.organizationId, orgId));
            return row?.total ?? 0;
          })(),
        ]);

      return c.json({
        orphans,
        blocklisted,
        unconfirmed,
        views,
        clicks,
      });
    },
  );

  /**
   * Removing subscribers in bulk.
   *
   * `delete` rather than `update`, because this is the one screen in the
   * module that destroys records somebody cannot get back. A person who can
   * edit a campaign should not automatically be able to empty the book.
   */
  ctx.app.post(
    "/api/newsletter/maintenance/subscribers",
    requireSession(),
    requirePermission({ newsletter: ["delete"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const body = (await c.req.json().catch(() => ({}))) as { what?: string };

      const which =
        body.what === "orphans"
          ? and(
              eq(subscribers.organizationId, orgId),
              sql`not exists (
                select 1 from ${subscriptions}
                where ${subscriptions.subscriberId} = ${subscribers.id}
              )`,
            )
          : body.what === "blocklisted"
            ? and(
                eq(subscribers.organizationId, orgId),
                eq(subscribers.status, "blocklisted"),
              )
            : null;
      if (!which) {
        return c.json({ error: "say which: orphans or blocklisted" }, 400);
      }

      // Found first, then deleted by id: the subscriptions have to go with
      // them, and a second query with the same "not exists" clause would see a
      // different set once the first delete had run.
      const doomed = await db
        .select({ id: subscribers.id })
        .from(subscribers)
        .where(which);
      const ids = doomed.map((d) => d.id);
      if (ids.length === 0) return c.json({ deleted: 0 });

      // In slices: postgres.js refuses a query with more than 65,534 bind
      // parameters, and a purge of a big imported list passes one per id.
      for (let at = 0; at < ids.length; at += 5_000) {
        const slice = ids.slice(at, at + 5_000);
        await db
          .delete(subscriptions)
          .where(inArray(subscriptions.subscriberId, slice));
        await db.delete(subscribers).where(inArray(subscribers.id, slice));
      }

      return c.json({ deleted: ids.length });
    },
  );

  /**
   * Opt-ins nobody ever confirmed.
   *
   * The subscription goes and the person stays. They may be confirmed on
   * another list, and deleting somebody because one double opt-in went
   * unanswered would lose a subscriber they did agree to be.
   */
  ctx.app.post(
    "/api/newsletter/maintenance/subscriptions",
    requireSession(),
    requirePermission({ newsletter: ["delete"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const body = (await c.req.json().catch(() => ({}))) as {
        before?: string;
      };
      const before = cutoff(body.before, 30);
      if (!before) {
        return c.json({ error: "choose a date that has already passed" }, 400);
      }

      const gone = await db
        .delete(subscriptions)
        .where(
          and(
            eq(subscriptions.organizationId, orgId),
            eq(subscriptions.status, "unconfirmed"),
            lt(subscriptions.createdAt, before),
          ),
        )
        .returning({ id: subscriptions.id });

      return c.json({ deleted: gone.length });
    },
  );

  /**
   * Pruning what was counted.
   *
   * Views and clicks are the rows that grow without limit — a few per message
   * per campaign, kept forever. A business that has stopped looking at last
   * year's open rate is paying to store it.
   */
  ctx.app.post(
    "/api/newsletter/maintenance/analytics",
    requireSession(),
    requirePermission({ newsletter: ["delete"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const body = (await c.req.json().catch(() => ({}))) as {
        what?: string;
        before?: string;
      };
      const before = cutoff(body.before, 365);
      if (!before) {
        return c.json({ error: "choose a date that has already passed" }, 400);
      }

      let deleted = 0;
      if (body.what === "views" || body.what === "all") {
        const gone = await db
          .delete(campaignViews)
          .where(
            and(
              eq(campaignViews.organizationId, orgId),
              lt(campaignViews.at, before),
            ),
          )
          .returning({ id: campaignViews.id });
        deleted += gone.length;
      }
      if (body.what === "clicks" || body.what === "all") {
        const gone = await db
          .delete(campaignClicks)
          .where(
            and(
              eq(campaignClicks.organizationId, orgId),
              lt(campaignClicks.at, before),
            ),
          )
          .returning({ id: campaignClicks.id });
        deleted += gone.length;
      }
      if (
        deleted === 0 &&
        !["views", "clicks", "all"].includes(body.what ?? "")
      ) {
        return c.json({ error: "say which: views, clicks or all" }, 400);
      }

      return c.json({ deleted });
    },
  );

  /**
   * Taking the counts out before deleting them.
   *
   * A business tidying up should be able to keep what it is removing. Without
   * this, "delete views older than a year" is a decision that cannot be undone
   * and cannot be checked afterwards.
   */
  ctx.app.get(
    "/api/newsletter/maintenance/export.csv",
    requireSession(),
    requirePermission({ newsletter: ["read"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const what = asChoice(
        c.req.query("what"),
        "what",
        ["views", "clicks"],
        "views",
      );
      const from = cutoff(c.req.query("from"), 365);
      if (!from) {
        return c.json({ error: "choose a date that has already passed" }, 400);
      }

      if (what === "clicks") {
        const rows = await db
          .select({
            campaignId: campaignClicks.campaignId,
            url: campaignClicks.url,
            at: campaignClicks.at,
          })
          .from(campaignClicks)
          .where(
            and(
              eq(campaignClicks.organizationId, orgId),
              // `at()`: a Date inside a raw template reaches the driver
              // untyped and throws before Postgres sees the query.
              sql`${campaignClicks.at} >= ${at(from)}`,
            ),
          );
        return c.body(
          toCsv(
            ["campaign", "url", "at"],
            rows.map((r) => [r.campaignId, r.url, r.at.toISOString()]),
          ),
          200,
          csvDownload("newsletter-clicks.csv"),
        );
      }

      const rows = await db
        .select({ campaignId: campaignViews.campaignId, at: campaignViews.at })
        .from(campaignViews)
        .where(
          and(
            eq(campaignViews.organizationId, orgId),
            sql`${campaignViews.at} >= ${at(from)}`,
          ),
        );
      return c.body(
        toCsv(
          ["campaign", "at"],
          rows.map((r) => [r.campaignId, r.at.toISOString()]),
        ),
        200,
        csvDownload("newsletter-views.csv"),
      );
    },
  );

  /**
   * Giving the database its space back.
   *
   * `VACUUM ANALYZE`, not `VACUUM FULL`. Plain vacuum reclaims space for reuse
   * and refreshes the planner's statistics while readers and writers carry on
   * — it does not take an exclusive lock. `FULL` rewrites the table and locks
   * it against everything, which on a large mailing list means an outage, so
   * it is deliberately not offered here.
   *
   * Only this module's tables. A newsletter screen has no business vacuuming
   * the invoices.
   */
  ctx.app.post(
    "/api/newsletter/maintenance/vacuum",
    requireSession(),
    requirePermission({ newsletter: ["update"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      /**
       * Refused unless somebody has turned it on.
       *
       * The setting is the safety. Vacuuming is quick on a small list and slow
       * on a large one, and a button that works without anybody having agreed
       * to that is a button pressed at the worst possible moment.
       */
      const settings = await settingsFor(orgId);
      if (!settings.vacuumEnabled) {
        return c.json({ error: "turn vacuuming on in Settings first" }, 409);
      }

      try {
        // Named one at a time rather than built from input: this is the one
        // place a table name reaches SQL, and it is never going to come from
        // a request.
        for (const table of VACUUM_TABLES) {
          await db.execute(sql.raw(`VACUUM (ANALYZE) ${table}`));
        }
        await db
          .update(newsletterSettings)
          .set({ vacuumLastRunAt: new Date() })
          .where(eq(newsletterSettings.organizationId, orgId));
        return c.json({ ok: true });
      } catch (err) {
        // Managed Postgres sometimes refuses this to unprivileged roles, and
        // that is worth saying rather than swallowing.
        return c.json(
          {
            error:
              err instanceof Error ? err.message : "the database refused that",
          },
          400,
        );
      }
    },
  );
}
