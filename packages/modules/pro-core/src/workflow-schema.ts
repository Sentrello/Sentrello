/*
 * Every row here says which organization owns it, and Postgres is told so.
 *
 * It was only ever a text column. Deleting an organization therefore left
 * this module's rows standing — invisible, because every query in the product
 * filters by organization, and so found only by the sweeps that walk every
 * row regardless: those pick orphans up, count them, and work on them for a
 * business that no longer exists. `ON DELETE CASCADE` makes
 * `DELETE FROM organizations` the whole of removing a business, and it reaches
 * this module's schema whether or not the module is loaded.
 */
import { organizations } from "@sentrello/db";
import {
  index,
  integer,
  jsonb,
  pgSchema,
  text,
  timestamp,
  unique,
  uuid,
} from "@sentrello/db/orm";

/**
 * The module's own Postgres schema.
 *
 * `workflows.runs` rather than `workflow_runs`, and more to the point a schema
 * of its own means nothing here can ever argue with another module about a
 * word. "Runs", "steps" and "versions" are exactly the words three other things
 * in this product would also like.
 */
export const workflows = pgSchema("workflows");

/**
 * An automation, as a business thinks of it: a name and whether it is on.
 *
 * What it actually *does* lives in a version, never here. Editing a live
 * automation in place is the worst failure this feature can have — a
 * half-finished rule firing on real customers, sending real email — so the
 * thing that runs is always a published version and editing always makes a
 * draft.
 */
export const definitions = workflows.table(
  "definitions",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    description: text("description"),
    /** draft | live | paused */
    status: text("status").notNull().default("draft"),
    /**
     * The version that is running, if any.
     *
     * Null while an automation has never been published, and after it is
     * paused. Pausing points this at nothing rather than deleting anything: the
     * commonest reason to pause is that something is wrong, and the version
     * that was running is the thing somebody needs to look at.
     */
    liveVersionId: uuid("live_version_id"),
    /**
     * When a scheduled automation last came round.
     *
     * Runtime state, so it lives on the automation rather than on the frozen
     * version. It is also what stops a sweep running every minute from firing a
     * daily rule sixty times an hour.
     */
    lastScheduledAt: timestamp("last_scheduled_at"),
    /**
     * The credential a webhook-triggered automation answers to.
     *
     * Minted the first time a webhook version is published and then kept:
     * whoever was given the address keeps working across republishes, which
     * is the point of giving them an address. Runtime state like
     * `lastScheduledAt`, so it lives here rather than on the frozen version.
     */
    webhookSecret: text("webhook_secret"),
    createdBy: text("created_by"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  (t) => [index("workflow_definitions_org_idx").on(t.organizationId, t.status)],
);

/**
 * What an automation did at a point in time, frozen.
 *
 * A run always names the version it ran, so "why did this customer get that
 * email in March" is answerable in March's terms rather than against whatever
 * the rule says today. That question gets asked, and answering it with the
 * current definition is answering a different question confidently.
 */
export const versions = workflows.table(
  "versions",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    definitionId: uuid("definition_id").notNull(),
    version: integer("version").notNull(),
    /**
     * What starts it.
     *
     * `{ kind: "record", entity: "deal", action: "updated", fields: ["stage"],
     * when: {...} }` — the entity is a name rather than one of a fixed list,
     * because a business automates the records it has, including the ones it
     * added itself.
     */
    trigger: jsonb("trigger").$type<Record<string, unknown>>().notNull(),
    /** What it does, in order. Each step names its kind and its settings. */
    steps: jsonb("steps")
      .$type<Record<string, unknown>[]>()
      .notNull()
      .default([]),
    publishedAt: timestamp("published_at"),
    /**
     * Whose authority it runs with.
     *
     * An automation acts as the person who published it, so everything it does
     * is attributable and refusable by the same rules they are. An automation
     * that could do more than the person who wrote it is a way to escalate
     * privilege by writing a rule.
     */
    publishedBy: text("published_by"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (t) => [
    index("workflow_versions_definition_idx").on(t.definitionId, t.version),
    unique("workflow_versions_unique").on(t.definitionId, t.version),
  ],
);

/**
 * One firing, start to finish.
 *
 * Kept whether it worked or not, and kept with what it was working on. "Why did
 * this happen" is the question this feature generates most, and an automation
 * that cannot answer it is one nobody dares turn on.
 */
export const runs = workflows.table(
  "runs",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    definitionId: uuid("definition_id").notNull(),
    versionId: uuid("version_id").notNull(),
    /**
     * The change that started it.
     *
     * Unique with the version, so one event fires one automation once however
     * many times the sweep and the nudge both notice it.
     */
    eventId: uuid("event_id"),
    /** running | waiting | done | failed | stopped */
    status: text("status").notNull().default("running"),
    /**
     * Everything the steps can read: the record that changed, and what each
     * step before this one produced.
     *
     * The weight of this table is here and in `run_steps`. What is heavy is
     * exactly what is personal, which is why erasure and retention empty the
     * same keys (`CONTEXT_PAYLOADS`) and leave the same row standing.
     */
    context: jsonb("context").$type<Record<string, unknown>>().notNull(),
    /** Which step to carry on from, for a run that is waiting. */
    resumeAt: integer("resume_at").notNull().default(0),
    /** When a wait is over and the sweep should pick it up again. */
    wakeAt: timestamp("wake_at"),
    /**
     * When a waiting run was last carried on.
     *
     * The sweep's way of telling a run that is busy from one whose process
     * died under it. A run's last step line says when it last moved, except
     * just after it wakes: the line then is the wait's, days old, and a run
     * three seconds into its next step would look abandoned.
     */
    resumedAt: timestamp("resumed_at"),
    /**
     * The caller's `Idempotency-Key`, on a run a webhook started.
     *
     * A provider that did not hear back sends the same call again with the
     * same key, and the second delivery has to answer with the first run
     * rather than start another. On a replay it is `replay:` and the run it
     * replays, so one run is replayed once however many presses arrive.
     * Null on every other kind of run.
     */
    idempotencyKey: text("idempotency_key"),
    /** Why it stopped, in the words somebody can act on. */
    detail: text("detail"),
    /**
     * How many automations deep this is.
     *
     * A rule that updates a record can trigger a rule that updates a record.
     * "On update, update" is the first automation anybody builds by accident,
     * and without a depth it runs until the database fills.
     */
    depth: integer("depth").notNull().default(0),
    startedAt: timestamp("started_at").defaultNow().notNull(),
    finishedAt: timestamp("finished_at"),
  },
  (t) => [
    index("workflow_runs_org_idx").on(t.organizationId, t.startedAt),
    // Retention's own query: this organisation's finished runs, oldest first.
    // `startedAt` above will not do — a run that waited six months is old when
    // it finished, not when it began.
    index("workflow_runs_finished_idx").on(t.organizationId, t.finishedAt),
    index("workflow_runs_definition_idx").on(t.definitionId, t.startedAt),
    // The webhook's question: has this automation already had this key.
    index("workflow_runs_idempotency_idx").on(t.definitionId, t.idempotencyKey),
    // The sweep's own query: what is waiting, and due.
    index("workflow_runs_waiting_idx").on(t.status, t.wakeAt),
    unique("workflow_runs_once_per_event").on(t.versionId, t.eventId),
  ],
);

/** What each step was given, what it produced, and whether it worked. */
export const runSteps = workflows.table(
  "run_steps",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    runId: uuid("run_id").notNull(),
    position: integer("position").notNull(),
    /** The step's own name, so later steps can read what it produced. */
    name: text("name").notNull(),
    kind: text("kind").notNull(),
    /** done | skipped | failed | waiting */
    status: text("status").notNull(),
    input: jsonb("input").$type<Record<string, unknown>>(),
    output: jsonb("output").$type<Record<string, unknown>>(),
    detail: text("detail"),
    at: timestamp("at").defaultNow().notNull(),
  },
  (t) => [index("workflow_run_steps_run_idx").on(t.runId, t.position)],
);

