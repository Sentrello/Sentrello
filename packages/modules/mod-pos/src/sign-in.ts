import { timingSafeEqual } from "node:crypto";
import {
  activeOrganizationId,
  requirePermission,
  requireSession,
} from "@sentrello/auth/hono";
import { and, db, eq, isNull, ne, or, schema } from "@sentrello/db";
import { asFlag } from "@sentrello/db/request-values";
import { asText } from "@sentrello/db/text-columns";
import type { ModuleContext, RouteContext } from "@sentrello/module-sdk";
import { callerKey, rateLimit, secrets } from "@sentrello/module-sdk";
import type { ModuleOnly } from "./helpers";
import { shifts, staffCodes } from "./schema";

/**
 * Who is serving at this till.
 *
 * **An identification at a device, never an authorisation.** A shared till is
 * signed into the platform once, as the business; the people working it tap four
 * digits or scan a badge between customers. That decides whose name goes on a
 * ticket and whose tips those are. It grants nothing — what a person may do is
 * still their role on the Users module, which is the rule every module here
 * follows.
 *
 * Signing in opens a shift, because a shift is already "this person is working,
 * on this terminal" and a second concept for the same fact would be two places
 * to look and two answers when they disagreed.
 */

/** Four to eight digits, which is what somebody can type between customers. */
const CODE = /^[0-9]{4,8}$/;

/**
 * How many attempts one till may make in a minute.
 *
 * A four-digit code has ten thousand possibilities and is meant to be typeable,
 * so the limit is the protection rather than the stored form. Ten a minute is
 * generous for somebody fumbling a keypad and hopeless for a script: ten
 * thousand guesses would take a day and a half of uninterrupted trying at one
 * till, and the business would notice the queue.
 */
const TRIES = 10;
const TRY_WINDOW_MS = 60_000;

/**
 * Compared in constant time against every code in the business, with no early
 * return.
 *
 * How long this takes must say nothing about which digits were close. The same
 * shape the links module's password and the search agent's key already use, for
 * the same reason — and the cost is one decryption per member of staff, which is
 * why the attempt is limited before any of it happens.
 */
function matches(sealed: string | null, given: string): boolean {
  if (!sealed) return false;
  let expected: string;
  try {
    expected = secrets.open(sealed);
  } catch {
    return false;
  }
  const a = Buffer.from(expected);
  const b = Buffer.from(given);
  if (a.length !== b.length) {
    // Still compare something, so a code of the wrong length does not answer
    // faster than one of the right length.
    timingSafeEqual(a, a);
    return false;
  }
  return timingSafeEqual(a, b);
}

/**
 * Whoever is signed in at this terminal, or nobody.
 *
 * What a ticket's `serverId` should be. Read from the open shifts rather than
 * from a session, because the session belongs to the till and the shift belongs
 * to the person — on a shared counter those are different people all evening.
 *
 * Exported for the ticket handler, which is the only thing that needs it.
 */
export async function whoIsAt(
  organizationId: string,
  terminalId: string | null,
): Promise<string | null> {
  if (!terminalId) return null;
  /*
   * Somebody who still works here, with a code nobody has switched off.
   *
   * Switching a code off stopped the next sign-in and left the one already
   * open serving: every new bill and every table went on landing in the name
   * of a person the manager had just shut out — or who had left the business
   * altogether. The shift itself is left alone, because it is also their
   * timesheet; only the till stops answering to it. No code row at all is a
   * shift clocked in without one, and stays.
   */
  const [row] = await db
    .select({ userId: shifts.userId })
    .from(shifts)
    .innerJoin(
      schema.member,
      and(
        eq(schema.member.organizationId, shifts.organizationId),
        eq(schema.member.userId, shifts.userId),
      ),
    )
    .leftJoin(
      staffCodes,
      and(
        eq(staffCodes.organizationId, shifts.organizationId),
        eq(staffCodes.userId, shifts.userId),
      ),
    )
    .where(
      and(
        eq(shifts.organizationId, organizationId),
        eq(shifts.terminalId, terminalId),
        isNull(shifts.endedAt),
        or(isNull(staffCodes.userId), eq(staffCodes.active, true)),
      ),
    )
    .limit(1);
  return row?.userId ?? null;
}

