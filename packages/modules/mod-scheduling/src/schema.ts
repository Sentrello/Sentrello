import { organizations } from "@sentrello/db";
import {
  boolean,
  index,
  integer,
  jsonb,
  pgSchema,
  text,
  timestamp,
  unique,
  uuid,
} from "@sentrello/db/orm";

/**
 * This module's own tables, in their own Postgres schema.
 *
 * They lived in `public` until 24 September 2026, mixed in with core's
 * invoices and contacts. Sold as Booking; the identifier stays `scheduling`. The names were already prefixed, which
 * reads like a boundary and is not one: uninstalling has to be a single
 * statement against something Postgres enforces — DROP SCHEMA
 * scheduling CASCADE and this module's own migrations table — rather
 * than a hand-kept list of table names that goes stale the first time
 * somebody adds one and forgets.
 *
 * The move is additive: a fresh install creates them in `public` and moves
 * them in the same boot, on empty tables.
 */
export const schedulingSchema = pgSchema("scheduling");
const pgTable = schedulingSchema.table;

/**
 * Per-instance scheduling configuration.
 *
 * The timezone lives here rather than being inferred from the server: a
 * business in Denver on a droplet in Frankfurt still opens at nine Denver time,
 * and inferring it from the host is how bookings end up at 3am.
 */
export const schedulingSettings = pgTable("scheduling_settings", {
  organizationId: text("organization_id")
    .primaryKey()
    .references(() => organizations.id, { onDelete: "cascade" }),
  timeZone: text("time_zone").notNull().default("UTC"),
  /** minimum notice before a customer may book */
  leadTimeMinutes: integer("lead_time_minutes").notNull().default(120),
  /** how far ahead the public page will offer */
  horizonDays: integer("horizon_days").notNull().default(60),
  /** domains permitted to embed the booking widget; empty means same-origin */
  allowedOrigins: jsonb("allowed_origins")
    .$type<string[]>()
    .notNull()
    .default([]),
  /**
   * The postcodes this business will travel to.
   *
   * Empty is everywhere, which is what an instance starts as. A service marked
   * as needing an address is checked against this before the booking is taken,
   * so a job ninety miles outside the patch is refused at the point somebody
   * asks for it rather than at eight the next morning.
   */
  serviceAreaCodes: jsonb("service_area_codes")
    .$type<string[]>()
    .notNull()
    .default([]),
  notifyEmail: text("notify_email"),
  /** how long before an appointment the customer is reminded; 0 disables it */
  reminderHoursBefore: integer("reminder_hours_before").notNull().default(24),
  /**
   * Bearer of the subscribable .ics URL. Null until someone asks for the feed,
   * so an instance that never uses it has nothing to leak; rotating it revokes
   * every calendar that was subscribed.
   */
  calendarToken: text("calendar_token"),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
});

