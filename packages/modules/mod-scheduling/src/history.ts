import { asc, db, eq } from "@sentrello/db";
import type { ModuleContext, RetentionPolicy } from "@sentrello/module-sdk";
import { bookingEvents } from "./schema";

/**
 * What has happened to a booking, kept apart from what it says now.
 *
 * The question a business asks about an appointment that went wrong is never
 * "what does it say" — it is "who moved it, and when did they tell us". The
 * booking row cannot answer that: it is overwritten every time somebody
 * changes their mind.
 */

export type BookingAction =
  | "booked"
  | "rescheduled"
  | "cancelled"
  | "status"
  | "assigned"
  | "reminded"
  | "invoiced";

/**
 * Recording one thing that happened.
 *
 * Never allowed to throw. A history that can fail an appointment is a worse
 * trade than a gap in the history: the customer is standing there either way,
 * and the booking is the thing that matters. A write that fails is logged and
 * the booking carries on.
 */
export async function record(
  organizationId: string,
  bookingId: string,
  action: BookingAction,
  actor: string,
  detail?: Record<string, unknown>,
): Promise<void> {
  try {
    // A savepoint inside a caller's transaction: a failed insert would
    // otherwise abort that transaction behind the catch below, and the
    // booking it describes would roll back at COMMIT without a word.
    await db.transaction((tx) =>
      tx.insert(bookingEvents).values({
        organizationId,
        bookingId,
        action,
        // Never blank: "somebody" is not an answer, and an empty column reads
        // as a bug rather than as the system having done it.
        actor: actor.trim() || "system",
        detail: detail ?? null,
      }),
    );
  } catch (err) {
    console.error(`[booking] history not recorded for ${bookingId}`, err);
  }
}

/** Everything that happened to one booking, oldest first. */
export async function historyFor(
  organizationId: string,
  bookingId: string,
): Promise<(typeof bookingEvents.$inferSelect)[]> {
  return db
    .select()
    .from(bookingEvents)
    .where(eq(bookingEvents.bookingId, bookingId))
    .orderBy(asc(bookingEvents.at));
}

/**
 * How long the history is kept, and what is left of it afterwards.
 *
 * Six rows per booking, and a business taking twenty appointments a day writes
 * forty thousand a year that nothing had ever removed. The bookings themselves
 * are not here and never will be: a booking is an appointment somebody may
 * still attend, and past that it is what the business was paid for.
 *
 * Two horizons, because there are two questions. "Who moved this, and what did
 * it say before" is asked within weeks and wants the detail. "Has this customer
 * cancelled on us before" is asked years later and wants the action, the actor
 * and the date — a hundred bytes that stay true.
 *
 * `at` is never null: an event is written about something that has already
 * happened, so every row is eligible once it is old enough.
 */
export const BOOKING_HISTORY: RetentionPolicy<typeof bookingEvents> = {
  id: "scheduling-booking-events",
  label: "Booking history",
  table: bookingEvents,
  clock: bookingEvents.at,
  payloads: [bookingEvents.detail],
  window: () => ({ emptyAfterDays: 365, removeAfterDays: 1095 }),
};

export function registerSchedulingRetention(ctx: ModuleContext) {
  ctx.registerRetention?.(BOOKING_HISTORY);
}
