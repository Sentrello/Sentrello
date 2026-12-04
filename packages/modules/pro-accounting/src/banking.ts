import {
  activeOrganizationId,
  requirePermission,
  requireSession,
} from "@sentrello/auth/hono";
import {
  type DbTx,
  and,
  at,
  db,
  desc,
  eq,
  gte,
  inArray,
  isNotNull,
  isNull,
  lte,
  or,
  schema,
  sql,
} from "@sentrello/db";
import { baseCurrency } from "@sentrello/db/currency";
import { creditedAgainst } from "@sentrello/db/documents";
import {
  CORE_ACCOUNTS,
  bankAccountFor,
  ensureAccount,
  ownedAccount,
  postJournalEntry,
} from "@sentrello/db/ledger";
import type { ListSpec } from "@sentrello/db/list-query";
import {
  allConditions,
  countExpression,
  listParams,
  orderByWith,
  pageWindow,
  searchCondition,
} from "@sentrello/db/list-query";
import {
  invoiceStatus,
  parseAmountToCents,
  sumCents,
} from "@sentrello/db/money";
import { asFlag, asTextOrNothing } from "@sentrello/db/request-values";
import { asText } from "@sentrello/db/text-columns";
import { demandDate } from "@sentrello/db/timezone";
import type { ModuleContext, RouteContext } from "@sentrello/module-sdk";
import { allowLongRequest, parseCsv, readCapped } from "@sentrello/module-sdk";
import { MOST_A_COLUMN_HOLDS, type ProOnly, fits } from "./helpers";
import { archivedRefusal, columnIndex, isUuid, namesADay } from "./helpers";
import { lockedSettlement, settledOn } from "./purchases";

/**
 * Bank accounts, transfers, and making the statement agree with the books.
 *
 * A bank account here is an asset account with a statement behind it, not a
 * table of its own: in double-entry the account already exists, and a second
 * row describing the same thing is a second row to keep in step.
 *
 * Nothing reconciles itself. Every suggestion is a suggestion, confirmed by a
 * person, because a wrong automatic match is a wrong ledger — and a wrong
 * ledger found six months later costs more than the typing it saved.
 */

/** A statement row paired with what it might be. */
export interface Suggestion {
  bankTransactionId: string;
  amountCents: number;
  date: Date;
  candidates: {
    kind: "invoice" | "bill" | "recorded" | "payout";
    id: string;
    number: string | null;
    balanceDue: number;
  }[];
}

/**
 * A payment already in the books that a statement line may be the bank's
 * record of: an invoice marked paid by transfer, a bill paid from the bank, a
 * payment recorded on money in and out.
 */
export interface Recorded {
  /** The journal entry. */
  id: string;
  memo: string;
  /** What it moved through the bank, signed the way the statement signs it. */
  netCents: number;
  date: Date;
}

/**
 * A statement's date, as the day it names.
 *
 * This was `new Date(raw)`, which reads "2026-10-07" as midnight UTC and
 * "10/07/2026" as midnight on the server's own clock — a time, on a column that
 * names a day, and the day before on a server east of Greenwich. And it reads
 * every d/m/y as m/d/y, so a British statement's 7 October went in as 10 July.
 *
 * `dayFirst` is decided once for the whole file by `dayOrder`. ISO dates need
 * no decision. A written month, "7 Oct 2026", is read as written.
 */
export function statementDay(raw: string, dayFirst: boolean): Date | null {
  const text = raw.trim();
  const iso = /^(\d{4})-(\d{1,2})-(\d{1,2})/.exec(text);
  // A time after the date ("10/07/2026 14:30") is allowed and ignored. Anchored
  // at the year, it fell through to `new Date`, which reads month first
  // whatever the file said, so every UK date up to the 12th moved month.
  const numeric = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{2}|\d{4})(?:[ T].*)?$/.exec(
    text,
  );
  let year: number;
  let month: number;
  let day: number;
  if (iso) {
    [year, month, day] = [Number(iso[1]), Number(iso[2]), Number(iso[3])];
  } else if (numeric) {
    const [a, b] = [Number(numeric[1]), Number(numeric[2])];
    [day, month] = dayFirst ? [a, b] : [b, a];
    year = Number(numeric[3]);
    if (year < 100) year += 2000;
  } else if (/^\d+$/.test(text)) {
    // A bare number is Excel's day count leaking through, or nothing; read as
    // a date it was the year 45678.
    return null;
  } else {
    // A written month carries no ambiguity. Parsed without a zone, so read
    // back on the same clock it was parsed on.
    const parsed = new Date(text);
    if (!text || Number.isNaN(parsed.getTime())) return null;
    [year, month, day] = [
      parsed.getFullYear(),
      parsed.getMonth() + 1,
      parsed.getDate(),
    ];
  }
  const date = new Date(Date.UTC(year, month - 1, day));
  // 31/02 rolls over into March; a real day comes back as itself.
  return date.getUTCMonth() === month - 1 && date.getUTCDate() === day
    ? date
    : null;
}

/**
 * Whether this file writes the day first, from the dates themselves.
 *
 * A first number over twelve can only be a day, and a second one over twelve
 * only a day the other way round. A file with neither — every date in the
 * first twelve days of a month — is genuinely ambiguous, and the business's
 * own country answers: month first in the United States and Canada, whose
 * banks export that way, day first in the UK and the EU. Never the server's
 * locale.
 */
export function dayOrder(raws: string[], country: string | null): boolean {
  for (const raw of raws) {
    const m = /^(\d{1,2})[/.-](\d{1,2})[/.-]/.exec(raw.trim());
    if (!m) continue;
    if (Number(m[1]) > 12) return true;
    if (Number(m[2]) > 12) return false;
  }
  return !["US", "CA"].includes((country ?? "").toUpperCase());
}

/** The words a card processor's payout arrives under on a statement. */
const PAYOUT = /\b(stripe|paypal|square|sumup|zettle|payout)\b/i;

/**
 * Statement lines the suggestions screen looks at in one request, newest
 * first. The screen lists them without pages, so more is only more to scroll.
 */
export const SUGGESTED_LINES = 500;

/** How far apart a payment and the bank's record of it may be. */
const RECORDED_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;

/** Two confirmations of one line: the second finds it already claimed. */
class LineTaken extends Error {}

/**
 * The line, claimed by the statement that marks it.
 *
 * The route read "not reconciled yet" and then wrote the match by id, so two
 * confirmations pressed together both passed and both recorded the payment:
 * one deposit, two receipts, and the invoice paid twice over in the books.
 */
export async function claimLine(
  tx: DbTx,
  /** The line as the caller read it, and posted against. */
  seen: { id: string; amountCents: number },
  entryId: string,
): Promise<void> {
  /*
   * And only while it still says what the caller read. The feed rewrites a
   * line's amount and its pending flag when the bank settles it, and a sync
   * landing between the read and this claim left an entry for the old figure
   * on a line now showing the new one — reconciled, and never to balance.
   * A line that changed is refused the same way as one already taken, and
   * the entry posted for it rolls back with the claim.
   */
  const [row] = await tx
    .update(schema.bankTransactions)
    .set({ matchedEntryId: entryId })
    .where(
      and(
        eq(schema.bankTransactions.id, seen.id),
        isNull(schema.bankTransactions.matchedEntryId),
        eq(schema.bankTransactions.amountCents, seen.amountCents),
        eq(schema.bankTransactions.pending, false),
      ),
    )
    .returning({ id: schema.bankTransactions.id });
  if (!row) throw new LineTaken();
}

