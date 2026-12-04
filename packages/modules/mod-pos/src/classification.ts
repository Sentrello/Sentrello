import { declareClassification } from "@sentrello/module-sdk";
import * as schema from "./schema";

/**
 * The menu the till draws, and the idempotency log underneath it.
 *
 * Everything the till *took* is in the SDK's statutory list and none of it is
 * here: the tickets and their modifiers, the voids and refunds, the drawer
 * and its events, the receipts, and the closures — a closure is a business's
 * record of a day's takings and the single row a tax inspector asks for.
 *
 * Declared when the schema loads, not asserted in a test.
 *
 * `addRetention` refuses a policy pointed at a table no repository has placed,
 * so a module that skips this does not start — which is the point: the
 * guarantee used to hold only where somebody remembered to check it, and this
 * repository is where the evidence lives.
 *
 * Only the ordinary half is named here. Anything in this module that is
 * evidence of money is in `STATUTORY_TABLES` in the module SDK instead: one
 * shared list, so a policy written in any repository is refused by the same
 * rule. Being on this list is not permission to sweep a table — it says only
 * that losing it would not stop a business answering an auditor.
 */
export const ORDINARY_TABLES = [
  /*
   * How a member of staff signs in at a till: configuration, not a record.
   *
   * Ordinary, and the word "code" pointing at something secret is worth
   * addressing. This is a four-digit number somebody taps to say who is
   * serving — an identification at a device, never an authorisation, and it
   * grants nothing that their role on the Users module does not already.
   *
   * What a business would lose if it were swept is an evening of people
   * re-entering codes, which is annoying rather than unanswerable. The records
   * that must survive are the shifts those sign-ins opened and the tips
   * attributed through them, and both are statutory on their own account.
   */
  "pos.staff_codes",
  /*
   * Who is on which table *now*: the state of the room, not a record of it.
   *
   * Ordinary, and the reasoning matters because the word "assignment" sounds
   * like evidence. What happened is on the tickets — each carries the server who
   * rang it, and that is what a tip payout and a timesheet read. These rows say
   * only who is looking after what at this moment, and a stale one would quietly
   * give tomorrow's tables to yesterday's staff.
   */
  "pos.table_assignments",
  /*
   * A price for one way of selling: configuration, like the menu it sits on.
   *
   * Ordinary. What a sale actually cost is on the Shop order's own lines,
   * written at the moment of sale; these rows say what the next one will cost.
   */
  "pos.way_prices",
  /*
   * Where the paper comes out: an address and a port, which is configuration.
   *
   * Ordinary, and the reasoning is worth writing down because the row carries
   * the last error and the last success and those look like a log. They are a
   * diagnosis of a device as it stands now — "paper out at 19:04" — and not
   * evidence of anything sold. What was printed is on the receipt, which is
   * statutory and counts its own reprints. Lose this table and a business
   * retypes three addresses.
   */
  "pos.printers",
  /*
   * What is waiting to be printed. A queue, and the shortest-lived table here.
   *
   * Ordinary without hesitation: the evidence is the receipt, which is numbered,
   * frozen and counts its own reprints. These rows hold a copy of a document for
   * as long as it takes a printer to collect it, and a swept queue costs a
   * business nothing it cannot print again.
   */
  "pos.print_jobs",
  "pos.modifier_groups",
  "pos.modifiers",
  "pos.operations",
  // How a sale is served, as configuration. Ordinary, and the reasoning is
  // worth stating because the word "order" in the name points the other way:
  // this is the menu of ways to sell, not a record of anything sold. What a
  // ticket was rung under is on the ticket — the id and the code copied in at
  // the moment of sale — and the ticket is statutory. Losing this table would
  // cost a business its buttons, not its evidence.
  "pos.order_types",
  /*
   * Attempts to take money on a reader, not records of money taken.
   *
   * The distinction is the whole reason this is ordinary. A paid attempt is
   * the till's working note that a card machine said yes; what the business
   * keeps as evidence is `pos.card_payments`, written when the sale settles
   * and statutory. An attempt somebody cancelled, or one a card declined, is
   * operational history — useful for explaining a reader's own log to
   * somebody, worth nothing to an auditor.
   */
  "pos.collections",
  "pos.product_modifier_groups",
  // The room, and where a sale sits in it. Configuration and the link between
  // a ticket and a table — the sale itself is statutory and this is not:
  // losing it costs a business its seating plan, not its evidence.
  "pos.floors",
  "pos.tables",
  "pos.ticket_tables",
  /*
   * What the kitchen was told, which is not a record of money.
   *
   * It comes close enough to be worth saying why it is ordinary. A chit carries
   * who sent it and when, so it is *some* evidence about a sale rung, sent and
   * pulled — but the record of that is `pos.adjustments`, which is statutory and
   * carries the reason and the person who allowed it. This is the kitchen's
   * working copy: what to cook, how much of it is new, and how long it took.
   * Losing it would cost a business its service times, not its evidence.
   */
  "pos.line_fires",
  "pos.settings",
  // Which reader stands beside which till. Configuration about hardware, not
  // a record of anything sold — losing it costs somebody the two taps that
  // pair the machine again.
  "pos.terminals",
] as const;

/**
 * The gaps, returned rather than swallowed, so this repository's suite can
 * assert there are none — a declaration that quietly left a table unplaced
 * would still let the module start, and the refusal would arrive later as a
 * policy that could not register.
 */
export const classification = declareClassification(schema, ORDINARY_TABLES);
