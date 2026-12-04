import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  activeOrganizationId,
  requirePermission,
  requireSession,
} from "@sentrello/auth/hono";
import { and, asc, db, eq, inArray, or, schema } from "@sentrello/db";
import { ownedIds } from "@sentrello/db/owned";
import {
  RequestFieldError,
  asChoice,
  asFlag,
  asIdOrNothing,
  asNumberOrNothing,
  asTextOrNothing,
  asWholeNumber,
  asWholeNumberOrNothing,
} from "@sentrello/db/request-values";
import { asText } from "@sentrello/db/text-columns";
import {
  type ModuleContext,
  PRODUCT_IMAGE_RULES,
  processImage,
  uploadBodyLimit,
} from "@sentrello/module-sdk";
import type { ModuleOnly } from "./helpers";
import {
  type Floor,
  floors,
  tableAssignments,
  tables,
  ticketTables,
  tickets,
} from "./schema";
import { whoIsAt } from "./sign-in";

/**
 * The room: floors, the tables on them, and where each one sits.
 *
 * Built here rather than bought, and the reasoning is in the schema beside the
 * tables. The short version: the services that draw seating for theatres and
 * stadiums sell numbered seats to the public at scale, which is a different
 * product from a server tapping one of twenty tables — and a till that has to
 * keep selling through an outage cannot fetch its own floor plan over the
 * network.
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Where a floor's background picture lives on this instance. */
const plansDir = () =>
  join(resolve(process.env.SENTRELLO_DATA_DIR ?? "/data"), "pos-plans");

/**
 * A business has at least one floor, made on demand.
 *
 * Same shape as the order types, and for the same reason: an instance that had
 * this module before floors existed never runs an installer again, and a till
 * whose only floor was deleted by hand would otherwise have nowhere to put a
 * table. Seeded only when there are none at all, so a business that renamed
 * "Main" to "Garden" keeps its name.
 */
export async function ensureFloors(organizationId: string): Promise<Floor[]> {
  const existing = await db
    .select()
    .from(floors)
    .where(eq(floors.organizationId, organizationId))
    .orderBy(asc(floors.position));
  if (existing.length > 0) return existing;

  await db
    .insert(floors)
    .values({ organizationId, name: "Main", position: 0 })
    .onConflictDoNothing();
  return db
    .select()
    .from(floors)
    .where(eq(floors.organizationId, organizationId))
    .orderBy(asc(floors.position));
}

/**
 * Put a sale on these tables, all of them at once.
 *
 * Shared by the route that moves a bill and by opening one: a way of selling
 * that asks which table hands the answer over with the new ticket, so a sale
 * rung through an outage arrives already seated rather than as two requests
 * somebody has to land in order.
 */