/** The work, or null when somebody else's confirmation claimed the line. */
export async function claimed<T>(work: () => Promise<T>): Promise<T | null> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof LineTaken) return null;
    throw error;
  }
}

/**
 * Which open documents a statement row could be settling.
 *
 * Matched on the amount exactly, then ordered by how close the dates are:
 * two customers paying £250 in the same month is ordinary, and the one whose
 * invoice is nearest the payment is the likelier of the two. Never more than
 * three, because a list of eleven equally good guesses is not a suggestion.
 */
export function suggestMatches(
  bankRows: {
    id: string;
    amountCents: number;
    date: Date;
    matchedEntryId: string | null;
    description?: string | null;
  }[],
  open: {
    kind: "invoice" | "bill";
    id: string;
    number: string | null;
    balanceDue: number;
    date: Date;
  }[],
  /**
   * Payments the books already have. Offered first, because a line that is
   * the bank's record of one must not be posted again: confirming an open
   * document records a payment, and when the payment was already recorded the
   * only other way to clear the line was to categorise it — the income twice.
   */
  recorded: Recorded[] = [],
  /**
   * What Payments in Transit holds. A card processor's payout is that money
   * arriving at the bank, and offering it here is what stops it being
   * categorised as sales — the income a second time.
   */
  inTransitCents = 0,
): Suggestion[] {
  /*
   * Bucketed by the exact amount each side has to equal, so a line looks only
   * at the documents it could match rather than at every open one. Insertion
   * order is kept, and the sort below is stable, so the answer is the same as
   * filtering the whole list.
   */
  const byAmount = new Map<string, typeof open>();
  for (const doc of open) {
    const key = `${doc.kind}:${doc.balanceDue}`;
    const bucket = byAmount.get(key);
    if (bucket) bucket.push(doc);
    else byAmount.set(key, [doc]);
  }
  const recordedByNet = new Map<number, Recorded[]>();
  for (const entry of recorded) {
    const bucket = recordedByNet.get(entry.netCents);
    if (bucket) bucket.push(entry);
    else recordedByNet.set(entry.netCents, [entry]);
  }
  return bankRows
    .filter((row) => !row.matchedEntryId && row.amountCents !== 0)
    .map((row) => {
      // Money in settles an invoice; money out settles a bill.
      const wanted = row.amountCents > 0 ? "invoice" : "bill";
      const amount = Math.abs(row.amountCents);
      const already = (recordedByNet.get(row.amountCents) ?? [])
        .filter(
          (entry) =>
            Math.abs(entry.date.getTime() - row.date.getTime()) <=
            RECORDED_WINDOW_MS,
        )
        .sort(
          (a, b) =>
            Math.abs(a.date.getTime() - row.date.getTime()) -
            Math.abs(b.date.getTime() - row.date.getTime()),
        )
        .map((entry) => ({
          kind: "recorded" as const,
          id: entry.id,
          number: entry.memo,
          balanceDue: amount,
        }));
      const documents = [...(byAmount.get(`${wanted}:${amount}`) ?? [])]
        .sort(
          (a, b) =>
            Math.abs(a.date.getTime() - row.date.getTime()) -
            Math.abs(b.date.getTime() - row.date.getTime()),
        )
        .map(({ kind, id, number, balanceDue }) => ({
          kind,
          id,
          number,
          balanceDue,
        }));
      const payout =
        row.amountCents > 0 &&
        row.amountCents <= inTransitCents &&
        PAYOUT.test(row.description ?? "")
          ? [
              {
                kind: "payout" as const,
                id: row.id,
                number: "Payout from your card processor",
                balanceDue: amount,
              },
            ]
          : [];
      const candidates = [...payout, ...already, ...documents].slice(0, 3);
      return {
        bankTransactionId: row.id,
        amountCents: row.amountCents,
        date: row.date,
        candidates,
      };
    })
    .filter((suggestion) => suggestion.candidates.length > 0);
}

/**
 * What the bank feed can be asked for.
 *
 * It returned every line the account had ever imported, unbounded, ordered by
 * date — the same shape the journal and the bills list were in, and the one
 * most likely to hurt: a feed brings lines in every day whether anybody looks
 * or not, so this is the list that grows without a person ever adding
 * anything to it.
 *
 * Searching looks at the description the bank sent and its own reference,
 * which are the two things somebody has in front of them when they are trying
 * to find a payment they can see on a statement.
 */
/** Bank lines per insert: 2,000 × six parameters stays far under 65,534. */
const IMPORT_SLICE = 2_000;

const BANK_LINES: ListSpec = {
  search: [
    schema.bankTransactions.description,
    schema.bankTransactions.providerReference,
  ],
  sortable: {
    date: schema.bankTransactions.date,
    amountCents: schema.bankTransactions.amountCents,
  },
  defaultSort: { field: "date", order: "desc" },
};

