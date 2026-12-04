import { timingSafeEqual } from "node:crypto";
import {
  activeOrganizationId,
  mayAccess,
  requirePermission,
  requireSession,
} from "@sentrello/auth/hono";
import { and, asc, db, desc, eq, inArray, schema, sql } from "@sentrello/db";
import { redactPayloads } from "@sentrello/db/erasure";
import {
  type ListSpec,
  allConditions,
  countExpression,
  orderByWith as listOrderWith,
  listParams,
  pageWindow,
  searchCondition,
} from "@sentrello/db/list-query";
import { onRecordChanged } from "@sentrello/db/record-events";
import {
  RequestFieldError,
  asTextOrNothing,
} from "@sentrello/db/request-values";
import { record } from "@sentrello/db/security-events";
import { asText } from "@sentrello/db/text-columns";
import type {
  DataSubject,
  EraseOutcome,
  ModuleContext,
  PersonalRecord,
  RouteContext,
} from "@sentrello/module-sdk";
import { callerKey, rateLimit, readCapped } from "@sentrello/module-sdk";
import { type ProOnly, refuseUnwritable } from "./helpers";
import {
  dispatch,
  replayRun,
  resumeRun,
  runByHand,
  runFromCall,
} from "./workflow-engine";
import { RETENTION_DEFAULTS } from "./workflow-retention";
import {
  CONTEXT_PAYLOADS,
  definitions,
  runSteps,
  runs,
  versions,
} from "./workflow-schema";
import { KNOWN_STEP_KINDS, entityTable } from "./workflow-steps";
import { type RunContext, withoutCredentials } from "./workflow-template";
import { type Condition, holds } from "./workflow-triggers";

/**
 * Automations: making them, publishing them, and seeing what they did.
 *
 * **Editing never touches what is running.** A published version is frozen and
 * a run always names the one it ran, so "why did this customer get that email
 * in March" is answerable in March's terms. Saving changes a draft; publishing
 * makes a new version and points the automation at it.
 *
 * That is the whole shape of it, and it is the part worth being firm about: a
 * half-finished rule firing on real customers, sending real email, is the worst
 * thing this feature can do, and in-place editing is how it happens.
 */

const CRM = { crm: ["read"] };
const MANAGE = { crm: ["manage"] };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The webhook secret compared without leaking it.
 *
 * `===` on strings stops at the first differing byte, which is a timing
 * signal somebody can walk. Different lengths are rejected first because
 * timingSafeEqual throws on them.
 */
