import {
  activeOrganizationId,
  requirePermission,
  requireSession,
} from "@sentrello/auth/hono";
import {
  and,
  db,
  desc,
  eq,
  gte,
  ilike,
  isNull,
  lte,
  schema,
  sql,
} from "@sentrello/db";
import { baseCurrency } from "@sentrello/db/currency";
import { dayIn } from "@sentrello/db/day";
import {
  accountingValues,
  CORE_ACCOUNTS,
  ensureAccount,
  postJournalEntry,
  reverseJournalEntries,
  taggingFrom,
} from "@sentrello/db/ledger";
import { sumCents } from "@sentrello/db/money";
import {
  asIdOrNothing,
  asTextOrNothing,
  fits,
  MOST_A_COLUMN_HOLDS,
  RequestFieldError,
} from "@sentrello/db/request-values";
import { asText } from "@sentrello/db/text-columns";
import { dayFrom, demandDate, timezoneFor } from "@sentrello/db/timezone";
import type { ModuleContext, RouteContext } from "@sentrello/module-sdk";
import type { AccountType } from "./chart";
import { isUuid, ownedAccount, ownedAccountOfType } from "./chart";

/**
 * Money in and money out, where no invoice was involved.
 *
 * A row here is what somebody typed; the journal entry it posts is what the
 * books say. Both exist because they answer different questions — "what did I
 * record on Tuesday" and "what do I owe" — and because a receipt has to hang
 * off something a person recognises.
 *
 * Every write goes through the ledger. A transaction that failed to post would
 * be money that appears on this screen and in no report, which is the worst
 * kind of wrong: it looks recorded.
 */

export const TRANSACTION_KINDS = ["income", "expense"] as const;
export type TransactionKind = (typeof TRANSACTION_KINDS)[number];

/**
 * The two lines an amount becomes.
 *
 * Money out debits what it was spent on and credits the account it left;
 * money in debits the account it arrived in and credits what earned it. Kept
 * as a pure function so the direction can be tested without a database — it is
 * the one thing here that being wrong would silently invert a business's
 * profit.
 */
export function postingsFor(
  kind: TransactionKind,
  categoryAccountId: string,
  paidThroughAccountId: string,
  amountCents: number,
  /**
   * Which part of the business it belongs to.
   *
   * On the income or expense line only, never on the bank side. A job did not
   * receive the cash — the business did — and tagging the bank line would make
   * every class's balance sheet claim a share of one bank account.
   */
  tagging: { classId: string | null; locationId: string | null } = {
    classId: null,
    locationId: null,
  },
): {
  accountId: string;
  debitCents?: number;
  creditCents?: number;
  classId?: string | null;
  locationId?: string | null;
}[] {
  return kind === "expense"
    ? [
        { accountId: categoryAccountId, debitCents: amountCents, ...tagging },
        { accountId: paidThroughAccountId, creditCents: amountCents },
      ]
    : [
        { accountId: paidThroughAccountId, debitCents: amountCents },
        { accountId: categoryAccountId, creditCents: amountCents, ...tagging },
      ];
}

/** What the journal calls this transaction, so a correction can find it. */
export function sourceOf(kind: TransactionKind, id: string): string {
  // `expense:` rather than `transaction:` because expenses recorded before
  // this module existed are already in the ledger under that name, and a
  // correction has to find those too.
  return `${kind}:${id}`;
}

/**
 * A date the caller supplied, or the business's today. Nonsense is refused.
 *
 * "Nonsense" includes the 30th of February, which `new Date` rolls forward to
 * the 2nd of March rather than refusing — and the date on a transaction is the
 * date its journal entry is posted under, so a rolled day books the money into
 * a month nobody chose and every report after it agrees.
 *
 * A *day*, both ways. Nothing supplied used to mean `new Date()`, the instant
 * the row was written: money spent at seven in the evening in New York was
 * posted on the following day, and on the last evening of a month it landed in
 * a month the business had not traded in. `today` is the business's, from
 * `dayIn` — the caller knows which business, this does not.
 */
export function parseDate(
  value: unknown,
  today: Date,
  field = "occurredAt",
): Date | null {
  if (value === undefined || value === null || value === "") return today;
  // A list or an object is refused naming the field, not read as unreadable.
  return dayFrom(asTextOrNothing(value, field));
}