export function registerBanking(ctx: ModuleContext, proOnly: ProOnly) {
  ctx.app.get(
    "/api/bank-accounts",
    requireSession(),
    requirePermission({ bookkeeping: ["read"] }),
    proOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const rows = await db
        .select()
        .from(schema.accounts)
        .where(
          and(
            eq(schema.accounts.organizationId, orgId),
            eq(schema.accounts.isBank, true),
            isNull(schema.accounts.archivedAt),
          ),
        )
        .orderBy(schema.accounts.code);
      return c.json({ bankAccounts: rows });
    },
  );

  /**
   * Adding a bank account, or telling an account it is one.
   *
   * Only the last four digits of the number are kept. Enough to recognise the
   * account on a screen, useless to anybody who reads the database.
   */
  ctx.app.post(
    "/api/bank-accounts",
    requireSession(),
    requirePermission({ bookkeeping: ["create"] }),
    proOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const body = await c.req.json();
      const last4 = asText(body.accountNumber, "accountNumber")
        .replace(/\D/g, "")
        .slice(-4);

      if (body.accountId) {
        if (!(await ownedAccount(orgId, asText(body.accountId, "accountId")))) {
          return c.json({ error: "not found" }, 404);
        }
        const [row] = await db
          .update(schema.accounts)
          .set({
            isBank: true,
            bankName: asTextOrNothing(body.bankName, "bankName"),
            ...(last4 ? { bankAccountLast4: last4 } : {}),
          })
          .where(
            and(
              eq(schema.accounts.id, asText(body.accountId, "accountId")),
              eq(schema.accounts.organizationId, orgId),
            ),
          )
          .returning();
        return c.json({ bankAccount: row });
      }

      const code = asText(body.code, "code").trim();
      const name = asText(body.name, "name").trim();
      if (!code || !name)
        return c.json({ error: "An account needs a code and a name." }, 400);
      const [clash] = await db
        .select({ id: schema.accounts.id })
        .from(schema.accounts)
        .where(
          and(
            eq(schema.accounts.organizationId, orgId),
            eq(schema.accounts.code, code),
          ),
        )
        .limit(1);
      if (clash)
        return c.json({ error: `account ${code} already exists` }, 409);

      const [row] = await db
        .insert(schema.accounts)
        .values({
          organizationId: orgId,
          code,
          name,
          // A bank account is money the business has: an asset, always.
          type: "asset",
          isBank: true,
          bankName: asTextOrNothing(body.bankName, "bankName"),
          bankAccountLast4: last4 || null,
        })
        .returning();
      return c.json({ bankAccount: row }, 201);
    },
  );

  /**
   * Moving money between two of the business's own accounts.
   *
   * Not income and not an expense — nothing was earned or spent, so a transfer
   * that posted as either would inflate both sides of the profit and loss. It
   * is one balanced entry between two assets, and it is recorded as a
   * transaction of its own kind so the screen can show it for what it is.
   */
  ctx.app.post(
    "/api/transfers",
    requireSession(),
    requirePermission({ bookkeeping: ["create"] }),
    proOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const body = await c.req.json();
      const fromAccountId = asText(body.fromAccountId, "fromAccountId");
      const toAccountId = asText(body.toAccountId, "toAccountId");

      if (!Number.isInteger(body.amountCents) || body.amountCents <= 0) {
        return c.json(
          { error: "amountCents must be a positive whole number of cents" },
          400,
        );
      }
      fits(body.amountCents, "amountCents");
      if (fromAccountId === toAccountId) {
        return c.json({ error: "a transfer needs two accounts" }, 400);
      }
      if (
        !(await ownedAccount(orgId, fromAccountId, {})) ||
        !(await ownedAccount(orgId, toAccountId, {}))
      ) {
        return c.json(
          {
            error:
              (await archivedRefusal(orgId, [fromAccountId, toAccountId])) ??
              "That account is not one of yours.",
          },
          400,
        );
      }

      /*
       * `demandDate` rather than `new Date`, which said nothing and checked
       * nothing. It refuses the 30th of February through `app.onError` instead of
       * letting `new Date` roll it into the 2nd of March — and this is a field
       * that decides which period a figure lands in, so a day that rolls puts
       * money in a month nobody chose and passes every check after it.
       *
       * A moment, as it was: no screen posts this field today, so nothing is
       * typing a bare day into it. The day it gains a date picker it should become
       * `demandDay`.
       */
      const occurredAt = body.occurredAt
        ? demandDate(body.occurredAt)
        : new Date();

      /*
       * The transfer and its entry, in one commit. `occurredAt` is whatever
       * somebody typed, so it can land inside a closed period — and the row
       * was written and committed before the posting was attempted, leaving
       * money moved between two bank accounts on this screen and neither
       * account changed in the books.
       */
      const row = await db.transaction(async (tx) => {
        const [made] = await tx
          .insert(schema.transactions)
          .values({
            organizationId: orgId,
            kind: "transfer",
            accountId: toAccountId,
            paidThroughAccountId: fromAccountId,
            amountCents: body.amountCents,
            // The column defaults to USD, and both accounts are this business's
            // own, so a transfer on a Canadian instance was a dollar row sitting
            // beside a Canadian journal entry for the same money.
            currency: await baseCurrency(orgId),
            occurredAt,
            description:
              asTextOrNothing(body.description, "description") ?? "Transfer",
            reference: asTextOrNothing(body.reference, "reference"),
          })
          .returning();
        if (!made) throw new Error("transfer insert returned no row");

        await postJournalEntry(
          orgId,
          made.description ?? "Transfer",
          `transfer:${made.id}`,
          [
            { accountId: toAccountId, debitCents: made.amountCents },
            { accountId: fromAccountId, creditCents: made.amountCents },
          ],
          occurredAt,
          { tx, day: namesADay(body.occurredAt) },
        );
        return made;
      });
      return c.json({ transfer: row }, 201);
    },
  );

  /**
   * A statement, as the bank exported it.
   *
   * Rows whose amount cannot be read are reported back rather than imported as
   * zero: a wrong number in a reconciliation is worse than a rejected file,
   * because the file gets fixed and the number does not.
   */
  /**
   * The largest statement this will read.
   *
   * A year of a small business's transactions is a few thousand rows of a
   * couple of hundred bytes, so this is roughly a decade of them — generous
   * enough that nobody meets it by accident, and small enough that meeting it
   * by mistake costs an error message rather than the instance.
   */
  const MAX_STATEMENT_BYTES = 8 * 1024 * 1024;

  ctx.app.post(
    "/api/bank-imports",
    requireSession(),
    requirePermission({ bookkeeping: ["create"] }),
    proOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const filename = c.req.query("filename") ?? "import.csv";
      /*
       * Capped, because this reads a whole file into memory on whatever box
       * the business rented. Not an attack — it is behind a session and a
       * permission — but a staff member picking the wrong file is the
       * difference between an error message and an outage, and a year of
       * transactions is a long way inside this.
       */
      /*
       * And it is allowed to take a while. Bun closes a connection that has
       * gone quiet after ten seconds, and a handler that has not written a byte
       * counts as quiet — so a year of transactions parsed and matched was cut
       * off with no answer at all, on the one screen a bookkeeper uses most.
       */
      allowLongRequest(c, 255);
      const text = await readCapped(c.req.raw, MAX_STATEMENT_BYTES);
      if (text === null) {
        return c.json(
          {
            error: `That file is larger than ${MAX_STATEMENT_BYTES / (1024 * 1024)}MB. Export a shorter date range and import it in parts.`,
          },
          413,
        );
      }
      const rows = parseCsv(text);
      const header = rows.shift();
      if (!header)
        return c.json({ error: "That file has nothing in it." }, 400);

      /*
       * The headings banks in our four markets actually write. A UK bank
       * splits money into "Paid in" and "Paid out"; German, French, Spanish,
       * Dutch and Italian exports say "Betrag", "Montant", "Importe", "Bedrag"
       * and "Importo". Only "amount" and "value" were known, so most European
       * statements were refused for having no amount column.
       */
      const dateIdx = columnIndex(
        header,
        "date",
        "transaction date",
        "posted",
        "posting date",
        "booking date",
        "completed date",
        "started date",
        "buchungstag",
        "datum",
        "date opération",
        "fecha",
        "data",
      );
      const descIdx = columnIndex(
        header,
        "description",
        "details",
        "memo",
        "payee",
        "transaction description",
        "narrative",
        "reference",
        "verwendungszweck",
        "libellé",
        "omschrijving",
        "concepto",
        "descrizione",
      );
      const amountIdx = columnIndex(
        header,
        "amount",
        "value",
        "betrag",
        "montant",
        "importe",
        "bedrag",
        "importo",
      );
      const inIdx = columnIndex(
        header,
        "paid in",
        "money in",
        "credit",
        "credit amount",
        "deposit",
        "deposits",
      );
      const outIdx = columnIndex(
        header,
        "paid out",
        "money out",
        "debit",
        "debit amount",
        "withdrawal",
        "withdrawals",
      );
      const split = amountIdx === -1 && inIdx !== -1 && outIdx !== -1;
      if (dateIdx === -1 || (amountIdx === -1 && !split)) {
        return c.json(
          {
            error:
              "CSV needs a date column and an amount column, or paid in and paid out columns",
          },
          400,
        );
      }
      /** One signed amount, from one column or from in and out. */
      const amountOf = (
        row: string[],
      ): { raw: string; cents: number | null } => {
        if (!split) {
          const raw = row[amountIdx] ?? "";
          return { raw, cents: parseAmountToCents(raw) };
        }
        const paidIn = (row[inIdx] ?? "").trim();
        const paidOut = (row[outIdx] ?? "").trim();
        const raw = paidIn || paidOut;
        const cents = parseAmountToCents(raw);
        // Out is out whatever sign the bank gave it.
        if (cents === null || paidIn) return { raw, cents };
        return { raw, cents: -Math.abs(cents) };
      };

      const parsed: {
        date: Date;
        description: string | null;
        amountCents: number;
      }[] = [];
      const rejected: { line: number; reason: string }[] = [];

      const [org] = await db
        .select({ countryCode: schema.organizations.countryCode })
        .from(schema.organizations)
        .where(eq(schema.organizations.id, orgId))
        .limit(1);
      const dayFirst = dayOrder(
        rows.map((row) => row[dateIdx] ?? ""),
        org?.countryCode ?? null,
      );

      rows.forEach((row, i) => {
        if (row.every((cell) => cell.trim() === "")) return; // blank line
        const rawDate = (row[dateIdx] ?? "").trim();
        const date = statementDay(rawDate, dayFirst);
        if (!rawDate || !date) {
          rejected.push({
            line: i + 2,
            reason: `unreadable date "${rawDate}"`,
          });
          return;
        }
        const { raw: rawAmount, cents: amountCents } = amountOf(row);
        if (amountCents === null) {
          rejected.push({
            line: i + 2,
            reason: `unreadable amount "${rawAmount}"`,
          });
          return;
        }
        // One line too big for the record is that line's problem, set aside
        // with the others, not a failed import of the whole statement.
        if (Math.abs(amountCents) > MOST_A_COLUMN_HOLDS) {
          rejected.push({
            line: i + 2,
            reason: `amount "${rawAmount}" is more than one record can hold`,
          });
          return;
        }
        parsed.push({
          date,
          description: descIdx === -1 ? null : (row[descIdx] ?? null),
          amountCents,
        });
      });

      if (parsed.length === 0) {
        return c.json(
          { error: "nothing in that file could be read", rejected },
          400,
        );
      }

      /**
       * Which account this statement is of, where the person said.
       *
       * Optional, because a business with one bank account has nothing to
       * choose between and the file is the statement of the only account it
       * has. It matters as soon as there are two: a line categorised without
       * knowing which account it left is money taken out of the wrong one.
       */
      // A query parameter, because the request body is the file itself.
      const statementAccountId = (c.req.query("bankAccountId") ?? "").trim();
      // Its lines post to it as they are categorised and matched, so a
      // statement is not brought into an account somebody archived.
      if (statementAccountId) {
        if (!(await ownedAccount(orgId, statementAccountId, {}))) {
          const closed = await archivedRefusal(orgId, [statementAccountId]);
          if (closed) return c.json({ error: closed }, 400);
          return c.json({ error: "that is not an account of yours" }, 404);
        }
      }

      /*
       * Lines already brought in by an earlier statement, left out.
       *
       * Importing the same file twice — or two exports whose dates overlap,
       * which is how most people pull a month — put every line in twice, and
       * each copy waited to be reconciled. Two identical lines in one file are
       * two real coffees, so it is counted rather than set: a line is new
       * only beyond as many identical ones as are already here.
       */
      const key = (date: Date, cents: number, text: string | null) =>
        `${date.toISOString().slice(0, 10)}|${cents}|${(text ?? "").trim()}`;
      // Folded, not spread: Math.min(...times) overflows the stack somewhere
      // short of a million lines, and the upload cap allows that many.
      let first = Number.POSITIVE_INFINITY;
      let last = Number.NEGATIVE_INFINITY;
      for (const row of parsed) {
        const t = row.date.getTime();
        if (t < first) first = t;
        if (t > last) last = t;
      }
      const imported = await db.transaction(async (tx) => {
        /*
         * One import at a time per business, so the dedupe read below sees
         * every line an earlier import wrote. Without it ten identical
         * uploads at once all read "nothing here yet" and stored ten copies.
         * Keyed on the organization, not the account: an import with no
         * account dedupes against every account's lines.
         */
        await tx.execute(
          sql`select pg_advisory_xact_lock(hashtext(${`bank-import:${orgId}`}))`,
        );
        const already = await tx
          .select({
            date: schema.bankTransactions.date,
            amountCents: schema.bankTransactions.amountCents,
            description: schema.bankTransactions.description,
          })
          .from(schema.bankTransactions)
          .where(
            and(
              eq(schema.bankTransactions.organizationId, orgId),
              gte(schema.bankTransactions.date, new Date(first)),
              lte(schema.bankTransactions.date, new Date(last)),
              /*
               * The named account's lines, and the lines that name none. A
               * business with one account imports with nothing chosen; once
               * it adds a second it is asked, and the overlapping month it
               * pulls named the account and went in a second time beside the
               * lines that had none.
               */
              statementAccountId
                ? or(
                    eq(
                      schema.bankTransactions.bankAccountId,
                      statementAccountId,
                    ),
                    isNull(schema.bankTransactions.bankAccountId),
                  )
                : undefined,
            ),
          );
        const held = new Map<string, number>();
        for (const row of already) {
          const k = key(row.date, row.amountCents, row.description);
          held.set(k, (held.get(k) ?? 0) + 1);
        }
        const fresh = parsed.filter((row) => {
          const k = key(row.date, row.amountCents, row.description);
          const left = held.get(k) ?? 0;
          if (left === 0) return true;
          held.set(k, left - 1);
          return false;
        });
        const alreadyImported = parsed.length - fresh.length;
        if (fresh.length === 0) return { alreadyImported, fresh, batch: null };

        const [batch] = await tx
          .insert(schema.bankImports)
          .values({ organizationId: orgId, filename })
          .returning();
        if (!batch) throw new Error("bank import insert returned no row");
        /*
         * In slices, inside the one transaction. A single insert of every line
         * binds five or six parameters a line, and the driver refuses past
         * 65,534 of them: a statement of about eleven thousand lines, well
         * inside the upload cap, failed whole.
         */
        for (let at = 0; at < fresh.length; at += IMPORT_SLICE) {
          await tx.insert(schema.bankTransactions).values(
            fresh.slice(at, at + IMPORT_SLICE).map((row) => ({
              organizationId: orgId,
              importId: batch.id,
              date: row.date,
              description: row.description,
              amountCents: row.amountCents,
              ...(statementAccountId
                ? { bankAccountId: statementAccountId }
                : {}),
            })),
          );
        }
        return { alreadyImported, fresh, batch };
      });
      const { alreadyImported, fresh } = imported;
      if (!imported.batch) {
        return c.json(
          {
            error: `Every line in that file is already here (${alreadyImported}). Nothing was imported twice.`,
            alreadyImported,
            rejected,
          },
          409,
        );
      }

      return c.json(
        {
          bankImport: imported.batch,
          importedCount: fresh.length,
          alreadyImported,
          rejected,
        },
        201,
      );
    },
  );

  ctx.app.get(
    "/api/bank-transactions",
    requireSession(),
    requirePermission({ bookkeeping: ["read"] }),
    proOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const params = listParams(c.req.query());
      const bankAccountId = c.req.query("bankAccountId")?.trim();
      const state = c.req.query("state");

      /** Everything except the matched/unmatched split, which is asked twice. */
      const scope = allConditions([
        eq(schema.bankTransactions.organizationId, orgId),
        searchCondition(BANK_LINES, params.q),
        bankAccountId
          ? eq(schema.bankTransactions.bankAccountId, bankAccountId)
          : undefined,
      ]);
      const where = allConditions([
        scope,
        state === "unmatched"
          ? isNull(schema.bankTransactions.matchedEntryId)
          : state === "matched"
            ? isNotNull(schema.bankTransactions.matchedEntryId)
            : undefined,
      ]);

      /**
       * With what the line was posted against, where it was posted at all.
       *
       * The screen offers an Undo on a line a rule or a categorisation posted
       * and not on one reconciled against an invoice — which it cannot know
       * without this, and would otherwise find out by offering a button that
       * answers 409.
       */
      /*
       * And which statement the line arrived on.
       *
       * `bankTransactions.importId` says of itself that "everything downstream —
       * matching, reconciliation, the screen — already works in terms of an
       * import", and nothing read it: not this route, not a screen, not an undo.
       * A bookkeeper looking at a line could not tell which file it came from or
       * when, and importing the same statement twice is the commonest mistake
       * there is — two identical lines with nothing to tell them apart.
       */
      const listing = db
        .select({
          transaction: schema.bankTransactions,
          entrySource: schema.journalEntries.source,
          importedFrom: schema.bankImports.filename,
          importedAt: schema.bankImports.importedAt,
        })
        .from(schema.bankTransactions)
        .leftJoin(
          schema.journalEntries,
          and(
            eq(
              schema.journalEntries.id,
              schema.bankTransactions.matchedEntryId,
            ),
            eq(schema.journalEntries.organizationId, orgId),
          ),
        )
        .leftJoin(
          schema.bankImports,
          and(
            eq(schema.bankImports.id, schema.bankTransactions.importId),
            eq(schema.bankImports.organizationId, orgId),
          ),
        )
        .where(where)
        .orderBy(...orderByWith(BANK_LINES, params, schema.bankTransactions.id))
        .$dynamic();

      const window = pageWindow(params);
      const [rows, [counted], [unmatched]] = await Promise.all([
        window ? listing.limit(window.limit).offset(window.offset) : listing,
        db
          .select({ total: countExpression })
          .from(schema.bankTransactions)
          .where(where),
        /*
         * How many lines are waiting, whatever the screen is filtered to.
         *
         * It used to be counted off the rows already fetched, which was
         * right while every row was fetched. Paged, that would count the
         * page — and the figure exists to say how much work is left, so a
         * reader on page three would be told there were none.
         *
         * Deliberately outside the matched/unmatched filter and inside the
         * rest: filtering the screen to matched lines does not mean no lines
         * are waiting, but narrowing to one bank account does mean the
         * number should be that account's.
         */
        db
          .select({ total: countExpression })
          .from(schema.bankTransactions)
          .where(
            allConditions([
              scope,
              isNull(schema.bankTransactions.matchedEntryId),
            ]),
          ),
      ]);

      return c.json({
        bankTransactions: rows.map((row) => ({
          ...row.transaction,
          // Null on a line older than the import table, which reads as "we
          // cannot say" rather than as a file with no name.
          importedFrom: row.importedFrom,
          importedAt: row.importedAt,
          undoable:
            (row.entrySource ?? "").startsWith("bank-rule:") ||
            (row.entrySource ?? "").startsWith("bank-category:"),
        })),
        total: counted?.total ?? 0,
        unmatchedCount: unmatched?.total ?? 0,
      });
    },
  );

  ctx.app.get(
    "/api/bank-transactions/suggestions",
    requireSession(),
    requirePermission({ bookkeeping: ["read"] }),
    proOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      // Only documents a line can settle: see `notInBooksCurrency`.
      const books = await baseCurrency(orgId);
      const [bankRows, invoices, payments, bills, billPayments] =
        await Promise.all([
          /**
           * Only the lines that could still be suggested.
           *
           * `suggestMatches` drops a reconciled line anyway, so this is the
           * same answer — but the filter was in JavaScript, after every
           * statement line the business had ever imported had been read and
           * then compared against every open document. Five years of
           * statements is the whole of the cost of this screen, and none of
           * it can produce a suggestion.
           */
          db
            .select()
            .from(schema.bankTransactions)
            .where(
              and(
                eq(schema.bankTransactions.organizationId, orgId),
                isNull(schema.bankTransactions.matchedEntryId),
              ),
            )
            // The newest lines only. The screen has no pages, and after a
            // year's import the older ones wait until these are cleared.
            .orderBy(
              desc(schema.bankTransactions.date),
              desc(schema.bankTransactions.id),
            )
            .limit(SUGGESTED_LINES),
          db
            .select()
            .from(schema.invoices)
            .where(
              and(
                eq(schema.invoices.organizationId, orgId),
                isNull(schema.invoices.deletedAt),
                inArray(schema.invoices.status, ["open", "partial"]),
                eq(schema.invoices.currency, books),
              ),
            ),
          // Grouped, and only for the open invoices above: a year of paid
          // invoices has nothing to offer this screen.
          db
            .select({
              invoiceId: schema.payments.invoiceId,
              total: sumCents(schema.payments.amountCents),
            })
            .from(schema.payments)
            .innerJoin(
              schema.invoices,
              eq(schema.invoices.id, schema.payments.invoiceId),
            )
            .where(
              and(
                eq(schema.payments.organizationId, orgId),
                eq(schema.invoices.organizationId, orgId),
                isNull(schema.invoices.deletedAt),
                inArray(schema.invoices.status, ["open", "partial"]),
              ),
            )
            .groupBy(schema.payments.invoiceId),
          db
            .select()
            .from(schema.bills)
            .where(
              and(
                eq(schema.bills.organizationId, orgId),
                isNull(schema.bills.deletedAt),
                inArray(schema.bills.status, ["open", "partial"]),
                eq(schema.bills.currency, books),
              ),
            ),
          db
            .select({
              billId: schema.billPayments.billId,
              total: sumCents(schema.billPayments.amountCents),
            })
            .from(schema.billPayments)
            .innerJoin(
              schema.bills,
              eq(schema.bills.id, schema.billPayments.billId),
            )
            .where(
              and(
                eq(schema.billPayments.organizationId, orgId),
                eq(schema.bills.organizationId, orgId),
                isNull(schema.bills.deletedAt),
                inArray(schema.bills.status, ["open", "partial"]),
              ),
            )
            .groupBy(schema.billPayments.billId),
        ]);

      const paidOn = new Map(payments.map((row) => [row.invoiceId, row.total]));
      const settledOnBill = new Map(
        billPayments.map((row) => [row.billId, row.total]),
      );

      const open = [
        ...invoices.map((invoice) => ({
          kind: "invoice" as const,
          id: invoice.id,
          number: invoice.number,
          balanceDue: invoiceStatus(
            invoice.totalCents,
            paidOn.get(invoice.id) ?? 0,
          ).balanceDue,
          date: invoice.issueDate,
        })),
        ...bills.map((bill) => ({
          kind: "bill" as const,
          id: bill.id,
          number: bill.number,
          balanceDue: invoiceStatus(
            bill.totalCents,
            settledOnBill.get(bill.id) ?? 0,
          ).balanceDue,
          date: bill.billDate,
        })),
      ];

      return c.json({
        suggestions: suggestMatches(
          bankRows,
          open,
          await recordedThroughBank(orgId, bankRows),
          await inTransitBalance(orgId),
        ),
        // Said, so the screen can say it: a capped list that looks complete
        // is a business wondering why last spring's deposits are never
        // suggested.
        olderLinesWaiting: bankRows.length === SUGGESTED_LINES,
      });
    },
  );

  /**
   * Confirming a match, which is what actually records the money.
   *
   * A statement row on its own is a line from a bank. Confirming it against an
   * invoice records the payment and posts Dr Cash / Cr Accounts Receivable;
   * against a bill it records the payment and clears the payable — so a
   * business that reconciles its bank is a business whose books are up to
   * date, without typing anything twice.
   */
  ctx.app.post(
    "/api/bank-transactions/:id/match",
    requireSession(),
    requirePermission({ bookkeeping: ["update"] }),
    proOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const id = c.req.param("id") ?? "";
      if (!isUuid(id)) return c.json({ error: "not found" }, 404);
      const body = await c.req.json().catch(() => ({}));

      const [bankRow] = await db
        .select()
        .from(schema.bankTransactions)
        .where(
          and(
            eq(schema.bankTransactions.id, id),
            eq(schema.bankTransactions.organizationId, orgId),
          ),
        )
        .limit(1);
      if (!bankRow) return c.json({ error: "not found" }, 404);
      if (bankRow.matchedEntryId) {
        return c.json({ error: "already reconciled" }, 409);
      }
      if (bankRow.pending) {
        /**
         * The same refusal the rule engine has always made, for the same
         * reason: a provisional line's amount and words can both still change,
         * so posting against one posts a figure the bank has not committed to.
         * The feed then rewrites the line when it settles, and the statement
         * and the ledger disagree with nothing saying they ever agreed.
         */
        return c.json(
          {
            error:
              "your bank still calls that provisional — it can be matched once it settles",
          },
          409,
        );
      }

      if (asFlag(body.payout, "payout", false))
        return matchPayout(c, orgId, bankRow);
      if (body.entryId) {
        return matchRecorded(
          c,
          orgId,
          bankRow,
          asText(body.entryId, "entryId"),
        );
      }
      return body.billId
        ? matchBill(c, orgId, bankRow, asText(body.billId, "billId"))
        : matchInvoice(c, orgId, bankRow, asText(body.invoiceId, "invoiceId"));
    },
  );
}

