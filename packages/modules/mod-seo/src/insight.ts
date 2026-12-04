import {
  activeOrganizationId,
  requirePermission,
  requireSession,
} from "@sentrello/auth/hono";
import { and, db, desc, eq, inArray } from "@sentrello/db";
import { asTextOrNothing, asWholeNumber } from "@sentrello/db/request-values";
import { asText } from "@sentrello/db/text-columns";
import type { ModuleContext, RouteContext } from "@sentrello/module-sdk";
import type { ModuleOnly } from "./helpers";
import { ownedProject } from "./projects";
import type { Backlinks } from "./provider";
import {
  aiMentions,
  aiPrompts,
  backlinkSnapshots,
  type projects,
} from "./schema";
import { money, sourceFor, spend } from "./source";

/**
 * The three questions that are not about keywords.
 *
 * Who links to a site, who else is competing for the same words, and — newer,
 * and for some businesses already the more important one — whether the
 * machines mention them at all. Somebody who asks an assistant for a plumber
 * never sees a results page.
 */
/**
 * Which site a question is being asked about.
 *
 * A project's own domain unless the caller named another, and naming another
 * is the point: "how is this rival doing" is the same question asked of
 * somebody else's site, and making a business file a project for every
 * competitor they want to glance at would be a filing cabinet full of rivals.
 *
 * The project is still required, because the spending has to land on
 * somebody's bill and a rival is looked up *while working on* a client.
 */
type Project = typeof projects.$inferSelect;

function targetDomain(wanted: unknown, project: { domain: string }): string {
  // Text or a 400: `String({})` was a paid lookup of "[object object]".
  const named = (asTextOrNothing(wanted, "domain") ?? "")
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, "")
    .replace(/\/.*$/, "");
  return named || project.domain;
}

/**
 * One link-profile check, wherever it was asked for.
 *
 * A person pressing the button and the overnight watch run the same code,
 * which is the only way the two can agree about what is billed, what is
 * stored, and whose figures they are.
 */
export async function checkBacklinks(
  organizationId: string,
  project: Project,
  limit: number,
  domain?: unknown,
): Promise<
  | {
      domain: string;
      recorded: boolean;
      summary: Backlinks["summary"];
      links: Backlinks["links"];
      cost: string;
      costMicros: number;
    }
  | { error: string; overCap?: true }
> {
  const source = await sourceFor(organizationId);
  if ("error" in source) return { error: source.error };

  const target = targetDomain(domain, project);
  const out = await spend(
    organizationId,
    source,
    "backlinks",
    target,
    project.id,
    (provider) => provider.backlinks(target, limit),
  );
  if ("error" in out) return out;

  /**
   * A rival's link profile is answered and not filed.
   *
   * The stored line is this site's history, drawn as a trend and read back by
   * the report. Writing a competitor's figures into it would put somebody
   * else's numbers on the client's chart, and the chart has no column to say
   * whose they were.
   */
  if (target === project.domain) {
    await db.insert(backlinkSnapshots).values({
      organizationId,
      projectId: project.id,
      backlinks: out.result.summary.backlinks,
      referringDomains: out.result.summary.referringDomains,
      domainRank: out.result.summary.domainRank,
      /**
       * Basis points, not a float.
       *
       * The same rule as every other proportion in the product: 0.6666…
       * stored as a float is a number that is slightly different every time
       * it is written, and a chart that wobbles for no reason.
       */
      followedShareBp:
        out.result.summary.followedShare === null
          ? null
          : Math.round(out.result.summary.followedShare * 10_000),
    });
  }

  return {
    domain: target,
    recorded: target === project.domain,
    summary: out.result.summary,
    links: out.result.links,
    cost: money(out.costMicros),
    costMicros: out.costMicros,
  };
}

