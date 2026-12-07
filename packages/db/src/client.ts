import { AsyncLocalStorage } from "node:async_hooks";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import * as schema from "./schema";
import { dbSsl } from "./ssl";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL is not set");

/**
 * How many connections this instance may hold.
 *
 * Ten suits a business with its own database and nothing else on it, which is
 * what a self-hosted instance is. It does not suit several instances sharing
 * one small managed cluster — three of them at ten apiece is thirty against a
 * ceiling of twenty-five, and the symptom is not a slow query but
 * `remaining connection slots are reserved`: the site stays up on the pool it
 * already holds while every *new* connection is refused, so backups and
 * migrations fail and nothing on the dashboard says why.
 *
 * Two is the floor because one connection plus a transaction is a deadlock
 * waiting for itself.
 *
 * **The arithmetic to do before changing it.** The application pool is not the
 * only thing holding connections: the job runner keeps its own
 * (`SENTRELLO_JOBS_POOL`), a managed platform runs an agent and a scheduler on
 * one or two more, and a backup or a migration needs a free slot at the moment
 * it runs. On sentrello.com, with a ceiling of 25, that came to 23 already in
 * use with nobody doing anything — measured, not guessed. Leave a third of the
 * ceiling free, or the first thing to fail is the backup nobody was watching.
 */
/**
 * How long one statement may run before Postgres cuts it.
 *
 * The last way a pooled connection is held for a long time. Not a hung
 * outbound call — that family is closed, see `deadline` in the SDK's
 * `outbound` — but a *query*: a missing index on a table that grew, a filter
 * that turned into a scan, a report over a decade of books on a box with one
 * core. The pool is ten, and ten of those is an instance that answers
 * nothing while Postgres works away perfectly happily.
 *
 * **Sixty seconds, and it is a knob.** Measured against this product's
 * honest work, which is nowhere near it: on ten thousand contacts every
 * report, list and dashboard answers between five and fifteen milliseconds.
 * A request nobody will wait for is already lost at thirty seconds, so sixty
 * is generous twice over — and it is per *statement*, not per request, so
 * the long jobs in this product, which are loops of small writes, are not
 * touched by it.
 *
 * It is a knob because the figure that is obviously safe on measured data is
 * a guess about somebody else's: a business with fifteen years of ledger on
 * a small VPS is the case nobody here can measure. `0` turns it off
 * entirely. And when it does fire, the answer says so and names this
 * variable rather than saying "something went wrong" — see
 * `isStatementTimeout`.
 */
export function statementTimeout(): number {
  const asked = Number(process.env.SENTRELLO_DB_STATEMENT_TIMEOUT ?? 60);
  if (!Number.isFinite(asked) || asked < 0) return 60_000;
  return Math.trunc(asked) * 1000;
}

export function poolSize(): number {
  const asked = Number(process.env.SENTRELLO_DB_POOL ?? 10);
  return Number.isFinite(asked) ? Math.max(2, Math.trunc(asked)) : 10;
}

const ssl = dbSsl();

/**
 * One pool per process, even when the module is evaluated more than once.
 *
 * `bun --hot` re-evaluates this file on every save, and a plain top-level
 * `postgres(...)` builds a fresh pool each time while the previous one keeps
 * its sockets. A morning's editing therefore ends with fifteen pools per
 * server and every connection the database allows already spoken for — which
 * is what happened here: two dev servers held 300 of 300, and the tests could
 * not open a single one.
 *
 * This has been paid for twice. The database's ceiling was raised from 100 to
 * 300 to make it go away, which treated the symptom and bought a few more
 * hours before the same wall.
 *
 * Stashed on `globalThis` because that is the one thing a reload does not
 * replace. In production the module is evaluated once and this is an ordinary
 * assignment. Keyed on the settings that shape the pool, so changing the URL
 * or the size still gets a new one — and closes the old one rather than
 * leaking it in a different way.
 */
const POOL = Symbol.for("sentrello.db.pool");
const poolKey = JSON.stringify([url, poolSize(), Boolean(ssl)]);
type Held = { key: string; sql: ReturnType<typeof postgres> };
const holder = globalThis as unknown as Record<symbol, Held | undefined>;

let held = holder[POOL];
if (held && held.key !== poolKey) {
  void held.sql.end({ timeout: 5 }).catch(() => {});
  held = undefined;
}
if (!held) {
  held = {
    key: poolKey,
    sql: postgres(url, {
      max: poolSize(),
      /*
       * A transaction that stops doing anything lets go of its connection.
       *
       * The pool is ten, and a connection sitting inside an open transaction
       * is held until somebody commits. If whatever was going to commit has
       * gone — a request whose client vanished, a handler waiting on
       * something that will never answer — that slot never comes back, and
       * ten of them is an instance that answers nothing at all, on every
       * screen of every module. Postgres stays perfectly healthy throughout,
       * which is what makes it so hard to read from outside. That shape took
       * an instance down twice on 27 September 2026, by a different route:
       * see `deadline` in the SDK's `outbound`.
       *
       * Sixty seconds, because no honest transaction in this product sits
       * idle for a minute — work either continues or it has stopped. This
       * is not `statement_timeout`, which would cut a *running* query and
       * needs a figure somebody has measured the slowest report and archive
       * against.
       */
      connection: {
        idle_in_transaction_session_timeout: 60_000,
        statement_timeout: statementTimeout(),
        /**
         * Who is holding this connection, in the one place anybody will look.
         *
         * `postgres.js` sets no `application_name`, so the API, the job
         * workers and a migration all appear in `pg_stat_activity` as the
         * same nameless client from the same host. On an instance where the
         * customer is the operator and nobody has a shell, "ten connections
         * are busy" then has no next question. Naming them costs nothing and
         * makes every future incident readable.
         *
         * `SENTRELLO_ROLE` is set by whatever started the process — the
         * migration runner sets its own — and the default is the thing that
         * holds connections most of the time.
         */
        application_name: process.env.SENTRELLO_ROLE ?? "sentrello-app",
      },
      ...(ssl ? { ssl } : {}),
    }),
  };
  holder[POOL] = held;
}

