import {
  activeOrganizationId,
  requirePermission,
  requireSession,
} from "@sentrello/auth/hono";
import {
  type DbTx,
  and,
  asc,
  db,
  eq,
  inArray,
  isNull,
  like,
  or,
  schema,
  sql,
} from "@sentrello/db";
import { dayIn } from "@sentrello/db/day";
import { entryDay, ownedAccount, postJournalEntry } from "@sentrello/db/ledger";
import { sumCents } from "@sentrello/db/money";
import { asText } from "@sentrello/db/text-columns";
import { timezoneFor } from "@sentrello/db/timezone";
import type { ModuleContext, RouteContext } from "@sentrello/module-sdk";
import { type ProOnly, archivedRefusal, asDayOrNothing, fits } from "./helpers";

type Asset = typeof schema.fixedAssets.$inferSelect;

/** One month's slice, and the month it belongs to. */
export interface Slice {
  month: Date;
  amountCents: number;
}

/**
 * The first day of the month a date falls in, in UTC.
 *
 * Everything here is keyed on a month rather than a date: depreciation is a
 * monthly slice, and comparing timestamps that differ by a few hours would
 * post one twice or skip one entirely depending on when the job happened to
 * run.
 */
export function monthOf(date: Date): Date {
  return new Date(
    Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1, 0, 0, 0, 0),
  );
}

function addMonths(month: Date, count: number): Date {
  return new Date(
    Date.UTC(month.getUTCFullYear(), month.getUTCMonth() + count, 1),
  );
}

/**
 * Every slice this asset will ever produce, in order.
 *
 * A pure function of the asset's own terms, so the whole of the arithmetic can
 * be checked without a database, and so the screen showing somebody their
 * schedule and the job posting it are reading the same answer.
 *
 * **The slices add up to exactly the cost less the salvage.** That is the
 * property everything else depends on: an asset whose schedule is a penny out
 * leaves a balance sheet that never quite clears, and the error is invisible
 * until somebody disposes of it years later. Straight-line divides and puts
 * the remainder in the final month rather than spreading a fraction nobody can
 * represent; reducing balance takes whatever is left down to the salvage in
 * its last month, because a proportion of a proportion never reaches zero.
 */
export function depreciationSchedule(asset: {
  costCents: number;
  salvageCents: number;
  acquiredOn: Date;
  method: string;
  lifeMonths: number;
  rateBp: number | null;
}): Slice[] {
  const total = asset.costCents - asset.salvageCents;
  if (total <= 0 || asset.lifeMonths <= 0) return [];

  const first = monthOf(asset.acquiredOn);
  const slices: Slice[] = [];

  if (asset.method === "reducing-balance" && asset.rateBp) {
    let book = asset.costCents;
    let taken = 0;
    for (let i = 0; i < asset.lifeMonths; i += 1) {
      const last = i === asset.lifeMonths - 1;
      // A twelfth of the annual rate, on what the thing is still worth.
      const raw = Math.round((book * asset.rateBp) / 10_000 / 12);
      const amountCents = last
        ? total - taken
        : Math.max(0, Math.min(raw, total - taken));
      if (amountCents <= 0 && !last) continue;
      slices.push({ month: addMonths(first, i), amountCents });
      taken += amountCents;
      book -= amountCents;
    }
    return slices.filter((slice) => slice.amountCents > 0);
  }

  const base = Math.floor(total / asset.lifeMonths);
  let taken = 0;
  for (let i = 0; i < asset.lifeMonths; i += 1) {
    const last = i === asset.lifeMonths - 1;
    // The final month carries the remainder, so the schedule sums exactly.
    const amountCents = last ? total - taken : base;
    slices.push({ month: addMonths(first, i), amountCents });
    taken += amountCents;
  }
  return slices.filter((slice) => slice.amountCents > 0);
}

