import {
  and,
  asc,
  db,
  desc,
  eq,
  gte,
  inArray,
  isNotNull,
  isNull,
  ne,
  schema,
} from "@sentrello/db";
import { configuredBaseUrl } from "@sentrello/db/base-url";
import { contactHasEmail } from "@sentrello/db/crm";
import { ensurePortalToken } from "@sentrello/db/portal";
import type { ModuleContext, SummaryFigure } from "@sentrello/module-sdk";
import { bookings } from "./schema";

/**
 * The CRM contact a booking's email belongs to — reused by email so the
 * same customer booking twice, or already a shop buyer or a subscriber,
 * stays one contact rather than becoming a second. Moved here, out of
 * `index.ts`, so both the live booking flow and the backfill below call
 * exactly the same matching and minting.
 *
 * Every contact this touches leaves with a portal token, minted here if it
 * had none: the token that already opens `/account/:token` is what lets a
 * booking show up there, whichever module first needed one for this person.
 *
 * Matched with the platform's own condition rather than `=` on the primary
 * column. A contact carries one address on the record and a list beside it,
 * and the list is where a work address — and the address somebody was merged
 * in under — ends up. Asking the primary alone made a customer who booked
 * from their second address a second contact, and made a merge quietly
 * disconnect a year of appointments from the person who kept them. Case is
 * folded on both sides, because nothing lowercases what somebody types into a
 * public booking form and nothing lowercases what an operator typed into the
 * contact record either.
 */
/**
 * Whether this call made the contact or found one already there.
 *
 * It decides whether the booking may be shown an account link. A booking is made
 * by typing a name and an email address and nothing proves the typist owns either
 * — so an address that already belongs to a customer must never hand their portal
 * token to whoever typed it. A contact this call created has no history to
 * disclose, which is what makes the link safe in that case and only that case.
 */
export interface UpsertedContact {
  id: string;
  created: boolean;
}

export async function upsertContact(
  orgId: string,
  name: string,
  email: string,
  phone?: string,
): Promise<UpsertedContact> {
  const [existing] = await db
    .select()
    .from(schema.contacts)
    .where(
      and(eq(schema.contacts.organizationId, orgId), contactHasEmail(email)),
    )
    .limit(1);
  if (existing) {
    await ensurePortalToken(existing);
    return { id: existing.id, created: false };
  }

  const [created] = await db
    .insert(schema.contacts)
    .values({
      organizationId: orgId,
      name,
      email,
      phone: phone ?? null,
      kind: "customer",
    })
    .returning();
  if (!created) throw new Error("contact insert returned no row");
  await ensurePortalToken(created);
  return { id: created.id, created: true };
}

/**
 * The one account page across every module, for a contact who already has a
 * token — never minted here. `upsertContact` mints one for every contact it
 * touches, so a booking that has reached the point of carrying a
 * `contactId` already has one; a contact with none yet gets no link rather
 * than a broken one.
 */
export async function accountUrlFor(
  organizationId: string,
  contactId: string | null,
): Promise<string | null> {
  if (!contactId) return null;
  const base = configuredBaseUrl();
  if (!base) return null;
  const [contact] = await db
    .select({ portalToken: schema.contacts.portalToken })
    .from(schema.contacts)
    .where(
      and(
        eq(schema.contacts.id, contactId),
        eq(schema.contacts.organizationId, organizationId),
      ),
    )
    .limit(1);
  return contact?.portalToken
    ? `${base.replace(/\/$/, "")}/account/${contact.portalToken}`
    : null;
}

/**
 * Booking's contribution to a customer's one account page: past and
 * upcoming appointments, with an `href` onto the same private manage link
 * `/booking/manage/:token` a confirmation email already points at — the
 * soonest upcoming booking's, or the most recent one's when nothing is
 * upcoming.
 */