export function registerInsight(ctx: ModuleContext, moduleOnly: ModuleOnly) {
  /** Who links to this site, and whether that is going up. */
  ctx.app.get(
    "/api/seo/backlinks",
    requireSession(),
    requirePermission({ seo: ["read"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const project = await ownedProject(orgId, c.req.query("projectId"));
      if (!project) return c.json({ error: "not found" }, 404);

      /**
       * The stored line, not a fresh look.
       *
       * Reading is free and looking costs money. A screen that fetched on
       * every open would charge a business every time somebody clicked a tab.
       */
      return c.json({
        history: await db
          .select()
          .from(backlinkSnapshots)
          .where(
            and(
              eq(backlinkSnapshots.organizationId, orgId),
              eq(backlinkSnapshots.projectId, project.id),
            ),
          )
          .orderBy(desc(backlinkSnapshots.takenAt))
          .limit(120),
      });
    },
  );

  ctx.app.post(
    "/api/seo/backlinks/check",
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

      const out = await checkBacklinks(
        orgId,
        project,
        Math.min(Math.max(asWholeNumber(body.limit, "limit", 100), 10), 1000),
        body.domain,
      );
      if ("error" in out) {
        return c.json({ error: out.error }, out.overCap ? 402 : 502);
      }
      return c.json(out);
    },
  );

  /** Who else ranks for what this site ranks for. */
  ctx.app.post(
    "/api/seo/competitors",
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

      const source = await sourceFor(orgId);
      if ("error" in source) return c.json({ error: source.error }, 409);

      const locale = {
        location: project.location ?? source.locale.location,
        language: project.language ?? source.locale.language,
        device: (project.device as "desktop" | "mobile") ?? "desktop",
      };

      const rival = targetDomain(body.domain, project);
      const out = await spend(
        orgId,
        source,
        "competitors",
        rival,
        project.id,
        (provider) =>
          provider.competitors(
            rival,
            locale,
            Math.min(Math.max(asWholeNumber(body.limit, "limit", 20), 5), 100),
          ),
      );
      if ("error" in out) {
        return c.json({ error: out.error }, out.overCap ? 402 : 502);
      }

      return c.json({
        domain: rival,
        competitors: out.result.competitors,
        cost: money(out.costMicros),
      });
    },
  );

  /** What a site is estimated to be getting, and for what. */
  ctx.app.post(
    "/api/seo/overview",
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

      const source = await sourceFor(orgId);
      if ("error" in source) return c.json({ error: source.error }, 409);

      const target = targetDomain(body.domain, project);

      const out = await spend(
        orgId,
        source,
        "domain-overview",
        target,
        project.id,
        (provider) =>
          provider.domainOverview(target, {
            location: project.location ?? source.locale.location,
            language: project.language ?? source.locale.language,
            device: (project.device as "desktop" | "mobile") ?? "desktop",
          }),
      );
      if ("error" in out) {
        return c.json({ error: out.error }, out.overCap ? 402 : 502);
      }

      return c.json({
        domain: target,
        overview: out.result,
        cost: money(out.costMicros),
      });
    },
  );

  registerAi(ctx, moduleOnly);
}

/**
 * Whether the machines mention you.
 *
 * A different question from ranking, and increasingly the one that matters: a
 * person who asks an assistant for a plumber is never shown a results page, so
 * a business can be first on Google and invisible to half its market.
 *
 * Kept per prompt per model, because "are we mentioned" has a different answer
 * for each, and a business that averaged them would learn nothing.
 */
function registerAi(ctx: ModuleContext, moduleOnly: ModuleOnly) {
  ctx.app.get(
    "/api/seo/ai-prompts",
    requireSession(),
    requirePermission({ seo: ["read"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const project = await ownedProject(orgId, c.req.query("projectId"));
      if (!project) return c.json({ error: "not found" }, 404);

      const prompts = await db
        .select()
        .from(aiPrompts)
        .where(
          and(
            eq(aiPrompts.organizationId, orgId),
            eq(aiPrompts.projectId, project.id),
          ),
        );

      /*
       * This project's answers, and always each model's newest one.
       *
       * It read the business's newest 500 answers across every project and
       * filtered them here, so a project asked last month showed "Not asked
       * yet" once another had been checked a few hundred times since. The
       * history stays capped — every answer ever bought is a lot of text — but
       * where each model stands now is read on its own, outside the cap.
       */
      const ids = prompts.map((prompt) => prompt.id);
      const scoped = and(
        eq(aiMentions.organizationId, orgId),
        inArray(aiMentions.promptId, ids),
      );
      const [history, latest] = ids.length
        ? await Promise.all([
            db
              .select()
              .from(aiMentions)
              .where(scoped)
              .orderBy(desc(aiMentions.checkedAt))
              .limit(500),
            db
              .selectDistinctOn([aiMentions.promptId, aiMentions.model])
              .from(aiMentions)
              .where(scoped)
              .orderBy(
                aiMentions.promptId,
                aiMentions.model,
                desc(aiMentions.checkedAt),
              ),
          ])
        : [[], []];
      const seen = new Set(history.map((row) => row.id));
      const mentions = [
        ...history,
        ...latest.filter((row) => !seen.has(row.id)),
      ].sort((a, b) => b.checkedAt.getTime() - a.checkedAt.getTime());

      return c.json({
        prompts: prompts.map((prompt) => ({
          ...prompt,
          mentions: mentions.filter((row) => row.promptId === prompt.id),
        })),
      });
    },
  );

  ctx.app.post(
    "/api/seo/ai-prompts",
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

      const prompt = asText(body.prompt, "prompt").trim().slice(0, 500);
      if (!prompt) {
        return c.json(
          { error: "what would somebody ask? “a plumber in Leeds”" },
          400,
        );
      }

      try {
        const [made] = await db
          .insert(aiPrompts)
          .values({
            organizationId: orgId,
            projectId: project.id,
            prompt,
            brand: asText(body.brand, "brand", project.name).slice(0, 120),
          })
          .returning();
        return c.json({ prompt: made }, 201);
      } catch {
        return c.json({ error: "that question is already being watched" }, 409);
      }
    },
  );

  ctx.app.post(
    "/api/seo/ai-prompts/check",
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

      const models =
        Array.isArray(body.models) && body.models.length
          ? body.models.map(String).slice(0, 4)
          : ["gpt-4o-mini"];

      const out = await checkAiVisibility(orgId, project, models);
      if ("error" in out) {
        return c.json({ error: out.error }, out.overCap ? 402 : 502);
      }
      return c.json(out);
    },
  );
}

