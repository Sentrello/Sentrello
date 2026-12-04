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
  inArray,
  isNull,
  schema,
  sql,
} from "@sentrello/db";
import { timezoneFor } from "@sentrello/db/timezone";
import type { ModuleContext } from "@sentrello/module-sdk";
import type { ModuleOnly } from "./helpers";
import { resolveOrderType } from "./order-types";
import { deliver, printersFor } from "./printers";
import {
  type LineFire,
  lineFires,
  ticketLineModifiers,
  tickets,
} from "./schema";
import { shop } from "./shop-api";
import { waitingForTheMoney, wayOf } from "./ways";

/**
 * Sending an order to the kitchen, and only the part of it that is new.
 *
 * The one transferable idea underneath every kitchen printer, station and
 * screen anybody has ever built: **a line needs to know how much of it has
 * already gone.** Get that wrong and every Send reprints the whole ticket, the
 * pass cooks the starters a second time, and by the end of the week the kitchen
 * has stopped reading the printer. Get it right and courses, screens, stations
 * and chits are all just ways of arranging the same number.
 *
 * So there is no course entity here, and there will not be one. A server rings
 * the starters and sends, rings the mains and sends again; the pass reads two
 * rounds in the order they were asked for. That is course firing, and it costs
 * one integer.
 *
 * **Nothing here is a printer.** What a chit is printed on is the hardware
 * round — ESC/POS, a drawer kick, a receipt roll — and it arrives when the
 * hardware does. What this gives a kitchen today is a screen at the pass, which
 * is how the newer of the two references does it and is the arrangement that
 * works in a kitchen with no printer and in a kitchen whose printer is out of
 * paper.
 */

/**
 * The chit as a printer sees it: forty columns, same as a receipt.
 *
 * Laid out for somebody reading it at arm's length over a hot pass, which is a
 * different document from the one on the screen beside it even though both say
 * the same thing. The quantity leads, because that is the number a chef scans
 * for; the table is on the top line because a chit on the floor has to be
 * identifiable; and the time is printed because a chit with no time on it
 * cannot be put in order once two of them are on the rail.
 *
 * A recall is the same shape with the word CANCEL across it. Quantities print
 * positive there — "CANCEL 2 Cheeseburger" is what somebody has to shout, and
 * a minus sign in front of a number is the one thing a kitchen misreads.
 */
export function chitText(
  head: { number: string | null; label: string | null; guests: number | null },
  lines: Array<{ quantity: number; name: string; note: string | null }>,
  about: {
    round: number;
    firedAt: Date;
    terminalId?: string | null;
    firedByName?: string | null;
    zone?: string | null;
    recall?: boolean;
  },
): string {
  const width = 40;
  const rule = "=".repeat(width);
  const centre = (text: string) =>
    text.length >= width
      ? text
      : " ".repeat(Math.floor((width - text.length) / 2)) + text;
  const out: string[] = [];

  if (about.recall) {
    out.push(rule, centre("*** CANCEL — TAKE THIS OFF ***"), rule);
  } else {
    out.push(rule);
  }

  const who = [
    head.number ? `#${head.number}` : null,
    head.label,
    head.guests ? `${head.guests} covers` : null,
  ]
    .filter(Boolean)
    .join("   ");
  out.push(who || "Counter");

  const at = new Intl.DateTimeFormat("en-GB", {
    hour: "2-digit",
    minute: "2-digit",
    timeZone: about.zone ?? "UTC",
  }).format(about.firedAt);
  out.push(
    [at, `round ${about.round}`, about.firedByName, about.terminalId]
      .filter(Boolean)
      .join("  ·  "),
  );
  out.push("-".repeat(width));

  for (const line of lines) {
    const quantity = Math.abs(line.quantity);
    out.push(`${String(quantity).padStart(2)}  ${line.name}`);
    if (line.note) out.push(`      ${line.note}`);
  }
  out.push(rule, "");
  return out.join("\n");
}

/**
 * Put a round on paper, wherever the kitchen keeps its paper.
 *
 * Inside the firing functions rather than at their routes, which is where every
 * caller already goes through: a recall is sent by voiding a line, voiding a
 * sale and clearing a table, and a kitchen told about two of those three is a
 * kitchen that cooks something nobody is paying for.
 *
 * Best effort, always. The food is sent the moment the rows are written —
 * that is what the pass reads — and paper is a second copy of a fact that is
 * already true. A printer out of paper must not make a Send fail, or a counter
 * learns to press it twice.
 */
