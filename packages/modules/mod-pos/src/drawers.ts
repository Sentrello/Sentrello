import {
  activeOrganizationId,
  mayAccess,
  requirePermission,
  requireSession,
} from "@sentrello/auth/hono";
import { and, db, desc, eq, inArray, lt, schema } from "@sentrello/db";
import {
  CORE_ACCOUNTS,
  ensureAccount,
  postJournalEntry,
} from "@sentrello/db/ledger";
import {
  asStoredCents,
  asWholeNumberOrNothing,
} from "@sentrello/db/request-values";
import { asText } from "@sentrello/db/text-columns";
import type { ModuleContext, RouteContext } from "@sentrello/module-sdk";
import { postingAllowed, rehearsing } from "./books";
import { cashUp, closeShift } from "./cashup";
import type { ModuleOnly } from "./helpers";
import { deliver, receiptPrinterFor } from "./printers";
import { closures, drawerEvents, drawers } from "./schema";

/**
 * The drawer: what a business counts at the end of a shift.
 *
 * Cash is the only money in this product nobody else is keeping a record of. A
 * card sale has a processor's account behind it and a bank statement to
 * reconcile against; a twenty-pound note has a person and a box. So the till
 * writes down every movement as it happens, and closing a shift is a
 * subtraction rather than a memory.
 *
 * **Expected is computed from the drawer's own events, never from the ledger.**
 * The ledger's Cash account is one business-wide figure across every till and
 * every shift, and it moves with things a drawer never sees — a cash refund
 * rung on another till, a variance posted at last night's count. A shift is
 * reconciled against what happened in its own box.
 */

/** What should be in the drawer, from everything written down about it. */
export async function expectedCents(
  orgId: string,
  drawerId: string,
  /** A transaction that holds the drawer, so the figure cannot move under it. */
  on: Pick<typeof db, "select"> = db,
): Promise<number> {
  const rows = await on
    .select({ amountCents: drawerEvents.amountCents })
    .from(drawerEvents)
    .where(
      and(
        eq(drawerEvents.organizationId, orgId),
        eq(drawerEvents.drawerId, drawerId),
      ),
    );
  return rows.reduce((n, row) => n + row.amountCents, 0);
}

/**
 * Why this much cannot come out of this drawer, or nothing.
 *
 * Nothing checked, so a tip payout from a drawer opened with no float took it
 * to minus three pounds, and the shift then counted short by money that was
 * never in the box. Notes that are not there cannot be handed over: either the
 * float was never entered or the cash is missing, and both are worth hearing
 * about now rather than at the count. Refunds are deliberately not asked —
 * giving a customer their money back does not wait on the till's arithmetic.
 */
export async function cannotTakeOut(
  orgId: string,
  drawerId: string,
  amountCents: number,
  /** Whoever is asking counts this drawer blind, so is not told the figure. */
  blind = false,
  on: Pick<typeof db, "select"> = db,
): Promise<string | null> {
  const held = await expectedCents(orgId, drawerId, on);
  if (amountCents <= held) return null;
  if (blind) {
    return "that is more than the till says is in the drawer. Check the float was entered when it was opened.";
  }
  return `the drawer should only hold ${(Math.max(0, held) / 100).toFixed(2)}, so ${(amountCents / 100).toFixed(2)} cannot come out of it. Check the float was entered when it was opened.`;
}

/**
 * Who may know what a drawer should hold, and count one that is not theirs.
 *
 * The restaurant convention: anybody who sells closes their own drawer, blind
 * — they type what they counted and are never told what the till expected or
 * by how much they were out, not on the screen, not in the answer, not on the
 * shift card afterwards. A shortfall is a conversation for the person
 * supervising, and a counter who can see it can be tempted to make the next
 * one balance.
 *
 * The supervisor's permission is `pos:supervise`, held by the default Till
 * Supervisors and Till Managers policies. `pos:manage` sees it as well, as it
 * always has, for a role somebody wrote with that and not this.
 */
const SUPERVISES = { pos: ["supervise"] };

export async function seesTheCount(headers: Headers): Promise<boolean> {
  return (
    (await mayAccess(headers, SUPERVISES)) ||
    (await mayAccess(headers, { pos: ["manage"] }))
  );
}