/** What can be booked, and for how long. */
export const services = pgTable(
  "scheduling_services",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    description: text("description"),
    durationMinutes: integer("duration_minutes").notNull(),
    /** time needed afterwards — travel, cleanup — not offered to the customer */
    bufferMinutes: integer("buffer_minutes").notNull().default(0),
    /** And before it: the walk from the car park is not the appointment. */
    bufferBeforeMinutes: integer("buffer_before_minutes").notNull().default(0),
    /**
     * The hours this one is bookable in.
     *
     * Null keeps the old behaviour exactly — the business's opening hours —
     * so an instance that never opens this screen books exactly as it did.
     */
    scheduleId: uuid("schedule_id"),
    /**
     * How much warning is needed, for this one rather than for everything.
     *
     * A haircut can be booked for this afternoon; a survey needs three days.
     * Null follows the business's own lead time.
     */
    minimumNoticeMinutes: integer("minimum_notice_minutes"),
    /**
     * How far ahead it can be booked.
     *
     * A rolling window ("the next 30 days") is what most businesses mean; a
     * fixed range is for a course or a season that ends on a date.
     */
    rollingDays: integer("rolling_days"),
    windowStartsOn: text("window_starts_on"),
    windowEndsOn: text("window_ends_on"),
    /** Booked but not agreed until somebody says yes. */
    requiresConfirmation: boolean("requires_confirmation")
      .notNull()
      .default(false),
    /** Where it happens: in person, phone, video, or somewhere the business says. */
    locationKind: text("location_kind").notNull().default("in_person"),
    locationDetail: text("location_detail"),
    /**
     * Whether this one happens at the customer's address.
     *
     * On, the booking page asks for the address and refuses postcodes outside
     * the business's area. Off — every service that existed before this —
     * nothing is asked and nothing is refused.
     */
    checkServiceArea: boolean("check_service_area").notNull().default(false),
    /** how far apart start times are offered; null means back-to-back */
    stepMinutes: integer("step_minutes"),
    priceCents: integer("price_cents").notNull().default(0),
    /**
     * How many people can take the same time.
     *
     * One is an appointment: the hour is yours and nobody else is offered it.
     * Twelve is a class, a workshop, a guided walk — the time stays on the page
     * until the twelfth person takes it, and everybody who booked gets the same
     * hour.
     *
     * Default one, so every service that existed before this column behaves
     * exactly as it did. The hour is occupied for *everything else* either way:
     * a class of twelve is still one hour the business cannot also do a survey
     * in, which is why capacity is compared within the service rather than
     * across the diary.
     */
    seats: integer("seats").notNull().default(1),
    /**
     * What happens to the price when somebody books.
     *
     * `none` is every service that existed before this column: the price is
     * shown, and the business bills however it already did. `invoice` raises
     * an invoice in Invoicing the moment the booking is taken.
     *
     * Invoicing owns money on this platform — one place a card is taken, one
     * answer to what was earned — so this raises a document it understands
     * rather than growing a checkout of its own.
     */
    paymentMode: text("payment_mode").notNull().default("none"),
    /** Which named rate the price is charged at. Null is untaxed. */
    taxDefinitionId: uuid("tax_definition_id"),
    active: boolean("active").notNull().default(true),
    /** false keeps it internal: staff can book it, the public page cannot */
    publicBookable: boolean("public_bookable").notNull().default(true),
    /**
     * Booking the whole course at once.
     *
     * Six weekly physio sessions, a month of Tuesday lessons: the customer
     * picks one time and gets the series. Zero means it is not offered, which
     * is the default — most appointments are one appointment.
     */
    /**
     * Who does it, when more than one person can.
     *
     * single — whoever the business assigns afterwards, as before.
     * round_robin — the customer books a time and gets whoever is free.
     * collective — everybody has to be free, because they all attend.
     */
    assignment: text("assignment").notNull().default("single"),
    recurringMax: integer("recurring_max").notNull().default(0),
    /** weekly | fortnightly | monthly */
    recurringInterval: text("recurring_interval").notNull().default("weekly"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (t) => [index("scheduling_services_org_idx").on(t.organizationId)],
);

/**
 * A named set of hours, reusable across event types.
 *
 * The reference's availability schedules, and the reason they exist: a business does
 * not have one set of opening hours. Consultations are Tuesday and Thursday
 * mornings, site visits are all day Friday, and the person who does both keeps
 * one calendar. Hours attached to the business can only ever say one thing.
 *
 * A schedule with no timezone follows the business's. One with its own is for
 * somebody who works elsewhere, which is the case that makes a booking system
 * either trustworthy or useless.
 */
export const schedules = pgTable(
  "scheduling_schedules",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    /** IANA, or null to follow the business's own. */
    timeZone: text("time_zone"),
    /** Whose it is. Null is the business's. */
    ownerUserId: text("owner_user_id"),
    /** What a new event type gets when nobody chooses. */
    isDefault: boolean("is_default").notNull().default(false),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (t) => [index("scheduling_schedules_org_idx").on(t.organizationId)],
);

/**
 * One stretch of a weekday inside a schedule.
 *
 * Several per day on purpose: "9–12 and 2–5" is a lunch break, and a system
 * that can only hold one interval a day either books somebody through their
 * lunch or loses the afternoon.
 */
export const scheduleIntervals = pgTable(
  "scheduling_schedule_intervals",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    /*
     * The schedule owns the interval, and until 2026-09-28 nothing said so.
     * This table carries no `organization_id` — it belongs to the schedule,
     * which belongs to the business — so the sweep that keyed every business
     * table to `organizations` on the 27th passed it over, and closing a
     * business deleted the schedules and left the hours behind: rows pointing
     * at a schedule id that resolves to nothing, which no query reaches and
     * no sweep walking by organization can see.
     */
    scheduleId: uuid("schedule_id")
      .notNull()
      .references(() => schedules.id, { onDelete: "cascade" }),
    /** 0 = Sunday … 6 = Saturday */
    weekday: integer("weekday").notNull(),
    startsAt: text("starts_at").notNull(), // "09:00"
    endsAt: text("ends_at").notNull(), // "12:00"
  },
  (t) => [
    index("scheduling_schedule_intervals_idx").on(t.scheduleId, t.weekday),
  ],
);

