import { and, db, eq, inArray, lt, or, schema } from "@sentrello/db";
import {
  CORE_ACCOUNTS,
  ensureAccount,
  PeriodClosedError,
  postJournalEntry,
} from "@sentrello/db/ledger";
import { nextSequenceNumber } from "@sentrello/db/numbering";
import { POS_ACCOUNTS } from "./adjustments";
import { postingAllowed } from "./books";
import { holdOpenDrawer } from "./drawers";
import {
  adjustments,
  closures,
  drawerEvents,
  drawers,
  lineFires,
  tickets,
  tipShares,
  tips,
} from "./schema";
import { shop } from "./shop-api";

/**
 * The cash-up, and the Z closure it becomes.
 *
 * A variance figure on its own has no explanations to offer. This is what
 * makes one mean something: what each person took, every correction they made
 * listed one by one, and the totals per kind beside them — so a drawer that is
 * six pounds short is read next to the four voids that shift had, rather than
 * being the shop's problem in general.
 *
 * **The count is blind.** Nothing here reaches somebody holding only
 * `pos:sell`: a till that prints "should be £412.60" above the box where the
 * counter types what they counted is not a control, it is the answer written
 * on the question paper. Seeing the expectation is `pos:manage` — the
 * permission whose whole subject is the drawer — and the person counting sees
 * it only once they have committed to a figure.
 */

export interface StaffLine {
  userId: string;
  name: string;
  cashSalesCents: number;
  cardSalesCents: number;
  salesCount: number;
  voidCents: number;
  voidCount: number;
  /**
   * How many of those voids were of food the kitchen had already made.
   *
   * A count and deliberately not a money figure. The void's own `amountCents`
   * is what the customer would have been charged, and reporting that as waste
   * overstates it by the whole margin; what was actually lost is the food cost,
   * which this module does not know and should not guess. The number a manager
   * acts on is "four voids, two of them already cooked" — and until the till
   * could fire an order it had no way to tell those two apart at all.
   */
  wasteCount: number;
  /**
   * Tips this person was given on a card during this shift, and what of them
   * has been handed over.
   *
   * Two figures, because being owed and being paid are different facts and the
   * difference is what the business is still holding for them. A charged tip
   * arrives through the bank, so handing it over in cash makes the box short
   * against the card takings — correctly, and the drawer event is what keeps
   * the count reconciling.
   */
  tipsTakenCents: number;
  tipsPaidCents: number;
  discountCents: number;
  discountCount: number;
  compCents: number;
  compCount: number;
  refundCents: number;
  refundCount: number;
}

type Adjustment = typeof adjustments.$inferSelect;

export interface CashUp {
  drawerId: string;
  terminalId: string | null;
  userId: string;
  openedAt: Date;
  openingFloatCents: number;
  cashSalesCents: number;
  cashRefundsCents: number;
  payoutsCents: number;
  dropsCents: number;
  cardSalesCents: number;
  salesCount: number;
  /**
   * What rounding gave or took over the shift.
   *
   * Reported beside the takings because it is the honest answer to "why is the
   * drawer three cents up". It is already inside `cashSalesCents` — the drawer
   * was told the rounded figure, which is the money that went in the box — and
   * this says how much of that was the coins rather than the sale.
   */
  roundingCents: number;
  expectedCents: number;
  staff: StaffLine[];
  /** Every correction, individually. A total nobody can itemise explains nothing. */
  corrections: (Adjustment & { ticketNumber: string | null })[];
}

function emptyStaff(userId: string, name: string): StaffLine {
  return {
    userId,
    name,
    cashSalesCents: 0,
    cardSalesCents: 0,
    salesCount: 0,
    voidCents: 0,
    voidCount: 0,
    wasteCount: 0,
    tipsTakenCents: 0,
    tipsPaidCents: 0,
    discountCents: 0,
    discountCount: 0,
    compCents: 0,
    compCount: 0,
    refundCents: 0,
    refundCount: 0,
  };
}

