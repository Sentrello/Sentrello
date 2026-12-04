/**
 * Deciding whether a change is the one an automation was waiting for.
 *
 * Pure, and separated from everything that touches a database, because this is
 * the half that is wrong in interesting ways. A rule that fires when it should
 * not sends a customer an email they did not earn; a rule that does not fire
 * when it should is a business quietly not doing the thing it thinks it does.
 * Both are worth a test apiece rather than a mock of the world.
 */

export interface RecordEvent {
  entity: string;
  action: string;
  changed: string[];
  before: Record<string, unknown> | null;
  after: Record<string, unknown> | null;
  /** Null when a person did it, set when an automation did. */
  causedByRunId?: string | null;
}

export interface RecordTrigger {
  kind: "record";
  /** "deal", "contact", or whatever a business calls its own records. */
  entity: string;
  /** created | updated | deleted | any */
  action?: string;
  /**
   * Narrow it to a change in one of these.
   *
   * The difference between "when the stage becomes won" and "when the stage is
   * won" — and the second, written as a condition with no field, is true every
   * time anything else on the deal is edited afterwards. A business that means
   * the first and writes the second emails a customer once a week for ever.
   */
  fields?: string[];
  /** Everything that must hold of the record as it now is. */
  when?: Condition[];
  /**
   * Whether an automation's own work may set this off.
   *
   * Off by default and rarely right to turn on. Two rules that each update
   * something the other watches are a loop, and the first one anybody writes by
   * accident.
   */
  includeAutomated?: boolean;
}

export interface Condition {
  field: string;
  is:
    | "equals"
    | "not"
    | "contains"
    | "empty"
    | "not-empty"
    | "greater"
    | "less"
    | "changed-to"
    | "changed-from";
  value?: unknown;
}

/** Reads `address.city` as well as `stage`, because records have shapes. */
export function valueAt(
  record: Record<string, unknown> | null | undefined,
  path: string,
): unknown {
  if (!record) return undefined;
  let here: unknown = record;
  for (const part of path.split(".")) {
    if (here === null || typeof here !== "object") return undefined;
    here = (here as Record<string, unknown>)[part];
  }
  return here;
}

function asNumber(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function same(a: unknown, b: unknown): boolean {
  // By their JSON, so two equal dates and two equal addresses are equal. By
  // identity they never are, and a condition on a date would never hold.
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
}

export function holds(condition: Condition, event: RecordEvent): boolean {
  const now = valueAt(event.after, condition.field);
  const was = valueAt(event.before, condition.field);

  switch (condition.is) {
    case "equals":
      return same(now, condition.value);
    case "not":
      return !same(now, condition.value);
    case "contains":
      return String(now ?? "")
        .toLowerCase()
        .includes(String(condition.value ?? "").toLowerCase());
    case "empty":
      return now === null || now === undefined || now === "";
    case "not-empty":
      return !(now === null || now === undefined || now === "");
    case "greater": {
      const [left, right] = [asNumber(now), asNumber(condition.value)];
      return left !== null && right !== null && left > right;
    }
    case "less": {
      const [left, right] = [asNumber(now), asNumber(condition.value)];
      return left !== null && right !== null && left < right;
    }
    /*
     * The two that are about the change rather than the state, and the reason
     * the event carries a before at all. "Changed to won" is true once, on the
     * save that won it. "Is won" is true for ever afterwards.
     */
    case "changed-to":
      return same(now, condition.value) && !same(was, condition.value);
    case "changed-from":
      return same(was, condition.value) && !same(now, condition.value);
    default:
      return false;
  }
}

/**
 * Whether this automation should run for this change.
 *
 * Every part narrows: the wrong entity, the wrong action, no watched field
 * touched, or any condition failing, and it does not run. Nothing here widens,
 * which is the property that makes an automation safe to turn on — the only way
 * to make a rule fire more is to write less.
 */
export function triggerMatches(
  trigger: RecordTrigger,
  event: RecordEvent,
): boolean {
  if (trigger.kind !== "record") return false;
  if (trigger.entity !== event.entity) return false;

  const action = trigger.action ?? "any";
  if (action !== "any" && action !== event.action) return false;

  /*
   * An automation's own work does not set off another by default.
   *
   * Two rules that each update something the other watches are a loop, and it
   * is the first one anybody builds by accident. A business that genuinely
   * wants a chain says so.
   */
  if (event.causedByRunId && !trigger.includeAutomated) return false;

  if (trigger.fields?.length) {
    /*
     * Only meaningful for an update. A creation names no changed fields —
     * deliberately, or a rule narrowed to "when the stage changes" would fire
     * on every new deal, since every deal is created with one.
     */
    if (event.action !== "updated") return false;
    if (!trigger.fields.some((field) => event.changed.includes(field))) {
      return false;
    }
  }

  return (trigger.when ?? []).every((condition) => holds(condition, event));
}