/**
 * One date that does not follow the pattern.
 *
 * Christmas Eve, a half-day before a bank holiday, the Saturday somebody is
 * opening specially. Closed or a different set of hours — both are "this date
 * is not what the week says", and a business will hit the second within a
 * month of using the first.
 */
export const dateOverrides = pgTable(
  "scheduling_date_overrides",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    // Same shape, same omission, same key: an override with no schedule is a
    // closed Christmas Eve belonging to nobody's calendar.
    scheduleId: uuid("schedule_id")
      .notNull()
      .references(() => schedules.id, { onDelete: "cascade" }),
    /** A local date in the schedule's timezone: "2026-12-24". */
    onDate: text("on_date").notNull(),
    /** Shut, whatever the week says. */
    closed: boolean("closed").notNull().default(false),
    startsAt: text("starts_at"),
    endsAt: text("ends_at"),
  },
  (t) => [
    unique("scheduling_date_overrides_unique").on(
      t.scheduleId,
      t.onDate,
      t.startsAt,
    ),
    index("scheduling_date_overrides_idx").on(t.scheduleId, t.onDate),
  ],
);

/** Opening hours, as wall-clock times in the organisation's timezone. */
export const businessHours = pgTable(
  "scheduling_business_hours",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    /** 0 = Sunday … 6 = Saturday */
    weekday: integer("weekday").notNull(),
    opensAt: text("opens_at").notNull(), // "09:00"
    closesAt: text("closes_at").notNull(), // "17:00"
  },
  (t) => [index("scheduling_hours_org_idx").on(t.organizationId, t.weekday)],
);

/** Holidays, sickness, or a blocked afternoon. */
export const timeOff = pgTable(
  "scheduling_time_off",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    /** null blocks the whole business rather than one person */
    userId: text("user_id"),
    startsAt: timestamp("starts_at").notNull(),
    endsAt: timestamp("ends_at").notNull(),
    reason: text("reason"),
  },
  (t) => [index("scheduling_time_off_org_idx").on(t.organizationId)],
);

/**
 * What the business needs to know before the appointment.
 *
 * The reference's booking questions. A dog groomer needs the breed, a garage needs
 * the registration, a physio needs to know what hurts — and the alternative to
 * asking on the form is a phone call the next morning, which is the thing this
 * module exists to remove.
 *
 * Per service rather than per business: the questions for a first consultation
 * are not the questions for a follow-up.
 */
export const bookingQuestions = pgTable(
  "scheduling_questions",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    serviceId: uuid("service_id").notNull(),
    label: text("label").notNull(),
    /** text | textarea | select | checkbox | phone */
    kind: text("kind").notNull().default("text"),
    /** What a select offers. */
    options: jsonb("options").$type<string[]>(),
    required: boolean("required").notNull().default(false),
    position: integer("position").notNull().default(0),
  },
  (t) => [
    index("scheduling_questions_service_idx").on(t.serviceId, t.position),
  ],
);

/**
 * The people who can take a booking for one service.
 *
 * The reference's round-robin and collective events. Two shapes with one table: for
 * round robin the customer books a time and gets whoever is free, which is how
 * a clinic with three physios sells; for collective everybody has to be free,
 * because they all attend.
 *
 * A host is a platform user — the Users module owns who works here, and a
 * booking module keeping its own list of staff is a second place to forget
 * somebody who left.
 */
