import {
  activeOrganizationId,
  requirePermission,
  requireSession,
} from "@sentrello/auth/hono";
import { and, db, eq, inArray, sql } from "@sentrello/db";
import { asText } from "@sentrello/db/text-columns";
import type { ModuleContext, RouteContext } from "@sentrello/module-sdk";
import { liveCollectionFor } from "./collect";
import { type ModuleOnly, oneAtATime } from "./helpers";
import {
  billParts,
  lineFires,
  ticketLineModifiers,
  ticketTables,
  tickets,
} from "./schema";
import { shop } from "./shop-api";
import { wayPrice } from "./ways";

/**
 * Two bills becoming one.
 *
 * It is one of the most ordinary things that happens in a dining room and the
 * till could not do it. Two friends at the bar move to a table; a four becomes
 * a six when the others arrive; somebody opens a second bill for a table that
 * already had one because the first was on the other terminal. Without this the
 * answer was to read one bill out loud and ring it up again on the other, which
 * takes a minute, double-counts the kitchen and loses every note.
 *
 * **Quantities add, and nothing else does.** A line is the same line only when
 * it is the same variant *and* the same variation — the choices and the note,
 * run together into a key the till already computes. Two flat whites with oat
 * milk become one line of two; a flat white with oat milk and one without stay
 * two lines, because they are two drinks and somebody has to carry them to the
 * right person.
 *
 * What moves with the lines: the choices and notes hanging off each one, and the
 * record of what has already been sent to the kitchen. That last is the one that
 * would hurt: a merged line with no fire against it looks unsent, and the pass
 * would cook a second lot of everything the other table had already eaten.
 */
