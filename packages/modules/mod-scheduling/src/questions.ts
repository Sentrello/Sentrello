import {
  activeOrganizationId,
  requirePermission,
  requireSession,
} from "@sentrello/auth/hono";
import { and, asc, db, eq, inArray } from "@sentrello/db";
import {
  asChoice,
  asFlag,
  asTextOrNothing,
} from "@sentrello/db/request-values";
import { asText } from "@sentrello/db/text-columns";
import type { ModuleContext, RouteContext } from "@sentrello/module-sdk";
import type { ModuleOnly } from "./helpers";
import { bookingQuestions, services } from "./schema";

/**
 * What the business needs to know before somebody turns up.
 *
 * The breed of the dog, the registration of the car, what hurts. Asked on the
 * form rather than in a phone call the next morning, which is the thing this
 * module exists to remove.
 *
 * The answers are checked against the questions that exist — a booking form is
 * a form on a public page, and anything it sends that nobody asked for is not
 * stored.
 */

export type QuestionKind =
  | "text"
  | "textarea"
  | "select"
  | "checkbox"
  | "phone";

const KINDS: QuestionKind[] = [
  "text",
  "textarea",
  "select",
  "checkbox",
  "phone",
];

export interface Question {
  id: string;
  label: string;
  kind: string;
  options: string[] | null;
  required: boolean;
  position: number;
}

/**
 * The answers, checked against the questions.
 *
 * Returns the error the customer should see rather than throwing, because a
 * missing answer is an ordinary thing that happens on a form and not an
 * exception.
 */
export function checkAnswers(
  questions: Question[],
  given: Record<string, unknown>,
): { error?: string; answers: Record<string, string | boolean> } {
  const answers: Record<string, string | boolean> = {};

  for (const question of questions) {
    const raw = given[`q_${question.id}`];

    if (question.kind === "checkbox") {
      const ticked = raw === true || raw === "on" || raw === "true";
      // A required tickbox is a consent: unticked is not an answer.
      if (question.required && !ticked) {
        return { error: `${question.label} is required`, answers };
      }
      answers[question.id] = ticked;
      continue;
    }

    const value = typeof raw === "string" ? raw.trim() : "";
    if (!value) {
      if (question.required) {
        return { error: `${question.label} is required`, answers };
      }
      continue;
    }

    if (question.kind === "select") {
      // Only what the business put on the list. A value typed into a form by
      // hand is not one of the choices.
      if (!question.options?.includes(value)) {
        return {
          error: `${question.label} is not one of the choices`,
          answers,
        };
      }
    }

    answers[question.id] = value.slice(0, 1000);
  }

  return { answers };
}

/**
 * The questions for one service, in the order they are asked.
 *
 * Scoped by organization as well as by service. A service id is enough on a
 * single-org instance and the callers all verify the service first, so this is
 * defence in depth rather than a live hole — but every business query in this
 * product carries the organization, and a lookup that does not is the one that
 * becomes a hole the day something upstream stops checking.
 */
export async function questionsFor(
  organizationId: string,
  serviceId: string,
): Promise<Question[]> {
  const rows = await db
    .select()
    .from(bookingQuestions)
    .where(
      and(
        eq(bookingQuestions.organizationId, organizationId),
        eq(bookingQuestions.serviceId, serviceId),
      ),
    )
    .orderBy(asc(bookingQuestions.position));
  return rows.map((row) => ({
    id: row.id,
    label: row.label,
    kind: row.kind,
    options: row.options ?? null,
    required: row.required,
    position: row.position,
  }));
}

/**
 * What was answered, against the question that was asked.
 *
 * A booking stores its answers keyed by question id, which is the right way
 * to store them and unreadable everywhere else: the diary had the answers on
 * every row it fetched and printed none of them, and the calendar feed the
 * business actually looks at carried none either. The breed of the dog was
 * collected and thrown away. Found on 2026-09-27.
 *
 * One query for a page of bookings rather than one per row, and a question
 * deleted since the booking was taken drops out rather than showing an id.
 */
