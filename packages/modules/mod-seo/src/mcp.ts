import { timingSafeEqual } from "node:crypto";
import {
  activeOrganizationId,
  isKeyCaller,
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
  isNull,
  sql,
} from "@sentrello/db";
import { putAway } from "@sentrello/db/modules";
import {
  RequestFieldError,
  asFlag,
  asNumber,
  asNumberOrNothing,
  asTextOrNothing,
} from "@sentrello/db/request-values";
import { record } from "@sentrello/db/security-events";
import type { ModuleContext, RouteContext } from "@sentrello/module-sdk";
import { callerKey, rateLimit, secrets } from "@sentrello/module-sdk";
import { type ModuleOnly, asTotal } from "./helpers";
import {
  aiMentions,
  aiPrompts,
  auditIssues,
  audits,
  backlinkSnapshots,
  keywords,
  projects,
  rankings,
  settings,
  usage,
} from "./schema";
import { money, sourceFor, spend } from "./source";
import { checkKeywords } from "./tracking";

/**
 * Pointing a business's own AI agent at its own search data.
 *
 * The third way to use this module, beside a provider account of your own and
 * the cloud. A business runs an agent — in an editor, in a terminal, wherever
 * — and that agent can read what this instance knows: the sites being worked
 * on, every keyword and where it ranks, what the last crawl found, whether an
 * AI model mentions the business, and what all of it has cost. Ask it to
 * write about the three keywords that slipped last week and it has the three
 * keywords.
 *
 * **It speaks the Model Context Protocol over one endpoint**, which is what an
 * agent already knows how to talk to. No session and no cookie: an agent is
 * not a browser. It carries a key the business issued, in an `Authorization`
 * header, and that key resolves to exactly one business.
 *
 * Stateless on purpose. The protocol allows a server to hold a session across
 * requests, and there is nothing here worth holding — every call is a question
 * about rows in a database, and a server that remembers nothing cannot get
 * confused about who is asking.
 *
 * **Reading is free and spending is a decision.** Two of these tools buy data
 * from a provider that charges for it, and every screen that spends shows a
 * person the price first. An agent cannot be shown anything. So those two are
 * absent from the list unless the business has turned spending on for its key,
 * and when they are on the monthly limit bounds them — the same limit, in the
 * same function, as for a person pressing a button.
 */

/** What we answer with when a client does not ask for a version we know. */
const PROTOCOL = "2025-06-18";

/**
 * Versions we will agree to.
 *
 * A client names the one it wants, and a server either agrees or answers with
 * its own. Listing them rather than echoing whatever arrives keeps this
 * honest: agreeing to a version we have not implemented produces a client that
 * fails later, on a message it was told to expect.
 */
const SPOKEN = new Set([
  "2026-07-28",
  "2025-11-25",
  "2025-06-18",
  "2025-03-26",
  "2024-11-05",
]);

