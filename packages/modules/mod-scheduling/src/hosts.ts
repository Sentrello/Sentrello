import {
  activeOrganizationId,
  requirePermission,
  requireSession,
} from "@sentrello/auth/hono";
import { and, asc, db, eq, inArray, schema } from "@sentrello/db";
import {
  RequestFieldError,
  asChoice,
  asIdOrNothing,
  asTextOrNothing,
  asWholeNumberOrNothing,
} from "@sentrello/db/request-values";
import type { ModuleContext, RouteContext } from "@sentrello/module-sdk";
import type { ModuleOnly } from "./helpers";
import { schedules, serviceHosts, services } from "./schema";

/**
 * Who takes the booking, when more than one person can.
 *
 * The reference's round-robin and collective events, and the difference between them
 * is the difference between a clinic and a meeting:
 *
 *  - **Round robin**: the customer books a time and gets whoever is free. A
 *    slot is offered if *any* host can take it, and the one with the least on
 *    is the one who gets it — otherwise the first name in the list does every
 *    appointment and the rest sit idle.
 *  - **Collective**: everybody attends, so a slot is offered only if *all* of
 *    them are free. Intersection rather than union, and it is the rarer case
 *    but the one people notice, because a meeting somebody cannot attend is
 *    not a meeting.
 *
 * A host is a platform user. The Users module owns who works here.
 */

export type Assignment = "single" | "round_robin" | "collective";
export const ASSIGNMENTS: Assignment[] = [
  "single",
  "round_robin",
  "collective",
];

export function isAssignment(value: unknown): value is Assignment {
  return (
    value === "single" || value === "round_robin" || value === "collective"
  );
}

export interface HostSlots {
  userId: string;
  priority: number;
  /** Instants this host could take, as milliseconds. */
  free: number[];
}

/**
 * The times a customer may be offered.
 *
 * Union for round robin, intersection for collective. Sorted, because the page
 * shows them in order and two hosts' lists interleave.
 */
export function offerable(
  hosts: HostSlots[],
  assignment: Assignment,
): number[] {
  if (hosts.length === 0) return [];

  if (assignment === "collective") {
    const [first, ...rest] = hosts;
    if (!first) return [];
    return first.free
      .filter((slot) => rest.every((host) => host.free.includes(slot)))
      .sort((a, b) => a - b);
  }

  return [...new Set(hosts.flatMap((host) => host.free))].sort((a, b) => a - b);
}

/**
 * Whose appointment it is.
 *
 * Among the hosts free at that moment: the one with the least already booked,
 * and their listed priority to settle a tie. Without the load count the first
 * name takes every appointment, which is the complaint every round-robin
 * system gets first.
 */
export function assignHost(
  candidates: { userId: string; priority: number; upcoming: number }[],
): string | null {
  if (candidates.length === 0) return null;
  return (
    [...candidates].sort(
      (a, b) =>
        a.upcoming - b.upcoming ||
        a.priority - b.priority ||
        a.userId.localeCompare(b.userId),
    )[0]?.userId ?? null
  );
}

/**
 * The names of the people a page of rows mentions, for somebody who may read
 * the rows and not choose from the whole list.
 *
 * `/api/scheduling/people` is a picker, behind the permission to pick. A reader
 * was refused it and every booking's "Who" then said "Nobody yet" — a select
 * with no option matching its value draws its first one — so the rows carry the
 * name they already point at instead.
 */
export async function namesFor(
  orgId: string,
  ids: (string | null | undefined)[],
): Promise<Record<string, string>> {
  const wanted = [
    ...new Set(
      ids.filter((id): id is string => typeof id === "string" && id !== ""),
    ),
  ];
  if (wanted.length === 0) return {};
  const rows = await db
    .select({
      userId: schema.member.userId,
      name: schema.user.name,
      email: schema.user.email,
    })
    .from(schema.member)
    .innerJoin(schema.user, eq(schema.user.id, schema.member.userId))
    .where(
      and(
        eq(schema.member.organizationId, orgId),
        inArray(schema.member.userId, wanted),
      ),
    );
  return Object.fromEntries(
    rows.map((row) => [row.userId, row.name || row.email]),
  );
}