export async function labelledAnswers(
  orgId: string,
  rows: {
    id: string;
    serviceId: string;
    answers: Record<string, string | boolean> | null;
  }[],
): Promise<Record<string, { label: string; value: string }[]>> {
  const asked = rows.filter(
    (row) => row.answers && Object.keys(row.answers).length,
  );
  if (asked.length === 0) return {};

  const questions = await db
    .select()
    .from(bookingQuestions)
    .where(
      and(
        eq(bookingQuestions.organizationId, orgId),
        inArray(bookingQuestions.serviceId, [
          ...new Set(asked.map((row) => row.serviceId)),
        ]),
      ),
    )
    .orderBy(asc(bookingQuestions.position));
  const byId = new Map(questions.map((q) => [q.id, q]));

  const out: Record<string, { label: string; value: string }[]> = {};
  for (const row of asked) {
    const printed = Object.entries(row.answers ?? {})
      .map(([questionId, value]) => ({ question: byId.get(questionId), value }))
      .filter((entry) => entry.question !== undefined)
      .sort((a, b) => (a.question?.position ?? 0) - (b.question?.position ?? 0))
      .map((entry) => ({
        label: entry.question?.label ?? "",
        // A tick is stored as a boolean and reads as nothing at all when it
        // is printed straight.
        value:
          typeof entry.value === "boolean"
            ? entry.value
              ? "Yes"
              : "No"
            : String(entry.value),
      }));
    if (printed.length) out[row.id] = printed;
  }
  return out;
}

export function registerQuestions(ctx: ModuleContext, moduleOnly: ModuleOnly) {
  ctx.app.get(
    "/api/scheduling/services/:id/questions",
    requireSession(),
    requirePermission({ scheduling: ["read"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const [service] = await db
        .select({ id: services.id })
        .from(services)
        .where(
          and(
            eq(services.id, c.req.param("id") ?? ""),
            eq(services.organizationId, orgId),
          ),
        )
        .limit(1);
      if (!service) return c.json({ error: "not found" }, 404);

      return c.json({ questions: await questionsFor(orgId, service.id) });
    },
  );

  ctx.app.post(
    "/api/scheduling/services/:id/questions",
    requireSession(),
    requirePermission({ scheduling: ["update"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const [service] = await db
        .select({ id: services.id })
        .from(services)
        .where(
          and(
            eq(services.id, c.req.param("id") ?? ""),
            eq(services.organizationId, orgId),
          ),
        )
        .limit(1);
      if (!service) return c.json({ error: "not found" }, 404);

      const body = (await c.req.json().catch(() => ({}))) as Record<
        string,
        unknown
      >;
      const label = asText(body.label, "label").trim().slice(0, 120);
      if (!label) return c.json({ error: "a question needs a label" }, 400);

      const kind = asChoice(body.kind, "kind", KINDS, "text");

      const options =
        kind === "select"
          ? (Array.isArray(body.options) ? body.options : [])
              .map((o, i) => (asTextOrNothing(o, `options[${i}]`) ?? "").trim())
              .filter(Boolean)
              .slice(0, 40)
          : null;
      // A list with nothing to choose is a field nobody can fill in.
      if (kind === "select" && (!options || options.length === 0)) {
        return c.json({ error: "give the list something to choose" }, 400);
      }

      const existing = await questionsFor(orgId, service.id);
      const [question] = await db
        .insert(bookingQuestions)
        .values({
          organizationId: orgId,
          serviceId: service.id,
          label,
          kind,
          options,
          required: asFlag(body.required, "required", false),
          position: existing.length,
        })
        .returning();

      return c.json({ question }, 201);
    },
  );

  ctx.app.delete(
    "/api/scheduling/questions/:id",
    requireSession(),
    requirePermission({ scheduling: ["update"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const [gone] = await db
        .delete(bookingQuestions)
        .where(
          and(
            eq(bookingQuestions.id, c.req.param("id") ?? ""),
            eq(bookingQuestions.organizationId, orgId),
          ),
        )
        .returning({ id: bookingQuestions.id });
      if (!gone) return c.json({ error: "not found" }, 404);
      // Answers already given stay on their bookings: they are what somebody
      // said, and a question withdrawn later does not unsay it.
      return c.json({ deleted: true });
    },
  );
}
