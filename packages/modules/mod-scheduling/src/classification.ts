import { declareClassification } from "@sentrello/module-sdk";
import * as schema from "./schema";

/**
 * A diary.
 *
 * A booking is an appointment, not a sale; what was charged for it is an
 * invoice in Core's tables, and that is where the money is.
 *
 * Declared when the schema loads, not asserted in a test.
 *
 * `addRetention` refuses a policy pointed at a table no repository has placed,
 * so a module that skips this does not start — which is the point: the
 * guarantee used to hold only where somebody remembered to check it, and this
 * repository is where the evidence lives.
 *
 * Only the ordinary half is named here. Anything in this module that is
 * evidence of money is in `STATUTORY_TABLES` in the module SDK instead: one
 * shared list, so a policy written in any repository is refused by the same
 * rule. Being on this list is not permission to sweep a table — it says only
 * that losing it would not stop a business answering an auditor.
 */
export const ORDINARY_TABLES = [
  "scheduling_booking_events",
  "scheduling_bookings",
  "scheduling_business_hours",
  "scheduling_calendar_feeds",
  "scheduling_date_overrides",
  "scheduling_external_busy",
  "scheduling_private_links",
  "scheduling_questions",
  "scheduling_schedule_intervals",
  "scheduling_schedules",
  "scheduling_service_hosts",
  "scheduling_services",
  "scheduling_settings",
  "scheduling_time_off",
] as const;

/**
 * The gaps, returned rather than swallowed, so this repository's suite can
 * assert there are none — a declaration that quietly left a table unplaced
 * would still let the module start, and the refusal would arrive later as a
 * policy that could not register.
 */
export const classification = declareClassification(schema, ORDINARY_TABLES);
