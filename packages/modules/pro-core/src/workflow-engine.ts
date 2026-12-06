import { memberMay } from "@sentrello/auth/api-keys";
import {
  and,
  asc,
  type DbTx,
  db,
  desc,
  eq,
  gt,
  isNull,
  lte,
  or,
  schema,
  sql,
} from "@sentrello/db";
import { timezoneFor } from "@sentrello/db/timezone";
import { emailAdapter, mailConfigured } from "@sentrello/email";
import { escapeHtml } from "@sentrello/email/templates";
import { TIMEOUT_MS } from "./workflow-http";
import { isDue, type Schedule } from "./workflow-schedule";
import { definitions, runSteps, runs, versions } from "./workflow-schema";
import { MAX_ITEMS, matchingRecords, runStep } from "./workflow-steps";
import { type RunContext, withoutCredentials } from "./workflow-template";
import {
  type Condition,
  type RecordTrigger,
  triggerMatches,
} from "./workflow-triggers";

/**
 * Turning a change into an automation that ran.
 *
 * **Durable first, quick second.** The change is written down by core, this
 * reads what has not been looked at yet, and a sweep does that every minute. A
 * nudge in the same process makes the common case feel instant and nothing
 * depends on it: a lost nudge, a crash or a restart costs a minute rather than
 * the automation. The sweep is the promise; the nudge is a nicety.
 *
 * **An event fires an automation once.** A run is unique on the version and the
 * event, so the sweep and the nudge both noticing costs a rejected insert
 * rather than two emails to the same customer.
 */

/** How many automations deep a chain may go before we stop it. */
const MAX_DEPTH = 5;

/** How many events one sweep will look at, so a backlog cannot stall a queue. */
const BATCH = 200;

/** How long a run waits before each retry of a step that may pass next time. */
export const RETRY_AFTER_MS = [5 * 60 * 1000, 30 * 60 * 1000];

/**
 * How long a run may say "running" without moving before it is taken to be
 * abandoned.
 *
 * Worked out from the longest one step can honestly take: a for-each over its
 * full two hundred records, each waiting the whole ten seconds on a call-out.
 * That is a little over half an hour; doubled, so a loop with two outward calls
 * per record is still busy rather than lost. Derived rather than written as an
 * hour, so raising either limit moves this with it.
 *
 * Known limit: a for-each whose every record makes three or more slow calls can
 * outlast this and be marked failed while it is still going. Its own last
 * write then says done or failed over the top, so the run ends up right; only
 * its line in between is wrong.
 */
export const STALE_AFTER_MS = 2 * MAX_ITEMS * TIMEOUT_MS;

/** How long an `Idempotency-Key` on a webhook call is remembered. */
const IDEMPOTENCY_WINDOW_MS = 24 * 60 * 60 * 1000;

/**
 * Whether the automation is still there, held so it stays that way until the
 * run about to be written is written.
 *
 * Deleting an automation locks its row and then removes its runs. A run
 * started by somebody who read the automation a moment earlier would
 * otherwise land after the runs were removed and before the automation was:
 * a run whose rule no longer exists, which the sweep wakes and finishes all
 * the same. Taken here, the lock makes that start wait for the delete, and
 * then find nothing to start.
 */
async function stillThere(tx: DbTx, definitionId: string) {
  const [held] = await tx
    .select({ id: definitions.id })
    .from(definitions)
    .where(eq(definitions.id, definitionId))
    .for("key share");
  return Boolean(held);
}

/** One run, written only while its automation is still there. */
function startRun(values: typeof runs.$inferInsert, onceOnly = false) {
  return db.transaction(async (tx) => {
    if (!(await stillThere(tx, values.definitionId))) return undefined;
    const insert = tx.insert(runs).values(values);
    const [run] = await (onceOnly
      ? insert.onConflictDoNothing()
      : insert
    ).returning();
    return run;
  });
}

/**
 * A version's steps as the one flat list a run walks.
 *
 * A branch (and an approval, which is a branch whose condition is a person)
 * writes its paths as nested lists. Nesting is the right shape to author but
 * the wrong shape to resume: the run remembers one number, the step it is
 * up to, and a pause inside a nest would need it to remember a place inside
 * a place. So the paths are laid out flat behind their step, each child
 * carrying a guard naming the branch and the path it belongs to; a guarded
 * step on the path not taken is skipped, visibly, in the log.
 *
 * Pure and deterministic, so a run resumed after a wait flattens its frozen
 * version to exactly the list it started walking.
 */