type BankRow = typeof schema.bankTransactions.$inferSelect;

/** An account a statement line could have come through. */
const throughBank = sql`(${schema.accounts.isBank} or ${schema.accounts.code} = ${CORE_ACCOUNTS.bank.code})`;

/**
 * Entries that moved money through one bank account and that no statement
 * line has claimed yet, near the dates of the lines being asked about.
 */
async function recordedThroughBank(
  orgId: string,
  rows: { date: Date }[],
): Promise<Recorded[]> {
  if (rows.length === 0) return [];
  // Folded, not spread: Math.min(...times) overflows the stack on a long list.
  let first = Number.POSITIVE_INFINITY;
  let last = Number.NEGATIVE_INFINITY;
  for (const row of rows) {
    const t = row.date.getTime();
    if (t < first) first = t;
    if (t > last) last = t;
  }
  const from = new Date(first - RECORDED_WINDOW_MS);
  const to = new Date(last + RECORDED_WINDOW_MS);
  const found = await db
    .select({
      id: schema.journalEntries.id,
      memo: schema.journalEntries.memo,
      date: schema.journalEntries.postedAt,
      net: sql<string>`sum(${schema.journalLines.debitCents} - ${schema.journalLines.creditCents})::bigint`,
    })
    .from(schema.journalLines)
    .innerJoin(
      schema.journalEntries,
      eq(schema.journalLines.entryId, schema.journalEntries.id),
    )
    .innerJoin(
      schema.accounts,
      eq(schema.journalLines.accountId, schema.accounts.id),
    )
    .where(
      and(
        eq(schema.journalEntries.organizationId, orgId),
        eq(schema.accounts.organizationId, orgId),
        throughBank,
        sql`${schema.journalEntries.postedAt} between ${at(from)} and ${at(to)}`,
        sql`not exists (select 1 from ${schema.bankTransactions}
          where ${schema.bankTransactions.matchedEntryId} = ${schema.journalEntries.id})`,
      ),
    )
    .groupBy(schema.journalEntries.id)
    // One bank line: a transfer between two banks is not a payment.
    .having(sql`count(*) = 1`);
  return found.map((row) => ({
    id: row.id,
    memo: row.memo ?? "",
    netCents: Number(row.net),
    date: row.date,
  }));
}