const sql = held.sql;

/**
 * A seam for watching the SQL this process runs.
 *
 * Nothing sets `onQuery` in production, where this costs one undefined check
 * per query. It exists for the one property no response body can be made to
 * show: that a business read *names the business*. A missing
 * `organizationId` filter is invisible to any assertion about what came back,
 * because a test database with one business in it returns the same rows
 * either way — so the test reads the query rather than the answer.
 */
import { guardWrites } from "./text-columns";

export const watchQueries: { onQuery?: (query: string) => void } = {};

/*
 * Wrapped, so every write in the platform is checked for an object sent where
 * text belongs. See `text-columns.ts` for why the rule cannot live in the
 * routes: it was in 4 of 31 of them.
 */
const pool = guardWrites(
  drizzle(sql, {
    schema,
    logger: { logQuery: (query) => watchQueries.onQuery?.(query) },
  }),
);

/**
 * Inside a transaction, `db` is that transaction.
 *
 * A transaction holds one pooled connection until it commits. Anything in its
 * body that reached for `db` instead of `tx` asked the pool for a second one,
 * and with as many transactions open at once as the pool has connections,
 * every one of them waited for a connection the others were holding. Nothing
 * failed and nothing timed out short of a minute: ten bills entered at once
 * on a pool of two hung every request on the instance, and on the default
 * pool of ten it took only a busy moment. A sweep of the test suite found
 * forty-odd places with that shape, in shop payments, subscription billing,
 * till receipts, invoicing, and the sign-in library's own queries made from
 * inside a transaction here, which no `tx` argument can reach.
 *
 * So the rule is held here rather than at each call: while a transaction's
 * body runs, a read or write through `db` joins it, and a `db.transaction`
 * inside it becomes a savepoint. That is also what each of those places
 * meant: a read inside sees the rows the transaction has just written, and a
 * write commits or rolls back with the rest. Once the body has finished,
 * anything it started and left running goes back to the pool, because the
 * transaction it would join is gone.
 */
type Joined = { tx: unknown; open: boolean };
const joined = new AsyncLocalStorage<Joined>();
{
  const open = (pool as unknown as { transaction: Transaction }).transaction;
  (pool as unknown as { transaction: Transaction }).transaction = (
    fn,
    ...rest
  ) => {
    const outer = joined.getStore();
    if (outer?.open) {
      return (outer.tx as { transaction: Transaction }).transaction(
        fn,
        ...rest,
      );
    }
    return open(
      (tx) => {
        const here: Joined = { tx, open: true };
        return joined.run(here, async () => {
          try {
            return await fn(tx);
          } finally {
            here.open = false;
          }
        });
      },
      ...rest,
    );
  };
}
/**
 * Run something as if no transaction were open, for a test that holds a lock
 * in one and needs a second client to arrive while it does. Started inside
 * the body, that client's queries would otherwise join the transaction
 * holding the lock instead of waiting on it.
 */
export function outsideTransaction<T>(fn: () => T): T {
  return joined.exit(fn);
}

type Transaction = (
  fn: (tx: unknown) => unknown,
  ...rest: unknown[]
) => Promise<unknown>;

export const db: typeof pool = new Proxy(pool, {
  get(target, key) {
    const here = joined.getStore();
    // `transaction` stays the pool's own, which sends a nested one to the
    // savepoint above; everything else goes to the open transaction. The
    // driver behind `$client` is the pool's, and is a function with methods
    // of its own that binding would strip.
    const from =
      here?.open && key !== "transaction" && key !== "$client"
        ? (here.tx as typeof pool)
        : target;
    const value = Reflect.get(from, key, from);
    return typeof value === "function" && key !== "$client"
      ? value.bind(from)
      : value;
  },
});
export { schema };

/**
 * A transaction handle, for a helper a caller wants inside its own.
 *
 * Here rather than in each file that needs one, because there were three
 * spellings of the same type and the one place that had none is where a money
 * row ended up being inserted by hand: a helper that cannot join a
 * transaction is a helper callers copy the body of, and two copies of an
 * insert is how the row and the journal entry it belongs with stop living or
 * dying together.
 */
export type DbTx = Parameters<Parameters<typeof db.transaction>[0]>[0];