async function defaultCategory(
  orgId: string,
  kind: TransactionKind,
): Promise<string> {
  return ensureAccount(
    orgId,
    kind === "expense"
      ? CORE_ACCOUNTS.generalExpense
      : { code: "4200", name: "Other Income", type: "income" },
  );
}

/**
 * The kind of account each side of the ledger is categorised to.
 *
 * `defaultCategory` above has always chosen correctly when the caller names no
 * account. This is the same rule for the case where they do.
 */
const CATEGORY_TYPE = {
  expense: "expense",
  income: "income",
} as const satisfies Record<TransactionKind, AccountType>;

/**
 * Said in the words of the thing being recorded rather than the ledger's.
 *
 * "unknown account" is what an id from another business gets, and it would be
 * a lie here: the account exists and is theirs. Somebody categorising a
 * courier fee to Cash needs to be told which drawer it belongs in, not that
 * the drawer is missing.
 */
const CATEGORY_ERROR = {
  expense: "money out must be categorised to an expense account",
  income: "money in must be categorised to an income account",
} as const satisfies Record<TransactionKind, string>;

/** Which contact it was with, if the caller named one this business owns. */
async function ownedContact(
  orgId: string,
  contactId: unknown,
): Promise<string | null> {
  // Nothing is nothing; anything that is not an id, or not one of ours, is
  // refused. Both used to be stored as no contact, answered 200.
  const wanted = asIdOrNothing(contactId, "contactId");
  if (!wanted) return null;
  const [row] = await db
    .select({ id: schema.contacts.id })
    .from(schema.contacts)
    .where(
      and(
        eq(schema.contacts.id, wanted),
        eq(schema.contacts.organizationId, orgId),
      ),
    )
    .limit(1);
  if (!row) {
    throw new RequestFieldError(
      "contactId",
      "contactId is not a contact of yours",
    );
  }
  return row.id;
}

/**
 * Recording money moving, once, for every caller that can do it.
 *
 * Both endpoints below land here rather than each doing their own insert and
 * their own posting: two paths that write the books are two chances for one of
 * them to skip the journal, and a transaction that never reached the ledger
 * shows on the screen and in no report.
 */
export async function createTransaction(
  orgId: string,
  body: Record<string, unknown>,
): Promise<
  { transaction: typeof schema.transactions.$inferSelect } | { error: string }