export function flatten(
  steps: Record<string, unknown>[],
  guards: { of: string; path: string }[] = [],
): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  for (const step of steps) {
    out.push(guards.length ? { ...step, guards } : step);
    const s = step as {
      kind?: string;
      name?: string;
      holds?: Record<string, unknown>[];
      otherwise?: Record<string, unknown>[];
      approved?: Record<string, unknown>[];
      rejected?: Record<string, unknown>[];
    };
    const paths =
      s.kind === "branch"
        ? { holds: s.holds, otherwise: s.otherwise }
        : s.kind === "approval"
          ? { approved: s.approved, rejected: s.rejected }
          : null;
    if (paths) {
      // The guard reads the branch's answer out of the context by this
      // name, so two branches in one rule want names of their own.
      const name = s.name ?? s.kind ?? "";
      for (const [path, children] of Object.entries(paths)) {
        out.push(...flatten(children ?? [], [...guards, { of: name, path }]));
      }
    }
  }
  return out;
}

export interface RunOutcome {
  runId: string;
  status: "done" | "failed" | "waiting" | "stopped";
  detail?: string;
}

/**
 * Everything live that wants to hear about this kind of record.
 *
 * Read per event rather than cached: an automation somebody just published has
 * to start working now, and a cache that is wrong for a minute is a minute of a
 * business wondering whether the thing they just turned on is broken.
 */
async function liveFor(orgId: string, entity: string) {
  const rows = await db
    .select({ definition: definitions, version: versions })
    .from(definitions)
    .innerJoin(versions, eq(versions.id, definitions.liveVersionId))
    .where(
      and(
        eq(definitions.organizationId, orgId),
        eq(definitions.status, "live"),
      ),
    );
  return rows.filter(
    (row) => (row.version.trigger as { entity?: string }).entity === entity,
  );
}

/** What publishing asks for, and so what a run needs its publisher to keep. */
const MAY_PUBLISH = { crm: ["manage"] };

/** Run the steps from where the run left off, and say where it got to. */
/**
 * An automation that stopped because its publisher left is said out loud.
 *
 * Failing its runs was right and nobody heard: the log said so to whoever
 * opened it, and nobody opens the log of a rule they think is working. So the
 * first run of a version to fail this way writes to everybody who could
 * publish it again. The earliest such run is the one that tells, so two runs
 * failing together send one message and the rest send none, with nothing to
 * store beyond the runs themselves.
 */
async function tellWhoCanPublish(run: typeof runs.$inferSelect) {
  try {
    const [first] = await db
      .select({ id: runs.id })
      .from(runs)
      .where(
        and(
          eq(runs.organizationId, run.organizationId),
          eq(runs.versionId, run.versionId),
          eq(runs.status, "failed"),
          sql`${runs.detail} like 'the person who published this automation%'`,
        ),
      )
      .orderBy(asc(runs.startedAt), asc(runs.id))
      .limit(1);
    if (first?.id !== run.id || !mailConfigured()) return;

    const [definition] = await db
      .select({ name: definitions.name })
      .from(definitions)
      .where(
        and(
          eq(definitions.id, run.definitionId),
          eq(definitions.organizationId, run.organizationId),
        ),
      )
      .limit(1);
    if (!definition) return;

    const people = await db
      .select({ id: schema.user.id, email: schema.user.email })
      .from(schema.member)
      .innerJoin(schema.user, eq(schema.user.id, schema.member.userId))
      .where(
        and(
          eq(schema.member.organizationId, run.organizationId),
          isNull(schema.member.disabledAt),
        ),
      );
    const mail = emailAdapter();
    const lines = [
      `The automation "${definition.name}" has stopped.`,
      "",
      "It acts as the person who published it, and they can no longer manage automations here, so every run now fails instead of acting for them.",
      "",
      "To start it again, open it under Automations and publish it yourself. It will act as you from then on.",
    ];
    const html = `<p>${lines.map(escapeHtml).join("<br>")}</p>`;
    for (const person of people) {
      if (!person.email) continue;
      if (!(await memberMay(run.organizationId, person.id, MAY_PUBLISH))) {
        continue;
      }
      try {
        await mail.send({
          to: person.email,
          subject: `Automation stopped: ${definition.name}`,
          html,
          idempotencyKey: `automation-publisher-left/${run.versionId}/${person.id}`,
        });
      } catch (error) {
        console.error(
          `[automations] could not tell ${person.email} an automation stopped: ${(error as Error).message}`,
        );
      }
    }
  } catch (error) {
    // Telling is a courtesy on top of the failure, never a reason to lose it.
    console.error(
      `[automations] could not tell anybody an automation stopped: ${(error as Error).message}`,
    );
  }
}

