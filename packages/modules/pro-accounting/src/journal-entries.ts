import {
  activeOrganizationId,
  requirePermission,
  requireSession,
} from "@sentrello/auth/hono";
import { and, db, eq, schema, sql } from "@sentrello/db";
import { ownedAccount, postJournalEntry } from "@sentrello/db/ledger";
import { asTextOrNothing, noughtOrMore } from "@sentrello/db/request-values";
import { record } from "@sentrello/db/security-events";
import { asText } from "@sentrello/db/text-columns";
import { dateFrom } from "@sentrello/db/timezone";
import type { ModuleContext, RouteContext } from "@sentrello/module-sdk";
import { archivedRefusal, fits, namesADay } from "./helpers";

/**
 * An entry posted by a person, which the journal had no way to accept.
 *
 * Every figure in the ledger arrived from something that happened — an invoice
 * issued, a bill paid, a card taken. That covers the year until the accountant
 * arrives and needs to record depreciation, accrue a bill that has not come
 * yet, move something posted to the wrong account, or write off a debt nobody
 * is going to pay. None of those is an event in the business; all of them are
 * decisions about how the books read, and no product calling itself an
 * accounting system can refuse them.
 *
 * It is also the most dangerous thing in this module: it writes to the ledger
 * directly, with no invoice or payment behind it to check the figure against.
 * So the rules are strict and none of them is a warning —
 *
 *  - it balances or it is refused, which `postJournalEntry` enforces for
 *    everything, not only this;
 *  - every account named must belong to this business;
 *  - a line is a debit **or** a credit, never both and never neither;
 *  - a closed period refuses it, the same as any other posting;
 *  - nothing is ever edited or deleted — a mistake is reversed, which is what
 *    an auditor expects to find and the only version that survives being
 *    checked.
 */
export function registerJournalEntries(ctx: ModuleContext) {
  ctx.app.post(
    "/api/journal/entries",
    requireSession(),
    requirePermission({ bookkeeping: ["create"] }),
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const body = (await c.req.json().catch(() => ({}))) as Record<
        string,
        unknown
      >;

      const memo = asText(body.memo, "memo").trim().slice(0, 200);
      if (!memo) {
        // An unexplained entry is the one nobody can account for later, and
        // this is the kind of posting somebody will be asked about.
        return c.json({ error: "say what this entry is for" }, 400);
      }

      const checked = await readLines(orgId, body.lines);
      if ("error" in checked) return c.json({ error: checked.error }, 400);

      const postedAt = whenPosted(body.postedAt);
      if (postedAt === "bad") {
        return c.json({ error: "postedAt has to be a date" }, 400);
      }

      const entry = await postJournalEntry(
        orgId,
        memo,
        // Marked as somebody's own entry rather than something that happened,
        // so a report can tell the two apart and an auditor can find them.
        `manual:${crypto.randomUUID()}`,
        checked.lines,
        postedAt,
        { day: namesADay(body.postedAt) },
      );

      await record({
        organizationId: orgId,
        actor: c.get("session").user,
        action: "journal.posted",
        detail: {
          memo,
          lines: checked.lines.length,
          // The size of it, which is what somebody scanning the log wants.
          totalCents: checked.total,
          postedAt: (postedAt ?? new Date()).toISOString(),
        },
      });

      return c.json({ entry }, 201);
    },
  );

  /**
   * Undoing one, by posting its mirror.
   *
   * Not a delete and not an edit. A ledger that can be changed after the fact
   * is a ledger nobody can rely on, and an accountant asked to explain a
   * figure needs to see both the mistake and the correction. This is also how
   * an accrual is meant to work: post it at the month end, reverse it on the
   * first of the next.
   */
  ctx.app.post(
    "/api/journal/entries/:id/reverse",
    requireSession(),
    requirePermission({ bookkeeping: ["create"] }),
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const id = c.req.param("id") ?? "";

      const [original] = await db
        .select()
        .from(schema.journalEntries)
        .where(
          and(
            eq(schema.journalEntries.id, id),
            eq(schema.journalEntries.organizationId, orgId),
          ),
        )
        .limit(1);
      if (!original) return c.json({ error: "not found" }, 404);
      /*
       * Only what somebody posted here by hand, which is all the journal
       * offers Reverse on. An entry behind an invoice, a bill, a payment or a
       * statement line belongs to that record, and reversing it from here
       * left the record saying one thing and the books another — and the
       * record's own undo then reversed it a second time, or found it undone
       * and did nothing.
       */
      if (!(original.source ?? "").startsWith("manual:")) {
        return c.json(
          {
            error:
              "that entry belongs to the invoice, bill or payment that posted it — undo it from there",
          },
          409,
        );
      }

      const lines = await db
        .select()
        .from(schema.journalLines)
        .where(eq(schema.journalLines.entryId, original.id));
      if (lines.length === 0) {
        return c.json({ error: "that entry has nothing on it" }, 400);
      }

      const body = (await c.req.json().catch(() => ({}))) as Record<
        string,
        unknown
      >;
      const postedAt = whenPosted(body.postedAt);
      if (postedAt === "bad") {
        return c.json({ error: "postedAt has to be a date" }, 400);
      }

      const reversed = await db.transaction(async (tx) => {
        await tx.execute(
          sql`select pg_advisory_xact_lock(hashtext(${`reversal:${original.id}`}))`,
        );
        /**
         * Once, however many times the button is pressed.
         *
         * Two reversals of one entry cancel the correction and leave the books
         * looking right while being wrong by the amount twice over — the sort of
         * error that is found in an audit rather than on a screen. Locked on
         * the entry, so ten presses at once queue behind the first and each
         * finds its reversal rather than all reading "not yet".
         */
        const [already] = await tx
          .select({ id: schema.journalEntries.id })
          .from(schema.journalEntries)
          .where(
            and(
              eq(schema.journalEntries.organizationId, orgId),
              eq(schema.journalEntries.source, `reversal:${original.id}`),
            ),
          )
          .limit(1);
        if (already) return null;

        return postJournalEntry(
          orgId,
          `Reversal of ${original.memo}`,
          // Carries the original's id, which is what makes a second reversal
          // detectable and what a report joins on to pair them up.
          `reversal:${original.id}`,
          // Debits become credits and credits become debits. Nothing else about
          // the entry changes, including which accounts it touched.
          lines.map((line) => ({
            accountId: line.accountId,
            debitCents: line.creditCents,
            creditCents: line.debitCents,
          })),
          postedAt,
          { tx, day: namesADay(body.postedAt) },
        );
      });
      if (!reversed) {
        return c.json({ error: "that entry has already been reversed" }, 409);
      }

      await record({
        organizationId: orgId,
        actor: c.get("session").user,
        action: "journal.reversed",
        detail: { of: original.id, memo: original.memo },
      });

      return c.json({ entry: reversed }, 201);
    },
  );
}

