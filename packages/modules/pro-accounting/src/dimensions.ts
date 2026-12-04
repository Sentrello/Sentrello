import {
  activeOrganizationId,
  requirePermission,
  requireSession,
} from "@sentrello/auth/hono";
import { and, asc, db, eq, isNull, schema } from "@sentrello/db";
import {
  type DimensionKind,
  KINDS,
  type Tagging,
  ownedDimension,
  taggingFrom,
} from "@sentrello/db/ledger";
import { asFlag, asTextOrNothing } from "@sentrello/db/request-values";
import { asText } from "@sentrello/db/text-columns";
import type { ModuleContext, RouteContext } from "@sentrello/module-sdk";
import type { ProOnly } from "./helpers";

/**
 * Which part of the business a figure belongs to.
 *
 * A builder wants to know whether the kitchen job made money. A shop with two
 * branches wants each one's profit and loss on its own. Neither is answerable
 * from a chart of accounts, because an account says *what* was spent and this
 * says *which part of the business* spent it — so a business that needs both
 * ends up inventing "Fuel — Branch A" and "Fuel — Branch B" and doubling its
 * chart every time it opens a shop.
 *
 * Two kinds, used together and meaning different things. A class is a job, a
 * project, a department, a product line; a location is a branch, a van, a site.
 *
 * They live on the journal line rather than the entry, so one bill can cover
 * two jobs — and a business forced to split it into two bills to report on
 * them stops bothering.
 *
 * `ownedDimension` and `taggingFrom` live in `@sentrello/db/ledger` now, not
 * here: a transaction tags itself on the Free side, a bill line tags itself
 * on this one, and the check has to be one implementation or it drifts.
 * Re-exported so this file's own routes keep working.
 */
export { type DimensionKind, KINDS, type Tagging, ownedDimension, taggingFrom };

export function registerDimensions(ctx: ModuleContext, proOnly: ProOnly) {
  ctx.app.get(
    "/api/dimensions",
    requireSession(),
    requirePermission({ bookkeeping: ["read"] }),
    proOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const includeArchived = c.req.query("archived") === "yes";
      const rows = await db
        .select()
        .from(schema.dimensions)
        .where(
          and(
            eq(schema.dimensions.organizationId, orgId),
            ...(includeArchived ? [] : [isNull(schema.dimensions.archivedAt)]),
          ),
        )
        .orderBy(asc(schema.dimensions.kind), asc(schema.dimensions.name));
      return c.json({ dimensions: rows });
    },
  );

  ctx.app.post(
    "/api/dimensions",
    requireSession(),
    requirePermission({ bookkeeping: ["create"] }),
    proOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const body = (await c.req.json().catch(() => ({}))) as Record<
        string,
        unknown
      >;

      const kind = asText(body.kind, "kind");
      if (!KINDS.includes(kind as DimensionKind)) {
        return c.json({ error: "a class or a location" }, 400);
      }
      const name = asText(body.name, "name").trim().slice(0, 80);
      if (!name) return c.json({ error: "give it a name" }, 400);

      const [clash] = await db
        .select({ id: schema.dimensions.id })
        .from(schema.dimensions)
        .where(
          and(
            eq(schema.dimensions.organizationId, orgId),
            eq(schema.dimensions.kind, kind),
            eq(schema.dimensions.name, name),
            isNull(schema.dimensions.archivedAt),
          ),
        )
        .limit(1);
      if (clash) {
        // Two live classes with one name is a report split in half and nobody
        // able to tell which half is which.
        return c.json({ error: `there is already a ${kind} called that` }, 409);
      }

      const [made] = await db
        .insert(schema.dimensions)
        .values({
          organizationId: orgId,
          kind,
          name,
          code: asTextOrNothing(body.code, "code")?.trim().slice(0, 20) || null,
        })
        .returning();
      return c.json({ dimension: made }, 201);
    },
  );

  /**
   * Retiring one, which is the only way it ever goes away.
   *
   * A job that ended still has a year of figures posted against it. Deleting it
   * would leave every one of them pointing at nothing, and the report that
   * explained last year's profit would stop explaining it.
   */
  ctx.app.post(
    "/api/dimensions/:id/archive",
    requireSession(),
    requirePermission({ bookkeeping: ["update"] }),
    proOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const body = (await c.req.json().catch(() => ({}))) as Record<
        string,
        unknown
      >;
      const [row] = await db
        .update(schema.dimensions)
        .set({
          archivedAt: !asFlag(body.archived, "archived", true)
            ? null
            : new Date(),
        })
        .where(
          and(
            eq(schema.dimensions.id, c.req.param("id") ?? ""),
            eq(schema.dimensions.organizationId, orgId),
          ),
        )
        .returning();
      if (!row) return c.json({ error: "not found" }, 404);
      return c.json({ dimension: row });
    },
  );
}