async function carryOn(
  run: typeof runs.$inferSelect,
  rawSteps: Record<string, unknown>[],
  now: Date,
): Promise<RunOutcome> {
  const context = run.context as unknown as RunContext;
  /*
   * A run whose log has been emptied by an erasure request still has to be
   * able to finish. Erasure leaves the run's shape and takes the person out of
   * it, which means `steps` can come back as null on a run that was waiting
   * when somebody asked to be forgotten — and a waiting run that throws on its
   * next tick would be the erasure breaking the automation.
   */
  if (!context.steps) context.steps = {};

  /*
   * Still somebody's authority to act on.
   *
   * A run acts as whoever published its version, and "it can never do more
   * than they can" was asked once, when they pressed publish. Removed from
   * the business, or moved to a role without `manage`, they could do
   * nothing, and every rule they had published went on writing and mailing
   * in their name, handing its tasks to somebody who had left. Asked here,
   * where every start, wake and answer comes through, and asked of the same
   * check a signed-in request gets, the way an API key asks of its maker.
   * Failed rather than stopped, because somebody has to act: publishing it
   * again makes it theirs.
   */
  const actor = context.actor?.id;
  if (actor && !(await memberMay(run.organizationId, actor, MAY_PUBLISH))) {
    const detail =
      "the person who published this automation can no longer manage automations here, so it cannot act for them. Somebody who can should publish it again.";
    await db
      .update(runs)
      .set({ status: "failed", detail, finishedAt: now })
      .where(eq(runs.id, run.id));
    await tellWhoCanPublish(run);
    return { runId: run.id, status: "failed", detail };
  }

  const steps = flatten(rawSteps);

  for (let at = run.resumeAt; at < steps.length; at++) {
    const step = steps[at] as {
      kind?: string;
      name?: string;
      settings?: Record<string, unknown>;
    };
    const name = step.name ?? step.kind ?? `step ${at + 1}`;

    let result: Awaited<ReturnType<typeof runStep>>;
    try {
      result = await runStep(
        step,
        {
          organizationId: run.organizationId,
          runId: run.id,
          context,
        },
        now,
      );
    } catch (error) {
      /*
       * A step that threw is a failure with a reason, never a crash that takes
       * the sweep with it. One automation with a bad address must not stop
       * every other automation in the instance.
       */
      result = {
        status: "failed",
        detail: (error as Error).message.slice(0, 500),
        // A throw is a mail server or a database that did not answer, not a
        // step that read its settings and said no — those return.
        retry: true,
      };
    }

    await db.insert(runSteps).values({
      organizationId: run.organizationId,
      runId: run.id,
      position: at,
      name,
      kind: String(step.kind ?? "unknown"),
      status: result.status,
      input: (step.settings ?? {}) as Record<string, unknown>,
      output: result.status === "done" ? result.output : null,
      detail: "detail" in result ? result.detail : null,
    });

    if (result.status === "failed") {
      /*
       * Tried three times before it is called failed.
       *
       * A warehouse that was restarting for a minute failed the run outright,
       * and somebody had to notice and replay it. A passing failure now waits
       * and runs the same step again, twice, counted from the step's own
       * lines in the log rather than a counter that could drift from them.
       */
      if (result.retry) {
        const [{ tries } = { tries: 0 }] = await db
          .select({ tries: sql<number>`count(*)::int` })
          .from(runSteps)
          .where(
            and(
              eq(runSteps.runId, run.id),
              eq(runSteps.organizationId, run.organizationId),
              eq(runSteps.position, at),
              eq(runSteps.status, "failed"),
            ),
          );
        const delay = RETRY_AFTER_MS[tries - 1];
        if (delay !== undefined) {
          await db
            .update(runs)
            .set({
              status: "waiting",
              resumeAt: at,
              wakeAt: new Date(now.getTime() + delay),
              detail: `${result.detail}, so it will try again`,
              context: context as unknown as Record<string, unknown>,
            })
            .where(eq(runs.id, run.id));
          return { runId: run.id, status: "waiting" };
        }
      }
      await db
        .update(runs)
        .set({ status: "failed", detail: result.detail, finishedAt: now })
        .where(eq(runs.id, run.id));
      return { runId: run.id, status: "failed", detail: result.detail };
    }

    /*
     * A step that did not apply to this record is not a reason to stop.
     *
     * "Congratulate them, but only if they won" is one step of a rule whose
     * next step is for the ones who lost. Skipping and carrying on is the whole
     * point; stopping would make a two-branch rule impossible to write.
     */
    if (result.status === "skipped") {
      continue;
    }

    if (result.status === "stopped") {
      /*
       * The run deciding not to go on: a filter that did not pass, a contact
       * who has not agreed to be emailed. Carrying on past one of those would
       * do the rest of the automation to somebody it had just decided not to do
       * the first part to.
       */
      await db
        .update(runs)
        .set({ status: "stopped", detail: result.detail, finishedAt: now })
        .where(eq(runs.id, run.id));
      return { runId: run.id, status: "stopped", detail: result.detail };
    }

    if (result.status === "waiting") {
      await db
        .update(runs)
        .set({
          status: "waiting",
          /*
           * The step after this one — a wait that resumed onto itself would
           * wait for ever, one minute at a time. Except a step that asked
           * for itself back: an approval pauses on a question, and the
           * answer has to be read by the step that asked it.
           */
          resumeAt: result.rerun ? at : at + 1,
          wakeAt: result.until,
          context: context as unknown as Record<string, unknown>,
        })
        .where(eq(runs.id, run.id));
      return { runId: run.id, status: "waiting" };
    }

    context.steps[name] = result.output;
    await db
      .update(runs)
      .set({
        context: context as unknown as Record<string, unknown>,
        resumeAt: at + 1,
      })
      .where(eq(runs.id, run.id));
  }

  await db
    .update(runs)
    .set({ status: "done", finishedAt: now })
    .where(eq(runs.id, run.id));
  return { runId: run.id, status: "done" };
}