/**
 * What has been taken against each of these accounts, in one query.
 *
 * The contra-asset is credited as depreciation is taken, so its balance is
 * credits less debits — a disposal debits it back out again.
 */
async function takenByAccount(
  organizationId: string,
  accountIds: string[],
  conn: DbTx | typeof db = db,
): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  if (accountIds.length === 0) return out;
  const rows = await conn
    .select({
      accountId: schema.journalLines.accountId,
      taken: sumCents(
        sql`${schema.journalLines.creditCents} - ${schema.journalLines.debitCents}`,
      ),
    })
    .from(schema.journalLines)
    .innerJoin(
      schema.journalEntries,
      eq(schema.journalEntries.id, schema.journalLines.entryId),
    )
    .where(
      and(
        eq(schema.journalEntries.organizationId, organizationId),
        inArray(schema.journalLines.accountId, accountIds),
      ),
    )
    .groupBy(schema.journalLines.accountId);
  for (const row of rows) out.set(row.accountId, row.taken);
  return out;
}

/**
 * What has been taken against each asset, and the last month it was, read
 * from the ledger rather than from a counter.
 *
 * An asset alone on its accumulated account is that account: its balance,
 * and its latest month, adjusting entries included, which is how the register
 * has always read the books. An account several assets share — one for every
 * vehicle is the usual chart — is split by the entries that name an asset in
 * their source, its monthly slices and its disposal. Read as the whole
 * balance, disposing of the first van cleared the second van's depreciation
 * with it and booked a gain the business never made.
 *
 * Known limit: an adjusting entry an accountant posts straight to a shared
 * account names no asset, so it is in the account's balance and in no
 * asset's figure. It stays on the balance sheet when an asset is disposed of,
 * and comes off by reversing it or posting the correction against the asset's
 * own accounts.
 *
 * `assets` is every asset on these accounts, disposed of or not, since
 * whether an account is shared is a question about all of them.
 */
async function takenByAsset(
  organizationId: string,
  assets: Asset[],
  /**
   * The caller's transaction, and the business's zone read before it: a
   * transaction holding a lock that asks the pool for a second connection is
   * a pool that deadlocks once enough of them are waiting.
   */
  conn: DbTx | typeof db = db,
  zone?: string | null,
): Promise<Map<string, { takenCents: number; through: string | null }>> {
  const accountIds = [...new Set(assets.map((a) => a.accumulatedAccountId))];
  const where = zone === undefined ? await timezoneFor(organizationId) : zone;
  const balances = await takenByAccount(organizationId, accountIds, conn);
  const latest = await throughByAccount(
    organizationId,
    accountIds,
    conn,
    where,
  );

  const assetId = sql<string>`split_part(${schema.journalEntries.source}, ':', 2)`;
  const own = accountIds.length
    ? await conn
        .select({
          assetId,
          accountId: schema.journalLines.accountId,
          taken: sumCents(
            sql`${schema.journalLines.creditCents} - ${schema.journalLines.debitCents}`,
          ),
          // A slice's month, not the disposal's: the register says how far
          // it was depreciated.
          latest: sql<
            string | null
          >`max(case when ${schema.journalEntries.source} like 'depreciation:%' then to_char(${entryDay(where)}, 'YYYY-MM') end)`,
        })
        .from(schema.journalLines)
        .innerJoin(
          schema.journalEntries,
          eq(schema.journalEntries.id, schema.journalLines.entryId),
        )
        .where(
          and(
            eq(schema.journalEntries.organizationId, organizationId),
            inArray(schema.journalLines.accountId, accountIds),
            or(
              like(schema.journalEntries.source, "depreciation:%"),
              like(schema.journalEntries.source, "asset-disposal:%"),
            ),
          ),
        )
        .groupBy(assetId, schema.journalLines.accountId)
    : [];

  const sharing = new Map<string, number>();
  for (const a of assets) {
    sharing.set(
      a.accumulatedAccountId,
      (sharing.get(a.accumulatedAccountId) ?? 0) + 1,
    );
  }
  const out = new Map<string, { takenCents: number; through: string | null }>();
  for (const a of assets) {
    if (sharing.get(a.accumulatedAccountId) === 1) {
      out.set(a.id, {
        takenCents: balances.get(a.accumulatedAccountId) ?? 0,
        through: latest.get(a.accumulatedAccountId) ?? null,
      });
      continue;
    }
    const row = own.find(
      (r) => r.assetId === a.id && r.accountId === a.accumulatedAccountId,
    );
    out.set(a.id, {
      takenCents: row?.taken ?? 0,
      through: row?.latest ?? null,
    });
  }
  return out;
}