/** A date somebody typed, or nothing, or something that is not one. */
function whenPosted(value: unknown): Date | undefined | "bad" {
  if (value === undefined || value === null || value === "") return undefined;
  // Text only: `String(["500"])` is "500", the first of January in 500 AD.
  // And a real day: `new Date` rolled the 30th of February into March, which
  // posts into a period nobody chose.
  return dateFrom(value) ?? "bad";
}

interface CheckedLines {
  lines: { accountId: string; debitCents?: number; creditCents?: number }[];
  total: number;
}

/**
 * The lines, checked before anything is written.
 *
 * `postJournalEntry` refuses an unbalanced entry, which is the invariant that
 * matters — but it would refuse it with a message about debits and credits
 * after the accounts have been looked up. Everything here is a mistake a
 * person makes while typing, and each deserves to be told about in the terms
 * they typed it in.
 */
async function readLines(
  organizationId: string,
  input: unknown,
): Promise<CheckedLines | { error: string }> {
  if (!Array.isArray(input) || input.length < 2) {
    // One line cannot balance. Two is the smallest entry there is.
    return { error: "an entry needs at least two lines" };
  }
  if (input.length > 200) {
    return { error: "that is more lines than one entry should carry" };
  }

  const lines: CheckedLines["lines"] = [];
  let debits = 0;
  let credits = 0;

  for (const [index, raw] of input.entries()) {
    const at = `line ${index + 1}`;
    // A line that is not one was read as one, and `null` was a 500.
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return { error: `${at} is not a line` };
    }
    const row = raw as Record<string, unknown>;

    const accountId =
      asTextOrNothing(row.accountId, `lines[${index}].accountId`) ?? "";
    // An entry is only ever new — a mistake is reversed, never edited — so
    // an archived account is closed to every line of it.
    if (!accountId || !(await ownedAccount(organizationId, accountId, {}))) {
      const closed = await archivedRefusal(organizationId, [accountId]);
      if (closed) return { error: `${at}: ${closed}` };
      // Named rather than "invalid input": the commonest mistake here is a
      // line somebody left half-filled, and they need to know which.
      return { error: `${at} does not name an account of yours` };
    }

    // A minus is refused as a minus. Each side is its own column, so an
    // amount under nought on one is an amount on the other, and the answer
    // used to be that the line had no amount, or was not whole cents.
    const debit = money(row.debitCents);
    const credit = money(row.creditCents);
    if (debit === "bad" || credit === "bad") {
      return { error: `${at} has an amount that is not whole cents` };
    }
    noughtOrMore(debit, `lines[${index}].debitCents`);
    noughtOrMore(credit, `lines[${index}].creditCents`);
    fits(debit, `lines[${index}].debitCents`);
    fits(credit, `lines[${index}].creditCents`);
    if (debit > 0 && credit > 0) {
      return { error: `${at} is both a debit and a credit` };
    }
    if (debit === 0 && credit === 0) {
      return { error: `${at} has no amount on it` };
    }

    debits += debit;
    credits += credit;
    lines.push({
      accountId,
      ...(debit > 0 ? { debitCents: debit } : {}),
      ...(credit > 0 ? { creditCents: credit } : {}),
    });
  }

  if (debits !== credits) {
    /**
     * Said as a difference, because that is the question being asked.
     *
     * Somebody staring at an entry that will not post wants to know what it is
     * out by and in which direction — "debits 12000 != credits 11500" is the
     * same fact arranged so they have to do the subtraction.
     */
    const out = Math.abs(debits - credits);
    const side = debits > credits ? "debits" : "credits";
    return {
      error: `this does not balance: ${side} are over by ${(out / 100).toFixed(2)}`,
    };
  }

  return { lines, total: debits };
}

/** Integer cents, or nothing, or something that is neither. */
function money(value: unknown): number | "bad" {
  if (value === undefined || value === null || value === "") return 0;
  // A minus is whole cents: the caller refuses it as a minus.
  if (typeof value !== "number" || !Number.isInteger(value)) {
    return "bad";
  }
  return value;
}
