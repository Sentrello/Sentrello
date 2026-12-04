/*
 * Loaded for its side effect: this module says which of its tables are
 * evidence of money and which are not, before it registers a policy that
 * sweeps one. `addRetention` refuses a table no repository has placed.
 */
import "./classification";
import {
  activeOrganizationId,
  requirePermission,
  requireSession,
} from "@sentrello/auth/hono";
import { and, asc, db, eq, gte, or, sql } from "@sentrello/db";
import {
  asFlag,
  asStoredCents,
  asTextOrNothing,
  asWholeNumber,
  asWholeNumberOrNothing,
} from "@sentrello/db/request-values";
import { asText } from "@sentrello/db/text-columns";
import { momentAt, partsIn, timezoneFor } from "@sentrello/db/timezone";
import type { ModuleContext, RouteContext } from "@sentrello/module-sdk";
import {
  defineMiddleware,
  defineModule,
  publicBodyLimit,
} from "@sentrello/module-sdk";
import { registerAdjustments } from "./adjustments";
import { rehearsing } from "./books";
import { registerClock } from "./clock";
import { registerCloudPrnt } from "./cloudprnt";
import { registerCollect } from "./collect";
import { registerDisplay } from "./display";
import { registerDrawers } from "./drawers";
import { registerFloors, registerSections, seat } from "./floors";
import type { ModuleOnly } from "./helpers";
import { registerKitchen } from "./kitchen";
import { registerMerge } from "./merge";
import { chosenModifiers, unsatisfiedGroups } from "./modifiers";
import { registerPosRetention } from "./once";
import { registerOrderTypes, resolveOrderType } from "./order-types";
import { registerPosPersonalData } from "./personal-data";
import { registerPrinters } from "./printers";
import { registerReaders } from "./readers";
import { registerReceipts } from "./receipts";
import { registerSandbox } from "./sandbox";
import { registerScan } from "./scan";
import {
  modifierGroups,
  modifiers,
  productModifierGroups,
  tickets,
} from "./schema";
import { registerServiceCharge } from "./service-charge";
import { registerShiftReport } from "./shift-report";
import { shop } from "./shop-api";
import { registerSignIn, whoIsAt } from "./sign-in";
import { registerSplit } from "./split";
import { registerTender, registerTicketLines } from "./tickets";
import { registerTips } from "./tips";
import { registerWays } from "./ways";

/** A name a terminal minted for itself, and the only shape we will take. */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The day, as the shop's own calendar reads it: `260917`.
 *
 * Not the server's calendar and not UTC. A sale rung up at nine in the evening
 * in Denver is on a host where it is already tomorrow in London and the small
 * hours in Frankfurt, and the number shouted across the counter has to carry
 * the day the shop is having. The previous version read the host's local date
 * and the offline mint in the browser read UTC, so the two disagreed on any
 * host that was not at UTC — and the comment here claimed they matched.
 */
const stamp = (parts: { year: number; month: number; day: number }) =>
  `${String(parts.year).slice(2)}${String(parts.month).padStart(2, "0")}${String(parts.day).padStart(2, "0")}`;

/**
 * The POS.
 *
 * A plugin in the customer-facing sense — it is no use without Shop and is
 * sold as an addition to it — and a module in every technical sense, because
 * the SDK already has `requires` and a second mechanism for the same idea
 * would be a mechanism to keep in step for nothing.
 *
 * What it is *not* is a second shop. The menu is Shop's catalogue, a ticket is
 * an unpaid Shop order, and the money reaches Accounting the way a web sale
 * does. See `docs/pos-plugin.md`.
 */