export async function seat(
  organizationId: string,
  ticket: typeof tickets.$inferSelect,
  tableIds: string[],
): Promise<{ tableIds: string[] } | { error: string; status: 404 }> {
  const wanted = [...new Set(tableIds)];

  // Every one checked before anything is written, for the same reason the
  // bulk move of tables checks: a list of ids is where somebody else's row
  // gets touched by sending a different id.
  // A uuid column asked about a word answers with a database error, not a no.
  if (wanted.some((id) => typeof id !== "string" || !UUID.test(id))) {
    return { error: "one of those is not a table here", status: 404 };
  }
  if (wanted.length > 0) {
    const mine = await db
      .select({ id: tables.id })
      .from(tables)
      .where(
        and(
          eq(tables.organizationId, organizationId),
          inArray(tables.id, wanted),
          // A table taken off the floor is not one to seat anybody at; the
          // waiting list already asked this, and seating did not.
          eq(tables.active, true),
        ),
      );
    if (mine.length !== wanted.length) {
      return { error: "one of those is not a table here", status: 404 };
    }
  }

  /*
   * Whoever looks after the table it was put on, if anybody does.
   *
   * This is the point of a section: seating a party on table six makes the
   * bill the server of table six's without anybody choosing from a list. A
   * till that asked on every sale is a till people work around, and the
   * answer they pick in a hurry is whoever is at the top.
   *
   * Only when the table has an owner and only when the first table is
   * chosen — moving a bill across the room later does not take it off the
   * person already serving it, because they are the one who has been looking
   * after that party all evening.
   */
  const [seated] = await db
    .select({ tableId: ticketTables.tableId })
    .from(ticketTables)
    .where(eq(ticketTables.ticketId, ticket.id))
    .limit(1);
  const [owner] =
    wanted.length && !seated
      ? await db
          .select({ userId: tableAssignments.userId })
          .from(tableAssignments)
          .where(
            and(
              eq(tableAssignments.organizationId, organizationId),
              eq(tableAssignments.tableId, wanted[0] ?? ""),
            ),
          )
          .limit(1)
      : [];

  await db.transaction(async (tx) => {
    await tx.delete(ticketTables).where(eq(ticketTables.ticketId, ticket.id));
    if (wanted.length > 0) {
      await tx
        .insert(ticketTables)
        .values(wanted.map((tableId) => ({ ticketId: ticket.id, tableId })));
    }
    /*
     * The table's server wins over the till's own account, and loses to a
     * person who has signed in.
     *
     * Three arrangements have to coexist. On a till one person uses and signs
     * into themselves, the session *is* the server and seating a party must
     * not reassign their bill. On a shared till where somebody tapped a code,
     * that person is serving and the same holds. But on a shared till with
     * nobody signed in, the ticket carries whichever account the device
     * holds — and that is not a server, it is a fallback, so the table's own
     * server is the better answer.
     */
    const signedIn = await whoIsAt(organizationId, ticket.terminalId);
    if (owner && !signedIn && owner.userId !== ticket.serverId) {
      await tx
        .update(tickets)
        .set({ serverId: owner.userId })
        .where(eq(tickets.id, ticket.id));
    }
  });

  return { tableIds: wanted };
}

/**
 * Where a new table goes when nobody said: the next open slot on a grid.
 *
 * Every table made without a position landed at the top-left corner, on top of
 * the last one, so a room set up through the API was one stack of tables that
 * had to be pulled apart by hand before the plan meant anything. Slots run
 * left to right, then down, a default table's width apart with a gap; a slot is
 * open when no table on the floor overlaps it. A full grid falls back to the
 * first slot — somebody with a hundred tables on one floor is arranging them.
 */
export function freeSpot(
  taken: { x: number; y: number; width: number; height: number }[],
): { x: number; y: number } {
  const SIZE = 800;
  const STEP = 1_000;
  for (let row = 0; row < 10; row++) {
    for (let col = 0; col < 10; col++) {
      const x = col * STEP + 100;
      const y = row * STEP + 100;
      const clear = taken.every(
        (t) =>
          t.x >= x + SIZE ||
          t.x + t.width <= x ||
          t.y >= y + SIZE ||
          t.y + t.height <= y,
      );
      if (clear) return { x, y };
    }
  }
  return { x: 100, y: 100 };
}

