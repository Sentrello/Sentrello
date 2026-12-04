import {
  activeOrganizationId,
  requirePermission,
  requireSession,
} from "@sentrello/auth/hono";
import { and, db, eq, inArray, isNotNull, sql } from "@sentrello/db";
import type { ModuleContext, RouteContext } from "@sentrello/module-sdk";
import { posSettingsFor } from "./adjustments";
import type { ModuleOnly } from "./helpers";
import {
  adjustments,
  closures,
  drawers,
  receipts,
  settings,
  tickets,
} from "./schema";
import { shop } from "./shop-api";

/**
 * Rehearsal mode: the whole till, with nothing reaching the books.
 *
 * An owner cannot learn a till by reading about it, and before this the only
 * place to practise was the real thing — so a Sunday afternoon of pretend sales
 * left journal entries, stock off the shelf and figures in a month's takings,
 * and the only way back was an accountant picking entries out by hand.
 *
 * What makes this honest is that nothing is simulated. A rehearsal sale rings
 * up, splits, refunds, prints and cashes up through exactly the code a real one
 * does, and the single difference is that every posting path asks
 * `postingAllowed` first and is told no. A sandbox that ran its own cut-down
 * path would teach somebody a till they do not have.
 */
export function registerSandbox(ctx: ModuleContext, moduleOnly: ModuleOnly) {
  /** What is in the sandbox, so leaving it and wiping it can say so. */
  const held = async (orgId: string) => {
    const [row] = await db
      .select({
        bills: sql<number>`count(*)::int`,
        // 64 bits: every rehearsal ever rung adds up past what 32 hold, and
        // the cast to them was a 500 on the screen that offers the wipe.
        taken:
          sql<number>`coalesce(sum(${tickets.paidCents}), 0)::bigint`.mapWith(
            Number,
          ),
        open: sql<number>`count(*) filter (where ${tickets.status} = 'open')::int`,
      })
      .from(tickets)
      .where(and(eq(tickets.organizationId, orgId), eq(tickets.sandbox, true)));
    const [box] = await db
      .select({ drawers: sql<number>`count(*)::int` })
      .from(drawers)
      .where(
        and(
          eq(drawers.organizationId, orgId),
          eq(drawers.sandbox, true),
          eq(drawers.status, "open"),
        ),
      );
    return {
      bills: row?.bills ?? 0,
      openBills: row?.open ?? 0,
      takenCents: row?.taken ?? 0,
      openDrawers: box?.drawers ?? 0,
    };
  };

  ctx.app.get(
    "/api/pos/sandbox",
    moduleOnly,
    requireSession(),
    requirePermission({ pos: ["read"] }),
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const policy = await posSettingsFor(orgId);
      return c.json({ sandbox: policy.sandbox, held: await held(orgId) });
    },
  );

  /**
   * Going in, and coming out.
   *
   * Coming out is the half that matters, and it says what it is about to start
   * doing rather than flipping quietly: the next sale takes real money, moves
   * real stock and posts to the books. A till that changed that under somebody
   * mid-service would be the worst possible place for a surprise.
   *
   * What was rehearsed is left alone either way. Leaving the sandbox does not
   * throw the practice away — somebody may want to look at what they did, and a
   * switch that also deleted data would be two actions wearing one button.
   */
  ctx.app.post(
    "/api/pos/sandbox",
    moduleOnly,
    requireSession(),
    requirePermission({ pos: ["manage"] }),
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const body = (await c.req.json().catch(() => ({}))) as { on?: boolean };
      if (typeof body.on !== "boolean") {
        return c.json({ error: "say whether to rehearse or to go live" }, 400);
      }

      await posSettingsFor(orgId);
      const [row] = await db
        .update(settings)
        .set({ sandbox: body.on })
        .where(eq(settings.organizationId, orgId))
        .returning();

      /*
       * A bill left open across the switch is the one thing that cannot be
       * silently carried. It keeps whichever answer it was opened with — which
       * is right, and would surprise somebody who pressed "go live" and then
       * tendered it — so the answer says how many there are and the screen
       * repeats it.
       */
      const state = await held(orgId);
      return c.json({
        sandbox: row?.sandbox ?? body.on,
        held: state,
        note: body.on
          ? "Nothing rung up from now on reaches the books, the stock or the takings."
          : state.openBills > 0
            ? `Sales from now on take real money, move real stock and post to the books. ${state.openBills} rehearsal bill${state.openBills === 1 ? "" : "s"} still open, and ${state.openBills === 1 ? "it stays a rehearsal" : "they stay rehearsals"}.`
            : "Sales from now on take real money, move real stock and post to the books.",
      });
    },
  );

  /**
   * Throw the practice away, in one action.
   *
   * `pos:manage`, and it refuses while the till is still rehearsing: wiping the
   * sandbox from under somebody who is mid-practice deletes the bill in front of
   * them. Go live first, then clear up — which is also the order an owner
   * actually does it in.
   *
   * The till's own rows go before Shop's, because an order is only reachable
   * through the ticket that made it. Adjustments and receipts are deleted by
   * name rather than left to a cascade: both outlive their ticket on purpose, so
   * a void or a reprint stays readable after a bill is gone.
   */
  ctx.app.delete(
    "/api/pos/sandbox",
    moduleOnly,
    requireSession(),
    requirePermission({ pos: ["manage"] }),
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const policy = await posSettingsFor(orgId);
      if (policy.sandbox) {
        return c.json(
          { error: "go live first — this deletes what is on the screen" },
          409,
        );
      }

      const rehearsed = await db
        .select({ id: tickets.id })
        .from(tickets)
        .where(
          and(eq(tickets.organizationId, orgId), eq(tickets.sandbox, true)),
        );
      const ids = rehearsed.map((t) => t.id);

      if (ids.length > 0) {
        await db
          .delete(receipts)
          .where(
            and(
              eq(receipts.organizationId, orgId),
              inArray(receipts.ticketId, ids),
            ),
          );
        await db
          .delete(adjustments)
          .where(
            and(
              eq(adjustments.organizationId, orgId),
              inArray(adjustments.ticketId, ids),
            ),
          );
        await db.delete(tickets).where(inArray(tickets.id, ids));
      }

      /*
       * The drawers too, once there are no tickets pointing at them. A sandbox
       * drawer that stayed behind would turn up in next week's cash-up list as
       * a shift nobody worked.
       *
       * Its Z reading goes with it, and it is named rather than cascaded for the
       * same reason the voids are: a closure outlives its drawer so that last
       * year's readings stay readable. **The Z number it used is not given
       * back** — the sequence only ever goes up, which is what makes a missing
       * Z something somebody can ask about. A practice evening therefore leaves
       * a gap in the numbering, and a gap is the honest record of one.
       */
      const sandboxDrawers = await db
        .select({ id: drawers.id })
        .from(drawers)
        .where(
          and(eq(drawers.organizationId, orgId), eq(drawers.sandbox, true)),
        );
      if (sandboxDrawers.length > 0) {
        await db.delete(closures).where(
          inArray(
            closures.drawerId,
            sandboxDrawers.map((d) => d.id),
          ),
        );
      }
      const boxes = await db
        .delete(drawers)
        .where(
          and(eq(drawers.organizationId, orgId), eq(drawers.sandbox, true)),
        )
        .returning({ id: drawers.id });

      const shopSide = await shop().discardRehearsals(orgId);
      return c.json({
        bills: ids.length,
        drawers: boxes.length,
        orders: shopSide.orders,
        baskets: shopSide.baskets,
      });
    },
  );
}

/** Whether anything in this business was rung up as a rehearsal. */
export async function anyRehearsals(orgId: string): Promise<boolean> {
  const [row] = await db
    .select({ id: tickets.id })
    .from(tickets)
    .where(
      and(
        eq(tickets.organizationId, orgId),
        eq(tickets.sandbox, true),
        isNotNull(tickets.id),
      ),
    )
    .limit(1);
  return row !== undefined;
}
