import { contacts, organizations } from "@sentrello/db";
import {
  boolean,
  index,
  integer,
  jsonb,
  pgSchema,
  sql,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from "@sentrello/db/orm";

/**
 * The till's own Postgres schema.
 *
 * `pos.tickets`, not `pos_tickets`. Shop owns `shop.*` and this owns `pos.*`,
 * and the two are separate because they answer different questions about the
 * same sale — Shop knows what was sold and what it cost, this knows which
 * table it went to and who carried it.
 */
export const pos = pgSchema("pos");

/**
 * A group of choices attached to something on the menu.
 *
 * This is the part of a till that has no equivalent in a shop, and the reason
 * is worth stating: **an e-commerce variant is chosen before buying, a
 * modifier changes a thing already chosen.** Picking "large" is a variant —
 * it is a different thing with its own price and its own stock. Asking for no
 * onions is not; it is the same thing, prepared differently, and it takes
 * nothing off a shelf because the onions are already in the prep.
 *
 * The rules a group carries are what make a kitchen order correct:
 *
 * - **`minChoices` / `maxChoices`.** "Choose 1 of 3 bases" is 1 and 1. "Up to
 *   four toppings" is 0 and 4. A group with a minimum is *forced*: the ticket
 *   cannot go to the kitchen until it is satisfied, which is what stops half a
 *   pizza order reaching the pass.
 * - **`position`.** The order somebody taps in, which on a busy counter is
 *   the difference between six seconds and twenty.
 */
export const modifierGroups = pos.table(
  "modifier_groups",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    /** Shown above the choices; "How would you like it cooked?" */
    prompt: text("prompt"),
    minChoices: integer("min_choices").notNull().default(0),
    /** Null means no ceiling — "any of these". */
    maxChoices: integer("max_choices"),
    position: integer("position").notNull().default(0),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (t) => [index("pos_modifier_groups_org_idx").on(t.organizationId)],
);

/**
 * One choice inside a group.
 *
 * **Priced in integer cents, and the price may be negative.** A smaller
 * portion for fifty pence less is a real thing on a real menu, and a column
 * that refuses it forces a business to build two products instead.
 *
 * `multiplierPct` is how "extra" and "light" are the same modifier at
 * different strengths: extra bacon at 200 is twice the price and twice the
 * word on the kitchen ticket, light at 50 is half. The reference models this
 * as its own table of multipliers; a percentage on the line is the same idea
 * with one fewer join, and a till does this arithmetic on every tap.
 */
export const modifiers = pos.table(
  "modifiers",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    groupId: uuid("group_id")
      .notNull()
      .references(() => modifierGroups.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    priceCents: integer("price_cents").notNull().default(0),
    multiplierPct: integer("multiplier_pct").notNull().default(100),
    /** Ticked by default, for the things most people want. */
    preselected: boolean("preselected").notNull().default(false),
    position: integer("position").notNull().default(0),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (t) => [
    index("pos_modifiers_org_idx").on(t.organizationId),
    index("pos_modifiers_group_idx").on(t.groupId),
  ],
);

/**
 * Which groups a product asks about.
 *
 * A join table rather than a column on the product, because the useful case is
 * one group on many products: every coffee asks about milk, and a business
 * that adds oat milk wants to add it once.
 *
 * The product id points into `shop.products` and is deliberately **not** a
 * foreign key. Shop is a separate module with its own migrations, and a
 * constraint across that line would make the order the two are installed in
 * matter. The tie is enforced where the rows are written instead.
 */
export const productModifierGroups = pos.table(
  "product_modifier_groups",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    productId: uuid("product_id").notNull(),
    groupId: uuid("group_id")
      .notNull()
      .references(() => modifierGroups.id, { onDelete: "cascade" }),
    position: integer("position").notNull().default(0),
  },
  (t) => [
    index("pos_pmg_org_idx").on(t.organizationId),
    // The same group twice on one product is a mistake every time.
    unique("pos_pmg_once").on(t.productId, t.groupId),
  ],
);

/**
 * The service record beside a sale.
 *
 * **A ticket is not an order.** The order is Shop's — it holds what was sold,
 * what it cost, what tax applied and what was posted to the ledger, and it is
 * the same row whether the sale happened at a counter or on a website. This
 * holds what only a counter knows: which table, which server, how many people
 * sat down, when it opened and when it closed.
 *
 * Keeping them apart is what lets a till's takings reach Accounting without a
 * bridge between them — and what stops the web shop growing columns about
 * table numbers it will never use.
 *
 * `checkoutToken` and `orderId` are both nullable and both meaningful: a ticket
 * has a basket once something is rung onto it, and an order once it is paid
 * for. A ticket with neither has been opened and nothing sold yet.
 */
/**
 * How a sale is served, as a row rather than as a word in a column.
 *
 * This is the one decision the rest of the till hangs off, and it is worth
 * saying why it is a table.
 *
 * A till that serves one kind of customer needs no such thing: `takeaway` in a
 * text column is honest, and that is what this was. The moment it serves two,
 * every feature starts asking the same question from a different place —
 * whether to offer a table, whether to send to the kitchen, whether a bill may
 * be split, whether the money is taken before the goods are handed over. Asked
 * as `if (orderType === "dine_in")` in nine places, those nine answers drift,
 * and the drift is invisible: each one is right on the day it is written.
 *
 * So the question is answered once, here, as data. Adding kerbside pickup to a
 * shop becomes somebody ticking boxes on a settings screen rather than a
 * release. And the flags are deliberately about **behaviour**, never about
 * trade: nothing here says "restaurant" or "retail", because a bakery with two
 * tables and a bar that does takeaway pizza are the same shop with different
 * boxes ticked.
 *
 * Rows are deactivated, never deleted. A ticket from March refers to the type
 * it was rung under, and a shop that stops doing delivery must not rewrite
 * March.
 */
export const orderTypes = pos.table(
  "order_types",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    /**
     * Stable, lower case, and never shown to anybody: `counter`, `dine_in`.
     * The name above it is what staff read and is theirs to change.
     */
    code: text("code").notNull(),
    /** What the button says. "Eat in", "Collection", "Kerbside". */
    name: text("name").notNull(),
    /** Left to right on the till, lowest first. */
    position: integer("position").notNull().default(0),
    /** The one a ticket gets when nobody chooses. Exactly one per org. */
    isDefault: boolean("is_default").notNull().default(false),
    /** Off, not gone. See the note above about March. */
    active: boolean("active").notNull().default(true),

    // --- what it changes about the sale ---------------------------------
    //
    // Every flag below is read somewhere. A flag nothing branches on is a
    // promise to a reader that something happens, and this module has four
    // columns making exactly that promise already.

    /** Ask which table, and keep the ticket against it. */
    showsTableSelection: boolean("shows_table_selection")
      .notNull()
      .default(false),
    /** Ask how many are eating. Covers per-head reporting and course firing. */
    showsGuestCount: boolean("shows_guest_count").notNull().default(false),
    /** Lines go to the kitchen when fired, rather than only onto a receipt. */
    firesToKitchen: boolean("fires_to_kitchen").notNull().default(false),
    /**
     * The money comes first.
     *
     * A counter takes payment and hands over a coffee. A table eats and then
     * pays. That ordering is the difference between a ticket that cannot be
     * added to after tender and one whose whole life is being added to.
     */
    prepaid: boolean("prepaid").notNull().default(true),
    /**
     * Tender closes the ticket.
     *
     * Almost always the same answer as `prepaid` and deliberately not the same
     * flag: a bar tab is paid at the end *and* stays open for a last round, and
     * a prepaid delivery closes only when the driver gets back.
     */
    closesOnPayment: boolean("closes_on_payment").notNull().default(true),
    /** A name, or an address, before the sale can be rung. */
    requiresCustomer: boolean("requires_customer").notNull().default(false),
    /** Goes out on a round rather than over the counter. */
    isDelivery: boolean("is_delivery").notNull().default(false),
    /**
     * Ask for here or to go.
     *
     * Its own flag because in several of our markets it changes the tax, not
     * just the packaging, and a question that changes the tax cannot be a
     * preference buried in a note.
     */
    asksForHereOrToGo: boolean("asks_for_here_or_to_go")
      .notNull()
      .default(false),
    /** Put a hold on a card when the tab is opened. */
    preAuthorises: boolean("pre_authorises").notNull().default(false),
    /** A named open tab somebody comes back to. */
    isTab: boolean("is_tab").notNull().default(false),
    /** Lines may be attributed to a seat, so a bill splits by who ate what. */
    allowsSeats: boolean("allows_seats").notNull().default(false),
    /**
     * Four of the same coffee print as one line of four.
     *
     * Right at a counter and wrong at a table, where four identical drinks
     * belong to four people and one of them is sending theirs back.
     */
    consolidatesLines: boolean("consolidates_lines").notNull().default(true),

    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    index("pos_order_types_org_idx").on(t.organizationId, t.position),
    // The code is how a seed recognises a type it has already made, which is
    // what makes seeding safe to run on every boot rather than once.
    unique("pos_order_types_code_once").on(t.organizationId, t.code),
  ],
);

export type OrderType = typeof orderTypes.$inferSelect;

/**
 * A different price for one way of selling.
 *
 * A coffee drunk in and the same coffee carried out are often two prices, and
 * in the markets where the tax differs between them that is the whole reason
 * a shop prices them apart. One row per variant per way; no row is the
 * ordinary price, which is what nearly everything has.
 *
 * The variant points into `shop.variants` and is not a foreign key, for the
 * reason `product_modifier_groups` gives. A row naming a variant this business
 * does not sell prices nothing: Shop refuses to ring it before this is read.
 */
export const wayPrices = pos.table(
  "way_prices",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    variantId: uuid("variant_id").notNull(),
    orderTypeId: uuid("order_type_id")
      .notNull()
      .references(() => orderTypes.id, { onDelete: "cascade" }),
    /** In the shop's own currency, and gross or net as the shop's prices are. */
    priceCents: integer("price_cents").notNull(),
  },
  (t) => [
    unique("pos_way_prices_once").on(t.variantId, t.orderTypeId),
    index("pos_way_prices_org_idx").on(t.organizationId),
  ],
);