function secretMatches(given: string, stored: string | null): boolean {
  if (!stored) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(stored);
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

/**
 * A rule as somebody may see it, which is without its address unless they
 * may manage it.
 *
 * The secret in the webhook address is the whole credential for a door built
 * for strangers, and a run started through it acts with the authority of the
 * person who published the rule. The list and the detail are `crm: read`, so
 * handing back the row as stored gave every reader — the seeded read-only
 * policy, a reporting API key — a way to make the automation do what only
 * `crm: manage` may. Found 10 October 2026.
 */
async function shown<T extends { webhookSecret: string | null }>(
  c: RouteContext,
  rows: T[],
): Promise<T[]> {
  if (await mayAccess(c.req.raw.headers, MANAGE)) return rows;
  return rows.map((row) => ({ ...row, webhookSecret: null }));
}

/**
 * A step as somebody may see it, which is without what its headers say unless
 * they may manage it.
 *
 * A call-out's headers are how it tells the service it calls who it is —
 * `Authorization: Bearer …` — and the version and the run log are both read on
 * `crm: read`, so every reader held the other end's password, the same way
 * they held the webhook secret before `shown`. The names stay, so a reader can
 * still see that the call says who it is; the values go. Nested for-each
 * steps are walked too.
 */
function withoutHeaderValues(step: unknown): unknown {
  if (!step || typeof step !== "object" || Array.isArray(step)) return step;
  const out = { ...(step as Record<string, unknown>) };
  const settings = out.settings as Record<string, unknown> | undefined;
  if (settings?.headers && typeof settings.headers === "object") {
    out.settings = {
      ...settings,
      headers: Object.fromEntries(
        Object.keys(settings.headers).map((name) => [name, ""]),
      ),
    };
  }
  if (Array.isArray(out.steps)) out.steps = out.steps.map(withoutHeaderValues);
  return out;
}

/**
 * A run as its log is read: the record it was about without the customer's
 * portal credential.
 *
 * New runs never hold one (see `withoutCredentials`), but runs written before
 * that still do, in a table read on `crm: read`. Taken off on the way out as
 * well, so the old rows answer the same as the new ones without rewriting
 * them.
 */
function readableRun<T extends { context: Record<string, unknown> }>(
  run: T,
): T {
  const context = run.context ?? {};
  return {
    ...run,
    context: {
      ...context,
      record: withoutCredentials(context.record),
      before: withoutCredentials(context.before),
    },
  };
}

/** What one webhook call may bring with it. */
const MAX_HOOK_BODY = 64 * 1024;

/**
 * A draft's trigger and steps, as objects and a list of objects, or a refusal
 * naming the field.
 *
 * Both were stored as sent: a trigger of `"deal"` or steps of `{}` saved
 * happily as a draft and then broke whatever read it next — publishing, the
 * editor, the run. A draft may be unfinished; it may not be the wrong shape.
 */
function draftFrom(body: { trigger?: unknown; steps?: unknown }): {
  trigger: Record<string, unknown>;
  steps: Record<string, unknown>[];
} {
  const trigger = body.trigger ?? { kind: "record", entity: "deal" };
  if (!isObject(trigger)) {
    throw new RequestFieldError("trigger", "trigger has to be an object");
  }
  const steps = body.steps ?? [];
  if (!Array.isArray(steps)) {
    throw new RequestFieldError("steps", "steps has to be a list");
  }
  steps.forEach((step, i) => {
    if (!isObject(step)) {
      throw new RequestFieldError(
        `steps[${i}]`,
        `steps[${i}] has to be a step`,
      );
    }
  });
  return { trigger, steps };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

export function registerWorkflows(ctx: ModuleContext, proOnly: ProOnly) {
  ctx.registerNav({
    id: "workflows",
    label: "Automations",
    icon: "bolt",
    // Beside the CRM's own pages, and last among them: an automation is a
    // thing a business writes about its customers rather than a setting, and
    // it is the page somebody reaches after the records exist.
    order: 7,
    group: "Sales",
    parent: "crm",
    section: "Automation",
    requires: { crm: ["read"] },
  });

  /*
   * Told the moment something changes, so the common case is immediate.
   *
   * The sweep is the promise and this is the nicety. Nothing here may be relied
   * on: a process that dies between the row being written and this running must
   * cost a minute, not the automation. It is why nothing is awaited and why a
   * failure is swallowed.
   */
  onRecordChanged((event) => {
    void dispatch(event)
      .then(async () => {
        await db
          .update(schema.recordEvents)
          .set({ handledAt: new Date() })
          .where(eq(schema.recordEvents.id, event.id));
      })
      .catch(() => {
        // Left unhandled, so the sweep picks it up a minute from now.
      });
  });

  /**
   * Every automation, with the version that is running.
   *
   * Searches, sorts and pages the way every other list in the platform does
   * (`@sentrello/db/list-query`). Paging is opt-in, so a caller that never
   * mentions a page still gets everything, sorted as it always was.
   */
  ctx.app.get(
    "/api/workflows",
    requireSession(),
    requirePermission(CRM),
    proOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const spec: ListSpec = {
        search: [definitions.name, definitions.description],
        sortable: {
          name: definitions.name,
          status: definitions.status,
          updatedAt: definitions.updatedAt,
        },
        defaultSort: { field: "updatedAt", order: "desc" },
      };
      const params = listParams(c.req.query());
      const where = allConditions([
        eq(definitions.organizationId, orgId),
        searchCondition(spec, params.q),
      ]);

      const window = pageWindow(params);
      if (!window) {
        const rows = await db
          .select()
          .from(definitions)
          .where(where)
          .orderBy(...listOrderWith(spec, params, definitions.id));
        return c.json({
          workflows: await shown(c, rows),
          total: rows.length,
        });
      }

      const [rows, [counted]] = await Promise.all([
        db
          .select()
          .from(definitions)
          .where(where)
          .orderBy(...listOrderWith(spec, params, definitions.id))
          .limit(window.limit)
          .offset(window.offset),
        db.select({ total: countExpression }).from(definitions).where(where),
      ]);
      return c.json({
        workflows: await shown(c, rows),
        total: counted?.total ?? 0,
        page: params.page,
        perPage: params.perPage,
      });
    },
  );

  /** One automation, its draft, and what it has been doing. */
  ctx.app.get(
    "/api/workflows/:id",
    requireSession(),
    requirePermission(CRM),
    proOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const [workflow] = await db
        .select()
        .from(definitions)
        .where(
          and(
            eq(definitions.id, c.req.param("id") ?? ""),
            eq(definitions.organizationId, orgId),
          ),
        )
        .limit(1);
      if (!workflow) return c.json({ error: "not found" }, 404);

      /*
       * By the organization as well as by the parent, here and on every read
       * below. The parent is already checked, so the second predicate changes
       * nothing today — it is there so tenancy rests on the column every
       * other table stands on, not on a join staying correct for ever.
       */
      const all = await db
        .select()
        .from(versions)
        .where(
          and(
            eq(versions.definitionId, workflow.id),
            eq(versions.organizationId, orgId),
          ),
        )
        .orderBy(desc(versions.version));

      const [visible] = await shown(c, [workflow]);
      const manages = await mayAccess(c.req.raw.headers, MANAGE);
      return c.json({
        workflow: visible,
        versions: manages
          ? all
          : all.map((v) => ({
              ...v,
              steps: v.steps.map(withoutHeaderValues),
            })),
      });
    },
  );

  /**
   * What it has been doing — every firing of it, paged.
   *
   * This was the newest twenty runs and nothing else, which made "why did
   * this customer get that email in March" — the question the versioning
   * design exists to answer — unanswerable once twenty runs had happened
   * since March. It pages the way every other list in the platform does
   * (`@sentrello/db/list-query`): paging is opt-in, so a caller that never
   * mentions a page still gets everything.
   */
  ctx.app.get(
    "/api/workflows/:id/runs",
    requireSession(),
    requirePermission(CRM),
    proOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const [workflow] = await db
        .select({ id: definitions.id })
        .from(definitions)
        .where(
          and(
            eq(definitions.id, c.req.param("id") ?? ""),
            eq(definitions.organizationId, orgId),
          ),
        )
        .limit(1);
      if (!workflow) return c.json({ error: "not found" }, 404);

      const spec: ListSpec = {
        sortable: { startedAt: runs.startedAt, status: runs.status },
        defaultSort: { field: "startedAt", order: "desc" },
      };
      const params = listParams(c.req.query());
      const where = and(
        eq(runs.definitionId, workflow.id),
        eq(runs.organizationId, orgId),
      );

      const window = pageWindow(params);
      if (!window) {
        const rows = await db
          .select()
          .from(runs)
          .where(where)
          .orderBy(...listOrderWith(spec, params, runs.id));
        return c.json({ runs: rows.map(readableRun), total: rows.length });
      }

      const [rows, [counted]] = await Promise.all([
        db
          .select()
          .from(runs)
          .where(where)
          .orderBy(...listOrderWith(spec, params, runs.id))
          .limit(window.limit)
          .offset(window.offset),
        db.select({ total: countExpression }).from(runs).where(where),
      ]);
      return c.json({
        runs: rows.map(readableRun),
        total: counted?.total ?? 0,
        page: params.page,
        perPage: params.perPage,
      });
    },
  );

  /** A new automation, as a draft. Nothing runs until it is published. */
  ctx.app.post(
    "/api/workflows",
    requireSession(),
    requirePermission(MANAGE),
    proOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const body = (await c.req.json().catch(() => ({}))) as Record<
        string,
        unknown
      >;
      const name = asText(body.name, "name").trim();
      if (!name) return c.json({ error: "an automation needs a name" }, 400);

      const [made] = await db
        .insert(definitions)
        .values({
          organizationId: orgId,
          name,
          description:
            asTextOrNothing(body.description, "description")?.trim() || null,
          createdBy: c.get("session").user.id,
        })
        .returning();
      if (!made) throw new Error("the automation was not written");

      const [draft] = await db
        .insert(versions)
        .values({
          organizationId: orgId,
          definitionId: made.id,
          version: 1,
          ...draftFrom(body),
        })
        .returning();

      return c.json({ workflow: made, draft }, 201);
    },
  );

  /**
   * Save the draft.
   *
   * A new version every time rather than editing one, which costs a row and
   * buys the only thing anybody wants when an automation misbehaves: what it
   * said yesterday. The live version is untouched until somebody publishes.
   */
  ctx.app.put(
    "/api/workflows/:id/draft",
    requireSession(),
    requirePermission(MANAGE),
    proOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const [workflow] = await db
        .select()
        .from(definitions)
        .where(
          and(
            eq(definitions.id, c.req.param("id") ?? ""),
            eq(definitions.organizationId, orgId),
          ),
        )
        .limit(1);
      if (!workflow) return c.json({ error: "not found" }, 404);

      const body = (await c.req.json().catch(() => ({}))) as Record<
        string,
        unknown
      >;
      /*
       * What turns it on and off has routes of its own, which say who did it;
       * the rest is minted or stamped by the server. Each was answered 200
       * here and left as it was.
       */
      refuseUnwritable(body, {
        status: "changes by publishing or pausing it",
        liveVersionId: "is set by publishing — POST /api/workflows/:id/publish",
        webhookSecret:
          "is minted by the server — POST /api/workflows/:id/webhook-address",
        lastScheduledAt: "is set by the schedule",
        createdBy: "is whoever made it",
      });
      // Read as the create reads them: a name has to say something, and the
      // description, which only the create read, can be changed and cleared.
      const name =
        body.name === undefined ? undefined : asText(body.name, "name").trim();
      if (name === "") {
        return c.json({ error: "an automation needs a name" }, 400);
      }

      const [latest] = await db
        .select({ version: versions.version })
        .from(versions)
        .where(
          and(
            eq(versions.definitionId, workflow.id),
            eq(versions.organizationId, orgId),
          ),
        )
        .orderBy(desc(versions.version))
        .limit(1);

      const [draft] = await db
        .insert(versions)
        .values({
          organizationId: orgId,
          definitionId: workflow.id,
          version: (latest?.version ?? 0) + 1,
          ...draftFrom(body),
        })
        .returning();

      if (name !== undefined || body.description !== undefined) {
        await db
          .update(definitions)
          .set({
            ...(name !== undefined ? { name } : {}),
            ...(body.description !== undefined
              ? {
                  description:
                    asText(body.description, "description").trim() || null,
                }
              : {}),
            updatedAt: new Date(),
          })
          .where(eq(definitions.id, workflow.id));
      }

      return c.json({ draft });
    },
  );

  /**
   * Turn it on.
   *
   * The version is stamped with who published it, and everything it does runs
   * with their authority — so an automation can never do more than the person
   * who turned it on, and writing a rule is not a way to escalate what you are
   * allowed to do.
   */
  ctx.app.post(
    "/api/workflows/:id/publish",
    requireSession(),
    requirePermission(MANAGE),
    proOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const [workflow] = await db
        .select()
        .from(definitions)
        .where(
          and(
            eq(definitions.id, c.req.param("id") ?? ""),
            eq(definitions.organizationId, orgId),
          ),
        )
        .limit(1);
      if (!workflow) return c.json({ error: "not found" }, 404);

      /*
       * The newest, or a named older one.
       *
       * Rolling back is the thing somebody wants at the worst moment they will
       * ever have with this feature: a rule they just published is doing
       * something wrong to real customers. Pausing stops it; going back to the
       * version that worked is what they actually want, and rewriting the rule
       * from memory under that pressure is how the second mistake happens.
       *
       * The named version has to belong to this automation. Without that check
       * it is an id from a request choosing what a business runs, including one
       * belonging to somebody else.
       */
      const body = (await c.req.json().catch(() => ({}))) as Record<
        string,
        unknown
      >;
      const wanted = asText(body.versionId, "versionId");

      const [version] = wanted
        ? await db
            .select()
            .from(versions)
            .where(
              and(
                eq(versions.id, wanted),
                eq(versions.definitionId, workflow.id),
                eq(versions.organizationId, orgId),
              ),
            )
            .limit(1)
        : await db
            .select()
            .from(versions)
            .where(
              and(
                eq(versions.definitionId, workflow.id),
                eq(versions.organizationId, orgId),
              ),
            )
            .orderBy(desc(versions.version))
            .limit(1);
      if (!version)
        return c.json({ error: "there is nothing to publish" }, 400);

      const trigger = version.trigger as {
        kind?: string;
        entity?: string;
        schedule?: { every?: string; at?: string };
      };
      if (trigger.kind === "schedule") {
        if (!trigger.entity) {
          return c.json({ error: "that trigger is not one we can run" }, 400);
        }
        const every = trigger.schedule?.every;
        if (every !== "day" && every !== "week" && every !== "month") {
          return c.json({ error: "say how often it should run" }, 400);
        }
      } else if (trigger.kind === "webhook") {
        /*
         * No entity to demand: a webhook run's record is whatever the caller
         * posts, and a step that addresses a table names it itself.
         */
      } else if (trigger.kind !== "record" || !trigger.entity) {
        return c.json({ error: "that trigger is not one we can run" }, 400);
      }
      /*
       * And every step is one this release can run.
       *
       * Nothing checked this. A draft's `steps` went into the database as
       * whatever JSON arrived, and an unknown kind was discovered when the
       * automation ran — by failing the run, quietly, in a log a business
       * has no reason to be reading. Somebody turning an automation on is
       * exactly who should be told.
       *
       * The run-time refusal in `workflow-steps.ts` stays, and is not the
       * same check: a version written by a newer release and running after
       * a rollback is a real case, and carrying on without a step somebody
       * wrote would be doing something they did not ask for while telling
       * them it worked.
       */
      const unknown = version.steps
        .map((step) => String((step as { kind?: unknown }).kind ?? ""))
        .filter((kind) => !KNOWN_STEP_KINDS.includes(kind as never));
      if (unknown.length > 0) {
        return c.json(
          {
            error: `this instance does not know the step ${unknown.map((k) => `"${k}"`).join(", ")}`,
          },
          400,
        );
      }

      if (version.steps.length === 0) {
        // An automation with no steps is a rule that watches a business and
        // does nothing, which is worse than no rule: it looks like cover.
        return c.json(
          { error: "an automation with no steps does nothing" },
          400,
        );
      }

      await db
        .update(versions)
        .set({ publishedAt: new Date(), publishedBy: c.get("session").user.id })
        .where(eq(versions.id, version.id));
      await db
        .update(definitions)
        .set({
          status: "live",
          liveVersionId: version.id,
          updatedAt: new Date(),
          /*
           * Minted once and then kept: whoever was given the address keeps
           * working across republishes, which is the point of giving them
           * an address. Turning the automation off and deleting it is how
           * the address dies.
           *
           * Kept by the database rather than by the row read above: two
           * publishes at once both read no secret, both minted one, and the
           * address the first was shown had died before anybody used it.
           */
          ...(trigger.kind === "webhook"
            ? {
                webhookSecret: sql`coalesce(${definitions.webhookSecret}, ${crypto.randomUUID().replaceAll("-", "")})`,
              }
            : {}),
        })
        .where(eq(definitions.id, workflow.id));

      return c.json({ published: version.id });
    },
  );

  /**
   * Turn it off.
   *
   * Which version was running is kept rather than cleared. The commonest reason
   * to pause something is that it is doing the wrong thing, and the version it
   * was doing it with is exactly what somebody needs to look at next.
   */
  ctx.app.post(
    "/api/workflows/:id/pause",
    requireSession(),
    requirePermission(MANAGE),
    proOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const [paused] = await db
        .update(definitions)
        .set({ status: "paused", updatedAt: new Date() })
        .where(
          and(
            eq(definitions.id, c.req.param("id") ?? ""),
            eq(definitions.organizationId, orgId),
          ),
        )
        .returning();
      if (!paused) return c.json({ error: "not found" }, 404);
      return c.json({ workflow: paused });
    },
  );

  /**
   * A new webhook address, and the old one dead at once.
   *
   * The secret in the address is the whole credential, and it was minted once
   * and kept for the automation's life — so an address pasted somewhere it
   * should not have been, or held by a contractor who has left, could only be
   * stopped by deleting the automation and building it again. This swaps the
   * secret in place: the next call to the old address finds no match and gets
   * the same 404 as a guess, because the hook reads the row on every call.
   *
   * `manage`, like seeing the address at all, and written to the security log:
   * "who changed where our systems call in, and when" is the question after a
   * leak.
   */
  ctx.app.post(
    "/api/workflows/:id/webhook-address",
    requireSession(),
    requirePermission(MANAGE),
    proOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const id = c.req.param("id") ?? "";
      if (!UUID.test(id)) return c.json({ error: "not found" }, 404);
      const [rotated] = await db
        .update(definitions)
        .set({
          webhookSecret: crypto.randomUUID().replaceAll("-", ""),
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(definitions.id, id),
            eq(definitions.organizationId, orgId),
            // Only an address that exists can be replaced; one appears when
            // a webhook automation is first published.
            sql`${definitions.webhookSecret} is not null`,
          ),
        )
        .returning();
      if (!rotated) {
        return c.json(
          { error: "this automation has no webhook address to replace" },
          404,
        );
      }
      await record({
        organizationId: orgId,
        actor: c.get("session").user,
        // The nearest action the platform's log has: a credential for a
        // door without a session, newly issued. A dedicated "automation
        // address replaced" belongs in core's list of actions.
        action: "api-key.created",
        subject: { id: rotated.id, name: `Automation: ${rotated.name}` },
        detail: { automation: rotated.id, webhookAddressReplaced: true },
      });
      return c.json({ workflow: rotated });
    },
  );

  /**
   * Deleting an automation, and everything of it that could still run.
   *
   * The definition on its own is the smallest part. Its versions are the
   * frozen steps a run executes from, and its runs are the ones still in
   * flight — waiting three days, or on somebody's approval. The sweep reads
   * what is waiting across every business at once, because nothing tells it
   * which business has a run due, so a run left here is not a stale row: it
   * wakes on its own and finishes a rule the business believes it removed.
   *
   * One transaction, and the automation's row locked before anything else.
   * Every start of a run holds that same row while it writes (`startRun` in
   * the engine), so a sweep that read the automation a moment ago either
   * waits for this and finds nothing to start, or finished first and its run
   * is among the ones removed here. Done in separate statements, a run could
   * land between removing the runs and removing the automation, and wake on
   * its own with no rule left to show for it.
   *
   * Known limit: a run already partway through its steps when this commits
   * can still write the line for the step it was on. That line has no run to
   * be found by, so retention, which looks steps up by their run, never
   * removes it.
   */
  ctx.app.delete(
    "/api/workflows/:id",
    requireSession(),
    requirePermission(MANAGE),
    proOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const id = c.req.param("id") ?? "";
      const gone = await db.transaction(async (tx) => {
        const [held] = await tx
          .select({ id: definitions.id })
          .from(definitions)
          .where(
            and(eq(definitions.id, id), eq(definitions.organizationId, orgId)),
          )
          .for("update");
        if (!held) return null;

        const doomed = await tx
          .select({ id: runs.id })
          .from(runs)
          .where(
            and(eq(runs.organizationId, orgId), eq(runs.definitionId, held.id)),
          );
        const runIds = doomed.map((r) => r.id);
        if (runIds.length) {
          await tx
            .delete(runSteps)
            .where(
              and(
                eq(runSteps.organizationId, orgId),
                inArray(runSteps.runId, runIds),
              ),
            );
        }
        await tx
          .delete(runs)
          .where(
            and(eq(runs.organizationId, orgId), eq(runs.definitionId, held.id)),
          );
        await tx
          .delete(versions)
          .where(
            and(
              eq(versions.organizationId, orgId),
              eq(versions.definitionId, held.id),
            ),
          );
        await tx
          .delete(definitions)
          .where(
            and(
              eq(definitions.id, held.id),
              eq(definitions.organizationId, orgId),
            ),
          );
        return held;
      });
      if (!gone) return c.json({ error: "not found" }, 404);
      return c.json({ deleted: gone.id });
    },
  );

  /**
   * Try it on one record, now.
   *
   * The thing a business does while it is still deciding whether to trust an
   * automation — and, afterwards, how a rule gets used for the cases a rule
   * cannot describe: "chase this one", where the judgement is a person's and
   * only the doing is automatic.
   *
   * Behind `manage` rather than `update`, like publishing. Running a rule by
   * hand does everything the rule does; it is not a preview.
   */
  ctx.app.post(
    "/api/workflows/:id/run",
    requireSession(),
    requirePermission(MANAGE),
    proOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const body = (await c.req.json().catch(() => ({}))) as Record<
        string,
        unknown
      >;

      const entity = asText(body.entity, "entity");
      const recordId = asText(body.recordId, "recordId");
      const table = entityTable(entity);
      if (!table || !recordId) {
        return c.json({ error: "say which record to run it on" }, 400);
      }

      /*
       * Read here rather than taken from the request.
       *
       * The steps read the record, and a record supplied by the caller is a
       * caller deciding what an automation believes — including about a record
       * in somebody else's business.
       */
      const [record] = await db
        .select()
        .from(table)
        .where(and(eq(table.id, recordId), eq(table.organizationId, orgId)))
        .limit(1);
      if (!record) return c.json({ error: "no such record" }, 404);

      const outcome = await runByHand(
        orgId,
        c.req.param("id") ?? "",
        entity,
        record as Record<string, unknown>,
      );
      if ("error" in outcome) return c.json(outcome, 409);
      return c.json(outcome);
    },
  );

  /**
   * The address an outside system calls to start this automation.
   *
   * Inbound and sessionless, so it carries its own thinking:
   *
   *  - entitlement first: on a lapsed licence the address stops existing;
   *  - rate-limited per caller before anything is read, and per automation
   *    once the secret has been shown, so neither a stranger guessing nor a
   *    runaway integration with the real address can flood the instance;
   *  - the secret in the URL is the whole credential, compared in constant
   *    time, and every failure — no such automation, paused, not a webhook
   *    rule, wrong secret — is the same 404, so nothing can be learned a
   *    piece at a time;
   *  - the payload is capped and becomes the run's record, nothing more:
   *    the caller feeds steps somebody with `crm: manage` published, with
   *    that person's authority, inside their own organization only.
   */
  ctx.app.post(
    "/api/workflows/hooks/:id/:secret",
    proOnly,
    async (c: RouteContext) => {
      const byCaller = rateLimit(`workflow-hook:${callerKey(c)}`, 120, 60_000);
      if (!byCaller.allowed) return c.text("Too many requests", 429);

      /*
       * A malformed id is the same not-found as a wrong secret. Without
       * this the uuid cast in the query answers 500, which tells a prober
       * they found a real route.
       */
      const id = c.req.param("id") ?? "";
      if (
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
          id,
        )
      ) {
        return c.json({ error: "not found" }, 404);
      }

      const [workflow] = await db
        .select()
        .from(definitions)
        .where(eq(definitions.id, id))
        .limit(1);

      if (
        !secretMatches(
          c.req.param("secret") ?? "",
          workflow?.webhookSecret ?? null,
        ) ||
        workflow?.status !== "live" ||
        !workflow.liveVersionId
      ) {
        return c.json({ error: "not found" }, 404);
      }

      // With the secret shown, a runaway caller can still flood one rule.
      const byHook = rateLimit(`workflow-hook:${workflow.id}`, 60, 60_000);
      if (!byHook.allowed) return c.text("Too many requests", 429);

      const [version] = await db
        .select()
        .from(versions)
        .where(
          and(
            eq(versions.id, workflow.liveVersionId),
            eq(versions.organizationId, workflow.organizationId),
          ),
        )
        .limit(1);
      const trigger = (version?.trigger ?? {}) as {
        kind?: string;
        when?: Condition[];
      };
      if (!version || trigger.kind !== "webhook") {
        return c.json({ error: "not found" }, 404);
      }

      /*
       * Read to the cap, not read and then measured.
       *
       * The cap was here already and did its job a moment too late: the whole
       * body was in memory before its length was looked at, so a stranger —
       * this route is public by design, authenticated by the secret in the
       * path — could make the instance hold whatever they sent. The reader
       * counts as it goes and abandons the stream the moment it is over.
       */
      const text = await readCapped(c.req.raw, MAX_HOOK_BODY);
      if (text === null) {
        return c.json({ error: "that is too much to read" }, 413);
      }
      let payload: Record<string, unknown>;
      try {
        const parsed: unknown = JSON.parse(text || "{}");
        // A bare value or a list is still a record the steps can read.
        payload =
          parsed !== null &&
          typeof parsed === "object" &&
          !Array.isArray(parsed)
            ? (parsed as Record<string, unknown>)
            : { body: parsed };
      } catch {
        return c.json({ error: "That could not be read as JSON." }, 400);
      }

      // The trigger's conditions, held against what was posted.
      const passes = (trigger.when ?? []).every((condition) =>
        holds(condition, {
          entity: "",
          action: "created",
          changed: [],
          before: null,
          after: payload,
        }),
      );
      if (!passes) return c.json({ accepted: false });

      /*
       * A provider that did not hear back sends the call again, and says so
       * with the same `Idempotency-Key`. Without one, every call is its own.
       * Capped, because it is a stranger's text going into an index.
       */
      const idempotencyKey =
        c.req.header("idempotency-key")?.trim().slice(0, 255) || null;
      /*
       * Not one of the keys this product writes for itself.
       *
       * A replay is claimed under `replay:<run id>`, in the same column and
       * the same index. A caller who had been handed a run id by this very
       * route could send that key first and every later "run it again" on
       * that run was refused as already done, or send it after and be
       * answered with the replay's own status and detail.
       */
      if (idempotencyKey?.startsWith("replay:")) {
        return c.json({ error: "that Idempotency-Key is reserved" }, 400);
      }
      const outcome = await runFromCall(
        workflow,
        version,
        payload,
        new Date(),
        idempotencyKey,
      );
      if ("error" in outcome) return c.json(outcome, 409);
      return c.json({ accepted: true, ...outcome }, 202);
    },
  );

  /**
   * A person answers the approval a run is waiting on.
   *
   * Who may: anyone with `crm: manage` — the same trust that publishes an
   * automation or runs one by hand. Judging a run is the same kind of
   * decision as writing one, and a separate notion of "approver" would be a
   * second permission system for the Users module not to know about. What
   * happens when nobody answers lives with the step: silence becomes a
   * rejection when its days run out.
   */
  ctx.app.post(
    "/api/workflows/runs/:runId/decision",
    requireSession(),
    requirePermission(MANAGE),
    proOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const body = (await c.req.json().catch(() => ({}))) as Record<
        string,
        unknown
      >;
      const decision = body.decision;
      if (decision !== "approved" && decision !== "rejected") {
        return c.json({ error: "say approved or rejected" }, 400);
      }

      const [run] = await db
        .select()
        .from(runs)
        .where(
          and(
            eq(runs.id, c.req.param("runId") ?? ""),
            eq(runs.organizationId, orgId),
          ),
        )
        .limit(1);
      if (!run) return c.json({ error: "not found" }, 404);

      const context = run.context as unknown as RunContext;
      const pending = Object.values(context.approvals ?? {}).find(
        (asked) => !asked.decision,
      );
      if (run.status !== "waiting" || !pending) {
        return c.json({ error: "that run is not waiting on an approval" }, 409);
      }
      /*
       * Past its deadline it is already a rejection; the sweep only has not
       * written it down yet, and leaves a paused automation's runs alone
       * until it is back on. Taking an answer here let a stale button
       * approve what silence had refused.
       */
      if (new Date(pending.expiresAt).getTime() <= Date.now()) {
        return c.json(
          { error: "that approval ran out, so it counts as rejected" },
          409,
        );
      }

      pending.decision = decision;
      pending.decidedBy = c.get("session").user.id;
      pending.decidedAt = new Date().toISOString();

      const outcome = await resumeRun(run, context);
      if ("error" in outcome) return c.json(outcome, 409);
      return c.json(outcome);
    },
  );

  /**
   * Run that one again, against the state it ran on.
   *
   * The button on a failed run. It is a route of its own rather than the
   * run-by-hand one because the two read different records: by hand reads the
   * record as it is now, and a run that failed on Tuesday failed on Tuesday's
   * record. Retrying "the other end was down" against a record that has moved
   * on since is doing something else, once.
   *
   * Behind `manage`, like publishing and running by hand: it does everything
   * the run did, for real.
   */
  ctx.app.post(
    "/api/workflows/runs/:runId/replay",
    requireSession(),
    requirePermission(MANAGE),
    proOnly,
    async (c: RouteContext) => {
      const outcome = await replayRun(
        activeOrganizationId(c.get("session")),
        c.req.param("runId") ?? "",
      );
      if ("error" in outcome) {
        const { status, ...body } = outcome;
        return c.json(body, status);
      }
      return c.json(outcome);
    },
  );

  /**
   * What one firing actually did, step by step.
   *
   * The screen this feature is judged on. An automation nobody can see the
   * workings of is one nobody dares turn on, and "it ran" is not an answer to
   * "so why did nothing happen".
   */
  ctx.app.get(
    "/api/workflows/runs/:runId",
    requireSession(),
    requirePermission(CRM),
    proOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const [run] = await db
        .select()
        .from(runs)
        .where(
          and(
            eq(runs.id, c.req.param("runId") ?? ""),
            eq(runs.organizationId, orgId),
          ),
        )
        .limit(1);
      if (!run) return c.json({ error: "not found" }, 404);

      const steps = await db
        .select()
        .from(runSteps)
        .where(
          and(eq(runSteps.runId, run.id), eq(runSteps.organizationId, orgId)),
        )
        .orderBy(asc(runSteps.position));

      // The settings a step ran with, headers and all; see
      // `withoutHeaderValues`.
      if (await mayAccess(c.req.raw.headers, MANAGE)) {
        return c.json({ run: readableRun(run), steps });
      }
      return c.json({
        run: readableRun(run),
        steps: steps.map((step) => ({
          ...step,
          input: (
            withoutHeaderValues({ settings: step.input }) as {
              settings: typeof step.input;
            }
          ).settings,
        })),
      });
    },
  );

  registerRunLogPrivacy(ctx);
}

