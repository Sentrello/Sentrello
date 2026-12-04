import {
  activeOrganizationId,
  requirePermission,
  requireSession,
} from "@sentrello/auth/hono";
import { db, desc, eq, schema } from "@sentrello/db";
import { CRM_SUBJECTS, crmFieldsFor } from "@sentrello/db/crm";
import { asChoice, asTextOrNothing } from "@sentrello/db/request-values";
import type { CustomField, ModuleContext } from "@sentrello/module-sdk";
import { fieldId } from "@sentrello/module-sdk/custom-fields";
import { fields as formulaFields } from "./formula-schema";
import type { ProOnly } from "./helpers";

/**
 * A field a business works out instead of typing.
 *
 * A deal's weighted value, the days since anybody last spoke to a contact, a
 * total made out of two other numbers. Businesses keep these in a spreadsheet
 * beside the CRM precisely because the CRM cannot hold them, and the point of
 * custom fields was to stop that happening.
 *
 * ## Where the line is drawn
 *
 * **Not an expression language.** There is no parser, because there is nothing
 * to parse: a formula is stored as a small tree — a number, a field, another
 * formula, one of four arithmetic operations, or "days since" a date — and the
 * screen builds that tree with dropdowns. Nothing a customer's user types is
 * ever evaluated, interpreted, or compiled. On a machine holding twenty other
 * businesses' books, "we escape it carefully" is not the same promise as "there
 * is no text".
 *
 * Deliberately absent, and each of them is a project rather than a feature:
 * text and dates as results, conditionals, anything that reads a *related*
 * record (the sum of a contact's invoices), aggregates over a list, and any
 * function beyond the five below. A business that needs the first of those has
 * an automation, which can write a real field; the rest are a reporting tool.
 *
 * ## When it is worked out
 *
 * **On read, every time, and never stored.** Three reasons, in the order they
 * mattered:
 *
 * 1. `daysSince` changes with no write at all. A stored copy is wrong from the
 *    first midnight, and a nightly job to fix that is a second implementation
 *    of the same arithmetic — which is exactly the shape of bug this module
 *    has already paid for three times.
 * 2. There is no invalidation to get wrong. The inputs are columns on the row
 *    that is already being read; a formula costs integer arithmetic and no
 *    query at all.
 * 3. The cost is bounded where it is spent. The one route that computes over
 *    many records asks for a page, not a table.
 *
 * ## Money and dates
 *
 * **Everything is an integer, end to end.** Money is cents, a count is a whole
 * number, and days are whole days; a constant must be a whole number and a
 * custom field holding 2.5 is refused rather than rounded behind somebody's
 * back. Division rounds to the nearest whole number, which is stated on the
 * screen, so a weighted value is written as "value × 30 ÷ 100" and comes back
 * exact to the cent rather than as a float that has been to 0.3 and back.
 *
 * **Days are counted in UTC**, from the calendar day of the stored date to the
 * calendar day now. A business three hours west of UTC will see the count tick
 * over during its evening rather than at its own midnight. That is the honest
 * trade for an answer that is the same number for everybody looking at it, and
 * the screen says which it is.
 */

export type Expr =
  | { op: "number"; value: number }
  | { op: "field"; name: string }
  | { op: "custom"; name: string }
  | { op: "formula"; name: string }
  | { op: "daysSince"; field: string }
  | { op: "add" | "subtract" | "multiply" | "divide"; left: Expr; right: Expr };

export type Subject = (typeof CRM_SUBJECTS)[number];
export type ResultKind = "money" | "whole" | "days";

const RESULTS: ResultKind[] = ["money", "whole", "days"];
const SUMS = ["add", "subtract", "multiply", "divide"] as const;

/** A column a formula may read, and what kind of number it holds. */
interface Readable {
  label: string;
  kind: "money" | "whole" | "date";
}

/**
 * The columns a formula may read, per subject.
 *
 * An allow-list rather than "any column on the table". A formula is defined by
 * whoever administers the CRM and read by everybody in the business, so the
 * set has to be the fields that are *about the record* — not its owner's id,
 * not its portal token, and above all not `organization_id`.
 */
