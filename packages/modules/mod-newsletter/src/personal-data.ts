import { and, db, eq, inArray, schema, sql } from "@sentrello/db";
import { consentHistory, describeConsent } from "@sentrello/db/consent";
import type {
  EraseOutcome,
  ModuleContext,
  PersonalRecord,
} from "@sentrello/module-sdk";
import {
  campaignClicks,
  campaignMessages,
  campaignViews,
  subscribers,
  subscriptions,
} from "./schema";

/**
 * What the newsletter holds about a person, and why this one can erase most of
 * it.
 *
 * Unlike an invoice, a mailing list entry is held on consent, and consent can
 * be withdrawn — that is the whole basis of it. So erasure here is not merely
 * permitted, it is the expected answer, and the module can honour it in full.
 *
 * The exception is the **suppression record**. Somebody who unsubscribed, or
 * whose address bounced, has to stay on a list of addresses this business will
 * not mail. Deleting that would make them mailable again the next time somebody
 * imports an old spreadsheet, which is the precise harm the unsubscribe was
 * meant to prevent — and it is the one thing that turns an honest business into
 * a spammer by accident.
 */
const findByEmail = async (orgId: string, email?: string) => {
  if (!email) return [];
  return db
    .select()
    .from(subscribers)
    .where(
      and(
        eq(subscribers.organizationId, orgId),
        sql`lower(${subscribers.email}) = lower(${email})`,
      ),
    );
};

/**
 * Everything held against one address, gathered rather than only answered.
 *
 * Split out so the platform-wide access-request screen and the subscriber's
 * own self-service export — see `privacy.ts` — call the same function. Two
 * implementations of "what do we hold about you" is how one of them quietly
 * stops matching the other.
 */
export async function subscriberDataFor(
  orgId: string,
  email?: string,
): Promise<PersonalRecord[]> {
  const people = await findByEmail(orgId, email);
  if (!people.length) return [];
  const ids = people.map((p) => p.id);

  const out: PersonalRecord[] = people.map((p) => ({
    kind: "Mailing list entry",
    reference: p.email,
    data: {
      email: p.email,
      name: p.name,
      status: p.status,
      attributes: p.attribs,
      createdAt: p.createdAt,
    },
  }));

  const subs = await db
    .select()
    .from(subscriptions)
    .where(
      and(
        eq(subscriptions.organizationId, orgId),
        inArray(subscriptions.subscriberId, ids),
      ),
    );
  for (const s of subs) {
    out.push({
      kind: "List subscription",
      reference: s.listId,
      // The status *is* the consent record — "confirmed" is somebody
      // clicking a link in an email we sent them — so it and its date are
      // the part that matters if the basis is ever questioned.
      data: { status: s.status, since: s.createdAt },
    });
  }

  const sent = await db
    .select()
    .from(campaignMessages)
    .where(
      and(
        eq(campaignMessages.organizationId, orgId),
        inArray(campaignMessages.subscriberId, ids),
      ),
    );
  for (const m of sent) {
    out.push({
      kind: "Email sent to them",
      reference: String(m.sentAt ?? ""),
      data: { status: m.status, campaignId: m.campaignId },
    });
  }

  /*
   * When they agreed, and how — not just that they are on a list.
   *
   * A subscription's status says somebody is subscribed. The question an
   * access request is really asking is how this business got their
   * address, and until 2026-09-09 nothing here could answer it.
   */
  const consents = (
    await Promise.all(
      ids.map((id) => consentHistory(orgId, { kind: "subscriber", id })),
    )
  ).flat();
  for (const row of consents) {
    out.push({
      kind: "Consent",
      reference: describeConsent(row),
      data: {
        granted: row.granted,
        how: row.source,
        evidence: row.evidence,
        recordedBy: row.actorName,
        at: row.at,
      },
    });
  }

  return out;
}

/**
 * Erasing the person, keeping only what the module needs to defend itself.
 *
 * Shared by the platform-wide erasure screen and the subscriber's own
 * self-service deletion — see `privacy.ts` — for the reason above: one
 * implementation of an operation nobody can undo.
 */
export async function eraseSubscriberRecord(
  orgId: string,
  email?: string,
): Promise<EraseOutcome> {
  const people = await findByEmail(orgId, email);
  if (!people.length) return { removed: [], kept: [] };
  const ids = people.map((p) => p.id);

  for (const table of [campaignClicks, campaignViews, campaignMessages]) {
    await db
      .delete(table)
      .where(
        and(eq(table.organizationId, orgId), inArray(table.subscriberId, ids)),
      );
  }
  await db
    .delete(subscriptions)
    .where(
      and(
        eq(subscriptions.organizationId, orgId),
        inArray(subscriptions.subscriberId, ids),
      ),
    );

  /**
   * The person goes; the fact that this address must not be mailed stays.
   *
   * Blanked rather than deleted, so the row cannot be matched to anybody
   * while still stopping the address being added back by the next import.
   * The address itself has to remain — a do-not-mail list that does not
   * hold the address cannot do its job.
   */
  await db
    .update(subscribers)
    .set({ name: null, attribs: {}, status: "blocklisted" })
    .where(
      and(eq(subscribers.organizationId, orgId), inArray(subscribers.id, ids)),
    );

  /**
   * The consent record loses the name and keeps the date.
   *
   * Deleting it outright would take with it the only proof the business
   * was ever allowed to write to this person, which is the evidence it
   * needs precisely when somebody complains that it was not. Keeping it
   * with their address attached is not defensible either.
   *
   * So the label is blanked. What remains is "consent was given on this
   * date and withdrawn on that one", against an id whose subscriber row no
   * longer names anybody — a dated fact rather than a record of a person.
   */
  await db
    .update(schema.consentRecords)
    .set({ subjectLabel: null })
    .where(
      and(
        eq(schema.consentRecords.organizationId, orgId),
        eq(schema.consentRecords.subjectKind, "subscriber"),
        inArray(schema.consentRecords.subjectId, ids),
      ),
    );

  return {
    removed: [
      "their name and any details held with it",
      "every list they were on",
      "the record of emails opened and links clicked",
      "their name from the record of what they agreed to",
    ],
    kept: [
      {
        what: "The address itself, marked never to be mailed",
        why: "so it is not added back by the next import — which is the harm unsubscribing exists to prevent",
      },
      {
        what: "The dates consent was given and withdrawn, with no name against them",
        why: "it is the only proof this business was allowed to write to you, and it is what answers a complaint that it was not",
      },
    ],
  };
}

export function registerNewsletterPersonalData(ctx: ModuleContext) {
  ctx.registerPersonalData({
    id: "newsletter",
    label: "Mailing list",
    retention:
      "Until they unsubscribe or ask to be removed. An address that unsubscribed is kept on a do-not-mail list so it is never added back.",
    export: (orgId, subject) => subscriberDataFor(orgId, subject.email),
    erase: (orgId, subject) => eraseSubscriberRecord(orgId, subject.email),
  });
}