export interface DepreciationRun {
  posted: number;
  skipped: number;
}

/**
 * Everything due up to a month, posted.
 *
 * Catches up rather than only doing this month: a business that starts using
 * this in March for a van it bought in January is owed two months, and asking
 * somebody to post those by hand is asking them to get the arithmetic right
 * twice.
 *
 * A month already posted is never posted again — the check is on the entry's
 * own source, so it holds whether the job ran twice, the server restarted, or
 * somebody pressed the button while the job was running.
 */
export async function depreciate(
  organizationId: string,
  upTo: Date = new Date(),
): Promise<DepreciationRun> {
  const assets = await db
    .select()
    .from(schema.fixedAssets)
    .where(
      and(
        eq(schema.fixedAssets.organizationId, organizationId),
        // Nothing is depreciated after it has been sold; the disposal took
        // everything left on it.
        isNull(schema.fixedAssets.disposedOn),
      ),
    );

  /**
   * The last month that has actually finished.
   *
   * Not the month the run falls in. The job goes off on the first, and its
   * whole point is that the month it posts for is over — so a ceiling of
   * `monthOf(upTo)` posted the new month's slice on its first day, dated its
   * last, and put a month of depreciation in the books before a day of it had
   * been incurred. Every report run without an end date picks a future entry
   * up, so a balance sheet asked for today showed an asset a month older than
   * it was, and the month's profit and loss was complete before the month.
   *
   * Finished where the business is: at nine in the evening on 30 September in
   * New York it is already October in UTC, and September is not over yet.
   */
  const ceiling = addMonths(
    monthOf(dayIn(upTo, await timezoneFor(organizationId))),
    -1,
  );
  let posted = 0;
  let skipped = 0;

  /*
   * One run per business at a time, and the months already posted are read
   * under that lock.
   *
   * The check below was a read and then a write: the button pressed while the
   * monthly job was running, or pressed twice, both found the month unposted
   * and both posted it — a van depreciated twice in one month. Everything in
   * here is on `tx`, because a transaction waiting on a lock while it asks for
   * a second connection is a pool that deadlocks.
   */
  await db.transaction(async (tx) => {
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtext(${`depreciation:${organizationId}`}))`,
    );
    for (const asset of assets) {
      /*
       * Locked, and asked again whether it is still here. The list above was
       * read before the run's lock, and a disposal landing in between took
       * everything accumulated so far off the books — then this posted a
       * month onto an asset the business no longer owned, and that month
       * stayed on the contra-asset for ever. The disposal takes the same
       * row lock, so one of the two waits for the other.
       */
      const [still] = await tx
        .select({ disposedOn: schema.fixedAssets.disposedOn })
        .from(schema.fixedAssets)
        .where(eq(schema.fixedAssets.id, asset.id))
        .for("update");
      if (!still || still.disposedOn) continue;
      const due = depreciationSchedule(asset).filter(
        (slice) => slice.month <= ceiling,
      );
      if (due.length === 0) continue;

      /**
       * Which months this asset has already had, read from the ledger.
       *
       * The entry's own source is the record — not a counter on the asset, which
       * would be a second thing to keep in step and would let a job that died
       * between the posting and the counter post the same month twice.
       */
      const already = new Set(
        (
          await tx
            .select({ source: schema.journalEntries.source })
            .from(schema.journalEntries)
            .where(
              and(
                eq(schema.journalEntries.organizationId, organizationId),
                like(
                  schema.journalEntries.source,
                  `depreciation:${asset.id}:%`,
                ),
              ),
            )
        ).map((row) => row.source),
      );

      for (const slice of due) {
        const source = sourceOf(asset.id, slice.month);
        if (already.has(source)) continue;

        try {
          await postJournalEntry(
            organizationId,
            `Depreciation on ${asset.name}, ${slice.month.toISOString().slice(0, 7)}`,
            source,
            [
              {
                accountId: asset.expenseAccountId,
                debitCents: slice.amountCents,
              },
              {
                accountId: asset.accumulatedAccountId,
                creditCents: slice.amountCents,
              },
            ],
            // Dated in the month it belongs to, not the day the job ran: a
            // slice posted into the wrong month is a profit and loss that is
            // wrong in two periods at once.
            lastDayOf(slice.month),
            { tx, day: true },
          );
          posted += 1;
        } catch {
          // A closed period is the usual reason, and it is the right answer:
          // the month is shut and this one waits for somebody to decide.
          skipped += 1;
          continue;
        }

        await tx
          .update(schema.fixedAssets)
          .set({ depreciatedThrough: slice.month })
          .where(eq(schema.fixedAssets.id, asset.id));
      }
    }
  });

  return { posted, skipped };
}

/**
 * The latest month each accumulated account has had a slice posted for.
 *
 * As `YYYY-MM`, taken from the entry's own date rather than from its source
 * string: an adjusting entry an accountant posts against this account carries no
 * `depreciation:` source and still means the account has activity that month.
 * The register says "depreciated to" and the books are what it is reading.
 */
async function throughByAccount(
  organizationId: string,
  accountIds: string[],
  conn: DbTx | typeof db = db,
  zone?: string | null,
): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (accountIds.length === 0) return out;
  const where = zone === undefined ? await timezoneFor(organizationId) : zone;
  const rows = await conn
    .select({
      accountId: schema.journalLines.accountId,
      // The entry's own day where the business is, not its UTC instant: an
      // adjustment made at half past eleven on 31 October in New York is
      // already November in UTC, and is October's.
      latest: sql<string>`max(to_char(${entryDay(where)}, 'YYYY-MM'))`,
    })
    .from(schema.journalLines)
    .innerJoin(
      schema.journalEntries,
      eq(schema.journalEntries.id, schema.journalLines.entryId),
    )
    .where(
      and(
        eq(schema.journalEntries.organizationId, organizationId),
        inArray(schema.journalLines.accountId, accountIds),
      ),
    )
    .groupBy(schema.journalLines.accountId);
  for (const row of rows) {
    if (row.latest) out.set(row.accountId, row.latest);
  }
  return out;
}

/** The entry that says which asset and which month, so it happens once. */
function sourceOf(assetId: string, month: Date): string {
  return `depreciation:${assetId}:${month.toISOString().slice(0, 7)}`;
}

/**
 * The last day of a month, which is when its slice belongs — a day, stored as
 * its midnight UTC and posted with `day: true`.
 *
 * It was the month's last instant in UTC, 23:59:59Z, and posted as an instant:
 * in Berlin that is already the first of the next month, so a business closed
 * through August took August's slice into its closed books. A day is the same
 * day wherever the business is.
 */
function lastDayOf(month: Date): Date {
  return new Date(Date.UTC(month.getUTCFullYear(), month.getUTCMonth() + 1, 0));
}

export function registerFixedAssets(ctx: ModuleContext, proOnly: ProOnly) {
  /**
   * Monthly, on the first, early.
   *
   * Depreciation is a month's slice and there is nothing to do until a month
   * is over. Running on the first means the month that just ended is complete
   * before anything is posted for it.
   */
  ctx.registerJob({
    name: "depreciation",
    cron: "20 3 1 * *",
    handler: async () => {
      if (!ctx.entitled({ tier: "pro" })) return { skipped: "not entitled" };
      const organizations = await db
        .selectDistinct({ id: schema.fixedAssets.organizationId })
        .from(schema.fixedAssets);
      let posted = 0;
      for (const org of organizations) {
        // One business's closed period is not another's problem.
        const run = await depreciate(org.id);
        posted += run.posted;
      }
      return { posted };
    },
  });

  ctx.app.get(
    "/api/fixed-assets",
    requireSession(),
    requirePermission({ bookkeeping: ["read"] }),
    proOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const assets = await db
        .select()
        .from(schema.fixedAssets)
        .where(eq(schema.fixedAssets.organizationId, orgId))
        .orderBy(asc(schema.fixedAssets.acquiredOn));

      /**
       * What each is worth now, which is the only figure anybody asks for.
       *
       * Read from the ledger rather than from the schedule: if somebody has
       * posted an adjusting entry against the accumulated account — and this
       * is exactly the account accountants adjust — the schedule is no longer
       * the truth and the books are. An account several assets share is
       * split by asset; `takenByAsset` says how, and what that leaves out.
       *
       * Grouped queries for every asset rather than one per asset, each
       * scanning that account's whole history. Twelve assets was twelve full
       * scans of the journal, on the screen a business opens to see what it
       * owns.
       */
      const taken = await takenByAsset(orgId, assets);
      /**
       * And how far each one has been depreciated, read from the ledger too.
       *
       * `fixedAssets.depreciatedThrough` is written after each slice is posted
       * and its own comment claimed to be "what stops a monthly job posting
       * twice for one month". It is not: `depreciate` reads the entries' own
       * sources for that, deliberately, because a counter on the asset is a
       * second thing to keep in step. Which it already was not — a run that
       * died between the posting and the update leaves the column behind for
       * ever, since the next run finds the month already posted and skips it.
       *
       * So the register asks the books, in the same read that says what has
       * been taken.
       */
      return c.json({
        assets: assets.map((asset) => {
          const soFar = taken.get(asset.id)?.takenCents ?? 0;
          return {
            ...asset,
            takenCents: soFar,
            bookValueCents: asset.costCents - soFar,
            // Null until the first slice is posted, which reads as "nothing
            // yet" rather than as a month nobody chose.
            depreciatedThroughMonth: taken.get(asset.id)?.through ?? null,
          };
        }),
      });
    },
  );

  /**
   * What it will cost, month by month, before it is bought.
   *
   * The question somebody actually has — "what does this do to my profit and
   * loss" — answered from the same function that posts it.
   */
  ctx.app.post(
    "/api/fixed-assets/schedule",
    requireSession(),
    requirePermission({ bookkeeping: ["read"] }),
    proOnly,
    async (c: RouteContext) => {
      const body = (await c.req.json().catch(() => ({}))) as Record<
        string,
        unknown
      >;
      const terms = readTerms(body);
      if ("error" in terms) return c.json({ error: terms.error }, 400);
      const slices = depreciationSchedule(terms.terms);
      return c.json({
        slices: slices.slice(0, 600),
        totalCents: slices.reduce((sum, slice) => sum + slice.amountCents, 0),
      });
    },
  );

  ctx.app.post(
    "/api/fixed-assets",
    requireSession(),
    requirePermission({ bookkeeping: ["create"] }),
    proOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const body = (await c.req.json().catch(() => ({}))) as Record<
        string,
        unknown
      >;

      const name = asText(body.name, "name").trim().slice(0, 120);
      if (!name) return c.json({ error: "say what the asset is" }, 400);

      const terms = readTerms(body);
      if ("error" in terms) return c.json({ error: terms.error }, 400);

      const accounts = {
        assetAccountId: asText(body.assetAccountId, "assetAccountId"),
        expenseAccountId: asText(body.expenseAccountId, "expenseAccountId"),
        accumulatedAccountId: asText(
          body.accumulatedAccountId,
          "accumulatedAccountId",
        ),
      };
      // A new asset posts to all three for years, starting today.
      for (const [field, id] of Object.entries(accounts)) {
        if (!(await ownedAccount(orgId, id, {}))) {
          const closed = await archivedRefusal(orgId, [id]);
          if (closed) return c.json({ error: closed }, 400);
          return c.json(
            { error: `${label(field)} is not an account of yours` },
            400,
          );
        }
      }
      if (new Set(Object.values(accounts)).size !== 3) {
        /**
         * Three different accounts, or the entry says nothing.
         *
         * The expense and the accumulated account being the same posts a debit
         * and a credit to one account: perfectly balanced, no effect, and no
         * depreciation ever appears anywhere. Nothing downstream can catch it
         * because the books add up.
         */
        return c.json(
          { error: "the three accounts have to be different from each other" },
          400,
        );
      }

      /**
       * The purchase itself, only where the business has not already recorded
       * it.
       *
       * A van bought on a supplier's bill is already in the books, and posting
       * it again would put the van on the balance sheet twice. So this is
       * asked for rather than assumed, and it names where the money came from.
       */
      const paidFrom = asText(body.paidFromAccountId, "paidFromAccountId");
      if (paidFrom && !(await ownedAccount(orgId, paidFrom, {}))) {
        return c.json(
          {
            error:
              (await archivedRefusal(orgId, [paidFrom])) ??
              "that is not an account of yours",
          },
          400,
        );
      }

      /*
       * The asset and its purchase entry, in one commit. `acquiredOn` is a
       * date somebody types — a van bought last year is entered this year —
       * so it reaches a closed period, and the asset row was written and
       * committed before the posting was tried: a van on the fixed-asset
       * register and on every depreciation run, bought with money the books
       * say never left.
       */
      const asset = await db.transaction(async (tx) => {
        const [made] = await tx
          .insert(schema.fixedAssets)
          .values({
            organizationId: orgId,
            name,
            description:
              asText(body.description, "description").slice(0, 500) || null,
            ...terms.terms,
            ...accounts,
          })
          .returning();
        if (!made) throw new Error("the asset was not written");

        if (paidFrom) {
          await postJournalEntry(
            orgId,
            `Bought ${name}`,
            `asset-purchase:${made.id}`,
            [
              {
                accountId: accounts.assetAccountId,
                debitCents: made.costCents,
              },
              { accountId: paidFrom, creditCents: made.costCents },
            ],
            made.acquiredOn,
            { tx, day: true },
          );
        }
        return made;
      });

      return c.json({ asset }, 201);
    },
  );

  /**
   * Catching up now, rather than waiting for the first of the month.
   *
   * `bookkeeping.update`: it posts what the schedule already committed the
   * business to, which is the same act as confirming a match rather than
   * deciding something new.
   */
  ctx.app.post(
    "/api/fixed-assets/depreciate",
    requireSession(),
    requirePermission({ bookkeeping: ["update"] }),
    proOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      return c.json(await depreciate(orgId));
    },
  );

  /**
   * Selling it, scrapping it, or writing it off.
   *
   * Three things happen at once and all of them have to: the cost comes off
   * the balance sheet, everything depreciated so far comes off with it, and
   * whatever the difference is between what is left and what was received is a
   * gain or a loss this year. Getting this wrong leaves an asset the business
   * no longer owns sitting on its balance sheet forever, which is the commonest
   * thing wrong with a small business's books.
   */
  ctx.app.post(
    "/api/fixed-assets/:id/dispose",
    requireSession(),
    requirePermission({ bookkeeping: ["update"] }),
    proOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const id = c.req.param("id") ?? "";
      const body = (await c.req.json().catch(() => ({}))) as Record<
        string,
        unknown
      >;

      const [asset] = await db
        .select()
        .from(schema.fixedAssets)
        .where(
          and(
            eq(schema.fixedAssets.id, id),
            eq(schema.fixedAssets.organizationId, orgId),
          ),
        )
        .limit(1);
      if (!asset) return c.json({ error: "not found" }, 404);
      if (asset.disposedOn) {
        return c.json({ error: "that asset has already gone" }, 409);
      }

      const proceeds = body.proceedsCents;
      if (
        typeof proceeds !== "number" ||
        !Number.isInteger(proceeds) ||
        proceeds < 0
      ) {
        return c.json({ error: "what it sold for, in whole cents" }, 400);
      }
      fits(proceeds, "proceedsCents");

      const receivedInto = asText(
        body.receivedIntoAccountId,
        "receivedIntoAccountId",
      );
      /*
       * Both accounts below are chosen for the disposal, a new posting, so an
       * archived one is refused. The asset's own accounts are not asked: the
       * disposal clears what was posted to them, archived or not.
       */
      if (proceeds > 0 && !(await ownedAccount(orgId, receivedInto, {}))) {
        return c.json(
          {
            error:
              (await archivedRefusal(orgId, [receivedInto])) ??
              "say which account the money went into",
          },
          400,
        );
      }

      const gainLossAccountId = asText(
        body.gainLossAccountId,
        "gainLossAccountId",
      );
      if (!(await ownedAccount(orgId, gainLossAccountId, {}))) {
        return c.json(
          {
            error:
              (await archivedRefusal(orgId, [gainLossAccountId])) ??
              "say where the gain or loss on it should go",
          },
          400,
        );
      }

      // The day it went, where the business is — this is the date its disposal
      // entry is posted under, so an instant books it into the wrong period.
      const zone = await timezoneFor(orgId);
      const disposedOn =
        asDayOrNothing(body.disposedOn, "disposedOn") ??
        dayIn(new Date(), zone);

      /*
       * Claimed before it is posted, in one transaction. Reading "not gone
       * yet" above and writing the disposal after the entry let ten presses
       * at once post ten disposals of one asset; the claim lets one through
       * and the rest find it taken.
       *
       * And what has been taken off it is read under the asset's lock, the
       * one a depreciation run takes. Read before, a month the run posted in
       * between stayed on the contra-asset after the asset had gone, and the
       * gain or loss was out by that month.
       */
      const entry = await db.transaction(async (tx) => {
        const [locked] = await tx
          .select({ disposedOn: schema.fixedAssets.disposedOn })
          .from(schema.fixedAssets)
          .where(
            and(
              eq(schema.fixedAssets.id, asset.id),
              eq(schema.fixedAssets.organizationId, orgId),
            ),
          )
          .for("update");
        if (!locked || locked.disposedOn) return null;

        // Every asset on its accumulated account, since whether that account
        // is shared decides how much of it is this one's.
        const onAccount = await tx
          .select()
          .from(schema.fixedAssets)
          .where(
            and(
              eq(schema.fixedAssets.organizationId, orgId),
              eq(
                schema.fixedAssets.accumulatedAccountId,
                asset.accumulatedAccountId,
              ),
            ),
          );
        const taken =
          (await takenByAsset(orgId, onAccount, tx, zone)).get(asset.id)
            ?.takenCents ?? 0;
        const bookValue = asset.costCents - taken;
        const difference = proceeds - bookValue;

        const lines = [
          // Everything taken so far comes back off the contra-asset.
          ...(taken !== 0
            ? [{ accountId: asset.accumulatedAccountId, debitCents: taken }]
            : []),
          // And the cost comes off the asset itself.
          { accountId: asset.assetAccountId, creditCents: asset.costCents },
          ...(proceeds > 0
            ? [{ accountId: receivedInto, debitCents: proceeds }]
            : []),
          // Sold for more than it was worth is a gain, for less is a loss.
          ...(difference !== 0
            ? [
                difference > 0
                  ? { accountId: gainLossAccountId, creditCents: difference }
                  : { accountId: gainLossAccountId, debitCents: -difference },
              ]
            : []),
        ];

        await tx
          .update(schema.fixedAssets)
          .set({ disposedOn, disposalProceedsCents: proceeds })
          .where(eq(schema.fixedAssets.id, asset.id));
        const posted = await postJournalEntry(
          orgId,
          `Disposed of ${asset.name}`,
          `asset-disposal:${asset.id}`,
          lines,
          disposedOn,
          { tx, day: true },
        );
        return { id: posted.id, bookValue, difference };
      });
      if (!entry) return c.json({ error: "that asset has already gone" }, 409);

      const { bookValue, difference } = entry;
      return c.json({
        entryId: entry.id,
        bookValueCents: bookValue,
        // Named rather than signed, because "-4200" tells somebody nothing
        // about which way round it went.
        gainCents: difference > 0 ? difference : 0,
        lossCents: difference < 0 ? -difference : 0,
      });
    },
  );
}

const LABELS: Record<string, string> = {
  assetAccountId: "the asset account",
  expenseAccountId: "the depreciation account",
  accumulatedAccountId: "the accumulated depreciation account",
};

function label(field: string): string {
  return LABELS[field] ?? field;
}

interface Terms {
  costCents: number;
  salvageCents: number;
  acquiredOn: Date;
  method: string;
  lifeMonths: number;
  rateBp: number | null;
}

/** The terms of an asset, checked before anything is written or drawn. */
function readTerms(
  body: Record<string, unknown>,
): { terms: Terms } | { error: string } {
  const costCents = body.costCents;
  if (
    typeof costCents !== "number" ||
    !Number.isInteger(costCents) ||
    costCents <= 0
  ) {
    return { error: "what it cost, in whole cents" };
  }
  fits(costCents, "costCents");

  const salvageCents =
    body.salvageCents === undefined || body.salvageCents === null
      ? 0
      : body.salvageCents;
  if (
    typeof salvageCents !== "number" ||
    !Number.isInteger(salvageCents) ||
    salvageCents < 0
  ) {
    return { error: "what it will be worth at the end, in whole cents" };
  }
  fits(salvageCents, "salvageCents");
  if (salvageCents >= costCents) {
    // Nothing to depreciate, and a schedule of zeroes that looks like a bug.
    return { error: "it has to be worth less at the end than it cost" };
  }

  const acquiredOn = asDayOrNothing(body.acquiredOn, "acquiredOn");
  if (!acquiredOn) {
    return { error: "say when it was bought" };
  }

  const method = asText(body.method, "method", "straight-line");
  if (method !== "straight-line" && method !== "reducing-balance") {
    return { error: "straight line, or reducing balance" };
  }

  const lifeMonths = body.lifeMonths;
  if (
    typeof lifeMonths !== "number" ||
    !Number.isInteger(lifeMonths) ||
    lifeMonths < 1 ||
    lifeMonths > 1200
  ) {
    return { error: "how many months it lasts, between 1 and 1200" };
  }

  let rateBp: number | null = null;
  if (method === "reducing-balance") {
    const raw = body.rateBp;
    if (
      typeof raw !== "number" ||
      !Number.isInteger(raw) ||
      raw <= 0 ||
      raw >= 10_000
    ) {
      // Basis points, the same as every other rate in this module: 2500 is 25%
      // a year. A rate of 100% or more takes the whole thing in the first year
      // and is a typo rather than a policy.
      return { error: "the yearly rate in basis points, under 10000" };
    }
    rateBp = raw;
  }

  return {
    terms: { costCents, salvageCents, acquiredOn, method, lifeMonths, rateBp },
  };
}