export function registerHosts(ctx: ModuleContext, moduleOnly: ModuleOnly) {
  /**
   * Who there is to choose from.
   *
   * The Users module owns who works here — this reads its rows and invents
   * nothing — but its own list route is gated on `settings: update`, which a
   * booking manager has no reason to hold. A picker that 403s for the person
   * whose job this is is a picker nobody can use, so the same names are
   * offered here behind the permission the screen already needs.
   *
   * Names and addresses only. Roles, sessions and two-factor state are the
   * Users screen's business, not this one's.
   */
  ctx.app.get(
    "/api/scheduling/people",
    requireSession(),
    requirePermission({ scheduling: ["update"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const rows = await db
        .select({
          userId: schema.member.userId,
          name: schema.user.name,
          email: schema.user.email,
        })
        .from(schema.member)
        .innerJoin(schema.user, eq(schema.user.id, schema.member.userId))
        .where(eq(schema.member.organizationId, orgId))
        .orderBy(asc(schema.user.name));
      return c.json({ people: rows });
    },
  );

  ctx.app.get(
    "/api/scheduling/services/:id/hosts",
    requireSession(),
    requirePermission({ scheduling: ["read"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const rows = await db
        .select()
        .from(serviceHosts)
        .where(
          and(
            eq(serviceHosts.organizationId, orgId),
            eq(serviceHosts.serviceId, c.req.param("id") ?? ""),
          ),
        )
        .orderBy(asc(serviceHosts.priority));

      // The names, because a screen showing user ids is a screen nobody can
      // use. Only this organization's members are looked up — the comment said
      // so for months over a query that read every user on the instance.
      const people = rows.length
        ? await db
            .select({
              id: schema.user.id,
              name: schema.user.name,
              email: schema.user.email,
            })
            .from(schema.member)
            .innerJoin(schema.user, eq(schema.user.id, schema.member.userId))
            .where(
              and(
                eq(schema.member.organizationId, orgId),
                inArray(
                  schema.member.userId,
                  rows.map((row) => row.userId),
                ),
              ),
            )
        : [];
      const named = new Map(people.map((p) => [p.id, p]));

      return c.json({
        hosts: rows.map((host) => ({
          ...host,
          name: named.get(host.userId)?.name ?? null,
          email: named.get(host.userId)?.email ?? null,
        })),
      });
    },
  );

  /**
   * The rates a service may be taxed at.
   *
   * `taxDefinitionId` has been on a service since it was written, is read when
   * the booking raises an invoice, and no screen has ever set it — so every
   * priced booking has been invoiced at nought tax whatever the business
   * configured in Accounting. The definitions belong to the platform; this
   * offers them behind the permission the screen already needs, the same way
   * the Shop does.
   */
  ctx.app.get(
    "/api/scheduling/taxes",
    requireSession(),
    requirePermission({ scheduling: ["read"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const taxes = await db
        .select({
          id: schema.taxDefinitions.id,
          name: schema.taxDefinitions.name,
          rateBp: schema.taxDefinitions.rateBp,
          ratePpm: schema.taxDefinitions.ratePpm,
          isDefault: schema.taxDefinitions.isDefault,
        })
        .from(schema.taxDefinitions)
        .where(
          and(
            eq(schema.taxDefinitions.organizationId, orgId),
            eq(schema.taxDefinitions.active, true),
            // A booking is a sale. A purchase-only rate on this list is a
            // rate somebody would pick by mistake.
            inArray(schema.taxDefinitions.appliesTo, ["sales", "both"]),
          ),
        )
        .orderBy(asc(schema.taxDefinitions.name));
      return c.json({ taxes });
    },
  );

  /** Who can take this one, replaced as a set. */
  ctx.app.put(
    "/api/scheduling/services/:id/hosts",
    requireSession(),
    requirePermission({ scheduling: ["update"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const id = c.req.param("id") ?? "";

      const [service] = await db
        .select()
        .from(services)
        .where(and(eq(services.id, id), eq(services.organizationId, orgId)))
        .limit(1);
      if (!service) return c.json({ error: "not found" }, 404);

      const body = (await c.req.json().catch(() => ({}))) as {
        hosts?: unknown;
        assignment?: unknown;
      };

      /**
       * Only people who are actually members here.
       *
       * A user id from another business would put somebody else's name on this
       * shop's booking page, and the round robin would hand them appointments.
       */
      const members = await db
        .select({ userId: schema.member.userId })
        .from(schema.member)
        .where(eq(schema.member.organizationId, orgId));
      const allowed = new Set(members.map((m) => m.userId));

      /**
       * And only this business's own schedules.
       *
       * The column has been honoured by the slot engine since hosts were
       * built and no screen sent it, so nothing ever checked it either. The
       * engine looks a schedule up scoped to the organization, so a foreign
       * id would silently fall back to the opening hours — a host quietly
       * keeping different hours from the ones the screen shows.
       */
      const ours = new Set(
        (
          await db
            .select({ id: schedules.id })
            .from(schedules)
            .where(eq(schedules.organizationId, orgId))
        ).map((row) => row.id),
      );

      /*
       * The whole set, so it has to be sent. A body without it — an
       * assignment alone, say — read as nobody: every host deleted and a 200.
       * An empty list is still how a single-person service drops everyone.
       */
      if (!Array.isArray(body.hosts)) {
        throw new RequestFieldError(
          "hosts",
          "hosts is the whole list of who takes it — send [] to remove everyone",
        );
      }

      const wanted = body.hosts
        // Each read or refused by name: a priority sent as text was quietly
        // the row's position, and a person sent as `{}` quietly nobody.
        .map((raw, index) => {
          const at = `hosts[${index}]`;
          const row = (raw ?? {}) as {
            userId?: unknown;
            scheduleId?: unknown;
            priority?: unknown;
          };
          const scheduleId = asIdOrNothing(row.scheduleId, `${at}.scheduleId`);
          // Refused rather than quietly read as the business's hours: the
          // 200 said the host kept their own week, and they did not.
          if (scheduleId && !ours.has(scheduleId)) {
            throw new RequestFieldError(
              `${at}.scheduleId`,
              `${at}.scheduleId is not one of this business's schedules`,
            );
          }
          return {
            userId: asTextOrNothing(row.userId, `${at}.userId`) ?? "",
            scheduleId: scheduleId ?? null,
            priority:
              asWholeNumberOrNothing(row.priority, `${at}.priority`) ?? index,
          };
        })
        .filter((row) => row.userId && allowed.has(row.userId));

      /**
       * An assignment that needs people, with nobody on it, would offer no
       * times at all — so it is refused rather than quietly emptying the
       * booking page.
       *
       * Checked **before** anything is written. It used to be checked after,
       * which meant the refusal arrived having already deleted every host: the
       * service kept `round_robin`, kept nobody to assign to, and its booking
       * page offered no times at all. The guard described the state it was
       * creating.
       */
      const assignment =
        body.assignment === undefined ||
        body.assignment === null ||
        body.assignment === ""
          ? null
          : asChoice(body.assignment, "assignment", ASSIGNMENTS);
      if (assignment && assignment !== "single" && wanted.length === 0) {
        return c.json(
          { error: "that way of assigning needs at least one host" },
          400,
        );
      }
      /**
       * The same question for the assignment already stored, since a request
       * may send hosts alone. Emptying the list of a round robin leaves the
       * identical dead service, and it arrives by the commoner path.
       */
      if (
        !assignment &&
        service.assignment !== "single" &&
        wanted.length === 0
      ) {
        return c.json(
          { error: "that way of assigning needs at least one host" },
          400,
        );
      }

      await db.delete(serviceHosts).where(eq(serviceHosts.serviceId, id));
      if (wanted.length > 0) {
        await db.insert(serviceHosts).values(
          wanted.map((row) => ({
            organizationId: orgId,
            serviceId: id,
            ...row,
          })),
        );
      }

      if (assignment) {
        await db
          .update(services)
          .set({ assignment })
          .where(eq(services.id, id));
      }

      return c.json({ hosts: wanted });
    },
  );
}
