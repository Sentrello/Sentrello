import {
  activeOrganizationId,
  requirePermission,
  requireSession,
} from "@sentrello/auth/hono";
import { and, db, desc, eq, isNull, sql } from "@sentrello/db";
import { putAway } from "@sentrello/db/modules";
import { asWholeNumber } from "@sentrello/db/request-values";
import type { ModuleContext, RouteContext } from "@sentrello/module-sdk";
import type { ModuleOnly } from "./helpers";
import { ownedProject } from "./projects";
import { auditIssues, audits, projects } from "./schema";
import { money, sourceFor, spend } from "./source";

/**
 * Crawling a site and saying what is wrong with it.
 *
 * The slowest thing this module does — a few hundred pages takes minutes — so
 * it is started and then collected, rather than made to happen inside a
 * request that would time out.
 *
 * What it is *not* is a second opinion. The provider already ran a hundred and
 * forty checks; re-deriving any of them here would be a worse crawler with a
 * different answer. What this does is keep the ones that change whether a page
 * ranks or whether a person can read it, and throw the rest away — a list of a
 * hundred problems is a list that gets closed.
 */
/**
 * How many findings one crawl keeps, worst first.
 *
 * Known limit: a crawl that finds more keeps the errors and drops notices
 * first; the counts on the audit row are taken before the cut, so the totals
 * stay true. The read below asks for the same number in the same order — it
 * read 2,000 in no order, so a big crawl's grouped list lost findings, errors
 * among them, while the header still counted them.
 */
const ISSUES_KEPT = 5_000;
const SEVERITY_RANK: Record<string, number> = {
  error: 0,
  warning: 1,
  notice: 2,
};
const worstFirst = sql`case ${auditIssues.severity} when 'error' then 0 when 'warning' then 1 when 'notice' then 2 else 3 end`;