export function registerBookingAccountSection(ctx: ModuleContext): void {
  ctx.registerAccountSection({
    id: "booking",
    label: "Booking",
    icon: "calendar",
    hasAny: async (organizationId, contactId) => {
      const [row] = await db
        .select({ id: bookings.id })
        .from(bookings)
        .where(
          and(
            eq(bookings.organizationId, organizationId),
            eq(bookings.contactId, contactId),
          ),
        )
        .limit(1);
      return !!row;
    },
    load: async (organizationId, contactId) => {
      const rows = await db
        .select({ startsAt: bookings.startsAt, status: bookings.status })
        .from(bookings)
        .where(
          and(
            eq(bookings.organizationId, organizationId),
            eq(bookings.contactId, contactId),
          ),
        );

      const now = Date.now();
      const upcoming = rows.filter(
        (r) =>
          r.startsAt.getTime() > now &&
          r.status !== "cancelled" &&
          r.status !== "completed" &&
          r.status !== "no_show",
      ).length;
      const figures: SummaryFigure[] = [
        { label: "Upcoming", value: upcoming, kind: "count" },
        { label: "Past", value: rows.length - upcoming, kind: "count" },
      ];
      return figures;
    },
    href: async (organizationId, contactId) => {
      const base = configuredBaseUrl();
      if (!base) return null;

      const where = and(
        eq(bookings.organizationId, organizationId),
        eq(bookings.contactId, contactId),
        isNotNull(bookings.manageToken),
      );

      const [next] = await db
        .select({ manageToken: bookings.manageToken })
        .from(bookings)
        .where(
          and(
            where,
            gte(bookings.startsAt, new Date()),
            ne(bookings.status, "cancelled"),
          ),
        )
        .orderBy(asc(bookings.startsAt))
        .limit(1);
      if (next?.manageToken) {
        return `${base.replace(/\/$/, "")}/booking/manage/${next.manageToken}`;
      }

      const [latest] = await db
        .select({ manageToken: bookings.manageToken })
        .from(bookings)
        .where(where)
        .orderBy(desc(bookings.startsAt))
        .limit(1);
      return latest?.manageToken
        ? `${base.replace(/\/$/, "")}/booking/manage/${latest.manageToken}`
        : null;
    },
  });
}

/**
 * Existing bookings brought up to date once: `upsertContact` has always run
 * for every booking made with an email, but only from the moment that code
 * shipped, and never minted a portal token because there was nowhere for one
 * to lead yet. A business with a year of appointments should not need a
 * customer to book again before that history shows up on their account page.
 *
 * Idempotent: after the first pass both queries below match nothing, which
 * is what lets this run at every boot rather than as a one-off script.
 */
export async function backfillBookingAccountLinks(): Promise<{
  linked: number;
  tokened: number;
}> {
  const orphans = await db
    .select()
    .from(bookings)
    .where(and(isNull(bookings.contactId), isNotNull(bookings.customerEmail)));

  let linked = 0;
  for (const booking of orphans) {
    if (!booking.customerEmail) continue;
    const { id: contactId } = await upsertContact(
      booking.organizationId,
      booking.customerName,
      booking.customerEmail,
      booking.customerPhone ?? undefined,
    );
    await db
      .update(bookings)
      .set({ contactId })
      .where(eq(bookings.id, booking.id));
    linked++;
  }

  const already = await db
    .selectDistinct({ contactId: bookings.contactId })
    .from(bookings)
    .where(isNotNull(bookings.contactId));
  const contactIds = already
    .map((r) => r.contactId)
    .filter((id): id is string => !!id);
  if (contactIds.length === 0) return { linked, tokened: 0 };

  const untokened = await db
    .select()
    .from(schema.contacts)
    .where(
      and(
        inArray(schema.contacts.id, contactIds),
        isNull(schema.contacts.portalToken),
      ),
    );
  for (const contact of untokened) {
    await ensurePortalToken(contact);
  }
  return { linked, tokened: untokened.length };
}
