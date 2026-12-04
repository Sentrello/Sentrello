import { randomBytes, timingSafeEqual } from "node:crypto";
import {
  activeOrganizationId,
  requirePermission,
  requireSession,
} from "@sentrello/auth/hono";
import {
  and,
  asc,
  db,
  desc,
  eq,
  gte,
  inArray,
  lte,
  schema,
  sql,
} from "@sentrello/db";
import { dayIn } from "@sentrello/db/day";
import { asFlag } from "@sentrello/db/request-values";
import { asText } from "@sentrello/db/text-columns";
import { dayFrom, timezoneFor } from "@sentrello/db/timezone";
import { calendarDay, callerKey, rateLimit } from "@sentrello/module-sdk";
import type { ModuleContext, RouteContext } from "@sentrello/module-sdk";
import type { ModuleOnly } from "./helpers";
import { ownedProject } from "./projects";
import {
  aiMentions,
  aiPrompts,
  audits,
  backlinkSnapshots,
  keywords,
  projects,
  rankings,
  reports,
} from "./schema";

/**
 * What an agency sends a client at the end of the month.
 *
 * The reason an agency buys this rather than doing it in a spreadsheet, and
 * the one thing here that a client — somebody with no account and no interest
 * in software — actually looks at.
 *
 * **A report is frozen when it is made.** Everything on it is copied into the
 * row rather than queried when it is opened. A report is a statement about a
 * month, and one that changed when next month's rankings arrived would be a
 * document nobody could refer back to — the client would open March's report
 * in June and find different numbers than the ones they were sent.
 */