export const serviceHosts = pgTable(
  "scheduling_service_hosts",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    serviceId: uuid("service_id").notNull(),
    userId: text("user_id").notNull(),
    /** Their own hours, when they do not keep the business's. */
    scheduleId: uuid("schedule_id"),
    /** Lower goes first when two are equally free. */
    priority: integer("priority").notNull().default(0),
  },
  (t) => [
    unique("scheduling_service_hosts_unique").on(t.serviceId, t.userId),
    index("scheduling_service_hosts_service_idx").on(t.serviceId),
  ],
);

/**
 * Somebody's own calendar, subscribed to.
 *
 * The other direction from the feed this module publishes, and the one that
 * stops a double booking: the school run, the dentist, the meeting somebody
 * else organised. A URL rather than OAuth because every calendar publishes one
 * — Google's secret iCal address, Outlook's published calendar, Apple's public
 * URL — and it needs no app to register, no client secret on a customer's
 * server, and nothing that expires.
 */
export const calendarFeeds = pgTable(
  "scheduling_calendar_feeds",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    /** Whose diary it is. Null blocks the whole business. */
    userId: text("user_id"),
    name: text("name").notNull(),
    /** https only: it is fetched by the server on a schedule. */
    url: text("url").notNull(),
    active: boolean("active").notNull().default(true),
    lastFetchedAt: timestamp("last_fetched_at"),
    /** What went wrong last time, so a silent feed is visible. */
    lastError: text("last_error"),
    /** How many busy blocks came back, for the same reason. */
    lastCount: integer("last_count"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (t) => [index("scheduling_calendar_feeds_org_idx").on(t.organizationId)],
);

/**
 * What those calendars say is taken.
 *
 * Cached rather than fetched while somebody waits: a booking page must not
 * depend on Google answering, and an outage that made every slot look free
 * would be worse than one that made the page slow.
 */
export const externalBusy = pgTable(
  "scheduling_external_busy",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    feedId: uuid("feed_id").notNull(),
    userId: text("user_id"),
    startsAt: timestamp("starts_at").notNull(),
    endsAt: timestamp("ends_at").notNull(),
  },
  (t) => [
    index("scheduling_external_busy_when_idx").on(t.organizationId, t.startsAt),
    index("scheduling_external_busy_feed_idx").on(t.feedId),
  ],
);

