/**
 * What the till does with a receipt after the server has had its turn.
 *
 * The server may have printed it already — a network printer paired to this
 * counter, or the one receipt printer the business has. The browser's own print
 * dialogue is the fallback for everywhere else, and it used to run on *every*
 * print: a counter with a working receipt printer got the paper and a dialogue,
 * and two identical receipts are two claims that money changed hands.
 *
 * A failure still falls through to the dialogue, deliberately. The customer is
 * standing there, and something they can print beats a sentence about a printer
 * they cannot fix.
 */
export function printsInTheBrowser(answer: {
  printedOn: string | null;
  printError: string | null;
}): boolean {
  if (answer.printError) return true;
  return !answer.printedOn;
}
