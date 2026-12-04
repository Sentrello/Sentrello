import {
  activeOrganizationId,
  requirePermission,
  requireSession,
} from "@sentrello/auth/hono";
import {
  type DbTx,
  and,
  db,
  desc,
  eq,
  inArray,
  isNull,
  schema,
  sql,
} from "@sentrello/db";
import { baseCurrency } from "@sentrello/db/currency";
import {
  CORE_ACCOUNTS,
  ensureAccount,
  ownedAccount,
  ownedContact,
  postJournalEntry,
} from "@sentrello/db/ledger";
import { centsFromDriver, sumCents } from "@sentrello/db/money";
import { asTextOrNothing } from "@sentrello/db/request-values";
import { asText } from "@sentrello/db/text-columns";
import { demandDate } from "@sentrello/db/timezone";
import type { ModuleContext, RouteContext } from "@sentrello/module-sdk";
import { type ProOnly, archivedRefusal, fits, namesADay } from "./helpers";
import { lockedSettlement, settledOn } from "./purchases";

/**
 * The supplier's own credit note, which is not a payment.
 *
 * Goods went back, a bill was overcharged, a subscription was refunded part
 * way through. The business owes less than the bill says and nobody has moved
 * any money — so recording it as a payment makes the bank reconciliation wrong
 * for ever, and recording nothing leaves a liability that will never be
 * settled and an aged-payables report saying the business is behind on a bill
 * it does not owe.
 *
 * Two steps, deliberately. Issuing the credit reduces what is owed straight
 * away; handing it out against particular bills happens later, because a
 * supplier commonly issues a credit before anybody has decided which bill it
 * comes off, and holding one with nothing to put it against is ordinary.
 */