export function registerReports(ctx: ModuleContext, moduleOnly: ModuleOnly) {
  ctx.app.get(
    "/api/seo/reports",
    requireSession(),
    requirePermission({ seo: ["read"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const project = await ownedProject(orgId, c.req.query("projectId"));
      if (!project) return c.json({ error: "not found" }, 404);

      const rows = await db
        .select({
          id: reports.id,
          title: reports.title,
          fromDate: reports.fromDate,
          toDate: reports.toDate,
          createdAt: reports.createdAt,
          shared: sql<boolean>`${reports.shareToken} is not null`,
          shareToken: reports.shareToken,
        })
        .from(reports)
        .where(
          and(
            eq(reports.organizationId, orgId),
            eq(reports.projectId, project.id),
          ),
        )
        .orderBy(desc(reports.createdAt))
        .limit(50);

      return c.json({ reports: rows });
    },
  );

  ctx.app.post(
    "/api/seo/reports",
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

      // A report covers days, and "to today" means the business's today — not
      // the instant the button was pressed, which cut the last day in half.
      const toDate = body.toDate
        ? dayFrom(body.toDate)
        : dayIn(new Date(), await timezoneFor(orgId));
      const fromDate = body.fromDate
        ? dayFrom(body.fromDate)
        : toDate && new Date(toDate.getTime() - 30 * 86_400_000);
      if (!fromDate || !toDate) {
        return c.json({ error: "that is not a date" }, 400);
      }
      if (fromDate >= toDate) {
        return c.json({ error: "the period ends before it begins" }, 400);
      }

      const content = await gather(orgId, project.id, fromDate, toDate);

      const [made] = await db
        .insert(reports)
        .values({
          organizationId: orgId,
          projectId: project.id,
          title:
            asText(body.title, "title").trim().slice(0, 160) ||
            `${project.name}, ${monthName(fromDate)}`,
          fromDate,
          toDate,
          // Cast because the column is a loose JSON bag by design: what a
          // report holds is frozen at the moment it is made, and pinning the
          // column to today's shape would break every report already written
          // the first time a figure is added.
          content: content as unknown as Record<string, unknown>,
          createdBy: c.get("session").user.id,
        })
        .returning();

      return c.json({ report: made }, 201);
    },
  );

  /**
   * Making it openable by somebody without an account.
   *
   * A separate act from making it, because a report is written and read before
   * it is sent — and a draft that is reachable by anybody who guesses a uuid
   * is a client's figures on the open internet.
   */
  ctx.app.post(
    "/api/seo/reports/:id/share",
    requireSession(),
    requirePermission({ seo: ["update"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const body = (await c.req.json().catch(() => ({}))) as Record<
        string,
        unknown
      >;

      /**
       * Long enough not to be guessed, and revocable.
       *
       * The token is the whole credential — whoever holds the link sees the
       * report — so it is 32 bytes of randomness rather than an id, and
       * un-sharing sets it back to null so a link that got out stops working.
       */
      const shareToken = !asFlag(body.shared, "shared", true)
        ? null
        : randomBytes(24).toString("base64url");

      const [saved] = await db
        .update(reports)
        .set({ shareToken })
        .where(
          and(
            eq(reports.id, c.req.param("id") ?? ""),
            eq(reports.organizationId, orgId),
          ),
        )
        .returning();
      if (!saved) return c.json({ error: "not found" }, 404);

      return c.json({ shareToken: saved.shareToken });
    },
  );

  ctx.app.delete(
    "/api/seo/reports/:id",
    requireSession(),
    requirePermission({ seo: ["delete"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const [gone] = await db
        .delete(reports)
        .where(
          and(
            eq(reports.id, c.req.param("id") ?? ""),
            eq(reports.organizationId, orgId),
          ),
        )
        .returning();
      if (!gone) return c.json({ error: "not found" }, 404);
      return c.json({ ok: true });
    },
  );

  /**
   * The client's own view: a page, no account, no navigation.
   *
   * The one route in this module that answers a stranger. What stands in for a
   * session is the token in the address, compared in constant time — a report
   * is a client's commercial position and the link gets forwarded.
   */
  ctx.app.get("/seo-report/:token", async (c: RouteContext) => {
    const given = c.req.param("token") ?? "";
    if (given.length < 20) return c.notFound();
    // Every guess pays for a comparison against every shared report, so the
    // guesses are counted. Found 10 October 2026.
    if (!rateLimit(`seo-report:${callerKey(c)}`, 60, 60_000).allowed) {
      return c.text("Too many requests. Try again in a minute.", 429);
    }

    /**
     * Every token compared, and none of them early-returned on.
     *
     * An instance has a handful of shared reports. Comparing them all in
     * constant time costs nothing measurable and means the time taken says
     * nothing about which one matched, or whether any did.
     */
    // The tokens alone: the report itself is read once, for the one that matched.
    const shared = await db
      .select({ id: reports.id, shareToken: reports.shareToken })
      .from(reports)
      .where(sql`${reports.shareToken} is not null`);

    let matched: string | null = null;
    for (const row of shared) {
      const expected = Buffer.from(row.shareToken ?? "");
      const offered = Buffer.from(given);
      if (expected.length !== offered.length) {
        timingSafeEqual(expected, expected);
        continue;
      }
      if (timingSafeEqual(expected, offered)) matched = row.id;
    }
    if (!matched) return c.notFound();
    /*
     * Not for a project archived since. Archiving a client's site is how a
     * business says it no longer works on it, and the link it once sent that
     * client went on showing its figures to whoever it was forwarded to.
     */
    const [found] = await db
      .select()
      .from(reports)
      .where(
        and(
          eq(reports.id, matched),
          sql`exists (select 1 from ${projects} where ${projects.id} = ${reports.projectId} and ${projects.archivedAt} is null)`,
        ),
      )
      .limit(1);
    if (!found) return c.notFound();

    const [org] = await db
      .select({ name: schema.organizations.name })
      .from(schema.organizations)
      .where(eq(schema.organizations.id, found.organizationId))
      .limit(1);

    return c.html(
      page(found, org?.name ?? null),
      200,
      // A client's commercial position is not for a search index.
      { "x-robots-tag": "noindex, nofollow" },
    );
  });
}

interface Content {
  keywords: {
    keyword: string;
    position: number | null;
    was: number | null;
    volume: number | null;
  }[];
  summary: {
    tracked: number;
    improved: number;
    declined: number;
    topThree: number;
    topTen: number;
    averagePosition: number | null;
  };
  backlinks: { backlinks: number; referringDomains: number } | null;
  audit: { crawledPages: number; errors: number; warnings: number } | null;
  ai: { prompt: string; mentioned: boolean }[];
}

/**
 * The month's figures, read once and frozen.
 *
 * Positions are taken as they stood at each end of the period rather than as
 * they are now, because the report is about what happened between two dates —
 * and "where it is today" is a different question that the screens answer.
 */
async function gather(
  organizationId: string,
  projectId: string,
  fromDate: Date,
  toDate: Date,
): Promise<Content> {
  const tracked = await db
    .select()
    .from(keywords)
    .where(
      and(
        eq(keywords.organizationId, organizationId),
        eq(keywords.projectId, projectId),
        eq(keywords.tracked, true),
      ),
    );

  const rows: Content["keywords"] = [];
  let improved = 0;
  let declined = 0;
  let topThree = 0;
  let topTen = 0;
  let ranked = 0;
  let positionTotal = 0;

  /*
   * Each keyword's position at either end of the period, two queries for the
   * lot rather than two per keyword.
   */
  const theirs = inArray(
    rankings.keywordId,
    db
      .select({ id: keywords.id })
      .from(keywords)
      .where(
        and(
          eq(keywords.organizationId, organizationId),
          eq(keywords.projectId, projectId),
          eq(keywords.tracked, true),
        ),
      ),
  );
  const [latestRows, firstRows] = await Promise.all([
    db
      .selectDistinctOn([rankings.keywordId], {
        keywordId: rankings.keywordId,
        position: rankings.position,
      })
      .from(rankings)
      .where(and(theirs, lte(rankings.checkedAt, toDate)))
      .orderBy(rankings.keywordId, desc(rankings.checkedAt)),
    /**
     * Where it stood at the start, not the check before last.
     *
     * A keyword checked daily and one checked monthly have to be compared over
     * the same period, or a monthly report would show a day's movement for one
     * and a month's for the other.
     */
    db
      .selectDistinctOn([rankings.keywordId], {
        keywordId: rankings.keywordId,
        position: rankings.position,
      })
      .from(rankings)
      .where(and(theirs, gte(rankings.checkedAt, fromDate)))
      .orderBy(rankings.keywordId, asc(rankings.checkedAt)),
  ]);
  const latestBy = new Map(latestRows.map((r) => [r.keywordId, r]));
  const firstBy = new Map(firstRows.map((r) => [r.keywordId, r]));

  for (const keyword of tracked) {
    const latest = latestBy.get(keyword.id);
    const first = firstBy.get(keyword.id);

    const position = latest?.position ?? null;
    const was = first?.position ?? null;

    if (position !== null) {
      ranked += 1;
      positionTotal += position;
      if (position <= 3) topThree += 1;
      if (position <= 10) topTen += 1;
    }
    if (position !== null && was !== null) {
      if (position < was) improved += 1;
      if (position > was) declined += 1;
    }

    rows.push({
      keyword: keyword.keyword,
      position,
      was,
      volume: keyword.volume,
    });
  }

  const [links] = await db
    .select()
    .from(backlinkSnapshots)
    .where(
      and(
        eq(backlinkSnapshots.projectId, projectId),
        lte(backlinkSnapshots.takenAt, toDate),
      ),
    )
    .orderBy(desc(backlinkSnapshots.takenAt))
    .limit(1);

  const [audit] = await db
    .select()
    .from(audits)
    .where(and(eq(audits.projectId, projectId), lte(audits.startedAt, toDate)))
    .orderBy(desc(audits.startedAt))
    .limit(1);

  const prompts = await db
    .select()
    .from(aiPrompts)
    .where(eq(aiPrompts.projectId, projectId));
  const ai: Content["ai"] = [];
  for (const prompt of prompts) {
    const [mention] = await db
      .select()
      .from(aiMentions)
      .where(
        and(
          eq(aiMentions.promptId, prompt.id),
          lte(aiMentions.checkedAt, toDate),
        ),
      )
      .orderBy(desc(aiMentions.checkedAt))
      .limit(1);
    if (mention) {
      ai.push({ prompt: prompt.prompt, mentioned: mention.mentioned });
    }
  }

  return {
    // Best first, and the ones with no position last: a client reads the top
    // of the table and stops.
    keywords: rows.sort(
      (a, b) => (a.position ?? 9_999) - (b.position ?? 9_999),
    ),
    summary: {
      tracked: tracked.length,
      improved,
      declined,
      topThree,
      topTen,
      averagePosition: ranked > 0 ? positionTotal / ranked : null,
    },
    backlinks: links
      ? {
          backlinks: links.backlinks,
          referringDomains: links.referringDomains,
        }
      : null,
    audit: audit
      ? {
          crawledPages: audit.crawledPages,
          errors: audit.errors,
          warnings: audit.warnings,
        }
      : null,
    ai,
  };
}

function monthName(date: Date): string {
  // The month a report covers is a calendar fact, not a moment — and the
  // boundary it is built from sits on midnight UTC, so formatting it in the
  // server's own zone named the month before for half the world.
  return calendarDay(date, "en", { month: "long", year: "numeric" });
}

/**
 * The page a client opens.
 *
 * Plain HTML with the styles inside it and nothing fetched from anywhere —
 * this is opened on a phone, forwarded, and printed to PDF, and every one of
 * those breaks the moment it needs a stylesheet from a server the reader
 * cannot reach.
 *
 * **White-label**: the business's own name at the top and ours nowhere. An
 * agency sending this to a client is not advertising their supplier.
 */
function page(
  report: typeof reports.$inferSelect,
  businessName: string | null,
): string {
  const content = (report.content ?? {}) as unknown as Content;
  const summary = content.summary ?? {
    tracked: 0,
    improved: 0,
    declined: 0,
    topThree: 0,
    topTen: 0,
    averagePosition: null,
  };

  const movement = (row: Content["keywords"][number]) => {
    if (row.position === null) return "not ranking";
    if (row.was === null) return "new";
    const moved = row.was - row.position;
    if (moved === 0) return "no change";
    // Up seven, not minus seven: the number got smaller and the client is
    // doing better.
    return moved > 0 ? `up ${moved}` : `down ${-moved}`;
  };

  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow">
<title>${escapeHtml(report.title)}</title>
<style>
  :root { color-scheme: light }
  body{font:16px/1.6 system-ui,-apple-system,Segoe UI,sans-serif;margin:0;background:#f8fafc;color:#0f172a}
  main{max-width:52rem;margin:0 auto;padding:2rem 1.25rem 4rem}
  h1{font-size:1.6rem;margin:0 0 .25rem}
  .period{color:#64748b;margin:0 0 2rem}
  .figures{display:grid;grid-template-columns:repeat(auto-fit,minmax(9rem,1fr));gap:.75rem;margin-bottom:2rem}
  .figure{background:#fff;border-radius:10px;padding:1rem}
  .figure span{display:block;color:#64748b;font-size:.85rem}
  .figure strong{font-size:1.5rem;font-weight:600}
  h2{font-size:1.05rem;margin:2rem 0 .5rem}
  table{width:100%;border-collapse:collapse;background:#fff;border-radius:10px;overflow:hidden}
  th,td{text-align:left;padding:.6rem .75rem;border-bottom:1px solid #e2e8f0;font-size:.95rem}
  th{color:#64748b;font-weight:500;font-size:.85rem}
  tr:last-child td{border-bottom:0}
  td.n{text-align:right;font-variant-numeric:tabular-nums}
  .up{color:#15803d}.down{color:#b91c1c}
  footer{color:#64748b;font-size:.85rem;margin-top:3rem}
  @media print{body{background:#fff}.figure,table{border:1px solid #e2e8f0}}
</style></head>
<body><main>
<h1>${escapeHtml(report.title)}</h1>
<p class="period">${escapeHtml(businessName ?? "")}${businessName ? " · " : ""}${report.fromDate.toISOString().slice(0, 10)} to ${report.toDate.toISOString().slice(0, 10)}</p>

<div class="figures">
  <div class="figure"><span>Keywords tracked</span><strong>${summary.tracked}</strong></div>
  <div class="figure"><span>Improved</span><strong>${summary.improved}</strong></div>
  <div class="figure"><span>In the top 3</span><strong>${summary.topThree}</strong></div>
  <div class="figure"><span>In the top 10</span><strong>${summary.topTen}</strong></div>
  <div class="figure"><span>Average position</span><strong>${
    summary.averagePosition === null ? "—" : summary.averagePosition.toFixed(1)
  }</strong></div>
</div>

<h2>Keywords</h2>
<table><thead><tr><th>Keyword</th><th class="n">Position</th><th class="n">Movement</th><th class="n">Searches</th></tr></thead>
<tbody>
${(content.keywords ?? [])
  .slice(0, 200)
  .map((row) => {
    const moved = movement(row);
    const tone = moved.startsWith("up")
      ? "up"
      : moved.startsWith("down")
        ? "down"
        : "";
    return `<tr><td>${escapeHtml(row.keyword)}</td><td class="n">${row.position ?? "—"}</td><td class="n ${tone}">${moved}</td><td class="n">${row.volume ?? "—"}</td></tr>`;
  })
  .join("\n")}
</tbody></table>

${
  content.backlinks
    ? `<h2>Links to the site</h2>
<div class="figures">
  <div class="figure"><span>Links</span><strong>${content.backlinks.backlinks}</strong></div>
  <div class="figure"><span>Sites linking</span><strong>${content.backlinks.referringDomains}</strong></div>
</div>`
    : ""
}

${
  content.audit
    ? `<h2>The site itself</h2>
<div class="figures">
  <div class="figure"><span>Pages checked</span><strong>${content.audit.crawledPages}</strong></div>
  <div class="figure"><span>Problems</span><strong>${content.audit.errors}</strong></div>
  <div class="figure"><span>Worth looking at</span><strong>${content.audit.warnings}</strong></div>
</div>`
    : ""
}

${
  (content.ai ?? []).length > 0
    ? `<h2>What AI assistants say</h2>
<table><thead><tr><th>When somebody asks</th><th class="n">You are mentioned</th></tr></thead><tbody>
${content.ai
  .map(
    (row) =>
      `<tr><td>${escapeHtml(row.prompt)}</td><td class="n">${row.mentioned ? "yes" : "not yet"}</td></tr>`,
  )
  .join("\n")}
</tbody></table>`
    : ""
}

<footer>Prepared ${report.createdAt.toISOString().slice(0, 10)}${businessName ? ` by ${escapeHtml(businessName)}` : ""}.</footer>
</main></body></html>`;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}
