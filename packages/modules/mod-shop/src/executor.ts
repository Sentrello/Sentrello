import type { db } from "@sentrello/db";

/**
 * Whoever is doing the talking: the pool, or a transaction already open.
 *
 * `placeOrder` holds a transaction and an advisory lock while it cancels the
 * previous attempt, prices the basket and writes the order. Every helper it
 * reached for used to go back to the pool for a connection of its own — so
 * one checkout held one connection and needed a second to finish.
 *
 * The pool is ten. Ten simultaneous checkouts leave ten transactions each
 * waiting for an eleventh connection that cannot arrive, and nothing times
 * out: the application stops answering, on every screen of every module,
 * because they all share the pool. Postgres is perfectly happy throughout,
 * which is what makes it so hard to read from outside.
 *
 * It is not only a deadlock. A helper writing on another connection writes
 * *outside* the transaction, so a checkout that failed half way had already
 * cancelled the earlier order and released its stock with nothing put in its
 * place, and no rollback could reach it.
 *
 * So everything on the checkout path takes one of these, defaulting to the
 * pool for the dozens of callers outside a transaction.
 *
 * Only the four verbs are named rather than the whole of `db`: a transaction
 * handle is then assignable without a cast, and it says at a glance that
 * none of these helpers opens a transaction of its own. The one that does —
 * `nextNumber`, for the counter — takes a `DbTx` instead, because
 * `nextSequenceNumber` needs the real thing.
 */
export type Executor = Pick<
  typeof db,
  "select" | "insert" | "update" | "delete"
>;