export function registerFloors(
  ctx: ModuleContext,
  moduleOnly: ModuleOnly,
): void {
  /**
   * The room as a till needs to draw it: every floor, with its tables.
   *
   * `pos:read`, because this is what a counter shift looks at to find a sale.
   * Which tables are *occupied* is deliberately not here — that is a question
   * about open tickets, and answering it from a column would be keeping a
   * second copy of a fact the tickets already hold.
   */
  ctx.app.get(
    "/api/pos/floors",
    moduleOnly,
    requireSession(),
    requirePermission({ pos: ["read"] }),
    async (c) => {
      const organizationId = activeOrganizationId(c.get("session"));
      if (!organizationId) return c.json({ error: "no organization" }, 400);

      const plan = await ensureFloors(organizationId);
      const seats = await db
        .select()
        .from(tables)
        .where(eq(tables.organizationId, organizationId))
        .orderBy(asc(tables.name));

      /*
       * Who is sitting there, worked out rather than looked up.
       *
       * This is the occupied state, and it is a join rather than a column on
       * purpose — see the note on the tables themselves. One query for every
       * open ticket that is seated anywhere, which is at most the number of
       * tables in the room: a till drawing a floor plan should not make one
       * request per table.
       */
      const seated = await db
        .select({
          tableId: ticketTables.tableId,
          ticketId: tickets.id,
          number: tickets.number,
          label: tickets.label,
          guests: tickets.guests,
          openedAt: tickets.openedAt,
          /*
           * Whose table it is, so the room can say.
           *
           * A shift ends while its tables are still eating, and the sale stays
           * attached to whoever opened it — which decides who the next tip
           * goes to. A server walking the floor needs to see that it is still
           * somebody else's before they take it.
           */
          serverId: tickets.serverId,
        })
        .from(ticketTables)
        .innerJoin(tickets, eq(tickets.id, ticketTables.ticketId))
        .where(
          and(
            eq(tickets.organizationId, organizationId),
            // A tab that has paid and is still sitting there is still sitting
            // there: the table is not free until somebody ends the sale.
            or(eq(tickets.status, "open"), eq(tickets.awaitingClose, true)),
          ),
        );
      /*
       * And their names, because a uuid is not a person.
       *
       * One query over the handful of people with a table open, rather than a
       * join on every row: the same shape the pass uses, and for the same
       * reason — a name is the one thing on this read that somebody may
       * legitimately correct, so it is resolved rather than copied.
       */
      const people = [
        ...new Set(
          seated.flatMap((row) => (row.serverId ? [row.serverId] : [])),
        ),
      ];
      const named = people.length
        ? await db
            .select({ id: schema.user.id, name: schema.user.name })
            .from(schema.user)
            .where(inArray(schema.user.id, people))
        : [];

      const byTable = new Map(
        seated.map((row) => [
          row.tableId,
          {
            ...row,
            serverName: named.find((p) => p.id === row.serverId)?.name ?? null,
            /*
             * Whether it is the asker's own, answered here.
             *
             * The screen needs it to decide whether to offer "take this table",
             * and the session is here rather than there — a client that worked
             * out who it was would be a second answer to a question this side
             * already holds.
             */
            yours: row.serverId === c.get("session").user.id,
          },
        ]),
      );

      return c.json({
        floors: plan.map((floor) => ({
          ...floor,
          tables: seats
            .filter((table) => table.floorId === floor.id)
            .map((table) => ({
              ...table,
              // Null is free. A till reads this and nothing else to colour a
              // table in, so there is one answer rather than two that can
              // disagree.
              sale: byTable.get(table.id) ?? null,
            })),
        })),
      });
    },
  );

  ctx.app.post(
    "/api/pos/floors",
    moduleOnly,
    requireSession(),
    requirePermission({ pos: ["manage"] }),
    async (c) => {
      const organizationId = activeOrganizationId(c.get("session"));
      if (!organizationId) return c.json({ error: "no organization" }, 400);
      const body = (await c.req.json().catch(() => ({}))) as {
        name?: string;
        position?: number;
      };
      const name = asText(body.name, "name").trim();
      if (!name) return c.json({ error: "it needs a name" }, 400);

      await ensureFloors(organizationId);
      const [made] = await db
        .insert(floors)
        .values({
          organizationId,
          name,
          position:
            // Refused when unreadable, not sent to the end of the row.
            asWholeNumber(body.position, "position", 99),
        })
        .onConflictDoNothing()
        .returning();
      if (!made) return c.json({ error: "there is one with that name" }, 409);
      return c.json({ floor: made }, 201);
    },
  );

  ctx.app.patch(
    "/api/pos/floors/:id",
    moduleOnly,
    requireSession(),
    requirePermission({ pos: ["manage"] }),
    async (c) => {
      const organizationId = activeOrganizationId(c.get("session"));
      if (!organizationId) return c.json({ error: "no organization" }, 400);
      const patch: Record<string, unknown> = {};
      const body = (await c.req.json().catch(() => ({}))) as {
        name?: string;
        position?: number;
        active?: boolean;
      };
      const name = asTextOrNothing(body.name, "name")?.trim();
      // Blank beside another change was skipped with a 200; refused as it is
      // when sent alone.
      if (body.name !== undefined && !name) {
        throw new RequestFieldError("name", "name cannot be empty");
      }
      if (name) patch.name = name;
      const position = asNumberOrNothing(body.position, "position");
      if (position !== null) patch.position = Math.trunc(position);
      if (body.active !== undefined)
        patch.active = asFlag(body.active, "active");
      if (Object.keys(patch).length === 0) {
        return c.json({ error: "nothing to change" }, 400);
      }

      const [saved] = await db
        .update(floors)
        .set(patch)
        .where(
          and(
            eq(floors.organizationId, organizationId),
            eq(floors.id, c.req.param("id")),
          ),
        )
        .returning();
      if (!saved) return c.json({ error: "no such floor" }, 404);
      return c.json({ floor: saved });
    },
  );

  /**
   * The picture of the real floor, under the tables.
   *
   * Decoded and re-encoded rather than stored as sent, which is what the
   * Shop's product photographs already do: nothing survives being turned into
   * pixels and back, so a file that is secretly something else stops being it.
   * The name is generated here — nothing a caller sends decides where a file
   * lands.
   */
  ctx.app.post(
    "/api/pos/floors/:id/background",
    moduleOnly,
    requireSession(),
    requirePermission({ pos: ["manage"] }),
    // Refused while it arrives, at the picture rule's own cap.
    uploadBodyLimit(PRODUCT_IMAGE_RULES.maxBytes),
    async (c) => {
      const organizationId = activeOrganizationId(c.get("session"));
      if (!organizationId) return c.json({ error: "no organization" }, 400);
      const id = c.req.param("id");

      const [floor] = await db
        .select()
        .from(floors)
        .where(
          and(eq(floors.organizationId, organizationId), eq(floors.id, id)),
        )
        .limit(1);
      if (!floor) return c.json({ error: "no such floor" }, 404);

      const form = await c.req.formData().catch(() => null);
      const file = form?.get("image");
      if (!(file instanceof File)) {
        return c.json({ error: "no image was sent" }, 400);
      }

      let processed: Awaited<ReturnType<typeof processImage>>;
      try {
        processed = await processImage(
          new Uint8Array(await file.arrayBuffer()),
          PRODUCT_IMAGE_RULES,
        );
      } catch (err) {
        if (err instanceof RangeError)
          return c.json({ error: err.message }, 400);
        throw err;
      }

      const name = `${crypto.randomUUID()}.webp`;
      await mkdir(plansDir(), { recursive: true });
      await writeFile(join(plansDir(), name), processed.bytes);

      const [saved] = await db
        .update(floors)
        .set({
          backgroundPath: name,
          backgroundWidth: processed.width,
          backgroundHeight: processed.height,
        })
        .where(eq(floors.id, floor.id))
        .returning();
      return c.json({ floor: saved });
    },
  );

  /**
   * The picture of a floor, for the plan to be drawn on.
   *
   * Behind a session and a permission, unlike the Shop's product photographs
   * — those are an `<img src>` on somebody else's storefront and have to be
   * public. This is the inside of a business's premises, which is nobody's
   * business but theirs, and the only thing that ever asks for it is a till
   * somebody is already signed in to.
   */
  ctx.app.get(
    "/api/pos/floors/:id/background",
    moduleOnly,
    requireSession(),
    requirePermission({ pos: ["read"] }),
    async (c) => {
      const organizationId = activeOrganizationId(c.get("session"));
      if (!organizationId) return c.notFound();

      const [floor] = await db
        .select()
        .from(floors)
        .where(
          and(
            eq(floors.organizationId, organizationId),
            eq(floors.id, c.req.param("id")),
          ),
        )
        .limit(1);
      if (!floor?.backgroundPath) return c.notFound();

      const file = Bun.file(join(plansDir(), floor.backgroundPath));
      if (!(await file.exists())) return c.notFound();

      return new Response(file, {
        headers: {
          "content-type": "image/webp",
          // The name changes whenever the bytes do, so this caches hard — and
          // `private`, because a shared cache has no business holding the
          // layout of somebody's restaurant.
          "cache-control": "private, max-age=31536000, immutable",
          "x-content-type-options": "nosniff",
        },
      });
    },
  );

  ctx.app.post(
    "/api/pos/tables",
    moduleOnly,
    requireSession(),
    requirePermission({ pos: ["manage"] }),
    async (c) => {
      const organizationId = activeOrganizationId(c.get("session"));
      if (!organizationId) return c.json({ error: "no organization" }, 400);
      const body = (await c.req.json().catch(() => ({}))) as {
        name?: string;
        floorId?: string;
        seats?: number;
        x?: number;
        y?: number;
      };
      const name = asText(body.name, "name").trim();
      if (!name) return c.json({ error: "it needs a name" }, 400);
      const onPlan = (value: unknown, field: string) => {
        const n = asWholeNumberOrNothing(value, field);
        return n === null ? null : Math.min(10_000, Math.max(0, n));
      };
      const x = onPlan(body.x, "x");
      const y = onPlan(body.y, "y");

      const plan = await ensureFloors(organizationId);
      const floor = plan.find((row) => row.id === body.floorId) ?? plan[0];
      if (!floor) return c.json({ error: "there is nowhere to put it" }, 409);

      const spot =
        x !== null && y !== null
          ? { x, y }
          : freeSpot(
              await db
                .select({
                  x: tables.x,
                  y: tables.y,
                  width: tables.width,
                  height: tables.height,
                })
                .from(tables)
                .where(
                  and(
                    eq(tables.organizationId, organizationId),
                    eq(tables.floorId, floor.id),
                  ),
                ),
            );

      const [made] = await db
        .insert(tables)
        .values({
          organizationId,
          floorId: floor.id,
          name,
          seats:
            body.seats === undefined ||
            body.seats === null ||
            (body.seats as unknown) === ""
              ? null
              : Math.max(1, asWholeNumber(body.seats, "seats")),
          x: x ?? spot.x,
          y: y ?? spot.y,
        })
        .onConflictDoNothing()
        .returning();
      if (!made) {
        return c.json({ error: "there is already a table called that" }, 409);
      }
      return c.json({ table: made }, 201);
    },
  );

  /**
   * Where the tables sit, saved in one go.
   *
   * Dragging twenty tables around a plan is twenty requests if each one saves
   * itself, and a save that fires per pixel is a save that fights the drag.
   * The editor sends the arrangement when somebody stops moving things.
   */
  ctx.app.put(
    "/api/pos/tables/positions",
    moduleOnly,
    requireSession(),
    requirePermission({ pos: ["manage"] }),
    async (c) => {
      const organizationId = activeOrganizationId(c.get("session"));
      if (!organizationId) return c.json({ error: "no organization" }, 400);
      const body = (await c.req.json().catch(() => ({}))) as {
        tables?: {
          id: string;
          floorId?: string;
          x?: number;
          y?: number;
          width?: number;
          height?: number;
          rotation?: number;
          shape?: string;
        }[];
      };
      const sent = Array.isArray(body.tables) ? body.tables : [];
      if (sent.length === 0) return c.json({ error: "nothing to move" }, 400);

      /*
       * Every position read before anything is written, each refused by name
       * when it is the wrong type. `Number.isInteger("120")` is false, so a
       * position sent as text put the table at the corner of the plan, and an
       * unknown shape was quietly the old one; both answered 200.
       */
      /*
       * What a row leaves out stays where it is. A table sent with only its
       * x was put at the top of the plan, 800 square and unrotated — the
       * create's defaults, not the table's — and the 200 said it had moved.
       */
      const moved = sent.map((row, i) => {
        const at = `tables[${i}]`;
        /** Ten thousandths of the plan, clamped so nothing lands off it. */
        const place = (value: unknown, name: string) => {
          const n = asWholeNumberOrNothing(value, `${at}.${name}`);
          return n === null ? undefined : Math.min(10_000, Math.max(0, n));
        };
        const rotation = asWholeNumberOrNothing(row.rotation, `${at}.rotation`);
        return {
          id: asIdOrNothing(row.id, `${at}.id`) ?? "",
          floorId: asIdOrNothing(row.floorId, `${at}.floorId`),
          x: place(row.x, "x"),
          y: place(row.y, "y"),
          width: place(row.width, "width"),
          height: place(row.height, "height"),
          rotation:
            rotation === null ? undefined : ((rotation % 360) + 360) % 360,
          shape:
            row.shape === undefined || row.shape === null
              ? null
              : asChoice(row.shape, `${at}.shape`, ["circle", "rect"]),
        };
      });

      /*
       * Every table checked against this business before anything is written.
       * A list of ids is the easiest place in a module to move somebody else's
       * row by sending a different id, and a loop that filters as it goes
       * would move the ones that passed before refusing the one that did not.
       */
      const mine = await db
        .select({ id: tables.id })
        .from(tables)
        .where(
          and(
            eq(tables.organizationId, organizationId),
            inArray(
              tables.id,
              moved.map((row) => row.id),
            ),
          ),
        );
      if (mine.length !== moved.length) {
        return c.json({ error: "one of those is not this business's" }, 404);
      }
      // And so is every floor a table is moved onto: another business's
      // floor takes the table off our plan and onto a room we cannot see.
      await ownedIds(
        floors,
        organizationId,
        moved.flatMap((row) => (row.floorId ? [row.floorId] : [])),
        "floorId",
      );

      await db.transaction(async (tx) => {
        for (const row of moved) {
          await tx
            .update(tables)
            .set({
              ...(row.floorId ? { floorId: row.floorId } : {}),
              ...(row.x !== undefined ? { x: row.x } : {}),
              ...(row.y !== undefined ? { y: row.y } : {}),
              ...(row.width !== undefined ? { width: row.width } : {}),
              ...(row.height !== undefined ? { height: row.height } : {}),
              ...(row.rotation !== undefined ? { rotation: row.rotation } : {}),
              ...(row.shape ? { shape: row.shape } : {}),
            })
            .where(eq(tables.id, row.id));
        }
      });

      return c.json({ moved: moved.length });
    },
  );

  /**
   * Which tables a sale is sitting on.
   *
   * A list, which is the whole reason the link is its own table: a party of
   * twelve across three four-tops is one bill on three tables, and the single
   * column this replaced could not say that at all. Sent whole rather than one
   * table at a time, so moving a party from two tables to one is one request
   * and one state rather than an add and a remove somebody can land halfway
   * through.
   *
   * `pos:sell`, not `pos:manage` — seating a party is the counter's job. Who
   * may draw the room is a different question, and a different permission.
   */
  ctx.app.put(
    "/api/pos/tickets/:id/tables",
    moduleOnly,
    requireSession(),
    requirePermission({ pos: ["sell"] }),
    async (c) => {
      const organizationId = activeOrganizationId(c.get("session"));
      if (!organizationId) return c.json({ error: "no organization" }, 400);
      const ticketId = c.req.param("id");

      const [ticket] = await db
        .select()
        .from(tickets)
        .where(
          and(
            eq(tickets.organizationId, organizationId),
            eq(tickets.id, ticketId),
          ),
        )
        .limit(1);
      if (!ticket) return c.json({ error: "no such ticket" }, 404);
      if (ticket.status !== "open") {
        return c.json({ error: "that sale is already closed" }, 409);
      }

      const body = (await c.req.json().catch(() => ({}))) as {
        tableIds?: string[];
      };
      // The whole set, so it has to be sent. Left out, it read as no tables:
      // the party unseated and a 200. An empty list still unseats them.
      if (!Array.isArray(body.tableIds)) {
        throw new RequestFieldError(
          "tableIds",
          "tableIds is every table the sale is on — send [] to unseat it",
        );
      }
      const seated = await seat(organizationId, ticket, body.tableIds);
      if ("error" in seated) return c.json({ error: seated.error }, 404);
      return c.json({ tableIds: seated.tableIds });
    },
  );

  ctx.app.patch(
    "/api/pos/tables/:id",
    moduleOnly,
    requireSession(),
    requirePermission({ pos: ["manage"] }),
    async (c) => {
      const organizationId = activeOrganizationId(c.get("session"));
      if (!organizationId) return c.json({ error: "no organization" }, 400);
      const body = (await c.req.json().catch(() => ({}))) as {
        name?: string;
        seats?: number | null;
        active?: boolean;
      };
      const patch: Record<string, unknown> = {};
      const name = asTextOrNothing(body.name, "name")?.trim();
      // Blank beside another change was skipped with a 200; refused as it is
      // when sent alone.
      if (body.name !== undefined && !name) {
        throw new RequestFieldError("name", "name cannot be empty");
      }
      if (name) patch.name = name;
      const seats = asWholeNumberOrNothing(body.seats, "seats");
      if (body.seats === null) patch.seats = null;
      else if (seats !== null) patch.seats = Math.max(1, seats);
      if (body.active !== undefined)
        patch.active = asFlag(body.active, "active");
      if (Object.keys(patch).length === 0) {
        return c.json({ error: "nothing to change" }, 400);
      }

      const [saved] = await db
        .update(tables)
        .set(patch)
        .where(
          and(
            eq(tables.organizationId, organizationId),
            eq(tables.id, c.req.param("id")),
          ),
        )
        .returning();
      if (!saved) return c.json({ error: "no such table" }, 404);
      return c.json({ table: saved });
    },
  );
}