/** Everything one change sets off. */
export async function dispatch(
  change: typeof schema.recordEvents.$inferSelect,
  now = new Date(),
): Promise<RunOutcome[]> {
  // The rows as an automation may read them; see `withoutCredentials`.
  const event = {
    ...change,
    before: withoutCredentials(change.before),
    after: withoutCredentials(change.after),
  };
  const matching = await liveFor(event.organizationId, event.entity);
  const outcomes: RunOutcome[] = [];

  for (const { definition, version } of matching) {
    if (
      !triggerMatches(version.trigger as unknown as RecordTrigger, {
        entity: event.entity,
        action: event.action,
        changed: event.changed,
        before: event.before,
        after: event.after,
        causedByRunId: event.causedByRunId,
      })
    ) {
      continue;
    }

    /*
     * How deep this chain already is.
     *
     * A rule that edits a record can set off a rule that edits a record. "On
     * update, update" is the first automation anybody builds by accident, and
     * without a limit it runs until the database fills. Refusing by default is
     * not enough on its own: a business that deliberately chains two rules
     * together deserves a depth rather than a loop.
     */
    let depth = 0;
    if (event.causedByRunId) {
      const [parent] = await db
        .select({ depth: runs.depth })
        .from(runs)
        .where(eq(runs.id, event.causedByRunId))
        .limit(1);
      depth = (parent?.depth ?? 0) + 1;
      if (depth > MAX_DEPTH) {
        /*
         * Written down as a run of its own, the way a schedule that trimmed
         * its records is.
         *
         * This used to push an outcome into an array the sweep counts and
         * throws away, so a chain cut at the limit left nothing anywhere: no
         * run, no step, no line on the automation's history. The business's
         * second rule simply stopped happening, and the screen built to answer
         * "so why did nothing happen" had nothing to show. A stopped run with
         * the reason on it is the whole point of keeping a log.
         */
        const detail = `automations are ${depth} deep, which is further than this instance will follow`;
        const cut = await startRun(
          {
            organizationId: event.organizationId,
            definitionId: definition.id,
            versionId: version.id,
            // The event, so the once-per-event index still holds: a sweep and
            // a nudge both noticing this cut write one line, not two.
            eventId: event.id,
            status: "stopped",
            detail,
            context: {
              record: event.after ?? event.before,
              entity: event.entity,
              steps: {},
            } as unknown as Record<string, unknown>,
            depth,
            finishedAt: now,
          },
          true,
        );
        if (cut) {
          outcomes.push({ runId: cut.id, status: "stopped", detail });
        }
        continue;
      }
    }

    const context: RunContext = {
      record: event.after ?? event.before,
      before: event.before,
      entity: event.entity,
      steps: {},
      actor: version.publishedBy ? { id: version.publishedBy } : null,
    };

    /*
     * One run per event per version, enforced by the database rather than by
     * looking first. The sweep and the nudge race by design, and a check
     * followed by an insert is two automations away from sending the same
     * customer the same email twice.
     */
    const run = await startRun(
      {
        organizationId: event.organizationId,
        definitionId: definition.id,
        versionId: version.id,
        eventId: event.id,
        status: "running",
        context: context as unknown as Record<string, unknown>,
        depth,
      },
      true,
    );
    if (!run) continue;

    outcomes.push(await carryOn(run, version.steps, now));
  }

  return outcomes;
}

/**
 * Run one, now, on one record, because somebody pressed a button.
 *
 * The trigger a business reaches for while it is still deciding whether to trust
 * an automation: try it on this deal and see what it does. It is also how a rule
 * gets used for the cases a rule cannot describe — "chase this one", where the
 * judgement is a person's and only the doing is automatic.
 *
 * It runs the live version, with the same steps and the same authority as it
 * would have had on its own. A "try it" that ran something else would be a
 * rehearsal for a different performance.
 *
 * No event, so no once-per-event protection: pressing the button twice runs it
 * twice, which is what pressing a button twice means.
 */
