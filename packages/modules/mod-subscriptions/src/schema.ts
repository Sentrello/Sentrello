import { organizations } from "@sentrello/db";
import {
  bigint,
  boolean,
  index,
  integer,
  isNull,
  jsonb,
  pgSchema,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from "@sentrello/db/orm";

/**
 * Dunning — what happens when a subscription's payment does not arrive.
 *
 * Its own Postgres schema, the way the Newsletter and the Shop have one: these
 * tables belong to this module, and dropping the module should not leave
 * orphans scattered through `public`.
 *
 * The subscription itself stays a `recurringProfiles` row in the platform's
 * own tables — that is the deal the module makes ("what lapsing does: these
 * screens go, and nothing else"). What lives here is only the module's own
 * bookkeeping about a collection in progress: which invoice, what has been
 * tried, and when the next attempt falls.
 */
export const subscriptionsSchema = pgSchema("subscriptions");

/**
 * One collection cycle: one unpaid invoice being chased to a conclusion.
 *
 * A cycle ends in exactly one of three ways, and `state` names them:
 *
 *   collecting → recovered   the invoice was paid, the subscription stands
 *   collecting → exhausted   the schedule ran out unpaid; the subscription is
 *                            parked (status "unpaid", active=false) and bills
 *                            no further periods until somebody revives it
 *   collecting → cancelled   the subscription was cancelled mid-cycle, which
 *                            makes chasing it a different conversation —
 *                            an ordinary overdue invoice, not a save
 *
 * `invoiceId` is unique: an invoice is chased through at most one cycle, ever.
 * That single constraint is what makes the nightly job safe to re-run — a
 * second worker, a replayed job or a clock that jumped cannot open a second
 * cycle for the same debt and mail the customer twice.
 */
export const dunningCycles = subscriptionsSchema.table(
  "dunning_cycles",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    /** The subscription in trouble — a `recurringProfiles` row. */
    profileId: uuid("profile_id").notNull(),
    /** The invoice that went unpaid. One cycle per invoice, ever. */
    invoiceId: uuid("invoice_id").notNull(),
    /** collecting | recovered | exhausted | cancelled */
    state: text("state").notNull().default("collecting"),
    startedAt: timestamp("started_at").defaultNow().notNull(),
    /** When the next scheduled attempt falls. Null once the cycle is closed. */
    nextAttemptAt: timestamp("next_attempt_at"),
    /**
     * Everything that has been tried, oldest first.
     *
     * `emailed` is false when nothing went out — no address on the contact, or
     * no mail configured on the instance — so the screen can say "we tried and
     * could not tell them", which is a different fact from "we told them".
     */
    attempts: jsonb("attempts")
      .$type<
        {
          /** notice | retry | final | manual */
          kind: string;
          at: string;
          emailed: boolean;
          to?: string;
        }[]
      >()
      .notNull(),
    closedAt: timestamp("closed_at"),
  },
  (t) => [
    index("dunning_cycles_org_idx").on(t.organizationId),
    index("dunning_cycles_profile_idx").on(t.profileId),
    unique("dunning_cycles_invoice_uniq").on(t.invoiceId),
  ],
);

/**
 * The cadence a business chases on. One row per organization; absent means
 * the defaults in `dunning.ts`, so an instance that never opens the settings
 * still dunns sensibly.
 */
export const dunningSettings = subscriptionsSchema.table(
  "dunning_settings",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .unique()
      .references(() => organizations.id, { onDelete: "cascade" }),
    /**
     * How many days an invoice may sit unpaid after being raised before it
     * counts as a failed payment and the cycle opens.
     */
    startAfterDays: integer("start_after_days").notNull(),
    /**
     * Days after the cycle opens on which to try again, strictly increasing.
     * The last entry is the final notice: still unpaid there, the schedule is
     * exhausted and the subscription parks.
     */
    retryDays: jsonb("retry_days").$type<number[]>().notNull(),
  },
  (t) => [index("dunning_settings_org_idx").on(t.organizationId)],
);

