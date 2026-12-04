import { and, db, eq, isNull, schema } from "@sentrello/db";
import { contactHasEmail } from "@sentrello/db/crm";
import type {
  EraseOutcome,
  ModuleContext,
  PersonalRecord,
} from "@sentrello/module-sdk";
import { documents } from "./schema";

/**
 * What the file store holds about a person, and why almost none of it can be
 * deleted on request.
 *
 * A document filed against a contact is a contract, an insurance certificate,
 * a signed quote, a passport scan somebody sent to prove an address. It was
 * registered nowhere: an export "across every installed module at once"
 * returned nothing from here, so a business answering a subject access request
 * handed over everything except the file with that person's name on it. Found
 * 2026-09-28.
 *
 * **Export lists them; erasure does not delete them.** That is the honest
 * answer rather than a cautious one. Which of a business's files may be
 * destroyed is a question about the business's own obligations — a contract it
 * must keep for six years, a certificate a regulator asks for — and it is not
 * ours to answer on their behalf by emptying a folder. What erasure does do is
 * unpick the link to the person, so the store stops being searchable by them,
 * and it says plainly in the record which files are left for somebody to look
 * at.
 */
export function registerDocumentsPersonalData(ctx: ModuleContext) {
  const filedAgainst = async (orgId: string, email?: string) => {
    if (!email) return [];
    const contacts = await db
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
    if (contacts.length === 0) return [];

    const found = await Promise.all(
      contacts.map((contact) =>
        db
          .select()
          .from(documents)
          .where(
            and(
              eq(documents.organizationId, orgId),
              eq(documents.contactId, contact.id),
              // Already in the trash is already on its way out, and listing
              // it would promise the business a file it cannot open.
              isNull(documents.deletedAt),
            ),
          ),
      ),
    );
    return found.flat();
  };

  ctx.registerPersonalData({
    id: "documents",
    label: "Files filed against them",
    retention:
      "For as long as the business keeps the file. A document filed against somebody is often one the business is required to hold, so erasure removes the link to the person rather than the file itself, and names what is left.",

    export: async (orgId, subject) => {
      const filed = await filedAgainst(orgId, subject.email);
      return filed.map(
        (doc): PersonalRecord => ({
          kind: "File",
          reference: doc.name,
          data: {
            name: doc.name,
            category: doc.category,
            uploadedAt: doc.uploadedAt,
            expiresOn: doc.expiresOn,
            sizeBytes: doc.sizeBytes,
            mimeType: doc.mimeType,
            notes: doc.notes,
            /*
             * The contents are not in here, on purpose. An export is a JSON
             * document a business emails; a hundred megabytes of scans
             * inlined into it is a file nobody can send and a copy of every
             * sensitive document leaving the instance in one attachment. The
             * list is what lets somebody find and hand over the ones that
             * should go.
             */
          },
        }),
      );
    },

    erase: async (orgId, subject): Promise<EraseOutcome> => {
      const filed = await filedAgainst(orgId, subject.email);
      if (filed.length === 0) return { removed: [], kept: [] };

      for (const doc of filed) {
        await db
          .update(documents)
          .set({ contactId: null })
          .where(eq(documents.id, doc.id));
      }

      return {
        removed: [
          `the link between this person and ${filed.length} file${filed.length === 1 ? "" : "s"}`,
        ],
        kept: [
          {
            what: `${filed.length} file${filed.length === 1 ? "" : "s"}: ${filed
              .slice(0, 10)
              .map((doc) => doc.name)
              .join(
                ", ",
              )}${filed.length > 10 ? `, and ${filed.length - 10} more` : ""}`,
            why: "a file filed against somebody is often one the business is required to hold — a contract, a certificate, a signed quote. Which of these may be destroyed is the business's own decision, so they are named here rather than deleted on its behalf.",
          },
        ],
      };
    },
  });
}
