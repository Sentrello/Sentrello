/**
 * Whether the till asks how a sale is served before the menu opens.
 *
 * Two flows, on James's instruction of 2 October 2026. `inline` puts the answer
 * in a row over the basket and opens the keypad straight away, which is what a
 * counter wants; `first` asks before anything can be rung, which is what a
 * dining room wants, because the answer changes the price band and the kitchen
 * ticket and being asked after three items is being asked too late.
 *
 * Only `inline` was ever built. The column existed, the settings screen offered
 * both and refused anything else, and the till read the setting nowhere at all —
 * so a dining room that picked the second one got the first one and nothing said
 * so. That is this project's commonest bug, and it is why this decision is a
 * function with cases under it rather than four conditions inside a component
 * nothing can run.
 */

/**
 * `wait` is the answer that matters, and the reason this returns three things
 * rather than a boolean.
 *
 * The settings and the ways of selling arrive from two requests. Until they do,
 * a till that read "no setting" as `inline` would open the keypad — so a dining
 * room's first sale of the day, the one rung while the page was still settling,
 * is the one nobody is asked about. Reading an unanswered question as "no" is
 * how a flow that works in testing fails on a cold morning.
 *
 * It only ever waits, never blocks: a request that fails has answered, and a
 * till with nothing to answer it sells under the usual way of selling. That is
 * not a compromise, it is the rule this module is built on — a till keeps
 * selling with nothing behind it.
 */
export function servingGate(till: {
  /** `inline`, `first`, or null where nobody has said. */
  prompt: string | null;
  /** How many ways of selling are switched on. */
  waysOfSelling: number;
  /** Whether both of those are known yet, or a request is still in flight. */
  stillAsking: boolean;
  /** Whether the question has been answered for the sale on the till. */
  answered: boolean;
  /** Whether a sale is open on the till. */
  onTheTill: boolean;
  /** Whether a finished sale is still on the screen. */
  finished: boolean;
}): "ask" | "wait" | "sell" {
  // A sale already on the till was rung under something, and a receipt is the
  // one screen a counter must be able to read before the next customer. Neither
  // waits for anything.
  if (till.onTheTill || till.finished) return "sell";
  if (till.answered) return "sell";
  if (till.stillAsking) return "wait";
  // One way of selling is no question, whichever flow was picked — and a shop
  // that has never been to the Serving screen has exactly one.
  if (till.waysOfSelling < 2) return "sell";
  // Null is nobody having said, and the till answers `inline`.
  return till.prompt === "first" ? "ask" : "sell";
}
