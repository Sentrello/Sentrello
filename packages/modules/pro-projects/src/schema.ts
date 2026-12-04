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
  boolean,
  check,
  date,
  index,
  integer,
  jsonb,
  pgSchema,
  smallint,
  sql,
  text,
  timestamp,
  unique,
  uuid,
} from "@sentrello/db/orm";

/**
 * The module's own Postgres schema.
 *
 * `projects.tasks` rather than `project_tasks`, and — more to the point — a
 * schema of its own means this module can never argue with the CRM about the
 * word "tasks". The CRM already has a table by that name meaning something
 * entirely different: a follow-up hanging off a contact. Both are the right
 * word for what they hold, and neither should have to give it up.
 */
export const projects = pgSchema("projects");

/**
 * A piece of work being done for somebody, with a start, an end and money.
 *
 * Narrower than the reference, where a project is a container for anything —
 * a department, a product line, a permanent team. Narrow buys the connections:
 * because a project is a job for a customer, it can carry the customer, and
 * because it has money attached it can carry the accounting class that answers
 * whether it made any.
 */
export const project = projects.table(
  "projects",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    /**
     * The short form that prefixes every task: `KITCHEN-14`.
     *
     * A number alone is unreadable across projects — "did you finish 214?" —
     * and every reference the target market uses out loud has a word in it.
     */
    key: text("key").notNull(),
    description: text("description"),
    /**
     * on_track | at_risk | off_track | finished
     *
     * Deliberately four words and not a number. A percentage invites a
     * conversation about whether it is 60 or 65; these three plus finished are
     * the answer somebody actually gives when asked how the job is going.
     */
    status: text("status").notNull().default("on_track"),
    /** Why it is at risk or off track, in the words of whoever set it. */
    statusNote: text("status_note"),

    /** Subprojects. A portfolio is this column, not a separate object. */
    parentId: uuid("parent_id"),

    startsOn: date("starts_on"),
    endsOn: date("ends_on"),

    /**
     * Who it is for.
     *
     * Either, neither or both: a job can be for a company, for one person, or
     * be internal and for nobody. Not a foreign key across schemas — the CRM
     * owns those rows and this module checks ownership on write instead.
     */
    contactId: uuid("contact_id"),
    companyId: uuid("company_id"),

    /**
     * The accounting class this project's money belongs to.
     *
     * The whole reason "did the kitchen job make money" is a question the
     * ledger answers rather than this module: every cost and every invoice
     * line tagged with this class already appears in a profit and loss filtered
     * to it. Without this the module would have to keep its own second set of
     * books, which is the thing the platform exists not to do.
     */
    classId: uuid("class_id"),

    /** A project kept to be copied rather than worked on. */
    isTemplate: boolean("is_template").notNull().default(false),
    archivedAt: timestamp("archived_at"),

    /** Against fields this business defined for itself. */
    customValues: jsonb("custom_values").$type<Record<string, unknown>>(),

    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
  },
  (t) => [
    // The key is how a task is named out loud, so it has to be unique to the
    // business — two projects called PROJ makes PROJ-14 ambiguous.
    unique("projects_key_unq").on(t.organizationId, t.key),
    index("projects_org_idx").on(t.organizationId, t.archivedAt),
    index("projects_parent_idx").on(t.organizationId, t.parentId),
    index("projects_contact_idx").on(t.organizationId, t.contactId),
    index("projects_company_idx").on(t.organizationId, t.companyId),
  ],
);

/**
 * The statuses this business's tasks move through, per project.
 *
 * Data rather than an enum, for the reason the CRM's deal stages are data: a
 * hard-coded "in progress" is a business being told how it works by software
 * that has never met it. A builder's board reads Quoted, Booked, On site,
 * Snagging, Done.
 *
 * What is *not* here is the reference's transition matrix — which role may
 * move which type from which status to which other. That is a real tool at two
 * hundred people and an empty configuration screen at nine.
 */
export const taskStatus = projects.table(
  "task_statuses",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    projectId: uuid("project_id").notNull(),
    label: text("label").notNull(),
    position: integer("position").notNull().default(0),
    /**
     * Whether work in this status counts as finished.
     *
     * Data, not a name: a business whose last column is "Invoiced" should not
     * have to call it Done for the progress figures to work.
     */
    isClosed: boolean("is_closed").notNull().default(false),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (t) => [index("task_statuses_project_idx").on(t.organizationId, t.projectId)],
);