export const tickets = pos.table(
  "tickets",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    /**
     * What a server calls it across the pass, and what a customer is told to
     * wait for. Per terminal and per day rather than globally sequential —
     * "forty-one" has to be sayable, and two tills that cannot reach each
     * other still have to mint numbers that do not collide.
     */
    number: text("number").notNull(),
    /**
     * What a tab is called, where it is one.
     *
     * "Dave", "blue jacket", "table by the window". A ticket number is minted
     * for the kitchen and the books; this is what somebody says out loud to
     * find a sale again an hour later, and it is the whole of what makes a tab
     * a tab rather than an open ticket nobody can locate.
     */
    label: text("label"),
    terminalId: text("terminal_id"),
    /**
     * Which `pos.order_types` row this was rung under.
     *
     * Nullable, and will stay nullable: every ticket sold before this table
     * existed has no row to point at, and backfilling them would be inventing
     * a fact about a sale nobody recorded.
     */
    orderTypeId: uuid("order_type_id").references(() => orderTypes.id),
    /**
     * The type's code, copied in at the moment of sale.
     *
     * Not a second source of truth — the id above is the live link. This is a
     * snapshot, the same way a modifier's name and price are snapshotted onto
     * the line: a shop that renames "Takeaway" to "Collection" in June must
     * not change what a receipt from March says it was.
     *
     * It is also what every older ticket has instead of an id, so the two
     * together read as one history rather than as a cut-over.
     */
    orderType: text("order_type").notNull().default("takeaway"),
    /**
     * `open | closed | voided`. Whether the sale is still live, and nothing else.
     *
     * It said `open | sent | closed | voided` for a year and nothing ever wrote
     * `sent`. When the kitchen send was built it did write it, for one afternoon,
     * and broke ringing another item, voiding a line and taking the money at
     * once — all three ask whether the ticket is `open`, and a sale the kitchen
     * has is still open. Which is the point: what the kitchen has been told is a
     * fact about the food, it lives per line in `pos.line_fires`, and a ticket
     * whose starters are out and whose mains are not has no single word for it.
     */
    status: text("status").notNull().default("open"),
    /**
     * The single-table link. Dead, and declared for good.
     *
     * Declared in this module's first migration, never read and never written,
     * so it is NULL on every row that has ever existed. The real link is
     * `pos.ticket_tables`, because a party of twelve across three four-tops is
     * one bill on three tables and a single column cannot say that.
     *
     * This said "kept for one more release and then gone" and that was wrong in
     * a way worth writing down, because the two-step it described does not work
     * here.
     *
     * The rule is sound: a rollback puts the previous release back against the
     * database the newer one migrated, so stop reading a column in one release
     * and drop it in the next. What the rule assumes is that "stop reading it"
     * is a code change with no schema consequence. With Drizzle it is not —
     * `select()` asks for every column the TypeScript schema declares, so the
     * first half of the two-step means deleting this line, and the moment it is
     * deleted the generator's next run emits the `DROP COLUMN` whether anybody
     * asked for it or not. Half a step leaves the schema and the snapshot
     * disagreeing, and the drop then lands inside whatever unrelated migration
     * is generated next, unannounced.
     *
     * So it is both halves at once or neither — and **neither is the answer, not
     * "not yet".** That is the part this comment used to get wrong: it said the
     * drop was a release decision waiting for the right day, and no day makes
     * it safe. `sentrello rollback` puts the previous release's *code* back
     * against the migrated database, so whichever release drops this column
     * breaks a rollback to the one before it, today or in a year.
     *
     * It costs one always-NULL uuid per ticket. A rollback that cannot run
     * costs a customer their instance on the worst afternoon they have had with
     * it. The column stays.
     *
     * There is a way to take a column out that keeps rollback working — the
     * declaration comes out, the generated `DROP COLUMN` is deleted from the
     * `.sql` by hand, the generated snapshot is kept, and a later release drops
     * it for real. `migrations-stay-additive.test.ts` describes it and its
     * price. It is not worth paying here.
     */
    tableId: uuid("table_id"),
    guests: integer("guests"),
    /**
     * Who the sale is for, where a way of selling needs to know.
     *
     * A CRM contact, never a second list of people: a delivery is rung against
     * a name and an address somebody already has a record for, or makes one.
     * Copied onto the Shop order when it is paid, so the sale is on that
     * person's record like any web order. Null on every counter sale, which is
     * anonymous by design. Cleared, not cascaded, when the contact is erased:
     * the sale happened whoever it was for.
     */
    contactId: uuid("contact_id").references(() => contacts.id, {
      onDelete: "set null",
    }),
    /**
     * Paid for, and still on the floor.
     *
     * A way of selling whose payment does not end it — a delivery that is out
     * until the driver is back, a tab that has settled and is still sitting at
     * the table. The ticket is `closed` as far as money goes: the sale is
     * posted, counted on the drawer and refundable like any other. This is
     * what keeps it on the open list and the room until somebody ends it.
     */
    awaitingClose: boolean("awaiting_close").notNull().default(false),
    /**
     * Whose table this is, and therefore whose tips.
     *
     * Set to whoever opened the ticket, and changeable — a shift ends while its
     * tables are still eating, and a sale that still belongs to somebody who
     * has gone home is a sale nobody is looking after. `clock.ts` records that
     * the shift ended; this is what moves the work.
     *
     * **It decides money.** A tip is attributed to the server named here, so a
     * handover has to move the ticket before the next tip is taken — and must
     * not move the ones already taken, which belong to whoever earned them.
     * `pos.tips` rows carry their own `user_id` for that reason, written at
     * tender rather than read off the ticket afterwards.
     */
    serverId: text("server_id"),
    /**
     * Rung up as a rehearsal, decided when the ticket was opened.
     *
     * Carried on the row rather than asked of the settings when the money is
     * taken, so a bill opened in sandbox stays a rehearsal for its whole life —
     * through a split, a refund and a reprint — whatever the setting says by
     * then. It is also what the wipe finds.
     */
    sandbox: boolean("sandbox").notNull().default(false),
    /**
     * Somebody is changing this ticket until then — paying it, splitting it,
     * joining it or refunding it. See `oneAtATime`.
     *
     * A time rather than a flag, so a request that dies halfway leaves a ticket
     * that frees itself rather than one stuck for ever. Null is nobody.
     */
    claimExpiresAt: timestamp("claim_expires_at"),
    /*
     * The basket's *token*, not its row id — that is what addresses a checkout
     * everywhere else in Shop, and storing the id would mean this module
     * translating between two names for the same thing on every read.
     */
    checkoutToken: text("checkout_token"),
    orderId: uuid("order_id"),
    /**
     * Which bill this one was joined into.
     *
     * Written by the merge, and by nothing else — the comment here used to
     * describe a split, which is a different operation that does not touch this
     * column. A joined bill is closed as `merged` rather than deleted, because
     * its number was shouted across a room and printed on a chit, and somebody
     * will ask where it went.
     *
     * Read by nothing yet, and it will take a sale lookup by number to be worth
     * reading: no screen lists a merged ticket, so nobody can get as far as
     * asking. Kept because the alternative is a closed bill that looks
     * abandoned.
     */
    parentTicketId: uuid("parent_ticket_id"),
    /**
     * How it was paid for, once it was.
     *
     * A refund has to give the money back the way it came: cash out of the
     * same box, or a reversal at the processor. Without this the till has to
     * guess, and a card sale refunded out of the drawer makes the shift short
     * by the whole sale and the books wrong by twice it.
     */
    tenderMethod: text("tender_method"),
    /**
     * Which shift took the money.
     *
     * Set at tender, for the cash-up: a Z report that says what this person
     * took needs to know which sales were theirs, and a card sale never
     * touches the drawer's events to say so.
     */
    drawerId: uuid("drawer_id"),
    /**
     * What the customer actually handed over: the order's total, less anything
     * discounted off it and anything comped.
     *
     * Kept because a refund has to give back what was taken rather than what
     * was rung up, and because the Shop order — correctly — records the price
     * of the goods, not the mercy shown at the counter.
     */
    paidCents: integer("paid_cents"),
    /**
     * The tax the discount took with it when it was given.
     *
     * Worked out once, at the moment of sale, against that sale's own tax.
     * A refund reverses exactly what was posted rather than recomputing it
     * against a rate that may have changed since.
     */
    discountTaxCents: integer("discount_tax_cents"),
    /**
     * How the money actually arrived, split.
     *
     * One sale can be settled two ways at once, and the two do not behave the
     * same: a card takes the exact amount and cash cannot, because in Canada
     * and in seven euro states the smallest coin no longer exists. So the cash
     * half is rounded and the card half is not, and a refund has to know how
     * much came out of the box rather than assuming the whole sale did.
     *
     * `cashCents` is what was put in the drawer — rounded. `cardCents` is what
     * went through the machine — exact. `paidCents` is what the sale was worth:
     * `cashCents + cardCents - roundingCents`, always.
     */
    cashCents: integer("cash_cents"),
    cardCents: integer("card_cents"),
    /**
     * What rounding the cash total gave or took, in cents.
     *
     * Positive when the customer handed over more than the sale was worth,
     * negative when less. Never more than half the smallest coin either way,
     * and it is real money: it posts, or the drawer and the books disagree by
     * a few cents a day until nobody can explain the difference.
     */
    roundingCents: integer("rounding_cents"),
    openedAt: timestamp("opened_at").notNull().defaultNow(),
    closedAt: timestamp("closed_at"),
  },
  (t) => [
    index("pos_tickets_org_idx").on(t.organizationId),
    index("pos_tickets_status_idx").on(t.organizationId, t.status),
    // The customer display, every two seconds: this till's open bill, or the
    // one it closed last.
    index("pos_tickets_terminal_status_idx").on(
      t.organizationId,
      t.terminalId,
      t.status,
      t.closedAt,
    ),
    // A new sale counts today's tickets on its till.
    index("pos_tickets_terminal_opened_idx").on(
      t.organizationId,
      t.terminalId,
      t.openedAt,
    ),
    // The cash-up reads every sale through one drawer.
    index("pos_tickets_drawer_idx").on(t.drawerId),
    // A server's shift report.
    index("pos_tickets_server_idx").on(
      t.organizationId,
      t.serverId,
      t.closedAt,
    ),
    // The open screen asks for these alongside the open bills.
    index("pos_tickets_awaiting_close_idx")
      .on(t.organizationId)
      .where(sql`${t.awaitingClose}`),
    // Two tills offline must not mint the same name for different sales.
    unique("pos_tickets_number_once").on(t.organizationId, t.number),
  ],
);

/**
 * What was chosen against a line, once the choosing is done.
 *
 * Written as a snapshot — the modifier's name and price as they were at the
 * moment of sale, not a pointer to a row somebody may rename next week. Shop
 * takes the same view of an order line and for the same reason: a receipt has
 * to still say what it said.
 */