> {
  const kind = asText(body.kind, "kind", "expense") as TransactionKind;
  if (!(TRANSACTION_KINDS as readonly string[]).includes(kind)) {
    return { error: "kind must be income or expense" };
  }
  const amountCents = body.amountCents;
  if (!Number.isInteger(amountCents) || (amountCents as number) <= 0) {
    return { error: "amountCents must be a positive whole number of cents" };
  }
  /*
   * And small enough for the column that holds it.
   *
   * `amount_cents` is a Postgres `integer`, so anything past 2^31−1 cents —
   * about $21.4m — is refused by the database with an error, which arrived
   * as a 500 and "something went wrong". A single transaction that large is
   * a typo or a client sending the wrong units, and either deserves a
   * sentence rather than a crash.
   */
  if ((amountCents as number) > MOST_A_COLUMN_HOLDS) {
    return {
      error: `amountCents comes to ${amountCents}, and the most one record can hold is 2,147,483,647 — check the units.`,
    };
  }
  const occurredAt = parseDate(
    body.occurredAt ?? body.spentAt,
    dayIn(new Date(), await timezoneFor(orgId)),
  );
  if (!occurredAt) return { error: "unreadable date" };

  /**
   * Both accounts are ids the caller supplied, so both are checked against
   * this business before a single line is posted: an id belonging to another
   * tenant must never become a journal line here.
   *
   * The category is also checked for *kind*. Money out is categorised to an
   * expense account and money in to an income account; anything else balances
   * and then vanishes from the profit and loss, which reports those two types
   * and no others. See `ownedAccountOfType`.
   */
  if (
    body.accountId &&
    !(await ownedAccountOfType(
      orgId,
      asText(body.accountId, "accountId"),
      [CATEGORY_TYPE[kind]],
      {},
    ))
  ) {
    return { error: CATEGORY_ERROR[kind] };
  }
  if (
    body.paidThroughAccountId &&
    !(await ownedAccount(
      orgId,
      asText(body.paidThroughAccountId, "paidThroughAccountId"),
      {},
    ))
  ) {
    return { error: "unknown account" };
  }

  /**
   * The class and location, both checked before anything is written.
   *
   * Refused as a pair: a request naming a location that is not this business's
   * should not quietly post with the class it did get right.
   */
  const tags = await taggingFrom(orgId, body);
  if ("error" in tags) return { error: tags.error };
  const tagging = tags;

  /*
   * The business's own money, and only that.
   *
   * The column defaulted to USD and the caller could name anything, while the
   * amount below is posted into the journal at face value with no conversion —
   * so a cash expense on a Canadian instance was recorded as a dollar one, and a
   * caller that said `EUR` put euro cents into the books as base cents. The
   * trial balance, the profit and loss and every return built on them were then
   * out by the exchange rate, with nothing anywhere disagreeing.
   *
   * Refused rather than converted, because this record carries no rate: an
   * invoice and a bill each have a `rateMicro` column fixed at the moment they
   * were raised, and this table has nothing to hold one. A purchase in another
   * currency is a bill, which is also where somebody wants it — with the
   * supplier, the rate and the tax on it.
   */
  const base = await baseCurrency(orgId);
  const currency =
    asText(body.currency, "currency").trim().toUpperCase() || base;
  if (currency !== base) {
    return {
      error: `Your books are kept in ${base}, and this record cannot carry an exchange rate. Enter it in ${base}, or record it as a bill — a bill keeps the rate it was raised at.`,
    };
  }

  const [categoryAccountId, paidThroughAccountId] = await Promise.all([
    body.accountId
      ? Promise.resolve(asText(body.accountId, "accountId"))
      : defaultCategory(orgId, kind),
    body.paidThroughAccountId
      ? Promise.resolve(
          asText(body.paidThroughAccountId, "paidThroughAccountId"),
        )
      : ensureAccount(orgId, CORE_ACCOUNTS.cash),
  ]);

  const [row] = await db
    .insert(schema.transactions)
    .values({
      organizationId: orgId,
      kind,
      accountId: categoryAccountId,
      paidThroughAccountId,
      contactId: await ownedContact(orgId, body.contactId),
      amountCents: amountCents as number,
      currency,
      occurredAt,
      reference: asTextOrNothing(body.reference, "reference"),
      method: asTextOrNothing(body.method, "method"),
      description:
        body.description !== undefined && body.description !== null
          ? asTextOrNothing(body.description, "description")
          : asTextOrNothing(body.vendor, "vendor"),
      // Not the body's: a receipt is attached by uploading it, and a key
      // typed in here named any stored file, another business's included.
      // Only against fields this business defined; anything else is dropped
      // rather than written onto the record for ever.
      customValues: await accountingValues(orgId, "transaction", body.custom),
    })
    .returning();
  if (!row) throw new Error("transaction insert returned no row");

  await postJournalEntry(
    orgId,
    memoFor(kind, row.description),
    sourceOf(kind, row.id),
    postingsFor(
      kind,
      categoryAccountId,
      paidThroughAccountId,
      row.amountCents,
      tagging,
    ),
    occurredAt,
    // A typed date, or today where the business is: a day either way.
    { day: true },
  );
  return { transaction: row };
}

/** What the entry is called in the journal. */
export function memoFor(
  kind: TransactionKind,
  description: string | null,
): string {
  const label = kind === "expense" ? "Expense" : "Income";
  return description ? `${label} — ${description}` : label;
}