const FIELDS: Record<Subject, Record<string, Readable>> = {
  contact: {
    createdAt: { label: "Added", kind: "date" },
    firstSeenAt: { label: "First contact", kind: "date" },
    lastSeenAt: { label: "Last contact", kind: "date" },
  },
  company: {
    size: { label: "People", kind: "whole" },
    createdAt: { label: "Added", kind: "date" },
  },
  deal: {
    amountCents: { label: "Value", kind: "money" },
    createdAt: { label: "Opened", kind: "date" },
    updatedAt: { label: "Last touched", kind: "date" },
    expectedCloseOn: { label: "Expected close", kind: "date" },
    decidedAt: { label: "Won or lost on", kind: "date" },
  },
};

/** Enough for anything worth reading back; short of anything worth fearing. */
const MAX_NODES = 25;
const MAX_DEPTH = 6;
const MAX_FORMULAS = 20;
/** How many records one look at the values covers. */
const PREVIEW_ROWS = 50;

export interface FormulaDef {
  id?: string;
  subject: Subject;
  key: string;
  label: string;
  result: ResultKind;
  expression: Expr;
}

/** What one formula came to, or why it did not come to anything. */
export interface Computed {
  value: number | null;
  kind: ResultKind;
  /** Present only when `value` is null. Words for a screen, not a code. */
  reason?: string;
}

/**
 * Something the arithmetic could not be done on.
 *
 * An exception rather than a null threaded through every operation: a missing
 * input has to stop the sum it is part of, and the reason has to survive to
 * the top so the screen can say *which* input. It never leaves this file as an
 * exception — `computeFormulas` turns every one of them into a value of null
 * and a sentence.
 */
class Unavailable extends Error {}

function isSubject(value: unknown): value is Subject {
  return (CRM_SUBJECTS as readonly string[]).includes(String(value));
}

/**
 * What a business is allowed to write down.
 *
 * Refused with a sentence naming the thing that is wrong, in the words they
 * used. These are their own field names and they are the only one who can fix
 * it — the same rule the custom-field definitions follow.
 */
export function parseExpression(
  input: unknown,
  allow: {
    fields: Record<string, Readable>;
    /** Custom fields of type `number`, by id. */
    numbers: Map<string, string>;
    /** The other formulas on this subject, by key. */
    formulas: Set<string>;
  },
  depth = 0,
  counter = { nodes: 0 },
): Expr {
  if (++counter.nodes > MAX_NODES) {
    throw new RangeError("that formula has more steps than one field can hold");
  }
  if (depth > MAX_DEPTH) {
    throw new RangeError(
      "that formula is nested deeper than one field can hold",
    );
  }
  if (!input || typeof input !== "object") {
    throw new RangeError("a formula must be built out of steps");
  }
  const node = input as Record<string, unknown>;
  const op = String(node.op ?? "");

  if (op === "number") {
    const value = Number(node.value);
    if (!Number.isSafeInteger(value)) {
      throw new RangeError("a number in a formula must be a whole number");
    }
    return { op, value };
  }

  if (op === "field") {
    const name = String(node.name ?? "");
    const field = allow.fields[name];
    if (!field) throw new RangeError(`there is no field called "${name}" here`);
    if (field.kind === "date") {
      // A date is a point, not a quantity. Subtracting two of them is a
      // feature; letting one be multiplied by seven is a column of nonsense.
      throw new RangeError(
        `"${field.label}" is a date — use "days since" to turn it into a number`,
      );
    }
    return { op, name };
  }

  if (op === "daysSince") {
    const name = String(node.field ?? "");
    const field = allow.fields[name];
    if (!field) throw new RangeError(`there is no field called "${name}" here`);
    if (field.kind !== "date") {
      throw new RangeError(`"${field.label}" is not a date`);
    }
    return { op, field: name };
  }

  if (op === "custom") {
    const name = String(node.name ?? "");
    if (!allow.numbers.has(name)) {
      throw new RangeError(
        `"${name}" is not one of this business's number fields`,
      );
    }
    return { op, name };
  }

  if (op === "formula") {
    const name = String(node.name ?? "");
    if (!allow.formulas.has(name)) {
      throw new RangeError(`there is no formula called "${name}" here`);
    }
    return { op, name };
  }

  if ((SUMS as readonly string[]).includes(op)) {
    return {
      op: op as (typeof SUMS)[number],
      left: parseExpression(node.left, allow, depth + 1, counter),
      right: parseExpression(node.right, allow, depth + 1, counter),
    };
  }

  throw new RangeError(`"${op}" is not something a formula can do`);
}