export async function runByHand(
  orgId: string,
  definitionId: string,
  entity: string,
  record: Record<string, unknown>,
  now = new Date(),
): Promise<RunOutcome | { error: string }> {
  const [found] = await db
    .select({ definition: definitions, version: versions })
    .from(definitions)
    .innerJoin(versions, eq(versions.id, definitions.liveVersionId))
    .where(
      and(
        eq(definitions.id, definitionId),
        eq(definitions.organizationId, orgId),
        /*
         * Paused means paused, by hand as well.
         *
         * The other reading is defensible — a person asking explicitly is not
         * the same as it firing on its own — and it makes "paused" a word with
         * an exception, which is a word somebody will rely on and be wrong
         * about. Turning it back on is one press away.
         */
        eq(definitions.status, "live"),
      ),
    )
    .limit(1);
  if (!found) {
    return {
      error: "that automation is not turned on, so there is nothing to run",
    };
  }

  const context: RunContext = {
    record: withoutCredentials(record),
    before: null,
    // The record the button was pressed on, not the trigger's: "run it on
    // this contact" files its work against a contact even when the rule was
    // written watching deals.
    entity,
    steps: {},
    actor: found.version.publishedBy ? { id: found.version.publishedBy } : null,
  };

  const run = await startRun({
    organizationId: orgId,
    definitionId: found.definition.id,
    versionId: found.version.id,
    eventId: null,
    status: "running",
    context: context as unknown as Record<string, unknown>,
  });
  if (!run) return { error: "the run could not be started" };

  return carryOn(run, found.version.steps, now);
}

/**
 * Run the live version because an outside system called the address it was
 * given.
 *
 * The route did the authenticating; this only starts the run. The call's
 * payload is the run's record, so the caller feeds steps somebody with
 * `crm: manage` published — with that person's authority, never more.
 */
export async function runFromCall(
  definition: typeof definitions.$inferSelect,
  version: typeof versions.$inferSelect,
  payload: Record<string, unknown>,
  now = new Date(),
  idempotencyKey: string | null = null,
): Promise<
  | RunOutcome
  | { runId: string; status: string; detail?: string; repeated: true }
  | { error: string }
> {
  const trigger = version.trigger as { entity?: string };
  const context: RunContext = {
    record: payload,
    before: null,
    // Whatever the rule says it is about, or nothing in particular: a
    // webhook's record is the caller's payload, not a table's row.
    entity: trigger.entity ?? "webhook",
    steps: {},
    actor: version.publishedBy ? { id: version.publishedBy } : null,
  };

  /*
   * A call that brings the same `Idempotency-Key` as one in the last day is
   * the same call, sent again because the caller did not hear back.
   *
   * Asked and written under one lock, keyed on the automation and the key:
   * a provider's retries can arrive together, and two deliveries that both
   * looked first and found nothing would both start the run. The lock is
   * held only for the look and the insert, never for the steps.
   */
  const started = await db.transaction(async (tx) => {
    if (!(await stillThere(tx, definition.id))) return {};
    if (idempotencyKey) {
      await tx.execute(
        sql`select pg_advisory_xact_lock(hashtext(${`workflow-hook:${definition.id}:${idempotencyKey}`}))`,
      );
      const [first] = await tx
        .select()
        .from(runs)
        .where(
          and(
            eq(runs.organizationId, definition.organizationId),
            eq(runs.definitionId, definition.id),
            eq(runs.idempotencyKey, idempotencyKey),
            gt(runs.startedAt, new Date(now.getTime() - IDEMPOTENCY_WINDOW_MS)),
          ),
        )
        .orderBy(desc(runs.startedAt))
        .limit(1);
      if (first) return { first };
    }
    const [run] = await tx
      .insert(runs)
      .values({
        organizationId: definition.organizationId,
        definitionId: definition.id,
        versionId: version.id,
        eventId: null,
        status: "running",
        context: context as unknown as Record<string, unknown>,
        idempotencyKey,
      })
      .returning();
    return { run };
  });

  if ("first" in started && started.first) {
    const { first } = started;
    return {
      runId: first.id,
      status: first.status,
      ...(first.detail ? { detail: first.detail } : {}),
      repeated: true,
    };
  }
  if (!("run" in started) || !started.run) {
    return { error: "the run could not be started" };
  }

  return carryOn(started.run, version.steps, now);
}

/**
 * Still waiting, and still on the step it was waiting on when it was read.
 *
 * "Waiting" alone is not enough. An answer and the sweep both read a run
 * waiting on an approval; the answer carries it on into a three-day wait, and
 * the other then finds it waiting again, on the wait, and carries it on a
 * second time: the wait is skipped, and an answer doing so writes its stale
 * copy of the run's context over the one the first left. A run only ever
 * moves forward through its steps, so the step it is on says whether anybody
 * else has moved it since.
 */
function waitingWhereItWas(run: typeof runs.$inferSelect) {
  return and(
    eq(runs.id, run.id),
    eq(runs.status, "waiting"),
    eq(runs.resumeAt, run.resumeAt),
  );
}

/**
 * Carry a waiting run on because a person answered its approval.
 *
 * Claimed the way the sweep claims, so a decision and a sweep overlapping
 * cost a refused update rather than a run carried on twice.
 */