export const ticketLineModifiers = pos.table(
  "ticket_line_modifiers",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    ticketId: uuid("ticket_id")
      .notNull()
      .references(() => tickets.id, { onDelete: "cascade" }),
    /** The Shop checkout or order line this hangs off. */
    lineId: uuid("line_id").notNull(),
    /**
     * Null means this row is the line's **note** rather than a choice.
     *
     * "Large, no onions" is two different things. The size is a variant — its
     * own price, its own stock, Shop's business. "No onions" is neither: it
     * takes nothing off a shelf and costs nothing, and the only places it has
     * to reach are the pass and the receipt. It rides here because it belongs
     * to a line and has to die with the line, which is what the void and
     * refund paths already do to this table.
     *
     * A note row always carries `price_cents` 0, and nothing sums it into a
     * total: the surcharge a line carries is worked out from the chosen
     * modifiers, not from these rows.
     */
    modifierId: uuid("modifier_id"),
    name: text("name").notNull(),
    priceCents: integer("price_cents").notNull().default(0),
    multiplierPct: integer("multiplier_pct").notNull().default(100),
  },
  (t) => [
    index("pos_tlm_org_idx").on(t.organizationId),
    index("pos_tlm_ticket_idx").on(t.ticketId),
  ],
);

/**
 * A till drawer: who has it, what went in it, and whether it counted out.
 *
 * The reason a business trusts its cash is this table. Every note that goes in
 * or out is a row, so at the end of a shift there is an expected figure to
 * count against — and the difference, when there is one, has a name and a
 * person beside it rather than being discovered a week later in the books.
 *
 * **A drawer reconciles against its own events, not against the ledger.** The
 * ledger's Cash account is the whole business's notes, every till and every
 * shift together, and a shift is answered by counting one box.
 */
export const drawers = pos.table(
  "drawers",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    terminalId: text("terminal_id"),
    /** Whoever is answerable for it, which is the whole point of assigning it. */
    userId: text("user_id").notNull(),
    /** What was put in to make change with, before anything was sold. */
    openingFloatCents: integer("opening_float_cents").notNull().default(0),
    /**
     * Opened while the till was rehearsing, so its cash-up posts nothing.
     *
     * A sandbox drawer is counted, balanced and closed exactly as a real one —
     * that is the thing being practised — and the difference it comes out with
     * is not an expense anybody has to write off.
     */
    sandbox: boolean("sandbox").notNull().default(false),
    /** open | closed */
    status: text("status").notNull().default("open"),
    /** What was actually in it, once somebody counted. */
    countedCents: integer("counted_cents"),
    /**
     * Counted minus expected, written down rather than recomputed later.
     *
     * A shift is closed against what the till believed at that moment. Working
     * the difference out again next week — after a refund was voided, or a sale
     * was corrected — answers a different question and quietly rewrites
     * somebody's shift.
     */
    varianceCents: integer("variance_cents"),
    openedAt: timestamp("opened_at").notNull().defaultNow(),
    closedAt: timestamp("closed_at"),
  },
  (t) => [
    index("pos_drawers_org_idx").on(t.organizationId),
    index("pos_drawers_status_idx").on(t.organizationId, t.status),
    // One open drawer per person: ten taps on "open drawer" made ten, and a
    // shift is reconciled against one box. Same shape as pos_shifts_one_open.
    uniqueIndex("pos_drawers_one_open")
      .on(t.organizationId, t.userId)
      .where(sql`status = 'open'`),
  ],
);

/**
 * One movement of cash, in or out.
 *
 * Positive goes in, negative comes out, and the sign is the whole of it — a
 * payout of five pounds is `-500` rather than a positive number with a kind
 * that has to be remembered everywhere it is summed.
 */
export const drawerEvents = pos.table(
  "drawer_events",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    drawerId: uuid("drawer_id")
      .notNull()
      .references(() => drawers.id, { onDelete: "cascade" }),
    /** float | sale | refund | payout | drop | no-sale */
    kind: text("kind").notNull(),
    amountCents: integer("amount_cents").notNull(),
    /** The sale it came from, when it came from one. */
    ticketId: uuid("ticket_id"),
    /** Why, for the ones a person chose to make: a payout needs a reason. */
    note: text("note"),
    userId: text("user_id"),
    at: timestamp("at").notNull().defaultNow(),
  },
  (t) => [
    index("pos_drawer_events_org_idx").on(t.organizationId),
    index("pos_drawer_events_drawer_idx").on(t.drawerId),
  ],
);

/**
 * Every change a terminal asked for, and what came of it.
 *
 * This is the table offline rests on. A till that loses its network keeps
 * selling and queues what it did; when the network returns it sends the queue.
 * Anything can be sent twice — a retry, a reconnect halfway through, an
 * operator pressing send again because nothing appeared to happen — and a till
 * that charges twice for one coffee is worse than a till that stops.
 *
 * So a terminal names each change, once, and the name is the record. A second
 * arrival with a name already here is answered with what happened the first
 * time rather than done again.
 *
 * **The result is kept, not just the fact.** A replay has to be able to answer
 * the terminal with the same order number and the same change, or the person at
 * the counter gets a different answer to the same question and has no way to
 * tell which one was real.
 */
export const operations = pos.table(
  "operations",
  {
    /** The terminal's own name for it, unique per business. */
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    /** line | tender — what was being asked for, for reading a queue later. */
    kind: text("kind").notNull(),
    ticketId: uuid("ticket_id"),
    /** What the till was told the first time, replayed verbatim after that. */
    result: jsonb("result").$type<Record<string, unknown>>(),
    /**
     * A fingerprint of the request this name was first used for.
     *
     * Without it a name is a promise the till cannot check. A terminal that
     * reuses an operation id for a different thing — a bug in a queue, a
     * clipboard, an id generated from something less unique than it looked —
     * gets the *first* request's answer back and is told it succeeded. A coffee
     * for £2.50 replies to a round for £25, nothing is rung, and the screen
     * says it worked. That is the one failure the whole mechanism exists to
     * prevent, arriving through the mechanism itself.
     *
     * So the name is checked against what it was used for, and a name reused
     * for different content is an error rather than a silent replay. Nullable,
     * because every row written before this existed has no fingerprint and a
     * replay of one of those is still better answered than refused.
     */
    requestHash: text("request_hash"),
    at: timestamp("at").notNull().defaultNow(),
  },
  (t) => [index("pos_operations_org_idx").on(t.organizationId)],
);

/**
 * How far somebody may go before a manager has to.
 *
 * One row per business, and the two pairs of numbers are the whole control: a
 * counter shift may take a little off a price, and past that the person who
 * may hand money back has to be the one doing it. An unlimited discount button
 * is a refund with no paperwork — the money leaves the business either way,
 * and only one of the two ways gets counted.
 *
 * Percentage *and* money, because either alone has a hole in it. Ten per cent
 * of a coffee is nothing and ten per cent of a catering order is a week's
 * wages; a flat ceiling in cents lets every small sale go free.
 *
 * Null is no ceiling, which is what the manager's money limit is by default:
 * somebody trusted to refund a whole sale is not usefully stopped from
 * discounting one.
 */
/**
 * A till, as a thing that has hardware attached to it.
 *
 * `terminal_id` has been a free string on tickets, drawers and closures since
 * the day two tills both called themselves T1 and minted the same names for
 * different sales. It is minted by the browser and kept in its own storage,
 * which is right for a name — a till names itself and nothing has to agree
 * about it beforehand.
 *
 * It is wrong for a card reader. A reader is a physical object standing beside
 * one till, and pairing it in the browser means clearing site data on the
 * tablet silently detaches the card machine: the till forgets how to take a
 * card and nothing on the screen says why. So the pairing lives here.
 *
 * **Not a terminal-management feature.** A row appears the first time somebody
 * configures that till's hardware and not before; a till nobody has paired
 * anything to has no row and needs none. This is "terminals we know something
 * about", which is also where the receipt printer goes when it arrives.
 */
/**
 * An attempt to take money on a reader.
 *
 * Its own table rather than columns on the ticket, because an attempt has a
 * life of its own: one is started, the customer changes their mind, another is
 * started, and the first is history rather than a field to overwrite. A till
 * that cannot show "this was tried twice" cannot explain a reader's own log to
 * anybody.
 *
 * **The amount is recorded at the moment the reader is told it**, and that is
 * the whole reason this row exists rather than a flag. `collect` has to name a
 * figure before the order is placed, and the tender computes what is owed
 * after placing it. The two are meant to agree and all but always will — and
 * "all but always" is not a standard to hold when the difference is money
 * taken off somebody's card. So the figure is written down here and the tender
 * checks it against its own before it settles anything.
 */
export const collections = pos.table(
  "collections",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    ticketId: uuid("ticket_id")
      .notNull()
      .references(() => tickets.id, { onDelete: "cascade" }),
    /** Which reader was asked. Kept even after it is unpaired from the till. */
    readerId: text("reader_id").notNull(),
    /** The processor's name for the payment, once it has one. */
    reference: text("reference"),
    /** What the reader was told to take, in cents. */
    amountCents: integer("amount_cents").notNull(),
    /**
     * `waiting` while somebody is being asked to present a card, then `paid`,
     * `failed` or `cancelled`. A till reads this and nothing else to decide
     * what to show.
     */
    status: text("status").notNull().default("waiting"),
    /** The processor's own words, for a cashier rather than for a developer. */
    message: text("message"),
    startedAt: timestamp("started_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    settledAt: timestamp("settled_at", { withTimezone: true }),
  },
  (t) => [
    index("pos_collections_ticket_idx").on(t.organizationId, t.ticketId),
    /*
     * One *live* attempt per ticket, enforced rather than remembered.
     *
     * Two readers asked for the same sale at once is two authorisations and
     * one angry customer, so the database refuses it rather than trusting
     * every caller to check first.
     *
     * Partial, and it has to be. A plain unique on (ticket, status) would also
     * allow only one cancelled attempt and one failed one — which contradicts
     * the whole reason this is a table: an attempt somebody gave up on is
     * history, and a ticket tried twice has two rows to show for it.
     */
    uniqueIndex("pos_collections_one_live")
      .on(t.ticketId)
      .where(sql`${t.status} = 'waiting'`),
  ],
);

export type Collection = typeof collections.$inferSelect;

