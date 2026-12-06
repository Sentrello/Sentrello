import {
  activeOrganizationId,
  requirePermission,
  requireSession,
} from "@sentrello/auth/hono";
import { and, asc, at, db, eq, schema, sql } from "@sentrello/db";
import { MOVED, UNUSABLE_CLAIM, versionClaim } from "@sentrello/db/concurrency";
import { organizationMember } from "@sentrello/db/membership";
import { asList, asTextOrNothing } from "@sentrello/db/request-values";
import { record } from "@sentrello/db/security-events";
import { asText, checkedText, notText } from "@sentrello/db/text-columns";
import type { ModuleContext, RouteContext } from "@sentrello/module-sdk";
import { alias } from "drizzle-orm/pg-core";
import { policyKind, seedDefaults } from "./defaults";
import {
  applyRoles,
  BUILT_IN,
  customPermissions,
  knownRoles,
  membersOfGroup,
  permissionMap,
  permissionsForRole,
} from "./roles";

/**
 * Groups, roles and the rules a business sets for signing in.
 *
 * All of it behind `settings:update` — the same permission that renames the
 * business — because every route here can hand somebody else's access around.
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const idFrom = (c: RouteContext, name = "id") => {
  const value = c.req.param(name);
  return value && UUID.test(value) ? value : null;
};

export function registerGroups(ctx: ModuleContext) {
  /**
   * What the platform guards, and what each role may do about it.
   *
   * An administrator deciding who should be in "the office" needs to see what
   * that would let them do. Read from the roles themselves rather than written
   * down again — a second copy is a screen that disagrees with the checks.
   */
  ctx.app.get(
    "/api/users/roles",
    requireSession(),
    requirePermission({ settings: ["read"] }),
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));

      /**
       * The defaults, put in place the first time anybody looks.
       *
       * On a read because there is no other reliable moment: an organization
       * is created by Better Auth, by the setup flow and by the demo seed, and
       * a hook on one of those is a hook the other two skip. It happens once
       * per organization and is guarded by an advisory lock, so two tabs
       * opening this screen together seed once between them.
       */
      await seedDefaults(orgId, c.req.raw.headers);

      const names = await knownRoles(orgId);
      const custom = await customPermissions(orgId);

      return c.json({
        permissions: permissionMap(),
        roles: names.map((role) => ({
          role,
          /**
           * Compiled into the product, and therefore not editable.
           *
           * Two: `admin`, the floor the owner stands on — a business that
           * could delete it could lock itself out of its own machine — and
           * `customer`, which the portal assigns rather than anyone choosing
           * it from a list. Everything else, Staff and Accounting included, is
           * data the business owns and can change.
           */
          builtIn: (BUILT_IN as readonly string[]).includes(role),
          /** Whether it is meant for a person or for a department. */
          kind: policyKind(role),
          allows: permissionsForRole(role, custom),
        })),
      });
    },
  );

  ctx.app.get(
    "/api/users/groups",
    requireSession(),
    requirePermission({ settings: ["read"] }),
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));

      const groups = await db
        .select()
        .from(schema.userGroups)
        .where(eq(schema.userGroups.organizationId, orgId))
        .orderBy(asc(schema.userGroups.name));

      /*
       * And how each member got there.
       *
       * A group decides what somebody can reach, so "who gave them this, and
       * when" is what an access review is made of. Both columns have been
       * written since groups were built and read back by nothing, so the list
       * showed names and no provenance at all.
       *
       * The adder is joined through a second alias rather than looked up per
       * row: a group of forty is forty queries otherwise, on a screen somebody
       * opens to check forty people.
       */
      const addedByUser = alias(schema.user, "added_by_user");
      const members = await db
        .select({
          groupId: schema.userGroupMembers.groupId,
          userId: schema.userGroupMembers.userId,
          name: schema.user.name,
          email: schema.user.email,
          addedAt: schema.userGroupMembers.addedAt,
          addedByName: addedByUser.name,
        })
        .from(schema.userGroupMembers)
        .innerJoin(
          schema.user,
          eq(schema.user.id, schema.userGroupMembers.userId),
        )
        .leftJoin(
          addedByUser,
          eq(addedByUser.id, schema.userGroupMembers.addedBy),
        )
        .where(eq(schema.userGroupMembers.organizationId, orgId));

      return c.json({
        groups: groups.map((group) => ({
          ...group,
          members: members
            .filter((m) => m.groupId === group.id)
            .map((m) => ({
              userId: m.userId,
              name: m.name,
              email: m.email,
              addedAt: m.addedAt,
              // Null where the row predates the column or the person has gone.
              addedByName: m.addedByName,
            })),
        })),
      });
    },
  );

  ctx.app.post(
    "/api/users/groups",
    requireSession(),
    requirePermission({ settings: ["update"] }),
    async (c: RouteContext) => {
      const session = c.get("session");
      const orgId = activeOrganizationId(session);
      const body = (await c.req.json().catch(() => ({}))) as Record<
        string,
        unknown
      >;

      /*
       * An object here is refused rather than flattened.
       *
       * `String({})` is the words "[object Object]", and the column takes it:
       * a probe sent `{"name": {}}` on 6 October and that group appeared on
       * the people list, the groups screen, the audit log and the events
       * screen, with no way to search for it or rename it by name.
       */
      const shaped = checkedText(schema.userGroups, body);
      if (!shaped.ok) return c.json({ error: notText(shaped.field) }, 400);

      const name = asText(body.name, "name").trim().slice(0, 60);
      if (!name) return c.json({ error: "a name is required" }, 400);

      const allowed = await knownRoles(orgId);
      // Absent is none; anything else has to be a list of role names.
      const roles =
        body.roles === undefined || body.roles === null
          ? []
          : [
              ...new Set(
                asList(body.roles, "roles").map((role, i) =>
                  asText(role, `roles[${i}]`),
                ),
              ),
            ];
      // Refused, not quietly dropped — the same answer `PATCH` below gives.
      // Filtering here created the group and left it carrying nothing, which
      // reads on the screen as a group that grants what was asked for and
      // grants nothing at all.
      const unknown = roles.filter((r) => !allowed.includes(r));
      if (unknown[0]) {
        return c.json({ error: `there is no role called ${unknown[0]}` }, 400);
      }

      try {
        const [group] = await db
          .insert(schema.userGroups)
          .values({
            organizationId: orgId,
            name,
            description: asText(body.description, "description").trim() || null,
            roles,
          })
          .returning();
        await record({
          organizationId: orgId,
          actor: session.user,
          subject: { id: group?.id ?? "", name, email: null },
          action: "group.created",
          detail: { roles },
        });
        return c.json({ group }, 201);
      } catch {
        return c.json({ error: "a group already has that name" }, 409);
      }
    },
  );

  /**
   * Changing what a group carries.
   *
   * Every member's roles are recomputed here rather than the next time they
   * sign in: an administrator who takes the books away from "the fitters"
   * means now, not tomorrow morning.
   */
  ctx.app.patch(
    "/api/users/groups/:id",
    requireSession(),
    requirePermission({ settings: ["update"] }),
    async (c: RouteContext) => {
      const session = c.get("session");
      const orgId = activeOrganizationId(session);
      const id = idFrom(c);
      if (!id) return c.json({ error: "not found" }, 404);

      const body = (await c.req.json().catch(() => ({}))) as Record<
        string,
        unknown
      >;
      const patch: Record<string, unknown> = {};

      const name = asTextOrNothing(body.name, "name")?.trim();
      if (name) patch.name = name.slice(0, 60);
      if (body.description !== undefined) {
        patch.description =
          asText(body.description, "description").trim() || null;
      }
      if (body.roles !== undefined) {
        const allowed = await knownRoles(orgId);
        // A list, or a 400: anything else was read as no roles, and saved,
        // so `"roles": "admin"` emptied the group.
        const wanted =
          body.roles === null
            ? []
            : [
                ...new Set(
                  asList(body.roles, "roles").map((role, i) =>
                    asText(role, `roles[${i}]`),
                  ),
                ),
              ];
        const unknown = wanted.filter((r) => !allowed.includes(r));
        if (unknown.length > 0) {
          // A group naming a role nobody defined grants nothing and looks like
          // it grants something.
          return c.json(
            { error: `there is no role called ${unknown[0]}` },
            400,
          );
        }
        patch.roles = wanted;
      }
      if (Object.keys(patch).length === 0) {
        return c.json({ error: "nothing to change" }, 400);
      }

      /*
       * The roles are saved as one list, built from the screen's copy, so a
       * colleague's tick made in the meantime was written over with nothing
       * said. The screen sends the version it showed, and a group that has
       * moved since is refused rather than replaced. A caller that sends no
       * version keeps the behaviour it had.
       */
      const [current] = await db
        .select({ updatedAt: schema.userGroups.updatedAt })
        .from(schema.userGroups)
        .where(
          and(
            eq(schema.userGroups.id, id),
            eq(schema.userGroups.organizationId, orgId),
          ),
        )
        .limit(1);
      if (!current) return c.json({ error: "not found" }, 404);
      const claim = versionClaim(current, body);
      if (claim === "moved") return c.json({ error: MOVED }, 409);
      if (claim === "unusable") return c.json({ error: UNUSABLE_CLAIM }, 400);

      const [updated] = await db
        .update(schema.userGroups)
        .set(patch)
        .where(
          and(
            eq(schema.userGroups.id, id),
            eq(schema.userGroups.organizationId, orgId),
            // And again in the statement that writes, to the millisecond as
            // it was read: two saves of one version must not both pass.
            claim === "current"
              ? sql`date_trunc('milliseconds', ${schema.userGroups.updatedAt}) = ${at(current.updatedAt)}`
              : undefined,
          ),
        )
        .returning();
      if (!updated) {
        return claim === "current"
          ? c.json({ error: MOVED }, 409)
          : c.json({ error: "not found" }, 404);
      }

      for (const userId of await membersOfGroup(id)) {
        await applyRoles(orgId, userId);
      }
      await record({
        organizationId: orgId,
        actor: session.user,
        subject: { id: updated.id, name: updated.name, email: null },
        action: "group.changed",
        detail: { roles: updated.roles },
      });
      return c.json({ group: updated });
    },
  );

  ctx.app.delete(
    "/api/users/groups/:id",
    requireSession(),
    requirePermission({ settings: ["update"] }),
    async (c: RouteContext) => {
      const session = c.get("session");
      const orgId = activeOrganizationId(session);
      const id = idFrom(c);
      if (!id) return c.json({ error: "not found" }, 404);

      const affected = await membersOfGroup(id);
      const [gone] = await db
        .delete(schema.userGroups)
        .where(
          and(
            eq(schema.userGroups.id, id),
            eq(schema.userGroups.organizationId, orgId),
          ),
        )
        .returning();
      if (!gone) return c.json({ error: "not found" }, 404);

      await db
        .delete(schema.userGroupMembers)
        .where(eq(schema.userGroupMembers.groupId, id));
      // Everybody in it keeps their own role and loses the group's, which is
      // what deleting a group means.
      for (const userId of affected) await applyRoles(orgId, userId);

      await record({
        organizationId: orgId,
        actor: session.user,
        subject: { id: gone.id, name: gone.name, email: null },
        action: "group.deleted",
        detail: { people: affected.length },
      });
      return c.json({ ok: true });
    },
  );

  /** Putting somebody in a group, or taking them out. */
  ctx.app.post(
    "/api/users/groups/:id/members",
    requireSession(),
    requirePermission({ settings: ["update"] }),
    async (c: RouteContext) => {
      const session = c.get("session");
      const orgId = activeOrganizationId(session);
      const id = idFrom(c);
      if (!id) return c.json({ error: "not found" }, 404);

      const body = (await c.req.json().catch(() => ({}))) as {
        userId?: unknown;
      };
      const userId = asText(body.userId, "userId");
      if (!userId) return c.json({ error: "a person is required" }, 400);

      const [group] = await db
        .select()
        .from(schema.userGroups)
        .where(
          and(
            eq(schema.userGroups.id, id),
            eq(schema.userGroups.organizationId, orgId),
          ),
        )
        .limit(1);
      if (!group) return c.json({ error: "not found" }, 404);

      // Only somebody who is already in the business. A group is not a way in.
      // Through the platform's own helper, so this module and every other one
      // asks "do they work here" in the same words.
      if (!(await organizationMember(orgId, userId))) {
        return c.json({ error: "no such person here" }, 404);
      }

      await db
        .insert(schema.userGroupMembers)
        .values({
          groupId: id,
          userId,
          organizationId: orgId,
          addedBy: session.user.id,
        })
        .onConflictDoNothing();

      const roles = await applyRoles(orgId, userId);
      await record({
        organizationId: orgId,
        actor: session.user,
        subject: await personOf(userId),
        action: "group.joined",
        // `groupId` as well as the name: the name is what an administrator
        // reads, and the id is what survives the group being renamed and is
        // what `GET /api/users/events?group=` matches on. The subject of this
        // event is the person, because a person is who joined — so without
        // the id in `detail` nothing ties it to the group at all.
        detail: { groupId: group.id, group: group.name, roles: roles.all },
      });
      return c.json({ roles }, 201);
    },
  );

  ctx.app.delete(
    "/api/users/groups/:id/members/:userId",
    requireSession(),
    requirePermission({ settings: ["update"] }),
    async (c: RouteContext) => {
      const session = c.get("session");
      const orgId = activeOrganizationId(session);
      const id = idFrom(c);
      const userId = c.req.param("userId") ?? "";
      if (!id || !userId) return c.json({ error: "not found" }, 404);

      const [gone] = await db
        .delete(schema.userGroupMembers)
        .where(
          and(
            eq(schema.userGroupMembers.groupId, id),
            eq(schema.userGroupMembers.userId, userId),
            eq(schema.userGroupMembers.organizationId, orgId),
          ),
        )
        .returning();
      if (!gone) return c.json({ error: "not found" }, 404);

      const roles = await applyRoles(orgId, userId);
      // Read for the name alone, after the delete rather than before it: the
      // membership row is what proves this group is in this organization, and
      // reading the group first would mean trusting the path before anything
      // had checked it.
      const [left] = await db
        .select({ name: schema.userGroups.name })
        .from(schema.userGroups)
        .where(eq(schema.userGroups.id, id))
        .limit(1);
      await record({
        organizationId: orgId,
        actor: session.user,
        subject: await personOf(userId),
        action: "group.left",
        // This recorded only the roles, so the log could not say which group
        // somebody had been taken out of — the one fact the entry exists to
        // preserve. Same shape as `group.joined` above.
        detail: { groupId: id, group: left?.name ?? null, roles: roles.all },
      });
      return c.json({ roles });
    },
  );

  // The rules for signing in — `GET`/`PUT /api/users/policy` — moved to
  // `registerAuthentication` in `authentication.ts`, unchanged
  // apart from the lockout and retention fields that route now also accepts.
}

/** Groups this person is in, by name. Shared with `access.ts`. */
export async function groupNames(
  orgId: string,
  userId: string,
): Promise<string[]> {
  const rows = await db
    .select({ name: schema.userGroups.name })
    .from(schema.userGroupMembers)
    .innerJoin(
      schema.userGroups,
      eq(schema.userGroups.id, schema.userGroupMembers.groupId),
    )
    .where(
      and(
        eq(schema.userGroupMembers.organizationId, orgId),
        eq(schema.userGroupMembers.userId, userId),
      ),
    );
  return rows.map((r) => r.name);
}

async function personOf(userId: string) {
  const [person] = await db
    .select({
      id: schema.user.id,
      name: schema.user.name,
      email: schema.user.email,
    })
    .from(schema.user)
    .where(eq(schema.user.id, userId))
    .limit(1);
  return person ?? { id: userId, name: null, email: null };
}