function registerModifiers(ctx: ModuleContext, moduleOnly: ModuleOnly) {
  ctx.app.get(
    "/api/pos/modifier-groups",
    requireSession(),
    requirePermission({ pos: ["read"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const groups = await db
        .select()
        .from(modifierGroups)
        .where(eq(modifierGroups.organizationId, orgId))
        .orderBy(asc(modifierGroups.position), asc(modifierGroups.name));

      const choices = await db
        .select()
        .from(modifiers)
        .where(eq(modifiers.organizationId, orgId))
        .orderBy(asc(modifiers.position), asc(modifiers.name));

      /*
       * Which products each question is asked about, in the same answer.
       *
       * A till that learned this one product at a time could only sell, with
       * the connection down, the things it happened to have rung up already —
       * and a terminal opened fresh that morning could sell nothing at all. One
       * request holds the whole menu's worth of questions, so a till goes dark
       * knowing everything it needs.
       */
      const attachments = await db
        .select()
        .from(productModifierGroups)
        .where(eq(productModifierGroups.organizationId, orgId))
        .orderBy(asc(productModifierGroups.position));

      return c.json({
        groups: groups.map((group) => ({
          ...group,
          modifiers: choices.filter((m) => m.groupId === group.id),
          productIds: attachments
            .filter((a) => a.groupId === group.id)
            .map((a) => a.productId),
        })),
      });
    },
  );

  ctx.app.post(
    "/api/pos/modifier-groups",
    requireSession(),
    requirePermission({ pos: ["manage"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const body = (await c.req.json().catch(() => ({}))) as Record<
        string,
        unknown
      >;
      const name = asText(body.name, "name").trim();
      if (!name) return c.json({ error: "a group needs a name" }, 400);

      // Refused when unreadable rather than defaulted: a cap sent as a list
      // was stored as no cap, so "pick one" let the counter pick everything.
      const min = asWholeNumber(body.minChoices, "minChoices", 0);
      const max =
        body.maxChoices === undefined ||
        body.maxChoices === null ||
        body.maxChoices === ""
          ? null
          : asWholeNumber(body.maxChoices, "maxChoices");
      /*
       * Refused here rather than left to confuse somebody at the counter: a
       * group that demands two choices and permits one can never be satisfied,
       * so every ticket carrying it would be unsendable and the person holding
       * the queue would have no way to find out why.
       */
      if (max !== null && max < min) {
        return c.json(
          { error: "a group cannot require more choices than it allows" },
          400,
        );
      }
      if (min < 0 || (max !== null && max < 1)) {
        return c.json({ error: "choice counts must make sense" }, 400);
      }

      const [made] = await db
        .insert(modifierGroups)
        .values({
          organizationId: orgId,
          name,
          prompt: asText(body.prompt, "prompt").trim() || null,
          minChoices: min,
          maxChoices: max,
          position: asWholeNumber(body.position, "position", 0),
        })
        .returning();

      return c.json({ group: made }, 201);
    },
  );

  ctx.app.post(
    "/api/pos/modifier-groups/:id/modifiers",
    requireSession(),
    requirePermission({ pos: ["manage"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const groupId = c.req.param("id") ?? "";
      const [group] = await db
        .select({ id: modifierGroups.id })
        .from(modifierGroups)
        .where(
          and(
            eq(modifierGroups.id, groupId),
            eq(modifierGroups.organizationId, orgId),
          ),
        )
        .limit(1);
      if (!group) return c.json({ error: "not found" }, 404);

      const body = (await c.req.json().catch(() => ({}))) as Record<
        string,
        unknown
      >;
      const name = asText(body.name, "name").trim();
      if (!name) return c.json({ error: "a choice needs a name" }, 400);

      /*
       * A negative price is allowed on purpose — a smaller portion for fifty
       * pence less is on real menus, and refusing it makes a business build
       * two products where it wanted one option.
       */
      // Unreadable is refused: `["150"]` was an extra shot for nothing.
      const priceCents = asStoredCents(body.priceCents, "priceCents", 0);

      const [made] = await db
        .insert(modifiers)
        .values({
          organizationId: orgId,
          groupId,
          name,
          priceCents,
          multiplierPct: asWholeNumber(
            body.multiplierPct,
            "multiplierPct",
            100,
          ),
          preselected: asFlag(body.preselected, "preselected", false),
          position: asWholeNumber(body.position, "position", 0),
        })
        .returning();

      return c.json({ modifier: made }, 201);
    },
  );

  /** Which questions a product asks. */
  ctx.app.post(
    "/api/pos/products/:productId/modifier-groups",
    requireSession(),
    requirePermission({ pos: ["manage"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const body = (await c.req.json().catch(() => ({}))) as Record<
        string,
        unknown
      >;
      const groupId = asText(body.groupId, "groupId");
      const productId = c.req.param("productId") ?? "";
      // The product is Shop's, so Shop says whether it is ours; another
      // business's product and no product at all are the same "not found".
      if (
        !UUID.test(groupId) ||
        !(await shop().ownsProduct(orgId, productId))
      ) {
        return c.json({ error: "not found" }, 404);
      }

      const [group] = await db
        .select({ id: modifierGroups.id })
        .from(modifierGroups)
        .where(
          and(
            eq(modifierGroups.id, groupId),
            eq(modifierGroups.organizationId, orgId),
          ),
        )
        .limit(1);
      if (!group) return c.json({ error: "not found" }, 404);

      /*
       * A forced question with no answers would block every sale of this
       * product, and the till could only say "choose X" about a group with no
       * X to choose. Refused here, where somebody is looking at the thing they
       * just made and can still fix it.
       */
      const [{ count } = { count: 0 }] = await db
        .select({ count: sql<number>`count(*)::int` })
        .from(modifiers)
        .where(eq(modifiers.groupId, groupId));
      const [full] = await db
        .select({ minChoices: modifierGroups.minChoices })
        .from(modifierGroups)
        .where(eq(modifierGroups.id, groupId))
        .limit(1);
      if ((full?.minChoices ?? 0) > 0 && count === 0) {
        return c.json(
          {
            error:
              "add the choices to that question first, or it will block every sale of this product",
          },
          409,
        );
      }

      const [attached] = await db
        .insert(productModifierGroups)
        .values({
          organizationId: orgId,
          productId,
          groupId,
          position: asWholeNumber(body.position, "position", 0),
        })
        .onConflictDoNothing()
        .returning();

      // Already attached is the same outcome as attaching it, and a counter
      // tapping twice should not see an error about it.
      return c.json({ attached: attached ?? null }, attached ? 201 : 200);
    },
  );
}

function registerTickets(ctx: ModuleContext, moduleOnly: ModuleOnly) {
  ctx.app.get(
    "/api/pos/tickets",
    requireSession(),
    requirePermission({ pos: ["read"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const open = await db
        .select()
        .from(tickets)
        .where(
          and(
            eq(tickets.organizationId, orgId),
            // And the ones paid for and not yet ended: a delivery still out is
            // a sale somebody has to come back to.
            or(eq(tickets.status, "open"), eq(tickets.awaitingClose, true)),
          ),
        )
        .orderBy(asc(tickets.openedAt));

      /*
       * How much is on each, so a till can tell a held sale from a ticket
       * somebody opened by accident. Counted from the modifiers table is not
       * enough — a line with no choices has none — so a ticket with a basket
       * behind it is what counts as started.
       */
      return c.json({
        tickets: open.map((t) => ({
          ...t,
          lines: t.checkoutToken ? 1 : 0,
        })),
      });
    },
  );

  ctx.app.post(
    "/api/pos/tickets",
    requireSession(),
    requirePermission({ pos: ["sell"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const body = (await c.req.json().catch(() => ({}))) as Record<
        string,
        unknown
      >;

      /*
       * How this sale is served, as a row this business configured.
       *
       * It used to be a word checked against a list written here — the list
       * and the business's own idea of how it sells could not disagree,
       * because the business was never asked. Now it is asked: the screen
       * sends an id, an offline queue replaying yesterday's sale sends
       * whatever it held yesterday, and both resolve against the same table.
       *
       * Nothing sent means the default, because a counter that has only ever
       * sold one way should not have to say so on every ticket.
       */
      const orderTypeRow = await resolveOrderType(
        orgId,
        asTextOrNothing(body.orderType, "orderType") ?? undefined,
      );
      if (!orderTypeRow) {
        return c.json({ error: "that is not an order type" }, 400);
      }
      // Found by id, a type switched off is still found — rightly, for a
      // ticket that already has it. A new one is refused, the same as asking
      // for it by code.
      if (!orderTypeRow.active) {
        return c.json({ error: "that order type is switched off" }, 400);
      }
      const orderType = orderTypeRow.code;

      /*
       * The guest count, asked for only where it means something.
       *
       * A counter's answer is always one person holding a card, so a till that
       * asks is a till wasting a tap. A type that shows table selection is one
       * where somebody sat down, and how many of them did is what a per-head
       * figure and a course fire are both built on.
       */
      const guestsAsked = asWholeNumberOrNothing(body.guests, "guests");
      const guests =
        orderTypeRow.showsGuestCount && guestsAsked !== null
          ? Math.max(1, guestsAsked)
          : null;

      /*
       * The number carries the terminal that minted it.
       *
       * Two tills that cannot reach each other still have to name their sales,
       * and a globally sequential number needs something they can both reach.
       * A prefix is what makes "41" unambiguous across a busy counter and
       * unique in the database at the same time.
       */
      /*
       * The terminal may name the ticket, and this is what makes selling
       * through an outage possible at all.
       *
       * A till that cannot reach the server still opens tickets and rings
       * things onto them; when the connection comes back it sends what it did,
       * in order. Every one of those queued changes names the ticket it belongs
       * to — and it cannot name an id the server chose, because the server was
       * not there to choose one. So the terminal chooses, and the server takes
       * what it is given.
       *
       * Safe because it is a uuid the terminal generated and because a name
       * already used is answered rather than repeated: a queue sent twice opens
       * one ticket. Anything that is not a uuid is ignored rather than refused,
       * so an older terminal carries on as before.
       */
      const askedId = asTextOrNothing(body.id, "id");
      const named = askedId && UUID.test(askedId) ? askedId : null;
      if (named) {
        const [already] = await db
          .select()
          .from(tickets)
          .where(and(eq(tickets.id, named), eq(tickets.organizationId, orgId)))
          .limit(1);
        // The answer to "open this ticket" when it is already open is the
        // ticket, not a refusal. A terminal draining a queue after an outage
        // sends this first and must be able to carry on to the lines behind it.
        if (already) return c.json({ ticket: already }, 200);
      }

      const terminal = asText(body.terminalId, "terminalId", "T1").slice(0, 8);
      /*
       * Counted from this morning, and the number carries the date.
       *
       * It used to count every ticket the terminal had ever minted, so
       * "forty-one" in September was "nine hundred and six" by November — a
       * number nobody can say across a counter, for a sale somebody has to
       * collect. Resetting alone would mint the same name twice, so the day is
       * part of it, which is what the offline mint already did.
       */
      /*
       * Midnight where the shop is.
       *
       * The counter resets at the start of the shop's day, which is the only
       * boundary a shopkeeper recognises. Read off the host instead, a shop in
       * Denver on a UTC instance reset its ticket numbers at six in the evening
       * — in the middle of dinner service — and stamped the sales after it with
       * tomorrow's date.
       */
      const zone = await timezoneFor(orgId);
      const here = partsIn(new Date(), zone);
      const day = momentAt({ ...here, hours: 0, minutes: 0 }, zone);
      const [{ minted } = { minted: 0 }] = await db
        .select({ minted: sql<number>`count(*)::int` })
        .from(tickets)
        .where(
          and(
            eq(tickets.organizationId, orgId),
            eq(tickets.terminalId, terminal),
            gte(tickets.openedAt, day),
          ),
        );

      /*
       * Taken, not assumed.
       *
       * The number this counts towards is also the shape a dark terminal mints
       * for itself, off a counter of its own — so the name this arithmetic
       * arrives at can already be in use by a sale that was rung up during the
       * outage and sent a moment ago. Two tills opening a sale in the same
       * second reach the same conclusion as well.
       *
       * Both are the same defect and both have the same fix: ask for the name,
       * and if it is taken, ask for the next one. Nothing is lost by a gap in
       * counter-service ticket numbers — they are shouted across a room and
       * forgotten, which is exactly why the Z sequence is minted differently.
       */
      let made: typeof tickets.$inferSelect | undefined;
      for (let n = minted + 1; n <= minted + 50 && !made; n++) {
        [made] = await db
          .insert(tickets)
          .values({
            ...(named ? { id: named } : {}),
            organizationId: orgId,
            number: `${terminal}-${stamp(here)}-${n}`,
            terminalId: terminal,
            orderTypeId: orderTypeRow.id,
            orderType,
            guests,
            /*
             * Whoever is signed in at this till, not whoever the till is signed
             * in as.
             *
             * On a shared counter those are different people all evening: the
             * device holds one platform session for the business and the staff
             * identify themselves with a code between customers. Attributing the
             * sale to the session would put every evening's takings — and every
             * tip — against one account.
             *
             * Falls back to the session's own user, which is right for the
             * other arrangement: a till one person uses and signs into
             * themselves. Both are real, so both are supported.
             *
             * A table's own server outranks this fallback but not a signed-in
             * person — see the handler that puts a bill on tables, which checks
             * whether anybody is signed in at that terminal before claiming it.
             */
            serverId:
              (await whoIsAt(orgId, terminal)) ?? c.get("session").user.id,
            /*
             * Whether this bill is a rehearsal, settled here and not asked
             * again. Everything the ticket goes on to do reads this column —
             * see `postingAllowed`.
             */
            sandbox: await rehearsing(orgId),
          })
          .onConflictDoNothing()
          .returning();
      }
      if (!made) {
        return c.json({ error: "could not name this sale — try again" }, 409);
      }

      /*
       * Seated as it is opened, where the way of selling asks which table.
       *
       * One request rather than two, so a sale rung through an outage arrives
       * on its table instead of depending on a second queued call landing
       * after the first. A table that is not this business's undoes the
       * ticket rather than leaving an unseated one behind it.
       */
      if (Array.isArray(body.tableIds) && body.tableIds.length > 0) {
        const seated = await seat(
          orgId,
          made,
          body.tableIds.map((id) => asText(id, "tableIds")),
        );
        if ("error" in seated) {
          await db.delete(tickets).where(eq(tickets.id, made.id));
          return c.json({ error: seated.error }, seated.status);
        }
      }

      return c.json({ ticket: made }, 201);
    },
  );
}

export default defineModule({
  id: "pos",
  tier: "module",
  /*
   * Useless without Shop, and the loader enforces it: the menu, the prices and
   * the order a sale becomes all live there. A till on an instance with no
   * shop would be a screen with nothing to sell.
   */
  requires: ["shop"],
  /*
   * Bought on its own, and it needs the Shop underneath it.
   *
   * It was free with Shop for a while, on the reasoning that a shop with a
   * counter is one shop. What that reasoning left out is that a till is not a
   * feature of a catalogue — it is a drawer, a card machine, an offline queue
   * that keeps selling when the line is down, and a shift that counts out to
   * the penny at the end of the day. That is its own product, and it took its
   * own months.
   *
   * Half the price of a module, because it is not one: it does one job rather
   * than a subject, and it is useless without something already paid for.
   *
   * `requires` rather than `includedWith`: the entitlement is its own, and the
   * loader will not start it without the Shop it talks to.
   */
  /*
   * Where the built screens are. The host serves this file at
   * `/modules/pos/ui.js` — without it the module loads, registers its nav
   * entries, and every one of them opens nothing.
   */
  ui: `${import.meta.dir}/../ui/index.js`,
  migrations: {
    dir: `${import.meta.dir}/../drizzle`,
    table: "__drizzle_migrations_mod_pos",
  },
  register(ctx) {
    // What names a CRM contact, so a merge moves it and a delete asks.
    ctx.registerContactLink?.({
      id: "tickets",
      table: tickets,
      contact: tickets.contactId,
      organization: tickets.organizationId,
      one: "till bill",
      onDelete: "block",
    });
    /*
     * How much a stranger may post, on every public door this module opens.
     *
     * The server's own ceiling is sized for the one feature that legitimately
     * wants half a gigabyte — reading an archive back in, behind a session and a
     * permission. Everything here is a form: a few hundred bytes, from a caller
     * with no account. Counted off the stream rather than taken from
     * `content-length`, which is a claim by the sender.
     */
    for (const doors of ["/api/pos/cloudprnt/*"]) {
      ctx.app.use(doors, publicBodyLimit());
    }

    /**
     * Checked per request as well as at load.
     *
     * The loader already refuses this bundle on an unentitled instance — that
     * is the first layer. This is the second: a licence can lapse while the
     * process is running, and the moment it does these endpoints should stop
     * existing rather than answer until the next restart. 404 rather than
     * 403, so an unlicensed instance looks the same as one that never had
     * the bundle.
     *
     * The predicate is the loader's own: the module's id. `requires:
     * ["shop"]` is a load-order fact, not a licence, and `includedWith` is
     * deliberately not how this bundle is sold — if that ever changes, this
     * check changes with it, or a paying customer's till vanishes while
     * their licence stands.
     */
    const moduleOnly = defineMiddleware(async (c, next) => {
      if (!ctx.entitled({ module: "pos" })) return c.notFound();
      await next();
    });

    registerPosRetention(ctx);
    registerPosPersonalData(ctx);

    ctx.registerPermission("pos:read");
    ctx.registerPermission("pos:sell");
    ctx.registerPermission("pos:void");
    ctx.registerPermission("pos:refund");
    ctx.registerPermission("pos:supervise");
    ctx.registerPermission("pos:manage");

    /*
     * Under Shop rather than beside it.
     *
     * A plugin is not a second product. The POS sells Shop's catalogue, at
     * Shop's prices, into Shop's orders — so a business looking for it looks
     * where the shop is, and a rail icon of its own would suggest a separate
     * thing to keep in step.
     *
     * `parent` crosses the module boundary on purpose: the sidebar groups the
     * rail by module but nests the panel by parent, so this lands inside
     * Shop's pages while everything else about it — whether it is switched on,
     * what it may do — stays this module's own.
     *
     * **Under a heading of its own, after Shop's orders.** These three had no
     * section, and a page with no section leads the panel — deliberately, so
     * that a page nobody has filed is visible rather than lost. The effect
     * here was that opening the Shop on an instance with the till installed
     * drew POS, POS questions and POS shifts *above* the Shop's own
     * dashboard: a plugin at the top of the product it plugs into. The
     * numbers said the same thing, 18.5 against Shop's 26.
     *
     * The labels drop the prefix because the heading carries it. "Point of
     * sale" over "POS" would be the same word twice, which is the smell
     * this arrangement is meant to remove.
     */
    ctx.registerNav({
      id: "pos",
      label: "Till",
      icon: "till",
      // Between Shop's Orders (26.08) and its Setup (26.09).
      order: 26.081,
      section: "Point of sale",
      group: "Money",
      parent: "shop",
      requires: { pos: ["read"] },
    });

    /**
     * The shift reports, which are a manager's and not a counter's.
     *
     * Separate from the till on purpose: the person counting a drawer must not
     * be able to see what the till expects before they count it, and a screen
     * they can reach is a screen they can read. `pos:manage` is the permission
     * whose subject is the drawer.
     */
    ctx.registerNav({
      id: "pos-shifts",
      label: "Shifts",
      icon: "receipt",
      order: 26.083,
      section: "Point of sale",
      group: "Money",
      parent: "shop",
      requires: { pos: ["manage"] },
    });

    /**
     * How this business serves a sale — the ways it sells, and when the till
     * asks which one. A manager's screen: adding kerbside pickup is now a
     * setting, and a setting anybody on a counter shift could change is a
     * setting that changes mid-queue.
     */
    /**
     * The room, as a server uses it all day: tap a table, find the sale.
     *
     * `pos:read` — this is how a counter shift finds its way around, and the
     * permission that governs seeing the till governs seeing where the tables
     * are. Drawing the room is a different screen and a different permission.
     */
    ctx.registerNav({
      id: "pos-room",
      label: "Room",
      icon: "list",
      order: 26.079,
      section: "Point of sale",
      group: "Money",
      parent: "shop",
      requires: { pos: ["read"] },
    });

    /** Drawing it. A manager's job, and not one to do mid-service. */
    ctx.registerNav({
      id: "pos-room-editor",
      label: "Floor plan",
      icon: "list",
      order: 26.085,
      section: "Point of sale",
      group: "Money",
      parent: "shop",
      requires: { pos: ["manage"] },
    });

    /**
     * The pass, as a kitchen uses it: what has been sent, in the order it was
     * sent, and two buttons.
     *
     * `pos:read` rather than a permission of its own. A chef holds the role
     * that can see the till and nothing else — they are not selling and not
     * counting a drawer — and inventing `pos:kitchen` would mean every existing
     * instance granting one more thing before its kitchen screen worked.
     */
    ctx.registerNav({
      id: "pos-pass",
      label: "Pass",
      icon: "list",
      order: 26.0785,
      section: "Point of sale",
      group: "Money",
      parent: "shop",
      requires: { pos: ["read"] },
    });

    ctx.registerNav({
      id: "pos-serving",
      label: "Serving",
      icon: "list",
      order: 26.084,
      section: "Point of sale",
      group: "Money",
      parent: "shop",
      requires: { pos: ["manage"] },
    });

    ctx.registerNav({
      id: "pos-staff-codes",
      label: "Who is serving",
      icon: "users",
      /*
       * Beside the shifts it opens, because that is the same subject: this
       * screen hands out the codes and that one reads what was worked.
       */
      order: 26.085,
      section: "Point of sale",
      group: "Money",
      parent: "shop",
      requires: { pos: ["manage"] },
    });

    ctx.registerNav({
      id: "pos-sandbox",
      label: "Rehearsal mode",
      icon: "sliders",
      /*
       * Last of the till's own screens, with the rest of the setting-up. It is
       * read twice — once on the day somebody starts practising and once on the
       * day they stop — and a switch that lived beside the sell button is a
       * switch somebody presses by accident.
       */
      order: 26.087,
      section: "Point of sale",
      group: "Money",
      parent: "shop",
      requires: { pos: ["manage"] },
    });

    ctx.registerNav({
      id: "pos-gratuity",
      label: "Tips & charges",
      icon: "wallet",
      /*
       * After the menu and before the floor, because it is an owner's money
       * policy rather than a counter's tool — and it is the screen somebody
       * looks for once, on the day they decide whether they take tips at all.
       */
      order: 26.083,
      section: "Point of sale",
      group: "Money",
      parent: "shop",
      requires: { pos: ["manage"] },
    });

    ctx.registerNav({
      id: "pos-choices",
      label: "Questions",
      icon: "list",
      order: 26.082,
      section: "Point of sale",
      group: "Money",
      // Also under Shop: the POS is no longer a rail entry of its own, so a
      // child of `pos` would hang off a parent nothing draws.
      parent: "shop",
      // Setting the menu up is a manager's job, not a counter shift's.
      requires: { pos: ["manage"] },
    });

    registerClock(ctx, moduleOnly);
    registerKitchen(ctx, moduleOnly);
    registerOrderTypes(ctx, moduleOnly);
    registerPrinters(ctx, moduleOnly);
    registerCloudPrnt(ctx, moduleOnly);
    registerReaders(ctx, moduleOnly);
    registerCollect(ctx, moduleOnly);
    registerFloors(ctx, moduleOnly);
    registerScan(ctx, moduleOnly);
    registerSplit(ctx, moduleOnly);
    registerTips(ctx, moduleOnly);
    registerWays(ctx, moduleOnly);
    registerServiceCharge(ctx, moduleOnly);
    registerSignIn(ctx, moduleOnly);
    registerSections(ctx, moduleOnly);
    registerShiftReport(ctx, moduleOnly);
    registerSandbox(ctx, moduleOnly);
    registerMerge(ctx, moduleOnly);
    registerDisplay(ctx, moduleOnly);
    registerModifiers(ctx, moduleOnly);
    registerModifierEdits(ctx, moduleOnly);
    registerTickets(ctx, moduleOnly);
    registerTicketLines(ctx, moduleOnly);
    registerTender(ctx, moduleOnly);
    registerAdjustments(ctx, moduleOnly);
    registerReceipts(ctx, moduleOnly);
    registerDrawers(ctx, moduleOnly);
  },
});

export { chosenModifiers, unsatisfiedGroups };

/**
 * Changing and removing what the till asks.
 *
 * Missing from the first cut, and the first person to use the screen hit it
 * within a minute: a question typed wrongly could be made and never unmade. A
 * screen that only creates is a screen that fills up with mistakes.
 */
export function registerModifierEdits(
  ctx: ModuleContext,
  moduleOnly: ModuleOnly,
) {
  ctx.app.patch(
    "/api/pos/modifier-groups/:id",
    requireSession(),
    requirePermission({ pos: ["manage"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const body = (await c.req.json().catch(() => ({}))) as Record<
        string,
        unknown
      >;

      const patch: Record<string, unknown> = {};
      const name = asTextOrNothing(body.name, "name")?.trim();
      // Blank beside another change was skipped with a 200; refused as it is
      // when sent alone.
      if (body.name !== undefined && !name) {
        return c.json({ error: "name cannot be empty" }, 400);
      }
      if (name) patch.name = name;
      const prompt = asTextOrNothing(body.prompt, "prompt");
      if (prompt !== null) patch.prompt = prompt.trim() || null;
      const minChoices = asWholeNumberOrNothing(body.minChoices, "minChoices");
      if (minChoices !== null) patch.minChoices = minChoices;
      const maxChoices = asWholeNumberOrNothing(body.maxChoices, "maxChoices");
      if (body.maxChoices === null || maxChoices !== null) {
        patch.maxChoices = maxChoices;
      }
      const position = asWholeNumberOrNothing(body.position, "position");
      if (position !== null) patch.position = position;
      if (Object.keys(patch).length === 0) {
        return c.json({ error: "nothing to change" }, 400);
      }

      const min = (patch.minChoices ?? null) as number | null;
      const max = (patch.maxChoices ?? undefined) as number | null | undefined;
      if (min !== null && max !== undefined && max !== null && max < min) {
        return c.json(
          { error: "a group cannot require more choices than it allows" },
          400,
        );
      }

      const [changed] = await db
        .update(modifierGroups)
        .set(patch)
        .where(
          and(
            eq(modifierGroups.id, c.req.param("id") ?? ""),
            eq(modifierGroups.organizationId, orgId),
          ),
        )
        .returning();
      if (!changed) return c.json({ error: "not found" }, 404);
      return c.json({ group: changed });
    },
  );

  ctx.app.delete(
    "/api/pos/modifier-groups/:id",
    requireSession(),
    requirePermission({ pos: ["manage"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      /*
       * The choices and the attachments go with it, by the schema's own
       * cascade. What does *not* go is anything already sold: a ticket keeps
       * the name and price it was rung at, so deleting a question today cannot
       * change what a receipt said last week.
       */
      const [gone] = await db
        .delete(modifierGroups)
        .where(
          and(
            eq(modifierGroups.id, c.req.param("id") ?? ""),
            eq(modifierGroups.organizationId, orgId),
          ),
        )
        .returning({ id: modifierGroups.id });
      if (!gone) return c.json({ error: "not found" }, 404);
      return c.json({ deleted: gone.id });
    },
  );

  ctx.app.delete(
    "/api/pos/modifiers/:id",
    requireSession(),
    requirePermission({ pos: ["manage"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const [gone] = await db
        .delete(modifiers)
        .where(
          and(
            eq(modifiers.id, c.req.param("id") ?? ""),
            eq(modifiers.organizationId, orgId),
          ),
        )
        .returning({ id: modifiers.id });
      if (!gone) return c.json({ error: "not found" }, 404);
      return c.json({ deleted: gone.id });
    },
  );

  /** Stop asking this question about this product. */
  ctx.app.delete(
    "/api/pos/products/:productId/modifier-groups/:groupId",
    requireSession(),
    requirePermission({ pos: ["manage"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const [gone] = await db
        .delete(productModifierGroups)
        .where(
          and(
            eq(productModifierGroups.organizationId, orgId),
            eq(productModifierGroups.productId, c.req.param("productId") ?? ""),
            eq(productModifierGroups.groupId, c.req.param("groupId") ?? ""),
          ),
        )
        .returning({ id: productModifierGroups.id });
      if (!gone) return c.json({ error: "not found" }, 404);
      return c.json({ deleted: gone.id });
    },
  );
}
