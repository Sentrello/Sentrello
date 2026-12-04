import { declareClassification } from "@sentrello/module-sdk";
import * as projectSchema from "./schema";

/**
 * Every table this module adds, looked at once and decided about.
 *
 * The platform refuses a retention policy pointed at a statutory record, but
 * the refusal is by name and the list of names is Core's — and `addRetention`
 * now refuses a policy against any table no repository has placed at all. This
 * is where this module places its own.
 *
 * Being in `ORDINARY_TABLES` is not permission to sweep anything. It says only
 * that losing one would not stop a business answering an auditor.
 *
 * The four money tables this module holds — time entries, cost entries and the
 * dated rates the two were struck at — are not here and must never be. Each is
 * evidence behind an invoice line and a posted journal entry, and Core's
 * `STATUTORY_TABLES` names all four. They were listed here for a while, marked
 * as waiting for Core to take them, and this is the day it did.
 *
 * `projects.budgets` and `projects.budget_lines` are absent for a different
 * reason: they are already refused by a bare-name collision with the accounting
 * tables of the same names. Accidental, and right.
 */
export const ORDINARY_TABLES = [
  "projects.projects",
  "projects.tasks",
  "projects.task_statuses",
  "projects.task_relations",
  "projects.task_watchers",
  // Who did what to a task and when. A fact about the work, not about money.
  "projects.task_activity",
  "projects.saved_views",
  "projects.board_columns",
  "projects.project_shares",
  "projects.project_schedules",
  "projects.working_days",
] as const;

/** What the declaration found wanting, for the suite beside this to assert. */
export const CLASSIFICATION_GAPS = declareClassification(
  projectSchema,
  ORDINARY_TABLES,
);