async function alsoPrint(
  organizationId: string,
  ticket: typeof tickets.$inferSelect,
  rows: LineFire[],
  recall: boolean,
): Promise<void> {
  if (rows.length === 0) return;
  const kitchens = await printersFor(organizationId, "kitchen");
  if (kitchens.length === 0) return;

  const first = rows[0];
  if (!first) return;
  const [person] = first.firedBy
    ? await db
        .select({ name: schema.user.name })
        .from(schema.user)
        .where(eq(schema.user.id, first.firedBy))
        .limit(1)
    : [];

  const text = chitText(
    { number: ticket.number, label: ticket.label, guests: ticket.guests },
    rows,
    {
      round: first.round,
      firedAt: first.firedAt,
      terminalId: first.terminalId,
      firedByName: person?.name ?? null,
      zone: await timezoneFor(organizationId),
      recall,
    },
  );
  await Promise.all(
    kitchens.map((printer) =>
      deliver(printer, { kind: recall ? "recall" : "chit", body: text }),
    ),
  );
}

/** How much of each line has gone to the kitchen, net of anything pulled back. */
export async function firedByLine(
  organizationId: string,
  ticketId: string,
): Promise<Map<string, number>> {
  const rows = await db
    .select({
      lineId: lineFires.lineId,
      quantity: sql<number>`sum(${lineFires.quantity})::int`,
    })
    .from(lineFires)
    .where(
      and(
        eq(lineFires.organizationId, organizationId),
        eq(lineFires.ticketId, ticketId),
      ),
    )
    .groupBy(lineFires.lineId);
  return new Map(rows.map((r) => [r.lineId, r.quantity]));
}

/** Every chit this ticket has produced, oldest round first. */
export async function chitsOf(
  organizationId: string,
  ticketId: string,
): Promise<LineFire[]> {
  return db
    .select()
    .from(lineFires)
    .where(
      and(
        eq(lineFires.organizationId, organizationId),
        eq(lineFires.ticketId, ticketId),
      ),
    )
    .orderBy(asc(lineFires.round), asc(lineFires.firedAt));
}

/** The next round number on a ticket. */
async function nextRound(
  organizationId: string,
  ticketId: string,
): Promise<number> {
  const [top] = await db
    .select({ round: lineFires.round })
    .from(lineFires)
    .where(
      and(
        eq(lineFires.organizationId, organizationId),
        eq(lineFires.ticketId, ticketId),
      ),
    )
    .orderBy(desc(lineFires.round))
    .limit(1);
  return (top?.round ?? 0) + 1;
}

/**
 * What a line's choices say, run together for a chit.
 *
 * The pass reads one line of detail under the item, not a list — "oat milk, no
 * syrup, extra hot" is what somebody shouts. A note row (no modifier behind it)
 * goes last, because it is the one the chef has to read rather than scan.
 */
function detail(
  rows: Array<{ lineId: string; modifierId: string | null; name: string }>,
  lineId: string,
): string | null {
  const mine = rows.filter((r) => r.lineId === lineId);
  const said = [
    ...mine.filter((r) => r.modifierId !== null).map((r) => r.name),
    ...mine.filter((r) => r.modifierId === null).map((r) => r.name),
  ];
  return said.length > 0 ? said.join(", ") : null;
}

/** Whether this sale goes to a kitchen at all. */
export async function firesToKitchen(
  organizationId: string,
  ticket: typeof tickets.$inferSelect,
): Promise<boolean> {
  const type = await resolveOrderType(
    organizationId,
    ticket.orderTypeId ?? ticket.orderType,
  );
  return type?.firesToKitchen ?? false;
}

/**
 * Send whatever is outstanding.
 *
 * Returns the rows written, which is the chit. An empty array means there was
 * nothing new — the ordinary answer when a server presses Send twice, and not
 * an error: the second press is somebody checking, and telling them off for it
 * would train them to stop checking.
 *
 * Reads the basket rather than the order on purpose. The chit has to be
 * writable while the ticket is still open, which is the whole of table service,
 * and the line ids follow onto the order at placement the same way the
 * modifiers do.
 */