/**
 * A floor, with the picture of it a business already has.
 *
 * Real rows rather than a text label on each table, because a restaurant is
 * the case this exists for and a restaurant has a garden, an upstairs and a
 * bar that are each laid out differently. One reference models floors
 * properly and sells the plan as a paid plugin; the other keeps a label string
 * and manages "floors" by renaming it across rows, which is a rename that
 * silently splits a floor in two the first time somebody mistypes it.
 *
 * **Built here rather than bought.** The services that draw seating for
 * theatres, stadiums and aircraft are a different product — they exist to sell
 * numbered seats to the public at scale. Buying one would also put a second
 * vendor between a café and its own floor plan, and this till has to keep
 * selling when the line is down, which a plan fetched over the network does
 * not.
 */
export const floors = pos.table(
  "floors",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    position: integer("position").notNull().default(0),
    /**
     * A picture of the real floor, under the tables.
     *
     * A file name in the till's own images directory, generated here and never
     * taken from what was uploaded — nothing a caller sends decides where a
     * file lands. Null is a plain grid, which is enough for most counters and
     * is what a business gets before it has drawn anything.
     */
    backgroundPath: text("background_path"),
    /** The picture's own pixels, so a plan can keep its proportions. */
    backgroundWidth: integer("background_width"),
    backgroundHeight: integer("background_height"),
    active: boolean("active").notNull().default(true),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    index("pos_floors_org_idx").on(t.organizationId, t.position),
    unique("pos_floors_name_once").on(t.organizationId, t.name),
  ],
);

export type Floor = typeof floors.$inferSelect;

/**
 * A table, and where it sits on its floor.
 *
 * **Coordinates are in ten-thousandths of the plan, not pixels.** A plan drawn
 * on a manager's laptop is used on a tablet held sideways, and pixels saved
 * from one are wrong on the other. Ten thousand across and ten thousand down
 * is resolution-independent, survives a background image being replaced with a
 * larger one, and is still an integer — which keeps it out of the floating
 * point this project refuses everywhere else.
 *
 * **No status column.** Whether a table is occupied is whether an open ticket
 * is sitting on it, and the tickets answer that. A stored status is a cache of
 * a fact held elsewhere: one reference keeps one and drives it from the order
 * lifecycle, which is exactly the thing that goes stale when a ticket is
 * voided down a path nobody thought about. This module already makes the same
 * trade for expected cash, computed from drawer events rather than kept in a
 * column somebody has to remember to update.
 */
export const tables = pos.table(
  "tables",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    floorId: uuid("floor_id")
      .notNull()
      .references(() => floors.id, { onDelete: "cascade" }),
    /** What staff call it. "6", "Window", "Booth 2". Not a number. */
    name: text("name").notNull(),
    /** How many it seats, so a guest count that cannot fit looks wrong. */
    seats: integer("seats"),
    /** Ten-thousandths of the plan, from its top left. See the note above. */
    x: integer("x").notNull().default(0),
    y: integer("y").notNull().default(0),
    width: integer("width").notNull().default(800),
    height: integer("height").notNull().default(800),
    /** Degrees clockwise. A long table against a wall is not axis-aligned. */
    rotation: integer("rotation").notNull().default(0),
    /** `rect` or `circle`. Enough shapes for a room; not a drawing program. */
    shape: text("shape").notNull().default("rect"),
    /** Off, not gone: a table taken out of service keeps its history. */
    active: boolean("active").notNull().default(true),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    index("pos_tables_floor_idx").on(t.organizationId, t.floorId),
    unique("pos_tables_name_once").on(t.organizationId, t.name),
  ],
);

export type Table = typeof tables.$inferSelect;

/**
 * Which tables a sale is sitting on. A collection, deliberately.
 *
 * A party of twelve across three four-tops is one bill on three tables, and a
 * single `table_id` on the ticket cannot express it at all — the reference
 * that got this right models the link as a list, and the one that did not has
 * no way to seat a large party without inventing a fake table.
 *
 * `pos.tickets.table_id` was that single column. It was declared in the first
 * migration this module ever had, never read and never written, so it was NULL
 * on every row that has ever existed; it is dropped in the same migration that
 * adds this, on James's instruction, rather than left to read as a feature
 * nobody built.
 */
export const ticketTables = pos.table(
  "ticket_tables",
  {
    ticketId: uuid("ticket_id")
      .notNull()
      .references(() => tickets.id, { onDelete: "cascade" }),
    tableId: uuid("table_id")
      .notNull()
      .references(() => tables.id, { onDelete: "cascade" }),
  },
  (t) => [
    unique("pos_ticket_tables_once").on(t.ticketId, t.tableId),
    index("pos_ticket_tables_table_idx").on(t.tableId),
  ],
);

/**
 * One share of a bill, where a bill has been split.
 *
 * **A split bill is one sale paid by several people, not several sales.** The
 * goods left the kitchen once, the stock moved once, and the books post one
 * sale — what there are several of is payments. Carving the ticket into child
 * orders instead would deduct the stock once per share and show the ledger ten
 * sales of a tenth each, which is wrong in a way that surfaces at stocktake
 * rather than at the counter.
 *
 * So a part is a claim on money, and nothing else. It has an amount, it is
 * settled by itself, and the ticket closes when none are left open.
 *
 * Rows exist only for a bill that was actually split. A whole bill paid in one
 * go has no parts and takes the path it has always taken — one branch in the
 * tender rather than a second way to take money, which is the fault this
 * module keeps finding in its own references.
 */
export const billParts = pos.table(
  "bill_parts",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    ticketId: uuid("ticket_id")
      .notNull()
      .references(() => tickets.id, { onDelete: "cascade" }),
    /** 1, 2, 3 — what the screen calls it and what a receipt prints. */
    position: integer("position").notNull(),
    /** "Dave", "the steak", or nothing. Whatever makes it findable. */
    label: text("label"),
    /**
     * This share, in cents, worked out when the bill was split.
     *
     * Cent-exact and summing back to the parent exactly: the shares come from
     * the Shop's own `spread`, which floors every share and hands the leftover
     * pennies to the largest weights. Ten ways on £127.30 is not a division,
     * it is an allocation, and it has to be written down rather than
     * recomputed — a reprint months later must reproduce the split that was
     * actually charged.
     */
    amountCents: integer("amount_cents").notNull(),
    /** `open` until somebody pays it, then `settled`. */
    status: text("status").notNull().default("open"),
    /** How this share was paid. Each share decides for itself. */
    tenderMethod: text("tender_method"),
    cashCents: integer("cash_cents"),
    cardCents: integer("card_cents"),
    roundingCents: integer("rounding_cents"),
    /**
     * Which drawer took it.
     *
     * Per share, because the whole point of a split is that different people
     * pay different ways — and three in cash on one till and seven on a card
     * is a cash-up that has to know which three.
     */
    drawerId: uuid("drawer_id"),
    settledAt: timestamp("settled_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    index("pos_bill_parts_ticket_idx").on(t.ticketId, t.position),
    unique("pos_bill_parts_once").on(t.ticketId, t.position),
  ],
);

export type BillPart = typeof billParts.$inferSelect;

/**
 * A printer on the counter or in the kitchen.
 *
 * Reached over the network, which is the only way a server can reach one, so
 * what is stored is an address rather than a driver. The drawer belongs here
 * too: a cash drawer plugs into the back of a receipt printer and opens when
 * the printer is told to, so "which pin the drawer is on" is a property of the
 * printer and not of the drawer, which is a box with no wires of its own.
 *
 * Whether the last job landed is kept on the row. A printer that quietly stops
 * — paper out, unplugged, somebody changed the router — is the complaint every
 * counter has, and a manager who can see "last printed at 19:04, then
 * connection refused" fixes it in a minute instead of discovering it from a
 * customer.
 */
export const printers = pos.table(
  "printers",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    /** What a manager calls it: `Front counter`, `Kitchen`. */
    label: text("label").notNull(),
    /** Its address on the shop's network, or a name that resolves to one. */
    host: text("host").notNull(),
    /** 9100 on everything that speaks this, which is everything. */
    port: integer("port").notNull().default(9100),
    /** `receipt` prints what a customer is handed; `kitchen` prints chits. */
    role: text("role").notNull().default("receipt"),
    /**
     * Which way round the connection goes, and it is the whole difference
     * between a till that works on a rented server and one that does not.
     *
     * `socket` is us dialling the printer on port 9100. Direct, instant, and it
     * needs the server on the printer's own network — which a self-hosted
     * instance in the back office is and a rented box in another country is
     * not.
     *
     * `cloudprnt` is the printer dialling *us*, every couple of seconds, asking
     * whether there is anything to print. Nothing is opened on the shop's
     * network, nothing has to resolve a local address, and it works from
     * anywhere the printer can reach the internet. Slower by one poll interval,
     * which nobody at a counter can perceive.
     */
    transport: text("transport").notNull().default("socket"),
    /**
     * The unguessable part of the address a polling printer is configured with.
     *
     * A printer has no session and nobody to sign it in — the same bargain the
     * customer-facing screen makes, and the same shape: the address *is* the
     * credential. Typed once into the printer's own setup page and revocable
     * here, because a printer that leaves the building keeps whatever it knows.
     */
    pollToken: text("poll_token"),
    /** When it last asked for work, which is how a counter knows it is alive. */
    lastSeenAt: timestamp("last_seen_at", { withTimezone: true }),
    /**
     * What it last said about itself, in the words a person needs: "paper is
     * out", "the cover is open". A polling printer reports this every few
     * seconds whether or not anything is being printed, so unlike a socket this
     * is the one transport that can say a printer is unwell *before* somebody
     * tries to use it.
     */
    statusText: text("status_text"),
    /**
     * The media type it last asked a job for, which decides what it can do.
     *
     * A printer that takes raw command bytes gets a cut and a drawer kick. One
     * that only takes plain text gets a receipt and no drawer, because there is
     * nowhere in a line of text to put a pulse — and a counter should be told
     * that rather than press a drawer button that does nothing.
     */
    lastMediaType: text("last_media_type"),
    /** 2 or 5 when a drawer is wired to it, null when none is. */
    drawerPin: integer("drawer_pin"),
    /** Off without being deleted, for the week a printer is away. */
    enabled: boolean("enabled").notNull().default(true),
    /** When it last took a job. */
    lastOkAt: timestamp("last_ok_at", { withTimezone: true }),
    /** And why it last did not, in the words a person needs. */
    lastError: text("last_error"),
    lastErrorAt: timestamp("last_error_at", { withTimezone: true }),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    unique("pos_printers_label").on(t.organizationId, t.label),
    /*
     * One address, one printer. The token is twenty-four random bytes so a
     * collision is not the worry — the worry is a lookup that resolves an
     * address to "whichever row comes back first", which is a credential check
     * with a tie-break in it.
     */
    unique("pos_printers_poll").on(t.pollToken),
  ],
);

