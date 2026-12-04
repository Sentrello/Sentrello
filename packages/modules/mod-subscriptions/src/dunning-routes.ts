import {
  activeOrganizationId,
  requirePermission,
  requireSession,
} from "@sentrello/auth/hono";
import { and, db, eq, ilike, inArray, or, schema, sql } from "@sentrello/db";
import { invoiceStatus } from "@sentrello/db/money";
import { emailAdapter, mailConfigured } from "@sentrello/email";
import type { ModuleContext, RouteContext } from "@sentrello/module-sdk";
import {
  DUNNING_DEFAULTS,
  dunningSettingsFor,
  manualAttempt,
  validSchedule,
} from "./dunning";
import { type ModuleOnly, asTotal } from "./helpers";
import { dunningCycles, dunningSettings } from "./schema";

/**
 * The screens' side of dunning: which subscriptions are in trouble, what has
 * been tried, what happens next — and the two things a person can do about it
 * (chase now, and change the cadence).
 *
 * The engine itself lives in `dunning.ts` and runs from the nightly job;
 * nothing here moves the schedule except the explicit "chase now".
 */
export function registerDunning(ctx: ModuleContext, moduleOnly: ModuleOnly) {
  /**
   * Everything being (or recently) chased, newest trouble first.
   *
   * The list machinery's contract: `q`, `sort`/`order` from an allow-list,
   * `page`/`perPage`, a `state` filter, and an answer of `{ dunning, total }`.
   */
  ctx.app.get(
    "/api/subscriptions/dunning",
    requireSession(),
    requirePermission({ subscriptions: ["read"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));

      const q = (c.req.query("q") ?? "").trim();
      const stateFilter = c.req.query("state");
      const perPage = Math.min(
        200,
        Math.max(1, Number.parseInt(c.req.query("perPage") ?? "25", 10) || 25),
      );
      const page = Math.max(
        1,
        Number.parseInt(c.req.query("page") ?? "1", 10) || 1,
      );

      // Sorting by allow-list: a field from the browser is somebody else's
      // SQL if it is ever interpolated.
      const dir = c.req.query("order") === "asc" ? sql`asc` : sql`desc`;
      const sortKey = c.req.query("sort") ?? "startedAt";
      const sortColumn =
        sortKey === "nextAttemptAt"
          ? dunningCycles.nextAttemptAt
          : dunningCycles.startedAt;
      const ordering = sql`${sortColumn} ${dir} nulls last`;

      const term = q ? `%${q.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%` : null;
      const where = and(
        eq(dunningCycles.organizationId, orgId),
        stateFilter ? eq(dunningCycles.state, stateFilter) : undefined,
        term
          ? or(
              ilike(schema.contacts.name, term),
              ilike(schema.contacts.email, term),
              ilike(schema.invoices.number, term),
            )
          : undefined,
      );

      const rows = await db
        .select({
          id: dunningCycles.id,
          profileId: dunningCycles.profileId,
          state: dunningCycles.state,
          startedAt: dunningCycles.startedAt,
          nextAttemptAt: dunningCycles.nextAttemptAt,
          attempts: dunningCycles.attempts,
          closedAt: dunningCycles.closedAt,
          customerName: schema.contacts.name,
          customerEmail: schema.contacts.email,
          planName: schema.recurringProfiles.name,
          subscriptionStatus: schema.recurringProfiles.status,
          invoiceId: schema.invoices.id,
          invoiceNumber: schema.invoices.number,
          totalCents: schema.invoices.totalCents,
          currency: schema.invoices.currency,
          /**
           * The match count rides along on every row rather than being a
           * second query with the same three joins, which the two copies
           * would let drift apart. A page past the end reads a total of
           * zero — harmless, since the pager only lands there when the
           * last row of a page is resolved while somebody is on it.
           */
          matchTotal: sql<number>`count(*) over()::int`,
        })
        .from(dunningCycles)
        .innerJoin(
          schema.recurringProfiles,
          and(
            eq(dunningCycles.profileId, schema.recurringProfiles.id),
            eq(
              dunningCycles.organizationId,
              schema.recurringProfiles.organizationId,
            ),
          ),
        )
        .innerJoin(
          schema.invoices,
          and(
            eq(dunningCycles.invoiceId, schema.invoices.id),
            eq(dunningCycles.organizationId, schema.invoices.organizationId),
          ),
        )
        .leftJoin(
          schema.contacts,
          and(
            eq(schema.recurringProfiles.contactId, schema.contacts.id),
            eq(schema.contacts.organizationId, orgId),
          ),
        )
        .where(where)
        /*
         * The id behind the sort. One run opens every cycle it finds with the
         * same \`now\`, so a morning's declines all share a start, and without a
         * tie-break a page turn showed one of them twice and another never.
         */
        .orderBy(ordering, sql`${dunningCycles.id} ${dir}`)
        .limit(perPage)
        .offset((page - 1) * perPage);

      // What is still owed, from the payments actually recorded — one grouped
      // query for the page, not one per row.
      const invoiceIds = rows.map((r) => r.invoiceId);
      const paid = invoiceIds.length
        ? await db
            .select({
              invoiceId: schema.payments.invoiceId,
              paidCents: sql<number>`coalesce(sum(
                ${schema.payments.amountCents}
              ), 0)::bigint`.mapWith(asTotal),
            })
            .from(schema.payments)
            .where(
              and(
                eq(schema.payments.organizationId, orgId),
                inArray(schema.payments.invoiceId, invoiceIds),
              ),
            )
            .groupBy(schema.payments.invoiceId)
        : [];

      return c.json({
        dunning: rows.map(({ matchTotal: _, ...row }) => {
          const paidCents =
            paid.find((p) => p.invoiceId === row.invoiceId)?.paidCents ?? 0;
          return {
            ...row,
            balanceDueCents: invoiceStatus(row.totalCents, paidCents)
              .balanceDue,
          };
        }),
        total: rows[0]?.matchTotal ?? 0,
        page,
        perPage,
      });
    },
  );

  /** The cadence this business chases on. */
  ctx.app.get(
    "/api/subscriptions/dunning/settings",
    requireSession(),
    requirePermission({ subscriptions: ["read"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      return c.json({
        settings: await dunningSettingsFor(orgId),
        defaults: DUNNING_DEFAULTS,
      });
    },
  );

  ctx.app.put(
    "/api/subscriptions/dunning/settings",
    requireSession(),
    requirePermission({ subscriptions: ["manage"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const body = (await c.req.json().catch(() => ({}))) as {
        startAfterDays?: unknown;
        retryDays?: unknown;
      };
      const complaint = validSchedule(body.startAfterDays, body.retryDays);
      if (complaint) return c.json({ error: complaint }, 400);

      const values = {
        organizationId: orgId,
        startAfterDays: body.startAfterDays as number,
        retryDays: body.retryDays as number[],
      };
      const [row] = await db
        .insert(dunningSettings)
        .values(values)
        .onConflictDoUpdate({
          target: dunningSettings.organizationId,
          set: values,
        })
        .returning();
      return c.json({
        settings: {
          startAfterDays: row?.startAfterDays,
          retryDays: row?.retryDays,
        },
      });
    },
  );

  /**
   * Chase one subscription now, because a person asked.
   *
   * The same button also revives a parked subscription whose invoice was
   * finally settled — the engine checks the money before it writes anything,
   * so "chase" against a paid invoice becomes a recovery, not a letter.
   */
  ctx.app.post(
    "/api/subscriptions/:id/dunning/retry",
    requireSession(),
    requirePermission({ subscriptions: ["manage"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const result = await manualAttempt(
        orgId,
        c.req.param("id") ?? "",
        mailConfigured() ? emailAdapter() : null,
      );
      if ("error" in result) return c.json(result, 409);
      return c.json(result);
    },
  );
}