/** Everything one shift did, from the rows written while it was doing it. */
export async function cashUp(
  orgId: string,
  drawer: typeof drawers.$inferSelect,
  /** A transaction holding the drawer, so nothing lands between count and close. */
  on: Pick<typeof db, "select"> = db,
): Promise<CashUp> {
  const events = await on
    .select()
    .from(drawerEvents)
    .where(
      and(
        eq(drawerEvents.organizationId, orgId),
        eq(drawerEvents.drawerId, drawer.id),
      ),
    );
  const sum = (kind: string) =>
    events
      .filter((e) => e.kind === kind)
      .reduce((n, e) => n + e.amountCents, 0);

  const sold = await on
    .select()
    .from(tickets)
    .where(
      and(eq(tickets.organizationId, orgId), eq(tickets.drawerId, drawer.id)),
    );
  const corrected = await on
    .select()
    .from(adjustments)
    .where(
      and(
        eq(adjustments.organizationId, orgId),
        eq(adjustments.drawerId, drawer.id),
      ),
    );

  // Named, because "6c9f…" against a shortfall is not a name. Snapshotted into
  // the closure below for the same reason every other figure there is: a Z read
  // next year must still say who.
  const people = [
    ...new Set([
      drawer.userId,
      ...corrected.map((a) => a.performedBy),
      ...corrected.flatMap((a) => (a.approvedBy ? [a.approvedBy] : [])),
    ]),
  ];
  const named = people.length
    ? await on
        .select({ id: schema.user.id, name: schema.user.name })
        .from(schema.user)
        .where(inArray(schema.user.id, people))
    : [];
  const nameOf = (id: string) =>
    named.find((u) => u.id === id)?.name ?? "somebody who has since gone";

  const staff = new Map<string, StaffLine>();
  const line = (id: string) => {
    const found = staff.get(id) ?? emptyStaff(id, nameOf(id));
    staff.set(id, found);
    return found;
  };

  /*
   * The takings belong to whoever had the drawer.
   *
   * One drawer, one person: that is what makes a shortfall have a name against
   * it rather than being the shop's. Two people on one till open two drawers on
   * the same terminal and each carries their own.
   */
  const owner = line(drawer.userId);
  let roundingCents = 0;
  for (const ticket of sold) {
    if (ticket.status !== "closed") continue;
    owner.salesCount += 1;
    roundingCents += ticket.roundingCents ?? 0;
    /*
     * A sale can be settled two ways at once, so the two halves are read
     * rather than inferred from one label. The fallback is for sales rung up
     * before the till could split one, whose whole value went whichever single
     * way they say.
     */
    const card =
      ticket.cardCents ??
      (ticket.tenderMethod === "card" ? (ticket.paidCents ?? 0) : 0);
    const cash =
      ticket.cashCents ??
      (ticket.tenderMethod === "card" ? 0 : (ticket.paidCents ?? 0));
    owner.cardSalesCents += card;
    owner.cashSalesCents += cash;
  }

  /*
   * Which of this shift's voids took food off the pass.
   *
   * Read from the kitchen's own rows rather than from a column on the void: a
   * recall is a negative `pos.line_fires` row, written by the void path, and it
   * exists for exactly the quantity the kitchen had been told to make. So the
   * question "was this already cooked?" is answered by the record of having
   * told somebody, which is the only place that can answer it honestly.
   *
   * Scoped through the voids on this drawer, so it inherits their window and
   * their attribution without this needing a drawer of its own — a chit belongs
   * to a kitchen, not to a till's cash box.
   */
  const voidedTickets = [
    ...new Set(
      corrected.filter((a) => a.kind === "void").map((a) => a.ticketId),
    ),
  ];
  const recalls = voidedTickets.length
    ? await on
        .select()
        .from(lineFires)
        .where(
          and(
            eq(lineFires.organizationId, orgId),
            inArray(lineFires.ticketId, voidedTickets),
            lt(lineFires.quantity, 0),
          ),
        )
    : [];

  /*
   * Tips, both halves, and they belong to different shifts on purpose.
   *
   * `drawerId` is the shift that took it; `paidDrawerId` is the shift it was
   * handed over from. A tip taken on Friday and paid on Saturday left
   * Saturday's box, and counting it against Friday would make Saturday short by
   * it — which is the one thing a cash-up must not do.
   *
   * Attributed to the person who earned it, which at a table is routinely not
   * whoever had the drawer.
   */
  /*
   * And both halves are shares, because a share is what a person is owed.
   *
   * This read `pos.tips` — the whole gratuity, attributed to whoever served. On
   * a business running a pool that told a server they had taken the bar's and
   * the house's money too, which is the same wrong figure the owed list was
   * giving and the payout was handing over. A pool share carries no `userId`
   * and belongs to nobody's line: it is not theirs, and a Z reading saying it
   * is would be the error this is here to catch.
   */
  const tipRows = await on
    .select({
      userId: tipShares.userId,
      amountCents: tipShares.amountCents,
      takenIn: tips.drawerId,
      paidFrom: tipShares.paidDrawerId,
    })
    .from(tipShares)
    .innerJoin(tips, eq(tips.id, tipShares.tipId))
    .where(
      and(
        eq(tipShares.organizationId, orgId),
        or(eq(tips.drawerId, drawer.id), eq(tipShares.paidDrawerId, drawer.id)),
      ),
    );
  for (const row of tipRows) {
    if (row.userId === null) continue;
    if (row.takenIn === drawer.id) {
      line(row.userId).tipsTakenCents += row.amountCents;
    }
    if (row.paidFrom === drawer.id) {
      line(row.userId).tipsPaidCents += row.amountCents;
    }
  }

  for (const row of corrected) {
    const who = line(row.performedBy);
    if (row.kind === "void") {
      who.voidCents += row.amountCents;
      who.voidCount += 1;
      /*
       * A void naming no line is the whole sale, so every recall on that ticket
       * belongs to it. One naming a line takes only that line's.
       */
      who.wasteCount += recalls
        .filter(
          (r) =>
            r.ticketId === row.ticketId &&
            (row.lineId === null || r.lineId === row.lineId),
        )
        .reduce((n, r) => n - r.quantity, 0);
    } else if (row.kind === "discount") {
      who.discountCents += row.amountCents;
      who.discountCount += 1;
    } else if (row.kind === "comp") {
      who.compCents += row.amountCents;
      who.compCount += 1;
    } else if (row.kind === "refund") {
      who.refundCents += row.amountCents;
      who.refundCount += 1;
    }
  }

  const numbers = sold.length
    ? new Map(sold.map((t) => [t.id, t.number]))
    : new Map<string, string>();
  const ticketIds = [...new Set(corrected.map((a) => a.ticketId))].filter(
    (id) => !numbers.has(id),
  );
  if (ticketIds.length) {
    // A voided ticket never reached a drawer, so its number is not in the sold
    // list — and a void with no sale to name is exactly the row somebody
    // reading a Z wants to be able to look up.
    const rest = await on
      .select({ id: tickets.id, number: tickets.number })
      .from(tickets)
      .where(
        and(eq(tickets.organizationId, orgId), inArray(tickets.id, ticketIds)),
      );
    for (const t of rest) numbers.set(t.id, t.number);
  }

  return {
    drawerId: drawer.id,
    terminalId: drawer.terminalId,
    userId: drawer.userId,
    openedAt: drawer.openedAt,
    openingFloatCents: sum("float"),
    cashSalesCents: sum("sale"),
    // Negative in the events, because it left. Reported as what went out.
    cashRefundsCents: -sum("refund"),
    payoutsCents: -sum("payout"),
    dropsCents: -sum("drop"),
    cardSalesCents: owner.cardSalesCents,
    salesCount: owner.salesCount,
    roundingCents,
    expectedCents: events.reduce((n, e) => n + e.amountCents, 0),
    staff: [...staff.values()],
    corrections: corrected
      .map((row) => ({
        ...row,
        ticketNumber: numbers.get(row.ticketId) ?? null,
      }))
      .sort((a, b) => a.at.getTime() - b.at.getTime()),
  };
}