/** What Payments in Transit holds now. */
async function inTransitBalance(orgId: string): Promise<number> {
  const [row] = await db
    .select({
      net: sql<string>`coalesce(sum(${schema.journalLines.debitCents} - ${schema.journalLines.creditCents}), 0)::bigint`,
    })
    .from(schema.journalLines)
    .innerJoin(
      schema.accounts,
      eq(schema.journalLines.accountId, schema.accounts.id),
    )
    .where(
      and(
        eq(schema.accounts.organizationId, orgId),
        eq(schema.accounts.code, CORE_ACCOUNTS.inTransit.code),
      ),
    );
  return Number(row?.net ?? 0);
}

/**
 * A card processor's payout, arriving at the bank.
 *
 * The sales it pays out were posted when they were made, into Payments in
 * Transit; this moves the money from there to the bank the line is on. It is
 * not income, and categorising it as sales — the only way to clear it before —
 * counted every card sale twice.
 */
async function matchPayout(c: RouteContext, orgId: string, bankRow: BankRow) {
  if (bankRow.amountCents <= 0) {
    return c.json({ error: "a payout is money in" }, 400);
  }
  if (bankRow.amountCents > (await inTransitBalance(orgId))) {
    return c.json(
      {
        error:
          "Payments in Transit does not hold that much, so this is not a payout of card sales the books know about",
      },
      400,
    );
  }
  const [bank, transit] = await Promise.all([
    bankRow.bankAccountId ?? bankAccountFor(orgId),
    ensureAccount(orgId, CORE_ACCOUNTS.inTransit),
  ]);
  const done = await claimed(() =>
    db.transaction(async (tx) => {
      const posted = await postJournalEntry(
        orgId,
        bankRow.description
          ? `Payout: ${bankRow.description}`
          : "Payout from the card processor",
        `bank-payout:${bankRow.id}`,
        [
          { accountId: bank, debitCents: bankRow.amountCents },
          { accountId: transit, creditCents: bankRow.amountCents },
        ],
        bankRow.date,
        { tx, day: true },
      );
      await claimLine(tx, bankRow, posted.id);
      return posted;
    }),
  );
  if (!done) return c.json({ error: "already reconciled" }, 409);
  return c.json({ journalEntryId: done.id }, 201);
}