/**
 * A drawer as somebody who counts blind may see it: no float.
 *
 * The float is the one figure a counter genuinely knows — they put it in — but
 * leaving it in an answer leaves most of the subtraction done for them, hours
 * later, when they have forgotten it. So every answer that hands a blind
 * counter their drawer goes through here: the current-drawer read, opening one,
 * and the "already open" refusal, which anybody could otherwise ask for again
 * mid-shift just to read it off.
 */
export function drawerForCounter(drawer: typeof drawers.$inferSelect) {
  return {
    id: drawer.id,
    terminalId: drawer.terminalId,
    userId: drawer.userId,
    status: drawer.status,
    openedAt: drawer.openedAt,
  };
}

/**
 * The drawer, locked for the rest of the transaction, if it is still open.
 *
 * Money taken out of a drawer is written against the drawer as it was found a
 * moment earlier, and a shift closed in that moment was counted without it:
 * the Z read said one thing, the drawer's own rows another, and the payout sat
 * on a closed shift nobody would count again. Closing claims the same row, so
 * whichever comes second sees what the first did. And two payouts pressed
 * together each passed the "is there that much in it" check on their own and
 * took the drawer below nothing between them; under the lock they take turns.
 */
export async function holdOpenDrawer(
  tx: Pick<typeof db, "select">,
  orgId: string,
  drawerId: string,
): Promise<boolean> {
  const [held] = await tx
    .select({ id: drawers.id })
    .from(drawers)
    .where(
      and(
        eq(drawers.id, drawerId),
        eq(drawers.organizationId, orgId),
        eq(drawers.status, "open"),
      ),
    )
    .for("update");
  return Boolean(held);
}

/** The drawer this person has open, if any. */
export async function openDrawerFor(orgId: string, userId: string) {
  const [drawer] = await db
    .select()
    .from(drawers)
    .where(
      and(
        eq(drawers.organizationId, orgId),
        eq(drawers.userId, userId),
        eq(drawers.status, "open"),
      ),
    )
    .orderBy(desc(drawers.openedAt))
    .limit(1);
  return drawer ?? null;
}

/** Note that cash moved, if this person has a drawer open to move it in. */
export async function recordCash(
  orgId: string,
  userId: string,
  kind: "sale" | "refund" | "payout" | "drop",
  amountCents: number,
  extra: { ticketId?: string; note?: string } = {},
): Promise<void> {
  const drawer = await openDrawerFor(orgId, userId);
  /*
   * No drawer, no row — and no refusal either.
   *
   * A business that never opens a drawer still sells things, and a till that
   * blocked a sale over bookkeeping it did not ask for would be a till nobody
   * uses. Cash reconciliation is something a business opts into by opening a
   * drawer.
   */
  if (!drawer) return;

  // Written only while the drawer is still open, under the lock the count
  // takes, so a sale cannot land on a shift after its Z read was taken.
  await db.transaction(async (tx) => {
    if (!(await holdOpenDrawer(tx, orgId, drawer.id))) return;
    await tx.insert(drawerEvents).values({
      organizationId: orgId,
      drawerId: drawer.id,
      kind,
      amountCents,
      ticketId: extra.ticketId ?? null,
      note: extra.note ?? null,
      userId,
    });
  });
}

