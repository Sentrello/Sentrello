import {
  activeOrganizationId,
  mayAccess,
  requirePermission,
  requireSession,
} from "@sentrello/auth/hono";
import {
  and,
  db,
  eq,
  gte,
  inArray,
  isNull,
  lte,
  or,
  schema,
} from "@sentrello/db";
import type { ModuleContext } from "@sentrello/module-sdk";
import type { ModuleOnly } from "./helpers";
import {
  type Shift,
  adjustments,
  shifts,
  tickets,
  tipShares,
  tips,
} from "./schema";

/**
 * What one person did on one shift.
 *
 * The till could say who served a bill and who is owed a tip, and it could say
 * what a cash box held. Neither answers the question an owner actually has at
 * the end of a night, which is per *person*: how much did they sell, how many
 * people did they look after, what do I owe them, and did anything come off a
 * bill that should not have.
 *
 * It is not the cash-up and must not be mistaken for one. A cash-up balances a
 * drawer, so it attributes takings to whoever had the box; this attributes a
 * sale to whoever served it, which at a table is routinely somebody else. Both
 * are true at once and they will not add up to each other — a server with no
 * drawer sells all evening, and the manager who tendered their bills carries
 * the cash.
 */
export type ShiftFigures = {
  bills: number;
  salesCents: number;
  /** Bills where somebody said how many were sitting down. */
  tableBills: number;
  covers: number;
  /** Average spend per cover, across the bills that know their party size. */
  perCoverCents: number;
  voids: number;
  voidedCents: number;
  discounts: number;
  discountedCents: number;
  comps: number;
  compedCents: number;
  /** Their own share of tips taken on this shift, and what is still owed. */
  tipsEarnedCents: number;
  tipsOwedCents: number;
};

type SoldTicket = {
  status: string;
  guests: number | null;
  paidCents: number | null;
};

type Correction = { kind: string; amountCents: number };

/**
 * The arithmetic, apart from the fetching, because this is the part worth
 * testing.
 *
 * Voids and discounts are counted from what the person *did*, not from the
 * bills they served. A manager who voids somebody else's line has done the
 * voiding, and a shift report that attributed it to the server would accuse the
 * wrong person of the one figure an owner reads looking for a problem.
 */
export function summariseShift(
  sold: SoldTicket[],
  corrections: Correction[],
  tipParts: { amountCents: number; paid: boolean }[],
): ShiftFigures {
  const closed = sold.filter((t) => t.status === "closed");
  const salesCents = closed.reduce((n, t) => n + (t.paidCents ?? 0), 0);

  /*
   * Covers come only from bills that carry a party size, and so does the per
   * cover figure. A counter sale has no guests, and dividing a night's takings
   * by a cover count that silently excluded half of them would read low every
   * time somebody bought a coffee.
   */
  const seated = closed.filter((t) => (t.guests ?? 0) > 0);
  const covers = seated.reduce((n, t) => n + (t.guests ?? 0), 0);
  const seatedSales = seated.reduce((n, t) => n + (t.paidCents ?? 0), 0);

  const of = (kind: string) => corrections.filter((a) => a.kind === kind);
  const sum = (rows: Correction[]) =>
    rows.reduce((n, a) => n + a.amountCents, 0);

  return {
    bills: closed.length,
    salesCents,
    tableBills: seated.length,
    covers,
    perCoverCents: covers === 0 ? 0 : Math.round(seatedSales / covers),
    voids: of("void").length,
    voidedCents: sum(of("void")),
    discounts: of("discount").length,
    discountedCents: sum(of("discount")),
    comps: of("comp").length,
    compedCents: sum(of("comp")),
    tipsEarnedCents: tipParts.reduce((n, p) => n + p.amountCents, 0),
    tipsOwedCents: tipParts
      .filter((p) => !p.paid)
      .reduce((n, p) => n + p.amountCents, 0),
  };
}