export type Printer = typeof printers.$inferSelect;

/**
 * Something waiting to be printed, for a printer that collects its own work.
 *
 * A socket printer needs no queue: the bytes go out while the handler is still
 * running and either land or do not. A polling printer is the opposite — it
 * asks every couple of seconds, so there has to be somewhere for a receipt to
 * wait, and once there is somewhere to wait a printer that is switched off at
 * six stops losing the evening's paper.
 *
 * **The document is stored, not the bytes.** Which format a job goes out in is
 * decided when the printer asks for it, and printers differ: one takes raw
 * command bytes and can cut the paper and kick the drawer, another takes plain
 * text and cannot. Keeping the forty columns and rendering at collection time
 * means one row serves either, and a printer swapped for a different model does
 * not need its queue thrown away.
 */
export const printJobs = pos.table(
  "print_jobs",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    printerId: uuid("printer_id")
      .notNull()
      .references(() => printers.id, { onDelete: "cascade" }),
    /** `receipt` | `chit` | `recall` | `test` | `drawer` — for a person reading the queue. */
    kind: text("kind").notNull(),
    /** The document, forty columns wide. Empty for a job that is only a pulse. */
    body: text("body").notNull(),
    /** Cut the paper at the end. False for a drawer-only job, which has none. */
    cut: boolean("cut").notNull().default(true),
    /** Kick the drawer on this pin as the job finishes, or null for no drawer. */
    drawerPin: integer("drawer_pin"),
    /** queued | collected | done | failed */
    status: text("status").notNull().default("queued"),
    /**
     * How many times it has been handed over.
     *
     * A printer that collects a job and then reports a fault would otherwise be
     * handed the same job for ever, and a queue that cannot give up is a queue
     * that prints last Tuesday's receipt when somebody finally puts paper in.
     */
    attempts: integer("attempts").notNull().default(0),
    /**
     * What the printer said when it confirmed: `200 OK`, or why not.
     *
     * Per job, and deliberately not on a screen: the same failure is written in
     * plain words to `printers.lastError`, which the printer card draws, and a
     * manager wanting to know why the paper stopped wants that sentence rather
     * than a queue of status codes. This one is for whoever is reading the
     * table with a fault in front of them.
     */
    lastCode: text("last_code"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    collectedAt: timestamp("collected_at", { withTimezone: true }),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
  },
  (t) => [
    index("pos_print_jobs_waiting").on(
      t.organizationId,
      t.printerId,
      t.status,
      t.createdAt,
    ),
  ],
);

export type PrintJob = typeof printJobs.$inferSelect;

export const terminals = pos.table(
  "terminals",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    /** The browser's own name for this till — `T1`, `Front`. Not a uuid. */
    terminalId: text("terminal_id").notNull(),
    /** What a manager calls it on a screen listing them. */
    label: text("label"),
    /**
     * The reader this till drives, as the processor knows it.
     *
     * Held by id and never by anything richer: what the reader *is* — its
     * label, whether it is online — belongs to the processor, and a copy here
     * is a copy that is wrong the first time somebody renames it in the
     * processor's own dashboard.
     */
    cardReaderId: text("card_reader_id"),
    /**
     * The roll this till prints a receipt on, if there is one.
     *
     * Unlike a card reader, a printer is ours: there is no processor holding
     * its details, so the record is here and this is a reference to it. Null
     * is the normal case for a till on a laptop — the browser's own print
     * dialog is a perfectly good receipt printer when somebody wants paper
     * occasionally.
     */
    receiptPrinterId: uuid("receipt_printer_id").references(() => printers.id, {
      onDelete: "set null",
    }),
    /**
     * The address a customer-facing screen opens, and nothing else.
     *
     * A second screen on a counter is not a user: it is a device in a fixed
     * place with nobody to sign it in, so what it holds is an unguessable
     * address rather than a session — the same bargain a customer's own order
     * page makes. It reads one till's current bill and can write nothing.
     *
     * Null is no display paired, which is the normal case. Minted by a manager
     * and revocable in one press, because a tablet that walks off the counter
     * is a bill somebody can keep watching.
     */
    displayToken: text("display_token"),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    unique("pos_terminals_once").on(t.organizationId, t.terminalId),
    unique("pos_terminals_display").on(t.displayToken),
  ],
);

export type Terminal = typeof terminals.$inferSelect;

export const settings = pos.table("settings", {
  organizationId: text("organization_id")
    .primaryKey()
    .references(() => organizations.id, { onDelete: "cascade" }),
  /** What `pos:sell` alone may take off, as a percentage of what is being discounted. */
  staffDiscountMaxPct: integer("staff_discount_max_pct").notNull().default(10),
  /** And in money, so a percentage of a large sale is still bounded. */
  staffDiscountMaxCents: integer("staff_discount_max_cents").default(1000),
  /** What somebody holding `pos:refund` may take off. */
  managerDiscountMaxPct: integer("manager_discount_max_pct")
    .notNull()
    .default(100),
  managerDiscountMaxCents: integer("manager_discount_max_cents"),
  /**
   * The smallest coin a cash total may land on, in cents.
   *
   * Five where the penny has gone — Canada since 2013, and the Netherlands,
   * Belgium, Finland, Ireland, Italy, Slovakia and Estonia, which neither mint
   * nor circulate the one and two cent pieces. One, or zero, is no rounding.
   *
   * **Null is not zero.** Null means nobody has said, and the till answers from
   * where the counter stands — so a Canadian cafe rounds correctly having
   * configured nothing, which is the only default that is right by itself. A
   * business that wants no rounding says zero and is obeyed, including in
   * Canada: rounding is a convention about coins, not a tax rule, and a shop
   * that keeps a jar of pennies is entitled to use them.
   */
  cashRoundingCents: integer("cash_rounding_cents"),
  /**
   * Whether a bill may be split at all.
   *
   * Some places split ten ways without blinking, some cap it, and some refuse
   * outright — which is the owner's call rather than ours, and the reason this
   * is a setting rather than a constant. True by default: most places that
   * take a bill to a table will be asked eventually.
   */
  splitAllowed: boolean("split_allowed").notNull().default(true),

  /**
   * Rehearsal: the whole till, with nothing reaching the books.
   *
   * An owner setting up a shop has to be able to ring a sale, split it, refund
   * it, take a tip and cash the drawer up before a customer is ever standing
   * there — and the only way to learn a till is to use it. Before this the
   * learning *was* the books: a Sunday afternoon of practice left journal
   * entries, stock off the shelf and figures in a month's takings, and the only
   * way back was somebody picking entries out by hand.
   *
   * So a sale rung in sandbox goes through every path a real one does and posts
   * nothing. It is on the basket and on the ticket rather than read from here at
   * the moment of posting: a sale rung as a rehearsal must not become real
   * because somebody switched the setting while it was still open on the screen.
   *
   * Off by default, and leaving it is deliberate — see the route that does it,
   * which says what it is about to start doing.
   */
  sandbox: boolean("sandbox").notNull().default(false),

  /**
   * Whether the till asks for a tip at all, and what it suggests.
   *
   * **Off by default, and that is a market decision rather than a shy one.**
   * Tipping is woven into eating out in the United States and barely exists in
   * the United Kingdom, where a prompt on a card machine for a sandwich reads as
   * a shop asking for money. A till that assumed American habits would be wrong
   * for two of the four markets this product sells in, and the install knows
   * which country it is in — so setup turns this on where it belongs rather
   * than everybody else turning it off.
   */
  tipsEnabled: boolean("tips_enabled").notNull().default(false),

  /**
   * What a suggested percentage is a percentage *of*, and the owner's call.
   *
   * American practice leans towards the pre-tax subtotal, and it is not a rule —
   * plenty of places suggest on the total. The difference on a $100 bill with 9%
   * tax is nearly two dollars of somebody's evening, so the receipt says which
   * was used rather than leaving a customer to work out why the suggestion
   * looked high. `subtotal` or `total`.
   */
  tipBase: text("tip_base").notNull().default("subtotal"),

  /**
   * The percentages offered, in basis points, in the order shown.
   *
   * Basis points because that is what every other percentage in this platform
   * uses — 1800 is 18%. Eighteen, twenty and twenty-five are American custom
   * rather than our opinion, and an owner can set any of them to anything.
   *
   * An empty list means "ask, but suggest nothing", which is a real answer: a
   * bar that takes tips and would rather not nudge.
   */
  tipPresetsBp: integer("tip_presets_bp").array().notNull().default([]),

  /**
   * A mandatory charge, which is **not a tip** and must never be posted as one.
   *
   * A tip is voluntary, the customer decides it, and it belongs to the staff —
   * so it is a liability the business owes, never its income. A service charge
   * is the business's own money: it sets the amount, it keeps it, and it is
   * revenue. Posting one as the other misstates both the books and what the
   * business owes its people.
   *
   * Legal, and conditionally so. A restaurant may add a required service fee or
   * an automatic gratuity for a large party, and the rules differ by place: in
   * Colorado it is lawful only if clearly and transparently disclosed in advance,
   * on the menu, before anybody orders. The product cannot know every
   * jurisdiction, so it holds the disclosure, shows it, and prints it.
   */
  serviceChargeEnabled: boolean("service_charge_enabled")
    .notNull()
    .default(false),
  serviceChargeBp: integer("service_charge_bp").notNull().default(0),

  /**
   * Only for a party this size or larger, which is what an automatic gratuity
   * usually is. Null means every bill.
   *
   * A table of two is not what "parties of six or more" was written for, and a
   * till that applied it to both would be adding a charge nobody disclosed for
   * that case.
   */
  serviceChargeMinGuests: integer("service_charge_min_guests"),

  /**
   * What the menu says about it, in the business's own words.
   *
   * Required before the charge can be switched on, because in at least one of
   * our markets the charge is lawful only once disclosed, and a blank box is a
   * business that has not disclosed it. Printed beside the charge on the receipt
   * for the same reason.
   */
  serviceChargeNote: text("service_charge_note"),

  /**
   * Whether the charge is taxed.
   *
   * It usually is, being revenue rather than a gift — but which charges are
   * taxable is a question of where the business is, and getting it wrong is a
   * tax return that is wrong. The owner says. The default is taxable, because
   * that is the commoner answer and the safer error.
   */
  serviceChargeTaxable: boolean("service_charge_taxable")
    .notNull()
    .default(true),
  /**
   * The most ways one bill may go. Null is no limit.
   *
   * A cap exists because a bill split twenty ways is twenty card fees on one
   * table, and a business that knows its own margin may decide where that
   * stops. Null rather than a big number, so "no limit" is a thing somebody
   * chose rather than a ceiling they have not reached yet.
   */
  splitMaxWays: integer("split_max_ways"),
  /**
   * The things people say, so a counter taps instead of typing.
   *
   * "No onions", "allergy — nuts", "extra hot", "to follow". A list a business
   * writes once, and the reference keeps the same idea as a table of cooking
   * instructions.
   *
   * **A column, not a table.** A preset has no identity worth keeping: nothing
   * refers to one after it is used, because the note's text is snapshotted onto
   * the line the way a modifier's price is. So there is nothing to key, nothing
   * to deactivate — removing a phrase from the list is the whole of retiring it
   * — and an array gives the order a counter reads them in for free. A table
   * would be four routes and a migration to store eight strings.
   *
   * **And not a modifier group**, which is the line worth drawing. If it changes
   * the price or restricts what the kitchen may do, it is a question and this
   * module already has questions, with minimums, maximums and prices. If it is
   * only words, it is this. Blurring the two is how a shop ends up with "no
   * onions" priced at zero in a group that has to be answered.
   */
  notePresets: jsonb("note_presets").$type<string[]>(),

  /**
   * How a tip is shared out, which is entirely the owner's arrangement.
   *
   * Basis points that must total 10,000, checked by `sharesAddUp` before
   * anything is paid out. The default is all of it to whoever served — a real
   * arrangement rather than a placeholder, and the one that needs no
   * explanation if nobody ever opens this screen.
   *
   * `server` means the person who took the table. The rest are pools the
   * business divides later, and `house` is the business keeping a share.
   *
   * On a service charge the house share is unremarkable: that money is the
   * business's own revenue. On a voluntary tip it is not, and the rules on an
   * employer keeping part of one differ by country and by state — so the screen
   * says so beside the field and leaves the decision where it belongs.
   */
  tipShares: jsonb("tip_shares")
    .$type<{ to: "server" | "bar" | "kitchen" | "house"; bp: number }[]>()
    .notNull()
    .default([{ to: "server", bp: 10000 }]),
  /**
   * Whether voiding food the kitchen has already made needs a manager.
   *
   * The reference's best single anti-fraud idea, and until this week the till
   * could not have implemented it: cancelling something nobody has started is
   * a keystroke, and voiding something a chef is part way through is a plate of
   * food off the business. One of those is worth stopping to ask about.
   *
   * True by default, because the control is the point and a business that has
   * never been to this screen should have it. A setting rather than a constant
   * for the same reason the split cap is one: a café where the owner is the
   * only manager would otherwise have to walk to the till for every sent-back
   * coffee, and a control somebody turns off wholesale is worse than one they
   * were allowed to size.
   */
  voidMadeNeedsManager: boolean("void_made_needs_manager")
    .notNull()
    .default(true),
  /**
   * When the till asks how a sale is being served: `inline` or `first`.
   *
   * `inline` keeps the keypad as the first thing on screen and puts the types
   * in a row above the basket, answered by the first item rung and changeable
   * until the first tender. `first` asks before the keypad opens, which is what
   * a table-service till does and what a counter pays an extra tap for on every
   * sale.
   *
   * **Two layouts, on James's instruction of 2 October 2026**, with the
   * argument against it put to him first and this comment standing as the
   * record of it: a second arrangement is a second thing to keep right, and
   * this module already refuses exactly that for its offline screen on the
   * grounds that the layout somebody uses in an outage is the one nobody has
   * practised on. The difference he is buying is real — a counter and a dining
   * room genuinely want opposite things here — and the cost is that both have
   * to be walked before every release.
   *
   * Null means nobody has said, and the till answers `inline`, which is the
   * flow a shop with one active type never sees at all.
   */
  servingPrompt: text("serving_prompt"),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
});

