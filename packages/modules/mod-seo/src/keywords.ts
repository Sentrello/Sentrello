import {
  activeOrganizationId,
  requirePermission,
  requireSession,
} from "@sentrello/auth/hono";
import { and, asc, db, desc, eq, inArray, sql } from "@sentrello/db";
import {
  asChoice,
  asFlag,
  asTextOrNothing,
  asWholeNumber,
} from "@sentrello/db/request-values";
import { asText } from "@sentrello/db/text-columns";
import type { ModuleContext, RouteContext } from "@sentrello/module-sdk";
import { DEFAULT_THRESHOLD, cluster as clusterKeywords } from "./clustering";
import { type ModuleOnly, refuseUnwritable } from "./helpers";
import { ownedProject } from "./projects";
import { keywords, rankings } from "./schema";
import { money, sourceFor, spend } from "./source";

/**
 * Finding words worth writing for, and keeping the ones that are.
 *
 * Research and tracking are deliberately two things. A business looks at two
 * hundred keywords and tracks fifteen: tracking all of them would cost money
 * every day for a list nobody reads, and refusing to save the other hundred
 * and eighty-five would mean doing the research again next month.
 */
export function registerKeywords(ctx: ModuleContext, moduleOnly: ModuleOnly) {
  /**
   * Research: what else could this business rank for.
   *
   * Costs money, so it is `seo:create` rather than `seo:read` — the same rule
   * as everywhere else in the product, that a permission which only reads
   * cannot spend.
   */
  ctx.app.post(
    "/api/seo/keywords/research",
    requireSession(),
    requirePermission({ seo: ["create"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const body = (await c.req.json().catch(() => ({}))) as Record<
        string,
        unknown
      >;

      const seed = asText(body.seed, "seed").trim().slice(0, 200);
      if (!seed)
        return c.json({ error: "a word or phrase to start from" }, 400);

      const project = body.projectId
        ? await ownedProject(orgId, body.projectId)
        : null;
      if (body.projectId && !project) {
        return c.json({ error: "not found" }, 404);
      }

      const source = await sourceFor(orgId);
      if ("error" in source) return c.json({ error: source.error }, 409);

      // Bounded, because the provider charges per row returned and a business
      // that typed 100000 would pay for a list no screen can show.
      const limit = Math.min(
        Math.max(asWholeNumber(body.limit, "limit", 100), 10),
        1000,
      );

      const out = await spend(
        orgId,
        source,
        "keyword-ideas",
        seed,
        project?.id ?? null,
        (provider) =>
          provider.keywordIdeas(
            seed,
            {
              location: project?.location ?? source.locale.location,
              language: project?.language ?? source.locale.language,
              device: (project?.device as "desktop" | "mobile") ?? "desktop",
            },
            limit,
          ),
      );
      if ("error" in out) {
        return c.json({ error: out.error }, out.overCap ? 402 : 502);
      }

      return c.json({
        ideas: out.result.ideas,
        // What that cost, said every time rather than hidden in a monthly
        // total nobody opens.
        cost: money(out.costMicros),
        costMicros: out.costMicros,
      });
    },
  );

  /**
   * Which of these belong on one page.
   *
   * `seo:update` rather than `seo:create`, because it spends nothing: the
   * results it compares were already bought for rank tracking and are sitting
   * in the rankings table. A business that has tracked its keywords for a week
   * can group them for free, which is the point — the alternative products
   * charge for this because they fetch a search results page per keyword.
   */
  ctx.app.post(
    "/api/seo/keywords/cluster",
    requireSession(),
    requirePermission({ seo: ["update"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const body = (await c.req.json().catch(() => ({}))) as Record<
        string,
        unknown
      >;
      const project = await ownedProject(orgId, body.projectId);
      if (!project) return c.json({ error: "not found" }, 404);

      const threshold = Math.min(
        Math.max(
          asWholeNumber(body.threshold, "threshold", DEFAULT_THRESHOLD),
          1,
        ),
        10,
      );

      /**
       * The most recent results for each keyword, and only those.
       *
       * `distinct on` rather than everything ever checked: a keyword tracked
       * daily for a year would otherwise be compared on a page that has since
       * changed completely, and the grouping would describe last spring.
       */
      const rows = (await db.execute(sql`
        select k.id, k.keyword, k.volume, r.top_results as "topResults"
        from seo.keywords k
        left join lateral (
          select top_results
          from seo.rankings
          where keyword_id = k.id
          order by checked_at desc
          limit 1
        ) r on true
        where k.organization_id = ${orgId}
          and k.project_id = ${project.id}
      `)) as unknown as {
        id: string;
        keyword: string;
        volume: number | null;
        topResults: { domain: string }[] | null;
      }[];

      const clusters = clusterKeywords(
        rows.map((row) => ({
          id: row.id,
          keyword: row.keyword,
          volume: row.volume,
          domains: (row.topResults ?? []).map((result) => result.domain),
        })),
        threshold,
      );

      /**
       * Written onto the keywords, so the grouping survives the page reload.
       *
       * One statement per group rather than one per keyword: a business with
       * two hundred keywords in twenty groups is twenty writes, not two
       * hundred.
       */
      for (const group of clusters) {
        await db
          .update(keywords)
          .set({ cluster: group.label })
          .where(
            and(
              eq(keywords.organizationId, orgId),
              inArray(keywords.id, group.keywordIds),
            ),
          );
      }

      /**
       * And anything that could not be grouped loses its old label.
       *
       * A keyword whose results have changed since the last clustering would
       * otherwise keep a group it no longer belongs to, which is worse than
       * having none — it reads as a finding.
       */
      const grouped = new Set(clusters.flatMap((group) => group.keywordIds));
      const ungrouped = rows
        .map((row) => row.id)
        .filter((id) => !grouped.has(id));
      if (ungrouped.length > 0) {
        await db
          .update(keywords)
          .set({ cluster: null })
          .where(
            and(
              eq(keywords.organizationId, orgId),
              inArray(keywords.id, ungrouped),
            ),
          );
      }

      return c.json({
        clusters,
        /**
         * How many had nothing to compare, said plainly.
         *
         * A business that clusters before tracking anything gets no groups,
         * and the honest reason is that nobody has looked at the results yet.
         */
        unchecked: ungrouped.length,
      });
    },
  );

  ctx.app.get(
    "/api/seo/keywords",
    requireSession(),
    requirePermission({ seo: ["read"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const project = await ownedProject(orgId, c.req.query("projectId"));
      if (!project) return c.json({ error: "not found" }, 404);

      /**
       * The list machinery's contract: `q`, `sort`/`order` from an
       * allow-list, `page`/`perPage`, the `tracked` filter it always had,
       * and an answer of `{ keywords, total }`. The default sort keeps what
       * the screen always showed — tracked words first, alphabetical inside
       * each half — and only an explicit choice of another column gives that
       * grouping up.
       */
      const q = (c.req.query("q") ?? "").trim();
      const perPage = Math.min(
        100,
        Math.max(1, Number.parseInt(c.req.query("perPage") ?? "50", 10) || 50),
      );
      const page = Math.max(
        1,
        Number.parseInt(c.req.query("page") ?? "1", 10) || 1,
      );
      const direction = c.req.query("order") === "desc" ? desc : asc;
      const sortFields = {
        keyword: [desc(keywords.tracked), direction(keywords.keyword)],
        volume: [direction(keywords.volume), asc(keywords.keyword)],
        difficulty: [direction(keywords.difficulty), asc(keywords.keyword)],
      };
      const sortKey = c.req.query("sort") ?? "keyword";
      const ordering = Object.hasOwn(sortFields, sortKey)
        ? sortFields[sortKey as keyof typeof sortFields]
        : sortFields.keyword;

      const where = and(
        eq(keywords.organizationId, orgId),
        eq(keywords.projectId, project.id),
        ...(c.req.query("tracked") === "yes"
          ? [eq(keywords.tracked, true)]
          : []),
        ...(q
          ? [
              sql`(${keywords.keyword} ilike ${`%${q}%`} or ${keywords.tag} ilike ${`%${q}%`})`,
            ]
          : []),
      );

      const [counted] = await db
        .select({ total: sql<number>`count(*)::int` })
        .from(keywords)
        .where(where);

      const rows = await db
        .select()
        .from(keywords)
        .where(where)
        .orderBy(...ordering)
        .limit(perPage)
        .offset((page - 1) * perPage);

      /**
       * The latest position for each, and the one before it.
       *
       * The second is what makes the first mean anything: "14" is a number and
       * "14, up from 21" is a reason to keep going. Done in one query with a
       * window function rather than two round trips per keyword.
       */
      const latest = rows.length
        ? ((await db.execute(sql`
            select keyword_id as "keywordId", position, previous, checked_at as "checkedAt", url
            from (
              select keyword_id, position, url, checked_at,
                     lag(position) over (
                       partition by keyword_id order by checked_at
                     ) as previous,
                     row_number() over (
                       partition by keyword_id order by checked_at desc
                     ) as newest
              from seo.rankings
              where organization_id = ${orgId}
                and keyword_id in ${inArrayParam(rows.map((row) => row.id))}
            ) ranked
            where newest = 1
          `)) as unknown as {
            keywordId: string;
            position: number | null;
            previous: number | null;
            checkedAt: string;
            url: string | null;
          }[])
        : [];

      const byKeyword = new Map(latest.map((row) => [row.keywordId, row]));

      return c.json({
        keywords: rows.map((row) => {
          const rank = byKeyword.get(row.id);
          return {
            ...row,
            position: rank?.position ?? null,
            previousPosition: rank?.previous ?? null,
            /**
             * Movement in the direction a person reads it.
             *
             * Going from 21 to 14 is +7, not −7. The number in the table is
             * smaller and the business is doing better, and a table that
             * showed a minus sign for that would be read wrong every time.
             */
            movement:
              rank?.position != null && rank.previous != null
                ? rank.previous - rank.position
                : null,
            url: rank?.url ?? null,
            checkedAt: rank?.checkedAt ?? null,
          };
        }),
        total: counted?.total ?? 0,
        page,
        perPage,
      });
    },
  );

  /** Saving words to think about, or to watch. */
  ctx.app.post(
    "/api/seo/keywords",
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

      const given = Array.isArray(body.keywords)
        ? body.keywords
        : [body.keyword];
      const cleaned = [
        ...new Set(
          given
            // A word, or an object holding one, or a 400 naming it:
            // `String({})` saved a keyword called "[object object]".
            .map(
              (entry, i) =>
                (entry !== null && typeof entry === "object"
                  ? asTextOrNothing(
                      (entry as { keyword?: unknown }).keyword,
                      `keywords[${i}].keyword`,
                    )
                  : asTextOrNothing(entry, `keywords[${i}]`)) ?? "",
            )
            .map((word) => word.trim().toLowerCase())
            .filter((word) => word.length > 0 && word.length <= 200),
        ),
      ];
      if (cleaned.length === 0) {
        return c.json({ error: "which keywords" }, 400);
      }
      if (cleaned.length > 500) {
        return c.json({ error: "five hundred at a time is the limit" }, 400);
      }

      /**
       * What the research already told us, kept with the word.
       *
       * Volume and difficulty cost money to look up. Saving them alongside
       * means a business that researched a keyword on Monday and saved it on
       * Friday is not charged twice for the same fact.
       */
      const facts = new Map<string, Record<string, unknown>>();
      if (Array.isArray(body.keywords)) {
        for (const entry of body.keywords) {
          if (typeof entry === "object" && entry) {
            const item = entry as Record<string, unknown>;
            const word = (asTextOrNothing(item.keyword, "keyword") ?? "")
              .trim()
              .toLowerCase();
            if (word) facts.set(word, item);
          }
        }
      }

      const made = await db
        .insert(keywords)
        .values(
          cleaned.map((keyword) => {
            const fact = facts.get(keyword) ?? {};
            return {
              organizationId: orgId,
              projectId: project.id,
              keyword,
              tracked: asFlag(body.tracked, "tracked", false),
              cadence: cadenceOf(body.cadence),
              volume: whole(fact.volume),
              difficulty: whole(fact.difficulty),
              cpcMicros: whole(fact.cpcMicros),
              intent: fact.intent ? String(fact.intent).slice(0, 40) : null,
              tag: body.tag ? asText(body.tag, "tag").slice(0, 60) : null,
            };
          }),
        )
        // Saving a word twice is not an error; it is somebody adding a list
        // that overlaps one they added last month.
        .onConflictDoNothing()
        .returning();

      return c.json({ added: made.length, keywords: made }, 201);
    },
  );

  ctx.app.put(
    "/api/seo/keywords/:id",
    requireSession(),
    requirePermission({ seo: ["update"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const body = (await c.req.json().catch(() => ({}))) as Record<
        string,
        unknown
      >;

      /*
       * Whether it is tracked, how often, and its tag. The word and its
       * project are what every reading was taken for, and the research
       * figures come from the provider; each sent here, as the create takes
       * them, was answered 200 and kept as it was.
       */
      const fixed = "is fixed — add the other as a new keyword";
      const researched = "comes from keyword research, not from an edit";
      refuseUnwritable(body, {
        keyword: fixed,
        projectId: fixed,
        volume: researched,
        difficulty: researched,
        cpcMicros: researched,
        intent: researched,
        cluster: "is set by grouping the project's keywords",
      });
      const patch: Record<string, unknown> = {};
      if (body.tracked !== undefined)
        patch.tracked = asFlag(body.tracked, "tracked", false);
      if (body.cadence !== undefined) patch.cadence = cadenceOf(body.cadence);
      if (body.tag !== undefined) {
        patch.tag = body.tag ? asText(body.tag, "tag").slice(0, 60) : null;
      }

      const [saved] = await db
        .update(keywords)
        .set(patch)
        .where(
          and(
            eq(keywords.id, c.req.param("id") ?? ""),
            eq(keywords.organizationId, orgId),
          ),
        )
        .returning();
      if (!saved) return c.json({ error: "not found" }, 404);
      return c.json({ keyword: saved });
    },
  );

  ctx.app.delete(
    "/api/seo/keywords/:id",
    requireSession(),
    requirePermission({ seo: ["delete"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const id = c.req.param("id") ?? "";
      const [gone] = await db
        .delete(keywords)
        .where(and(eq(keywords.id, id), eq(keywords.organizationId, orgId)))
        .returning();
      if (!gone) return c.json({ error: "not found" }, 404);
      /**
       * Its history goes with it.
       *
       * A ranking whose keyword has been deleted is a row nothing can label,
       * and it would go on being counted in every project average for ever.
       */
      await db
        .delete(rankings)
        .where(
          and(eq(rankings.keywordId, id), eq(rankings.organizationId, orgId)),
        );
      return c.json({ ok: true });
    },
  );
}

/** How often a tracked keyword is checked. */
export function cadenceOf(value: unknown): string {
  return asChoice(value, "cadence", ["daily", "weekly", "monthly"], "weekly");
}

function whole(value: unknown): number | null {
  const out = Number(value);
  return Number.isFinite(out) ? Math.round(out) : null;
}

/**
 * An `in` list for a raw query.
 *
 * The ids come from rows this business owns, so they are already scoped —
 * but they still go in as parameters rather than as text, because a query
 * built by joining strings is one somebody eventually joins a value into.
 */
function inArrayParam(ids: string[]) {
  return sql`(${sql.join(
    ids.map((id) => sql`${id}`),
    sql`, `,
  )})`;
}
