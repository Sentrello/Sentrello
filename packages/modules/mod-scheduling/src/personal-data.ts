import { and, db, eq, sql } from "@sentrello/db";
import type {
  EraseOutcome,
  ModuleContext,
  PersonalRecord,
} from "@sentrello/module-sdk";
import { bookings } from "./schema";

/**
 * What booking holds about a person.
 *
 * More than most modules realise they do. A booking carries a name, an email, a
 * phone number, a street address and a postcode — typed by the person
 * themselves on a public page, which is the least controlled way personal data
 * ever arrives — plus free-text answers to whatever the business chose to ask,
 * and a notes field somebody may have written anything into.
 *
 * The answers are the part worth naming. A business asking "is there anything
 * we should know before your appointment" on a public booking form is
 * collecting whatever the person types, and people type medical details into
 * that box. It is exported like everything else and erased like everything
 * else, and it is why a booking cannot be treated as just a diary entry.
 */
export function registerSchedulingPersonalData(ctx: ModuleContext) {
  const find = async (orgId: string, email?: string, phone?: string) => {
    if (!email && !phone) return [];
    return db
      .select()
      .from(bookings)
      .where(
        and(
          eq(bookings.organizationId, orgId),
          email
            ? sql`lower(${bookings.customerEmail}) = lower(${email})`
            : eq(bookings.customerPhone, phone as string),
        ),
      );
  };

  ctx.registerPersonalData({
    id: "scheduling",
    label: "Bookings",
    retention:
      "For as long as the booking history is kept. A past booking can be erased on request; what stays is that the slot was taken, with nobody named.",

    export: async (orgId, subject) => {
      const rows = await find(orgId, subject.email, subject.phone);
      return rows.map(
        (b): PersonalRecord => ({
          kind: "Booking",
          reference: new Date(b.startsAt).toISOString().slice(0, 10),
          data: {
            startsAt: b.startsAt,
            endsAt: b.endsAt,
            status: b.status,
            customerName: b.customerName,
            customerEmail: b.customerEmail,
            customerPhone: b.customerPhone,
            customerAddress: b.customerAddress,
            customerPostcode: b.customerPostcode,
            notes: b.notes,
            // Whatever the business chose to ask on a public form, and whatever
            // the person chose to answer.
            answers: b.answers,
          },
        }),
      );
    },

    erase: async (orgId, subject): Promise<EraseOutcome> => {
      const rows = await find(orgId, subject.email, subject.phone);
      if (!rows.length) return { removed: [], kept: [] };

      /**
       * Emptied, not deleted, and the reason is practical rather than legal.
       *
       * A business looking at last March wants to know the slot was taken —
       * otherwise the day looks free and the figures for the month change. What
       * it does not need is who took it. So the booking survives with nobody in
       * it, which is the same choice the shop makes about an order.
       */
      for (const b of rows) {
        await db
          .update(bookings)
          .set({
            customerName: "Erased on request",
            customerEmail: null,
            customerPhone: null,
            customerAddress: null,
            customerPostcode: null,
            notes: null,
            answers: {},
            contactId: null,
            manageToken: null,
          })
          .where(eq(bookings.id, b.id));
      }

      return {
        removed: [
          `name, email, phone and address from ${rows.length} booking${rows.length === 1 ? "" : "s"}`,
          "anything they typed into the booking form",
          "the link that let them manage the booking",
        ],
        kept: [
          {
            what: "That the slot was taken, and when",
            why: "so last month's diary and figures do not change; nobody is named on it",
          },
        ],
      };
    },
  });
}