/**
 * A correction, and who made it.
 *
 * Four things that look alike on a screen and are not alike at all, which is
 * why they are one table with a `kind` rather than four tables or — as it was
 * — nothing:
 *
 * - **void**: a line cancelled before the sale completed. Nothing was ever
 *   sold, nobody paid, and the books never hear about it. The row exists
 *   because the *attempt* is the thing worth counting: ring it up, take the
 *   cash, void it after the customer leaves is the oldest trick there is, and
 *   it is invisible unless voids are counted per person.
 * - **discount**: money off, before paying. Contra-revenue — the business
 *   earned the full price and chose to give some of it back.
 * - **comp**: given away deliberately. An expense, not a lost sale: the
 *   business bought it for somebody, the same as any other cost.
 * - **refund**: money handed back after the sale completed. Reverses revenue,
 *   reverses the tax with it, and takes cash out of the drawer.
 *
 * Every one carries a reason, the person who did it, and the person who
 * allowed it when it needed allowing. **Rows, never mutations**: a corrected
 * sale keeps what it originally said, and a till whose history could be
 * rewritten is a till with no history.
 */
export const adjustments = pos.table(
  "adjustments",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    ticketId: uuid("ticket_id")
      .notNull()
      .references(() => tickets.id),
    /** The basket or order line it applies to. Null is the whole sale. */
    lineId: uuid("line_id"),
    /**
     * How many of that line, where it is a line.
     *
     * Needed so a second refund of the same line can be exact. Each line's
     * share of what was paid is a *cumulative* allocation — the difference
     * between the share of the first `m + n` units and the share of the first
     * `m` — because rounding each slice on its own drifts, and a sale left a
     * cent short of fully refunded never reverses its discount at all. So the
     * arithmetic needs to know what has already gone back, and an amount
     * cannot say how many items it was.
     */
    quantity: integer("quantity"),
    /** void | discount | comp | refund */
    kind: text("kind").notNull(),
    /** Always positive: what was taken off, given away or handed back. */
    amountCents: integer("amount_cents").notNull(),
    reason: text("reason").notNull(),
    performedBy: text("performed_by").notNull(),
    /**
     * Whoever's authority it took, when the person doing it did not have
     * enough of their own.
     *
     * The platform's own identity and nothing else: there is no till PIN,
     * because a PIN is a second credential store beside the one every other
     * part of this product uses, and two of them is one too many. A manager
     * approving a discount signs in.
     */
    approvedBy: text("approved_by"),
    /** The drawer the person had open, so the cash-up can find it again. */
    drawerId: uuid("drawer_id"),
    /** The Shop order, for the ones that happen after there is one. */
    orderId: uuid("order_id"),
    at: timestamp("at").notNull().defaultNow(),
  },
  (t) => [
    index("pos_adjustments_org_idx").on(t.organizationId, t.at),
    index("pos_adjustments_ticket_idx").on(t.ticketId),
    index("pos_adjustments_drawer_idx").on(t.drawerId),
  ],
);

/**
 * The Z: a shift, frozen.
 *
 * **A closure is a document, not a query.** The figures are copied in at the
 * moment of closing and never recomputed — a shift is closed against what the
 * till believed then, and running the arithmetic again next week, after a sale
 * was refunded, answers a different question while quietly rewriting somebody's
 * evening. It is also what a tax inspector in every market this product sells
 * into asks to see, and "we can generate one" is not the same answer as "here
 * is the one from that day".
 *
 * The number is gapless and sequential per business, taken from the platform's
 * own locked counter. A gap in a Z sequence is the first thing anybody looking
 * for a missing day looks for, which is exactly why it must not be possible to
 * make one by accident.
 *
 * One per drawer, enforced by the database: a second cash-up cannot count the
 * same shift twice.
 */
/**
 * What the card machine said, kept so a day can be reconciled against what the
 * acquirer actually paid out.
 *
 * The till has always recorded that a sale went on a card and for how much.
 * That is enough for the books and not enough for the person cashing up: at
 * the end of the day they hold a batch report from the acquirer listing
 * authorisations, and a till that cannot be matched against it line by line
 * leaves them reading two lists and guessing. This is the matching key, and it
 * is the daily pain of running a terminal beside a till.
 *
 * **Only what a receipt may carry.** A brand, the last four digits and an
 * authorisation code. Nothing here is a card number, nothing here identifies a
 * person, and nothing here would be worth stealing — which is deliberate, and
 * is why a till that takes money can keep a record of it without becoming a
 * place cards are stored.
 *
 * **The reference is claimed exactly once per business.** A terminal replaying
 * its queue after an outage, a double-tapped button, a webhook arriving twice
 * — all of them present the same authorisation, and the second one has to be
 * recognised rather than written down again as a second sale. The unique
 * constraint is the whole mechanism, and it is on the pair because two
 * processors may legitimately mint the same string.
 */
export const cardPayments = pos.table(
  "card_payments",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    ticketId: uuid("ticket_id")
      .notNull()
      .references(() => tickets.id, { onDelete: "cascade" }),
    /**
     * Who took it: `stripe` where the till drove the reader itself, `terminal`
     * where somebody read the slip off a machine standing beside the till.
     *
     * Both are real and both stay. A shop with a terminal it already pays for
     * is not a shop we should be asking to buy another.
     */
    source: text("source").notNull().default("terminal"),
    /**
     * The processor's own name for this payment, or the authorisation the slip
     * printed. Whatever a human or a batch report can match on.
     */
    reference: text("reference").notNull(),
    /** Visa, Mastercard, Amex. As the processor spells it; not ours to tidy. */
    brand: text("brand"),
    /** Four digits, and never more — enforced on the way in, not here. */
    lastFour: text("last_four"),
    /** What the terminal printed as the authorisation. */
    authCode: text("auth_code"),
    amountCents: integer("amount_cents").notNull(),
    /**
     * Added on the machine, after the total was sent to it.
     *
     * Its own column rather than folded into the amount, because a tip is
     * money the business owes somebody rather than money it earned, and the
     * two answer different questions at the end of a shift.
     */
    tipCents: integer("tip_cents").notNull().default(0),
    /** Which reader, where the till drove one. Null for a slip read by hand. */
    readerId: text("reader_id"),
    takenAt: timestamp("taken_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    index("pos_card_payments_ticket_idx").on(t.organizationId, t.ticketId),
    unique("pos_card_payments_once").on(
      t.organizationId,
      t.source,
      t.reference,
    ),
  ],
);