export function registerSignIn(ctx: ModuleContext, moduleOnly: ModuleOnly) {
  /**
   * Sign in at this till with a code or a badge.
   *
   * Guarded by the device's own session, because a till has one — this is not a
   * public endpoint and a code is not a credential that gets somebody into the
   * product. `pos:sell` is what a counter already has.
   */
  ctx.app.post(
    "/api/pos/sign-in",
    requireSession(),
    requirePermission({ pos: ["sell"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));

      /*
       * Limited before anything is read, because reading is the expensive part:
       * every code in the business is decrypted and compared on every attempt,
       * which is correct and is exactly what must not be free.
       */
      if (
        !rateLimit(`pos-sign-in:${callerKey(c)}`, TRIES, TRY_WINDOW_MS).allowed
      ) {
        return c.json({ error: "too many attempts — wait a minute" }, 429);
      }

      const body = (await c.req.json().catch(() => ({}))) as Record<
        string,
        unknown
      >;
      const code = asText(body.code, "code").trim();
      const badge = asText(body.badge, "badge").trim();
      const terminalId = asText(body.terminalId, "terminalId").trim() || null;
      if (!code && !badge) {
        return c.json({ error: "enter a code or scan a badge" }, 400);
      }
      if (!terminalId) {
        return c.json({ error: "this till has no name" }, 400);
      }

      const rows = await db
        .select()
        .from(staffCodes)
        .where(
          and(
            eq(staffCodes.organizationId, orgId),
            eq(staffCodes.active, true),
          ),
        );

      let found: string | null = null;
      for (const row of rows) {
        // Both, and no early return: the loop runs to the end whatever happens,
        // so the time taken says nothing about where a match was.
        const hit = code ? matches(row.code, code) : matches(row.badge, badge);
        if (hit) found = row.userId;
      }

      /*
       * One answer for an unknown code and a code belonging to nobody here.
       *
       * A till that said "that code is not in use" would let somebody stand at a
       * counter and map which codes exist, four digits at a time.
       */
      if (!found) {
        return c.json({ error: "that was not recognised" }, 401);
      }

      /*
       * Still a member of this business, checked rather than assumed.
       *
       * A code outlives a membership — somebody leaves and nobody deactivates
       * their code — and a shift opened for a person who is no longer staff puts
       * their name on tonight's sales.
       */
      const [member] = await db
        .select({ userId: schema.member.userId })
        .from(schema.member)
        .where(
          and(
            eq(schema.member.organizationId, orgId),
            eq(schema.member.userId, found),
          ),
        )
        .limit(1);
      if (!member) {
        return c.json({ error: "that was not recognised" }, 401);
      }

      /*
       * Whoever was at this till is signed out first.
       *
       * A shared counter has one person on it at a time, and two open shifts on
       * one terminal would make "who is serving" a question with two answers.
       * Their shift *ends* rather than being abandoned, because that is a
       * timesheet.
       */
      await db
        .update(shifts)
        .set({ endedAt: new Date() })
        .where(
          and(
            eq(shifts.organizationId, orgId),
            eq(shifts.terminalId, terminalId),
            isNull(shifts.endedAt),
            // Typing your own code again is not a new shift.
            ne(shifts.userId, found),
          ),
        );

      /*
       * Their existing shift, moved to this till, or a new one.
       *
       * Somebody who was serving on the other terminal and walks over has not
       * started a second shift — they have carried the same one across the room,
       * and a timesheet that said otherwise would pay them twice.
       */
      const [already] = await db
        .select()
        .from(shifts)
        .where(
          and(
            eq(shifts.organizationId, orgId),
            eq(shifts.userId, found),
            isNull(shifts.endedAt),
          ),
        )
        .limit(1);

      const [shift] = already
        ? await db
            .update(shifts)
            .set({ terminalId })
            .where(eq(shifts.id, already.id))
            .returning()
        : await db
            .insert(shifts)
            .values({ organizationId: orgId, userId: found, terminalId })
            .returning();

      const [person] = await db
        .select({ name: schema.user.name })
        .from(schema.user)
        .where(eq(schema.user.id, found))
        .limit(1);

      return c.json({
        servingAs: { userId: found, name: person?.name ?? null },
        shift: shift ?? null,
      });
    },
  );

  /** Who is serving at this till right now, for a screen that has just loaded. */
  ctx.app.get(
    "/api/pos/sign-in",
    requireSession(),
    requirePermission({ pos: ["sell"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const terminalId = c.req.query("terminalId") ?? null;
      const userId = await whoIsAt(orgId, terminalId);
      if (!userId) return c.json({ servingAs: null });

      const [person] = await db
        .select({ name: schema.user.name })
        .from(schema.user)
        .where(eq(schema.user.id, userId))
        .limit(1);
      return c.json({
        servingAs: { userId, name: person?.name ?? null },
      });
    },
  );

  /**
   * Set or clear a member's code and badge.
   *
   * A manager's screen. The code is returned when it is set, once, because
   * somebody has to be able to tell the person what it is — and sealed storage
   * is what makes showing it again possible later, which a password could not
   * do and should not.
   */
  ctx.app.put(
    "/api/pos/staff-codes/:userId",
    requireSession(),
    requirePermission({ pos: ["manage"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const userId = c.req.param("userId") ?? "";
      const body = (await c.req.json().catch(() => ({}))) as Record<
        string,
        unknown
      >;

      const [member] = await db
        .select({ userId: schema.member.userId })
        .from(schema.member)
        .where(
          and(
            eq(schema.member.organizationId, orgId),
            eq(schema.member.userId, userId),
          ),
        )
        .limit(1);
      if (!member) return c.json({ error: "not found" }, 404);

      /*
       * A field left out is left alone; null or an empty box clears it.
       *
       * This was a whole-row replace: setting somebody's badge wrote null over
       * their code, and every save switched a code somebody had deliberately
       * turned off back on. Each of the three is now written only when it was
       * sent.
       */
      const code =
        body.code === undefined
          ? undefined
          : body.code === null
            ? null
            : asText(body.code, "code").trim() || null;
      if (code && !CODE.test(code)) {
        return c.json({ error: "a code is four to eight digits" }, 400);
      }
      const badge =
        body.badge === undefined
          ? undefined
          : body.badge === null
            ? null
            : asText(body.badge, "badge").trim() || null;

      /*
       * One code per person, and never the same one as somebody else's.
       *
       * Two people sharing a code is two people whose sales cannot be told
       * apart, which defeats the only thing this exists for. Checked by opening
       * the others rather than by comparing ciphertext — a sealed value differs
       * every time it is sealed, so two identical codes do not look alike in the
       * column.
       */
      if (code) {
        const others = await db
          .select()
          .from(staffCodes)
          .where(eq(staffCodes.organizationId, orgId));
        for (const row of others) {
          if (row.userId === userId) continue;
          if (matches(row.code, code)) {
            return c.json({ error: "somebody already has that code" }, 409);
          }
        }
      }

      const set = {
        ...(code === undefined
          ? {}
          : { code: code ? secrets.seal(code) : null }),
        ...(badge === undefined
          ? {}
          : { badge: badge ? secrets.seal(badge) : null }),
        ...(body.active === undefined
          ? {}
          : { active: asFlag(body.active, "active", true) }),
      };

      const [row] = await db
        .insert(staffCodes)
        .values({ organizationId: orgId, userId, ...set })
        .onConflictDoUpdate({
          target: [staffCodes.organizationId, staffCodes.userId],
          // Nothing sent still has to be an update, so `returning` has a row.
          set: Object.keys(set).length > 0 ? set : { userId },
        })
        .returning();

      return c.json({
        staffCode: {
          userId,
          hasCode: Boolean(row?.code),
          hasBadge: Boolean(row?.badge),
          active: row?.active ?? true,
        },
      });
    },
  );

  /**
   * The people this business could give a code to.
   *
   * The Users module owns who works here; this asks it rather than keeping a
   * second list, which is the rule every module follows — no module invents its
   * own accounts.
   */
  ctx.app.get(
    "/api/pos/staff",
    requireSession(),
    requirePermission({ pos: ["manage"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const rows = await db
        .select({ userId: schema.member.userId, name: schema.user.name })
        .from(schema.member)
        .innerJoin(schema.user, eq(schema.user.id, schema.member.userId))
        .where(eq(schema.member.organizationId, orgId));
      return c.json({ members: rows });
    },
  );

  /** Who has a way of signing in, for the screen that sets them up. */
  ctx.app.get(
    "/api/pos/staff-codes",
    requireSession(),
    requirePermission({ pos: ["manage"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const rows = await db
        .select({
          userId: staffCodes.userId,
          code: staffCodes.code,
          badge: staffCodes.badge,
          active: staffCodes.active,
        })
        .from(staffCodes)
        .where(eq(staffCodes.organizationId, orgId));

      /*
       * Whether there is one, never what it is.
       *
       * The code can be opened — that is what sealing buys — but a list screen
       * is not the place: it would put every code in the business into one
       * response, and into whatever logs and caches sit between here and a
       * browser. A manager who needs to remind somebody sets a new one.
       */
      return c.json({
        staffCodes: rows.map((row) => ({
          userId: row.userId,
          hasCode: Boolean(row.code),
          hasBadge: Boolean(row.badge),
          active: row.active,
        })),
      });
    },
  );
}