/**
 * Who is looking after which tables.
 *
 * A section, in the restaurant sense: a server is given a handful of tables for a
 * shift, and a bill opened on one of them is theirs without anybody choosing from
 * a list. A till that has to ask "who are you?" on every sale is a till somebody
 * works around.
 *
 * Assignments are the state of the room now, not a history of it. What happened
 * is on the tickets, each carrying the server who rang it.
 */
export function registerSections(ctx: ModuleContext, moduleOnly: ModuleOnly) {
  /** The room, with whoever is on each table. */
  ctx.app.get(
    "/api/pos/sections",
    moduleOnly,
    requireSession(),
    requirePermission({ pos: ["read"] }),
    async (c) => {
      const organizationId = activeOrganizationId(c.get("session"));
      if (!organizationId) return c.json({ error: "no organization" }, 400);

      const rows = await db
        .select({
          tableId: tableAssignments.tableId,
          userId: tableAssignments.userId,
          name: schema.user.name,
        })
        .from(tableAssignments)
        .leftJoin(schema.user, eq(schema.user.id, tableAssignments.userId))
        .where(eq(tableAssignments.organizationId, organizationId));

      return c.json({ sections: rows });
    },
  );

  /**
   * Give a server their tables, as a whole set.
   *
   * The list replaces the list, the same shape as putting a bill on tables —
   * sending a set is how a floor manager thinks about a section, and a row at a
   * time means a screen that has to reconcile and two people silently merging
   * their answers.
   *
   * A table can only be one person's: assigning it moves it, which is what
   * covering somebody's section actually is.
   */
  ctx.app.put(
    "/api/pos/sections/:userId",
    moduleOnly,
    requireSession(),
    requirePermission({ pos: ["manage"] }),
    async (c) => {
      const organizationId = activeOrganizationId(c.get("session"));
      if (!organizationId) return c.json({ error: "no organization" }, 400);
      const userId = c.req.param("userId") ?? "";

      const [member] = await db
        .select({ userId: schema.member.userId })
        .from(schema.member)
        .where(
          and(
            eq(schema.member.organizationId, organizationId),
            eq(schema.member.userId, userId),
          ),
        )
        .limit(1);
      if (!member) return c.json({ error: "not found" }, 404);

      const body = (await c.req.json().catch(() => ({}))) as Record<
        string,
        unknown
      >;
      const wanted = Array.isArray(body.tableIds)
        ? body.tableIds.map(String)
        : null;
      if (!wanted) return c.json({ error: "send a list of tables" }, 400);

      /*
       * This business's own tables, checked rather than trusted.
       *
       * The ids arrive from a screen, and without this a section could be hung
       * on another business's room — which would then show their tables on this
       * floor plan.
       */
      if (wanted.length > 0) {
        const mine = await db
          .select({ id: tables.id })
          .from(tables)
          .where(
            and(
              eq(tables.organizationId, organizationId),
              inArray(tables.id, wanted),
            ),
          );
        if (mine.length !== new Set(wanted).size) {
          return c.json({ error: "not found" }, 404);
        }
      }

      // Theirs, cleared first: a section is the set they have now.
      await db
        .delete(tableAssignments)
        .where(
          and(
            eq(tableAssignments.organizationId, organizationId),
            eq(tableAssignments.userId, userId),
          ),
        );

      for (const tableId of new Set(wanted)) {
        // Assigning a table moves it, because covering a section is exactly
        // that — one server per table at a time.
        await db
          .insert(tableAssignments)
          .values({ organizationId, tableId, userId })
          .onConflictDoUpdate({
            target: [tableAssignments.organizationId, tableAssignments.tableId],
            set: { userId, assignedAt: new Date() },
          });
      }

      return c.json({ ok: true, tables: new Set(wanted).size });
    },
  );
}