export async function resumeRun(
  run: typeof runs.$inferSelect,
  context: RunContext,
  now = new Date(),
): Promise<RunOutcome | { error: string }> {
  const [version] = await db
    .select()
    .from(versions)
    .where(
      and(
        eq(versions.id, run.versionId),
        eq(versions.organizationId, run.organizationId),
      ),
    )
    .limit(1);
  if (!version) {
    return { error: "the version this run started on is gone" };
  }
  // Paused means paused when somebody answers an approval, as it does for
  // the sweep. Nothing of the answer is kept, so it is given again once the
  // automation is back on.
  const [definition] = await db
    .select({ status: definitions.status })
    .from(definitions)
    .where(
      and(
        eq(definitions.id, run.definitionId),
        eq(definitions.organizationId, run.organizationId),
      ),
    )
    .limit(1);
  if (definition?.status !== "live") {
    return { error: "this automation is paused — turn it back on first" };
  }

  const [claimed] = await db
    .update(runs)
    .set({
      status: "running",
      wakeAt: null,
      resumedAt: sql`now()`,
      context: context as unknown as Record<string, unknown>,
    })
    .where(waitingWhereItWas(run))
    .returning();
  if (!claimed) return { error: "that run is not waiting" };

  return carryOn(claimed, version.steps, now);
}

/**
 * Do that one again — against what it was actually looking at.
 *
 * The obvious answer to a run that failed is "press run by hand on the same
 * record", and it is wrong in the one case the button exists for. Running by
 * hand reads the record **now**. A run that failed on Tuesday failed on
 * Tuesday's record, and by the time anybody is reading the log the deal has
 * been renamed, the stage has moved and the amount has changed — so the
 * re-run does something quietly different from the thing being retried, and
 * "the other end was down, do it again" becomes "do something else, once".
 *
 * So a replay starts from the run's own captured context: the record as it
 * was, and the frozen version that ran. Both halves matter. Re-running the
 * *live* version would answer a different question again — a rule edited since
 * is a different rule, and the way to try that one is to run it by hand.
 *
 * What is deliberately not carried over is what the steps produced. A replay
 * is a fresh attempt, so earlier outputs and any approval already answered
 * start empty; carrying them would replay a run that skips the part that
 * failed.
 *
 * It does everything the run did, for real. There is no dry run: a step that
 * sends an email sends one. That is what running a failed automation again is.
 */
export async function replayRun(
  orgId: string,
  runId: string,
  now = new Date(),
): Promise<RunOutcome | { error: string; status: 404 | 409 }> {
  const [original] = await db
    .select()
    .from(runs)
    .where(and(eq(runs.id, runId), eq(runs.organizationId, orgId)))
    .limit(1);
  if (!original) return { error: "not found", status: 404 };

  /*
   * A run still under way is not replayed.
   *
   * Two runs of one automation on one record, one of which is going to wake up
   * and carry on, is the automation done twice — and the second was asked for
   * by somebody who thought the first had stopped.
   */
  if (original.status === "running" || original.status === "waiting") {
    return {
      error: "that run has not finished yet, so there is nothing to run again",
      status: 409,
    };
  }

  const [found] = await db
    .select({ definition: definitions, version: versions })
    .from(versions)
    .innerJoin(definitions, eq(definitions.id, versions.definitionId))
    .where(
      and(
        eq(versions.id, original.versionId),
        eq(versions.organizationId, orgId),
      ),
    )
    .limit(1);
  if (!found) return { error: "not found", status: 404 };

  // Paused means paused, on a replay as by hand — the same reading, for the
  // same reason: a word with an exception is a word somebody relies on and is
  // wrong about.
  if (found.definition.status !== "live") {
    return {
      error: "that automation is not turned on, so there is nothing to run",
      status: 409,
    };
  }

  const captured = original.context as unknown as RunContext;
  const context: RunContext = {
    record: withoutCredentials(captured.record),
    before: withoutCredentials(captured.before ?? null),
    entity: captured.entity,
    steps: {},
    actor: found.version.publishedBy ? { id: found.version.publishedBy } : null,
  };

  /*
   * Once per run, claimed under the original's lock.
   *
   * Asked and then inserted, two presses on one failed run both found it
   * finished and both started a replay — every step done twice, two emails
   * where the business asked for one. The replay carries the original's id
   * as its key, so the second press waits on the first and finds it. A
   * replay that fails is itself a run, and that is the one to run again.
   */
  const replayKey = `replay:${original.id}`;
  const claimed = await db.transaction(async (tx) => {
    await tx
      .select({ id: runs.id })
      .from(runs)
      .where(eq(runs.id, original.id))
      .for("update");
    if (!(await stillThere(tx, original.definitionId))) return "gone";
    const [already] = await tx
      .select({ id: runs.id })
      .from(runs)
      .where(
        and(
          eq(runs.organizationId, orgId),
          eq(runs.definitionId, original.definitionId),
          eq(runs.idempotencyKey, replayKey),
        ),
      )
      .limit(1);
    if (already) return null;
    const [made] = await tx
      .insert(runs)
      .values({
        organizationId: orgId,
        definitionId: original.definitionId,
        versionId: original.versionId,
        // No event: the change that started the original has been handled, and
        // claiming it again would be refused by the once-per-event index.
        eventId: null,
        status: "running",
        context: context as unknown as Record<string, unknown>,
        idempotencyKey: replayKey,
        // Inherited, so replaying a run five deep cannot start a fresh chain
        // that goes five deeper again.
        depth: original.depth,
      })
      .returning();
    return made ?? null;
  });
  // Deleted while this was being read: there is no automation to run.
  if (claimed === "gone") return { error: "not found", status: 404 };
  if (!claimed) {
    return {
      error:
        "that run has already been run again — if that one failed too, run it again instead",
      status: 409,
    };
  }
  const run = claimed;

  return carryOn(run, found.version.steps, now);
}