/**
 * Close the shift: the count against the expectation, written down for good.
 *
 * The Z number comes from the platform's own locked counter, inside the same
 * transaction as the closure it belongs to — so a shift that fails to close
 * gives its number back rather than leaving a gap. A gap in a Z sequence is
 * the first thing anybody looking for a missing day looks for, which is
 * precisely why it must not be possible to make one by accident.
 */
export async function closeShift(
  orgId: string,
  drawer: typeof drawers.$inferSelect,
  countedCents: number,
  closedBy: string,
): Promise<
  { closure: typeof closures.$inferSelect; cashUp: CashUp } | { error: string }
> {
  const closedAt = new Date();

  // Asked before the transaction: a setting read, not a write, and the answer
  // belongs to the drawer's own rehearsal flag rather than to this moment.
  const mayPost = await postingAllowed(orgId, drawer.sandbox);

  /*
   * One transaction for the closure, the drawer and the books.
   *
   * Written as three, a crash after the closure left a counted shift whose
   * variance never reached the ledger, and nothing would ever post it: the
   * drawer said closed, so a second count was refused. Now either the shift
   * is closed and its difference posted, or neither happened and it can be
   * counted again.
   *
   * The drawer is closed first, on the condition that it is still open. That
   * row lock is what decides between two people counting the same shift at
   * once, and the one who loses takes no Z number and posts nothing.
   */
  let closed: {
    row: typeof closures.$inferSelect;
    counted: CashUp;
  } | null;
  try {
    closed = await db.transaction(async (tx) => {
      /*
       * The drawer held first, and the shift added up under the hold.
       *
       * Added up before the transaction, a payout or a cash sale landing
       * between the figures and the close was in the drawer's rows and not in
       * its Z read: the variance out by exactly that money, frozen into a
       * closure nobody can count again. Every movement out takes the same
       * lock — a cash sale's row included — so it either finished first and is
       * counted here or finds the drawer closed.
       */
      if (!(await holdOpenDrawer(tx, orgId, drawer.id))) return null;
      const counted = await cashUp(orgId, drawer, tx);
      const varianceCents = countedCents - counted.expectedCents;
      const posting = varianceCents !== 0 && mayPost;

      const [closing] = await tx
        .update(drawers)
        .set({ status: "closed", countedCents, varianceCents, closedAt })
        .where(
          and(
            eq(drawers.id, drawer.id),
            eq(drawers.organizationId, orgId),
            eq(drawers.status, "open"),
          ),
        )
        .returning({ id: drawers.id });
      if (!closing) return null;

      const z = Number(
        await nextSequenceNumber(tx, orgId, "pos-z", (n) => String(n)),
      );
      const [row] = await tx
        .insert(closures)
        .values({
          organizationId: orgId,
          drawerId: drawer.id,
          zNumber: z,
          terminalId: drawer.terminalId,
          userId: drawer.userId,
          closedBy,
          openedAt: drawer.openedAt,
          closedAt,
          openingFloatCents: counted.openingFloatCents,
          cashSalesCents: counted.cashSalesCents,
          cashRefundsCents: counted.cashRefundsCents,
          payoutsCents: counted.payoutsCents,
          dropsCents: counted.dropsCents,
          cardSalesCents: counted.cardSalesCents,
          salesCount: counted.salesCount,
          expectedCents: counted.expectedCents,
          countedCents,
          varianceCents,
          summary: {
            staff: counted.staff,
            corrections: counted.corrections,
            // Frozen with everything else: a Z read next year has to be able to
            // say why the drawer was three cents up on that particular evening.
            roundingCents: counted.roundingCents,
          },
        })
        .returning();
      if (!row) throw new Error("closing the shift returned no row");

      /*
       * And the difference reaches the books.
       *
       * Every sale has already debited Cash for what it took, so a drawer five
       * pounds short leaves the ledger claiming five pounds that is not in the
       * building — for ever, and growing by every shift that does not count
       * out. Posting the variance is what keeps the Cash account equal to the
       * cash, and gives a business a year's worth of over-and-short in one
       * place.
       */
      if (posting) {
        const cash = await ensureAccount(orgId, CORE_ACCOUNTS.cash, tx);
        const overShort = await ensureAccount(
          orgId,
          POS_ACCOUNTS.cashOverShort,
          tx,
        );
        const short = varianceCents < 0;
        const amount = Math.abs(varianceCents);
        await postJournalEntry(
          orgId,
          `Till Z${row.zNumber} ${short ? "short" : "over"}`,
          `pos-closure:${drawer.id}`,
          short
            ? [
                { accountId: overShort, debitCents: amount },
                { accountId: cash, creditCents: amount },
              ]
            : [
                { accountId: cash, debitCents: amount },
                { accountId: overShort, creditCents: amount },
              ],
          undefined,
          { tx },
        );
      }
      return { row, counted };
    });
  } catch (err) {
    // A closed period is the business's answer to give, not a double count.
    if (err instanceof PeriodClosedError) throw err;
    // The unique closure per drawer: the same race, lost a step later.
    return { error: "that shift has already been counted" };
  }
  if (!closed) return { error: "that shift has already been counted" };

  return { closure: closed.row, cashUp: closed.counted };
}