export function registerTransactions(ctx: ModuleContext) {
  ctx.app.get(
    "/api/transactions",
    requireSession(),
    requirePermission({ bookkeeping: ["read"] }),
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const kind = c.req.query("kind");
      // Refused rather than ignored: a period parameter that could not be read
      // used to drop out of the filter, which answers a question about March
      // with the whole book and looks like a list rather than a mistake.
      const fromParam = c.req.query("from");
      const toParam = c.req.query("to");
      const from = fromParam ? demandDate(fromParam) : undefined;
      const to = toParam ? demandDate(toParam) : undefined;

      // By what it says on the line: "Screwfix", "diesel", a reference number
      // off a statement. Searching in the browser means fetching a year of
      // entries to look through them.
      const q = (c.req.query("q") ?? "").trim();

      const where = and(
        eq(schema.transactions.organizationId, orgId),
        ...(kind && (TRANSACTION_KINDS as readonly string[]).includes(kind)
          ? [eq(schema.transactions.kind, kind)]
          : []),
        ...(from ? [gte(schema.transactions.occurredAt, from)] : []),
        ...(to ? [lte(schema.transactions.occurredAt, to)] : []),
        ...(q ? [ilike(schema.transactions.description, `%${q}%`)] : []),
      );

      const rows = await db
        .select()
        .from(schema.transactions)
        .where(where)
        .orderBy(desc(schema.transactions.occurredAt));

      /**
       * What the rows on screen come to.
       *
       * The figure somebody is actually after when they filter to "fuel, this
       * quarter" — and adding it up by hand off the screen is how a business
       * gets a different answer every time it asks.
       */
      const [totals] = await db
        .select({
          inCents: sumCents(sql`
            case when ${schema.transactions.kind} = 'income'
              and ${schema.transactions.reversedAt} is null
              then ${schema.transactions.amountCents} else 0 end
          `),
          outCents: sumCents(sql`
            case when ${schema.transactions.kind} = 'expense'
              and ${schema.transactions.reversedAt} is null
              then ${schema.transactions.amountCents} else 0 end
          `),
        })
        .from(schema.transactions)
        .where(where);

      return c.json({
        transactions: rows,
        totals: {
          inCents: totals?.inCents ?? 0,
          outCents: totals?.outCents ?? 0,
          netCents: (totals?.inCents ?? 0) - (totals?.outCents ?? 0),
        },
      });
    },
  );

  ctx.app.post(
    "/api/transactions",
    requireSession(),
    requirePermission({ bookkeeping: ["create"] }),
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const result = await createTransaction(orgId, await c.req.json());
      return "error" in result
        ? c.json({ error: result.error }, 400)
        : c.json({ transaction: result.transaction }, 201);
    },
  );

  /**
   * Recording an expense, under the name the rest of the product calls it.
   *
   * The same store and the same posting as a transaction of kind expense —
   * this endpoint predates the module and is what a customer's own scripts
   * call, so it keeps working rather than being a second way to write the
   * books.
   */
  ctx.app.post(
    "/api/expenses",
    requireSession(),
    requirePermission({ bookkeeping: ["create"] }),
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const result = await createTransaction(orgId, {
        ...(await c.req.json()),
        kind: "expense",
      });
      if ("error" in result) return c.json({ error: result.error }, 400);
      const row = result.transaction;
      return c.json(
        {
          expense: {
            id: row.id,
            accountId: row.accountId,
            amountCents: row.amountCents,
            vendor: row.description,
            receiptFileKey: row.receiptFileKey,
            spentAt: row.occurredAt,
            // A field the business defined and the response never returned is
            // a field nobody can see they filled in.
            customValues: row.customValues,
          },
        },
        201,
      );
    },
  );

  /**
   * Editing one is undoing it and recording it again.
   *
   * Anything that changes what the books say — the amount, either account, the
   * date — is a correction, and a correction in double-entry is a reversal
   * followed by the new entry. Wording, references and receipts change in
   * place, because none of them is a figure.
   */
  ctx.app.patch(
    "/api/transactions/:id",
    requireSession(),
    requirePermission({ bookkeeping: ["update"] }),
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const id = c.req.param("id") ?? "";
      if (!isUuid(id)) return c.json({ error: "not found" }, 404);

      const [existing] = await db
        .select()
        .from(schema.transactions)
        .where(
          and(
            eq(schema.transactions.id, id),
            eq(schema.transactions.organizationId, orgId),
          ),
        )
        .limit(1);
      if (!existing) return c.json({ error: "not found" }, 404);
      if (existing.reversedAt) {
        return c.json({ error: "this transaction was undone" }, 409);
      }

      /*
       * A transfer moves money between two of the business's own accounts,
       * written by the banking screens, and this edit speaks only of income
       * and expense: the account it would check against has no type for one,
       * so every correction was refused with no reason given. Undo reverses a
       * transfer properly; recording it again is the correction.
       */
      if (!(TRANSACTION_KINDS as readonly string[]).includes(existing.kind)) {
        return c.json(
          {
            error:
              "a transfer is corrected by undoing it and recording it again",
          },
          409,
        );
      }

      const body = await c.req.json();
      /*
       * The two things an edit cannot change, refused by name. Each answered
       * 200 and stayed as it was, so a caller was told an expense had become
       * income, or a dollar figure a euro one, when nothing had moved.
       */
      if (body.kind !== undefined && body.kind !== existing.kind) {
        return c.json(
          {
            error:
              "kind is fixed: which way the money went decides the posting — undo this one and record the other",
          },
          400,
        );
      }
      if (
        body.currency !== undefined &&
        asText(body.currency, "currency").trim().toUpperCase() !==
          existing.currency
      ) {
        return c.json(
          {
            error: `currency is fixed: these books are kept in ${existing.currency}, and another currency is a bill, not an edit`,
          },
          400,
        );
      }
      if (
        body.amountCents !== undefined &&
        (!Number.isInteger(body.amountCents) || body.amountCents <= 0)
      ) {
        return c.json(
          { error: "amountCents must be a positive whole number of cents" },
          400,
        );
      }
      // The same ceiling a new one has; an edit was the way round it.
      if (body.amountCents !== undefined) fits(body.amountCents, "amountCents");
      // Recategorising has the same rule as categorising: an expense moved
      // onto an asset account would balance and then disappear from the
      // profit and loss. The kind is the row's own and cannot be edited.
      const kind = existing.kind as TransactionKind;
      if (
        body.accountId &&
        !(await ownedAccountOfType(
          orgId,
          body.accountId,
          [CATEGORY_TYPE[kind]],
          // A correction keeps what it already posts to, archived or not.
          { keeping: [existing.accountId] },
        ))
      ) {
        return c.json({ error: CATEGORY_ERROR[kind] }, 400);
      }
      if (
        body.paidThroughAccountId &&
        !(await ownedAccount(orgId, body.paidThroughAccountId, {
          keeping: [existing.paidThroughAccountId],
        }))
      ) {
        return c.json({ error: "unknown account" }, 400);
      }
      const askedOccurredAt =
        body.occurredAt === undefined
          ? undefined
          : parseDate(
              body.occurredAt,
              dayIn(new Date(), await timezoneFor(orgId)),
            );
      if (askedOccurredAt === null) {
        return c.json({ error: "unreadable date" }, 400);
      }
      const askedAccountId = body.accountId
        ? asText(body.accountId, "accountId")
        : undefined;
      const askedPaidThrough = body.paidThroughAccountId
        ? asText(body.paidThroughAccountId, "paidThroughAccountId")
        : undefined;

      // Before the transaction: it reads on a pool connection of its own.
      const contactId =
        body.contactId !== undefined
          ? await ownedContact(orgId, body.contactId)
          : undefined;

      /*
       * The row, the reversal and the new figure in one commit, or none.
       *
       * Each was its own write, and the last is the one most often refused:
       * posting declines a date inside a closed period, which is exactly what
       * moving a transaction into last month asks for. The row had already
       * been rewritten and the old figure reversed, so the refusal left the
       * money out of the books under a row that still showed it.
       */
      const row = await db.transaction(async (tx) => {
        /*
         * The figures a field left out keeps are the row's as it is now, read
         * under a lock — not as it was read above.
         *
         * Two corrections at once both started from the first read. One moving
         * the amount and one rewording the description: the second wrote the
         * old amount back over the first and, seeing no figure of its own
         * change, posted nothing, so the row said one amount and the books
         * another. Locked, the second waits and starts from what the first
         * wrote.
         */
        const [current] = await tx
          .select()
          .from(schema.transactions)
          .where(
            and(
              eq(schema.transactions.id, id),
              eq(schema.transactions.organizationId, orgId),
            ),
          )
          .for("update");
        if (!current || current.reversedAt) return null;

        const occurredAt = askedOccurredAt ?? current.occurredAt;
        const amountCents: number = body.amountCents ?? current.amountCents;
        const accountId = askedAccountId ?? current.accountId;
        const paidThroughAccountId =
          askedPaidThrough ?? current.paidThroughAccountId;
        const figuresChanged =
          amountCents !== current.amountCents ||
          accountId !== current.accountId ||
          paidThroughAccountId !== current.paidThroughAccountId ||
          occurredAt.getTime() !== current.occurredAt.getTime();

        const [row] = await tx
          .update(schema.transactions)
          .set({
            amountCents,
            accountId,
            paidThroughAccountId,
            occurredAt,
            ...(contactId !== undefined ? { contactId } : {}),
            ...(body.reference !== undefined
              ? {
                  reference:
                    asTextOrNothing(body.reference, "reference") || null,
                }
              : {}),
            ...(body.method !== undefined
              ? { method: asTextOrNothing(body.method, "method") || null }
              : {}),
            ...(body.description !== undefined
              ? {
                  description:
                    asTextOrNothing(body.description, "description") || null,
                }
              : {}),
          })
          .where(
            and(
              eq(schema.transactions.id, id),
              eq(schema.transactions.organizationId, orgId),
              // Undone since it was read above: correcting it now would post
              // a figure back into the books under a row marked undone.
              isNull(schema.transactions.reversedAt),
            ),
          )
          .returning();
        if (!row) return null;

        if (figuresChanged && accountId && paidThroughAccountId) {
          await reverseJournalEntries(
            orgId,
            sourceOf(kind, id),
            `Correction — ${row.description ?? kind}`,
            undefined,
            { tx },
          );
          await postJournalEntry(
            orgId,
            memoFor(kind, row.description),
            sourceOf(kind, id),
            postingsFor(kind, accountId, paidThroughAccountId, amountCents),
            occurredAt,
            { tx, day: true },
          );
        }
        return row;
      });
      if (!row) {
        return c.json({ error: "this transaction was undone" }, 409);
      }

      return c.json({ transaction: row });
    },
  );

  /**
   * Undoing one, which is not the same as removing it.
   *
   * The row stays and the ledger gains the opposite entry. A business that
   * printed a report last week can still explain the figure on it, which is
   * the entire reason the books are append-only.
   */
  ctx.app.delete(
    "/api/transactions/:id",
    requireSession(),
    requirePermission({ bookkeeping: ["delete"] }),
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const id = c.req.param("id") ?? "";
      if (!isUuid(id)) return c.json({ error: "not found" }, 404);

      const [existing] = await db
        .select()
        .from(schema.transactions)
        .where(
          and(
            eq(schema.transactions.id, id),
            eq(schema.transactions.organizationId, orgId),
          ),
        )
        .limit(1);
      if (!existing) return c.json({ error: "not found" }, 404);
      if (existing.reversedAt) return c.json({ reversed: true });

      const kind = existing.kind as TransactionKind;
      /**
       * A second press must not post the correction twice, and two requests
       * arriving together both read the stamp above as absent. So the stamp is
       * claimed in the statement that writes it, and only the request that
       * claims it reverses, in the same commit.
       *
       * The ledger used to be asked instead — "has this source been
       * reversed?" — and after a correction the answer was yes, from the
       * entry the correction had reversed. The undo then reversed nothing and
       * the corrected figure stayed in the books under a row marked undone.
       */
      await db.transaction(async (tx) => {
        const [claimed] = await tx
          .update(schema.transactions)
          .set({ reversedAt: new Date() })
          .where(
            and(
              eq(schema.transactions.id, id),
              eq(schema.transactions.organizationId, orgId),
              isNull(schema.transactions.reversedAt),
            ),
          )
          .returning({ id: schema.transactions.id });
        if (!claimed) return;
        await reverseJournalEntries(
          orgId,
          sourceOf(kind, id),
          `Undone — ${existing.description ?? kind}`,
          undefined,
          { tx },
        );
      });
      return c.json({ reversed: true });
    },
  );

  /**
   * The expenses endpoint the rest of the product already calls.
   *
   * Projects links a cost to a job through this, and it predates the module —
   * so it keeps working and keeps its shape, over the same rows the
   * transactions screen writes. One store, two names, rather than two stores.
   */
  ctx.app.get(
    "/api/expenses",
    requireSession(),
    requirePermission({ bookkeeping: ["read"] }),
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const rows = await db
        .select()
        .from(schema.transactions)
        .where(
          and(
            eq(schema.transactions.organizationId, orgId),
            eq(schema.transactions.kind, "expense"),
          ),
        )
        .orderBy(desc(schema.transactions.occurredAt));
      return c.json({
        expenses: rows.map((row) => ({
          id: row.id,
          accountId: row.accountId,
          amountCents: row.amountCents,
          vendor: row.description,
          receiptFileKey: row.receiptFileKey,
          spentAt: row.occurredAt,
          reversedAt: row.reversedAt,
        })),
      });
    },
  );
}
