import { and, db, eq, inArray, schema } from "@sentrello/db";
import { contactHasEmail } from "@sentrello/db/crm";
import type {
  EraseOutcome,
  ModuleContext,
  PersonalRecord,
} from "@sentrello/module-sdk";
import { keywords, projects, usage } from "./schema";

/**
 * What the SEO module holds about a person, and — the part that matters — who
 * else has seen it.
 *
 * Most of what this module stores is about a *domain*, which is not a person.
 * It becomes personal data by association: an agency runs SEO for a named
 * client, the project carries that client's contact record, and the work is
 * then a record of what this business does for that person.
 *
 * **The disclosure is the important half.** Article 15(1)(c) entitles somebody
 * to know the recipients of their data, not only what is held. This module is
 * the one place in the platform where data once left the customer's own server:
 * the SEO Cloud, a hosted service since withdrawn, was sent the keywords and
 * domains, and for that traffic Sentrello was a processor rather than a vendor
 * who never sees anything.
 *
 * Nothing new goes there. The rows that record what did are still disclosed,
 * because an export that quietly omitted them would be the platform telling
 * somebody a comfortable thing that is untrue.
 */
export function registerSeoPersonalData(ctx: ModuleContext) {
  const projectsFor = async (orgId: string, email?: string, id?: string) => {
    if (!email && !id) return [];
    const contacts = await db
      .select({ id: schema.contacts.id })
      .from(schema.contacts)
      .where(
        and(
          eq(schema.contacts.organizationId, orgId),
          /*
           * Every address the person has, not the one on the front of the
           * record. A subject access request arrives as an address, and an
           * agency client with a work address and a personal one — or one
           * whose duplicate was merged away, which moves their old primary
           * into the list beside the new one — was told the business held
           * nothing about them. That is a wrong answer to a question with a
           * statutory deadline attached.
           */
          id ? eq(schema.contacts.id, id) : contactHasEmail(email as string),
        ),
      );
    if (!contacts.length) return [];
    return db
      .select()
      .from(projects)
      .where(
        and(
          eq(projects.organizationId, orgId),
          inArray(
            projects.contactId,
            contacts.map((c) => c.id),
          ),
        ),
      );
  };

  ctx.registerPersonalData({
    id: "seo",
    label: "SEO work done for a client",
    retention:
      "For as long as the project exists. Where the SEO Cloud was used, the queries also went to Sentrello's service and are held there under its own terms.",

    export: async (orgId, subject) => {
      const mine = await projectsFor(orgId, subject.email, subject.id);
      if (!mine.length) return [];
      const ids = mine.map((p) => p.id);

      const tracked = await db
        .select()
        .from(keywords)
        .where(
          and(
            eq(keywords.organizationId, orgId),
            inArray(keywords.projectId, ids),
          ),
        );

      /**
       * Whether anything about this client left the building, and to whom.
       *
       * Counted per project rather than stated in general, because "we may use
       * a cloud service" is not a disclosure — the person is entitled to know
       * whether *their* data was sent, and this is the row that says so.
       */
      const sentToCloud = await db
        .select({
          projectId: usage.projectId,
          at: usage.at,
          op: usage.operation,
        })
        .from(usage)
        .where(
          and(
            eq(usage.organizationId, orgId),
            eq(usage.source, "cloud"),
            inArray(usage.projectId, ids),
          ),
        );

      const out: PersonalRecord[] = mine.map((p) => ({
        kind: "SEO project",
        reference: p.domain,
        data: {
          name: p.name,
          domain: p.domain,
          location: p.location,
          language: p.language,
          keywordsTracked: tracked.filter((k) => k.projectId === p.id).length,
        },
      }));

      if (sentToCloud.length) {
        out.push({
          kind: "Shared with Sentrello SEO Cloud",
          reference: `${sentToCloud.length} lookups`,
          data: {
            recipient:
              "Sentrello LLC, as a processor, for the SEO Cloud service",
            whatWasSent:
              "the domain and the keywords being researched — no contact details, no customer records",
            when: {
              first: sentToCloud[0]?.at,
              last: sentToCloud[sentToCloud.length - 1]?.at,
            },
            /*
             * Said plainly because it is the exception to what the rest of this
             * platform can claim, and somebody reading an export deserves to
             * see the exception rather than infer it.
             */
            note: "Every other part of this platform runs on this business's own server and sends nothing out. The SEO Cloud was the one place data left it, and only while a business chose that source instead of its own provider account. The service has been withdrawn and nothing is sent there now.",
          },
        });
      }

      return out;
    },

    erase: async (orgId, subject): Promise<EraseOutcome> => {
      const mine = await projectsFor(orgId, subject.email, subject.id);
      if (!mine.length) return { removed: [], kept: [] };

      /**
       * The link goes; the work stays.
       *
       * An agency's rankings history is its own record of its own work, and
       * deleting it would destroy something that is not the client's to erase.
       * What must go is the tie to a named person, which is what made any of it
       * personal data in the first place.
       */
      await db
        .update(projects)
        .set({ contactId: null })
        .where(
          and(
            eq(projects.organizationId, orgId),
            inArray(
              projects.id,
              mine.map((p) => p.id),
            ),
          ),
        );

      return {
        removed: [
          `the link between ${mine.length} SEO project${mine.length === 1 ? "" : "s"} and this person`,
        ],
        kept: [
          {
            what: "The projects, their keywords and their rankings history",
            why: "this is the agency's own record of work it did, and nobody is named on it now",
          },
          {
            what: "Lookups already sent to the Sentrello SEO Cloud, where that source was used",
            why: "they are held by Sentrello as a processor and are keyed to the domain rather than to a person; ask us to remove them if the domain itself identifies somebody",
          },
        ],
      };
    },
  });
}