export type CardPayment = typeof cardPayments.$inferSelect;

export const closures = pos.table(
  "closures",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    drawerId: uuid("drawer_id")
      .notNull()
      .references(() => drawers.id),
    zNumber: integer("z_number").notNull(),
    terminalId: text("terminal_id"),
    /** Whose shift it was. */
    userId: text("user_id").notNull(),
    /** Who counted it, which is not always the same person. */
    closedBy: text("closed_by").notNull(),
    openedAt: timestamp("opened_at").notNull(),
    closedAt: timestamp("closed_at").notNull().defaultNow(),
    openingFloatCents: integer("opening_float_cents").notNull().default(0),
    cashSalesCents: integer("cash_sales_cents").notNull().default(0),
    cashRefundsCents: integer("cash_refunds_cents").notNull().default(0),
    payoutsCents: integer("payouts_cents").notNull().default(0),
    dropsCents: integer("drops_cents").notNull().default(0),
    cardSalesCents: integer("card_sales_cents").notNull().default(0),
    salesCount: integer("sales_count").notNull().default(0),
    expectedCents: integer("expected_cents").notNull(),
    countedCents: integer("counted_cents").notNull(),
    varianceCents: integer("variance_cents").notNull(),
    /**
     * Per person, and every correction listed one by one.
     *
     * A variance figure with no void ledger behind it has no explanations to
     * offer. Snapshotted into the document rather than joined at read time for
     * the same reason every other figure here is: the answer has to still be
     * the answer.
     */
    summary: jsonb("summary")
      .$type<Record<string, unknown>>()
      .notNull()
      .default({}),
  },
  (t) => [
    index("pos_closures_org_idx").on(t.organizationId, t.closedAt),
    // A second cash-up cannot count a shift that has already been counted.
    unique("pos_closures_drawer_once").on(t.drawerId),
    // The sequence a tax inspector reads. A duplicate is as bad as a gap.
    unique("pos_closures_z_once").on(t.organizationId, t.zNumber),
  ],
);

/**
 * The document a customer walks out with.
 *
 * A till that cannot give somebody a receipt is not a till, and in three of
 * this product's four markets the contents are prescribed rather than
 * conventional. The UK's simplified VAT invoice names the seller, its address
 * and its VAT registration number, the time of supply, what was sold and the
 * rate on each line. Canada's input-tax-credit rules make the GST/HST
 * registration number and the tax itself prescribed information the moment the
 * total reaches $100, and the Excise Tax Act requires the tax to be indicated
 * either separately or as included at a stated rate. The EU requires a
 * sequential number, based on one or more series, that uniquely identifies the
 * document — which a per-terminal ticket number, deliberately gappy, is not.
 *
 * So a receipt is its own row with its own gapless number, and the document is
 * **frozen into it**. A reprint has to say what it said: prices change, the
 * menu is renamed, a tax rate moves in April, and none of that may reach a
 * receipt somebody was handed in March.
 *
 * One per ticket per kind, enforced by the database, so two tills asking at the
 * same moment cannot mint two numbers for one sale.
 */
export const receipts = pos.table(
  "receipts",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    ticketId: uuid("ticket_id")
      .notNull()
      .references(() => tickets.id),
    orderId: uuid("order_id"),
    /** What is printed on it: `R-000412`. */
    number: text("number").notNull(),
    /** The same number as an integer, which is what "gapless" is checked on. */
    sequence: integer("sequence").notNull(),
    /** sale | refund */
    kind: text("kind").notNull().default("sale"),
    /**
     * The sale this one reverses.
     *
     * A credit document must carry a specific and unambiguous reference to the
     * document it amends — Article 226b of the VAT Directive says so in those
     * words, and a refund slip that names no sale is a piece of paper claiming
     * money left the till for no reason.
     *
     * **The printed slip does not read this column**, and that is not a gap:
     * `receiptFor` looks the reversed sale up and puts "of receipt N" on the
     * document, so the reference is on the paper. This is the same fact stored,
     * for anybody reading the table afterwards. Said here because a sweep for
     * columns nothing consults stops at this one, and the question is whether
     * the *document* carries the reference rather than whether the column is
     * read back.
     */
    reversesReceiptId: uuid("reverses_receipt_id"),
    /**
     * The customer's own way back to it, with no account anywhere.
     *
     * This is the "show them a code" half of digital delivery: the till puts
     * the address on screen, the customer photographs it, and the receipt is
     * theirs without an email having been typed at a counter with a queue.
     */
    token: text("token").notNull(),
    document: jsonb("document").$type<Record<string, unknown>>().notNull(),
    issuedAt: timestamp("issued_at").notNull().defaultNow(),
  },
  (t) => [
    index("pos_receipts_org_idx").on(t.organizationId, t.issuedAt),
    unique("pos_receipts_once").on(t.organizationId, t.ticketId, t.kind),
    unique("pos_receipts_number_once").on(t.organizationId, t.sequence),
    unique("pos_receipts_token_once").on(t.token),
  ],
);

/**
 * Every time a receipt left the till, and who sent it.
 *
 * A log rather than a counter, because it is a control and not a convenience.
 * The reference keeps the same table for the same reason: a member of staff
 * reprinting one sale six times at the end of a shift is a pattern worth being
 * able to see, and a count of six explains nothing about when or by whom.
 *
 * Copy 1 is the original. Everything after it is a reprint, and says so on its
 * face — a second original is a second claim that money changed hands.
 */
export const receiptIssues = pos.table(
  "receipt_issues",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    receiptId: uuid("receipt_id")
      .notNull()
      .references(() => receipts.id, { onDelete: "cascade" }),
    /** 1 is the original; 2 and up are reprints. */
    copyNumber: integer("copy_number").notNull(),
    /** print | email | screen */
    channel: text("channel").notNull().default("print"),
    /** Where it was sent, when it was sent somewhere. */
    sentTo: text("sent_to"),
    userId: text("user_id"),
    at: timestamp("at").notNull().defaultNow(),
  },
  (t) => [
    index("pos_receipt_issues_org_idx").on(t.organizationId, t.at),
    unique("pos_receipt_issues_copy_once").on(t.receiptId, t.copyNumber),
  ],
);

/**
 * What the kitchen has been told, one row per thing per send.
 *
 * The whole of this feature rests on a single number: how much of a line has
 * already gone. Without it every Send reprints the whole ticket, the pass
 * cooks the starters twice, and within a week the kitchen is ignoring the
 * printer — which is the failure the reference work warns about and the reason
 * this is a table rather than a button that formats a chit.
 *
 * **A quantity, not a flag.** The obvious shape is `printedToKitchen` on the
 * line, and it is wrong here: a counter type consolidates, so four coffees are
 * one line of four. Ring two, send, ring two more onto the same line, and a
 * boolean says "already sent" while two customers wait for drinks nobody is
 * making. So each row carries how many went, and what is outstanding on a line
 * is its quantity less the sum of these.
 *
 * **Signed, and append-only.** A line cut after it was fired inserts a
 * negative row rather than deleting a positive one. The kitchen is mid-way
 * through cooking it; "cancel two burgers" is a thing somebody has to be told,
 * and a row quietly removed tells nobody. It is also the only honest record of
 * a sale that was rung, sent and pulled — which is precisely the sequence
 * worth being able to count per person.
 *
 * **Rounds.** Every send on a ticket gets the next number, and every row in
 * that send shares it. That is what makes course firing work without a course
 * entity anywhere: the server rings the starters and sends, rings the mains
 * and sends again, and the pass reads two rounds in the order they were asked
 * for. The reference does the same thing and also has no `course` table.
 *
 * `name` and `note` are snapshots, the same way a modifier's price is: the
 * chit is the kitchen's receipt, and it has to still say what it said after
 * somebody renames a product in June.
 */
export const lineFires = pos.table(
  "line_fires",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    ticketId: uuid("ticket_id")
      .notNull()
      .references(() => tickets.id, { onDelete: "cascade" }),
    /**
     * The Shop line this is about — the basket line while the ticket is open,
     * the order line after it is placed. Relabelled at placement, the same way
     * `pos.ticket_line_modifiers` is and in the same loop: both key on a line
     * id, and a line id changes exactly once in its life.
     */
    lineId: uuid("line_id").notNull(),
    /** Which send this was, per ticket: 1, 2, 3. */
    round: integer("round").notNull(),
    /** Positive sent to the kitchen, negative taken back off it. */
    quantity: integer("quantity").notNull(),
    /** What the chit says, as it said it. "Large Latte". */
    name: text("name").notNull(),
    /** The choices and the note, run together. "oat milk, no syrup". */
    note: text("note"),
    /** Which till sent it, so a pass with two stations knows where to shout. */
    terminalId: text("terminal_id"),
    firedBy: text("fired_by"),
    firedAt: timestamp("fired_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    /**
     * The three things that happen to it afterwards.
     *
     * Picked up (`startedAt`), plated (`readyAt`), taken out (`servedAt`).
     * On the row rather than on the ticket, because a table's starters are
     * ready while its mains are not and a ticket-level status cannot say that.
     *
     * A recall row sets `readyAt` and `servedAt` together: there is one thing
     * to do with "cancel two burgers", which is acknowledge it, and a cancelled
     * item has no plating step to report on.
     */
    startedAt: timestamp("started_at", { withTimezone: true }),
    readyAt: timestamp("ready_at", { withTimezone: true }),
    servedAt: timestamp("served_at", { withTimezone: true }),
  },
  (t) => [
    index("pos_line_fires_ticket_idx").on(t.ticketId, t.round),
    // The pass's own query: everything not yet out, oldest first. Partial, so
    // the index stays the size of what is cooking rather than of every sale
    // the business has ever made.
    index("pos_line_fires_open_idx")
      .on(t.organizationId, t.firedAt)
      .where(sql`served_at IS NULL`),
  ],
);

export type LineFire = typeof lineFires.$inferSelect;

