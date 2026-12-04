import {
  activeOrganizationId,
  requirePermission,
  requireSession,
} from "@sentrello/auth/hono";
import { and, asc, db, eq, gte, sql } from "@sentrello/db";
import { putAway } from "@sentrello/db/modules";
import type { ModuleContext, RouteContext } from "@sentrello/module-sdk";
import type { ModuleOnly } from "./helpers";
import { ownedProject } from "./projects";
import { domainOf } from "./provider";
import { keywords, projects, rankings } from "./schema";
import { money, sourceFor, spend } from "./source";

/**
 * Where a site stands, checked on a schedule.
 *
 * This is the module's recurring cost and almost all of its volume: a hundred
 * keywords checked daily is three thousand paid calls a month, against a
 * handful for everything else put together. So the two things that matter here
 * are not features — they are that nothing is checked more often than the
 * business asked for, and that a check which fails does not silently stop.
 */
export function registerTracking(ctx: ModuleContext, moduleOnly: ModuleOnly) {
  /**
   * Overnight, once.
   *
   * Early, because a business looking at rankings over breakfast wants
   * yesterday's answer rather than the day before's — and because search
   * results move less at four in the morning, so a daily line is comparing
   * like with like.
   */
  ctx.registerJob({
    name: "seo-rank-tracking",
    cron: "10 4 * * *",
    handler: async () => {
      if (!ctx.entitled({ module: "seo" })) return { skipped: "not entitled" };
      return trackEverything();
    },
  });

  ctx.app.get(
    "/api/seo/rankings",
    requireSession(),
    requirePermission({ seo: ["read"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const project = await ownedProject(orgId, c.req.query("projectId"));
      if (!project) return c.json({ error: "not found" }, 404);

      /*
       * Three years, which is what is kept.
       *
       * The ceiling was two and the retention policy keeps 1095 days, so the
       * third year was stored, paid for, and unaskable. A ceiling below what
       * the database holds is a slower way of deleting it.
       */
      const days = Math.min(
        Math.max(Number(c.req.query("days") ?? 90), 1),
        1095,
      );
      const from = new Date(Date.now() - days * 86_400_000);

      const rows = await db
        .select({
          keywordId: rankings.keywordId,
          keyword: keywords.keyword,
          checkedAt: rankings.checkedAt,
          position: rankings.position,
          url: rankings.url,
        })
        .from(rankings)
        .innerJoin(keywords, eq(keywords.id, rankings.keywordId))
        .where(
          and(
            eq(rankings.organizationId, orgId),
            eq(keywords.projectId, project.id),
            gte(rankings.checkedAt, from),
          ),
        )
        .orderBy(asc(rankings.checkedAt));

      return c.json({ rankings: rows });
    },
  );

  /**
   * Checking now, rather than waiting for tonight.
   *
   * `seo:create` because it spends money. A business that has just fixed a
   * page wants to know today, and telling them to wait until tomorrow is how a
   * tool stops being opened.
   */
  ctx.app.post(
    "/api/seo/rankings/check",
    requireSession(),
    requirePermission({ seo: ["create"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const body = (await c.req.json().catch(() => ({}))) as Record<
        string,
        unknown
      >;
      const project = await ownedProject(orgId, body.projectId);
      if (!project) return c.json({ error: "not found" }, 404);

      const due = await db
        .select()
        .from(keywords)
        .where(
          and(
            eq(keywords.organizationId, orgId),
            eq(keywords.projectId, project.id),
            eq(keywords.tracked, true),
          ),
        );
      if (due.length === 0) {
        return c.json({ error: "nothing on this site is being tracked" }, 400);
      }

      const run = await checkKeywords(orgId, project, due);
      if ("error" in run) {
        return c.json({ error: run.error }, run.overCap ? 402 : 502);
      }
      return c.json({
        checked: run.checked,
        failed: run.failed,
        cost: money(run.costMicros),
        costMicros: run.costMicros,
      });
    },
  );
}

type Project = typeof projects.$inferSelect;
type Keyword = typeof keywords.$inferSelect;

export interface Run {
  checked: number;
  failed: number;
  costMicros: number;
}

/**
 * One project's keywords, checked and written down.
 *
 * Sequential rather than parallel, deliberately. Ten simultaneous requests
 * would be faster and would also mean ten calls already in flight when the
 * spending cap is reached — the cap is checked before each call, and a burst
 * makes it advisory.
 */
export async function checkKeywords(
  organizationId: string,
  project: Project,
  due: Keyword[],
): Promise<Run | { error: string; overCap?: true }> {
  const source = await sourceFor(organizationId);
  if ("error" in source) return { error: source.error };

  const locale = {
    location: project.location ?? source.locale.location,
    language: project.language ?? source.locale.language,
    device: (project.device as "desktop" | "mobile") ?? "desktop",
  };

  let checked = 0;
  let failed = 0;
  let costMicros = 0;
  const site = domainOf(`https://${project.domain}`);

  for (const keyword of due) {
    const out = await spend(
      organizationId,
      source,
      "serp",
      keyword.keyword,
      project.id,
      (provider) => provider.serp(keyword.keyword, locale),
    );

    if ("error" in out) {
      // The cap stops the whole run: carrying on would spend past a limit the
      // business set, one keyword at a time.
      if (out.overCap) return { error: out.error, overCap: true };
      failed += 1;
      continue;
    }

    costMicros += out.costMicros;
    checked += 1;

    const mine = out.result.results.find(
      (result) => domainOf(result.url) === site,
    );

    await db.insert(rankings).values({
      organizationId,
      keywordId: keyword.id,
      checkedAt: out.result.checkedAt,
      /**
       * Null is not a hundred.
       *
       * A keyword the site does not rank for at all has no position, and
       * storing a sentinel would put it in every average and make a business
       * that added fifty new keywords look like it had collapsed.
       */
      position: mine?.position ?? null,
      url: mine?.url ?? null,
      kind: mine?.kind ?? null,
      /**
       * The top of the page as it stood.
       *
       * Kept so a fall can be explained rather than only noticed: dropping
       * from three to seven means something different when the four things
       * above are an AI answer and three competitors who were not there last
       * week.
       */
      topResults: out.result.results.slice(0, 10).map((result) => ({
        position: result.position,
        domain: result.domain,
        url: result.url,
        kind: result.kind,
      })),
    });
  }

  return { checked, failed, costMicros };
}

/**
 * Every business's tracked keywords that are due today.
 *
 * Due is decided per keyword from its own cadence and its own last check, not
 * from a shared clock: a keyword added on a Wednesday and set to weekly is
 * checked on Wednesdays, and a run that failed last night does not skip a week
 * because the calendar moved on.
 */
export async function trackEverything(): Promise<{
  organizations: number;
  checked: number;
  failed: number;
}> {
  const sites = await db
    .select()
    .from(projects)
    .where(sql`${projects.archivedAt} is null`);

  let organizations = 0;
  let checked = 0;
  let failed = 0;

  const byOrg = new Map<string, Project[]>();
  for (const project of sites) {
    byOrg.set(project.organizationId, [
      ...(byOrg.get(project.organizationId) ?? []),
      project,
    ]);
  }

  for (const [organizationId, theirs] of byOrg) {
    // A business that put SEO away under Modules is not still paying for it
    // overnight; the switch hid the screen, and the spend went on regardless.
    if (await putAway(organizationId, "seo")) continue;
    organizations += 1;
    for (const project of theirs) {
      const due = await dueKeywords(organizationId, project.id);
      if (due.length === 0) continue;

      const run = await checkKeywords(organizationId, project, due);
      if ("error" in run) {
        /**
         * One business's problem is not another's.
         *
         * A business over its cap, or with credentials that stopped working,
         * must not stop the overnight run for everybody else on the instance.
         */
        console.error(
          `[seo] ${project.domain}: rank tracking stopped — ${run.error}`,
        );
        continue;
      }
      checked += run.checked;
      failed += run.failed;
    }
  }

  return { organizations, checked, failed };
}

/** Tracked keywords whose cadence says today. */
async function dueKeywords(
  organizationId: string,
  projectId: string,
): Promise<Keyword[]> {
  const rows = await db.execute(sql`
    select k.*
    from seo.keywords k
    left join lateral (
      select checked_at
      from seo.rankings
      where keyword_id = k.id
      order by checked_at desc
      limit 1
    ) last on true
    where k.organization_id = ${organizationId}
      and k.project_id = ${projectId}
      and k.tracked
      and (
        last.checked_at is null
        or last.checked_at < now() - (
          case k.cadence
            when 'daily' then interval '20 hours'
            when 'monthly' then interval '29 days'
            else interval '6 days'
          end
        )
      )
  `);
  return rows as unknown as Keyword[];
}