/**
 * One item of work.
 *
 * The reference calls this a work package and means it to cover a task, a
 * feature, a risk, a bug and a change request. Ours is called a task because
 * that is the word the target market uses, and carries a `type` for the two
 * distinctions that survive at this size: a milestone is a date with no
 * duration, a phase is a container for other tasks.
 */
export const task = projects.table(
  "tasks",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    projectId: uuid("project_id").notNull(),
    /** Sequential within the project, so the key reads `KITCHEN-14`. */
    number: integer("number").notNull(),

    subject: text("subject").notNull(),
    description: text("description"),

    /** task | milestone | phase */
    type: text("type").notNull().default("task"),
    statusId: uuid("status_id"),
    /** 1 low, 2 normal, 3 high, 4 urgent. Ordered so a sort means something. */
    priority: integer("priority").notNull().default(2),

    /** A platform user. No module invents its own accounts. */
    assigneeId: text("assignee_id"),

    parentId: uuid("parent_id"),
    /** Hand-ordered within a board column. */
    position: integer("position").notNull().default(0),

    startsOn: date("starts_on"),
    endsOn: date("ends_on"),
    /**
     * Working days, not calendar days.
     *
     * Stored as well as the two dates because it is the figure a person edits:
     * "three days" survives the start moving, where a finish date does not.
     */
    durationDays: integer("duration_days"),

    /**
     * Whether the dates are somebody's decision or derived.
     *
     * `manual` by default and for anything with neither a predecessor nor a
     * child — the same rule as the reference, and for the same reason: a task
     * with nothing to derive from can only have the dates it was given.
     */
    scheduling: text("scheduling").notNull().default("manual"),

    /** Planned effort, in minutes. Minutes for the same reason money is cents. */
    estimateMinutes: integer("estimate_minutes"),
    /** 0-100, set by hand on a leaf and derived on a parent. */
    percentComplete: integer("percent_complete").notNull().default(0),

    /** Chargeable to the customer unless somebody says otherwise. */
    billable: boolean("billable").notNull().default(true),

    customValues: jsonb("custom_values").$type<Record<string, unknown>>(),
    closedAt: timestamp("closed_at"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
  },
  (t) => [
    unique("tasks_number_unq").on(t.organizationId, t.projectId, t.number),
    index("tasks_project_idx").on(t.organizationId, t.projectId),
    index("tasks_assignee_idx").on(t.organizationId, t.assigneeId),
    index("tasks_parent_idx").on(t.organizationId, t.parentId),
    index("tasks_status_idx").on(t.organizationId, t.statusId),
    // The team planner and the capacity figures both ask "what is booked in
    // this window", which is this index.
    index("tasks_dates_idx").on(t.organizationId, t.startsOn, t.endsOn),
  ],
);

/**
 * How two tasks are connected.
 *
 * Four kinds, of the reference's seven. `precedes` is the only one that moves
 * a date; `blocks` is the only other one that stops anything happening. The
 * three that were dropped — duplicates, includes, requires — were link types
 * nobody in the target market could tell apart from "relates".
 */
export const taskRelation = projects.table(
  "task_relations",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    /** precedes | blocks | relates */
    kind: text("kind").notNull(),
    fromTaskId: uuid("from_task_id").notNull(),
    toTaskId: uuid("to_task_id").notNull(),
    /**
     * Working days between the two, on `precedes` only.
     *
     * Negative is allowed and means overlap: the plasterer can start before
     * the electrician has quite finished, which is how the job actually runs.
     */
    lagDays: integer("lag_days").notNull().default(0),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (t) => [
    unique("task_relations_unq").on(
      t.organizationId,
      t.kind,
      t.fromTaskId,
      t.toTaskId,
    ),
    index("task_relations_from_idx").on(t.organizationId, t.fromTaskId),
    index("task_relations_to_idx").on(t.organizationId, t.toTaskId),
  ],
);

/**
 * An hour somebody worked, against a task.
 *
 * The reference has no concept of a billable hour, because it is not sitting
 * next to an invoice run. Ours is, so this table is the join between work and
 * money — and `invoiceLineId` is the guard that stops the same hour being
 * charged twice, which is the mistake a customer would mind most.
 */
