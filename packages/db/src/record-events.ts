import { currentActor, currentKey } from "./actor";
import { db } from "./client";
import { withoutCredentials } from "./portal";
import { recordEvents } from "./schema";

/**
 * Saying that a business record changed, so anything watching can react.
 *
 * One function, called beside the write it describes. Deliberately not a
 * database trigger: a trigger is invisible in review, invisible to the ORM, and
 * a rule buried in one is the thing nobody finds for a year.
 *
 * **Never throws.** A follow-up email that failed to be *scheduled* must not
 * turn a deal that was successfully saved into an error on somebody's screen.
 * The record is the important half; the event is how other things find out
 * about it, and a business whose events are not being written has a broken
 * automation rather than a broken CRM.
 */

/**
 * The copies of a record a feed row carries.
 *
 * Named here, beside the columns, because three things write to them and they
 * must agree byte for byte: the erasure that takes a person out of the feed,
 * the retention sweep that takes the copies out of an old row, and whatever
 * reads one afterwards. Two lists would agree for a fortnight, and the one
 * that drifted would be the one telling a data subject their copy was gone.
 *
 * `changed` is not here: which fields differ is a fact about the change, not a
 * copy of anybody, and it is what makes a trimmed row still worth having.
 *
 * `related` is here, and it is the one that would be easiest to leave out. It
 * holds whole rows — a person's notes, their calls, the follow-ups about them
 * — so an erasure that emptied `before` and `after` and left it would have
 * moved the copy rather than removed it, while the privacy screen reported the
 * erasure done.
 */
export const RECORD_EVENT_PAYLOADS = [
  recordEvents.before,
  recordEvents.after,
  recordEvents.related,
] as const;

export interface RecordChange {
  organizationId: string;
  /** What kind of thing changed: "deal", "contact", "invoice". */
  entity: string;
  entityId: string;
  action: "created" | "updated" | "deleted";
  before?: Record<string, unknown> | null;
  after?: Record<string, unknown> | null;
  /**
   * The rows that went with it, whole, keyed by the table they came out of.
   *
   * For a delete that takes a trail with it. Nothing here has a foreign key,
   * so a record's notes, activities, tasks and tag links are removed by the
   * delete itself, in its transaction — which commits before this row exists.
   * A reader arriving afterwards has no way to find them, so the delete says
   * what it took rather than leaving it to be guessed at from the other side
   * of a commit.
   */
  related?: Record<string, Record<string, unknown>[]> | null;
  /**
   * The workflow run this change came from, when it came from one.
   *
   * Carried so a run cannot react to its own work. "On update, update" is the
   * first automation anybody builds by accident, and the second thing they
   * build is a support ticket.
   */
  causedByRunId?: string | null;
}

/**
 * Which fields actually differ.
 *
 * A condition worth writing is nearly always about the change rather than the
 * state — "when the stage becomes won", not "when the stage is won", which is
 * true every time anything else on the deal is edited afterwards. Without this
 * every trigger on a busy record fires on every save.
 *
 * Compared by their JSON, so a date and a nested object behave like everything
 * else rather than being unequal to themselves.
 *
 * `updatedAt` is left out, because it is the record of the change rather than
 * one of the things that changed. Every write moves it — a trigger sees to that
 * — so counting it would put one name in `changed` on a save that altered
 * nothing, and make "fire when anything changes" fire on a save that did not.
 */
const NOT_A_CHANGE = new Set(["updatedAt"]);

export function changedFields(
  before: Record<string, unknown> | null | undefined,
  after: Record<string, unknown> | null | undefined,
): string[] {
  if (!before || !after) return [];
  const names = new Set([...Object.keys(before), ...Object.keys(after)]);
  for (const name of NOT_A_CHANGE) names.delete(name);
  const changed: string[] = [];
  for (const name of names) {
    if (JSON.stringify(before[name]) !== JSON.stringify(after[name])) {
      changed.push(name);
    }
  }
  return changed.sort();
}

let warned = false;

/** Anything listening in this process, told as soon as the row is written. */
type Listener = (event: typeof recordEvents.$inferSelect) => void;
/**
 * Each with the script that was running when it asked. A server has one script
 * for its whole life; under `bun test` it is the test file running now, which
 * is the only thing that says which file a listener belongs to.
 */
