import { db, eq } from "@sentrello/db";
import {
  CORE_ACCOUNTS,
  ensureAccount,
  postJournalEntry,
} from "@sentrello/db/ledger";
import { settings as posSettings } from "./schema";

/**
 * Cash rounding: the few cents a drawer cannot hold.
 *
 * Canada stopped making the penny in 2012 and stopped distributing it in
 * February 2013; the Department of Finance's guidance is that a **cash** total
 * rounds to the nearest five cents while everything else settles to the exact
 * cent. Seven euro states neither mint nor circulate the one and two cent
 * pieces and round the same way — the Netherlands, Belgium, Finland, Ireland,
 * Italy, Slovakia and Estonia — and the United States pressed its last cent in
 * November 2025, with no federal rule about what to do next.
 *
 * Three things about it, and every one of them is a way to get it wrong:
 *
 * - **It applies to the cash total and to nothing else.** Not to a line, not
 *   to the tax. Both guidance documents say so in the same words: items, duties
 *   and taxes are tabulated in their exact amount, and only the final amount
 *   payable in cash is rounded. A till that rounded a line would be charging a
 *   different price for the same coffee depending on what else was on the
 *   ticket, and one that rounded the tax would be filing a return that is
 *   wrong by two cents a sale.
 * - **Card does not round.** The same basket costs a card customer the exact
 *   total and a cash customer up to two cents more or less, simultaneously and
 *   correctly. A split payment is the case that catches a naive
 *   implementation: the card takes its exact share first, and only what is
 *   left to settle in coins is rounded.
 * - **The difference is real money.** It has to post somewhere, or the ledger
 *   claims cash the drawer does not hold and the variance nobody can explain
 *   grows by a couple of cents a day for ever.
 */

/**
 * The cents a cash drawer cannot hold.
 *
 * Declared here rather than beside the till's other accounts so that the
 * corrections file can import this one and not the other way round. It is
 * re-exported as part of `POS_ACCOUNTS`, which stays the one list of what this
 * module adds to a business's chart.
 *
 * Its own account rather than Cash Over and Short (6910), which is the same
 * shape and a different question: a shift being short is about people, and this
 * is arithmetic that was always going to happen. Netting one into the other
 * makes the one worth investigating impossible to read.
 */
export const CASH_ROUNDING_ACCOUNT = {
  code: "6920",
  name: "Cash Rounding",
  type: "expense",
} as const;

/**
 * The smallest coin still in circulation, by market.
 *
 * Only places where the low denominations have actually gone. The United
 * States is deliberately absent: the penny has stopped being made and no rule
 * says a merchant must round, so a till that started rounding American cash on
 * its own authority would be making a decision that is the business's. The
 * setting is there for the day they make it.
 */
const SMALLEST_COIN: Record<string, number> = {
  CA: 5,
  BE: 5,
  EE: 5,
  FI: 5,
  IE: 5,
  IT: 5,
  NL: 5,
  SK: 5,
};

/** What a market rounds to when nobody has said otherwise. */
export function defaultRoundingFor(country: string | null | undefined): number {
  return SMALLEST_COIN[(country ?? "").toUpperCase()] ?? 0;
}

/**
 * A cash total, on a coin that exists.
 *
 * Half up, in integers: 1 and 2 round down, 3 and 4 round up, 6 and 7 down,
 * 8 and 9 up — which is both the Canadian guidance and the euro convention,
 * arrived at by the same arithmetic rather than by a table of cases. Nothing
 * below two cents is rounded at all, because a one-cent increment is the
 * absence of rounding.
 */
export function roundCash(cents: number, increment: number): number {
  if (increment < 2 || cents <= 0) return cents;
  const remainder = cents % increment;
  return remainder * 2 >= increment
    ? cents - remainder + increment
    : cents - remainder;
}

/**
 * What this business rounds to, from what it said or from where it stands.
 *
 * Null in the column means nobody has said, and the market answers — so a
 * Canadian counter is right on the day it is installed, having configured
 * nothing. Zero means somebody said no, and is obeyed.
 */
export async function roundingIncrement(
  orgId: string,
  country: string | null | undefined,
): Promise<number> {
  const [row] = await db
    .select({ cashRoundingCents: posSettings.cashRoundingCents })
    .from(posSettings)
    .where(eq(posSettings.organizationId, orgId))
    .limit(1);
  return row?.cashRoundingCents ?? defaultRoundingFor(country);
}

/**
 * The cents the drawer gained or lost, in the books.
 *
 * Every sale has already debited Cash with what the sale was worth. The
 * customer handed over something a few cents away from that, so without this
 * entry the Cash account and the box disagree — by two cents, then by four,
 * and by the end of a year by a figure somebody will spend an afternoon
 * looking for.
 *
 * Its own account rather than Cash Over and Short (6910): a shift being short
 * is a question about people, and rounding is arithmetic that was always going
 * to happen. Mixing them makes the first unreadable.
 */
export async function postRounding(
  orgId: string,
  ticket: { id: string; number: string },
  roundingCents: number,
  opts: { reversing?: boolean } = {},
): Promise<void> {
  if (roundingCents === 0) return;
  const back = opts.reversing === true;

  const [cash, rounding] = await Promise.all([
    ensureAccount(orgId, CORE_ACCOUNTS.cash),
    ensureAccount(orgId, CASH_ROUNDING_ACCOUNT),
  ]);

  // Positive: the customer handed over more than the sale was worth, so the
  // drawer is up and the difference is a gain — a credit to an expense
  // account, which is what a negative cost is. Reversing a refund swaps the
  // two, and the pair nets to nothing.
  const gained = roundingCents > 0 !== back;
  const amount = Math.abs(roundingCents);

  await postJournalEntry(
    orgId,
    back
      ? `Cash rounding reversed on ticket ${ticket.number}`
      : `Cash rounding on ticket ${ticket.number}`,
    `pos-rounding${back ? "-reversed" : ""}:${ticket.id}`,
    gained
      ? [
          { accountId: cash, debitCents: amount },
          { accountId: rounding, creditCents: amount },
        ]
      : [
          { accountId: rounding, debitCents: amount },
          { accountId: cash, creditCents: amount },
        ],
  );
}