export const timeEntry = projects.table(
  "time_entries",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    projectId: uuid("project_id").notNull(),
    taskId: uuid("task_id"),
    /** Who did the work. A platform user. */
    userId: text("user_id").notNull(),

    spentOn: date("spent_on").notNull(),
    minutes: integer("minutes").notNull(),
    comment: text("comment"),

    billable: boolean("billable").notNull().default(true),
    /**
     * What the hour cost the business, in cents, at the rate of the day.
     *
     * Frozen at entry rather than looked up when read: a rate rise next April
     * must not silently rewrite what last month's job cost.
     */
    costCents: integer("cost_cents"),
    /** What it is charged at, if that differs from what it cost. */
    chargeCents: integer("charge_cents"),

    /** The invoice line this hour became. Set once, never reused. */
    invoiceLineId: uuid("invoice_line_id"),
    /**
     * Unused, and labour is deliberately not posted from here.
     *
     * This said "the journal entry that put the labour cost in the books", and
     * nothing ever wrote it: only a *cost* entry posts, which is the out-of-
     * pocket side. An hour recorded against a job is already an expense in the
     * books by whatever route the business pays for it, so posting it again here
     * would double the same wage — and a budget reads labour actual off these
     * rows directly, which is the figure the screen is asked for.
     *
     * Kept rather than dropped because a posting from here is a real question
     * for a business that pays subcontractors by the hour, and the column is
     * where the answer would go. The comment is what was wrong.
     */
    journalEntryId: uuid("journal_entry_id"),

    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
  },
  (t) => [
    index("time_entries_project_idx").on(
      t.organizationId,
      t.projectId,
      t.spentOn,
    ),
    index("time_entries_task_idx").on(t.organizationId, t.taskId),
    index("time_entries_user_idx").on(t.organizationId, t.userId, t.spentOn),
    // "What can I invoice for this job" is one indexed read, not a scan.
    index("time_entries_billable_idx").on(
      t.organizationId,
      t.projectId,
      t.invoiceLineId,
    ),
  ],
);

/**
 * What an hour of somebody's time costs, from a date.
 *
 * Dated because a rate change is not retrospective. The reference does the
 * same thing for the same reason, and it is the one piece of its cost model
 * that is unarguably right: last year's hours cost last year's rate, or the
 * books are wrong about a year nobody can go back and fix.
 */
export const hourlyRate = projects.table(
  "hourly_rates",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    userId: text("user_id").notNull(),
    /** Null means the business's default for anyone without their own. */
    validFrom: date("valid_from").notNull(),
    /** What it costs the business. */
    costCents: integer("cost_cents").notNull(),
    /** What the customer is charged. */
    chargeCents: integer("charge_cents").notNull(),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (t) => [
    unique("hourly_rates_unq").on(t.organizationId, t.userId, t.validFrom),
    index("hourly_rates_user_idx").on(t.organizationId, t.userId),
  ],
);

/**
 * Something bought for a job that is not somebody's time.
 *
 * Skip hire, a scaffold, counsel's fee. The reference calls these cost types
 * with units and a rate per unit; the shape is right and is kept.
 */