export const bookings = pgTable(
  "scheduling_bookings",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    serviceId: uuid("service_id").notNull(),
    /** the CRM record; created from the booking if the email is new */
    contactId: uuid("contact_id"),
    /** who is doing it, when the business assigns someone */
    staffUserId: text("staff_user_id"),

    startsAt: timestamp("starts_at").notNull(),
    endsAt: timestamp("ends_at").notNull(),
    status: text("status").notNull().default("confirmed"), // pending|confirmed|cancelled|completed|no_show
    /**
     * The customer's own link to this booking.
     *
     * How somebody reschedules or cancels without an account, which is the
     * difference between a booking system and a form that sends an email.
     */
    manageToken: text("manage_token"),
    /** What it was moved from, so the history is not lost in an overwrite. */
    rescheduledFrom: timestamp("rescheduled_from"),
    /** What they answered, keyed by question id. */
    answers: jsonb("answers").$type<Record<string, string | boolean>>(),
    /**
     * The course this appointment belongs to.
     *
     * Six weekly sessions are six bookings — each can be moved or missed on
     * its own, which is what actually happens — held together by an id so the
     * customer can cancel the rest in one press.
     */
    seriesId: uuid("series_id"),
    /** Which one of the series this is, from 1. */
    seriesIndex: integer("series_index"),
    /** Everybody attending, when the whole team does. */
    hostUserIds: jsonb("host_user_ids").$type<string[]>(),

    customerName: text("customer_name").notNull(),
    customerEmail: text("customer_email"),
    customerPhone: text("customer_phone"),
    /** Where to go, for the services that go somewhere. */
    customerAddress: text("customer_address"),
    customerPostcode: text("customer_postcode"),
    notes: text("notes"),

    /** public means a customer booked it themselves */
    source: text("source").notNull().default("public"),
    /**
     * The invoice this booking raised, when the service charges.
     *
     * Stored so the confirmation can link to it and so a second attempt cannot
     * raise a second invoice for the same appointment — which is the failure
     * that turns a booking system into a billing complaint.
     */
    invoiceId: uuid("invoice_id"),
    /**
     * Why the invoice this booking owed was not raised, and when that was.
     *
     * Raising one is never allowed to fail the booking, so a refusal — no
     * exchange rate for the currency, a closed period — went to the server
     * log and nowhere else. The appointment stood, the bill did not, and
     * nobody could tell. Kept on the row so the diary can say so and offer to
     * try again; cleared the moment an invoice is raised.
     */
    invoiceError: text("invoice_error"),
    invoiceFailedAt: timestamp("invoice_failed_at"),
    /** set once a reminder has gone out, so it goes out exactly once */
    reminderSentAt: timestamp("reminder_sent_at"),
    cancelledAt: timestamp("cancelled_at"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (t) => [
    index("scheduling_bookings_org_idx").on(t.organizationId),
    index("scheduling_bookings_when_idx").on(t.organizationId, t.startsAt),
    // A contact's bookings, on their account page and their CRM record.
    index("scheduling_bookings_contact_idx").on(t.organizationId, t.contactId),
    /*
     * The customer's own link, which is looked up by nothing else.
     *
     * Every visit to a manage page was a sequential scan of every booking the
     * business has ever taken, and that page draws a fortnight of availability
     * behind it — so the cheapest request to make a lot of was also one of the
     * most expensive to answer, on a route with no account in front of it.
     */
    index("scheduling_bookings_manage_idx").on(t.manageToken),
  ],
);

/**
 * A link that books something the public page does not offer.
 *
 * The reference calls these private links, and the need is ordinary: a service is
 * marked internal so it does not appear on the booking page, and then one
 * customer has to be able to book it anyway. The alternative is publishing it
 * to everybody for an afternoon, which is how the wrong people book the thing
 * that was not for them.
 *
 * A link may expire on a date, or be good for a fixed number of uses, or
 * neither. Both together is a rule nobody can predict the behaviour of, so a
 * link with a date ignores the count — the same choice the reference makes.
 */
export const privateLinks = pgTable(
  "scheduling_private_links",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    serviceId: uuid("service_id").notNull(),
    /** The whole credential, in the URL. Long enough that guessing is not one. */
    token: text("token").notNull().unique(),
    /** What it is for, so a list of links is not a list of tokens. */
    label: text("label"),
    expiresAt: timestamp("expires_at"),
    /**
     * How many bookings it may take. Null is unlimited.
     *
     * Counted up rather than down, and incremented by the same statement that
     * checks it — two people opening the last use of a link at once is the
     * ordinary case for a link sent to a family, not a rare one.
     */
    maxUses: integer("max_uses"),
    usedCount: integer("used_count").notNull().default(0),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (t) => [
    index("scheduling_private_links_service_idx").on(t.serviceId),
    index("scheduling_private_links_org_idx").on(t.organizationId),
  ],
);

/**
 * What has happened to a booking.
 *
 * The question a business asks about an appointment that went wrong is never
 * "what does it say now" — it is "who moved it, and when did they tell us".
 * The row itself cannot answer that: it is overwritten every time somebody
 * changes their mind.
 *
 * **No foreign key to the booking, deliberately.** A trail that disappears
 * with the thing it describes is not a trail. When a booking is deleted this
 * outlives it, and the id is kept as a plain column so it can.
 *
 * The actor is a string rather than a user id for the same reason: half of
 * these are the customer, who has no account, and a staff member who leaves
 * should not take the record of what they did with them.
 */
export const bookingEvents = pgTable(
  "scheduling_booking_events",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    bookingId: uuid("booking_id").notNull(),
    /** booked | rescheduled | cancelled | status | reminded | invoiced */
    action: text("action").notNull(),
    /** An email, "customer", or "system". Never blank. */
    actor: text("actor").notNull(),
    /** What changed, in whatever shape the action needs. */
    detail: jsonb("detail").$type<Record<string, unknown>>(),
    at: timestamp("at").defaultNow().notNull(),
  },
  (t) => [
    index("scheduling_booking_events_booking_idx").on(t.bookingId, t.at),
    index("scheduling_booking_events_org_idx").on(t.organizationId),
  ],
);