const listeners = new Map<Listener, string | undefined>();
const runningScript = () => (typeof Bun === "undefined" ? undefined : Bun.main);

/**
 * Be told the moment something changes, without waiting for the sweep.
 *
 * The durable path is the table and the job that reads it; this only makes the
 * common case feel immediate. Nothing may depend on it: a listener that is not
 * running, or a process that dies between the write and the call, must cost a
 * minute rather than the automation.
 */
export function onRecordChanged(listener: Listener): () => void {
  listeners.set(listener, runningScript());
  return () => listeners.delete(listener);
}

/**
 * Nobody is listening any more — or nobody but one script's own listeners.
 *
 * A listener belongs to the modules that were loaded when it was added, and
 * the map it sits in belongs to the process. A second load in one process left
 * the first load's listeners in place, so every change was dispatched once per
 * load. And the whole test suite is one process: a file that registered the
 * automations module went on dispatching, and stamping `handledAt` on, the
 * events of every file that ran after it. A suite that loads no automations
 * and asserts nobody has looked at its event yet then passed or failed on
 * which file happened to run first.
 *
 * Called at every load, and before every test with the file that is running
 * (`./listeners-end-with-the-file`).
 */
export function clearRecordListeners(keep?: { registeredBy: string }): void {
  for (const [listener, script] of listeners) {
    if (!keep || script !== keep.registeredBy) listeners.delete(listener);
  }
}

/**
 * The copies as the feed may keep them: without a customer's portal login.
 *
 * Stripped here, on the way in, because this is the one place the feed is
 * written and its readers are many — every webhook, every automation, every
 * module that subscribes, and the trash that restores from it. The webhook sender stripped the
 * token for itself and an automation's template did too, and any reader that
 * did not was handed a session-free door to that customer's invoices. A copy
 * that never held it cannot hand it on.
 *
 * Only the credential. The columns the CRM refuses to take from a request body
 * — a picture's file name, a note's author — are facts about the record, and
 * a restore from the trash puts them back from here.
 */
const readable = (row: Record<string, unknown> | null | undefined) =>
  row ? withoutCredentials(row) : null;

export async function recordChanged(change: RecordChange): Promise<void> {
  try {
    const before = readable(change.before);
    const after = readable(change.after);
    // A savepoint when the change is made inside a transaction, so an insert
    // that fails rolls back on its own rather than aborting the caller's
    // transaction behind the catch below.
    const [written] = await db.transaction((tx) =>
      tx
        .insert(recordEvents)
        .values({
          organizationId: change.organizationId,
          entity: change.entity,
          entityId: change.entityId,
          action: change.action,
          changed: changedFields(before, after),
          before,
          after,
          related: change.related
            ? Object.fromEntries(
                Object.entries(change.related).map(([table, rows]) => [
                  table,
                  rows.map((row) => withoutCredentials(row)),
                ]),
              )
            : null,
          actorId: currentActor(),
          actorKeyId: currentKey()?.id ?? null,
          causedByRunId: change.causedByRunId ?? null,
        })
        .returning(),
    );

    if (!written) return;
    for (const listener of listeners.keys()) {
      try {
        listener(written);
      } catch {
        // A listener that throws is its own problem. The row is written and the
        // sweep will find it, which is the guarantee that actually matters.
      }
    }
  } catch (error) {
    /*
     * Swallowed on purpose — the alternative is a deal that saved correctly
     * reporting a failure to the person who saved it, because a feed the
     * platform's own modules never read could not be written.
     *
     * Said once, though, and that is not a detail. An instance whose feed is
     * not being written has automations that never fire and nothing anywhere
     * saying why: it looks exactly like a rule that does not match. It happened
     * within an hour of this being built — a database that had not had the
     * migration run, a workflow published and correct, a deal won, and complete
     * silence from every part of the system.
     *
     * Once rather than per change, because the failure is the same failure
     * every time and a log nobody can read is a log nobody reads.
     */
    if (!warned) {
      warned = true;
      console.error(
        "[records] the change feed cannot be written, so automations will not fire:",
        (error as Error).message,
      );
    }
  }
}