/**
 * A line that is the bank's record of a payment the books already have.
 *
 * Nothing is posted for the payment — it was posted when it was recorded. The
 * line is marked as its record, so it stops waiting. If the payment went to a
 * different bank account than the one this line is on, which is what happens
 * when a transfer was recorded before the bank was connected, it is moved
 * across, so this bank's balance shows what its statement shows.
 */
async function matchRecorded(
  c: RouteContext,
  orgId: string,
  bankRow: BankRow,
  entryId: string,
) {
  if (!isUuid(entryId)) return c.json({ error: "payment not found" }, 404);
  const lines = await db
    .select({
      accountId: schema.journalLines.accountId,
      debitCents: schema.journalLines.debitCents,
      creditCents: schema.journalLines.creditCents,
      memo: schema.journalEntries.memo,
    })
    .from(schema.journalLines)
    .innerJoin(
      schema.journalEntries,
      eq(schema.journalLines.entryId, schema.journalEntries.id),
    )
    .innerJoin(
      schema.accounts,
      eq(schema.journalLines.accountId, schema.accounts.id),
    )
    .where(
      and(
        eq(schema.journalEntries.id, entryId),
        eq(schema.journalEntries.organizationId, orgId),
        throughBank,
      ),
    );
  const [line] = lines;
  if (!line || lines.length !== 1) {
    return c.json({ error: "payment not found" }, 404);
  }
  if (line.debitCents - line.creditCents !== bankRow.amountCents) {
    return c.json(
      { error: "that payment is not the amount on this line" },
      400,
    );
  }
  const bank = bankRow.bankAccountId;
  const done = await claimed(() =>
    db.transaction(async (tx) => {
      /*
       * Asked with the payment locked, so two lines confirmed at once cannot
       * both find it free. Asked before the transaction, the same deposit
       * brought in by a file and by a feed was claimed by both copies, and
       * each moved it to the bank again.
       */
      await tx
        .select({ id: schema.journalEntries.id })
        .from(schema.journalEntries)
        .where(eq(schema.journalEntries.id, entryId))
        .for("update");
      const [taken] = await tx
        .select({ id: schema.bankTransactions.id })
        .from(schema.bankTransactions)
        .where(eq(schema.bankTransactions.matchedEntryId, entryId))
        .limit(1);
      if (taken) return "taken" as const;
      await claimLine(tx, bankRow, entryId);
      if (bank && bank !== line.accountId) {
        const amount = Math.abs(bankRow.amountCents);
        const moneyIn = bankRow.amountCents > 0;
        await postJournalEntry(
          orgId,
          `${line.memo ?? "Payment"}, moved to the bank it went through`,
          `bank-rehome:${bankRow.id}`,
          moneyIn
            ? [
                { accountId: bank, debitCents: amount },
                { accountId: line.accountId, creditCents: amount },
              ]
            : [
                { accountId: line.accountId, debitCents: amount },
                { accountId: bank, creditCents: amount },
              ],
          bankRow.date,
          { tx, day: true },
        );
      }
      return true;
    }),
  );
  if (done === "taken") {
    return c.json(
      { error: "another statement line is already that payment's record" },
      409,
    );
  }
  if (!done) return c.json({ error: "already reconciled" }, 409);
  return c.json({ journalEntryId: entryId }, 201);
}