/** Which other formulas, or which custom fields, one expression leans on. */
function referenced(
  expr: Expr,
  op: "formula" | "custom" = "formula",
  into: Set<string> = new Set(),
): Set<string> {
  if (expr.op === op) into.add(expr.name);
  else if ((SUMS as readonly string[]).includes(expr.op)) {
    const both = expr as Extract<Expr, { left: Expr }>;
    referenced(both.left, op, into);
    referenced(both.right, op, into);
  }
  return into;
}

/**
 * A formula that ends up asking for itself, refused before it is stored.
 *
 * Caught here as well as while computing, and both are wanted. Refusing it on
 * the way in is what stops somebody creating a pair of fields that can never
 * show a value; the guard while computing is what stops a cycle that got in
 * some other way — a restored backup, a row edited by hand — from being an
 * infinite loop in a request.
 */
function refuseCycles(defs: FormulaDef[]): void {
  const bySubject = new Map<Subject, Map<string, FormulaDef>>();
  for (const def of defs) {
    const one = bySubject.get(def.subject) ?? new Map();
    one.set(def.key, def);
    bySubject.set(def.subject, one);
  }

  for (const [, group] of bySubject) {
    const settled = new Set<string>();
    const walking = new Set<string>();
    const walk = (key: string): void => {
      if (settled.has(key)) return;
      const def = group.get(key);
      if (!def) return;
      if (walking.has(key)) {
        throw new RangeError(`"${def.label}" ends up asking for itself`);
      }
      walking.add(key);
      for (const next of referenced(def.expression)) walk(next);
      walking.delete(key);
      settled.add(key);
    };
    for (const key of group.keys()) walk(key);
  }
}

/** The calendar day a moment falls on, in UTC, as a count of days. */
function utcDay(value: Date): number {
  return Math.floor(
    Date.UTC(value.getUTCFullYear(), value.getUTCMonth(), value.getUTCDate()) /
      86_400_000,
  );
}

function whole(value: unknown, what: string): number {
  if (value === null || value === undefined || value === "") {
    throw new Unavailable(`no value for ${what}`);
  }
  const number = Number(value);
  if (!Number.isFinite(number))
    throw new Unavailable(`${what} is not a number`);
  if (!Number.isInteger(number)) {
    throw new Unavailable(`${what} is not a whole number`);
  }
  return number;
}

/**
 * One formula against one record.
 *
 * `visiting` is the cycle guard: a formula already being worked out when it is
 * asked for again cannot be worked out at all, and saying so is the only sane
 * answer on a screen.
 */
function evaluate(
  expr: Expr,
  ctx: {
    record: Record<string, unknown>;
    fields: Record<string, Readable>;
    customLabels: Map<string, string>;
    byKey: Map<string, FormulaDef>;
    visiting: Set<string>;
    now: Date;
  },
): number {
  switch (expr.op) {
    case "number":
      return expr.value;

    case "field": {
      const field = ctx.fields[expr.name];
      if (!field)
        throw new Unavailable(`"${expr.name}" is not a field any more`);
      return whole(ctx.record[expr.name], field.label);
    }

    case "custom": {
      const label = ctx.customLabels.get(expr.name);
      if (!label) {
        throw new Unavailable(`"${expr.name}" is not a field any more`);
      }
      const values = (ctx.record.customValues ?? {}) as Record<string, unknown>;
      return whole(values[expr.name], label);
    }

    case "daysSince": {
      const field = ctx.fields[expr.field];
      if (!field)
        throw new Unavailable(`"${expr.field}" is not a field any more`);
      const raw = ctx.record[expr.field];
      if (raw === null || raw === undefined || raw === "") {
        throw new Unavailable(`no value for ${field.label}`);
      }
      const when = raw instanceof Date ? raw : new Date(String(raw));
      if (Number.isNaN(when.getTime())) {
        throw new Unavailable(`${field.label} is not a date`);
      }
      return utcDay(ctx.now) - utcDay(when);
    }

    case "formula": {
      if (ctx.visiting.has(expr.name)) {
        throw new Unavailable("this formula ends up asking for itself");
      }
      const def = ctx.byKey.get(expr.name);
      if (!def)
        throw new Unavailable(`"${expr.name}" is not a formula any more`);
      ctx.visiting.add(expr.name);
      try {
        return evaluate(def.expression, ctx);
      } finally {
        ctx.visiting.delete(expr.name);
      }
    }

    default: {
      const left = evaluate(expr.left, ctx);
      const right = evaluate(expr.right, ctx);
      let answer: number;
      if (expr.op === "add") answer = left + right;
      else if (expr.op === "subtract") answer = left - right;
      else if (expr.op === "multiply") answer = left * right;
      else {
        if (right === 0) throw new Unavailable("divided by zero");
        // Rounded here rather than carried as a fraction: money is cents and
        // a count is a count, so there is nowhere for half of one to live.
        answer = Math.round(left / right);
      }
      if (!Number.isSafeInteger(answer)) {
        throw new Unavailable("that number is too big to work out");
      }
      return answer;
    }
  }
}

