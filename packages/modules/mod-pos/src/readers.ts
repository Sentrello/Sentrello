import {
  activeOrganizationId,
  requirePermission,
  requireSession,
} from "@sentrello/auth/hono";
import { and, db, eq } from "@sentrello/db";
import { activePaymentAccount } from "@sentrello/db/payments";
import { asIdOrNothing, asTextOrNothing } from "@sentrello/db/request-values";
import {
  type CardReader,
  type ModuleContext,
  type PaymentProvider,
  providerFromAccount,
} from "@sentrello/module-sdk";
import type { ModuleOnly } from "./helpers";
import { drawers, printers, terminals } from "./schema";

/**
 * The card reader a till drives, and which till drives it.
 *
 * Two halves that are deliberately kept apart. What a reader *is* — its label,
 * its serial number, whether the processor can reach it right now — belongs to
 * the processor and is asked for every time. Which till stands beside which
 * reader is ours, and is the only thing stored.
 *
 * A copy of the reader's own details here would be a copy that goes stale the
 * first time somebody renames it in the processor's dashboard, and a till
 * showing a reader called something nobody uses any more is worse than a till
 * that asks.
 */

/** The connection this business takes card money with, or null. */
async function providerFor(
  organizationId: string,
): Promise<PaymentProvider | null> {
  const account = await activePaymentAccount(organizationId);
  return account ? providerFromAccount(account) : null;
}

/**
 * What this till is paired to, if anything.
 *
 * Returns the id rather than the reader: a caller about to drive it needs the
 * id, and a caller about to draw it needs the processor's answer, which is a
 * different question with a round trip attached.
 */
export async function readerForTerminal(
  organizationId: string,
  terminalId: string,
): Promise<string | null> {
  const [row] = await db
    .select()
    .from(terminals)
    .where(
      and(
        eq(terminals.organizationId, organizationId),
        eq(terminals.terminalId, terminalId),
      ),
    )
    .limit(1);
  return row?.cardReaderId ?? null;
}

