import { and, db, eq, schema } from "@sentrello/db";
import { contactHasEmail } from "@sentrello/db/crm";
import type {
  EraseOutcome,
  ModuleContext,
  PersonalRecord,
} from "@sentrello/module-sdk";
import { cardsOnFile } from "./schema";

/**
 * What subscriptions holds about a person, which is the most sensitive thing
 * any module here holds.
 *
 * A card on file. Not the number — that is vaulted at the processor and never
 * touches this database — but the processor's id that can charge it, the brand, the
 * last four digits, the expiry, and a timestamp saying when that person agreed
 * to it. Read together, that is "this named person authorised us to take money
 * from this card, and here is the handle that does it".
 *
 * **None of it was registered.** Export across every installed module returned
 * nothing from here, and erasure left the handle and the consent behind. A
 * business that told somebody "we have deleted everything we hold about you"
 * was still able to charge their card afterwards. Found 2026-09-28.
 *
 * The subscription itself is a `recurring_profiles` row, which is Core's
 * table and covered by Core's own source. This is the half that is ours.
 */
export function registerSubscriptionsPersonalData(ctx: ModuleContext) {
  /**
   * The contact this person is, if the business has one for them.
   *
   * A card is keyed to a contact rather than to an address, so the lookup goes
   * through the CRM the same way the account page's does.
   */
  const contactsFor = async (orgId: string, email?: string) => {
    if (!email) return [];
    const rows = await db
      .select({ id: schema.contacts.id })
      .from(schema.contacts)
      .where(
        and(
          eq(schema.contacts.organizationId, orgId),
          // Any case, and the extra addresses: the same test the CRM's own
          // export uses, so the two cannot disagree about who this is.
          contactHasEmail(email.trim()),
        ),
      );
    return rows.map((row) => row.id);
  };

  const cardsFor = async (orgId: string, email?: string) => {
    const ids = await contactsFor(orgId, email);
    if (ids.length === 0) return [];
    const found = await Promise.all(
      ids.map((contactId) =>
        db
          .select()
          .from(cardsOnFile)
          .where(
            and(
              eq(cardsOnFile.organizationId, orgId),
              eq(cardsOnFile.contactId, contactId),
            ),
          ),
      ),
    );
    return found.flat();
  };

  ctx.registerPersonalData({
    id: "subscriptions",
    label: "Cards saved for subscriptions",
    retention:
      "For as long as the card is saved. Removing it here removes the only handle this business has for charging it; the processor keeps its own record under its own terms.",

    export: async (orgId, subject) => {
      const cards = await cardsFor(orgId, subject.email);
      return cards.map(
        (card): PersonalRecord => ({
          kind: "Card saved for future payments",
          reference: `${card.brand ?? "card"} ending ${card.last4 ?? "????"}`,
          data: {
            provider: card.provider,
            mode: card.mode,
            brand: card.brand,
            last4: card.last4,
            expires:
              card.expMonth && card.expYear
                ? `${String(card.expMonth).padStart(2, "0")}/${card.expYear}`
                : null,
            // When they agreed to it, which is the part a business has to be
            // able to show if the authorisation is ever questioned.
            consentedAt: card.consentedAt,
            savedAt: card.createdAt,
          },
        }),
      );
    },

    erase: async (orgId, subject): Promise<EraseOutcome> => {
      const cards = await cardsFor(orgId, subject.email);
      if (cards.length === 0) return { removed: [], kept: [] };

      /*
       * Deleted outright, unlike a booking or an order.
       *
       * Those are emptied because the business needs the shape of them — the
       * slot was taken, the sale happened. A saved card has no such shape:
       * what it is *for* is charging somebody, so a card kept with the person
       * removed from it is a card that can still be charged and no longer
       * says whose it is. There is nothing to keep.
       */
      for (const card of cards) {
        await db.delete(cardsOnFile).where(eq(cardsOnFile.id, card.id));
      }

      return {
        removed: [
          `${cards.length} saved card${cards.length === 1 ? "" : "s"}, with the handle that could charge ${cards.length === 1 ? "it" : "them"}`,
          "the record of when they agreed to it",
        ],
        /*
         * Said out loud, because it is the thing a business will be asked
         * about and cannot do anything about from here. Deleting our row
         * stops us charging the card; it does not reach into the processor's
         * own vault, which is governed by that processor's terms and its own
         * retention.
         */
        kept: [
          {
            what: "Whatever the payment processor holds under its own terms",
            why: "the card itself was never in this database — it lives at the processor, and removing it there is done in their dashboard",
          },
        ],
      };
    },
  });
}
