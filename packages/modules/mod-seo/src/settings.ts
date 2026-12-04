import {
  activeOrganizationId,
  requirePermission,
  requireSession,
} from "@sentrello/auth/hono";
import { and, at, db, desc, eq, gte, sql } from "@sentrello/db";
import { asFlag, asWholeNumber } from "@sentrello/db/request-values";
import { record } from "@sentrello/db/security-events";
import { asText } from "@sentrello/db/text-columns";
import { dayAfter, demandDay } from "@sentrello/db/timezone";
import type { ModuleContext, RouteContext } from "@sentrello/module-sdk";
import { secrets } from "@sentrello/module-sdk";
import { SeoCloud } from "./cloud";
import { DataForSeo } from "./dataforseo";
import { type ModuleOnly, asTotal } from "./helpers";
import { settings, usage } from "./schema";
import { money, sourceFor, spentThisMonth } from "./source";

/**
 * Which source the data comes from, and what it has cost.
 *
 * The choice is the first thing a business makes and the last thing they think
 * about, so this screen has to answer both: which way is it set up, and what
 * am I spending. The second question is the one every SEO tool ducks, and it
 * is the one people ask by the second week.
 */
export function registerSettings(ctx: ModuleContext, moduleOnly: ModuleOnly) {
  ctx.app.get(
    "/api/seo/settings",
    requireSession(),
    requirePermission({ seo: ["read"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const [row] = await db
        .select()
        .from(settings)
        .where(eq(settings.organizationId, orgId))
        .limit(1);

      const spentMicros = await spentThisMonth(orgId);

      /**
       * What the money went on, by kind.
       *
       * A single monthly total tells a business it is spending and not what to
       * do about it. Broken down, "rank tracking is 90% of this" is a sentence
       * they can act on by tracking fewer keywords less often.
       */
      const from = new Date();
      from.setUTCDate(1);
      from.setUTCHours(0, 0, 0, 0);
      const byOperation = await db
        .select({
          operation: usage.operation,
          costMicros:
            sql<number>`coalesce(sum(${usage.costMicros}), 0)::bigint`.mapWith(
              asTotal,
            ),
          calls: sql<number>`count(*)::int`,
        })
        .from(usage)
        .where(and(eq(usage.organizationId, orgId), gte(usage.at, from)))
        .groupBy(usage.operation)
        .orderBy(desc(sql`sum(${usage.costMicros})`));

      let cloudBalance: Record<string, number> | null = null;
      /**
       * The same figure for the other half.
       *
       * A business on its own account was shown nothing about it beyond the
       * login — not what is left in it, and not whether the two subscriptions
       * half this module needs are actually bought. The provider answers all
       * three for nothing, so there is no reason to keep it secret.
       */
      let ownAccount: {
        balanceMicros: number;
        balance: string;
        missing: string[];
      } | null = null;

      const source = await sourceFor(orgId);
      if (!("error" in source)) {
        if (source.provider instanceof SeoCloud) {
          // Best effort: a balance we cannot reach is not a reason for the
          // settings screen to fail to load.
          cloudBalance = await source.provider.balance().catch(() => null);
        } else if (source.kind === "own" && source.provider.account) {
          const found = await source.provider.account().catch(() => null);
          if (found) {
            ownAccount = {
              balanceMicros: found.balanceMicros,
              balance: money(found.balanceMicros),
              missing: [
                ...(found.backlinksUntil ? [] : ["backlinks"]),
                ...(found.aiVisibilityUntil ? [] : ["AI visibility"]),
              ],
            };
          }
        }
      }

      return c.json({
        source: row?.source ?? "cloud",
        // Whether an account is configured, never what it is.
        hasOwnAccount: Boolean(row?.providerLogin && row.providerPassword),
        ownAccountLogin: row?.providerLogin ?? null,
        verifiedAt: row?.verifiedAt ?? null,
        defaultLocation: row?.defaultLocation ?? "United States",
        defaultLanguage: row?.defaultLanguage ?? "en",
        monthlyCapMicros: row?.monthlyCapMicros ?? 0,
        // Whether a key exists and when it was made, never the key itself. It
        // was shown once, at the moment it was issued, and cannot be read
        // back — losing one means issuing another, which takes a second.
        hasAgentKey: Boolean(row?.agentKey),
        agentKeyIssuedAt: row?.agentKeyIssuedAt ?? null,
        agentMaySpend: row?.agentMaySpend ?? false,
        spentThisMonthMicros: spentMicros,
        spentThisMonth: money(spentMicros),
        byOperation,
        cloudBalance,
        ownAccount,
      });
    },
  );

  ctx.app.put(
    "/api/seo/settings",
    requireSession(),
    requirePermission({ seo: ["update"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const body = (await c.req.json().catch(() => ({}))) as Record<
        string,
        unknown
      >;

      const patch: Record<string, unknown> = { updatedAt: new Date() };

      if (body.source !== undefined) {
        const source = asText(body.source, "source");
        if (source !== "cloud" && source !== "own") {
          return c.json(
            { error: "Sentrello SEO Cloud, or your own account" },
            400,
          );
        }
        patch.source = source;
      }
      if (body.defaultLocation !== undefined) {
        patch.defaultLocation =
          asText(body.defaultLocation, "defaultLocation").trim().slice(0, 80) ||
          "United States";
      }
      if (body.defaultLanguage !== undefined) {
        patch.defaultLanguage =
          asText(body.defaultLanguage, "defaultLanguage").trim().slice(0, 10) ||
          "en";
      }
      if (body.monthlyCapMicros !== undefined) {
        const cap = asWholeNumber(body.monthlyCapMicros, "monthlyCapMicros");
        if (!Number.isFinite(cap) || cap < 0) {
          return c.json(
            { error: "a limit is a positive amount, or nothing" },
            400,
          );
        }
        patch.monthlyCapMicros = Math.round(cap);
      }
      /**
       * Whether an agent may spend money.
       *
       * Off until somebody turns it on, and worth the extra click. Every
       * other way of buying data in this module goes through a screen where a
       * person sees the price and presses the button; an agent sees neither
       * and asks nobody. With this on, the monthly cap is the whole of what
       * stands between a loop in somebody's script and a bill.
       */
      if (body.agentMaySpend !== undefined) {
        patch.agentMaySpend = asFlag(
          body.agentMaySpend,
          "agentMaySpend",
          false,
        );
      }

      await db
        .insert(settings)
        .values({ organizationId: orgId, ...patch })
        .onConflictDoUpdate({
          target: settings.organizationId,
          // Only what was sent: the credentials live on this row and are not
          // this half of the screen's to clear.
          set: patch,
        });

      return c.json({ ok: true });
    },
  );

  /**
   * A business's own provider account, checked before it is stored.
   *
   * Verified rather than trusted, for the same reason every other integration
   * in the product is: credentials that are saved and turn out to be wrong
   * fail later, in a nightly job, on a screen nobody is looking at.
   */
  ctx.app.put(
    "/api/seo/settings/account",
    requireSession(),
    requirePermission({ seo: ["update"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const body = (await c.req.json().catch(() => ({}))) as Record<
        string,
        unknown
      >;

      const login = asText(body.login, "login").trim().slice(0, 190);
      const password = asText(body.password, "password");
      if (!login || !password) {
        return c.json({ error: "the login and password for the account" }, 400);
      }

      const provider = new DataForSeo({ login, password });
      let account: Awaited<ReturnType<typeof provider.account>>;
      try {
        /**
         * The one question that costs nothing.
         *
         * This used to verify with a keyword lookup — real data, really
         * billed, about 1.3¢ a go, charged to somebody for the privilege of
         * typing their password correctly, and charged again for each typo.
         * The account endpoint is free and proves the same thing better: it
         * answers as the account rather than as a query against it.
         */
        account = await provider.account();
      } catch (err) {
        return c.json(
          {
            error: `the provider refused those details: ${(err as Error).message}`,
          },
          400,
        );
      }

      /**
       * Sealed once, used twice.
       *
       * Two calls would produce two different ciphertexts — the nonce is
       * random — and, worse, would be two places for the sealing to be
       * dropped. Breaking either one on its own changed nothing, which is how
       * the duplication was found.
       */
      const stored = {
        source: "own",
        providerLogin: login,
        providerPassword: secrets.seal(password),
        verifiedAt: new Date(),
        updatedAt: new Date(),
      };

      await db
        .insert(settings)
        .values({ organizationId: orgId, ...stored })
        .onConflictDoUpdate({
          target: settings.organizationId,
          set: stored,
        });

      await record({
        organizationId: orgId,
        actor: c.get("session").user,
        action: "seo.account.connected",
        detail: { login },
      });

      /**
       * What was found, because valid is not the same as usable.
       *
       * Backlinks and AI visibility are sold as subscriptions rather than per
       * call. Credentials can be right while those two are not bought, and
       * without this the business finds out a fortnight later, from a nightly
       * job that failed, on a screen nobody is looking at.
       */
      const missing: string[] = [];
      if (!account.backlinksUntil) missing.push("backlinks");
      if (!account.aiVisibilityUntil) missing.push("AI visibility");

      return c.json({
        ok: true,
        verified: true,
        balanceMicros: account.balanceMicros,
        balance: money(account.balanceMicros),
        missing,
      });
    },
  );

  ctx.app.delete(
    "/api/seo/settings/account",
    requireSession(),
    requirePermission({ seo: ["update"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      await db
        .update(settings)
        .set({
          // Back to the Cloud, rather than to nothing: a business that
          // disconnects its own account should not find the module dead.
          source: "cloud",
          providerLogin: null,
          providerPassword: null,
          verifiedAt: null,
          updatedAt: new Date(),
        })
        .where(eq(settings.organizationId, orgId));

      await record({
        organizationId: orgId,
        actor: c.get("session").user,
        action: "seo.account.disconnected",
        detail: {},
      });

      return c.json({ ok: true });
    },
  );

  /** What was spent, line by line, for somebody checking a bill. */
  ctx.app.get(
    "/api/seo/usage",
    requireSession(),
    requirePermission({ seo: ["read"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const days = Math.min(
        Math.max(Number(c.req.query("days") ?? 30), 1),
        365,
      );

      /**
       * An audit feed, so the filters are a date range and an operation —
       * "what was spent in March on rank checks" is the question a bill
       * raises, and a search box cannot ask it. `from`/`to` beat the `days`
       * window when given; the answer carries `total` beside the rows, the
       * same list contract every converted screen speaks.
       */
      const from = c.req.query("from");
      const to = c.req.query("to");
      const operation = (c.req.query("operation") ?? "").trim();
      const perPage = Math.min(
        200,
        Math.max(1, Number.parseInt(c.req.query("perPage") ?? "50", 10) || 50),
      );
      const page = Math.max(
        1,
        Number.parseInt(c.req.query("page") ?? "1", 10) || 1,
      );

      const where = and(
        eq(usage.organizationId, orgId),
        from
          ? gte(usage.at, demandDay(from))
          : gte(usage.at, new Date(Date.now() - days * 86_400_000)),
        // The whole of the day named, not midnight at its start.
        ...(to ? [sql`${usage.at} < ${at(dayAfter(to))}`] : []),
        ...(operation ? [eq(usage.operation, operation)] : []),
        ...(c.req.query("projectId")
          ? [eq(usage.projectId, c.req.query("projectId") as string)]
          : []),
      );

      const [rows, [counted]] = await Promise.all([
        db
          .select()
          .from(usage)
          .where(where)
          // An audit records its lookups in one instant, so the id settles
          // their order and a page turn neither repeats nor drops one.
          .orderBy(desc(usage.at), desc(usage.id))
          .limit(perPage)
          .offset((page - 1) * perPage),
        db
          .select({ total: sql<number>`count(*)::int` })
          .from(usage)
          .where(where),
      ]);
      return c.json({ usage: rows, total: counted?.total ?? 0, page, perPage });
    },
  );
}