/**
 * A discount on a subscription: the Shop's discount vocabulary, applied to a
 * recurring profile.
 *
 * Same shapes as the Shop because they are the same promise — `percent`
 * (value in basis points) and `fixed` (value in cents off each period's
 * bill). What is different is duration, which a one-off order never needed:
 * `periods` is how many invoices the discount covers, and null is forever.
 * "10% off for life" is percent/forever; "5.00 off the first three months"
 * is fixed/3.
 *
 * ## How it reaches the invoice
 *
 * The scheduler bills `unitPriceCents × quantity` and knows nothing about
 * discounts, so the discount is applied where the scheduler will find it:
 * the profile's own price. Granting writes the discounted unit price onto
 * the profile and keeps the list price here; expiry writes the list price
 * back. The invoice, the email that carries it and the pay link are then
 * right at the moment they are made — a discount bolted on after the raise
 * would race the auto-send and mail somebody the wrong bill.
 *
 * That decides the open questions:
 *
 * - **Mid-cycle**: a discount takes effect from the next invoice, never the
 *   one already raised — the same rule as a plan change, and `appliedFrom`
 *   (the profile's `nextRunAt` at grant) records where counting starts.
 * - **Expiry**: after `periods` invoices have been raised at the discounted
 *   price, the nightly job restores the list price, so the next invoice is
 *   full price. If somebody changed the price by hand in the meantime, their
 *   price stands and the discount merely ends (`superseded`).
 * - **Presentation**: the invoice shows the price the customer actually
 *   pays; the discount's story lives on the subscription screen and in the
 *   ledger's Sales Discounts account.
 */
export const subscriptionDiscounts = subscriptionsSchema.table(
  "discounts",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    /** The subscription discounted — a `recurringProfiles` row. */
    profileId: uuid("profile_id").notNull(),
    /** percent | fixed — the Shop's kinds, minus shipping. */
    kind: text("kind").notNull(),
    /**
     * What the discount is attached to: `plan` or `customer`.
     *
     * Two discounts that look identical on a screen end differently when the
     * subscriber moves. An introductory rate — "first three months of the
     * Silver plan at 20% off" — is an offer *on that plan*, and a customer
     * who leaves the plan has left the offer. A goodwill discount — "10% off
     * for the trouble we caused you" — was given to the person, and moving
     * them onto a different plan is not the business withdrawing an apology.
     *
     * Storing which kind it is means neither has to be guessed at. `plan` is
     * the default because it is what an offer usually is, and because it is
     * the more careful answer: a discount that ends too early is a
     * conversation, and one that never ends is money leaving quietly for
     * years.
     */
    follows: text("follows").notNull().default("plan"),
    /** Basis points for a percentage, cents per period for a fixed amount. */
    value: integer("value").notNull(),
    /** How many invoices it covers. Null is forever. */
    periods: integer("periods"),
    /** The agreed price before the discount — what expiry restores. */
    listUnitPriceCents: integer("list_unit_price_cents").notNull(),
    /** What the profile bills at while the discount stands. */
    appliedUnitPriceCents: integer("applied_unit_price_cents").notNull(),
    /** Exactly what comes off each period's invoice, in cents. */
    perPeriodCents: integer("per_period_cents").notNull(),
    /** Periods starting here or later are discounted ones. */
    appliedFrom: timestamp("applied_from").notNull(),
    startedAt: timestamp("started_at").defaultNow().notNull(),
    /** Null while the discount stands. */
    endedAt: timestamp("ended_at"),
    /** expired | removed | superseded — how it came to an end. */
    endReason: text("end_reason"),
  },
  (t) => [
    index("subscription_discounts_org_idx").on(t.organizationId),
    index("subscription_discounts_profile_idx").on(t.profileId),
    /**
     * One standing discount per subscription. Two would need an ordering
     * nobody agreed to, and the Shop's chain-of-discounts answer belongs to
     * baskets, not to a price that persists for months.
     */
    uniqueIndex("subscription_discounts_open_uniq")
      .on(t.profileId)
      .where(isNull(t.endedAt)),
  ],
);