export async function fireOutstanding(
  organizationId: string,
  ticket: typeof tickets.$inferSelect,
  by: { userId?: string | null; terminalId?: string | null } = {},
): Promise<LineFire[]> {
  if (!ticket.checkoutToken) return [];
  const checkout = await shop().checkoutByToken(
    organizationId,
    ticket.checkoutToken,
  );
  if (!checkout) return [];
  const view = await shop().viewCheckout(checkout);
  if (!view) return [];

  const already = await firedByLine(organizationId, ticket.id);
  const owing = view.lines
    .map((line) => ({
      line,
      quantity: line.quantity - (already.get(line.id) ?? 0),
    }))
    .filter((x) => x.quantity > 0);
  if (owing.length === 0) return [];

  const chosen = await db
    .select()
    .from(ticketLineModifiers)
    .where(
      and(
        eq(ticketLineModifiers.organizationId, organizationId),
        eq(ticketLineModifiers.ticketId, ticket.id),
      ),
    );

  const round = await nextRound(organizationId, ticket.id);
  const written = await db
    .insert(lineFires)
    .values(
      owing.map(({ line, quantity }) => ({
        organizationId,
        ticketId: ticket.id,
        lineId: line.id,
        round,
        quantity,
        name: line.name,
        note: detail(chosen, line.id),
        terminalId: by.terminalId ?? ticket.terminalId ?? null,
        firedBy: by.userId ?? null,
      })),
    )
    .returning();

  await alsoPrint(organizationId, ticket, written, false);

  /*
   * The ticket's status is deliberately left alone.
   *
   * The column's comment has promised `open | sent | closed | voided` since this
   * module's first migration, and the first version of this file kept that
   * promise — which broke ringing another item, voiding a line and taking the
   * money, because all three ask whether the ticket is `open` and a sale sent to
   * the kitchen is still every bit as open as one that has not been.
   *
   * Which is the answer rather than the obstacle: firing is not a stage of the
   * sale's life. It is a fact about the food, it is per line and not per ticket,
   * and the ticket already cannot say "the starters are gone and the mains are
   * not". So `sent` is gone from the comment instead, and what the kitchen has
   * is read from these rows.
   */
  return written;
}

/**
 * Take back whatever the kitchen is holding that the sale no longer wants.
 *
 * Called after anything reduces a line — a void, a sale voided whole — and it
 * takes no quantity, which is the point. The first version was told how many
 * were being cancelled and got it wrong the first time it was asked: four rung,
 * two fired, two voided is a recall of *nothing*, because the two being
 * cancelled are the two nobody was ever told to cook. A caller that has to work
 * that out is a caller that will work it out differently somewhere else.
 *
 * So the rule is an invariant instead: **the kitchen never holds more of a line
 * than the sale still says.** Read what is left, read what was sent, and the
 * difference is the recall. Any path that reduces a basket gets this right for
 * free, including ones not written yet.
 *
 * A negative row rather than a deleted positive one, because "cancel two
 * burgers" is a thing a chef has to be *told*, and a row quietly removed tells
 * nobody. It also leaves the only honest record of a sale rung, sent and pulled
 * — the sequence most worth being able to count per member of staff.
 */
export async function recallFired(
  organizationId: string,
  ticket: typeof tickets.$inferSelect,
  by: { userId?: string | null; terminalId?: string | null } = {},
): Promise<LineFire[]> {
  const already = await firedByLine(organizationId, ticket.id);
  if (already.size === 0) return [];

  /*
   * What is left on the sale. A basket that has gone — a sale voided whole —
   * leaves nothing, which recalls everything, and a line gone from the basket
   * is absent from the map and so counts as zero.
   */
  const left = new Map<string, number>();
  if (ticket.checkoutToken) {
    const checkout = await shop().checkoutByToken(
      organizationId,
      ticket.checkoutToken,
    );
    const view = checkout ? await shop().viewCheckout(checkout) : null;
    for (const line of view?.lines ?? []) left.set(line.id, line.quantity);
  }

  const taking = [...already]
    .map(([lineId, fired]) => ({
      lineId,
      quantity: fired - (left.get(lineId) ?? 0),
    }))
    .filter((x) => x.quantity > 0);
  if (taking.length === 0) return [];

  // The snapshot comes off the rows the kitchen was given, not off the basket:
  // a line being cut is usually already gone from it.
  const sent = await chitsOf(organizationId, ticket.id);
  const round = await nextRound(organizationId, ticket.id);
  const now = new Date();

  const pulled = await db
    .insert(lineFires)
    .values(
      taking.map(({ lineId, quantity }) => {
        const was = sent
          .filter((r) => r.lineId === lineId && r.quantity > 0)
          .at(-1);
        return {
          organizationId,
          ticketId: ticket.id,
          lineId,
          round,
          quantity: -quantity,
          name: was?.name ?? "an item",
          note: was?.note ?? null,
          terminalId: by.terminalId ?? ticket.terminalId ?? null,
          firedBy: by.userId ?? null,
          // There is one thing to do with a cancellation, which is see it.
          readyAt: now,
          servedAt: now,
        };
      }),
    )
    .returning();

  await alsoPrint(organizationId, ticket, pulled, true);
  return pulled;
}