/**
 * The keys of `runs.context` that hold a copy of something.
 *
 * `record` is what the run was working on, `before` is what a replay started
 * from, `steps` is what each earlier step produced, `approvals` is whatever a
 * run is holding for a person to agree to. Everything else in the context —
 * `entity`, `actor` — is a word and an id, weighs nothing, and is the part
 * that keeps a log legible.
 *
 * One list, here beside the column, because two things empty it for two
 * different reasons: an erasure request, and the retention window. Two lists
 * would agree for a fortnight and then quietly stop, and the one that drifted
 * would be the one nobody was watching.
 */
export const CONTEXT_PAYLOADS = [
  "record",
  "before",
  "steps",
  "approvals",
] as const;

/**
 * How long this business keeps what its automations did.
 *
 * Two horizons rather than one, because "why did nothing happen" and "what did
 * your system do in March" are different questions with different answers.
 * Kept per organisation and not per automation: a business decides how long it
 * keeps records, and asking that question once per rule is how it gets
 * answered differently forty times.
 */
export const settings = workflows.table("settings", {
  organizationId: text("organization_id")
    .primaryKey()
    .references(() => organizations.id, { onDelete: "cascade" }),
  /**
   * How long the detail is kept, in days. Zero keeps it for ever.
   *
   * Ninety, because the question the detail answers is asked within days of
   * the run — "it did not fire, why" — and a quarter covers a monthly rule's
   * last three firings and a bookkeeper closing a quarter. Past that, the copy
   * of the record in the log is a copy of something that has since changed,
   * and it misleads about as often as it helps.
   */
  detailDays: integer("detail_days").notNull().default(90),
  /**
   * How long the run itself is kept, in days. Zero keeps it for ever.
   *
   * Two years, because the other question — what did this business's software
   * do, and when — is asked by an accountant, an insurer or a disgruntled
   * customer long after anybody cares what was in the payload, and the summary
   * that answers it is about two hundred bytes. It is also the horizon at
   * which an unpruned table on a machine nobody watches becomes somebody's
   * Saturday.
   */
  summaryDays: integer("summary_days").notNull().default(730),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
});