export function registerMerge(ctx: ModuleContext, moduleOnly: ModuleOnly) {
  const ticketFor = async (orgId: string, id: string) => {
    const [row] = await db
      .select()
      .from(tickets)
      .where(and(eq(tickets.id, id), eq(tickets.organizationId, orgId)))
      .limit(1);
    return row ?? null;
  };

  ctx.app.post(
    "/api/pos/tickets/:id/merge",
    moduleOnly,
    requireSession(),
    requirePermission({ pos: ["sell"] }),
    async (c: RouteContext) => {
      // Both bills, so a join and a payment on either one cannot overlap.
      const asked = (await c.req.json().catch(() => ({}))) as {
        from?: unknown;
      };
      const other = asText(asked.from, "from").trim();
      return oneAtATime(
        activeOrganizationId(c.get("session")),
        [c.req.param("id") ?? "", other],
        async () => {
          const orgId = activeOrganizationId(c.get("session"));
          const into = await ticketFor(orgId, c.req.param("id") ?? "");
          if (!into) return c.json({ error: "no such sale" }, 404);

          const body = (await c.req.json().catch(() => ({}))) as {
            from?: string;
          };
          const fromId = asText(body.from, "from").trim();
          if (!fromId) return c.json({ error: "which sale is moving?" }, 400);
          if (fromId === into.id) {
            return c.json({ error: "that is the same sale" }, 400);
          }
          const from = await ticketFor(orgId, fromId);
          if (!from) return c.json({ error: "no such sale to move" }, 404);

          for (const ticket of [into, from]) {
            if (ticket.status !== "open") {
              return c.json(
                { error: "both sales have to still be open to join them" },
                409,
              );
            }
          }

          /*
           * Practice and real money never mix.
           *
           * A rehearsal posts nothing; a real bill posts everything. Joining one to
           * the other would make a single bill that has to be both, and whichever
           * answer it took would be wrong about half of itself — either a real sale
           * silently stops reaching the books, or an owner's practice lands in them.
           */
          if (into.sandbox !== from.sandbox) {
            return c.json(
              {
                error:
                  "one of those is a rehearsal and the other is a real sale — they cannot be joined",
              },
              409,
            );
          }

          /*
           * Not while a card machine is holding either of them. The reader was asked
           * for a figure, and moving the lines under it would settle a sale for an
           * amount nobody agreed to.
           */
          for (const ticket of [into, from]) {
            if (await liveCollectionFor(orgId, ticket.id)) {
              return c.json(
                {
                  error:
                    "a card reader is waiting on one of those — finish there first",
                },
                409,
              );
            }
          }

          /*
           * And not once either has been split. The shares were worked out against a
           * total, written down cent-exact, and a bill whose total has moved since is
           * a set of shares that no longer add up to it.
           */
          const split = await db
            .select({ id: billParts.id })
            .from(billParts)
            .where(
              and(
                eq(billParts.organizationId, orgId),
                inArray(billParts.ticketId, [into.id, from.id]),
              ),
            )
            .limit(1);
          if (split.length > 0) {
            return c.json(
              {
                error:
                  "one of those is already split — join them before splitting",
              },
              409,
            );
          }

          const target = into.checkoutToken
            ? await shop().checkoutByToken(orgId, into.checkoutToken)
            : null;
          const source = from.checkoutToken
            ? await shop().checkoutByToken(orgId, from.checkoutToken)
            : null;

          let moved = 0;
          if (source && !target) {
            /*
             * Nothing has been rung onto this bill yet, so it takes the other's
             * basket whole.
             *
             * The ordinary case rather than an edge one: somebody seats a party,
             * opens their table and moves the bar tab onto it. Moving the token is
             * also the only version of this that cannot lose anything — no line is
             * re-rung, so no price is recomputed, no stock is touched and every
             * choice, note and chit stays attached to the line it belongs to. All
             * that changes is which bill the basket answers to.
             */
            const theirs = await shop().viewCheckout(source);
            moved = theirs?.lines.length ?? 0;
            await db
              .update(tickets)
              .set({ checkoutToken: from.checkoutToken })
              .where(eq(tickets.id, into.id));
            for (const table of [ticketLineModifiers, lineFires]) {
              await db
                .update(table)
                .set({ ticketId: into.id })
                .where(
                  and(
                    eq(table.organizationId, orgId),
                    eq(table.ticketId, from.id),
                  ),
                );
            }
            await db
              .update(tickets)
              .set({ checkoutToken: null })
              .where(eq(tickets.id, from.id));
          } else if (source && target) {
            const theirs = await shop().viewCheckout(source);
            const lines = theirs?.lines ?? [];

            /*
             * Their choices and notes, and what the kitchen already knows, read
             * before anything moves. Both key on a basket line id, and the source's
             * lines are about to stop existing.
             */
            const extras = await db
              .select()
              .from(ticketLineModifiers)
              .where(
                and(
                  eq(ticketLineModifiers.organizationId, orgId),
                  eq(ticketLineModifiers.ticketId, from.id),
                ),
              );
            const fires = await db
              .select()
              .from(lineFires)
              .where(
                and(
                  eq(lineFires.organizationId, orgId),
                  eq(lineFires.ticketId, from.id),
                ),
              );

            for (const line of lines) {
              const mine = await shop().viewCheckout(target);
              const standing =
                mine?.lines.find(
                  (l) =>
                    l.variantId === line.variantId &&
                    l.variationKey === line.variationKey,
                )?.quantity ?? 0;

              /*
               * The surcharge is summed from the choices that were made, not read
               * off the price: a line's unit price already has it in, and handing
               * that back as a surcharge would charge for the oat milk twice.
               */
              const chosen = extras.filter(
                (e) => e.lineId === line.id && e.modifierId !== null,
              );
              const surchargeCents = chosen.reduce(
                (n, e) => n + e.priceCents,
                0,
              );

              const put = await shop().setLine(
                target,
                line.variantId,
                standing + line.quantity,
                {
                  key: line.variationKey,
                  surchargeCents,
                  // Re-rung onto this bill, so at this bill's way of selling: a
                  // takeaway joined to a table is now eaten at the table.
                  priceCents: await wayPrice(
                    orgId,
                    into.orderTypeId,
                    line.variantId,
                  ),
                },
              );
              if ("error" in put) {
                return c.json(
                  {
                    error:
                      put.available === undefined
                        ? put.error
                        : `only ${put.available} free to sell`,
                  },
                  409,
                );
              }
              moved += 1;

              // Which line it became, so what hangs off the old one can be rehung.
              const after = await shop().viewCheckout(target);
              const landed = after?.lines.find(
                (l) =>
                  l.variantId === line.variantId &&
                  l.variationKey === line.variationKey,
              );
              if (!landed) continue;

              /*
               * Rehung only when it is a new line. A line that was already there has
               * the same variation, which means it already carries the same choices
               * and the same note — copying them again would print "no onions" twice
               * on one chit.
               */
              if (standing === 0) {
                const theirExtras = extras.filter((e) => e.lineId === line.id);
                if (theirExtras.length > 0) {
                  await db.insert(ticketLineModifiers).values(
                    theirExtras.map((e) => ({
                      organizationId: orgId,
                      ticketId: into.id,
                      lineId: landed.id,
                      modifierId: e.modifierId,
                      name: e.name,
                      priceCents: e.priceCents,
                      multiplierPct: e.multiplierPct,
                    })),
                  );
                }
              }

              /*
               * And what the kitchen has already been told, moved as it stands.
               *
               * The round number is the source's, which is honest: it says this went
               * out on their second send, and a pass reading the history of a joined
               * table should see what actually happened rather than a renumbering.
               */
              const theirFires = fires.filter((f) => f.lineId === line.id);
              if (theirFires.length > 0) {
                await db.insert(lineFires).values(
                  theirFires.map((f) => ({
                    organizationId: orgId,
                    ticketId: into.id,
                    lineId: landed.id,
                    round: f.round,
                    quantity: f.quantity,
                    name: f.name,
                    note: f.note,
                    terminalId: f.terminalId,
                    firedBy: f.firedBy,
                    firedAt: f.firedAt,
                    startedAt: f.startedAt,
                    readyAt: f.readyAt,
                    servedAt: f.servedAt,
                  })),
                );
              }

              // Off the source basket, so nothing is in two places at once.
              await shop().setLine(source, line.variantId, 0, {
                key: line.variationKey,
              });
            }
          }

          /*
           * The tables, and the heads sitting at them.
           *
           * A bill that moves takes its table with it, because the room is what
           * somebody looks at to find a party. Guests add: two and four at one table
           * is a six, and the service-charge policy asks that number.
           */
          const theirTables = await db
            .select({ tableId: ticketTables.tableId })
            .from(ticketTables)
            .where(eq(ticketTables.ticketId, from.id));
          if (theirTables.length > 0) {
            const hereAlready = await db
              .select({ tableId: ticketTables.tableId })
              .from(ticketTables)
              .where(eq(ticketTables.ticketId, into.id));
            const adding = theirTables.filter(
              (t) => !hereAlready.some((h) => h.tableId === t.tableId),
            );
            if (adding.length > 0) {
              await db.insert(ticketTables).values(
                adding.map((t) => ({
                  organizationId: orgId,
                  ticketId: into.id,
                  tableId: t.tableId,
                })),
              );
            }
            await db
              .delete(ticketTables)
              .where(eq(ticketTables.ticketId, from.id));
          }

          const guests =
            into.guests === null && from.guests === null
              ? null
              : (into.guests ?? 0) + (from.guests ?? 0);

          await db
            .update(tickets)
            .set({ guests })
            .where(eq(tickets.id, into.id));

          /*
           * The source is closed as having been joined, not deleted.
           *
           * Its number was shouted across a room, printed on a chit and written on a
           * table's slip, and somebody will ask where it went. `parent_ticket_id`
           * says, and the status says what happened rather than leaving a bill that
           * looks abandoned.
           */
          await db
            .update(tickets)
            .set({
              status: "merged",
              parentTicketId: into.id,
              closedAt: new Date(),
            })
            .where(eq(tickets.id, from.id));

          return c.json({
            merged: { from: from.number, into: into.number, lines: moved },
          });
        },
      );
    },
  );

  /**
   * The bills a sale could be joined to: open, on this till's floor, not itself.
   *
   * A list rather than a search box. A dining room has a dozen open bills and
   * the person asking is holding two menus — typing a ticket number from memory
   * is how the wrong table gets somebody else's lunch.
   */
  ctx.app.get(
    "/api/pos/tickets/:id/mergeable",
    moduleOnly,
    requireSession(),
    requirePermission({ pos: ["sell"] }),
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const into = await ticketFor(orgId, c.req.param("id") ?? "");
      if (!into) return c.json({ error: "no such sale" }, 404);

      const rows = await db
        .select({
          id: tickets.id,
          number: tickets.number,
          label: tickets.label,
          guests: tickets.guests,
          terminalId: tickets.terminalId,
          openedAt: tickets.openedAt,
        })
        .from(tickets)
        .where(
          and(
            eq(tickets.organizationId, orgId),
            eq(tickets.status, "open"),
            // Practice joins practice and real joins real — see the merge.
            eq(tickets.sandbox, into.sandbox),
            sql`${tickets.id} <> ${into.id}`,
          ),
        )
        .orderBy(tickets.openedAt);

      return c.json({ tickets: rows });
    },
  );
}
