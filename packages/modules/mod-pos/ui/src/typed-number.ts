/**
 * A number from a box, or the words as typed.
 *
 * `Number("4,50")` is NaN, and `JSON.stringify(NaN)` is `null` — which every
 * route here reads as "clear it". So a price typed with a comma deleted the
 * price, a party size typed as "six" removed the minimum, and a table's seats
 * typed wrong were wiped, each with a 200. What cannot be read as a number is
 * sent as it was typed instead, and the route refuses it by name, which is
 * the answer somebody typing it needs.
 *
 * For whole-number counts only now: seats, a party size, the most ways a bill
 * may be split. A price or a percentage goes through the host's strict
 * reader instead, which says why under the box and keeps the button shut, so
 * nothing unreadable leaves the screen at all.
 */
export function typedNumber(
  text: string,
  as: (n: number) => number = (n) => n,
): number | string {
  const n = Number(text.trim());
  return text.trim() !== "" && Number.isFinite(n) ? as(n) : text;
}