export const costType = projects.table(
  "cost_types",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    /** "day", "m²", "load" — what one of it is. */
    unit: text("unit").notNull().default("unit"),
    unitCostCents: integer("unit_cost_cents").notNull().default(0),
    unitChargeCents: integer("unit_charge_cents").notNull().default(0),
    /** Which expense account it posts to, so the books stay readable. */
    accountId: uuid("account_id"),
    archivedAt: timestamp("archived_at"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (t) => [index("cost_types_org_idx").on(t.organizationId, t.archivedAt)],
);

/** One purchase of a cost type against a job. */
export const costEntry = projects.table(
  "cost_entries",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    projectId: uuid("project_id").notNull(),
    taskId: uuid("task_id"),
    costTypeId: uuid("cost_type_id").notNull(),
    userId: text("user_id"),

    spentOn: date("spent_on").notNull(),
    /** Thousandths, so half a day of scaffold is 500 and not 0.5. */
    unitsMilli: integer("units_milli").notNull(),
    costCents: integer("cost_cents").notNull(),
    chargeCents: integer("charge_cents").notNull(),
    comment: text("comment"),

    billable: boolean("billable").notNull().default(true),
    invoiceLineId: uuid("invoice_line_id"),
    /**
     * The entry this cost became, kept for tracing and not for undoing it.
     *
     * Written when the cost posts and read by nothing, which is right: the money
     * was spent, so deleting the job it was spent on must not un-spend it. The
     * entry stays in the books and this is the thread back to the row that made
     * it, for whoever is asked why an expense is there.
     *
     * The posting and the row are one commit — see the comment on
     * `postJournalEntry` in `budgets.ts` — so this is never null on a row that
     * exists, and never points at an entry that does not.
     */
    journalEntryId: uuid("journal_entry_id"),

    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (t) => [
    index("cost_entries_project_idx").on(
      t.organizationId,
      t.projectId,
      t.spentOn,
    ),
    index("cost_entries_task_idx").on(t.organizationId, t.taskId),
  ],
);

/**
 * What the job was supposed to cost.
 *
 * Planned labour and planned materials, against which the two entry tables
 * above are the actuals. The reference splits these into separate rows per
 * person and per cost type; ours keeps that in `budgetLine` and holds the
 * totals here so the common question — "are we over?" — is one read.
 */
export const budget = projects.table(
  "budgets",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    projectId: uuid("project_id").notNull(),
    name: text("name").notNull(),
    /**
     * The date the planned figures were priced at.
     *
     * Which dated hourly rate a planned hour uses. Without it, re-opening last
     * year's budget would silently reprice it at today's rates and show a
     * variance that never happened.
     */
    pricedOn: date("priced_on").notNull(),
    plannedLabourCents: integer("planned_labour_cents").notNull().default(0),
    plannedUnitCents: integer("planned_unit_cents").notNull().default(0),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
  },
  (t) => [index("budgets_project_idx").on(t.organizationId, t.projectId)],
);

/** One line of a budget: so many hours of somebody, or so many of something. */
export const budgetLine = projects.table(
  "budget_lines",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    budgetId: uuid("budget_id").notNull(),
    /** labour | units */
    kind: text("kind").notNull(),
    /** Whose hours, on a labour line. */
    userId: text("user_id"),
    /** What was bought, on a units line. */
    costTypeId: uuid("cost_type_id"),
    /** Minutes on a labour line, thousandths of a unit on a units line. */
    quantity: integer("quantity").notNull(),
    amountCents: integer("amount_cents").notNull(),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (t) => [index("budget_lines_budget_idx").on(t.organizationId, t.budgetId)],
);

/**
 * The working week, and the days the business is shut.
 *
 * Scheduling is in working days, so this is not decoration: a three-day task
 * starting Thursday finishes Monday, and a bank holiday moves it to Tuesday.
 * One row per organisation.
 */