/**
 * Every formula for one subject, against one record.
 *
 * Nothing thrown, ever. A formula that cannot be worked out comes back as no
 * value and a sentence saying why — which the screen draws as a dash with the
 * reason beside it, rather than as an empty cell that reads exactly like a
 * number somebody forgot to fill in.
 */
export function computeFormulas(
  defs: FormulaDef[],
  record: Record<string, unknown>,
  custom: CustomField[],
  now: Date = new Date(),
): Record<string, Computed> {
  const subject = defs[0]?.subject;
  const fields = subject ? FIELDS[subject] : {};
  const customLabels = new Map(
    custom
      .filter((f) => f.type === "number" && f.appliesTo === subject)
      .map((f) => [f.id, f.label] as const),
  );
  const byKey = new Map(defs.map((def) => [def.key, def] as const));

  const out: Record<string, Computed> = {};
  for (const def of defs) {
    try {
      out[def.key] = {
        value: evaluate(def.expression, {
          record,
          fields,
          customLabels,
          byKey,
          visiting: new Set([def.key]),
          now,
        }),
        kind: def.result,
      };
    } catch (err) {
      out[def.key] = {
        value: null,
        kind: def.result,
        reason:
          err instanceof Unavailable
            ? err.message
            : "this cannot be worked out",
      };
    }
  }
  return out;
}

/** What the screen offers, so the allow-list above is the only copy of it. */
function offered(custom: CustomField[]) {
  return Object.fromEntries(
    CRM_SUBJECTS.map((subject) => [
      subject,
      {
        fields: Object.entries(FIELDS[subject]).map(([name, field]) => ({
          name,
          label: field.label,
          kind: field.kind,
        })),
        custom: custom
          .filter((f) => f.appliesTo === subject && f.type === "number")
          .map((f) => ({ name: f.id, label: f.label })),
      },
    ]),
  );
}

