import { and, db, eq, isNull, or, sql } from "@sentrello/db";
import { dayIn, dayOf } from "@sentrello/db/day";
import { timezoneFor } from "@sentrello/db/timezone";
import { privateLinks, services } from "./schema";

/**
 * Booking something the public page does not offer.
 *
 * A service marked internal does not appear on the booking page, and then one
 * customer has to be able to book it anyway. Publishing it to everybody for an
 * afternoon is how the wrong people book the thing that was not for them.
 *
 * The whole credential is in the URL, so it is long and random rather than
 * guessable — the same shape as the link a customer gets for managing their
 * own booking.
 */

export function newLinkToken(): string {
  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

export interface ResolvedLink {
  linkId: string;
  serviceId: string;
}

/**
 * What a token opens, without spending a use.
 *
 * For drawing the page: somebody looking at the times has not booked anything
 * yet, and a link that burned a use on being read would be spent by the
 * customer deciding not to come.
 */
export async function resolveLink(token: string): Promise<ResolvedLink | null> {
  if (!token) return null;
  const [row] = await db
    .select({
      id: privateLinks.id,
      serviceId: privateLinks.serviceId,
      // Needed only to ask which day it is where the business is.
      organizationId: privateLinks.organizationId,
      expiresAt: privateLinks.expiresAt,
      maxUses: privateLinks.maxUses,
      usedCount: privateLinks.usedCount,
    })
    .from(privateLinks)
    .innerJoin(services, eq(services.id, privateLinks.serviceId))
    .where(and(eq(privateLinks.token, token), eq(services.active, true)))
    .limit(1);
  if (!row) return null;

  /**
   * A dated link ignores the count.
   *
   * Both rules at once is behaviour nobody can predict — "ten uses or the
   * fifteenth, whichever" is a sentence somebody has to read twice and will
   * still get wrong. The reference makes the same choice.
   */
  /*
   * "Until the 15th" means through the 15th, where the business is.
   *
   * The field is a `type="date"` control labelled "Until", so what is stored is a
   * day at midnight UTC. Compared with the clock, the link died at the first
   * second of the day somebody chose — the whole of it gone, and from the evening
   * before in New York. Somebody sends a client a private booking link "until
   * Friday" and it stops working on Thursday evening.
   *
   * Days against days, in the timezone on the organization, the same way the shop
   * reads a sale window and the links module reads a test window.
   */
  if (row.expiresAt) {
    const today = dayIn(new Date(), await timezoneFor(row.organizationId));
    return dayOf(row.expiresAt).getTime() >= today.getTime()
      ? { linkId: row.id, serviceId: row.serviceId }
      : null;
  }
  if (row.maxUses !== null && row.usedCount >= row.maxUses) return null;
  return { linkId: row.id, serviceId: row.serviceId };
}

/**
 * Spending a use, and finding out whether there was one.
 *
 * The check and the increment are the same statement. Two people opening the
 * last use of a link at once is the ordinary case for a link sent to a family
 * — read-then-write would let both through, and the second would book against
 * a link that was already finished.
 *
 * A dated link is not counted, so it returns true while the date holds.
 */
export async function spendUse(linkId: string): Promise<boolean> {
  const updated = await db
    .update(privateLinks)
    .set({ usedCount: sql`${privateLinks.usedCount} + 1` })
    .where(
      and(
        eq(privateLinks.id, linkId),
        or(
          isNull(privateLinks.maxUses),
          sql`${privateLinks.usedCount} < ${privateLinks.maxUses}`,
        ),
      ),
    )
    .returning({ id: privateLinks.id });
  return updated.length > 0;
}