export function registerReaders(
  ctx: ModuleContext,
  moduleOnly: ModuleOnly,
): void {
  /**
   * Every reader this business has, as the processor describes it.
   *
   * `pos:manage`, because pairing hardware is a manager's job and this list is
   * what pairing is chosen from. A counter shift never needs to see it — the
   * till already knows which reader it drives.
   *
   * An answer of none is not an error. A business with no card connection, or
   * no readers registered, is a business taking cash and reading slips off a
   * machine beside the till, which is a shape this module supports completely.
   */
  ctx.app.get(
    "/api/pos/readers",
    moduleOnly,
    requireSession(),
    requirePermission({ pos: ["manage"] }),
    async (c) => {
      const organizationId = activeOrganizationId(c.get("session"));
      if (!organizationId) return c.json({ error: "no organization" }, 400);

      const provider = await providerFor(organizationId);
      if (!provider?.listReaders) {
        return c.json({
          readers: [] as CardReader[],
          /*
           * Said rather than left to be inferred from an empty list. "No
           * readers" and "no card connection" are different problems with
           * different fixes, and a screen that cannot tell them apart sends
           * somebody looking for a reader that was never going to appear.
           */
          connected: Boolean(provider),
        });
      }

      return c.json({
        readers: await provider.listReaders(),
        connected: true,
      });
    },
  );

  /**
   * Every till this business has, whether or not anything is paired to it.
   *
   * Two sources, unioned, and the second one is the point. A row in
   * `pos.terminals` exists only once somebody has configured that till — so a
   * screen listing only those rows can never show the first till, and nobody
   * can pair anything. The tills that actually exist are the ones that have
   * opened a drawer, and that is a question the drawer table already answers.
   *
   * So a real till appears here the first morning somebody opens a drawer on
   * it, named as it names itself, with no registration step for anybody to
   * forget.
   */
  ctx.app.get(
    "/api/pos/terminals",
    moduleOnly,
    requireSession(),
    requirePermission({ pos: ["manage"] }),
    async (c) => {
      const organizationId = activeOrganizationId(c.get("session"));
      if (!organizationId) return c.json({ error: "no organization" }, 400);

      const configured = await db
        .select()
        .from(terminals)
        .where(eq(terminals.organizationId, organizationId));

      const seen = await db
        .selectDistinct({ terminalId: drawers.terminalId })
        .from(drawers)
        .where(eq(drawers.organizationId, organizationId));

      const known = new Map(
        configured.map((row) => [
          row.terminalId,
          {
            terminalId: row.terminalId,
            label: row.label,
            cardReaderId: row.cardReaderId,
            receiptPrinterId: row.receiptPrinterId,
            // Whether a customer screen is paired, never the address itself:
            // this list is drawn on a manager's screen and the address is a key.
            hasDisplay: row.displayToken !== null,
          },
        ]),
      );
      for (const row of seen) {
        // A drawer opened before anybody named the till has no terminal at
        // all; there is nothing to pair a reader to and nothing to show.
        if (!row.terminalId) continue;
        if (!known.has(row.terminalId)) {
          known.set(row.terminalId, {
            terminalId: row.terminalId,
            label: null,
            cardReaderId: null,
            receiptPrinterId: null,
            hasDisplay: false,
          });
        }
      }

      return c.json({
        terminals: [...known.values()].sort((a, b) =>
          a.terminalId.localeCompare(b.terminalId),
        ),
      });
    },
  );

  /**
   * Pair a reader to a till, or unpair it.
   *
   * The row is made on demand: a till nobody has configured has no row and
   * needs none, and the first thing anybody does to one is this.
   */
  ctx.app.put(
    "/api/pos/terminals/:terminalId",
    moduleOnly,
    requireSession(),
    requirePermission({ pos: ["manage"] }),
    async (c) => {
      const organizationId = activeOrganizationId(c.get("session"));
      if (!organizationId) return c.json({ error: "no organization" }, 400);
      const terminalId = c.req.param("terminalId");
      const body = (await c.req.json().catch(() => ({}))) as {
        cardReaderId?: string | null;
        receiptPrinterId?: string | null;
        label?: string | null;
      };

      /*
       * Null unpairs. Undefined leaves it alone.
       *
       * The distinction matters because a screen that renames a till sends
       * only a label, and collapsing the two would quietly detach its card
       * machine — which is the exact failure storing this on the server was
       * meant to prevent.
       */
      const patch: {
        cardReaderId?: string | null;
        receiptPrinterId?: string | null;
        label?: string | null;
      } = {};
      const cardReaderId = asTextOrNothing(body.cardReaderId, "cardReaderId");
      if (body.cardReaderId === null) patch.cardReaderId = null;
      else if (cardReaderId !== null) {
        /*
         * Checked against the processor's own list before it is stored.
         *
         * A reader id that is a typo stores happily and fails at the counter,
         * in front of a customer, with "no such reader" — which is the worst
         * possible moment to discover a settings mistake.
         */
        const provider = await providerFor(organizationId);
        const known = provider?.listReaders ? await provider.listReaders() : [];
        if (!known.some((reader) => reader.id === cardReaderId)) {
          return c.json(
            { error: "that is not one of this account's readers" },
            400,
          );
        }
        patch.cardReaderId = cardReaderId;
      }
      /*
       * The receipt printer, paired the same way and checked the same way.
       *
       * Against our own table rather than a processor's list, because a printer
       * is ours — but for the identical reason: an id that is a typo stores
       * happily and is discovered at the counter by a receipt that never comes
       * out.
       */
      const receiptPrinterId = asIdOrNothing(
        body.receiptPrinterId,
        "receiptPrinterId",
      );
      if (body.receiptPrinterId === null) patch.receiptPrinterId = null;
      else if (receiptPrinterId !== null) {
        const [known] = await db
          .select({ id: printers.id })
          .from(printers)
          .where(
            and(
              eq(printers.organizationId, organizationId),
              eq(printers.id, receiptPrinterId),
            ),
          )
          .limit(1);
        if (!known) {
          return c.json(
            { error: "that is not one of this till's printers" },
            400,
          );
        }
        patch.receiptPrinterId = receiptPrinterId;
      }

      // Null clears it, as an empty one does; it used to be skipped.
      if (body.label !== undefined) {
        patch.label = asTextOrNothing(body.label, "label")?.trim() || null;
      }

      if (Object.keys(patch).length === 0) {
        return c.json({ error: "nothing to change" }, 400);
      }

      const [saved] = await db
        .insert(terminals)
        .values({ organizationId, terminalId, ...patch })
        .onConflictDoUpdate({
          target: [terminals.organizationId, terminals.terminalId],
          set: { ...patch, updatedAt: new Date() },
        })
        .returning();
      return c.json({ terminal: saved });
    },
  );
}