/**
 * Automatic collection — the card a subscription charges, and who said no.
 *
 * A subscription that raises an invoice and waits is not really a
 * subscription; the module's default is to charge the customer's saved card
 * when the invoice is raised. These tables carry the three facts that makes
 * safe: whose card is on file (and that they consented to it being kept),
 * which plans and subscriptions have been opted out of automatic collection,
 * and every charge that was ever attempted — the attempt log is the
 * idempotency guard as much as it is a record.
 */

/**
 * A card the customer put on file, through the processor's own page.
 *
 * **The card itself never touches this software.** The customer follows their
 * portal link to the processor's hosted save-a-card page, types the card into
 * the processor's form — which says, in the processor's own words, that it
 * will be saved and charged for future payments — and what comes back here is
 * two opaque references: the processor's customer and the vaulted method.
 * Completing that page is the consent, and `consentedAt` records when.
 *
 * One card per contact per mode, deliberately: the platform's payment account
 * is per-organization, a contact pays one business here, and a second card
 * would be a question ("which one?") with no screen to answer it. Saving
 * again replaces the card.
 *
 * `mode` matters more than it looks: a card vaulted under sandbox keys does
 * not exist under live keys, so a card only counts as "on file" when its mode
 * matches the payment account currently enabled. Flipping test to live means
 * customers save their cards again — correctly, since the live processor has
 * never seen them.
 */