interface Rpc {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

/** JSON-RPC's own numbers, so a client's error handling means something. */
const PARSE_ERROR = -32700;
const INVALID_REQUEST = -32600;
const METHOD_NOT_FOUND = -32601;
const INVALID_PARAMS = -32602;
const INTERNAL_ERROR = -32603;

function fail(id: Rpc["id"], code: number, message: string) {
  return { jsonrpc: "2.0", id: id ?? null, error: { code, message } };
}

function ok(id: Rpc["id"], result: unknown) {
  return { jsonrpc: "2.0", id: id ?? null, result };
}

/**
 * A tool's answer, as the protocol wants it.
 *
 * Text and structure both. An agent reads the text; anything building on the
 * answer reads the structure, and a server that sent only prose would make
 * every caller parse English back into rows.
 */
function answer(data: Record<string, unknown>) {
  return {
    content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
    structuredContent: data,
  };
}

/**
 * A refusal the agent can act on, rather than an error it cannot.
 *
 * `isError` on the result instead of a JSON-RPC error, which is the
 * distinction the protocol draws and the one that matters here: the call was
 * understood and answered, and the answer is "no, because". An agent reads
 * that and tries something else; a transport error it can only give up on.
 */
function refuse(message: string) {
  return { content: [{ type: "text", text: message }], isError: true };
}

/**
 * Which business is asking, by the key it carried.
 *
 * Compared in constant time against every business on the instance, with no
 * early return: how long this takes must say nothing about which key was
 * close. The same shape the links module's tracking key uses, for the same
 * reason.
 */
async function businessFor(c: RouteContext): Promise<string | null> {
  const header = c.req.header("authorization") ?? "";
  const given = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
  if (!given) return null;

  const rows = await db.select().from(settings);
  let found: string | null = null;
  for (const row of rows) {
    if (!row.agentKey) continue;
    let expected: string;
    try {
      expected = secrets.open(row.agentKey);
    } catch {
      continue;
    }
    const a = Buffer.from(expected);
    const b = Buffer.from(given);
    if (a.length !== b.length) {
      timingSafeEqual(a, a);
      continue;
    }
    if (timingSafeEqual(a, b)) found = row.organizationId;
  }
  return found;
}

/** A project this business owns, by id or by the only one it has. */
async function projectFor(orgId: string, wanted?: unknown) {
  const id = asTextOrNothing(wanted, "projectId")?.trim() ?? "";
  if (id) {
    const [row] = await db
      .select()
      .from(projects)
      .where(
        and(
          eq(projects.organizationId, orgId),
          eq(projects.id, id),
          // Archived is archived when named as well: the business stopped
          // working on that site, and an agent asking by id read on.
          isNull(projects.archivedAt),
        ),
      )
      .limit(1);
    return row ?? null;
  }

  /*
   * With no project named, one is only an answer when there is exactly one.
   * A business with four clients asking "how are my keywords doing" means
   * something it has not said, and answering about the alphabetically first
   * client would be answering a question nobody asked.
   */
  const rows = await db
    .select()
    .from(projects)
    .where(and(eq(projects.organizationId, orgId), isNull(projects.archivedAt)))
    .limit(2);
  return rows.length === 1 ? rows[0] : null;
}

/** Bounded, because an agent will ask for everything if it is allowed to. */
function limitOf(args: Record<string, unknown>, fallback = 50): number {
  // A number or an invalid-params answer: `Number([])` was a limit of one.
  const n = asNumberOrNothing(args.limit, "limit");
  return n === null ? fallback : Math.min(500, Math.max(1, Math.trunc(n)));
}

const PROJECT_ARG = {
  projectId: {
    type: "string",
    description:
      "Which site. Optional where the business has exactly one; required otherwise.",
  },
} as const;

/** Everything that only reads. Always listed. */
const READ_TOOLS = [
  {
    name: "list_projects",
    title: "The sites being worked on",
    description:
      "Every site this business tracks, with its domain. For an agency these are its clients. Start here — most other tools take one of these ids.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "list_keywords",
    title: "Keywords, and where they rank",
    description:
      "The keywords on a site with their search volume, difficulty and the most recent position found for each. Positions come from the last check rather than a fresh lookup, so this costs nothing.",
    inputSchema: {
      type: "object",
      properties: {
        ...PROJECT_ARG,
        trackedOnly: {
          type: "boolean",
          description: "Only the keywords being checked on a schedule.",
        },
        limit: { type: "number", description: "Up to 500. Fifty by default." },
      },
    },
  },
  {
    name: "rank_history",
    title: "One keyword over time",
    description:
      "Every position recorded for one keyword, newest first, with the URL that ranked. The tool for 'is this getting better or worse'.",
    inputSchema: {
      type: "object",
      properties: {
        keywordId: { type: "string", description: "From list_keywords." },
        limit: { type: "number", description: "Up to 500. Fifty by default." },
      },
      required: ["keywordId"],
    },
  },
  {
    name: "latest_audit",
    title: "What the last crawl found",
    description:
      "The most recent site audit and its findings: the URL, the problem and how serious it is. Nothing is crawled by this — it reads the last crawl.",
    inputSchema: {
      type: "object",
      properties: {
        ...PROJECT_ARG,
        limit: {
          type: "number",
          description: "How many findings. Up to 500, fifty by default.",
        },
      },
    },
  },
  {
    name: "backlink_history",
    title: "Links to the site, over time",
    description:
      "Each recorded snapshot of the link profile: how many links, how many referring domains, the domain rank, and what share was followed.",
    inputSchema: {
      type: "object",
      properties: { ...PROJECT_ARG, limit: { type: "number" } },
    },
  },
  {
    name: "ai_visibility",
    title: "Whether AI models mention this business",
    description:
      "The questions this business watches, and what each model answered last time it was asked: whether the business came up, where, and what was cited.",
    inputSchema: {
      type: "object",
      properties: { ...PROJECT_ARG, limit: { type: "number" } },
    },
  },
  {
    name: "spending",
    title: "What the data has cost",
    description:
      "This month's spend by kind of lookup, against the monthly limit. Read this before asking for anything that costs money.",
    inputSchema: { type: "object", properties: {} },
  },
] as const;

/**
 * The two that buy data, listed only where the business allows it.
 *
 * Absent rather than present-and-refusing, because a tool an agent can see is
 * a tool it will plan around. Leaving them out makes "you cannot spend" a fact
 * about the world rather than a wall the agent keeps walking into.
 */
const SPENDING_TOOLS = [
  {
    name: "research_keywords",
    title: "Find keywords (costs money)",
    description:
      "Ask the provider for keywords related to a word or phrase, with volume, difficulty and cost-per-click. This is a paid lookup: it is charged to this business and counts against the monthly limit.",
    inputSchema: {
      type: "object",
      properties: {
        seed: {
          type: "string",
          description: "The word or phrase to start from.",
        },
        ...PROJECT_ARG,
        limit: {
          type: "number",
          description:
            "How many ideas. Ten to a thousand, a hundred by default.",
        },
      },
      required: ["seed"],
    },
  },
  {
    name: "check_rankings",
    title: "Check positions now (costs money)",
    description:
      "Look up where a site currently ranks for its tracked keywords, rather than reading the last check. One paid lookup per keyword, charged to this business and counted against the monthly limit. Prefer list_keywords unless today's number is the point.",
    inputSchema: {
      type: "object",
      properties: {
        ...PROJECT_ARG,
        keywordIds: {
          type: "array",
          items: { type: "string" },
          description:
            "Which keywords, from list_keywords. All the tracked ones when left out.",
        },
        limit: {
          type: "number",
          description: "A ceiling on how many are checked. Twenty by default.",
        },
      },
    },
  },
] as const;

export function registerSeoMcp(ctx: ModuleContext, moduleOnly: ModuleOnly) {
  /**
   * The key an agent carries.
   *
   * Sealed, shown once, and replaceable. Kept on the module's own settings row
   * rather than in a new table: it is one string per business, like the
   * provider credentials beside it.
   */
  ctx.app.post(
    "/api/seo/agent-key",
    requireSession(),
    requirePermission({ seo: ["update"] }),
    moduleOnly,
    async (c: RouteContext) => {
      /*
       * Not for a platform API key. The agent key answers for the whole
       * module by itself: one minted by a platform key would outlive that key
       * being revoked and its maker leaving.
       */
      if (isKeyCaller(c)) {
        return c.json({ error: "an API key cannot issue an agent key" }, 403);
      }
      const orgId = activeOrganizationId(c.get("session"));
      const key = `srk_${crypto.randomUUID().replace(/-/g, "")}`;
      const stored = {
        agentKey: secrets.seal(key),
        agentKeyIssuedAt: new Date(),
        updatedAt: new Date(),
      };

      await db
        .insert(settings)
        .values({ organizationId: orgId, ...stored })
        .onConflictDoUpdate({ target: settings.organizationId, set: stored });

      await record({
        organizationId: orgId,
        actor: c.get("session").user,
        action: "seo.agent-key.issued",
        detail: {},
      });

      /*
       * Returned once, here, and never again. A key that can be read back is a
       * key that leaks from a screen somebody left open; a business that loses
       * theirs issues another, which takes a second and is what the button is
       * for.
       */
      return c.json({ agentKey: key }, 201);
    },
  );

  /** Revoked, and every agent holding it stops at its next request. */
  ctx.app.delete(
    "/api/seo/agent-key",
    requireSession(),
    requirePermission({ seo: ["update"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      await db
        .update(settings)
        .set({
          agentKey: null,
          agentKeyIssuedAt: null,
          /*
           * Permission goes with the key. Issuing a fresh one later should not
           * silently hand the next agent the spending the last one had.
           */
          agentMaySpend: false,
          updatedAt: new Date(),
        })
        .where(eq(settings.organizationId, orgId));

      await record({
        organizationId: orgId,
        actor: c.get("session").user,
        action: "seo.agent-key.revoked",
        detail: {},
      });

      return c.json({ ok: true });
    },
  );

  /*
   * Deliberately outside `moduleOnly`.
   *
   * That gate answers 404 without an entitlement, which is right for a screen's
   * route: an unlicensed instance should look like one that never had the
   * bundle. Here the caller is a program holding a key we issued, and it
   * deserves to be told which of the two things is wrong — an unknown key, or a
   * lapsed licence — rather than left to guess from a bare not-found. The
   * licence is checked below, in words.
   */
  ctx.app.post("/api/seo/mcp", async (c: RouteContext) => {
    /*
     * Before the key is looked up, because looking it up is the expensive part.
     *
     * Deliberately, and correctly, `businessFor` compares in constant time
     * against every business on the instance with no early return — so each
     * attempt decrypts every stored key, whether or not the one offered is
     * close to any of them. That is the right way to compare a secret and the
     * wrong thing to let a stranger ask for without a ceiling.
     *
     * Sixty a minute, because this is a programmatic endpoint and an agent
     * holding a real key makes several calls in a conversation. A caller
     * guessing reaches sixty in a second.
     */
    const tries = rateLimit(`seo-mcp:${callerKey(c)}`, 60, 60_000);
    if (!tries.allowed) {
      return c.json(
        fail(
          null,
          INVALID_REQUEST,
          "too many requests — try again in a minute",
        ),
        429,
        { "retry-after": String(tries.retryAfterSeconds) },
      );
    }

    const orgId = await businessFor(c);
    if (!orgId) {
      return c.json(
        fail(null, INVALID_REQUEST, "no key, or not a key this instance knows"),
        401,
      );
    }
    if (!ctx.entitled({ module: "seo" })) {
      return c.json(
        fail(
          null,
          INVALID_REQUEST,
          "this instance's search license is not current, so there is nothing to read",
        ),
        403,
      );
    }
    // Put away under Modules is put away for a key as well: the screens went,
    // and a program holding the key went on reading and, with spending on,
    // paying for lookups.
    if (await putAway(orgId, "seo")) {
      return c.json(
        fail(
          null,
          INVALID_REQUEST,
          "search has been put away on this instance, so there is nothing to read",
        ),
        403,
      );
    }

    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json(fail(null, PARSE_ERROR, "that is not JSON"), 400);
    }

    const [row] = await db
      .select({ maySpend: settings.agentMaySpend })
      .from(settings)
      .where(eq(settings.organizationId, orgId))
      .limit(1);
    const maySpend = row?.maySpend ?? false;

    /*
     * One message or several. A batch is answered with an array of the same
     * length minus its notifications, which is what the protocol asks for and
     * what a client that sent one is waiting on.
     */
    const batch = Array.isArray(body);
    const messages = (batch ? body : [body]) as Rpc[];
    const replies: unknown[] = [];
    for (const message of messages) {
      const reply = await handle(message, orgId, maySpend).catch((err) => {
        // A field of the wrong type outside a tool's arguments: answered in
        // the protocol, for this message, rather than failing the batch.
        if (err instanceof RequestFieldError) {
          return fail(message?.id, INVALID_PARAMS, err.message);
        }
        throw err;
      });
      if (reply) replies.push(reply);
    }

    // Every message was a notification, so there is nothing to say back.
    if (replies.length === 0) return c.body(null, 202);
    return c.json(batch ? replies : replies[0]);
  });

  async function handle(
    message: Rpc,
    orgId: string,
    maySpend: boolean,
  ): Promise<unknown | null> {
    if (message?.jsonrpc !== "2.0") {
      return fail(message?.id, INVALID_REQUEST, 'jsonrpc must be "2.0"');
    }
    const method = message.method ?? "";

    /*
     * A notification has no id and takes no answer. `notifications/initialized`
     * is the one every client sends, and a server that replied to it would be
     * putting a response on the wire that nobody is reading.
     */
    if (method.startsWith("notifications/")) return null;

    if (method === "initialize") {
      const asked =
        asTextOrNothing(
          (message.params as { protocolVersion?: unknown } | undefined)
            ?.protocolVersion,
          "protocolVersion",
        ) ?? "";
      return ok(message.id, {
        // Agreed where we speak it; ours where we do not, which is the
        // protocol's own way of saying "this is what I can do".
        protocolVersion: SPOKEN.has(asked) ? asked : PROTOCOL,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "sentrello-seo", version: "1" },
        instructions:
          "Search data for one business. Call list_projects first; most other tools take a project id. Everything here reads what has already been collected, except a tool whose description says it costs money.",
      });
    }

    if (method === "ping") return ok(message.id, {});

    if (method === "tools/list") {
      return ok(message.id, {
        tools: maySpend ? [...READ_TOOLS, ...SPENDING_TOOLS] : READ_TOOLS,
      });
    }

    if (method === "tools/call") {
      const params = (message.params ?? {}) as {
        name?: unknown;
        arguments?: unknown;
      };
      const name = asTextOrNothing(params.name, "name") ?? "";
      const args = (params.arguments ?? {}) as Record<string, unknown>;

      const spends = SPENDING_TOOLS.some((t) => t.name === name);
      if (spends && !maySpend) {
        /*
         * Told plainly, and not carried out. An agent that reads this can say
         * it to the person, which is more use than a silent absence at the
         * moment the tool was actually wanted.
         */
        return ok(
          message.id,
          refuse(
            "this key is not allowed to spend money. Someone can turn that on under Search, in Settings, where the monthly limit is also set.",
          ),
        );
      }
      if (!spends && !READ_TOOLS.some((t) => t.name === name)) {
        return fail(message.id, INVALID_PARAMS, `no tool called "${name}"`);
      }

      try {
        return ok(message.id, await call(name, args, orgId));
      } catch (err) {
        // An argument of the wrong type is the caller's to fix, said so.
        if (err instanceof RequestFieldError) {
          return fail(message.id, INVALID_PARAMS, err.message);
        }
        /*
         * The message, not the stack. A caller deserves to know what went
         * wrong and has no business seeing where in our code it happened.
         */
        console.error("[seo] an agent's call failed", err);
        return fail(message.id, INTERNAL_ERROR, (err as Error).message);
      }
    }

    return fail(message.id, METHOD_NOT_FOUND, `no method called "${method}"`);
  }

  async function call(
    name: string,
    args: Record<string, unknown>,
    orgId: string,
  ) {
    if (name === "list_projects") {
      const rows = await db
        .select({
          id: projects.id,
          name: projects.name,
          domain: projects.domain,
          archived: sql<boolean>`${projects.archivedAt} is not null`,
        })
        .from(projects)
        .where(eq(projects.organizationId, orgId))
        .orderBy(asc(projects.name));
      return answer({ projects: rows });
    }

    if (name === "spending") {
      const [row] = await db
        .select({ cap: settings.monthlyCapMicros, source: settings.source })
        .from(settings)
        .where(eq(settings.organizationId, orgId))
        .limit(1);

      const since = new Date();
      since.setUTCDate(1);
      since.setUTCHours(0, 0, 0, 0);
      const spent = await db
        .select({
          operation: usage.operation,
          costMicros:
            sql<number>`coalesce(sum(${usage.costMicros}), 0)::bigint`.mapWith(
              asTotal,
            ),
          calls: sql<number>`count(*)::int`,
        })
        .from(usage)
        .where(and(eq(usage.organizationId, orgId), gte(usage.at, since)))
        .groupBy(usage.operation);

      const total = spent.reduce((n, r) => n + r.costMicros, 0);
      return answer({
        since: since.toISOString(),
        byOperation: spent,
        totalMicros: total,
        total: money(total),
        monthlyCapMicros: row?.cap ?? 0,
        monthlyCap: row?.cap ? money(row.cap) : null,
        source: row?.source ?? "cloud",
        note: "Micros are millionths of a currency unit: 1,000,000 is one. A monthly limit of zero means no limit is set, and nothing but the provider's own balance stops a paid lookup.",
      });
    }

    const project = await projectFor(orgId, args.projectId);
    if (!project) {
      return refuse(
        "name a project — call list_projects and pass one of its ids. A project id is only optional where the business has exactly one site.",
      );
    }

    if (name === "list_keywords") {
      const rows = await db
        .select()
        .from(keywords)
        .where(
          and(
            eq(keywords.organizationId, orgId),
            eq(keywords.projectId, project.id),
            asFlag(args.trackedOnly, "trackedOnly", false)
              ? eq(keywords.tracked, true)
              : undefined,
          ),
        )
        .orderBy(asc(keywords.keyword))
        .limit(limitOf(args));

      /*
       * Every one of their latest positions in one query, not one query each.
       * An agent asking about two hundred keywords would otherwise make two
       * hundred round trips — slow in a way that only shows up on the
       * businesses with the most to look at.
       */
      const ids = rows.map((r) => r.id);
      const positions = ids.length
        ? await db
            .select({
              keywordId: rankings.keywordId,
              position: rankings.position,
              url: rankings.url,
              checkedAt: rankings.checkedAt,
            })
            .from(rankings)
            .where(
              and(
                eq(rankings.organizationId, orgId),
                inArray(rankings.keywordId, ids),
              ),
            )
            .orderBy(desc(rankings.checkedAt))
        : [];
      const newest = new Map<string, (typeof positions)[number]>();
      for (const row of positions) {
        if (!newest.has(row.keywordId)) newest.set(row.keywordId, row);
      }

      return answer({
        project: { id: project.id, name: project.name, domain: project.domain },
        keywords: rows.map((k) => {
          const latest = newest.get(k.id);
          return {
            id: k.id,
            keyword: k.keyword,
            tracked: k.tracked,
            volume: k.volume,
            difficulty: k.difficulty,
            cpcMicros: k.cpcMicros,
            latest: latest
              ? {
                  position: latest.position,
                  url: latest.url,
                  checkedAt: latest.checkedAt,
                }
              : null,
          };
        }),
      });
    }

    if (name === "rank_history") {
      const keywordId = (
        asTextOrNothing(args.keywordId, "keywordId") ?? ""
      ).trim();
      const [keyword] = await db
        .select()
        .from(keywords)
        .where(
          and(
            eq(keywords.organizationId, orgId),
            eq(keywords.id, keywordId),
            eq(keywords.projectId, project.id),
          ),
        )
        .limit(1);
      if (!keyword) return refuse("no keyword of that id on this site");

      const rows = await db
        .select({
          checkedAt: rankings.checkedAt,
          position: rankings.position,
          url: rankings.url,
          kind: rankings.kind,
        })
        .from(rankings)
        .where(
          and(
            eq(rankings.organizationId, orgId),
            eq(rankings.keywordId, keyword.id),
          ),
        )
        .orderBy(desc(rankings.checkedAt))
        .limit(limitOf(args));

      return answer({
        keyword: keyword.keyword,
        history: rows,
        note: "A null position means the site was not found in the results that were read, which is not the same as being last.",
      });
    }

    if (name === "latest_audit") {
      const [audit] = await db
        .select()
        .from(audits)
        .where(
          and(
            eq(audits.organizationId, orgId),
            eq(audits.projectId, project.id),
          ),
        )
        .orderBy(desc(audits.startedAt))
        .limit(1);
      if (!audit) {
        return answer({
          audit: null,
          issues: [],
          note: "this site has never been crawled",
        });
      }

      const issues = await db
        .select({
          url: auditIssues.url,
          code: auditIssues.code,
          severity: auditIssues.severity,
          detail: auditIssues.detail,
        })
        .from(auditIssues)
        .where(eq(auditIssues.auditId, audit.id))
        .limit(limitOf(args));

      return answer({
        audit: {
          startedAt: audit.startedAt,
          finishedAt: audit.finishedAt,
          crawledPages: audit.crawledPages,
          maxPages: audit.maxPages,
          errors: audit.errors,
          warnings: audit.warnings,
          notices: audit.notices,
        },
        issues,
      });
    }

    if (name === "backlink_history") {
      const rows = await db
        .select({
          takenAt: backlinkSnapshots.takenAt,
          backlinks: backlinkSnapshots.backlinks,
          referringDomains: backlinkSnapshots.referringDomains,
          domainRank: backlinkSnapshots.domainRank,
          followedShareBp: backlinkSnapshots.followedShareBp,
        })
        .from(backlinkSnapshots)
        .where(
          and(
            eq(backlinkSnapshots.organizationId, orgId),
            eq(backlinkSnapshots.projectId, project.id),
          ),
        )
        .orderBy(desc(backlinkSnapshots.takenAt))
        .limit(limitOf(args, 20));
      return answer({
        snapshots: rows,
        note: "followedShareBp is in basis points: 8500 is 85% followed.",
      });
    }

    if (name === "ai_visibility") {
      const prompts = await db
        .select()
        .from(aiPrompts)
        .where(
          and(
            eq(aiPrompts.organizationId, orgId),
            eq(aiPrompts.projectId, project.id),
          ),
        )
        .orderBy(asc(aiPrompts.createdAt))
        .limit(limitOf(args));

      const ids = prompts.map((p) => p.id);
      const mentions = ids.length
        ? await db
            .select()
            .from(aiMentions)
            .where(
              and(
                eq(aiMentions.organizationId, orgId),
                inArray(aiMentions.promptId, ids),
              ),
            )
            .orderBy(desc(aiMentions.checkedAt))
        : [];

      return answer({
        prompts: prompts.map((p) => ({
          id: p.id,
          prompt: p.prompt,
          brand: p.brand,
          active: p.active,
          answers: mentions
            .filter((m) => m.promptId === p.id)
            .map((m) => ({
              model: m.model,
              checkedAt: m.checkedAt,
              mentioned: m.mentioned,
              position: m.position,
              citations: m.citations,
            })),
        })),
      });
    }

    if (name === "research_keywords") {
      const seed = (asTextOrNothing(args.seed, "seed") ?? "")
        .trim()
        .slice(0, 200);
      if (!seed) return refuse("a word or phrase to start from");

      const source = await sourceFor(orgId);
      if ("error" in source) return refuse(source.error);

      const wanted = Math.min(
        Math.max(asNumber(args.limit, "limit", 100), 10),
        1000,
      );
      const out = await spend(
        orgId,
        source,
        "keyword-ideas",
        seed,
        project.id,
        (provider) =>
          provider.keywordIdeas(
            seed,
            {
              location: project.location ?? source.locale.location,
              language: project.language ?? source.locale.language,
              device: (project.device as "desktop" | "mobile") ?? "desktop",
            },
            wanted,
          ),
      );
      if ("error" in out) return refuse(out.error);

      return answer({
        ideas: out.result.ideas,
        // Said every time, as the screens say it. An agent that knows what the
        // last call cost is one that can be told to stop.
        cost: money(out.costMicros),
        costMicros: out.costMicros,
      });
    }

    if (name === "check_rankings") {
      const wanted = Array.isArray(args.keywordIds)
        ? args.keywordIds.map(
            (id, i) => asTextOrNothing(id, `keywordIds[${i}]`) ?? "",
          )
        : [];
      /*
       * Twenty by default, and never the whole list by accident. Every one of
       * these is a paid lookup, and an agent asking about "my keywords" on a
       * site with four hundred of them should not discover the number by being
       * charged for it.
       */
      const ceiling = Math.min(
        Math.max(asNumber(args.limit, "limit", 20), 1),
        100,
      );

      const due = await db
        .select()
        .from(keywords)
        .where(
          and(
            eq(keywords.organizationId, orgId),
            eq(keywords.projectId, project.id),
            wanted.length
              ? inArray(keywords.id, wanted)
              : eq(keywords.tracked, true),
          ),
        )
        .orderBy(asc(keywords.keyword))
        .limit(ceiling);

      if (!due.length) {
        return refuse(
          wanted.length
            ? "none of those keyword ids are on this site"
            : "no keywords are being tracked on this site, so there is nothing to check. Name keywordIds to check some anyway.",
        );
      }

      const run = await checkKeywords(orgId, project, due);
      if ("error" in run) return refuse(run.error);

      return answer({
        checked: run.checked,
        failed: run.failed,
        cost: money(run.costMicros),
        costMicros: run.costMicros,
        note: "The positions are recorded; read them back with list_keywords or rank_history.",
      });
    }

    return refuse(`no tool called "${name}"`);
  }
}