export function registerCrmFormulas(ctx: ModuleContext, proOnly: ProOnly) {
  ctx.registerNav({
    id: "crm-formulas",
    label: "Formulas",
    icon: "calculator",
    // Beside the CRM's settings rather than its records: defining one is
    // configuration, even though reading one is not.
    order: 8,
    group: "Sales",
    parent: "crm",
    section: "Automation",
    requires: { crm: ["update"] },
  });

  const stored = async (orgId: string): Promise<FormulaDef[]> => {
    const rows = await db
      .select()
      .from(formulaFields)
      .where(eq(formulaFields.organizationId, orgId))
      .orderBy(formulaFields.subject, formulaFields.label);
    return rows
      .filter((row) => isSubject(row.subject))
      .map((row) => ({
        id: row.id,
        subject: row.subject as Subject,
        key: row.key,
        label: row.label,
        result: (RESULTS.includes(row.result as ResultKind)
          ? row.result
          : "whole") as ResultKind,
        expression: row.expression,
      }));
  };

  /**
   * The values, on the lists somebody actually looks at.
   *
   * A computed column is worth nothing on the screen that defines it. The
   * contact, company and deal lists are built by one factory in Core, which
   * cannot name this bundle, so it asks whatever registered: a provider says
   * what it can add to an entity's rows and is handed the whole page.
   *
   * **The page, never a record.** Both reads below happen once for however
   * many rows come back — the definitions, and the business's own number
   * fields — because every other input a formula wants is a column already on
   * the row. A provider written to take one record would be called once per
   * row, and each of those calls would be somebody's idea of one small lookup.
   *
   * **Scoped by what it is handed.** Core passes the organization and the rows
   * it has already scoped to it, and the arithmetic is pure: there is no query
   * here that could reach past either.
   *
   * **Checked per page as well as at load**, exactly like `proOnly` on the
   * routes above. A licence that lapses while the process is running takes the
   * columns off the next list drawn rather than at the next restart.
   */
  for (const subject of CRM_SUBJECTS) {
    ctx.registerComputedColumns?.({
      id: `pro-core:formulas:${subject}`,
      entity: subject,
      load: async (organizationId, rows) => {
        const none = { columns: [], values: {} };
        if (!ctx.entitled({ tier: "pro" })) return none;

        const defs = (await stored(organizationId)).filter(
          (def) => def.subject === subject,
        );
        if (defs.length === 0) return none;

        const custom = await crmFieldsFor(organizationId);
        // One clock for the page, so two rows a millisecond apart cannot be
        // counted from different days.
        const now = new Date();
        return {
          columns: defs.map((def) => ({
            key: def.key,
            label: def.label,
            kind: def.result,
          })),
          // `computeFormulas` never throws: a formula that cannot be worked
          // out for one record comes back as no value and a sentence, which is
          // a dash beside that record rather than a list that fails to draw.
          values: Object.fromEntries(
            rows.map((row) => [
              String(row.id),
              computeFormulas(defs, row, custom, now),
            ]),
          ),
        };
      },
    });
  }

  ctx.app.get(
    "/api/crm/formulas",
    requireSession(),
    requirePermission({ crm: ["read"] }),
    proOnly,
    async (c) => {
      const orgId = activeOrganizationId(c.get("session"));
      return c.json({
        formulas: await stored(orgId),
        available: offered(await crmFieldsFor(orgId)),
      });
    },
  );

  ctx.app.put(
    "/api/crm/formulas",
    requireSession(),
    requirePermission({ crm: ["update"] }),
    proOnly,
    async (c) => {
      const orgId = activeOrganizationId(c.get("session"));
      const body = (await c.req.json().catch(() => ({}))) as Record<
        string,
        unknown
      >;
      const given = body.formulas;
      if (!Array.isArray(given)) {
        return c.json({ error: "formulas must be a list" }, 400);
      }
      if (given.length > MAX_FORMULAS) {
        return c.json(
          { error: "that is more formulas than a record can show" },
          400,
        );
      }

      const custom = await crmFieldsFor(orgId);
      /**
       * The number fields each saved formula already named, kept so that a
       * save is judged on what it changes.
       *
       * The screen sends the whole list back on every add and every remove,
       * and each entry used to be checked against today's number fields. Delete
       * a field a formula used and every later save was refused naming it —
       * including removing a different formula, and with two that used it,
       * removing either one. A formula keeps the field it already had; one
       * newly naming a field that is gone is still refused. It works out as a
       * dash and "is not a field any more" until somebody removes it.
       */
      const already = new Map(
        (await stored(orgId)).map((def) => [
          `${def.subject}:${def.key}`,
          referenced(def.expression, "custom"),
        ]),
      );
      let defs: FormulaDef[];
      try {
        // Two passes: the keys have to all exist before any expression that
        // names one can be checked, or the order somebody happened to add two
        // fields in would decide whether they are allowed to refer to each
        // other.
        const heads = given.map((raw, i) => {
          const at = `formulas[${i}]`;
          // An entry that is not one was read as one, and `null` came back as
          // the runtime's own words about reading a property of nothing.
          if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
            throw new RangeError(`${at} has to be a formula`);
          }
          const entry = raw as Record<string, unknown>;
          const label = (
            asTextOrNothing(entry.label, `${at}.label`) ?? ""
          ).trim();
          if (!label) throw new RangeError("every formula needs a name");
          if (!isSubject(entry.subject)) {
            throw new RangeError(
              `a formula belongs to ${CRM_SUBJECTS.join(", ")} — not "${String(entry.subject)}"`,
            );
          }
          const key = fieldId(
            asTextOrNothing(entry.key, `${at}.key`)?.trim() || label,
          );
          if (!key) {
            throw new RangeError(`"${label}" cannot be used as a field name`);
          }
          const result = asChoice(
            entry.result,
            `${at}.result`,
            RESULTS,
            "whole",
          );
          return {
            entry,
            label: label.slice(0, 60),
            subject: entry.subject,
            key,
            result,
          };
        });

        const seen = new Set<string>();
        for (const head of heads) {
          const at = `${head.subject}:${head.key}`;
          if (seen.has(at)) {
            throw new RangeError(`"${head.label}" is defined twice`);
          }
          seen.add(at);
        }

        defs = heads.map((head) => ({
          subject: head.subject,
          key: head.key,
          label: head.label,
          result: head.result,
          expression: parseExpression(head.entry.expression, {
            fields: FIELDS[head.subject],
            numbers: new Map([
              ...[...(already.get(`${head.subject}:${head.key}`) ?? [])].map(
                (name) => [name, name] as const,
              ),
              ...custom
                .filter(
                  (f) => f.appliesTo === head.subject && f.type === "number",
                )
                .map((f) => [f.id, f.label] as const),
            ]),
            formulas: new Set(
              heads
                .filter((other) => other.subject === head.subject)
                .map((other) => other.key),
            ),
          }),
        }));
        refuseCycles(defs);
      } catch (err) {
        return c.json({ error: (err as Error).message }, 400);
      }

      /*
       * Replace the whole list, the way the custom fields do. A formula that
       * has been taken off the screen is a formula that should stop being
       * worked out, and "send me the whole list" is one rule rather than a
       * create, an update and a delete that have to agree about ordering.
       */
      await db.transaction(async (tx) => {
        await tx
          .delete(formulaFields)
          .where(eq(formulaFields.organizationId, orgId));
        if (!defs.length) return;
        await tx.insert(formulaFields).values(
          defs.map((def) => ({
            organizationId: orgId,
            subject: def.subject,
            key: def.key,
            label: def.label,
            result: def.result,
            expression: def.expression,
          })),
        );
      });

      return c.json({ formulas: await stored(orgId) });
    },
  );

  /**
   * The formulas worked out over a page of real records.
   *
   * The reason this exists rather than a screen doing arithmetic of its own:
   * the answer has to be the same everywhere, and the browser is not where a
   * business's arithmetic should live. It is also the only honest way to show
   * somebody what they have just defined — a formula that reads well and
   * produces "no value for Value" on every record is one they should find out
   * about here rather than a week later.
   */
  ctx.app.get(
    "/api/crm/formulas/values",
    requireSession(),
    requirePermission({ crm: ["read"] }),
    proOnly,
    async (c) => {
      const orgId = activeOrganizationId(c.get("session"));
      const subject = c.req.query("subject") ?? "deal";
      if (!isSubject(subject)) return c.json({ error: "not found" }, 404);

      const defs = (await stored(orgId)).filter((d) => d.subject === subject);
      const table =
        subject === "contact"
          ? schema.contacts
          : subject === "company"
            ? schema.companies
            : schema.deals;

      // Scoped, and the only reason a formula cannot reach another business's
      // numbers: the arithmetic is pure, so the rows handed to it are the
      // whole of its world.
      const rows = await db
        .select()
        .from(table)
        .where(eq(table.organizationId, orgId))
        .orderBy(desc(table.createdAt))
        .limit(PREVIEW_ROWS);

      const custom = await crmFieldsFor(orgId);
      const now = new Date();
      return c.json({
        subject,
        formulas: defs.map(({ key, label, result }) => ({
          key,
          label,
          result,
        })),
        rows: rows.map((row) => ({
          id: row.id,
          name: row.name,
          values: computeFormulas(
            defs,
            row as unknown as Record<string, unknown>,
            custom,
            now,
          ),
        })),
        /** So the screen can say so rather than imply it is the whole book. */
        showing: PREVIEW_ROWS,
      });
    },
  );
}