export function registerShiftReport(
  ctx: ModuleContext,
  moduleOnly: ModuleOnly,
) {
  /**
   * One shift's figures.
   *
   * `pos:manage` by default, and a server may read their own — a tip they are
   * owed is their money, and a till that makes somebody ask a manager what they
   * earned is a till people keep their own notes beside.
   */
  ctx.app.get(
    "/api/pos/shifts/:id/report",
    moduleOnly,
    requireSession(),
    requirePermission({ pos: ["sell"] }),
    async (c) => {
      const session = c.get("session");
      const organizationId = activeOrganizationId(session);
      if (!organizationId) return c.json({ error: "no organization" }, 400);

      const [shift] = await db
        .select()
        .from(shifts)
        .where(
          and(
            eq(shifts.id, c.req.param("id")),
            eq(shifts.organizationId, organizationId),
          ),
        )
        .limit(1);
      if (!shift) return c.json({ error: "no such shift" }, 404);

      /*
       * Somebody else's figures need `pos:manage`, their own do not. So the door
       * admits anybody who works a till and the higher permission guards the
       * subject, the way clocking somebody else out does.
       */
      if (shift.userId !== session.user.id) {
        const mayManage = await mayAccess(c.req.raw.headers, {
          pos: ["manage"],
        });
        if (!mayManage) {
          return c.json(
            { error: "only a manager can read somebody else's shift" },
            403,
          );
        }
      }

      const figures = await figuresFor(organizationId, shift);
      /*
       * Both names at once: whose shift it was, and whoever closed it off.
       *
       * `endedBy` is null when somebody clocked themselves out, which is the
       * ordinary case; a name there means the punch is a correction. The schema
       * says that distinction "is the whole difference between a correction and
       * a timesheet" — and until now it was written at the clock and returned
       * by nothing, so the one screen a person is shown their own hours on could
       * not tell them a manager had decided when they went home.
       */
      const names = await db
        .select({ id: schema.user.id, name: schema.user.name })
        .from(schema.user)
        .where(
          inArray(schema.user.id, [
            ...new Set([shift.userId, shift.endedBy].filter(Boolean)),
          ] as string[]),
        );
      const nameOf = (id: string | null) =>
        id
          ? (names.find((u) => u.id === id)?.name ?? "somebody who has gone")
          : null;

      return c.json({
        shift: {
          id: shift.id,
          userId: shift.userId,
          name: nameOf(shift.userId) ?? "somebody who has gone",
          terminalId: shift.terminalId,
          startedAt: shift.startedAt,
          endedAt: shift.endedAt,
          onNow: shift.endedAt === null,
          // Null on an ordinary shift. A name means somebody else ended it.
          closedOffBy: nameOf(shift.endedBy),
          closedOffNote: shift.note,
        },
        figures,
      });
    },
  );
}

/**
 * Everything the figures are made of, read for the window the shift covers.
 *
 * An open shift ends at *now*, so the report is readable mid-service — which is
 * when a manager wants it, not at midnight.
 */
export async function figuresFor(
  organizationId: string,
  shift: Shift,
): Promise<ShiftFigures> {
  const until = shift.endedAt ?? new Date();

  /*
   * A rehearsal is practice, and this counted it as a night's work.
   *
   * Rehearsal mode exists so somebody can be taught the till on a real screen
   * with nothing reaching the books, and every other reader of a ticket knows
   * it: the tips a server is owed are read with `sandbox = false` and a comment
   * saying that asking the business to hand over practice money would be asking
   * for real cash out of a real drawer. This did not. So a new server trained
   * for an hour had a shift report saying they had sold several hundred pounds,
   * served that many covers, and voided whatever they had been shown how to
   * void — on the one screen that is a payroll document and a conduct record.
   */
  const sold = await db
    .select({
      status: tickets.status,
      guests: tickets.guests,
      paidCents: tickets.paidCents,
    })
    .from(tickets)
    .where(
      and(
        eq(tickets.organizationId, organizationId),
        eq(tickets.serverId, shift.userId),
        eq(tickets.sandbox, false),
        gte(tickets.closedAt, shift.startedAt),
        lte(tickets.closedAt, until),
      ),
    );

  // And the corrections, through the ticket each one belongs to: a void shown
  // to a trainee is not a void on their record.
  const corrections = await db
    .select({ kind: adjustments.kind, amountCents: adjustments.amountCents })
    .from(adjustments)
    .innerJoin(tickets, eq(tickets.id, adjustments.ticketId))
    .where(
      and(
        eq(adjustments.organizationId, organizationId),
        eq(adjustments.performedBy, shift.userId),
        eq(tickets.sandbox, false),
        gte(adjustments.at, shift.startedAt),
        lte(adjustments.at, until),
      ),
    );

  /*
   * Their share, not the whole tip.
   *
   * `pos.tip_shares` says what each tip was divided into by the arrangement in
   * force when it was taken, and a server's line is the one carrying their id —
   * a pool's share has none, because nobody has decided yet who was on the bar.
   * Reading `pos.tips.amount_cents` here instead would tell somebody they are
   * owed money the house is keeping.
   */
  const tipParts = await db
    // The share's own settlement, not the tip's. A tip divided four ways is
    // paid four times, and `tips.paid_at` could only ever answer for all of it.
    .select({ amountCents: tipShares.amountCents, paidAt: tipShares.paidAt })
    .from(tipShares)
    .innerJoin(tips, eq(tips.id, tipShares.tipId))
    .where(
      and(
        eq(tipShares.organizationId, organizationId),
        eq(tipShares.userId, shift.userId),
        gte(tips.takenAt, shift.startedAt),
        lte(tips.takenAt, until),
      ),
    );

  return summariseShift(
    sold,
    corrections,
    tipParts.map((p) => ({
      amountCents: p.amountCents,
      paid: p.paidAt !== null,
    })),
  );
}