/**
 * A tip, and whose it is.
 *
 * **A charged tip is not the business's money.** The customer handed the card
 * machine the sale plus something for the person who served them; the business
 * is holding the second part and owes it on. That makes it a liability, which
 * is why it is a row here and a posting to Tips Payable rather than a number
 * added to a sale — and why the one thing the till must be able to answer at
 * the end of a night is "how much do we owe, and to whom".
 *
 * Before this, `pos.card_payments.tip_cents` recorded the figure and nothing
 * read it. Worse than inert: the machine had taken the sale *and* the tip, the
 * books recorded only the sale, and so the acquirer settled more into the bank
 * every single day than anything had ever posted. A reconciliation that cannot
 * be made to balance is one a business stops attempting.
 *
 * `userId` is the person who earned it — the server named on the ticket where
 * there is one, otherwise whoever took the money. Not the drawer's owner by
 * definition: at a table those are routinely different people, and a tip
 * credited to the till rather than the server is the whole problem.
 *
 * `paidAt` is the other half, because being owed and being paid are different
 * facts and a till that only knows the first cannot be used to settle up. The
 * payout posts against the same liability it created, so the books carry what
 * is still outstanding rather than a figure somebody keeps on paper.
 */
export const tips = pos.table(
  "tips",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    ticketId: uuid("ticket_id")
      .notNull()
      .references(() => tickets.id, { onDelete: "cascade" }),
    /**
     * Which share of a split bill left it, where the bill was split.
     *
     * Ten people paying one bill can leave ten different tips, and a tip
     * recorded against the ticket alone would be one figure for all of them.
     */
    billPartId: uuid("bill_part_id"),
    /** Whose it is. */
    userId: text("user_id").notNull(),
    /** Which shift took it, so a cash-up can reconcile what it is holding. */
    drawerId: uuid("drawer_id"),
    /**
     * `charged` only, for now.
     *
     * A tip on a card arrives through the business's own bank and is the case
     * that was silently wrong. Cash is deliberately not here yet: coins left on
     * a table never touch the business at all, and "keep the change" needs a
     * figure on the cash tender plus a view on whether declared table cash is
     * the business's affair — which differs across our four markets. A column
     * rather than an assumption, so adding it is a row and not a migration of
     * every query.
     */
    kind: text("kind").notNull().default("charged"),
    amountCents: integer("amount_cents").notNull(),
    takenAt: timestamp("taken_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    /**
     * Kept, written by nothing, and here for the rows that already carry it.
     *
     * Settlement is per share now — see `tipShares.paidAt`. These three were
     * the whole tip's settlement, which is only the right unit on a business
     * that gives all of it to whoever served. Every historic value was copied
     * onto that tip's shares by the migration that moved it, so nothing reads
     * these and nothing should: a second answer to "has this been handed over"
     * is how a tip gets paid twice.
     */
    paidAt: timestamp("paid_at", { withTimezone: true }),
    paidBy: text("paid_by"),
    paidDrawerId: uuid("paid_drawer_id"),
  },
  (t) => [index("pos_tips_ticket_idx").on(t.organizationId, t.ticketId)],
);

/**
 * Who a recorded tip is owed to, once the owner's shares are applied.
 *
 * The ledger does not change shape for this: a tip is one credit to Tips
 * Payable for the whole amount, because the business owes all of it to
 * somebody. These rows say to whom, which is what a payout run and a server's
 * end-of-shift figure read.
 *
 * Stored rather than recomputed. The shares are a setting an owner can change
 * on a Tuesday, and a tip taken on Monday was shared by Monday's arrangement —
 * recomputing it later would quietly restate what somebody was owed.
 *
 * `userId` is filled in for the server's share and null for a pool, because a
 * pool is divided by a person later and the till does not know who was on the
 * bar.
 */
/**
 * The code or badge a member of staff signs in with at a till.
 *
 * **Not a platform session, and this is the distinction the whole design turns
 * on.** A shared till is signed in once, as the business; the people working it
 * are not each signing into a web application between customers. They tap four
 * digits or scan a badge, the till knows who is serving, and the sale is
 * attributed to them.
 *
 * So this is an *identification* at a device, never an authorisation. It opens a
 * shift and decides whose name goes on a ticket and whose tips those are. It
 * grants nothing: what a person may do is still their role on the Users module,
 * which is the rule every module here follows.
 *
 * Sealed, not hashed, and that is deliberate. A four-digit code is guessable by
 * design — it has to be typeable between customers — so the protection is not
 * the stored form but the limit on how often one can be tried, plus a
 * constant-time comparison so the attempts say nothing about which digits were
 * close. Sealing means a manager can be *shown* a code they set and forgot,
 * which a hash cannot do and which is the difference between this and a
 * password.
 */
/**
 * Which tables a server is looking after.
 *
 * A section, in the restaurant sense: a server is given a handful of tables for
 * a shift, and a bill opened on one of them is theirs without anybody choosing
 * from a list. That is the difference between a till that knows the room and one
 * that asks "who are you?" on every sale.
 *
 * One server per table at a time, which is what the unique index says. Two
 * people on one table is two people whose tips on it cannot be apportioned, and
 * the real arrangement when a section is covered is a handover rather than a
 * share — which `/api/pos/tickets/:id/server` already does, bill by bill.
 *
 * Assignments are cleared rather than kept as history. What happened is on the
 * tickets, each of which carries the server who rang it; this says only who is
 * on what *now*, and a stale row would quietly give tomorrow's tables to
 * yesterday's staff.
 */
export const tableAssignments = pos.table(
  "table_assignments",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    tableId: uuid("table_id")
      .notNull()
      .references(() => tables.id, { onDelete: "cascade" }),
    userId: text("user_id").notNull(),
    assignedAt: timestamp("assigned_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    unique("pos_table_assignments_once").on(t.organizationId, t.tableId),
    index("pos_table_assignments_user_idx").on(t.organizationId, t.userId),
  ],
);

export const staffCodes = pos.table(
  "staff_codes",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    /** The member of staff. One code each, per business. */
    userId: text("user_id").notNull(),

    /** Sealed. Four to eight digits, typed on a keypad between customers. */
    code: text("code"),
    /**
     * Sealed. What a badge reader sends, which is whatever is printed on it.
     *
     * Separate from the code because they are used differently: a badge is
     * scanned and cannot be shoulder-surfed, a code is typed and can. A business
     * may have either or both.
     */
    badge: text("badge"),

    /**
     * Off without being deleted, for somebody who has left.
     *
     * Deleting the row would take their name off every shift it is the only
     * record of. A leaver's code stops working and their shifts stay readable,
     * which is what a timesheet and a tip payout both need.
     */
    active: boolean("active").notNull().default(true),

    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    unique("pos_staff_codes_once").on(t.organizationId, t.userId),
    index("pos_staff_codes_org_idx").on(t.organizationId, t.active),
  ],
);

export const tipShares = pos.table(
  "tip_shares",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    tipId: uuid("tip_id")
      .notNull()
      .references(() => tips.id, { onDelete: "cascade" }),
    /** `server`, `bar`, `kitchen` or `house`. */
    paidTo: text("paid_to").notNull(),
    /** Whoever served, for the server's share. Null for a pool. */
    userId: text("user_id"),
    amountCents: integer("amount_cents").notNull(),
    /**
     * Settled here rather than on the tip, because a tip is divided.
     *
     * It used to be on `pos.tips`, which meant one tip was one settlement: the
     * owed list summed whole tips per server, the payout handed over the whole
     * gratuity and marked the tip paid, and the bar's, the kitchen's and the
     * house's shares were extinguished without anybody being handed them. On a
     * business running pools the server was paid the house's money and the
     * ledger agreed, because the entry debited Tips Payable by the whole tip.
     *
     * A share is the unit somebody is owed, so it is the unit that gets paid.
     */
    paidAt: timestamp("paid_at", { withTimezone: true }),
    paidBy: text("paid_by"),
    /** Which drawer it came out of, so a shift's cash reconciles. */
    paidDrawerId: uuid("paid_drawer_id"),
  },
  (t) => [
    index("pos_tip_shares_tip_idx").on(t.tipId),
    index("pos_tip_shares_user_idx").on(t.organizationId, t.userId),
    // What is still owed, per person and per pool: the question this table
    // exists for, asked of every row rather than only the named ones.
    index("pos_tip_shares_owed_idx")
      .on(t.organizationId, t.paidTo, t.userId)
      .where(sql`paid_at IS NULL`),
  ],
);

export type Tip = typeof tips.$inferSelect;

/**
 * Hours worked, which is not the same question as who had the cash.
 *
 * The till has always had a shift: the drawer. One person, one box, opened and
 * counted out, and every sale and correction stamped with it. That is elegant
 * and it is enough right up to the moment somebody works a floor without ever
 * touching a drawer — a server carrying plates, a chef on the pass, a second
 * person on a busy counter sharing one till. None of them has an open drawer,
 * so none of them has recorded hours, and the business asking "who was on last
 * Friday" has only a list of boxes.
 *
 * So attendance is its own table and the drawer stays what it is. A shift here
 * neither opens a drawer nor needs one; the two are read together where a
 * question wants both.
 *
 * **`terminalId` is the auditable part.** Recording which till somebody punched
 * in at is what makes a punch evidence rather than an assertion — the reference
 * puts the terminal on its attendance rows for exactly that reason, and a clock
 * that could be operated from anywhere is a clock that gets operated from the
 * car park.
 *
 * **`endedBy` is separate from `userId`.** Somebody who forgets to clock out
 * gets closed off by a manager, and which of those happened is the whole
 * difference between a correction and a timesheet.
 *
 * Here rather than in an HR module, and deliberately: this is a punch at a
 * till, which is a thing the till knows and nothing else does. A payroll module
 * reads it the way Accounting reads the day's takings — see the rule about
 * designing every module so another can consume what it produces.
 */
export const shifts = pos.table(
  "shifts",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    userId: text("user_id").notNull(),
    /** Which till they punched in at. The thing that makes it evidence. */
    terminalId: text("terminal_id"),
    startedAt: timestamp("started_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    endedAt: timestamp("ended_at", { withTimezone: true }),
    /**
     * Who ended it, where that was not them.
     *
     * Null when somebody clocked themselves out, which is the ordinary case. A
     * name here means a shift was closed off for them — forgotten, or left
     * running overnight — and a timesheet that cannot tell those apart is one
     * nobody can be held to.
     */
    endedBy: text("ended_by"),
    /** Why it was closed off, where somebody else did it. */
    note: text("note"),
  },
  (t) => [
    index("pos_shifts_org_idx").on(t.organizationId, t.startedAt),
    // Nobody is on two shifts at once. Partial, so a history of closed ones
    // does not stop somebody clocking in tomorrow.
    uniqueIndex("pos_shifts_one_open")
      .on(t.organizationId, t.userId)
      .where(sql`ended_at IS NULL`),
  ],
);

export type Shift = typeof shifts.$inferSelect;