/**
 * A statement line settles only a document in the books' own currency.
 *
 * A line has no currency: it is a figure from a bank account the books keep
 * in their own. Matched to a euro invoice, a deposit of 110.00 dollars was
 * recorded as 110.00 euros paid on it, and the receivable was credited 110.00
 * when the invoice had put 121.00 there. How many euros a deposit settled is
 * not something the line says, so the payment is recorded on the document,
 * where the rate is asked for, and the line is then matched to that payment.
 */
async function notInBooksCurrency(
  c: RouteContext,
  orgId: string,
  currency: string,
) {
  if (currency === (await baseCurrency(orgId))) return null;
  return c.json(
    {
      error: `that is in ${currency}: record the payment on it, then match this line to that payment`,
    },
    409,
  );
}

/** Money in, settling an invoice. */
async function matchInvoice(
  c: RouteContext,
  orgId: string,
  bankRow: BankRow,
  invoiceId: string,
) {
  if (bankRow.amountCents <= 0) {
    return c.json({ error: "only money in can settle an invoice" }, 400);
  }
  if (!isUuid(invoiceId)) return c.json({ error: "invoice not found" }, 404);

  const [invoice] = await db
    .select()
    .from(schema.invoices)
    .where(
      and(
        eq(schema.invoices.id, invoiceId),
        eq(schema.invoices.organizationId, orgId),
        isNull(schema.invoices.deletedAt),
      ),
    )
    .limit(1);
  if (!invoice) return c.json({ error: "invoice not found" }, 404);
  /*
   * Nothing is owed on a void or a draft.
   *
   * Nothing asked, and the status written below was worked out from the money
   * alone, so a statement line matched to a void invoice credited a receivable
   * the void had already reversed and then marked the invoice paid, un-voiding
   * it. Asked here for the answer, and again under the lock for the race.
   */
  if (invoice.status === "void" || invoice.status === "draft") {
    return c.json(
      { error: `that invoice is ${invoice.status}, so nothing is owed on it` },
      409,
    );
  }
  const foreign = await notInBooksCurrency(c, orgId, invoice.currency);
  if (foreign) return foreign;

  const paidAlready = (
    await db
      .select({ amountCents: schema.payments.amountCents })
      .from(schema.payments)
      .where(eq(schema.payments.invoiceId, invoice.id))
  ).reduce((sum, row) => sum + row.amountCents, 0);
  /**
   * And what a credit note has already settled.
   *
   * The guard counted only money, so an invoice half settled by a credit note
   * would take a payment for the whole of it — a receivable driven negative,
   * and a customer's account saying the business owes them.
   */
  const creditedAlready =
    (await creditedAgainst(orgId, [invoice.id])).get(invoice.id) ?? 0;
  if (
    paidAlready + creditedAlready + bankRow.amountCents >
    invoice.totalCents
  ) {
    return c.json(
      { error: "that is more than this invoice has left to pay" },
      400,
    );
  }

  // The bank the line came out of — it is a line on that bank's statement.
  // This debited Cash, so the bank's own balance never showed a receipt
  // matched from its own statement.
  const [cash, receivable] = await Promise.all([
    bankRow.bankAccountId ?? bankAccountFor(orgId),
    ensureAccount(orgId, CORE_ACCOUNTS.accountsReceivable),
  ]);

  /*
   * The payment, the entry, the invoice's status and the line's match, in one
   * commit. A statement line carries its own date, so this posts into whatever
   * period the bank says the money moved in — and the payment row used to be
   * written and committed first, leaving an invoice marked paid, a statement
   * line marked reconciled, and nothing in the books to reconcile it against.
   */
  const done = await claimed(() =>
    db.transaction(async (tx) => {
      /*
       * The payments asked again with the invoice's row locked. Two statement
       * lines matched to one invoice together both passed the check above,
       * and the receivable went below nothing by the whole invoice.
       */
      const [locked] = await tx
        .select({ status: schema.invoices.status })
        .from(schema.invoices)
        .where(eq(schema.invoices.id, invoice.id))
        .for("update");
      if (locked?.status === "void" || locked?.status === "draft") {
        return "not owed" as const;
      }
      const paidNow = (
        await tx
          .select({ amountCents: schema.payments.amountCents })
          .from(schema.payments)
          .where(eq(schema.payments.invoiceId, invoice.id))
      ).reduce((sum, row) => sum + row.amountCents, 0);
      if (
        paidNow + creditedAlready + bankRow.amountCents >
        invoice.totalCents
      ) {
        return false as const;
      }
      const { status } = invoiceStatus(
        invoice.totalCents,
        paidNow + bankRow.amountCents,
        creditedAlready,
      );
      const [made] = await tx
        .insert(schema.payments)
        .values({
          organizationId: orgId,
          invoiceId: invoice.id,
          amountCents: bankRow.amountCents,
          method: "bank",
          gatewayRef: `bank-transaction:${bankRow.id}`,
        })
        .returning();
      if (!made) throw new Error("payment insert returned no row");

      const posted = await postJournalEntry(
        orgId,
        `Payment for ${invoice.number}`,
        `payment:${made.id}`,
        [
          { accountId: cash, debitCents: bankRow.amountCents },
          { accountId: receivable, creditCents: bankRow.amountCents },
        ],
        bankRow.date,
        { tx, day: true },
      );

      await tx
        .update(schema.invoices)
        .set({ status, updatedAt: new Date() })
        .where(eq(schema.invoices.id, invoice.id));
      await claimLine(tx, bankRow, posted.id);

      return { payment: made, entry: posted, status };
    }),
  );
  if (done === null) return c.json({ error: "already reconciled" }, 409);
  if (done === "not owed") {
    return c.json(
      { error: "that invoice was voided, so nothing is owed on it" },
      409,
    );
  }
  if (!done) {
    return c.json(
      { error: "that is more than this invoice has left to pay" },
      400,
    );
  }
  const { payment, entry, status } = done;

  return c.json({ payment, status, journalEntryId: entry.id }, 201);
}