export function registerAudit(ctx: ModuleContext, moduleOnly: ModuleOnly) {
  /**
   * Every quarter of an hour, collect whatever has finished.
   *
   * Polling rather than a callback: a self-hosted instance behind a firewall
   * has no address the provider could call back on, and a feature that only
   * worked for businesses with a public IP would be a feature half of them
   * would report as broken.
   */
  ctx.registerJob({
    name: "seo-audit-collect",
    cron: "*/15 * * * *",
    handler: async () => {
      if (!ctx.entitled({ module: "seo" })) return { skipped: "not entitled" };
      return collectRunning();
    },
  });

  ctx.app.get(
    "/api/seo/audits",
    requireSession(),
    requirePermission({ seo: ["read"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const project = await ownedProject(orgId, c.req.query("projectId"));
      if (!project) return c.json({ error: "not found" }, 404);

      return c.json({
        audits: await db
          .select()
          .from(audits)
          .where(
            and(
              eq(audits.organizationId, orgId),
              eq(audits.projectId, project.id),
            ),
          )
          .orderBy(desc(audits.startedAt))
          .limit(50),
      });
    },
  );

  ctx.app.get(
    "/api/seo/audits/:id",
    requireSession(),
    requirePermission({ seo: ["read"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const id = c.req.param("id") ?? "";
      const [audit] = await db
        .select()
        .from(audits)
        .where(and(eq(audits.id, id), eq(audits.organizationId, orgId)))
        .limit(1);
      if (!audit) return c.json({ error: "not found" }, 404);

      const issues = await db
        .select()
        .from(auditIssues)
        .where(eq(auditIssues.auditId, id))
        .orderBy(worstFirst, auditIssues.id)
        .limit(ISSUES_KEPT);

      /**
       * Grouped by problem, not by page.
       *
       * "Forty pages have no description" is one thing to fix. Forty rows
       * saying the same thing is a list somebody scrolls past — and the two
       * are the same data arranged for a person rather than for a database.
       */
      const grouped = new Map<
        string,
        { code: string; severity: string; pages: string[] }
      >();
      for (const issue of issues) {
        const found = grouped.get(issue.code);
        if (found) found.pages.push(issue.url);
        else {
          grouped.set(issue.code, {
            code: issue.code,
            severity: issue.severity,
            pages: [issue.url],
          });
        }
      }

      const order = { error: 0, warning: 1, notice: 2 } as Record<
        string,
        number
      >;
      return c.json({
        audit,
        issues: [...grouped.values()].sort(
          (a, b) =>
            (order[a.severity] ?? 3) - (order[b.severity] ?? 3) ||
            b.pages.length - a.pages.length,
        ),
      });
    },
  );

  ctx.app.post(
    "/api/seo/audits",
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

      const [running] = await db
        .select({ id: audits.id })
        .from(audits)
        .where(and(eq(audits.projectId, project.id), isNull(audits.finishedAt)))
        .limit(1);
      if (running) {
        // Two crawls of one site at once is two bills for one answer.
        return c.json(
          { error: "a crawl of this site is already running" },
          409,
        );
      }

      /**
       * Bounded, because this is charged per page.
       *
       * A business that typed a hundred thousand would get a bill for fifteen
       * dollars and a list nothing can display. Ten thousand is more pages
       * than any site this product is sold to.
       */
      const maxPages = Math.min(
        Math.max(asWholeNumber(body.maxPages, "maxPages", 200), 1),
        10_000,
      );

      const source = await sourceFor(orgId);
      if ("error" in source) return c.json({ error: source.error }, 409);

      const out = await spend(
        orgId,
        source,
        "audit",
        project.domain,
        project.id,
        (provider) => provider.startAudit(project.domain, maxPages),
      );
      if ("error" in out) {
        return c.json({ error: out.error }, out.overCap ? 402 : 502);
      }

      const [audit] = await db
        .insert(audits)
        .values({
          organizationId: orgId,
          projectId: project.id,
          reference: out.result.reference,
          maxPages,
        })
        .returning();

      return c.json(
        { audit, cost: money(out.costMicros), costMicros: out.costMicros },
        201,
      );
    },
  );
}

/**
 * Whatever has finished since the last look.
 *
 * Every unfinished audit on the instance, across every business. A crawl that
 * finished at four in the morning is on the screen when somebody opens it at
 * nine, without anybody having to press anything.
 */
export async function collectRunning(): Promise<{
  collected: number;
  waiting: number;
}> {
  const running = await db
    .select({ audit: audits, archivedAt: projects.archivedAt })
    .from(audits)
    .innerJoin(projects, eq(projects.id, audits.projectId))
    .where(isNull(audits.finishedAt));

  let collected = 0;
  let waiting = 0;
  const away = new Map<string, boolean>();

  for (const { audit, archivedAt } of running) {
    if (!audit.reference) continue;

    /**
     * A crawl that never finishes is stopped rather than polled for ever.
     *
     * The provider has failed, or the site refused the crawler. Either way,
     * asking every quarter of an hour until the end of time costs money and
     * leaves a row on the screen saying "running" that never changes.
     */
    if (Date.now() - audit.startedAt.getTime() > 24 * 60 * 60 * 1000) {
      await db
        .update(audits)
        .set({
          finishedAt: new Date(),
          lastError:
            "the crawl did not finish within a day and was given up on",
        })
        .where(eq(audits.id, audit.id));
      continue;
    }

    /*
     * Not asked of the provider for a project archived since, or a business
     * that put SEO away under Modules: each look is a call the business pays
     * for, and both said stop. Still given up on after a day, above, so the
     * row does not read "running" for ever if either comes back.
     */
    if (archivedAt) continue;
    if (!away.has(audit.organizationId)) {
      away.set(
        audit.organizationId,
        await putAway(audit.organizationId, "seo"),
      );
    }
    if (away.get(audit.organizationId)) continue;

    const source = await sourceFor(audit.organizationId);
    if ("error" in source) continue;

    const out = await spend(
      audit.organizationId,
      source,
      "audit",
      "collect",
      audit.projectId,
      (provider) => provider.collectAudit(audit.reference as string),
    );
    if ("error" in out) {
      await db
        .update(audits)
        .set({ lastError: out.error })
        .where(eq(audits.id, audit.id));
      continue;
    }

    if (!out.result.finished) {
      waiting += 1;
      await db
        .update(audits)
        .set({ crawledPages: out.result.crawledPages, lastError: null })
        .where(eq(audits.id, audit.id));
      continue;
    }

    if (out.result.issues.length > 0) {
      await db.insert(auditIssues).values(
        out.result.issues
          .toSorted(
            (a, b) =>
              (SEVERITY_RANK[a.severity] ?? 3) -
              (SEVERITY_RANK[b.severity] ?? 3),
          )
          .slice(0, ISSUES_KEPT)
          .map((issue) => ({
            auditId: audit.id,
            url: issue.url,
            code: issue.code,
            severity: issue.severity,
            detail: issue.detail,
          })),
      );
    }

    const counted = (severity: string) =>
      out.result.issues.filter((issue) => issue.severity === severity).length;

    await db
      .update(audits)
      .set({
        finishedAt: new Date(),
        crawledPages: out.result.crawledPages,
        errors: counted("error"),
        warnings: counted("warning"),
        notices: counted("notice"),
        lastError: null,
      })
      .where(eq(audits.id, audit.id));
    collected += 1;
  }

  return { collected, waiting };
}