export function registerVendorCredits(ctx: ModuleContext, proOnly: ProOnly) {
  ctx.app.get(
    "/api/vendor-credits",
    requireSession(),
    requirePermission({ bookkeeping: ["read"] }),
    proOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      /**
       * What each credit has been used for, added up by the database.
       *
       * The screen needs the applications themselves as well, so they are
       * still read — but the per-credit total is a group rather than the
       * whole list filtered again for every credit, which is credits x
       * applications and grows with the square of how long the business has
       * been buying things.
       */
      const used = db
        .select({
          creditId: schema.vendorCreditApplications.creditId,
          total: sumCents(schema.vendorCreditApplications.amountCents).as(
            "used_total",
          ),
        })
        .from(schema.vendorCreditApplications)
        .where(eq(schema.vendorCreditApplications.organizationId, orgId))
        .groupBy(schema.vendorCreditApplications.creditId)
        .as("used");

      const [credits, applications] = await Promise.all([
        db
          .select({
            credit: schema.vendorCredits,
            appliedCents: sql`coalesce(${used.total}, 0)::bigint`.mapWith(
              centsFromDriver,
            ),
          })
          .from(schema.vendorCredits)
          .leftJoin(used, eq(used.creditId, schema.vendorCredits.id))
          .where(eq(schema.vendorCredits.organizationId, orgId))
          .orderBy(desc(schema.vendorCredits.issuedAt)),
        db
          .select()
          .from(schema.vendorCreditApplications)
          .where(eq(schema.vendorCreditApplications.organizationId, orgId)),
      ]);

      return c.json({
        credits: credits.map(({ credit, appliedCents }) => ({
          ...credit,
          appliedCents,
          // What is still in hand, which is the only figure anybody asks of
          // a credit they are holding.
          remainingCents: credit.voidedAt
            ? 0
            : credit.amountCents - appliedCents,
        })),
        applications,
      });
    },
  );

  /**
   * Recording one, which takes the liability off immediately.
   *
   * Debit Accounts Payable, credit the expense it came back off. Waiting until
   * it is applied to a bill would leave the balance sheet claiming the
   * business owes money it has already been told it does not.
   */
  ctx.app.post(
    "/api/vendor-credits",
    requireSession(),
    requirePermission({ bookkeeping: ["create"] }),
    proOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const body = (await c.req.json().catch(() => ({}))) as Record<
        string,
        unknown
      >;

      const amountCents = body.amountCents;
      if (
        typeof amountCents !== "number" ||
        !Number.isInteger(amountCents) ||
        amountCents <= 0
      ) {
        return c.json({ error: "what the credit is for, in whole cents" }, 400);
      }
      fits(amountCents, "amountCents");

      const expenseAccountId = asText(
        body.expenseAccountId,
        "expenseAccountId",
      );
      // Posted the moment it is recorded, so never into an archived account.
      if (!(await ownedAccount(orgId, expenseAccountId, {}))) {
        const closed = await archivedRefusal(orgId, [expenseAccountId]);
        if (closed) return c.json({ error: closed }, 400);
        /**
         * Which expense it comes back off, named rather than pooled.
         *
         * Every credit landing in one bucket leaves a business's fuel costs
         * overstated and a "supplier credits" line nobody can act on.
         */
        return c.json(
          { error: "say which expense the credit comes back off" },
          400,
        );
      }

      /*
       * `demandDate` rather than `new Date`, which said nothing and checked
       * nothing. It refuses the 30th of February through `app.onError` instead of
       * letting `new Date` roll it into the 2nd of March — and this is a field
       * that decides which period a figure lands in, so a day that rolls puts
       * money in a month nobody chose and passes every check after it.
       *
       * A moment, as it was: no screen posts this field today, so nothing is
       * typing a bare day into it. The day it gains a date picker it should become
       * `demandDay`.
       */
      const issuedAt = body.issuedAt ? demandDate(body.issuedAt) : new Date();

      // A named supplier has to be this organization's own contact, not an
      // id pointed at another business's book.
      if (
        body.vendorId &&
        !(await ownedContact(orgId, asText(body.vendorId, "vendorId")))
      ) {
        return c.json({ error: "no such supplier" }, 404);
      }

      const payable = await payableAccount(orgId);

      /*
       * The credit and its entry, in one commit. `issuedAt` is whatever the
       * supplier's note is dated, so it can fall inside a closed period — and
       * the credit row was written and committed first, leaving a credit that
       * settles bills on the payables screen and never took the liability off
       * in the books.
       */
      const credit = await db.transaction(async (tx) => {
        const [made] = await tx
          .insert(schema.vendorCredits)
          .values({
            organizationId: orgId,
            vendorId: body.vendorId ? asText(body.vendorId, "vendorId") : null,
            number:
              asTextOrNothing(body.number, "number")?.slice(0, 60) || null,
            issuedAt,
            amountCents,
            expenseAccountId,
            notes: asTextOrNothing(body.notes, "notes")?.slice(0, 500) || null,
          })
          .returning();
        if (!made) throw new Error("the credit was not written");

        await postJournalEntry(
          orgId,
          `Credit from supplier${made.number ? ` ${made.number}` : ""}`,
          `vendor-credit:${made.id}`,
          [
            { accountId: payable, debitCents: amountCents },
            { accountId: expenseAccountId, creditCents: amountCents },
          ],
          issuedAt,
          { tx, day: namesADay(body.issuedAt) },
        );
        return made;
      });

      return c.json({ credit }, 201);
    },
  );

  /**
   * Putting one, or part of one, against a bill.
   *
   * Nothing is posted here. The credit already took the liability off when it
   * was issued, and posting again would take it off twice — a payables balance
   * that goes negative and a supplier the books say owes the business money.
   * This says which bill stops being outstanding.
   */
  ctx.app.post(
    "/api/vendor-credits/:id/apply",
    requireSession(),
    requirePermission({ bookkeeping: ["update"] }),
    proOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const credit = await creditOf(orgId, c.req.param("id") ?? "");
      if (!credit) return c.json({ error: "not found" }, 404);
      if (credit.voidedAt) {
        return c.json({ error: "that credit has been canceled" }, 409);
      }

      const body = (await c.req.json().catch(() => ({}))) as Record<
        string,
        unknown
      >;
      const billId = asText(body.billId, "billId");
      const [bill] = await db
        .select()
        .from(schema.bills)
        .where(
          and(
            eq(schema.bills.id, billId),
            eq(schema.bills.organizationId, orgId),
            isNull(schema.bills.deletedAt),
          ),
        )
        .limit(1);
      if (!bill) return c.json({ error: "not found" }, 404);
      if (bill.status === "draft" || bill.status === "void") {
        // A draft is not in the books and a void one is out of them; putting a
        // credit against either settles nothing and hides the credit.
        return c.json(
          { error: "that bill is not one anybody owes money on" },
          409,
        );
      }
      /*
       * Only against a bill in the currency the books are kept in.
       *
       * A credit has no currency of its own: it is posted at its face value,
       * so it is a figure in the books' currency. Applied to a euro bill, a
       * $100 credit took 100 euros off what the bill owed, and the bill read
       * as settled with the payable still holding the difference.
       *
       * Known limit: a supplier's credit in a foreign currency cannot be
       * recorded at all until a credit carries a currency and a rate.
       */
      if (bill.currency !== (await baseCurrency(orgId))) {
        return c.json(
          {
            error: `that bill is in ${bill.currency}, and a supplier credit is in the currency your books are kept in`,
          },
          409,
        );
      }

      const remaining = await remainingOn(orgId, credit);
      if (remaining <= 0) {
        // Said as what it is. Falling through to the amount check answers
        // "how much of it, in whole cents" to somebody who asked for none
        // of it because there is none left.
        return c.json({ error: "none of that credit is left" }, 409);
      }

      const owing = bill.totalCents - (await settledOn(bill.id));
      if (owing <= 0) {
        return c.json({ error: "that bill has nothing left on it" }, 409);
      }
      const asked = body.amountCents;
      const amountCents =
        asked === undefined || asked === null
          ? // Nothing said means as much of it as the bill can take, which is
            // what somebody clicking "use this credit" means.
            Math.min(remaining, owing)
          : asked;

      if (
        typeof amountCents !== "number" ||
        !Number.isInteger(amountCents) ||
        amountCents <= 0
      ) {
        return c.json({ error: "how much of it, in whole cents" }, 400);
      }
      if (amountCents > remaining) {
        return c.json(
          { error: `only ${money(remaining)} of that credit is left` },
          409,
        );
      }
      if (amountCents > owing) {
        /**
         * Never more than the bill owes.
         *
         * Over-applying makes a bill look overpaid and quietly loses the rest
         * of the credit, which is money the business is entitled to.
         */
        return c.json(
          { error: `that bill only has ${money(owing)} left on it` },
          409,
        );
      }

      /*
       * Both figures asked again with the credit and then the bill locked, in
       * the commit that writes the application. Read on their own, ten presses
       * of "use this credit" all saw the whole credit left and the whole bill
       * owing, and one £100 credit settled £1,000 of bills. Credit before
       * bill, always, so two of these cannot wait on each other.
       */
      const applied = await db.transaction(async (tx) => {
        const [locked] = await tx
          .select({ voidedAt: schema.vendorCredits.voidedAt })
          .from(schema.vendorCredits)
          .where(eq(schema.vendorCredits.id, credit.id))
          .for("update");
        if (!locked || locked.voidedAt) {
          return { error: "that credit has been canceled" } as const;
        }
        const left = await remainingOn(orgId, credit, tx);
        const { settled, inFlight, status } = await lockedSettlement(
          tx,
          bill.id,
        );
        // The check above was a read before the lock. A bill voided since then
        // took the credit and settled nothing, and `restate` leaves a void
        // bill alone, so the credit was simply gone.
        if (status === "draft" || status === "void") {
          return {
            error: "that bill is not one anybody owes money on",
          } as const;
        }
        if (amountCents > left) {
          return {
            error: `only ${money(Math.max(left, 0))} of that credit is left`,
          } as const;
        }
        // A bank payment already sent to it will settle it too, so a credit
        // taken against that part would leave the supplier paid twice.
        const owing = bill.totalCents - settled - inFlight;
        if (amountCents > owing) {
          return {
            error: `that bill only has ${money(Math.max(owing, 0))} left on it, counting bank payments on their way`,
          } as const;
        }
        const [row] = await tx
          .insert(schema.vendorCreditApplications)
          .values({
            organizationId: orgId,
            creditId: credit.id,
            billId: bill.id,
            amountCents,
          })
          .returning();
        await restate(orgId, bill.id, bill.totalCents, tx);
        return { application: row } as const;
      });
      if ("error" in applied) return c.json({ error: applied.error }, 409);

      return c.json({ application: applied.application }, 201);
    },
  );

  /**
   * Taking one back off a bill.
   *
   * Applied to the wrong bill, which is the commonest mistake here and needs
   * to be an undo rather than a support call. The credit itself is untouched —
   * it was always the business's, and only where it sits changes.
   */
  ctx.app.delete(
    "/api/vendor-credits/applications/:id",
    requireSession(),
    requirePermission({ bookkeeping: ["update"] }),
    proOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const [gone] = await db
        .delete(schema.vendorCreditApplications)
        .where(
          and(
            eq(schema.vendorCreditApplications.id, c.req.param("id") ?? ""),
            eq(schema.vendorCreditApplications.organizationId, orgId),
          ),
        )
        .returning();
      if (!gone) return c.json({ error: "not found" }, 404);

      const [bill] = await db
        .select()
        .from(schema.bills)
        .where(
          and(
            eq(schema.bills.id, gone.billId),
            eq(schema.bills.organizationId, orgId),
          ),
        )
        .limit(1);
      if (bill) await restate(orgId, bill.id, bill.totalCents);

      return c.json({ ok: true });
    },
  );

  /**
   * Cancelling a credit the supplier withdrew.
   *
   * Reversed rather than deleted, like everything else that has reached the
   * ledger, and refused once any of it has been used — that part has settled a
   * bill, and taking it back would make the bill outstanding again with no
   * record of why.
   */
  ctx.app.post(
    "/api/vendor-credits/:id/void",
    requireSession(),
    requirePermission({ bookkeeping: ["update"] }),
    proOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const credit = await creditOf(orgId, c.req.param("id") ?? "");
      if (!credit) return c.json({ error: "not found" }, 404);
      if (credit.voidedAt) {
        return c.json({ error: "that credit has been canceled" }, 409);
      }

      const used = credit.amountCents - (await remainingOn(orgId, credit));
      if (used > 0) {
        return c.json(
          {
            error: `${money(used)} of that credit has already settled a bill — take it off the bill first`,
          },
          409,
        );
      }

      const payable = await payableAccount(orgId);

      /*
       * Claimed first, and posted only by the request that claimed it.
       *
       * The entry used to be posted and the claim made after, so two presses
       * both posted the reversal and only one of them won the update — the
       * credit cancelled once and taken off the payables twice. The claim
       * also holds the credit's row, which an application waits on, so a
       * credit cannot be used and cancelled at once.
       */
      const voided = await db
        .transaction(async (tx) => {
          const [row] = await tx
            .update(schema.vendorCredits)
            .set({ voidedAt: new Date() })
            .where(
              and(
                eq(schema.vendorCredits.id, credit.id),
                eq(schema.vendorCredits.organizationId, orgId),
                // Only from unvoided, so pressing twice cancels it once.
                isNull(schema.vendorCredits.voidedAt),
              ),
            )
            .returning();
          if (!row) return null;
          // Used since the check above: the claim is rolled back with this.
          if ((await remainingOn(orgId, credit, tx)) < credit.amountCents) {
            throw new CreditUsed();
          }
          await postJournalEntry(
            orgId,
            `Canceled credit from supplier${credit.number ? ` ${credit.number}` : ""}`,
            `vendor-credit-void:${credit.id}`,
            [
              {
                accountId: credit.expenseAccountId,
                debitCents: credit.amountCents,
              },
              { accountId: payable, creditCents: credit.amountCents },
            ],
            undefined,
            { tx },
          );
          return row;
        })
        .catch((err) => {
          if (err instanceof CreditUsed) return "used" as const;
          throw err;
        });
      if (voided === "used") {
        return c.json(
          {
            error:
              "some of that credit has already settled a bill — take it off the bill first",
          },
          409,
        );
      }
      if (!voided) {
        return c.json({ error: "that credit has been canceled" }, 409);
      }

      return c.json({ credit: voided });
    },
  );
}