export const cardsOnFile = subscriptionsSchema.table(
  "cards_on_file",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    /** Whose card — a platform contact. */
    contactId: uuid("contact_id").notNull(),
    /** stripe — the one processor that can charge off-session today. */
    provider: text("provider").notNull().default("stripe"),
    /** test | live — must match the payment account in use to count. */
    mode: text("mode").notNull(),
    /** The processor's customer object holding the vaulted card. */
    customerRef: text("customer_ref").notNull(),
    /** The vaulted payment method itself. */
    methodRef: text("method_ref").notNull(),
    /** For the screens: "visa ending 4242, expires 12/27". */
    brand: text("brand"),
    last4: text("last4"),
    expMonth: integer("exp_month"),
    expYear: integer("exp_year"),
    /** When the customer completed the processor's save-a-card page. */
    consentedAt: timestamp("consented_at").notNull(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (t) => [
    index("cards_on_file_org_idx").on(t.organizationId),
    unique("cards_on_file_contact_mode_uniq").on(t.contactId, t.mode),
  ],
);

/**
 * Who is billed by invoice instead. Presence of a row is the opt-out;
 * automatic collection needs no row, because it is the default and the point.
 *
 * Two kinds because the decision is made at two grains: a plan sold to
 * councils is invoiced for every subscriber it ever gains, and one particular
 * customer with purchase orders is invoiced without moving their plan. Either
 * row alone is enough to opt a subscription out.
 */
export const autopayOptOuts = subscriptionsSchema.table(
  "autopay_opt_outs",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    /** plan | subscription */
    kind: text("kind").notNull(),
    /** The billable item (plan) or recurring profile (subscription). */
    refId: uuid("ref_id").notNull(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (t) => [
    index("autopay_opt_outs_org_idx").on(t.organizationId),
    unique("autopay_opt_outs_uniq").on(t.kind, t.refId),
  ],
);

/**
 * Every charge ever attempted, exactly once per slot.
 *
 * `UNIQUE (invoice_id, attempt_key)` is the idempotency guard, in the
 * database where it survives crashes and concurrency: an invoice has one
 * `initial` slot (charged when it is raised) and one `retry-N` slot per step
 * of the dunning schedule, and a replayed job finds the slot taken. The row
 * is claimed *before* the processor is called, so a run that dies mid-charge
 * leaves a `charging` row behind — which blocks any further automatic
 * attempt on that invoice until the outcome is settled, because "we do not
 * know whether the money moved" must never be answered by charging again.
 */
export const chargeAttempts = subscriptionsSchema.table(
  "charge_attempts",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    profileId: uuid("profile_id").notNull(),
    invoiceId: uuid("invoice_id").notNull(),
    /** initial | retry-N — which slot of the invoice's schedule this is. */
    attemptKey: text("attempt_key").notNull(),
    /** charging | succeeded | failed */
    state: text("state").notNull().default("charging"),
    /** The processor's payment intent, once it names one. */
    reference: text("reference"),
    /** What was asked for — the invoice's balance due at the time. */
    amountCents: integer("amount_cents").notNull(),
    /** The processor's refusal, verbatim, for the screens. */
    error: text("error"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    settledAt: timestamp("settled_at"),
  },
  (t) => [
    index("charge_attempts_org_idx").on(t.organizationId),
    index("charge_attempts_invoice_idx").on(t.invoiceId),
    unique("charge_attempts_invoice_key_uniq").on(t.invoiceId, t.attemptKey),
  ],
);

/**
 * How this business changes what a subscriber pays, mid-cycle.
 *
 * One row per organization; absent means the default in `proration.ts`, so an
 * instance that never opens the settings still behaves predictably.
 *
 * The stored value is the business's own decision, not a processor's enum:
 * `next_period` (the default) means an upgrade, a downgrade or a quantity
 * change lands on the next renewal and nothing is charged today;
 * `immediate` means the difference for the rest of the period is settled now
 * — charged if they owe it, credited to their account if we do.
 */
export const subscriptionSettings = subscriptionsSchema.table(
  "settings",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .unique()
      .references(() => organizations.id, { onDelete: "cascade" }),
    /** next_period | immediate */
    prorationPolicy: text("proration_policy").notNull(),
    /**
     * Whether a subscription may be paused at all.
     *
     * **Off unless a business turns it on.** Pausing is a real feature and a
     * real liability: a paused subscriber pays nothing and keeps everything
     * their subscription carries — including a discount granted for keeping
     * it running, which is exactly what Sentrello's own founder pricing is.
     * A business that wants pausing switches it on knowing that; one that
     * never thinks about it is not quietly exposed to it.
     *
     * It governs both doors, because there are two and they must agree: the
     * business pausing a subscriber from the module's own screen, and the
     * subscriber pausing themselves from their portal link.
     *
     * James, 2026-09-20 — optional, and off for Sentrello.
     */
    allowPause: boolean("allow_pause").notNull().default(false),
  },
  (t) => [index("subscription_settings_org_idx").on(t.organizationId)],
);

/**
 * One mid-cycle change to what a subscriber pays, and the money it moved.
 *
 * The row is the idempotency guard, the way `charge_attempts` is for a charge
 * and `recurring_periods` is for a billed period: `UNIQUE (profile_id, key)`,
 * where the key is derived from the change itself — the target plan, price,
 * quantity and the period it lands in. A double-clicked confirm, a retried
 * request and two overlapping tabs all compute the same key, so the second
 * one finds the slot taken and answers with what the first one did.
 *
 * Deliberately never taken over. A claim whose invoice never appeared is a
 * run that died between the two, and the screen shows it for a person to
 * settle; finishing it automatically would need the raise itself to carry a
 * key, and "we do not know whether the money moved" must never be answered by
 * moving it again.
 */
export const planChanges = subscriptionsSchema.table(
  "plan_changes",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    /** The subscription changed — a `recurringProfiles` row. */
    profileId: uuid("profile_id").notNull(),
    /** Derived from the change; see the note above. */
    key: text("key").notNull(),
    /** immediate | next_period */
    when: text("when").notNull(),
    /** pending until the money has moved (or been decided as nothing). */
    state: text("state").notNull().default("pending"),
    /** What they were on, in case the plan is renamed or withdrawn later. */
    fromUnitPriceCents: integer("from_unit_price_cents").notNull(),
    fromQuantity: integer("from_quantity").notNull(),
    toUnitPriceCents: integer("to_unit_price_cents").notNull(),
    toQuantity: integer("to_quantity").notNull(),
    /** Net of tax, signed: positive is owed to the business. */
    netCents: integer("net_cents").notNull(),
    taxCents: integer("tax_cents").notNull(),
    totalCents: integer("total_cents").notNull(),
    /** The invoice raised for a change they owe for. */
    invoiceId: uuid("invoice_id"),
    /** What was put on their account for a change we owe them for. */
    creditCents: integer("credit_cents"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    appliedAt: timestamp("applied_at"),
  },
  (t) => [
    index("plan_changes_org_idx").on(t.organizationId),
    index("plan_changes_profile_idx").on(t.profileId),
    unique("plan_changes_profile_key_uniq").on(t.profileId, t.key),
  ],
);

// ---------------------------------------------------------------------------
// Metered billing — a subscription that bills for what somebody used
// ---------------------------------------------------------------------------

/**
 * A thing this business counts: API calls, gigabytes, seats, SMS.
 *
 * Called a meter rather than a unit, deliberately. `unit` is already a column
 * on every invoice line — "piece", "hour", "subscription" — and two meanings of
 * one word in one schema is how somebody reads the wrong one. It is also what a
 * person calls it.
 *
 * `code` is what a script sends when it records a reading, so it is stable and
 * machine-shaped; `label` is what a customer reads on an invoice. One business
 * renaming "API calls" to "Requests" must not break the cron job that has been
 * posting `api-calls` for a year.
 */
export const meters = subscriptionsSchema.table(
  "meters",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    /** Lowercase, dashes: `api-calls`. What a reading names. */
    code: text("code").notNull(),
    /** What it is called on an invoice: "API calls". */
    label: text("label").notNull(),
    /**
     * What one of it is, for the invoice line's own unit column: "call",
     * "gigabyte", "seat". Singular, because the line says "1,240 calls" by
     * putting a number in front of it.
     */
    unit: text("unit").notNull().default("unit"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    archivedAt: timestamp("archived_at"),
  },
  (t) => [
    index("meters_org_idx").on(t.organizationId),
    // One code per business, so a reading naming one can only mean one thing.
    unique("meters_org_code_uniq").on(t.organizationId, t.code),
  ],
);

/**
 * What a plan charges for usage. One row is one charge on the invoice.
 *
 * A plan may carry several: a phone plan charging for minutes and for data is
 * two charges and two lines, each settled on its own clock. And **one charge may
 * price several meters together**, which matters most for a peak charge — "up to
 * 100 of bandwidth *and* up to 500 members, £5 a month" is one arrangement with
 * two limits and one price, and splitting it into two charges bills a business
 * inside both of them twice.
 *
 * **`measure` is the arithmetic, and it is the whole difference.**
 * - `total` sums the readings in the period and puts each meter through its own
 *   blocks: what they used. Calls, emails, gigabytes transferred.
 * - `peak` takes the highest reading of each meter and charges the flat amount of
 *   the tier whose every limit is satisfied: the most they had at once. Seats,
 *   concurrent connections, bandwidth.
 * - `cost` takes the amount from the readings themselves, for a service resold
 *   at a price that is not ours to work out. Forty endpoints at forty prices is
 *   not a tier table and never becomes one.
 *
 * **`pricing` only means anything for `total`**, and names which of the two
 * things a tier table can mean: `each_tier` prices each tier's own blocks —
 * graduated — and `top_tier` prices everything at the rate of the tier the
 * quantity reaches. Seven units against tiers of five at £2 then £1 is £12 the
 * first way and £7 the second, and nothing in the table shows which was meant.
 *
 * **Billed in arrear, always, and that is not a setting.** You cannot bill for
 * usage that has not happened. The invoice raised on a boundary carries the
 * recurring charge for the period starting and the usage for the period that
 * just ended.
 */
export const planUsage = subscriptionsSchema.table(
  "plan_usage",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    /** The plan — a `billableItems` row with a billing interval. */
    planItemId: uuid("plan_item_id").notNull(),
    /**
     * What this charge is called on the invoice, and what distinguishes two
     * charges on one plan. A plan metering minutes and data has two.
     */
    name: text("name").notNull(),
    /** total | peak | cost */
    measure: text("measure").notNull().default("total"),
    /** each_tier | top_tier. Ignored when `measure` is `peak` or `cost`. */
    pricing: text("pricing").notNull().default("each_tier"),
    /**
     * The tiers, cheapest first, as the pricing engine reads them.
     *
     * JSON rather than two more tables because a tier has no identity of its
     * own: it is a position in an ordered list that is always read and written
     * whole, never joined to, and never referred to from anywhere else. Rows
     * would buy a foreign key nobody points at and an ordering column to get
     * wrong.
     *
     * **A `total` tier's limit counts blocks, not units.** `blockSize: 10,
     * blocks: 100` covers a thousand units at that price. Read as units it
     * under-charges every tier whose block is bigger than one and spills the
     * rest into a dearer tier — a wrong invoice that adds up. Null is no limit,
     * which the last tier must have or usage above it has no price at all.
     *
     * A `peak` tier carries `limits` and one `blockCents` for the period
     * instead, and is reached only when every limit is satisfied.
     */
    tiers: jsonb("tiers")
      .$type<
        {
          blocks?: {
            meterId: string;
            blockSize: number;
            blocks: number | null;
            blockCents: number;
          }[];
          limits?: { meterId: string; max: number | null }[];
          blockCents?: number;
        }[]
      >()
      .notNull(),
    /**
     * What is included each period before anything is charged, in millionths.
     *
     * For a `cost` charge, where the allowance is an amount rather than a count.
     * A counted charge says the same thing with a first tier priced at nothing,
     * which is the natural shape there — so each measure has one way to express
     * an allowance rather than two that could disagree.
     *
     * **It does not roll over.** The machine is paid for whether or not anybody
     * used it, and an allowance that accumulated would let somebody who ignored
     * the service for a year spend the lot in an afternoon.
     */
    includedMicros: bigint("included_micros", { mode: "number" })
      .notNull()
      .default(0),
    /**
     * Below this, nothing is invoiced and the amount is carried.
     *
     * Card fees on a forty-cent charge cost more than the charge collects, and a
     * receipt for forty cents reads badly against a service somebody pays ten
     * pounds a month for. Nought means bill whatever there is.
     *
     * The carry needs no bookkeeping of its own: a period that bills nothing
     * claims nothing, so the window does not move and the next one covers both.
     * That falls out of the window being remembered rather than derived.
     */
    minimumCents: integer("minimum_cents").notNull().default(0),
    /**
     * How many periods an amount may be carried before it bills regardless.
     *
     * Carrying indefinitely is how a small kindness becomes an audit finding.
     */
    carryPeriods: integer("carry_periods").notNull().default(3),
    /**
     * This charge's own period: `subscription`, or one of the intervals.
     *
     * `subscription` settles on the renewal, which is the obvious answer and the
     * wrong one for an annual plan — a year of usage unbilled is a year of
     * somebody else's costs carried as exposure, and the customer gets one
     * alarming invoice instead of twelve ordinary ones. Any other value settles
     * on its own clock in the business's timezone whatever the subscription
     * bills on.
     *
     * Where a settlement lands on the same day as the renewal it goes onto that
     * invoice rather than beside it: two invoices on one day for one customer is
     * a support email.
     */
    billEvery: text("bill_every").notNull().default("subscription"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (t) => [
    index("plan_usage_org_idx").on(t.organizationId),
    index("plan_usage_plan_idx").on(t.planItemId),
    // One charge of a given name per plan. Two would be two invoice lines for
    // the same thing, each believing it was the only one.
    unique("plan_usage_plan_name_uniq").on(t.planItemId, t.name),
  ],
);

/**
 * What a subscription used, as whatever was counting it said.
 *
 * **`reference` is the whole defence against double billing**, and it matters
 * more here than almost anywhere else in this module: the caller is a script on
 * a schedule, every HTTP client retries, and a batch posted twice is a customer
 * charged twice for the same gigabytes. So a business sends an id of its own
 * with each batch — the day, a job run, a log offset — and the second attempt
 * loses in the database rather than in a comparison somebody wrote.
 *
 * `at` is a moment and not a day, because a peak is a moment: "the most seats
 * they had at once" is a question about instants. Which period it falls in is a
 * question about days, answered in the business's timezone where that matters.
 */
export const readings = subscriptionsSchema.table(
  "readings",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    /** The subscription this was used by — a `recurringProfiles` row. */
    profileId: uuid("profile_id").notNull(),
    meterId: uuid("meter_id")
      .notNull()
      .references(() => meters.id, { onDelete: "cascade" }),
    /** Whole units. See the note on fractional readings in the design note. */
    quantity: integer("quantity").notNull(),
    /**
     * What this one cost, in millionths, where the price is not ours to work out.
     *
     * Only for a `cost` meter, and null on every other kind. Millionths rather
     * than cents because a resold call can cost a fraction of a penny and a
     * thousand of them must add up to what was actually spent: rounding each
     * reading to the cent would lose most of the charge on the small ones and
     * all of it on some. The invoice is still cents — the sub-cent part of a
     * period's total is carried onto the next charge, so what is billed plus
     * what is still owed always equals what was recorded.
     */
    amountMicros: bigint("amount_micros", { mode: "number" }),
    at: timestamp("at").notNull(),
    /** The caller's own id for the batch this came in. */
    reference: text("reference").notNull(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (t) => [
    index("readings_org_idx").on(t.organizationId),
    // The lookup the pricing does: one subscription, one meter, a window.
    index("readings_window_idx").on(t.profileId, t.meterId, t.at),
    unique("readings_org_reference_uniq").on(
      t.organizationId,
      t.reference,
      t.meterId,
    ),
  ],
);

/**
 * What was billed for a meter, and the arithmetic that got there.
 *
 * One row per usage line raised, carrying the tier-by-tier working. "Why is
 * this £21.40" is a question asked a year later, by somebody who was not there,
 * about a tier table that has since been edited — so the answer is kept at the
 * time rather than recomputed from a plan that has moved on. The same reason
 * the recurring price is copied onto the subscription.
 *
 * It is also the claim: `UNIQUE (profile_id, meter_id, period_start)` means a
 * period's usage for a meter can be billed once, in the database, under
 * concurrency, after a crash, for ever — the same defence `recurring_periods`
 * gives the recurring charge, and written in the same transaction as the
 * invoice it belongs to.
 */
export const usagePeriods = subscriptionsSchema.table(
  "usage_periods",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    profileId: uuid("profile_id").notNull(),
    /** The charge on the plan this settles — a `planUsage` row. */
    planUsageId: uuid("plan_usage_id").notNull(),
    /** The period the usage was in — both ends are days. */
    periodStart: timestamp("period_start").notNull(),
    periodEnd: timestamp("period_end").notNull(),
    /**
     * What the readings came to, per meter: the sum, or the peak.
     *
     * A map rather than a number, because one charge may price several meters
     * and "1,010 minutes and 1,100 megabytes" is the answer to what was billed.
     */
    quantities: jsonb("quantities").$type<Record<string, number>>().notNull(),
    /** Net of tax, in cents. */
    amountCents: integer("amount_cents").notNull(),
    /**
     * The sub-cent part of this period's total, not billed, carried forward.
     *
     * Added into the next charge for this meter. Flooring to the cent in the
     * customer's favour and then forgetting the remainder would quietly lose a
     * fraction of every period's charge — on millions of small calls, always in
     * the same direction.
     */
    remainderMicros: bigint("remainder_micros", { mode: "number" })
      .notNull()
      .default(0),
    /** The tier-by-tier working, as the engine produced it. */
    workings: jsonb("workings")
      .$type<
        {
          tier: number;
          meterId: string;
          quantity: number;
          blockSize: number;
          blocks: number;
          blockCents: number;
          amountCents: number;
        }[]
      >()
      .notNull(),
    /** The invoice it went onto. */
    invoiceId: uuid("invoice_id"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (t) => [
    index("usage_periods_org_idx").on(t.organizationId),
    unique("usage_periods_period_uniq").on(
      t.profileId,
      t.planUsageId,
      t.periodStart,
    ),
  ],
);