export function registerDrawers(ctx: ModuleContext, moduleOnly: ModuleOnly) {
  /** Open a drawer for this shift, with the float that is going in it. */
  ctx.app.post(
    "/api/pos/drawers",
    requireSession(),
    requirePermission({ pos: ["sell"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const userId = c.get("session").user.id;

      const blind = !(await seesTheCount(c.req.raw.headers));
      const already = await openDrawerFor(orgId, userId);
      if (already) {
        // Two open drawers for one person is two sets of expectations and one
        // box, and nothing that reads them afterwards can tell which was which.
        return c.json(
          {
            error: "you already have a drawer open",
            drawer: blind ? drawerForCounter(already) : already,
          },
          409,
        );
      }

      const body = (await c.req.json().catch(() => ({}))) as {
        openingFloatCents?: number;
        terminalId?: string;
      };
      const float = asStoredCents(
        body.openingFloatCents,
        "openingFloatCents",
        0,
      );
      if (float < 0) {
        return c.json({ error: "a float cannot be negative" }, 400);
      }

      const [drawer] = await db
        .insert(drawers)
        .values({
          organizationId: orgId,
          userId,
          terminalId: body.terminalId ?? null,
          openingFloatCents: float,
          // A drawer pulled while the till is rehearsing is counted and balanced
          // like any other, and its difference is nobody's to write off.
          sandbox: await rehearsing(orgId),
        })
        // pos_drawers_one_open settles two opens arriving together: the check
        // above passed for both, and the loser gets the same 409 it would have.
        .onConflictDoNothing()
        .returning();
      if (!drawer) {
        const winner = await openDrawerFor(orgId, userId);
        return c.json(
          {
            error: "you already have a drawer open",
            drawer: winner && blind ? drawerForCounter(winner) : winner,
          },
          409,
        );
      }

      /*
       * The float is an event like any other rather than a column the
       * arithmetic has to remember separately. Expected is then the sum of
       * everything written down, with nothing to add on at the end and nothing
       * to forget.
       */
      await db.insert(drawerEvents).values({
        organizationId: orgId,
        drawerId: drawer.id,
        kind: "float",
        amountCents: float,
        userId,
      });

      return c.json({ drawer: blind ? drawerForCounter(drawer) : drawer }, 201);
    },
  );

  /**
   * What is in it — to whoever is allowed to know before it is counted.
   *
   * **The count is blind, and this route is where that is decided.** The till
   * used to print "should be in the drawer: £412.60" directly above the box
   * where the counter types what they counted, which is the answer written on
   * the question paper: a short drawer can be made to balance by anybody who
   * can read. A count that shows the expectation first is not a control.
   *
   * So the figures belong to `pos:manage` — the permission whose subject is
   * the drawer — and that read is also the X report a manager takes mid-shift.
   * Somebody holding only `pos:sell` gets the drawer, the payouts and drops
   * they made themselves and had to write a reason for, and no totals: they
   * count what is in the box and are told the difference afterwards.
   */
  ctx.app.get(
    "/api/pos/drawers/current",
    requireSession(),
    requirePermission({ pos: ["read"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const drawer = await openDrawerFor(orgId, c.get("session").user.id);
      const blind = !(await seesTheCount(c.req.raw.headers));
      if (!drawer) {
        return c.json({
          drawer: null,
          blind,
          expectedCents: null,
          events: [],
        });
      }

      const events = await db
        .select()
        .from(drawerEvents)
        .where(
          and(
            eq(drawerEvents.organizationId, orgId),
            eq(drawerEvents.drawerId, drawer.id),
          ),
        )
        .orderBy(desc(drawerEvents.at));

      if (blind) {
        return c.json({
          // The float is stripped with everything else: see `drawerForCounter`.
          drawer: drawerForCounter(drawer),
          blind: true,
          expectedCents: null,
          // Only the movements this person made and wrote a reason for, so the
          // panel can still show what they paid out this afternoon.
          events: events
            .filter((e) => e.kind === "payout" || e.kind === "drop")
            .map((e) => ({
              kind: e.kind,
              amountCents: e.amountCents,
              note: e.note,
              at: e.at,
            })),
        });
      }

      return c.json({
        drawer,
        blind: false,
        expectedCents: events.reduce((n, e) => n + e.amountCents, 0),
        events,
      });
    },
  );

  /**
   * The shifts open right now, for whoever has to look at them.
   *
   * A manager taking an X read of somebody else's till has to be able to find
   * it first, and a business with two counters has two of them.
   */
  ctx.app.get(
    "/api/pos/drawers",
    requireSession(),
    requirePermission({ pos: ["sell"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      // A supervisor's list, because closing one of these is a supervisor's
      // job; a counter has their own drawer and no business with the rest.
      if (!(await seesTheCount(c.req.raw.headers))) {
        return c.json(
          { error: "only a supervisor can see the drawers on other tills" },
          403,
        );
      }
      const open = await db
        .select()
        .from(drawers)
        .where(
          and(eq(drawers.organizationId, orgId), eq(drawers.status, "open")),
        )
        .orderBy(desc(drawers.openedAt));
      return c.json({ drawers: open });
    },
  );

  /**
   * The X read: the shift so far, without closing it.
   *
   * Everything the Z will say — per method, per person, every correction
   * listed one by one — taken mid-shift by somebody who is allowed to see the
   * expectation. It closes nothing and counts nothing, which is the whole
   * difference between an X and a Z.
   */
  ctx.app.get(
    "/api/pos/drawers/:id/cash-up",
    requireSession(),
    requirePermission({ pos: ["manage"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const [drawer] = await db
        .select()
        .from(drawers)
        .where(
          and(
            eq(drawers.id, c.req.param("id") ?? ""),
            eq(drawers.organizationId, orgId),
          ),
        )
        .limit(1);
      if (!drawer) return c.json({ error: "no such drawer" }, 404);
      return c.json({ cashUp: await cashUp(orgId, drawer) });
    },
  );

  /**
   * Money out for something that is not a sale, or a drop to the safe.
   *
   * A payout needs a reason in writing. "Where did forty pounds go" is the
   * question a variance produces, and a note written at the time is the only
   * answer anybody will have.
   */
  ctx.app.post(
    "/api/pos/drawers/movement",
    requireSession(),
    requirePermission({ pos: ["sell"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const userId = c.get("session").user.id;
      const drawer = await openDrawerFor(orgId, userId);
      if (!drawer) return c.json({ error: "no drawer is open" }, 409);

      const body = (await c.req.json().catch(() => ({}))) as {
        kind?: string;
        amountCents?: number;
        note?: string;
      };
      const kind = asText(body.kind, "kind");
      if (kind !== "payout" && kind !== "drop") {
        return c.json({ error: "a movement is a payout or a drop" }, 400);
      }
      const amount = asStoredCents(body.amountCents, "amountCents", 0);
      if (amount <= 0) {
        return c.json({ error: "how much came out?" }, 400);
      }
      const note = asText(body.note, "note").trim();
      if (!note) {
        return c.json({ error: "say what it was for" }, 400);
      }

      const sees = await seesTheCount(c.req.raw.headers);

      /*
       * A payout is cash leaving the business for something — the window
       * cleaner, a pint of milk — so it is an expense as well as a drawer row.
       * Only the drawer heard about it, and the drawer is reconciled against
       * its own events, so the count balanced and the ledger's Cash kept the
       * money for ever. A drop moves notes from the till to the safe, which
       * are Cash either way, so it posts nothing.
       */
      const posting =
        kind === "payout" && (await postingAllowed(orgId, drawer.sandbox));
      const [cash, spent] = posting
        ? await Promise.all([
            ensureAccount(orgId, CORE_ACCOUNTS.cash),
            ensureAccount(orgId, CORE_ACCOUNTS.generalExpense),
          ])
        : [null, null];
      const refused = await db.transaction(async (tx) => {
        if (!(await holdOpenDrawer(tx, orgId, drawer.id))) {
          return "no drawer is open";
        }
        // Asked under the lock, so two payouts cannot both find the cash.
        const short = await cannotTakeOut(orgId, drawer.id, amount, !sees, tx);
        if (short) return short;

        // Negative, because it left. The sign is the whole record: nothing
        // that sums these has to know what a payout is.
        const [event] = await tx
          .insert(drawerEvents)
          .values({
            organizationId: orgId,
            drawerId: drawer.id,
            kind,
            amountCents: -amount,
            note,
            userId,
          })
          .returning({ id: drawerEvents.id });
        if (cash && spent && event) {
          await postJournalEntry(
            orgId,
            `Paid out of the till: ${note}`,
            `pos-payout:${event.id}`,
            [
              { accountId: spent, debitCents: amount },
              { accountId: cash, creditCents: amount },
            ],
            undefined,
            { tx },
          );
        }
        return null;
      });
      if (refused) return c.json({ error: refused }, 409);

      // The new expectation, to whoever may know it. Handed back to a counter
      // it was the blind count's answer, one payout at a time.
      return c.json({
        expectedCents: sees ? await expectedCents(orgId, drawer.id) : null,
      });
    },
  );

  /**
   * The drawer, opened by hand.
   *
   * Every till has this press and every till logs it, because a drawer opened
   * outside a sale is the oldest way money leaves a counter — and the log is the
   * whole feature: the amount is zero, so nothing it writes changes what the
   * shift should hold. What it leaves behind is who opened it, when, and what
   * they said they were doing.
   *
   * A reason is asked for and not insisted on. A payout refuses without one
   * because money moved; this is somebody putting a note in for a fiver, or
   * closing a drawer that did not latch, and a till that argues about it at that
   * moment is a till somebody opens with the key instead — which is the one
   * outcome that defeats the log entirely.
   *
   * No drawer open, no row, and the drawer still opens. The physical box exists
   * whether or not anybody started a shift on it, and refusing to open it would
   * not keep it shut.
   */
  ctx.app.post(
    "/api/pos/drawers/no-sale",
    requireSession(),
    requirePermission({ pos: ["sell"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const userId = c.get("session").user.id;
      const body = (await c.req.json().catch(() => ({}))) as {
        terminalId?: string;
        note?: string;
      };

      const drawer = await openDrawerFor(orgId, userId);
      if (drawer) {
        await db.insert(drawerEvents).values({
          organizationId: orgId,
          drawerId: drawer.id,
          kind: "no-sale",
          amountCents: 0,
          note: asText(body.note, "note").trim() || null,
          userId,
        });
      }

      /*
       * And the solenoid, which is in the printer. `null` is "there is nothing
       * wired to open" rather than a failure — a counter with a drawer somebody
       * opens by hand is a shape this supports, and the press is still worth
       * logging there.
       */
      const printer = await receiptPrinterFor(orgId, body.terminalId ?? null);
      const pin = printer?.drawerPin;
      const kicked =
        printer && (pin === 2 || pin === 5)
          ? await deliver(printer, {
              kind: "drawer",
              body: "",
              cut: false,
              drawerPin: pin,
            })
          : null;
      /*
       * Null is "there is nothing wired to open" and also "it is on its way":
       * both mean the drawer has not opened yet, and neither is a failure.
       *
       * False comes with the reason, because the reasons are different things to
       * do about it. A printer that is switched off is a plug; a printer that
       * takes plain text only can never open a drawer and the counter should be
       * told that once rather than press the button again.
       */
      const opened =
        kicked === null
          ? null
          : kicked.ok && "queued" in kicked && kicked.queued
            ? null
            : kicked.ok;

      return c.json({
        opened,
        why: kicked && !kicked.ok ? kicked.why : null,
      });
    },
  );

  /**
   * Count it and close the shift.
   *
   * The count comes in; the expectation goes out. That order is the control —
   * the person counting commits to a figure before being told what the till
   * thought, and the variance is then written down rather than left to be
   * recomputed. A shift is closed against what the till believed at that
   * moment, and working the difference out again next week — after a sale was
   * refunded or a comp reversed — answers a different question while quietly
   * rewriting somebody's evening.
   *
   * What comes back is a Z: a numbered, persisted document with the shift's
   * takings per method, what each person took, and every void, discount, comp
   * and refund listed one by one. It survives the screen it was read on.
   */
  ctx.app.post(
    "/api/pos/drawers/:id/close",
    requireSession(),
    requirePermission({ pos: ["sell"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const [drawer] = await db
        .select()
        .from(drawers)
        .where(
          and(
            eq(drawers.id, c.req.param("id") ?? ""),
            eq(drawers.organizationId, orgId),
          ),
        )
        .limit(1);
      if (!drawer) return c.json({ error: "no such drawer" }, 404);
      if (drawer.status !== "open") {
        return c.json({ error: "that drawer is already closed" }, 409);
      }
      const me = c.get("session").user.id;
      const sees = await seesTheCount(c.req.raw.headers);
      if (drawer.userId !== me && !sees) {
        return c.json(
          { error: "only a supervisor can count somebody else's drawer" },
          403,
        );
      }

      const body = (await c.req.json().catch(() => ({}))) as {
        countedCents?: unknown;
      };
      if (body.countedCents === undefined || body.countedCents === null) {
        return c.json({ error: "count it first" }, 400);
      }
      // A count no column keeps is a 400 naming it, not the database's 500.
      const counted = asStoredCents(body.countedCents, "countedCents");
      if (counted < 0) return c.json({ error: "count it again" }, 400);

      const done = await closeShift(orgId, drawer, counted, me);
      if ("error" in done) return c.json({ error: done.error }, 409);

      /*
       * Blind all the way out. The difference is written down against the
       * shift and posted to the books either way; the person who counted
       * learns that it is closed, under which Z, and what they said was in it.
       */
      if (!sees) {
        return c.json({
          blind: true,
          closure: { id: done.closure.id, zNumber: done.closure.zNumber },
          countedCents: counted,
        });
      }

      return c.json({
        blind: false,
        closure: done.closure,
        cashUp: done.cashUp,
        expectedCents: done.closure.expectedCents,
        countedCents: counted,
        /*
         * Reported as it is, negative and all. A till that hid a shortfall, or
         * called it "0 (within tolerance)", would be a till that teaches
         * everybody to ignore the number.
         */
        varianceCents: done.closure.varianceCents,
      });
    },
  );

  /**
   * The Z reports, readable the next day and the next year.
   *
   * A closure that exists only on the screen it was read on is not a closure.
   * In every market this product sells into, the Z number is what an inspector
   * asks for — and "we can generate one" is a different answer from "here is
   * the one from that day".
   *
   * A hundred at a time, newest first, with `before` — the Z number to read
   * below — for the next hundred. It was the newest hundred and nothing else,
   * so one till closing every night lost last year's Z reports from the screen
   * after three months.
   */
  ctx.app.get(
    "/api/pos/closures",
    requireSession(),
    requirePermission({ pos: ["manage"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const before = asWholeNumberOrNothing(c.req.query("before"), "before");
      const rows = await db
        .select()
        .from(closures)
        .where(
          and(
            eq(closures.organizationId, orgId),
            before === null ? undefined : lt(closures.zNumber, before),
          ),
        )
        .orderBy(desc(closures.zNumber))
        .limit(100);
      return c.json({
        closures: await withNames(rows),
        // What to ask for next, or nothing when this was the last page.
        before: rows.length === 100 ? (rows.at(-1)?.zNumber ?? null) : null,
      });
    },
  );

  ctx.app.get(
    "/api/pos/closures/:z",
    requireSession(),
    requirePermission({ pos: ["manage"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const z = Number(c.req.param("z"));
      if (!Number.isInteger(z)) return c.json({ error: "not found" }, 404);
      const [row] = await db
        .select()
        .from(closures)
        .where(and(eq(closures.organizationId, orgId), eq(closures.zNumber, z)))
        .limit(1);
      if (!row) return c.json({ error: "not found" }, 404);
      const [named] = await withNames([row]);
      return c.json({ closure: named });
    },
  );
}

/**
 * Whose shift it was and who counted it, as names rather than ids.
 *
 * `closedBy` says of itself that it is "who counted it, which is not always the
 * same person", and it is the one fact on a Z reading that makes the reading
 * evidence: a drawer short by forty pounds is a different conversation
 * depending on whether the person who worked it also counted it. Both routes
 * returned the whole row, so the ids were on the screen and neither a reader
 * nor the code could do anything with them — a user id is not a person.
 */
async function withNames<T extends { userId: string; closedBy: string }>(
  rows: T[],
): Promise<(T & { userName: string; closedByName: string })[]> {
  const ids = [...new Set(rows.flatMap((r) => [r.userId, r.closedBy]))];
  const people = ids.length
    ? await db
        .select({ id: schema.user.id, name: schema.user.name })
        .from(schema.user)
        .where(inArray(schema.user.id, ids))
    : [];
  const nameOf = (id: string) =>
    people.find((p) => p.id === id)?.name ?? "somebody who has gone";
  return rows.map((r) => ({
    ...r,
    userName: nameOf(r.userId),
    closedByName: nameOf(r.closedBy),
  }));
}