export const workingDays = projects.table("working_days", {
  organizationId: text("organization_id")
    .primaryKey()
    .references(() => organizations.id, { onDelete: "cascade" }),
  /** Sunday is 0, matching `Date#getDay`, so nothing has to convert. */
  weekdays: jsonb("weekdays").$type<number[]>().notNull(),
  /** Dates the business is shut, as YYYY-MM-DD. */
  holidays: jsonb("holidays").$type<string[]>().notNull(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
});

/** Somebody who wants to hear about a task without being assigned it. */
export const taskWatcher = projects.table(
  "task_watchers",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    taskId: uuid("task_id").notNull(),
    userId: text("user_id").notNull(),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (t) => [
    unique("task_watchers_unq").on(t.organizationId, t.taskId, t.userId),
    index("task_watchers_task_idx").on(t.organizationId, t.taskId),
  ],
);

/**
 * What was said and what changed, in one stream.
 *
 * Comments and field changes together rather than in two tables, because the
 * thing a person reads is one list in date order — "moved to On site, then
 * Sam said the bricks are late" — and two tables make that a merge every time
 * anybody opens a task.
 */
export const taskActivity = projects.table(
  "task_activity",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    taskId: uuid("task_id").notNull(),
    userId: text("user_id"),
    /** comment | change */
    kind: text("kind").notNull(),
    body: text("body"),
    /** [{ field, from, to }] on a change. */
    changes:
      jsonb("changes").$type<{ field: string; from: unknown; to: unknown }[]>(),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (t) => [
    index("task_activity_task_idx").on(t.organizationId, t.taskId, t.createdAt),
  ],
);

/**
 * A saved way of looking at the work.
 *
 * The reference calls these queries and boards and keeps them apart. They are
 * the same thing stored twice — a filter, a grouping and a shape — so here they
 * are one table with a `display`.
 */
export const savedView = projects.table(
  "saved_views",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    /** Null means it spans every project. */
    projectId: uuid("project_id"),
    name: text("name").notNull(),
    /** list | board | gantt | calendar | planner */
    display: text("display").notNull().default("list"),
    /**
     * What the columns are, on a board.
     *
     * status | assignee | milestone | subproject | parent | manual — the
     * reference's board types, as a field rather than six kinds of object.
     * `manual` is its basic board: lists somebody named, moving a card between
     * them changing nothing.
     */
    groupBy: text("group_by"),
    filters: jsonb("filters").$type<Record<string, unknown>>(),
    /** Whose it is. Null means everybody's. */
    ownerId: text("owner_id"),
    position: integer("position").notNull().default(0),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (t) => [index("saved_views_project_idx").on(t.organizationId, t.projectId)],
);

/**
 * The columns of a hand-made board, and which tasks sit in them.
 *
 * Only for `groupBy: "manual"`. Every other board derives its columns from a
 * field the task already has, which is what makes dropping a card mean
 * something — the reference's distinction between a basic board and an action
 * board, kept.
 */
export const boardColumn = projects.table(
  "board_columns",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    viewId: uuid("view_id").notNull(),
    label: text("label").notNull(),
    position: integer("position").notNull().default(0),
    /** Task ids in this column, in the order somebody dragged them. */
    taskIds: jsonb("task_ids").$type<string[]>().notNull(),
  },
  (t) => [index("board_columns_view_idx").on(t.organizationId, t.viewId)],
);

/**
 * A read-only link to one project's plan, for somebody with no account.
 *
 * The same shape as the invoice page: the token in the link is the whole
 * credential. A customer asking "where are we" is the most common question a
 * job attracts, and answering it should not require creating them an account.
 */
export const projectShare = projects.table(
  "project_shares",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    projectId: uuid("project_id").notNull(),
    token: text("token").notNull().unique(),
    /** Whether the customer may see money as well as dates. */
    showMoney: boolean("show_money").notNull().default(false),
    revokedAt: timestamp("revoked_at"),
    lastViewedAt: timestamp("last_viewed_at"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (t) => [
    index("project_shares_project_idx").on(t.organizationId, t.projectId),
  ],
);

/**
 * A job that comes round again.
 *
 * The gap this fills, in the audit's words: "a firm doing the same three-week
 * onboarding for every new client copies a template by hand each time —
 * templates exist; scheduling them does not." A maintenance visit every month,
 * a quarterly review, an annual service.
 *
 * It stores **which template and how often**, and nothing about the jobs it
 * has made: those are ordinary projects the moment they exist, and a schedule
 * that owned them would be a second place to look for a job somebody is doing.
 * `lastRunOn` is a record of the schedule, not a link to its output.
 */
export const projectSchedule = projects.table(
  "project_schedules",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    /** The project copied each time. Nothing stops it being a live job. */
    templateProjectId: uuid("template_project_id").notNull(),
    /**
     * How often, in months or weeks — the two units a business says out loud.
     * Days are deliberately absent: "every 90 days" and "every quarter" drift
     * apart within a year, and the second is what somebody means.
     */
    everyMonths: integer("every_months"),
    everyWeeks: integer("every_weeks"),
    /** The next one's start date, which is also what makes a run due. */
    nextOn: date("next_on").notNull(),
    /**
     * The day of the month it falls on, 1 to 31. `nextOn` cannot say it once
     * February has clamped the 31st to the 28th, so without this every month
     * after stayed on the 28th. Null steps from `nextOn` itself.
     */
    anchorDay: smallint("anchor_day"),
    /**
     * Stops without losing the setup. A business that suspends its maintenance
     * round for a winter should find it where it left it.
     */
    pausedAt: timestamp("paused_at"),
    lastRunOn: date("last_run_on"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (t) => [
    index("project_schedules_due_idx").on(t.nextOn),
    index("project_schedules_org_idx").on(t.organizationId),
    check(
      "project_schedules_anchor_day_check",
      sql`${t.anchorDay} BETWEEN 1 AND 31`,
    ),
  ],
);
