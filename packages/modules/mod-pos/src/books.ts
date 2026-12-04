import { db, eq } from "@sentrello/db";
import { settings as posSettings } from "./schema";
import { shop } from "./shop-api";

/**
 * Whether this bit of till work reaches the books at all.
 *
 * Two questions with one answer, and every posting path in the till asks it
 * here rather than for itself. The business may keep its shop out of the ledger
 * entirely (`postToLedger`, Shop's own setting, for somebody who books their
 * takings elsewhere), and a sale rung as a rehearsal posts nothing whatever the
 * business does.
 *
 * **One function because there were five.** Each posting path read
 * `postToLedger` for itself, which worked while there was one question to ask
 * and meant that adding a second had to be remembered in five places. The sixth
 * path will be written by somebody who has never heard of sandbox mode, and the
 * guard in `sandbox-is-honoured.test.ts` is what makes them find this.
 *
 * `sandbox` comes off the row the work belongs to — the ticket, or the drawer —
 * never from the settings. A bill rung as a rehearsal stays one for its whole
 * life, through a split, a refund and a reprint, whatever the setting says by
 * the time somebody presses the last button.
 */
export async function postingAllowed(
  organizationId: string,
  rehearsal: boolean,
): Promise<boolean> {
  if (rehearsal) return false;
  const { postToLedger } = await shop().settingsFor(organizationId);
  return postToLedger;
}

/**
 * Whether the till is rehearsing *right now*.
 *
 * Only for deciding what to stamp on something new — a ticket being opened, a
 * drawer being pulled. Never for deciding whether to post: by then the thing
 * being posted carries its own answer, and asking again is how a rehearsal
 * becomes real.
 */
export async function rehearsing(organizationId: string): Promise<boolean> {
  const [row] = await db
    .select({ sandbox: posSettings.sandbox })
    .from(posSettings)
    .where(eq(posSettings.organizationId, organizationId))
    .limit(1);
  return row?.sandbox ?? false;
}
