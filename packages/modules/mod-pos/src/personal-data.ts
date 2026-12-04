import { and, db, eq, sql } from "@sentrello/db";
import type {
  EraseOutcome,
  ModuleContext,
  PersonalRecord,
} from "@sentrello/module-sdk";
import { receiptIssues } from "./schema";

/**
 * The one personal thing a till holds: where a receipt was emailed.
 *
 * A counter sale is anonymous by design — no account, no name, nothing asked
 * for. The exception is somebody who wanted their receipt by email, and that
 * address sits in `receipt_issues.sent_to` against the sale it belonged to.
 *
 * Registered nowhere until 2026-09-28, so an export "across every installed
 * module at once" missed it and erasure left it behind. One column, and still
 * an address somebody gave a shop once and did not expect to be kept.
 */
export function registerPosPersonalData(ctx: ModuleContext) {
  const sentTo = async (orgId: string, email?: string) => {
    if (!email) return [];
    return db
      .select()
      .from(receiptIssues)
      .where(
        and(
          eq(receiptIssues.organizationId, orgId),
          // Folded, because nothing lowercases what somebody reads out at a
          // counter for a member of staff to type in.
          sql`lower(${receiptIssues.sentTo}) = lower(${email})`,
        ),
      );
  };

  ctx.registerPersonalData({
    id: "pos",
    label: "Receipts emailed to them",
    retention:
      "For as long as the sale's own record is kept. The address can be erased on request; that a receipt was issued stays, with nobody named.",

    export: async (orgId, subject) => {
      const issues = await sentTo(orgId, subject.email);
      return issues.map(
        (issue): PersonalRecord => ({
          kind: "Receipt sent by email",
          reference: new Date(issue.at).toISOString().slice(0, 10),
          data: {
            sentTo: issue.sentTo,
            at: issue.at,
            // A reprint says so on its face, and the number is the part that
            // makes a run of them legible.
            copyNumber: issue.copyNumber,
            channel: issue.channel,
          },
        }),
      );
    },

    erase: async (orgId, subject): Promise<EraseOutcome> => {
      const issues = await sentTo(orgId, subject.email);
      if (issues.length === 0) return { removed: [], kept: [] };

      /*
       * The address goes; the issue does not.
       *
       * A row here is the evidence that a receipt was handed over, and a
       * business reprinting one at the end of a shift is a pattern worth
       * being able to see. What it needs for that is that a copy was issued
       * and when, not who asked for it.
       */
      for (const issue of issues) {
        await db
          .update(receiptIssues)
          .set({ sentTo: null })
          .where(eq(receiptIssues.id, issue.id));
      }

      return {
        removed: [
          `the address ${issues.length} receipt${issues.length === 1 ? " was" : "s were"} emailed to`,
        ],
        kept: [
          {
            what: "That a receipt was issued, and when",
            why: "a till's record of what was handed over is what a reprint is checked against; nobody is named on it",
          },
        ],
      };
    },
  });
}