/**
 * How many records one firing of a scheduled automation will act on.
 *
 * A rule that matches the whole customer book would otherwise start a run for
 * every one of them at nine on a Monday — and the first anybody knows is the
 * mail provider cutting the business off. Capped, and said out loud on the run
 * rather than quietly trimmed: a business that means to chase four hundred
 * people should know it only chased two hundred.
 */
const MAX_PER_FIRING = 200;

/**
 * Automations that run because it is Monday.
 *
 * One run per record that matches, so every step already written works
 * unchanged: the rule is "for each quiet deal, chase it" rather than "here is a
 * list, now loop". A loop inside the step engine would be a second kind of
 * control flow to resume after a wait, and this needs none.
 */
export async function fireSchedules(now = new Date()): Promise<{
  fired: number;
  runs: number;
}> {
  const live = await db
    .select({ definition: definitions, version: versions })
    .from(definitions)
    .innerJoin(versions, eq(versions.id, definitions.liveVersionId))
    .where(eq(definitions.status, "live"));

  let fired = 0;
  let started = 0;

  for (const { definition, version } of live) {
    const trigger = version.trigger as {
      kind?: string;
      entity?: string;
      when?: Condition[];
      schedule?: Schedule;
    };
    if (trigger.kind !== "schedule" || !trigger.schedule || !trigger.entity) {
      continue;
    }
    /*
     * Nine o'clock where the business is.
     *
     * Read per automation rather than once for the sweep: an instance runs one
     * business today and the loader is built so it need not for ever, and a
     * timezone cached across every organization is the kind of thing that is
     * correct until the day it silently is not.
     */
    const zone = await timezoneFor(definition.organizationId);
    if (!isDue(trigger.schedule, definition.lastScheduledAt, now, zone)) {
      continue;
    }

    /*
     * Claimed before anything is done, and only if nobody else has.
     *
     * Two instances behind a load balancer both sweep. Without the condition on
     * the old value they both read "not run yet", both fire, and a business gets
     * every chase twice on the morning it added a second server.
     */
    const [claimed] = await db
      .update(definitions)
      .set({ lastScheduledAt: now })
      .where(
        and(
          eq(definitions.id, definition.id),
          definition.lastScheduledAt
            ? eq(definitions.lastScheduledAt, definition.lastScheduledAt)
            : isNull(definitions.lastScheduledAt),
        ),
      )
      .returning();
    if (!claimed) continue;

    fired++;
    // One past the ceiling, so exactly two hundred is not reported as more.
    const matched = await matchingRecords(
      definition.organizationId,
      trigger.entity,
      trigger.when ?? [],
      MAX_PER_FIRING,
    );

    for (const record of matched.slice(0, MAX_PER_FIRING)) {
      const context: RunContext = {
        record,
        before: null,
        entity: trigger.entity,
        steps: {},
        actor: version.publishedBy ? { id: version.publishedBy } : null,
      };
      const run = await startRun({
        organizationId: definition.organizationId,
        definitionId: definition.id,
        versionId: version.id,
        eventId: null,
        status: "running",
        context: context as unknown as Record<string, unknown>,
      });
      if (!run) continue;
      started++;
      await carryOn(run, version.steps, now);
    }

    if (matched.length > MAX_PER_FIRING) {
      /*
       * Said on a run of its own rather than left to be noticed.
       *
       * A business that means to chase four hundred people and chased two
       * hundred has a problem it can only have if somebody tells it.
       */
      await startRun({
        organizationId: definition.organizationId,
        definitionId: definition.id,
        versionId: version.id,
        eventId: null,
        status: "stopped",
        detail: `there were more than ${MAX_PER_FIRING} records matching, so only the first ${MAX_PER_FIRING} were done`,
        context: { record: null, steps: {} } as unknown as Record<
          string,
          unknown
        >,
        finishedAt: now,
      });
    }
  }

  return { fired, runs: started };
}

