import {
  activeOrganizationId,
  requirePermission,
  requireSession,
} from "@sentrello/auth/hono";
import { and, asc, db, eq } from "@sentrello/db";
import {
  asFlag,
  asWholeNumber,
  noughtOrMore,
} from "@sentrello/db/request-values";
import { asText } from "@sentrello/db/text-columns";
import type { ModuleContext } from "@sentrello/module-sdk";
import { type OrderType, orderTypes } from "./schema";

/**
 * How a sale is served, resolved once rather than asked nine times.
 *
 * The till used to hold a word in a column — `takeaway`, `dine_in` — and
 * branch on it wherever a decision came up. Nothing actually branched yet,
 * which is the only reason this is a new table rather than a migration of
 * nine call sites: the word was written at creation and never read.
 *
 * What a row carries is **behaviour, never trade**. There is no "restaurant"
 * flag and no "retail" flag, because a bakery with two tables and a bar that
 * does takeaway pizza are the same shop with different boxes ticked, and a
 * till that decides what somebody is cannot be configured out of being wrong.
 */

/**
 * What a new business starts with.
 *
 * Five, covering the four ways a sale is served that our markets actually
 * contain, and no more: a default set is a set somebody has to read and turn
 * off, and six plausible-looking buttons on a counter screen is worse than
 * four right ones.
 *
 * Deliberately NOT a "retail" type. It would carry exactly the flags Counter
 * carries, and two rows that behave identically are two things to keep in step
 * for no gain — the comment above about behaviour over trade is a rule, not a
 * sentiment, and this is the first place it bites.
 */
const DEFAULTS: Array<
  Partial<OrderType> & { code: string; name: string; position: number }
> = [
  {
    code: "counter",
    name: "Counter",
    position: 0,
    isDefault: true,
    prepaid: true,
    closesOnPayment: true,
    consolidatesLines: true,
  },
  {
    code: "takeaway",
    name: "Takeaway",
    position: 1,
    prepaid: true,
    closesOnPayment: true,
    firesToKitchen: true,
    asksForHereOrToGo: true,
    consolidatesLines: true,
  },
  {
    // The money comes last, and the ticket is alive the whole time somebody is
    // sitting at the table. Lines do not consolidate: four identical drinks
    // belong to four people and one of them is sending theirs back.
    code: "eat_in",
    name: "Eat in",
    position: 2,
    showsTableSelection: true,
    showsGuestCount: true,
    firesToKitchen: true,
    allowsSeats: true,
    prepaid: false,
    closesOnPayment: true,
    consolidatesLines: false,
  },
  {
    // Paid up front and still open afterwards: the sale is not finished until
    // somebody has actually received it, and a driver who cannot find the
    // address is a thing that happens after the card has cleared.
    code: "delivery",
    name: "Delivery",
    position: 3,
    requiresCustomer: true,
    isDelivery: true,
    firesToKitchen: true,
    prepaid: true,
    closesOnPayment: false,
  },
  {
    code: "tab",
    name: "Tab",
    position: 4,
    isTab: true,
    preAuthorises: true,
    prepaid: false,
    closesOnPayment: false,
    consolidatesLines: false,
  },
];

/**
 * Make sure this business has order types, and do it cheaply enough to call
 * on every read.
 *
 * Seeding on install would be the obvious place and it is the wrong one: an
 * instance that had the module before this table existed never runs an
 * installer again, and a business whose five rows were deleted by hand would
 * be left with a till that cannot open a ticket. So it is idempotent and it
 * runs where it is needed — `onConflictDoNothing` against the unique code,
 * which means two terminals racing on the first sale of the morning both
 * succeed and neither duplicates.
 *
 * It inserts only when the business has none at all. A shop that deliberately
 * turned Delivery off must not find it back tomorrow, and that is the whole
 * difference between seeding and enforcing.
 */
export async function ensureOrderTypes(
  organizationId: string,
): Promise<OrderType[]> {
  const existing = await db
    .select()
    .from(orderTypes)
    .where(eq(orderTypes.organizationId, organizationId))
    .orderBy(asc(orderTypes.position));
  if (existing.length > 0) return existing;

  await db
    .insert(orderTypes)
    .values(DEFAULTS.map((row) => ({ ...row, organizationId })))
    .onConflictDoNothing();

  return db
    .select()
    .from(orderTypes)
    .where(eq(orderTypes.organizationId, organizationId))
    .orderBy(asc(orderTypes.position));
}

/**
 * The type a ticket is being rung under.
 *
 * Takes an id or a code, because a till screen holds ids and an offline queue
 * replaying a sale from yesterday holds whatever it held yesterday. Returns
 * the default when given nothing, and null when given something this business
 * does not have — which the caller turns into a refusal rather than quietly
 * selling under the wrong type.
 *
 * An inactive type still resolves **by id**, and not by code. A ticket opened
 * before somebody switched Delivery off has to be able to finish; a new sale
 * reaching for the code of a type that is off is a screen that has not been
 * reloaded, and that is worth refusing.
 */
export async function resolveOrderType(
  organizationId: string,
  wanted: string | undefined,
): Promise<OrderType | null> {
  const all = await ensureOrderTypes(organizationId);
  if (!wanted) return all.find((t) => t.isDefault) ?? all[0] ?? null;
  return (
    all.find((t) => t.id === wanted) ??
    all.find((t) => t.code === wanted && t.active) ??
    null
  );
}