/**
 * Money out, settling a bill.
 *
 * The suggestion screen offers bills as well as invoices, so this exists for
 * the same reason the screen does: a payment to a supplier that shows on the
 * statement and nowhere in the books is the thing reconciliation is for.
 */
async function matchBill(
  c: RouteContext,
  orgId: string,
  bankRow: BankRow,
  billId: string,
) {
  if (bankRow.amountCents >= 0) {
    return c.json({ error: "only money out can settle a bill" }, 400);
  }
  if (!isUuid(billId)) return c.json({ error: "bill not found" }, 404);

  const [bill] = await db
    .select()
    .from(schema.bills)
    .where(
      and(
        eq(schema.bills.id, billId),
        eq(schema.bills.organizationId, orgId),
        isNull(schema.bills.deletedAt),
      ),
    )
    .limit(1);
  if (!bill) return c.json({ error: "bill not found" }, 404);
  if (bill.status === "draft") {
    return c.json({ error: "approve the bill before paying it" }, 409);
  }
  // A void bill is owed nothing either, and paying it wrote it back as paid.
  if (bill.status === "void") {
    return c.json(
      { error: "that bill is void, so nothing is owed on it" },
      409,
    );
  }
  const foreign = await notInBooksCurrency(c, orgId, bill.currency);
  if (foreign) return foreign;

  const amountCents = Math.abs(bankRow.amountCents);
  /**
   * Everything that has settled it, money and supplier credits alike.
   *
   * `settledOn` is the one answer to "how much is left", shared with the bill
   * screen and the payment route. Counting only the payments here let a bill
   * part-settled by a credit note take a payment for the whole of it, which
   * drives the payable negative and says the supplier owes the business
   * money.
   */
  const paidAlready = await settledOn(bill.id);
  if (paidAlready + amountCents > bill.totalCents) {
    return c.json(
      { error: "that is more than this bill has left to pay" },
      400,
    );
  }

  const [payable, cash] = await Promise.all([
    ensureAccount(orgId, CORE_ACCOUNTS.accountsPayable),
    // The bank the line came out of, as for an invoice above.
    bankRow.bankAccountId ?? bankAccountFor(orgId),
  ]);

  // One commit, for the reason the invoice side above is one: a supplier shown
  // as paid and a statement line shown as reconciled, with nothing in the books.
  const done = await claimed(() =>
    db.transaction(async (tx) => {
      /*
       * Asked again under the bill's lock. Two statement lines matched to one
       * bill together both passed the check above and both paid it in full.
       */
      const { settled, status: now } = await lockedSettlement(tx, bill.id);
      // And voided since it was read: the lock is what makes that answer hold.
      if (now === "void" || now === "draft") return "not owed" as const;
      if (settled + amountCents > bill.totalCents) return false as const;
      const { status } = invoiceStatus(bill.totalCents, settled + amountCents);
      const [made] = await tx
        .insert(schema.billPayments)
        .values({
          organizationId: orgId,
          billId: bill.id,
          amountCents,
          paidAt: bankRow.date,
          method: "bank",
          reference: `bank-transaction:${bankRow.id}`,
        })
        .returning();
      if (!made) throw new Error("bill payment insert returned no row");

      const posted = await postJournalEntry(
        orgId,
        `Paid bill ${bill.number ?? bill.id.slice(0, 8)}`,
        `bill-payment:${made.id}`,
        [
          { accountId: payable, debitCents: amountCents },
          { accountId: cash, creditCents: amountCents },
        ],
        bankRow.date,
        { tx, day: true },
      );

      await tx
        .update(schema.bills)
        .set({ status, updatedAt: new Date() })
        .where(eq(schema.bills.id, bill.id));
      await claimLine(tx, bankRow, posted.id);

      return { payment: made, entry: posted, status };
    }),
  );
  if (done === null) {
    return c.json({ error: "already reconciled" }, 409);
  }
  if (done === "not owed") {
    return c.json(
      { error: "that bill was voided, so nothing is owed on it" },
      409,
    );
  }
  if (!done) {
    return c.json(
      { error: "that is more than this bill has left to pay" },
      400,
    );
  }
  const { payment, entry, status } = done;

  return c.json({ payment, status, journalEntryId: entry.id }, 201);
}