/**
 * One round of asking the models, wherever it was asked for.
 *
 * The same code for a person pressing the button and for the overnight watch:
 * two implementations of "was the business mentioned" would be two answers to
 * the same question, and the answer is the product.
 */
export async function checkAiVisibility(
  organizationId: string,
  project: Project,
  models: string[],
): Promise<
  | { checked: number; cost: string; costMicros: number }
  | { error: string; overCap?: true }
> {
  const prompts = await db
    .select()
    .from(aiPrompts)
    .where(
      and(
        eq(aiPrompts.organizationId, organizationId),
        eq(aiPrompts.projectId, project.id),
        eq(aiPrompts.active, true),
      ),
    );
  if (prompts.length === 0) {
    return { error: "no questions are being watched yet" };
  }

  const source = await sourceFor(organizationId);
  if ("error" in source) return { error: source.error };
  if (!source.provider.aiVisibility) {
    return {
      error: `${source.provider.capabilities().name} cannot ask AI models`,
    };
  }

  /**
   * The most expensive call in the module, by a wide margin.
   *
   * Orders of magnitude above a rank check, which is why the number asked at
   * once is capped and why the cost is put in front of somebody before they
   * press it rather than after.
   */
  if (prompts.length * models.length > 20) {
    return {
      error:
        "that is more than twenty questions at once — narrow it down, these are the expensive ones",
    };
  }

  const out = await spend(
    organizationId,
    source,
    "ai",
    `${prompts.length} × ${models.length}`,
    project.id,
    (provider) =>
      (provider.aiVisibility as NonNullable<typeof provider.aiVisibility>)(
        prompts.map((row) => row.prompt),
        models,
      ),
  );
  if ("error" in out) return out;

  for (const mention of out.result.mentions) {
    const prompt = prompts.find((row) => row.prompt === mention.prompt);
    if (!prompt) continue;

    /**
     * Whether the business was named, decided here.
     *
     * The provider returns an answer, not an opinion about whose answer it
     * is. Matching the brand against the text is this module's job, and doing
     * it here rather than in the adapter means both sources give the same
     * answer.
     */
    const brand = (prompt.brand ?? "").toLowerCase().trim();
    const answer = (mention.answer ?? "").toLowerCase();
    const at = brand ? answer.indexOf(brand) : -1;

    await db.insert(aiMentions).values({
      organizationId,
      promptId: prompt.id,
      model: mention.model,
      mentioned: at >= 0,
      /**
       * Where in the answer, not which rank.
       *
       * There are no positions in a paragraph. What can honestly be said is
       * how far in the mention appears, which is a proxy for how prominent it
       * is — and null when it is not there at all.
       */
      position: at >= 0 ? at : null,
      citations: mention.citations,
      answer: mention.answer,
    });
  }

  return {
    checked: out.result.mentions.length,
    cost: money(out.costMicros),
    costMicros: out.costMicros,
  };
}