/** Exactly one default per business, kept true by clearing the rest. */
async function makeDefault(organizationId: string, id: string): Promise<void> {
  await db.transaction(async (tx) => {
    await tx
      .update(orderTypes)
      .set({ isDefault: false })
      .where(eq(orderTypes.organizationId, organizationId));
    await tx
      .update(orderTypes)
      .set({ isDefault: true })
      .where(
        and(
          eq(orderTypes.organizationId, organizationId),
          eq(orderTypes.id, id),
        ),
      );
  });
}

/** The flags a screen may set. Anything else in the body is ignored. */
const FLAGS = [
  "showsTableSelection",
  "showsGuestCount",
  "firesToKitchen",
  "prepaid",
  "closesOnPayment",
  "requiresCustomer",
  "isDelivery",
  "asksForHereOrToGo",
  "preAuthorises",
  "isTab",
  "allowsSeats",
  "consolidatesLines",
] as const;

export function registerOrderTypes(ctx: ModuleContext): void {
  /** Reading them is `pos:read`: every till screen needs the list to draw. */
  ctx.app.get(
    "/api/pos/order-types",
    requireSession(),
    requirePermission({ pos: ["read"] }),
    async (c) => {
      const organizationId = activeOrganizationId(c.get("session"));
      if (!organizationId) return c.json({ error: "no organization" }, 400);
      return c.json({ orderTypes: await ensureOrderTypes(organizationId) });
    },
  );

  ctx.app.post(
    "/api/pos/order-types",
    requireSession(),
    requirePermission({ pos: ["manage"] }),
    async (c) => {
      const organizationId = activeOrganizationId(c.get("session"));
      if (!organizationId) return c.json({ error: "no organization" }, 400);
      const body = (await c.req.json().catch(() => ({}))) as Record<
        string,
        unknown
      >;

      const name = asText(body.name, "name").trim();
      if (!name) return c.json({ error: "it needs a name" }, 400);

      /*
       * The code is derived rather than asked for.
       *
       * Nobody shown a "code" field types a good one, and the field's only job
       * is to be stable — so it is made from the name once, at creation, and
       * never changes again when the name does.
       */
      const code =
        asText(body.code, "code", name)
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, "_")
          .replace(/^_+|_+$/g, "") || "type";

      await ensureOrderTypes(organizationId);
      const flags = Object.fromEntries(
        FLAGS.filter((flag) => body[flag] !== undefined).map((flag) => [
          flag,
          asFlag(body[flag], flag),
        ]),
      );

      const [created] = await db
        .insert(orderTypes)
        .values({
          organizationId,
          code,
          name,
          position:
            // Refused when unreadable, not sent to the end of the row.
            noughtOrMore(
              asWholeNumber(body.position, "position", 99),
              "position",
            ),
          ...flags,
        })
        .onConflictDoNothing()
        .returning();
      if (!created) {
        return c.json({ error: "there is already one with that name" }, 409);
      }
      return c.json({ orderType: created }, 201);
    },
  );

  ctx.app.patch(
    "/api/pos/order-types/:id",
    requireSession(),
    requirePermission({ pos: ["manage"] }),
    async (c) => {
      const organizationId = activeOrganizationId(c.get("session"));
      if (!organizationId) return c.json({ error: "no organization" }, 400);
      const id = c.req.param("id");
      const body = (await c.req.json().catch(() => ({}))) as Record<
        string,
        unknown
      >;

      const patch: Record<string, unknown> = {};
      // Each field sent is stored or refused by name; none is dropped quietly.
      if (body.name !== undefined) {
        const name = asText(body.name, "name").trim();
        if (!name) return c.json({ error: "it needs a name" }, 400);
        patch.name = name;
      }
      if (body.position !== undefined) {
        patch.position = noughtOrMore(
          asWholeNumber(body.position, "position"),
          "position",
        );
      }
      if (body.active !== undefined)
        patch.active = asFlag(body.active, "active");
      for (const flag of FLAGS) {
        if (body[flag] !== undefined) patch[flag] = asFlag(body[flag], flag);
      }
      const makeItDefault =
        body.isDefault !== undefined && asFlag(body.isDefault, "isDefault");
      // There is always exactly one usual way, so it moves by being given to
      // another; `false` was answered 200 and changed nothing.
      if (body.isDefault !== undefined && !makeItDefault) {
        return c.json(
          {
            error: "isDefault moves by making another order type the usual one",
          },
          400,
        );
      }

      /*
       * Turning off the last one would leave a till that cannot open a ticket,
       * and the screen that did it would look like it had worked.
       */
      if (patch.active === false) {
        const live = (await ensureOrderTypes(organizationId)).filter(
          (t) => t.active && t.id !== id,
        );
        if (live.length === 0) {
          return c.json(
            { error: "something has to be left to sell under" },
            409,
          );
        }
      }

      if (Object.keys(patch).length > 0) {
        const [updated] = await db
          .update(orderTypes)
          .set(patch)
          .where(
            and(
              eq(orderTypes.organizationId, organizationId),
              eq(orderTypes.id, id),
            ),
          )
          .returning();
        if (!updated) return c.json({ error: "no such order type" }, 404);
      }

      // Last, and in its own transaction: it writes to every row, and doing it
      // before the patch would leave the default moved and the change refused.
      if (makeItDefault) await makeDefault(organizationId, id);

      const after = (await ensureOrderTypes(organizationId)).find(
        (t) => t.id === id,
      );
      if (!after) return c.json({ error: "no such order type" }, 404);
      return c.json({ orderType: after });
    },
  );
}