/**
 * Runs whose process died under them, marked failed.
 *
 * A run says "running" only while something is carrying it on. A restart, a
 * deploy or a crash partway through leaves it saying so for ever: nothing
 * resumes a running run, replaying refuses one that has not finished, and the
 * log shows an automation still busy a month later.
 *
 * Failed rather than resumed, because resuming cannot be done safely. A step
 * writes its line and then the run moves its pointer on, and a step that sends
 * an email sends it before either: the run cannot tell a step that never began
 * from one that sent the email and died before saying so. Carrying on would
 * send it again. Failed is the answer every other run that could not finish
 * already gets, with the steps that did happen standing in the log above it,
 * and a person can replay it once they have looked.
 *
 * Measured on the database's clock, not the sweep's. A sweep is handed the
 * time it should act as, and tests hand it next week; how long a run has sat
 * still is real time, and so is every stamp it is measured against.
 */
export async function failAbandonedRuns(now = new Date()): Promise<number> {
  const stale = sql`greatest(
      ${runs.startedAt},
      coalesce(${runs.resumedAt}, ${runs.startedAt}),
      coalesce(
        (select max(${runSteps.at}) from ${runSteps}
          where ${runSteps.runId} = ${runs.id}
            and ${runSteps.organizationId} = ${runs.organizationId}),
        ${runs.startedAt}
      )
    ) < now() - make_interval(secs => ${STALE_AFTER_MS / 1000})`;
  // One statement, so the status and the staleness are asked together: a run
  // that moved a moment ago is not failed on the strength of a read before it.
  const failed = await db
    .update(runs)
    .set({
      status: "failed",
      detail:
        "this run stopped partway, most likely because the server restarted while it was working. The steps that say done did happen; the one after them may or may not have, so check before running it again.",
      finishedAt: now,
    })
    .where(and(eq(runs.status, "running"), stale))
    .returning({ id: runs.id });
  return failed.length;
}

/**
 * The sweep: everything nobody has looked at, and everything that has finished
 * waiting.
 *
 * Marked as handled whether or not anything matched. "Considered" is the fact
 * worth recording, and an event reconsidered every minute for ever is a table
 * that only grows.
 */
export async function sweepWorkflows(now = new Date()): Promise<{
  events: number;
  runs: number;
  resumed: number;
  scheduled: number;
  abandoned: number;
}> {
  const abandoned = await failAbandonedRuns(now);

  const waiting = await db
    .select()
    .from(schema.recordEvents)
    .where(isNull(schema.recordEvents.handledAt))
    .orderBy(asc(schema.recordEvents.at))
    .limit(BATCH);

  let started = 0;
  for (const event of waiting) {
    try {
      started += (await dispatch(event, now)).length;
    } catch {
      /*
       * One event that cannot be handled must not stop the others.
       *
       * It is still marked as handled: an event that throws on every sweep is
       * a sweep that never gets past it, and every automation in the instance
       * stops behind one bad row.
       */
    }
    await db
      .update(schema.recordEvents)
      .set({ handledAt: now })
      .where(eq(schema.recordEvents.id, event.id));
  }

  const due = await db
    .select()
    .from(runs)
    .where(
      and(
        eq(runs.status, "waiting"),
        or(isNull(runs.wakeAt), lte(runs.wakeAt, now)),
        /*
         * Only while its automation is on. Running by hand and replaying
         * both refuse a paused one, and this did not ask: a run three days
         * into a wait woke on time and did what the business had paused the
         * automation to stop. Left waiting rather than stopped, so turning
         * it back on carries it on from where it was.
         */
        sql`exists (select 1 from ${definitions}
          where ${definitions.id} = ${runs.definitionId}
            and ${definitions.status} = 'live')`,
      ),
    )
    .limit(BATCH);

  let resumed = 0;
  for (const run of due) {
    const [version] = await db
      .select()
      .from(versions)
      .where(
        and(
          eq(versions.id, run.versionId),
          // The run names its version; the organization predicate keeps a
          // resumed run inside the business that started it even if that
          // pointer ever drifts.
          eq(versions.organizationId, run.organizationId),
        ),
      )
      .limit(1);
    if (!version) continue;
    // Back to running first, so two sweeps overlapping do not both resume it.
    const [claimed] = await db
      .update(runs)
      // A retry's "will try again" is about to be out of date either way.
      .set({
        status: "running",
        wakeAt: null,
        resumedAt: sql`now()`,
        detail: null,
      })
      .where(waitingWhereItWas(run))
      .returning();
    if (!claimed) continue;
    await carryOn(claimed, version.steps, now);
    resumed++;
  }

  // And the automations that run because it is Monday rather than because
  // something changed.
  const scheduled = await fireSchedules(now);

  return {
    events: waiting.length,
    runs: started + scheduled.runs,
    resumed,
    scheduled: scheduled.fired,
    abandoned,
  };
}
