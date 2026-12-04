import {
  activeOrganizationId,
  mayAccess,
  requirePermission,
  requireSession,
} from "@sentrello/auth/hono";
import { and, db, desc, eq, inArray, schema, sql } from "@sentrello/db";
import type { ModuleContext } from "@sentrello/module-sdk";
import type { ProOnly } from "./helpers";
import { contactMailbox } from "./mailbox";

export function registerCrm(ctx: ModuleContext, proOnly: ProOnly) {
  // --- deal pipeline (kanban) ---

  /**
   * 360° timeline for a contact: activities, quotes, invoices, payments, deals
   * and correspondence, merged into one reverse-chronological stream.
   */
  ctx.app.get(
    "/api/contacts/:id/timeline",
    requireSession(),
    requirePermission({ crm: ["read"] }),
    proOnly,
    async (c) => {
      const orgId = activeOrganizationId(c.get("session"));
      const contactId = c.req.param("id");

      const [contact] = await db
        .select({ id: schema.contacts.id })
        .from(schema.contacts)
        .where(
          and(
            eq(schema.contacts.id, contactId),
            eq(schema.contacts.organizationId, orgId),
          ),
        )
        .limit(1);
      if (!contact) return c.json({ error: "not found" }, 404);

      /*
       * What a customer was quoted, billed and paid is the invoicing screen's
       * to show, and that screen is behind `invoicing: read`. This route is
       * behind `crm: read`, so without the question a salesperson refused the
       * invoice list read every figure on it by opening the contact. Asked
       * once; the money lines are left out rather than the route refused, so
       * the rest of the stream is still theirs.
       */
      const mayBill = await mayAccess(c.req.raw.headers, {
        invoicing: ["read"],
      });

      const [activities, quotes, invoices, deals, mailbox] = await Promise.all([
        db
          .select()
          .from(schema.activities)
          .where(
            and(
              eq(schema.activities.organizationId, orgId),
              eq(schema.activities.contactId, contactId),
            ),
          )
          .orderBy(desc(schema.activities.occurredAt)),
        /*
         * What they were quoted, which is where most of these stories start.
         *
         * Absent until 2026-09-28, while two marketing surfaces promised "every
         * quote, invoice, payment and conversation" — so the one line that
         * explains why an invoice exists was the line missing from the stream.
         * A declined quote matters as much as an accepted one: it is the record
         * of a price somebody said no to.
         */
        mayBill
          ? db
              .select({
                id: schema.quotes.id,
                number: schema.quotes.number,
                status: schema.quotes.status,
                issueDate: schema.quotes.issueDate,
                totalCents: schema.quotes.totalCents,
              })
              .from(schema.quotes)
              .where(
                and(
                  eq(schema.quotes.organizationId, orgId),
                  eq(schema.quotes.contactId, contactId),
                ),
              )
          : [],
        mayBill
          ? db
              .select()
              .from(schema.invoices)
              .where(
                and(
                  eq(schema.invoices.organizationId, orgId),
                  eq(schema.invoices.contactId, contactId),
                ),
              )
          : [],
        /*
         * What is being sold to this person, in one statement.
         *
         * `@>` against the deal's own `contact_ids`, so thirteen deals cost the
         * same query as one. Looking the contact's deals up and then reading
         * each is the shape that is fine on a demo database and times a real
         * page out, and the containment operator is index-backed when the
         * volume ever asks for one.
         */
        db
          .select({
            id: schema.deals.id,
            name: schema.deals.name,
            stage: schema.deals.stage,
            amountCents: schema.deals.amountCents,
            createdAt: schema.deals.createdAt,
            decidedAt: schema.deals.decidedAt,
          })
          .from(schema.deals)
          .where(
            and(
              eq(schema.deals.organizationId, orgId),
              sql`${schema.deals.contactIds} @> ${JSON.stringify([contactId])}::jsonb`,
            ),
          ),
        /*
         * The mail and the meetings, if anybody has connected a mailbox.
         *
         * Read through the same helper the mailbox screen uses, so the rule
         * about whose correspondence a colleague may read is applied in one
         * place rather than in two that can drift. A subject its owner chose
         * not to share comes back null here exactly as it does there.
         */
        contactMailbox(orgId, contactId, c.get("session").user.id),
      ]);

      /*
       * This contact's payments, asked for by invoice.
       *
       * It used to read every payment the business has ever taken and throw
       * away all but a handful in memory — correct, and a table scan that grows
       * with the business rather than with the contact.
       */
      const payments = invoices.length
        ? await db
            .select()
            .from(schema.payments)
            .where(
              and(
                eq(schema.payments.organizationId, orgId),
                inArray(
                  schema.payments.invoiceId,
                  invoices.map((i) => i.id),
                ),
              ),
            )
        : [];

      const timeline = [
        ...activities.map((a) => ({
          kind: "activity" as const,
          at: a.occurredAt,
          id: a.id,
          summary: a.type,
          detail: a.body,
        })),
        /**
         * The deal, on the timeline of everybody on it.
         *
         * **Two lines at most: opened, and decided.** Not one per stage move.
         * "Where has it got to" is answered by the stage the opened line
         * carries, and a deal that walked through five columns would push a
         * week of notes and calls off the screen with its own bookkeeping —
         * which is the opposite of what somebody opened the contact to read.
         * `decidedAt` earns the second line because it is the outcome, and
         * because the schema already holds it apart from every other edit for
         * that reason. It is null while the deal is open, so an open deal is
         * one line.
         *
         * **Every contact on it, not a chosen one.** A deal with three people
         * on it is the same deal to all three, and the model deliberately has
         * no primary among them to prefer.
         *
         * **Retrospectively.** Somebody added in week six sees the deal from
         * its opening: `contact_ids` records who is on the deal, not when they
         * joined, and a timeline that opens with "won" and never says the deal
         * was opened reads as a fault rather than as a rule.
         *
         * Nothing here is read from the change feed. It is the automation
         * dispatcher's, it is emptied by an erasure, and a history with holes
         * in it where somebody exercised a right is worse than one that keeps
         * to what the record itself can still say.
         */
        ...deals.flatMap((deal) => {
          const opened = {
            kind: "deal" as const,
            at: deal.createdAt,
            id: deal.id,
            event: "opened" as const,
            summary: deal.name,
            detail: deal.stage,
            // The figure the board shows, in integer cents. `crm: read` is the
            // grant behind both, so this discloses nothing the deal does not.
            amountCents: deal.amountCents,
          };
          return deal.decidedAt
            ? [
                opened,
                { ...opened, at: deal.decidedAt, event: "closed" as const },
              ]
            : [opened];
        }),
        ...quotes.map((q) => ({
          kind: "quote" as const,
          at: q.issueDate,
          id: q.id,
          summary: q.number,
          // The word the business would use for where it got to, so a declined
          // quote does not read like one still waiting for an answer.
          detail: q.status,
          amountCents: q.totalCents,
        })),
        ...invoices.map((i) => ({
          kind: "invoice" as const,
          at: i.issueDate,
          id: i.id,
          summary: i.number,
          amountCents: i.totalCents,
        })),
        ...payments.map((p) => ({
          kind: "payment" as const,
          at: p.receivedAt,
          id: p.id,
          summary: p.method,
          amountCents: p.amountCents,
        })),
        ...mailbox.map((entry) => ({
          kind:
            entry.kind === "meeting"
              ? ("meeting" as const)
              : ("email" as const),
          at: entry.at,
          id: entry.id,
          summary: entry.subject,
          // What a colleague is told when the owner of the mailbox shares the
          // fact and not the words. Saying so beats a blank line, which reads
          // as a bug rather than as somebody's decision.
          detail: entry.withheld
            ? `${entry.by ?? "A colleague"} exchanged this; the subject is not shared`
            : null,
        })),
      ].sort((a, b) => b.at.getTime() - a.at.getTime());

      return c.json({ timeline });
    },
  );

  /*
   * Segments used to be here: `/api/segments/:tagId/contacts`, a tag's
   * contacts.
   *
   * The contacts list already answers that through `/api/contacts?tagId=`,
   * with the searching, paging and sorting this route never had, and the
   * filter is on the screen. Nothing had ever called this one. Removed
   * 2026-09-05.
   */
}