type Credit = typeof schema.vendorCredits.$inferSelect;

/** Thrown inside a void's transaction to take its claim back. */
class CreditUsed extends Error {}

async function creditOf(
  organizationId: string,
  id: string,
): Promise<Credit | undefined> {
  const [row] = await db
    .select()
    .from(schema.vendorCredits)
    .where(
      and(
        eq(schema.vendorCredits.id, id),
        eq(schema.vendorCredits.organizationId, organizationId),
      ),
    )
    .limit(1);
  return row;
}

/** How much of a credit is still in hand. */
async function remainingOn(
  organizationId: string,
  credit: Credit,
  conn: DbTx | typeof db = db,
): Promise<number> {
  const rows = await conn
    .select({ amountCents: schema.vendorCreditApplications.amountCents })
    .from(schema.vendorCreditApplications)
    .where(
      and(
        eq(schema.vendorCreditApplications.creditId, credit.id),
        eq(schema.vendorCreditApplications.organizationId, organizationId),
      ),
    );
  return (
    credit.amountCents - rows.reduce((sum, row) => sum + row.amountCents, 0)
  );
}

/**
 * The bill's status, said again after a credit moved.
 *
 * A bill settled by a credit is paid, and one a credit came off again is open.
 * Leaving the status alone would show a paid bill on the payables report and
 * an unpaid one nobody chases.
 */
async function restate(
  organizationId: string,
  billId: string,
  totalCents: number,
  conn: DbTx | typeof db = db,
): Promise<void> {
  const settled = await settledOn(billId, conn);
  const status =
    settled <= 0 ? "open" : settled >= totalCents ? "paid" : "partial";
  await conn
    .update(schema.bills)
    .set({ status })
    .where(
      and(
        eq(schema.bills.id, billId),
        eq(schema.bills.organizationId, organizationId),
        /**
         * Only a bill that is out for payment.
         *
         * A draft was never in the books and a void one is out of them. Either
         * would be silently reopened by a balance calculation that knows
         * nothing about why it is not open.
         */
        inArray(schema.bills.status, ["open", "partial", "paid"]),
      ),
    );
}

/** The one payables account every module posts to. */
async function payableAccount(organizationId: string): Promise<string> {
  return ensureAccount(organizationId, CORE_ACCOUNTS.accountsPayable);
}

function money(cents: number): string {
  return (cents / 100).toFixed(2);
}