/**
 * The test for a run log that kept a copy of a person.
 *
 * The read side of the rule `redactPayloads` erases by: the person's details
 * appearing as a *value* anywhere inside the payload, at any depth, rather
 * than under a key this file would have to know the name of. A run nests the
 * record under `record`, a replay keeps the one it started from under
 * `before`, and a webhook-triggered run carries whatever the caller sent — a
 * rule written against key names would be right about the first two and wrong
 * about the third.
 *
 * Nothing to go on is not everybody. A subject with no email, no telephone
 * number and no id matches no run, and the caller must change nothing: a
 * `where` built from no tests is true of every row in the instance.
 */
function mentions(subject: DataSubject) {
  const values = [subject.id, subject.email, subject.phone]
    .map((value) => value?.trim())
    .filter((value): value is string => Boolean(value));
  if (!values.length) return null;

  return sql`(${sql.join(
    values.map(
      (value) => sql`exists (
        select 1
        from jsonb_path_query(${runs.context}, '$.**'::jsonpath) as node
        where jsonb_typeof(node) = 'string'
          and lower(node #>> '{}') = lower(${value})
      )`,
    ),
    sql` or `,
  )})`;
}

/**
 * What the run logs hold about a person, and what an erasure does to them.
 *
 * This module registered nothing until now, which is exactly why the run logs
 * were the one place an erased person survived whole. A run keeps what it was
 * working on — that is the entire point of it, and the only way to answer "why
 * did this customer get that email in March" — so erasing the contact left a
 * full copy of them in `context`, and another in every step's input and
 * output. The privacy screen reported the erasure as done, which turned a
 * technical shortfall into a false statement to a data subject.
 *
 * **Emptied, never deleted.** That a run happened, which automation and
 * version fired, which steps ran, how long each took and how it ended is the
 * business's own operational record and is not about anybody. Destroying it to
 * satisfy an erasure helps nobody and costs the business the only answer it
 * has when somebody asks what the automation did. So the rows stay, their
 * shape stays, and the person comes out of them.
 *
 * Through the platform's one function rather than jsonb-poking of its own:
 * two stores forgetting somebody to two different standards, while one screen
 * reports both as done, is the failure this is fixing.
 */
function registerRunLogPrivacy(ctx: ModuleContext) {
  ctx.registerPersonalData({
    id: "pro-workflows",
    label: "Automation run logs",
    retention: `A run log keeps what the automation was working on for ${RETENTION_DEFAULTS.detailDays} days by default, then that detail is emptied and the run itself — which automation, when, and how it ended — stands for ${RETENTION_DEFAULTS.summaryDays} days. Both are set by this business on its automations screen. An erasure does the same emptying at once, whatever the window says.`,

    export: async (orgId, subject) => {
      const test = mentions(subject);
      if (!test) return [];
      const found = await db
        .select({ run: runs, name: definitions.name })
        .from(runs)
        .innerJoin(definitions, eq(definitions.id, runs.definitionId))
        .where(and(eq(runs.organizationId, orgId), test))
        // Every run, not the newest two hundred: the erasure below reaches
        // all of them, and a copy is the whole of what is held or it is not
        // the answer the person asked for.
        .orderBy(desc(runs.startedAt));

      return found.map(({ run, name }): PersonalRecord => {
        const context = run.context as unknown as RunContext;
        return {
          kind: "Automation run",
          reference: `${name} — ${run.startedAt.toISOString()}`,
          data: {
            automation: name,
            status: run.status,
            startedAt: run.startedAt,
            finishedAt: run.finishedAt,
            // The copy itself, which is the part they are entitled to see.
            record: context.record,
            before: context.before ?? null,
          },
        };
      });
    },

    erase: async (orgId, subject): Promise<EraseOutcome> => {
      /*
       * Which runs were about this person, asked before anything is emptied —
       * afterwards there is nothing left to recognise them by, which is the
       * point.
       */
      const test = mentions(subject);
      const theirs = test
        ? await db
            .select({ id: runs.id })
            .from(runs)
            .where(and(eq(runs.organizationId, orgId), test))
        : [];

      /*
       * Every step of a run that was about them, emptied because it belongs to
       * that run rather than because it names them again.
       *
       * This is the half that matching alone does not reach. A step's payload
       * holds the person inside a sentence the engine built — "Ring Marguerite
       * on marguerite@…", the subject line of what went out — and a rule that
       * compares whole values sees a title, not an address. The containing run
       * is what identifies them; the steps under it came from the same record
       * and go with it.
       */
      const steps = theirs.length
        ? await db
            .update(runSteps)
            .set({ input: null, output: null })
            .where(
              and(
                eq(runSteps.organizationId, orgId),
                inArray(
                  runSteps.runId,
                  theirs.map((run) => run.id),
                ),
                sql`(${runSteps.input} is not null or ${runSteps.output} is not null)`,
              ),
            )
            .returning({ id: runSteps.id })
        : [];

      /*
       * And a step in some other run that names them outright: an email sent
       * to their address from a run triggered by a deal, where the run's own
       * context never held them. Counted separately because the rows above are
       * already empty and cannot match twice.
       */
      const strays = await redactPayloads({
        table: runSteps,
        organizationId: orgId,
        subject,
        payloads: [runSteps.input, runSteps.output],
      });

      /*
       * The record the run was working on, the one a replay started from, what
       * each earlier step produced, and any approval the run is holding. Named
       * rather than emptied whole, so `entity` survives and the log still says
       * what *kind* of record this run was about.
       */
      const cleared = await redactPayloads({
        table: runs,
        organizationId: orgId,
        subject,
        payloads: [
          /*
           * The same list the retention sweep empties, from beside the column
           * itself. Two spellings of "what a payload is" would agree for a
           * fortnight and then quietly stop, and the one that drifted would be
           * the one telling a data subject their copy was gone.
           */
          { column: runs.context, keys: [...CONTEXT_PAYLOADS] },
        ],
      });

      const stepsCleared = steps.length + strays;
      /*
       * Nothing held is an answer in itself, and it is not the same answer as
       * "we keep run logs". A business whose automations never touched this
       * person should not be made to tell them what it kept of them.
       */
      if (!cleared && !stepsCleared) return { removed: [], kept: [] };

      return {
        removed: [
          ...(cleared
            ? [
                `the record ${cleared} automation run${cleared === 1 ? "" : "s"} w${cleared === 1 ? "as" : "ere"} working on`,
              ]
            : []),
          ...(stepsCleared
            ? [
                `what ${stepsCleared} automation step${stepsCleared === 1 ? "" : "s"} w${stepsCleared === 1 ? "as" : "ere"} given and produced`,
              ]
            : []),
        ],
        /*
         * Said rather than implied. A business that answers "everything is
         * gone" while its logs still show that an automation emailed somebody
         * in March has made a false statement; one that says what remains and
         * why has answered the question it was asked.
         */
        kept: [
          {
            what: "That each run happened — which automation and version, when it started, how long it took and how it ended",
            why: "the business's own operational record of what its software did; it now holds nothing about anybody",
          },
          {
            what: "Each step that ran, its name, its kind and its outcome",
            why: "the same record, one line lower down; what the step was given and what it produced has been emptied out of it",
          },
        ],
      };
    },
  });
}