/**
 * A line id changes once in its life — when the basket becomes an order.
 *
 * Both tables in this module that key on one have to follow it, and this is
 * the list so that a third does not get forgotten the way `pos.line_fires`
 * nearly was. Paired by position, which is the order Shop read the basket in
 * and wrote the order in.
 */
export async function relabelLines(
  organizationId: string,
  ticketId: string,
  pairs: Array<{ was: string; now: string }>,
): Promise<void> {
  for (const { was, now } of pairs) {
    if (was === now) continue;
    await db
      .update(ticketLineModifiers)
      .set({ lineId: now })
      .where(
        and(
          eq(ticketLineModifiers.organizationId, organizationId),
          eq(ticketLineModifiers.ticketId, ticketId),
          eq(ticketLineModifiers.lineId, was),
        ),
      );
    await db
      .update(lineFires)
      .set({ lineId: now })
      .where(
        and(
          eq(lineFires.organizationId, organizationId),
          eq(lineFires.ticketId, ticketId),
          eq(lineFires.lineId, was),
        ),
      );
  }
}

/** The lifecycle, as the pass moves through it. */
const STAGES = {
  started: "startedAt",
  ready: "readyAt",
  served: "servedAt",
} as const;

export function registerKitchen(ctx: ModuleContext, moduleOnly: ModuleOnly) {
  /**
   * Send it.
   *
   * `pos:sell` — firing an order is the counter's job, and a till where only a
   * manager could send food to the kitchen is a till nobody can work.
   */
  ctx.app.post(
    "/api/pos/tickets/:id/fire",
    moduleOnly,
    requireSession(),
    requirePermission({ pos: ["sell"] }),
    async (c) => {
      const organizationId = activeOrganizationId(c.get("session"));
      if (!organizationId) return c.json({ error: "no organization" }, 400);
      const [ticket] = await db
        .select()
        .from(tickets)
        .where(
          and(
            eq(tickets.organizationId, organizationId),
            eq(tickets.id, c.req.param("id")),
          ),
        )
        .limit(1);
      if (!ticket) return c.json({ error: "no such ticket" }, 404);
      if (ticket.status !== "open") {
        return c.json({ error: "that sale is no longer open" }, 409);
      }
      if (!(await firesToKitchen(organizationId, ticket))) {
        return c.json(
          { error: "this way of serving does not go to a kitchen" },
          409,
        );
      }
      const unpaid = waitingForTheMoney(
        ticket,
        await wayOf(organizationId, ticket),
      );
      if (unpaid) return c.json({ error: unpaid }, 409);

      const body = (await c.req.json().catch(() => ({}))) as {
        terminalId?: string;
      };
      const chit = await fireOutstanding(organizationId, ticket, {
        userId: c.get("session").user.id,
        terminalId: body.terminalId ?? null,
      });
      return c.json({ chit });
    },
  );

  /*
   * There is no route for "what has this ticket sent so far".
   *
   * It was written, and deleted the same hour by the sweep that insists every
   * route has a caller: the till shows what is *outstanding*, which comes off
   * the ticket's own lines, and the kitchen shows what is *cooking*, which comes
   * off the pass. The history between the two — round one at 7:12, round two at
   * 7:40 — had no screen, and a route nobody calls is a route that rots until
   * somebody trusts it.
   *
   * Worth building the day a server needs to answer "did the mains go?" from the
   * floor. `chitsOf` is exported and is the whole of it.
   */

  /**
   * The pass: everything in the kitchen right now, oldest first.
   *
   * One screen, no stations. Routing an item to a hot line or a cold line is a
   * layer on top of this and a layer that cannot be designed without a kitchen
   * to watch — so the till ships the part that is right everywhere, and the
   * part that depends on somebody's floor plan waits for somebody's floor plan.
   *
   * Oldest first and never sorted by table: a pass works the order it was
   * asked, and a list that reorders itself while somebody is reading it is a
   * list that loses a ticket.
   */
  ctx.app.get(
    "/api/pos/pass",
    moduleOnly,
    requireSession(),
    requirePermission({ pos: ["read"] }),
    async (c) => {
      const organizationId = activeOrganizationId(c.get("session"));
      if (!organizationId) return c.json({ error: "no organization" }, 400);

      /*
       * The newest 400, shown oldest first.
       *
       * It took the oldest 400. Only a bump serves an item, so a kitchen that
       * works from the printer, or leaves the odd plate unbumped, fills that
       * window with last month and tonight's chits never reach the screen.
       * Known limit: past 400 outstanding, the oldest drop off the pass — the
       * ones most likely to have been plated and forgotten.
       */
      const rows = (
        await db
          .select()
          .from(lineFires)
          .where(
            and(
              eq(lineFires.organizationId, organizationId),
              isNull(lineFires.servedAt),
            ),
          )
          .orderBy(desc(lineFires.firedAt))
          .limit(400)
      ).reverse();

      const ids = [...new Set(rows.map((r) => r.ticketId))];
      const heads = ids.length
        ? await db
            .select({
              id: tickets.id,
              number: tickets.number,
              label: tickets.label,
              guests: tickets.guests,
              orderType: tickets.orderType,
              status: tickets.status,
            })
            .from(tickets)
            .where(inArray(tickets.id, ids))
        : [];

      /*
       * Who sent it, by name, and which till they sent it from.
       *
       * A kitchen with a question about a chit has to know who to ask, and "the
       * person this sale is against" is not the answer: at a table the server
       * who rang the mains is not always the one who opened the ticket. The till
       * is on the row for the same reason the reference puts a terminal on a
       * clock-in — it is what makes a chit attributable rather than anonymous.
       *
       * Resolved here rather than snapshotted onto the chit: a name is the one
       * thing on this row that somebody may legitimately correct, and a copy
       * would keep the typo for ever.
       */
      const people = [
        ...new Set(rows.flatMap((r) => (r.firedBy ? [r.firedBy] : []))),
      ];
      const named = people.length
        ? await db
            .select({ id: schema.user.id, name: schema.user.name })
            .from(schema.user)
            .where(inArray(schema.user.id, people))
        : [];

      /*
       * Grouped by ticket and round, because that is the unit of work: a chef
       * picks up a chit, not an item. Flat rows regrouped on the client would
       * be the same data and one more place for the grouping to differ between
       * the screen and the printer.
       */
      const chits = rows.reduce<
        Array<{
          ticketId: string;
          round: number;
          firedAt: Date;
          lines: LineFire[];
        }>
      >((acc, row) => {
        const open = acc.find(
          (g) => g.ticketId === row.ticketId && g.round === row.round,
        );
        if (open) open.lines.push(row);
        else
          acc.push({
            ticketId: row.ticketId,
            round: row.round,
            firedAt: row.firedAt,
            lines: [row],
          });
        return acc;
      }, []);

      return c.json({
        chits: chits.map((chit) => ({
          ...chit,
          // On the chit rather than on each line: one send, one till, one
          // person, and repeating it per item is three lines of noise on a
          // screen read from two metres away.
          terminalId: chit.lines[0]?.terminalId ?? null,
          firedByName:
            named.find((p) => p.id === chit.lines[0]?.firedBy)?.name ?? null,
        })),
        tickets: heads,
      });
    },
  );

  /**
   * Picked up, plated, taken out.
   *
   * Stamped rather than toggled: a timestamp that is already set stays, because
   * what the row is for is answering how long something took and a second press
   * must not restart the clock. Going backwards is a different request and one
   * nobody at a pass has ever wanted — a dish marked ready too early is
   * remedied by cooking, not by un-clicking.
   */
  ctx.app.post(
    "/api/pos/pass/:fireId/:stage",
    moduleOnly,
    requireSession(),
    requirePermission({ pos: ["sell"] }),
    async (c) => {
      const organizationId = activeOrganizationId(c.get("session"));
      if (!organizationId) return c.json({ error: "no organization" }, 400);
      const stage = c.req.param("stage");
      if (!(stage in STAGES)) {
        return c.json({ error: "that is not a stage" }, 400);
      }
      const column = STAGES[stage as keyof typeof STAGES];

      const [row] = await db
        .update(lineFires)
        .set({ [column]: new Date() })
        .where(
          and(
            eq(lineFires.organizationId, organizationId),
            eq(lineFires.id, c.req.param("fireId")),
            isNull(lineFires[column]),
          ),
        )
        .returning();
      if (row) return c.json({ fire: row });

      // Already stamped, or not ours. Said apart, because a pass pressing a
      // button twice has to be told nothing happened rather than shown a 404
      // for a chit it is looking at.
      const [existing] = await db
        .select()
        .from(lineFires)
        .where(
          and(
            eq(lineFires.organizationId, organizationId),
            eq(lineFires.id, c.req.param("fireId")),
          ),
        )
        .limit(1);
      if (!existing) return c.json({ error: "no such item" }, 404);
      return c.json({ fire: existing, already: true });
    },
  );
}
