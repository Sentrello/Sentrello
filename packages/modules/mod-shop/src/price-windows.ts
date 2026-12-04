import { and, db, eq, inArray } from "@sentrello/db";
import { partsIn, timezoneFor } from "@sentrello/db/timezone";
import type { Executor } from "./executor";
import { shopPriceWindowItems, shopPriceWindows } from "./schema";

/**
 * Prices that are on for part of the week.
 *
 * A happy hour, a lunch deal, a late licence. The bar down the road runs Monday
 * to Friday, noon until four, on a few drinks and a few plates — so a window
 * carries the schedule and the items carry the prices, and everything not
 * listed costs what it always costs.
 *
 * The arithmetic is here and the database is at the bottom, because the awkward
 * part of a schedule is not the query. See `covers`.
 */

/** A window's schedule, with nothing about prices or storage in it. */
export interface Schedule {
  /** ISO weekdays: 1 is Monday, 7 is Sunday. */
  weekdays: number[];
  startMinute: number;
  endMinute: number;
}

/** `partsIn` gives 0 for Sunday; a schedule reads in ISO, where Sunday is 7. */
function isoWeekday(jsWeekday: number): number {
  return jsWeekday === 0 ? 7 : jsWeekday;
}

/** The day before, in ISO numbering. */
function dayBefore(iso: number): number {
  return iso === 1 ? 7 : iso - 1;
}

/**
 * Is this window on, at this wall-clock moment?
 *
 * **The end is exclusive**, so noon-to-four stops at four rather than charging
 * the happy-hour price to somebody served at 16:00:30. Two windows that meet at
 * four therefore never both apply.
 *
 * **A window may cross midnight, and then it belongs to the day it starts.**
 * Nine at night until two in the morning is a real late-licence offer, and on a
 * Friday-only version of it, somebody served at one on Saturday morning is
 * inside Friday's window. Getting that wrong is not a rounding error: it is the
 * difference between a bar's last two hours being on offer and not.
 *
 * A window with no weekdays is off. Not "every day" — an empty list is what a
 * half-filled form produces, and a schedule nobody has finished should charge
 * the ordinary price rather than guess.
 */
export function covers(
  schedule: Schedule,
  at: { weekday: number; hours: number; minutes: number },
): boolean {
  if (schedule.weekdays.length === 0) return false;

  const minute = at.hours * 60 + at.minutes;
  const today = isoWeekday(at.weekday);
  const crossesMidnight = schedule.endMinute <= schedule.startMinute;

  if (!crossesMidnight) {
    return (
      schedule.weekdays.includes(today) &&
      minute >= schedule.startMinute &&
      minute < schedule.endMinute
    );
  }

  // The evening half, on its own day.
  if (minute >= schedule.startMinute) {
    return schedule.weekdays.includes(today);
  }
  // The small hours, which belong to yesterday's window.
  return (
    minute < schedule.endMinute && schedule.weekdays.includes(dayBefore(today))
  );
}

/**
 * The windowed price for each of these variants, where one is on.
 *
 * Returns only what a window changes, so a caller can treat an absent variant
 * as "costs what it always costs" rather than having to compare.
 *
 * **The lowest price wins when two windows overlap.** A lunch deal and a happy
 * hour that both cover half past three are two offers a business has made, and
 * charging the dearer of them is the answer nobody would defend to a customer
 * standing at the counter. Deterministic, too, which a priority column would
 * not be until somebody set it.
 */
export async function windowedPrices(
  organizationId: string,
  variantIds: string[],
  currency: string,
  channel: "till" | "online",
  when: Date = new Date(),
  /**
   * Whoever is doing the talking — see `Executor`.
   *
   * Not `db`, which is what this used at first and what the checkout's own
   * guard caught within the hour. A checkout runs in a transaction, and a query
   * on a different connection cannot see rows that transaction has not
   * committed — so a window read off `db` mid-checkout is a price decided from
   * a view of the database the rest of the checkout does not share.
   */
  on: Executor = db,
): Promise<Map<string, { priceCents: number; windowName: string }>> {
  const found = new Map<string, { priceCents: number; windowName: string }>();
  if (variantIds.length === 0) return found;

  const windows = await on
    .select()
    .from(shopPriceWindows)
    .where(
      and(
        eq(shopPriceWindows.organizationId, organizationId),
        eq(shopPriceWindows.active, true),
        channel === "till"
          ? eq(shopPriceWindows.atTill, true)
          : eq(shopPriceWindows.online, true),
      ),
    );
  if (windows.length === 0) return found;

  // The business's own clock, asked once. A schedule is wall-clock time and
  // means nothing without saying whose wall.
  const zone = await timezoneFor(organizationId);
  const now = partsIn(when, zone);
  // `running`, not `on`: the executor above is `on`, and the two shadowed each
  // other into a type error that pointed at the wrong line entirely.
  const running = windows.filter((w) => covers(w, now));
  if (running.length === 0) return found;

  const items = await on
    .select()
    .from(shopPriceWindowItems)
    .where(
      and(
        inArray(
          shopPriceWindowItems.windowId,
          running.map((w) => w.id),
        ),
        inArray(shopPriceWindowItems.variantId, variantIds),
        eq(shopPriceWindowItems.currency, currency.toUpperCase()),
      ),
    );

  const nameOf = new Map(running.map((w) => [w.id, w.name]));
  for (const item of items) {
    const already = found.get(item.variantId);
    if (already && already.priceCents <= item.priceCents) continue;
    found.set(item.variantId, {
      priceCents: item.priceCents,
      windowName: nameOf.get(item.windowId) ?? "",
    });
  }
  return found;
}
