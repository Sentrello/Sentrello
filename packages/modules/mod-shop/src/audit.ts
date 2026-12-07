import {
  activeOrganizationId,
  requirePermission,
  requireSession,
} from "@sentrello/auth/hono";
import { and, db, desc, eq, sql } from "@sentrello/db";
import type {
  ModuleContext,
  RetentionPolicy,
  RouteContext,
} from "@sentrello/module-sdk";
import { defineMiddleware } from "@sentrello/module-sdk";
import { shopAuditLog } from "./schema-sales";

/**
 * Who changed what, in the shop.
 *
 * An order already carries its own history; the catalogue did not. "Who
 * dropped the price of this to £4" and "who turned the live payment
 * connection off" had no answer, which is the first question asked in an
 * incident and the first evidence asked for in an audit.
 *
 * Written as middleware rather than a call in forty handlers, because the one
 * route somebody forgets is the one that matters. Everything that changes
 * something is logged: the method, the path, who did it, and what came back.
 */

/** Anything that looks like a credential never reaches the log. */
export function redact(
  body: unknown,
  depth = 0,
): Record<string, unknown> | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  if (depth > 2) return null;

  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(body as Record<string, unknown>)) {
    if (/secret|key|token|password|signature|cvv|card/i.test(key)) {
      out[key] = "[redacted]";
      continue;
    }
    if (
      value === null ||
      ["string", "number", "boolean"].includes(typeof value)
    ) {
      // Long text is a description, not a change worth keeping in full.
      out[key] =
        typeof value === "string" && value.length > 200
          ? `${value.slice(0, 200)}…`
          : value;
      continue;
    }
    if (Array.isArray(value)) {
      out[key] = `${value.length} item${value.length === 1 ? "" : "s"}`;
      continue;
    }
    const nested = redact(value, depth + 1);
    if (nested) out[key] = nested;
  }
  return out;
}

/** GET changes nothing, and logging reads would bury the writes. */
const CHANGES = new Set(["POST", "PUT", "PATCH", "DELETE"]);

/**
 * How long it is kept: two years.
 *
 * Written by middleware on every change, so unlike a platform audit log of a
 * few hundred rows a year this one grows with how hard the shop is worked — a
 * business tidying a catalogue writes hundreds in an afternoon. Two years is
 * past the point where anybody asks who changed a price, and short enough that
 * the table cannot outlive the machine.
 *
 * **Removed, never emptied.** The detail *is* the record here: a row saying a
 * price was changed, with the before and after taken out of it, is not a
 * lighter audit row — it is a row that cannot answer the question it exists
 * for. So it has one horizon, exactly as the platform's own does.
 *
 * `at` is never null: an audit row is written about something that has already
 * happened, so every row is eligible once it is old enough.
 */
export const AUDIT_LOG: RetentionPolicy<typeof shopAuditLog> = {
  id: "shop-audit-log",
  label: "Shop change log",
  table: shopAuditLog,
  clock: shopAuditLog.at,
  window: () => ({ removeAfterDays: 730 }),
};

export function registerAudit(ctx: ModuleContext) {
  ctx.registerRetention?.(AUDIT_LOG);

  ctx.app.use(
    "/api/shop/*",
    defineMiddleware(async (c, next) => {
      if (!CHANGES.has(c.req.method)) return next();

      /**
       * The body is read before the handler runs, because a request body can
       * only be read once — Hono caches the parsed JSON, so reading it here
       * costs nothing and the handler still gets it.
       *
       * **Only when the request says it is JSON.** That last clause was
       * missing, and it broke every upload in the module. Reading a multipart
       * body with `c.req.json()` consumes it, and the handler's
       * `c.req.formData()` then fails with "incorrect MIME type/boundary" — so
       * `POST /api/shop/products/:id/media` answered `no image was sent` to a
       * perfectly good photograph, from the admin screen and from curl alike.
       * A shop module that cannot be given a product picture, caused by the
       * audit log, and nothing tested either half.
       *
       * The request is still audited. What is not recorded is the payload,
       * which for an upload is a photograph — not something an audit log
       * should be holding anyway.
       */
      let body: Record<string, unknown> | null = null;
      if ((c.req.header("content-type") ?? "").includes("application/json")) {
        try {
          body = redact(await c.req.json());
        } catch {
          body = null;
        }
      }

      await next();

      // Only what actually happened. A refused request is not a change, and a
      // log full of 400s is a log nobody reads.
      if (c.res.status >= 400) return;

      const session = c.get("session");
      const orgId = session?.session?.activeOrganizationId;
      if (!orgId) return;

      try {
        // Its own transaction, a savepoint if this ever runs inside one, so a
        // failed insert cannot abort somebody else's behind the catch below.
        await db.transaction((tx) =>
          tx.insert(shopAuditLog).values({
            organizationId: orgId,
            userId: session?.user?.id ?? null,
            userEmail: session?.user?.email ?? null,
            method: c.req.method,
            path: new URL(c.req.url).pathname,
            status: c.res.status,
            detail: body,
          }),
        );
      } catch (err) {
        // A log that cannot be written must not fail the thing it was logging:
        // a shop that stops taking orders because an audit insert failed is
        // worse than a gap in the audit.
        console.error("[shop] could not write the audit log", err);
      }
    }),
  );
}

/** An entry's id, the only shape `before` takes. */
const ENTRY_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * And a way to read it.
 *
 * Until today nothing did. The middleware above has been writing every change
 * since the log was added and the only thing that had ever read a row back was
 * a test — which is a table that costs a business disk and answers none of the
 * questions it was built for. A log nobody can read is not evidence; it is
 * ballast with an audit log's name on it.
 *
 * Deliberately an endpoint rather than a screen for now. The questions it
 * answers — who dropped this price, who switched the live payment connection —
 * are asked during an incident and by somebody who already has the instance
 * open, and an endpoint they can reach today beats a panel in a design queue.
 *
 * `shop:delete` rather than `shop:read`. The log names people and carries what
 * they typed, so it is the strongest permission this module has rather than
 * the one every member holds.
 */
export function registerAuditReader(ctx: ModuleContext) {
  ctx.app.get(
    "/api/shop/audit-log",
    requireSession(),
    requirePermission({ shop: ["delete"] }),
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      /*
       * Keyset rather than an offset. The log is written to while somebody is
       * paging through it, and an offset would show a row twice and skip
       * another every time a page turned.
       *
       * The key is the last entry's id, read back to its stamp and id here.
       * It was the stamp alone, as the browser printed it, which is to the
       * millisecond while the database keeps the microsecond. Two changes
       * made inside one millisecond, and a page that ended on the later one
       * asked for everything before a stamp already behind the earlier one:
       * that entry was never shown. Equal stamps went the same way through
       * `<`.
       */
      const before = c.req.query("before");
      if (before && !ENTRY_ID.test(before)) {
        return c.json({ error: "before must be an entry's id" }, 400);
      }

      const rows = await db
        .select()
        .from(shopAuditLog)
        .where(
          and(
            eq(shopAuditLog.organizationId, orgId),
            before
              ? sql`(${shopAuditLog.at}, ${shopAuditLog.id}) < (
                  select at, id from ${shopAuditLog}
                  where id = ${before} and organization_id = ${orgId}
                )`
              : undefined,
          ),
        )
        .orderBy(desc(shopAuditLog.at), desc(shopAuditLog.id))
        .limit(100);

      return c.json({
        entries: rows,
        // What to ask for next, or nothing when this was the last page.
        before: rows.length === 100 ? (rows.at(-1)?.id ?? null) : null,
      });
    },
  );
}
