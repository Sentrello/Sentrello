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
import {
  and,
  asc,
  at,
  type DbTx,
  db,
  desc,
  eq,
  gte,
  ilike,
  inArray,
  isNotNull,
  isNull,
  lt,
  ne,
  or,
  schema,
  sql,
} from "@sentrello/db";
import { baseUrl, configuredBaseUrl } from "@sentrello/db/base-url";
import { creditFor } from "@sentrello/db/credit";
import { baseCurrency } from "@sentrello/db/currency";
import { dayIn } from "@sentrello/db/day";
import { raiseInvoice, voidInvoice } from "@sentrello/db/documents";
import { PeriodClosedError } from "@sentrello/db/ledger";
import { putAway } from "@sentrello/db/modules";
import { bpToPpm, MoneyError } from "@sentrello/db/money";
import { ownedIdOrNothing } from "@sentrello/db/owned";
import { moneyLocale } from "@sentrello/db/portal";
import {
  asChoice,
  asFlag,
  asIdOrNothing,
  asList,
  asStoredCents,
  asTextOrNothing,
  asWholeNumber,
  asWholeNumberOrNothing,
  noughtOrMore,
  RequestFieldError,
} from "@sentrello/db/request-values";
import { asText } from "@sentrello/db/text-columns";
import {
  dayAfter,
  demandDate,
  demandDay,
  demandMomentTyped,
  timezoneFor,
  whenInWords,
} from "@sentrello/db/timezone";
import { emailAdapter, mailConfigured } from "@sentrello/email";
import type {
  CustomerTheme,
  RouteContext,
  SummaryFigure,
} from "@sentrello/module-sdk";
import {
  calendarDay,
  callerKey,
  corsHeaders,
  customerThemeFor,
  defineModule,
  HONEYPOT_FIELD,
  looksAutomated,
  originAllowed,
  publicBodyLimit,
  rateLimit,
  scoreFor,
} from "@sentrello/module-sdk";
import {
  accountUrlFor,
  backfillBookingAccountLinks,
  registerBookingAccountSection,
  upsertContact,
} from "./account-section";
import {
  confirmedPage,
  expiredLinkPage,
  managePage,
  servicesPage,
  shiftMonth,
  slotsPage,
  takenPage,
  tooFastPage,
} from "./booking-page";
import {
  externalBusyFor,
  refreshCalendars,
  registerCalendars,
} from "./calendars";
import { EMBED_SCRIPT, frameAncestors } from "./embed";
import { isValidTimeZone, refuseUnwritable } from "./helpers";
import { historyFor, record, registerSchedulingRetention } from "./history";
import {
  ASSIGNMENTS,
  assignHost,
  isAssignment,
  namesFor,
  offerable,
  registerHosts,
} from "./hosts";
import { toCalendar } from "./ics";
import {
  bookingCancelledEmail,
  bookingChangedNotification,
  bookingConfirmationEmail,
  bookingMovedEmail,
  bookingReminderEmail,
  bookingRequestedEmail,
  dueForReminder,
  mailEach,
  mailLocale,
  newBookingNotification,
} from "./notify";
import { registerSchedulingOnboarding } from "./onboarding";
import { registerSchedulingPersonalData } from "./personal-data";
import { newLinkToken, resolveLink, spendUse } from "./private-links";
import {
  checkAnswers,
  labelledAnswers,
  questionsFor,
  registerQuestions,
} from "./questions";
import { allowedCount, INTERVALS, isInterval, occurrences } from "./recurring";
import { registerSchedules } from "./schedules";
import {
  bookingQuestions,
  bookings,
  businessHours,
  dateOverrides,
  privateLinks,
  scheduleIntervals,
  schedules,
  schedulingSettings,
  serviceHosts,
  services,
  timeOff,
} from "./schema";
import { describeServiceArea, withinServiceArea } from "./service-area";
import {
  bookableWindow,
  generateSlots,
  nextDate,
  utcToZoned,
  zonedTimeToUtc,
} from "./slots";

/** Public booking is unauthenticated, so it gets the same guards as forms. */
const BOOK_LIMIT = 5;
const BOOK_WINDOW_MS = 60_000;

/**
 * And the reads beside it, which had none.
 *
 * The booking itself was limited and the two GETs the product documents —
 * what can be booked, and which times are free — were not. `slots` computes
 * availability for a date against the bookings and the rules, so it is work
 * per request rather than a row lookup, and anybody could ask for it as fast
 * as they liked.
 *
 * Far looser than a booking, because a booking page legitimately asks several
 * times: pick a service, pick a day, change your mind. Sixty a minute is a
 * person browsing; it is not a script.
 */
const READ_LIMIT = 60;
const READ_WINDOW_MS = 60_000;

/**
 * Too many public writes from one caller, across every door that books.
 *
 * `POST /api/booking` was limited at five a minute and the page forms beside
 * it were not — `/book/:serviceId` and `/book/link/:token`, which are the
 * path a business's own booking page actually posts to. The guard had landed
 * on the JSON route because that is where it was written, and the HTML route
 * doing the same work was open. Managing a booking is here too: cancelling
 * and rescheduling are state changes behind a token, so enumerating tokens
 * cancels strangers' appointments.
 *
 * One counter for all of them, because a limit is about a caller and not
 * about a route.
 */
function bookingTooFast(c: RouteContext): boolean {
  return !rateLimit(`booking:${callerKey(c)}`, BOOK_LIMIT, BOOK_WINDOW_MS)
    .allowed;
}

/**
 * The refusal page, named without a booking to name it from.
 *
 * The manage routes refuse before they look the token up — on purpose, so a
 * guess costs a refusal rather than a query — which means there is no booking
 * yet and therefore no organisation from it. The instance's own name is the
 * honest answer, and no name at all is better than a query run for the sake
 * of a heading.
 */
async function tooFastHere(): Promise<string> {
  const orgId = await soleOrganization();
  return tooFastPage(orgId ? await businessName(orgId) : "this business");
}

/** Too many public reads from one caller, across both documented GETs. */
function readingTooFast(c: RouteContext): boolean {
  return !rateLimit(`booking-read:${callerKey(c)}`, READ_LIMIT, READ_WINDOW_MS)
    .allowed;
}

const STATUSES = ["confirmed", "cancelled", "completed", "no_show"] as const;

/**
 * What Booking has to say on the dashboard.
 *
 * Its own function rather than an anonymous `load`, so it can be called
 * directly by a test — it is a query, it has been wrong before, and a panel
 * that throws takes the whole screen down with it.
 */
export async function schedulingFigures(
  organizationId: string,
): Promise<SummaryFigure[]> {
  const settings = await settingsFor(organizationId);
  const today = new Intl.DateTimeFormat("en-CA", {
    timeZone: settings.timeZone,
  }).format(new Date());
  /*
   * Midnight where the business is, and the midnights after it counted in
   * dates. `${today}T00:00:00Z` was eight the evening before in New York, so
   * "today" took in last night's bookings; and a day of `interval '1 day'`
   * is twenty-three or twenty-five hours twice a year.
   */
  const [y, m, d] = today.split("-").map(Number) as [number, number, number];
  const midnight = (after: number) =>
    zonedTimeToUtc(
      new Date(Date.UTC(y, m - 1, d + after)).toISOString().slice(0, 10),
      "00:00",
      settings.timeZone,
    );
  const start = midnight(0);
  const tomorrow = midnight(1);
  const weekEnd = midnight(7);

  const [row] = await db
    .select({
      todayCount: sql<number>`count(*) filter (
            where ${bookings.startsAt} >= ${at(start)}
              and ${bookings.startsAt} < ${at(tomorrow)}
              and ${bookings.status} = 'confirmed'
          )::int`,
      weekCount: sql<number>`count(*) filter (
            where ${bookings.startsAt} >= ${at(start)}
              and ${bookings.startsAt} < ${at(weekEnd)}
              and ${bookings.status} = 'confirmed'
          )::int`,
      waiting: sql<number>`count(*) filter (
            where ${bookings.status} = 'pending'
              and ${bookings.startsAt} >= ${at(start)}
          )::int`,
      noShows: sql<number>`count(*) filter (
            where ${bookings.status} = 'no_show'
              and ${bookings.startsAt} >= ${at(start)} - interval '30 days'
          )::int`,
      unbilled: sql<number>`count(*) filter (
            where ${bookings.invoiceError} is not null
              and ${bookings.invoiceId} is null
              and ${bookings.status} not in ('cancelled', 'pending')
          )::int`,
    })
    .from(bookings)
    .where(eq(bookings.organizationId, organizationId));

  return [
    { label: "Today", value: row?.todayCount ?? 0, kind: "count" },
    {
      label: "Next seven days",
      value: row?.weekCount ?? 0,
      kind: "count",
    },
    {
      label: "Waiting on you",
      value: row?.waiting ?? 0,
      kind: "count",
      tone: (row?.waiting ?? 0) > 0 ? "bad" : "plain",
    },
    {
      label: "No-shows, 30 days",
      value: row?.noShows ?? 0,
      kind: "count",
    },
    /*
     * Bookings that owed a bill and did not get one. Money the business is
     * owed and has no document for, which the diary shows row by row and
     * nobody opens the diary to look for.
     */
    {
      label: "Invoices not raised",
      value: row?.unbilled ?? 0,
      kind: "count",
      tone: (row?.unbilled ?? 0) > 0 ? "bad" : "plain",
    },
  ];
}

/** Where a service happens; `locationLine` on the booking page names each. */
const LOCATION_KINDS = ["in_person", "phone", "video", "customer"] as const;

/**
 * A service's fields from a request, each checked by type and refused by
 * name, and only the ones that were sent.
 *
 * The edit copied whatever arrived into the update — `{}` for a duration, a
 * list for a price, "Tuesday" for a window's first day — and the create
 * stored most of them as sent. Both answered 2xx, and the booking page then
 * offered times worked out from them.
 */
/** A length of time somebody books: a minute or more, or refused by name. */
function atLeastOne(n: number, field: string): number {
  if (n < 1) {
    throw new RequestFieldError(field, `${field} has to be one or more.`);
  }
  return n;
}

async function serviceFieldsFrom(body: Record<string, unknown>, orgId: string) {
  const out: Record<string, unknown> = {};
  const day = (value: unknown, field: string) => {
    const text = asTextOrNothing(value, field)?.trim() || null;
    if (text && !/^\d{4}-\d{2}-\d{2}$/.test(text)) {
      throw new RequestFieldError(
        field,
        `${field} has to be a day, like 2026-03-31.`,
      );
    }
    return text;
  };
  const readers: Record<string, (value: unknown, field: string) => unknown> = {
    name: (v, f) => asText(v, f).trim(),
    description: (v, f) => asTextOrNothing(v, f),
    /*
     * None of these goes under nought. The create checked the length and
     * nothing else, and the edit checked none of them: a service could be
     * priced at minus $25, or given a buffer of minus ten minutes that let
     * the next booking start before this one had finished.
     */
    durationMinutes: (v, f) => atLeastOne(asWholeNumber(v, f), f),
    bufferMinutes: (v, f) => noughtOrMore(asWholeNumber(v, f, 0), f),
    bufferBeforeMinutes: (v, f) => noughtOrMore(asWholeNumber(v, f, 0), f),
    stepMinutes: (v, f) => noughtOrMore(asWholeNumberOrNothing(v, f), f),
    // Kept in a 32-bit column: past it is a 400 naming it, not a 500.
    priceCents: (v, f) => noughtOrMore(asStoredCents(v, f, 0), f),
    seats: (v, f) => asWholeNumber(v, f, 1),
    paymentMode: (v, f) => asChoice(v, f, ["none", "invoice"], "none"),
    taxDefinitionId: (v, f) => asIdOrNothing(v, f),
    publicBookable: (v, f) => asFlag(v, f, true),
    scheduleId: (v, f) => asIdOrNothing(v, f),
    minimumNoticeMinutes: (v, f) =>
      noughtOrMore(asWholeNumberOrNothing(v, f), f),
    rollingDays: (v, f) => noughtOrMore(asWholeNumberOrNothing(v, f), f),
    windowStartsOn: day,
    windowEndsOn: day,
    requiresConfirmation: (v, f) => asFlag(v, f, false),
    recurringMax: (v, f) => Math.max(0, Math.min(asWholeNumber(v, f, 0), 52)),
    recurringInterval: (v, f) => asChoice(v, f, INTERVALS, "weekly"),
    locationKind: (v, f) => asChoice(v, f, LOCATION_KINDS, "in_person"),
    locationDetail: (v, f) => asTextOrNothing(v, f),
    checkServiceArea: (v, f) => asFlag(v, f, false),
    assignment: (v, f) => asChoice(v, f, ASSIGNMENTS, "single"),
    active: (v, f) => asFlag(v, f, true),
  };
  for (const [field, read] of Object.entries(readers)) {
    if (body[field] !== undefined) out[field] = read(body[field], field);
  }
  // Both have to be this business's: a foreign tax prices the booking with
  // another business's rate, a foreign schedule names another's hours.
  if (out.taxDefinitionId) {
    out.taxDefinitionId = await ownedIdOrNothing(
      schema.taxDefinitions,
      orgId,
      out.taxDefinitionId,
      "taxDefinitionId",
    );
  }
  if (out.scheduleId) {
    out.scheduleId = await ownedIdOrNothing(
      schedules,
      orgId,
      out.scheduleId,
      "scheduleId",
    );
  }
  return out;
}

export default defineModule({
  id: "scheduling",
  optional: true,
  requires: ["crm"],
  migrations: {
    dir: `${import.meta.dir}/../drizzle`,
    table: "__drizzle_migrations_scheduling",
  },
  // Built, not source: the host serves this file to the browser as-is.
  ui: `${import.meta.dir}/../ui/index.js`,
  register(ctx) {
    // What names a CRM contact, so a merge moves it and a delete asks.
    ctx.registerContactLink?.({
      id: "bookings",
      table: bookings,
      contact: bookings.contactId,
      organization: bookings.organizationId,
      one: "booking",
      onDelete: "block",
    });
    /*
     * How much a stranger may post, on every door that takes one.
     *
     * A booking is a few hundred bytes and the server's ceiling is sized for
     * reading a half-gigabyte archive back in behind a session — so the gap
     * between the two was a gap anybody on the internet could stand in. Counted
     * off the stream rather than taken from `content-length`, which is a claim
     * by the sender.
     */
    for (const doors of [
      "/book/*",
      "/booking/*",
      // Both spellings: `/api/booking/*` does not cover `/api/booking` itself,
      // which is the one an embedded widget posts to.
      "/api/booking",
      "/api/booking/*",
    ]) {
      ctx.app.use(doors, publicBodyLimit());
    }

    registerSchedulingOnboarding(ctx);
    registerSchedulingRetention(ctx);
    registerSchedulingPersonalData(ctx);
    registerBookingAccountSection(ctx);
    ctx.registerNav({
      id: "scheduling",
      /**
       * What it is called to a person.
       *
       * "Booking" is the word customers and staff both use, and the word the
       * rebuild is measured against. The id stays `scheduling`: it is the
       * name of the bundle on disk and the prefix of every table, and changing
       * it means moving files on people's machines — a separate, deliberate
       * piece of work rather than a side effect of a label.
       */
      label: "Booking",
      order: 22,
      group: "Work",
      /*
       * The same as its pages. Without it the entry showed to everybody —
       * somebody who may only use the till, somebody who may only see the
       * shop — leading to a screen that had nothing for them.
       */
      requires: { scheduling: ["read"] },
      // The rail is icons alone, so an entry without one is a blank square.
      icon: "calendar-1",
    });

    /**
     * Its pages, as pages rather than tabs inside one screen.
     *
     * They were four tabs, which meant the module had nothing to put in the
     * sidebar's second level and its screens were reachable only by knowing
     * they were there. They are separate pages for that reason: a business
     * looking for its availability is looking for a place, not a tab on a
     * screen about something else.
     */
    for (const page of [
      { id: "booking-diary", label: "Bookings", icon: "calendar" },
      { id: "booking-services", label: "Services", icon: "clipboard" },
      { id: "booking-availability", label: "Availability", icon: "clock" },
      { id: "booking-share", label: "Share", icon: "share" },
      { id: "booking-troubleshoot", label: "Troubleshoot", icon: "search" },
      { id: "booking-settings", label: "Settings", icon: "settings" },
    ].entries()) {
      ctx.registerNav({
        ...page[1],
        // Beside its parent: `order` sorts the whole nav, not each module.
        order: 22 + (page[0] + 1) / 100,
        parent: "scheduling",
        group: "Work",
        requires: { scheduling: ["read"] },
      });
    }
    /**
     * What Booking has to say on the dashboard.
     *
     * Today first, because that is the question — how many people are coming,
     * and is anybody waiting on us to say yes. An unconfirmed booking is the
     * one that costs a customer: they have asked, nobody has answered, and the
     * only place that shows is a tab inside a module.
     */
    /*
     * Bookings by whoever they are for.
     *
     * Nobody searches for a booking by its own id — they search for the person
     * and want to know when they are coming. So the customer's name is the
     * title and the appointment's own time is the line under it, which is the
     * way round a receptionist thinks about it.
     */
    ctx.registerSearch({
      requires: { scheduling: ["read"] },
      find: async ({ organizationId, q, limit }) => {
        const term = `%${q.replace(/[\\%_]/g, (ch: string) => `\\${ch}`)}%`;
        const rows = await db
          .select()
          .from(bookings)
          .where(
            and(
              eq(bookings.organizationId, organizationId),
              or(
                ilike(bookings.customerName, term),
                ilike(bookings.customerEmail, term),
                ilike(bookings.customerPhone, term),
              ),
            ),
          )
          .orderBy(desc(bookings.startsAt))
          .limit(limit);
        return rows.map((row) => ({
          kind: "Booking",
          title: row.customerName,
          subtitle: row.startsAt.toISOString().slice(0, 16).replace("T", " "),
          opens: { moduleId: "scheduling", recordId: row.id },
          score: scoreFor(q, row.customerName),
        }));
      },
    });

    ctx.registerSummary({
      id: "scheduling",
      label: "Booking",
      icon: "calendar-1",
      opens: "booking-diary",
      requires: { scheduling: ["read"] },
      load: schedulingFigures,
    });

    for (const p of ["read", "create", "update", "delete"]) {
      ctx.registerPermission(`scheduling:${p}`);
    }

    // Quarter-hourly rather than hourly: a business that reminds two hours
    // ahead should not have the reminder land 59 minutes late.
    ctx.registerJob({
      name: "reminders",
      cron: "*/15 * * * *",
      handler: async () => {
        return sendBookingReminders();
      },
    });

    /**
     * A year of appointments an older version of this module left unlinked
     * or untokened. Monthly, and once at boot too — see the doc comment on
     * `backfillBookingAccountLinks` — so a fresh install's own history is
     * caught up without waiting a month for it.
     */
    ctx.registerJob({
      name: "backfill-account-links",
      cron: "23 4 3 * *",
      runAtBoot: true,
      handler: () => backfillBookingAccountLinks(),
    });

    // Availability, kept apart from what is being booked.
    registerSchedules(ctx);
    registerQuestions(ctx);
    registerHosts(ctx);
    registerCalendars(ctx);

    /**
     * Reading the calendars a business already keeps.
     *
     * Every ten minutes, not on demand: a booking page must not wait on
     * Google, and a page that shows every hour as free during an outage is
     * worse than one that is a few minutes stale.
     */
    ctx.registerJob({
      name: "calendars",
      cron: "*/10 * * * *",
      handler: async () => {
        return refreshCalendars();
      },
    });

    // --- configuration -------------------------------------------------------

    ctx.app.get(
      "/api/scheduling/settings",
      requireSession(),
      requirePermission({ scheduling: ["read"] }),
      async (c) => {
        const orgId = activeOrganizationId(c.get("session"));
        return c.json({
          settings: await settingsFor(orgId),
          // For what the screen calls a postal code; the row has no country.
          country: await businessCountry(orgId),
          hours: await db
            .select()
            .from(businessHours)
            .where(eq(businessHours.organizationId, orgId))
            .orderBy(asc(businessHours.weekday)),
        });
      },
    );

    ctx.app.put(
      "/api/scheduling/settings",
      requireSession(),
      requirePermission({ scheduling: ["update"] }),
      async (c) => {
        const orgId = activeOrganizationId(c.get("session"));
        const body = await c.req.json().catch(() => ({}));

        /*
         * An emptied box is "no zone of its own": Booking follows the
         * business's zone. Stored as null, never an empty string — one was
         * stored as "" because the check above skipped anything falsy, and
         * every booking page then threw building a date formatter for a zone
         * called nothing.
         */
        const zone =
          body.timeZone === undefined || body.timeZone === null
            ? undefined
            : asText(body.timeZone, "timeZone").trim() || null;
        if (zone && !isValidTimeZone(zone)) {
          return c.json({ error: `unknown timezone: ${zone}` }, 400);
        }

        const current = await settingsFor(orgId);

        /*
         * Whole days and whole minutes, or a refusal.
         *
         * These three went in as whatever arrived. A negative lead time read as
         * "no notice needed" wherever it was compared, a negative horizon read as
         * "no limit", and a value typed with a comma in it reached Postgres as a
         * string and answered 500 from the settings screen. None of that is what
         * somebody meant by typing it, and a settings screen is the one place
         * where saying so is better than quietly deciding.
         */
        // Read, not coerced: `Number([])` is 0, which passed this check and
        // then handed the list itself to the update.
        const counts: Record<string, number> = {};
        for (const [field, label, unit] of [
          ["leadTimeMinutes", "Least notice", "minutes"],
          ["horizonDays", "How far ahead the page offers", "days"],
          ["reminderHoursBefore", "Remind customers", "hours"],
        ] as const) {
          const asked = asWholeNumberOrNothing(body[field], field);
          if (asked === null) continue;
          counts[field] = asked;
          if (asked < 0) {
            return c.json(
              {
                error: `${label} must be a whole number of ${unit}, nought or more`,
              },
              400,
            );
          }
        }

        /*
         * Lists of text, or a refusal. Stored as whatever arrived, a string
         * was walked a letter at a time into the embed page's frame-ancestors
         * header (`https://e http://e …`), and a number made the booking page
         * answer 500. Absent or null keeps what is set, as before.
         */
        const lists = {
          allowedOrigins:
            body.allowedOrigins === undefined || body.allowedOrigins === null
              ? current.allowedOrigins
              : asList(body.allowedOrigins, "allowedOrigins").map((raw, i) => {
                  const field = `allowedOrigins[${i}]`;
                  const origin = asText(raw, field).trim();
                  // Each one goes into a header as one source: a space, `;`,
                  // `,` or quote would start another, or another directive.
                  // An empty one is no address at all; the screen never sends one.
                  if (!origin || /[\s;,'"]/.test(origin)) {
                    throw new RequestFieldError(
                      field,
                      `${field} has to be one address, such as example.com or https://example.com`,
                    );
                  }
                  return origin;
                }),
          serviceAreaCodes:
            body.serviceAreaCodes === undefined ||
            body.serviceAreaCodes === null
              ? current.serviceAreaCodes
              : asList(body.serviceAreaCodes, "serviceAreaCodes").map(
                  (raw, i) => {
                    const field = `serviceAreaCodes[${i}]`;
                    const code = asText(raw, field).trim();
                    // An empty code is ignored wherever the area is read, so
                    // storing one keeps something that means nothing. The
                    // screen drops blanks before it sends.
                    if (!code) {
                      throw new RequestFieldError(
                        field,
                        `${field} has to be a postcode or the start of one`,
                      );
                    }
                    return code;
                  },
                ),
        };

        await db
          .update(schedulingSettings)
          .set({
            timeZone: zone === undefined ? current.ownTimeZone : zone,
            leadTimeMinutes: counts.leadTimeMinutes ?? current.leadTimeMinutes,
            horizonDays: counts.horizonDays ?? current.horizonDays,
            allowedOrigins: lists.allowedOrigins,
            serviceAreaCodes: lists.serviceAreaCodes,
            // Null clears it as the emptied box does; it used to be read as
            // "keep", so a caller clearing the address was told it had.
            notifyEmail:
              body.notifyEmail === undefined
                ? current.notifyEmail
                : asTextOrNothing(body.notifyEmail, "notifyEmail")?.trim() ||
                  null,
            reminderHoursBefore:
              counts.reminderHoursBefore ?? current.reminderHoursBefore,
            updatedAt: new Date(),
          })
          .where(eq(schedulingSettings.organizationId, orgId));
        // Resolved, as the GET answers, so the screen shows the zone in use.
        return c.json({ settings: await settingsFor(orgId) });
      },
    );

    /** Opening hours are replaced wholesale: a partial update of a weekly grid
     *  is far easier to get wrong than sending the whole thing. */
    ctx.app.put(
      "/api/scheduling/hours",
      requireSession(),
      requirePermission({ scheduling: ["update"] }),
      async (c) => {
        const orgId = activeOrganizationId(c.get("session"));
        const { hours: sent } = await c.req.json().catch(() => ({}));
        const hours = asList(sent, "hours").map((h, i) => {
          if (h === null || typeof h !== "object" || Array.isArray(h)) {
            throw new RequestFieldError(
              `hours[${i}]`,
              `hours[${i}] has to be one day's opening, with weekday, opensAt and closesAt`,
            );
          }
          return h as { weekday: number; opensAt: string; closesAt: string };
        });

        for (const h of hours) {
          if (!Number.isInteger(h.weekday) || h.weekday < 0 || h.weekday > 6) {
            return c.json({ error: "weekday must be 0-6" }, 400);
          }
          if (!isTime(h.opensAt) || !isTime(h.closesAt)) {
            return c.json({ error: "times must look like 09:00" }, 400);
          }
          if (h.closesAt <= h.opensAt) {
            return c.json(
              {
                error: `closesAt must be after opensAt on weekday ${h.weekday}`,
              },
              400,
            );
          }
        }

        await db
          .delete(businessHours)
          .where(eq(businessHours.organizationId, orgId));
        if (hours.length > 0) {
          await db.insert(businessHours).values(
            hours.map((h) => ({
              organizationId: orgId,
              weekday: h.weekday,
              opensAt: h.opensAt,
              closesAt: h.closesAt,
            })),
          );
        }
        return c.json({ hours });
      },
    );

    // --- services ------------------------------------------------------------

    ctx.app.get(
      "/api/scheduling/services",
      requireSession(),
      requirePermission({ scheduling: ["read"] }),
      async (c) => {
        const orgId = activeOrganizationId(c.get("session"));
        return c.json({
          services: await db
            .select()
            .from(services)
            .where(eq(services.organizationId, orgId)),
        });
      },
    );

    ctx.app.post(
      "/api/scheduling/services",
      requireSession(),
      requirePermission({ scheduling: ["create"] }),
      async (c) => {
        const orgId = activeOrganizationId(c.get("session"));
        const body = await c.req.json().catch(() => ({}));

        /*
         * Read as text, whatever arrived. `{"name":[]}` made this a TypeError
         * and the route answered 500 "something went wrong" to a caller that
         * sent the wrong shape — the same fault the public booking endpoint
         * had, found the same way.
         */
        const name = asTextOrNothing(body.name, "name")?.trim();
        if (!name) return c.json({ error: "Give the service a name." }, 400);
        // Every field read and checked before anything is written. Who takes
        // it, and whether it is on, are the hosts route's and the edit's.
        const {
          assignment: _assignment,
          active: _active,
          ...fields
        } = await serviceFieldsFrom(body, orgId);
        if (
          !Number.isInteger(body.durationMinutes) ||
          body.durationMinutes <= 0
        ) {
          return c.json(
            { error: "durationMinutes must be a positive integer" },
            400,
          );
        }
        if (
          body.priceCents !== undefined &&
          !Number.isInteger(body.priceCents)
        ) {
          return c.json({ error: "priceCents must be integer cents" }, 400);
        }
        /**
         * Zero seats is a service nobody can book.
         *
         * Refused rather than corrected to one: somebody typed it, and quietly
         * turning it into an appointment hides a class they meant to cap.
         */
        if (
          body.seats !== undefined &&
          (!Number.isInteger(body.seats) || body.seats < 1)
        ) {
          return c.json({ error: "seats must be one or more" }, 400);
        }
        /**
         * Charging for something that costs nothing raises an invoice for
         * nought — a document in the customer's inbox and in the books saying
         * nobody owes anything.
         */
        if (body.paymentMode === "invoice" && !((body.priceCents ?? 0) > 0)) {
          return c.json(
            { error: "give it a price before it can be invoiced" },
            400,
          );
        }

        const [service] = await db
          .insert(services)
          .values({
            // The defaults are the columns' own, said here so a create that
            // names nothing still makes a service somebody can book.
            durationMinutes: body.durationMinutes,
            bufferMinutes: 0,
            bufferBeforeMinutes: 0,
            priceCents: 0,
            seats: 1,
            paymentMode: "none",
            publicBookable: true,
            requiresConfirmation: false,
            recurringMax: 0,
            recurringInterval: "weekly",
            locationKind: "in_person",
            // Off unless asked for: nothing that existed before this refuses
            // a booking on an address it never used to ask for.
            checkServiceArea: false,
            ...fields,
            organizationId: orgId,
            name,
          })
          .returning();
        return c.json({ service }, 201);
      },
    );

    ctx.app.patch(
      "/api/scheduling/services/:id",
      requireSession(),
      requirePermission({ scheduling: ["update"] }),
      async (c) => {
        const orgId = activeOrganizationId(c.get("session"));
        const body = await c.req.json().catch(() => ({}));

        /**
         * What may be changed, named rather than inferred.
         *
         * This route used to spread the whole body into the SET clause with
         * `organizationId` and `id` picked back out. Everything else was
         * writable — `createdAt`, and any column added later without anybody
         * thinking about this route. A guard on one field is a guard somebody
         * walks around by sending a different one.
         */
        const patch = await serviceFieldsFrom(body, orgId);
        if (patch.name === "") {
          return c.json({ error: "Give the service a name." }, 400);
        }

        /**
         * The same refusal as on the way in.
         *
         * A guard that only exists on create is one anybody walks around with
         * a second request, and a service with zero seats is one nobody can
         * ever book, silently.
         */
        if (
          patch.seats !== undefined &&
          (!Number.isInteger(patch.seats) || (patch.seats as number) < 1)
        ) {
          return c.json({ error: "seats must be one or more" }, 400);
        }
        /**
         * And the same for charging, for the same reason: an invoice for
         * nought is a document in somebody's inbox saying nobody owes
         * anything.
         */
        if (patch.paymentMode === "invoice") {
          const price = patch.priceCents as number | undefined;
          if (price !== undefined && !(price > 0)) {
            return c.json(
              { error: "give it a price before it can be invoiced" },
              400,
            );
          }
        }

        /**
         * And the same for who takes it.
         *
         * `assignment` is settable here as well as on the hosts route, so the
         * guard there — round robin and collective need somebody to assign to
         * — was walkable by sending it to this route instead. A service with
         * neither is one whose booking page offers no times at all.
         */
        if (patch.assignment && patch.assignment !== "single") {
          const [anybody] = await db
            .select({ id: serviceHosts.id })
            .from(serviceHosts)
            .where(eq(serviceHosts.serviceId, c.req.param("id")))
            .limit(1);
          if (!anybody) {
            return c.json(
              { error: "that way of assigning needs at least one host" },
              400,
            );
          }
        }

        const [service] = await db
          .update(services)
          .set(patch)
          .where(
            and(
              eq(services.id, c.req.param("id")),
              eq(services.organizationId, orgId),
            ),
          )
          .returning();
        if (!service) return c.json({ error: "not found" }, 404);
        return c.json({ service });
      },
    );

    /**
     * The same service again, to change one thing about.
     *
     * A business with six services that differ by half an hour builds the
     * seventh by copying the sixth, and the alternative is typing every field
     * again and getting one of them wrong. The copy is private until somebody
     * says otherwise: publishing a half-edited duplicate onto the booking page
     * is the mistake this feature would otherwise make easy.
     */
    ctx.app.post(
      "/api/scheduling/services/:id/duplicate",
      requireSession(),
      requirePermission({ scheduling: ["create"] }),
      async (c) => {
        const orgId = activeOrganizationId(c.get("session"));
        const [original] = await db
          .select()
          .from(services)
          .where(
            and(
              eq(services.id, c.req.param("id")),
              eq(services.organizationId, orgId),
            ),
          )
          .limit(1);
        if (!original) return c.json({ error: "not found" }, 404);

        const { id: _id, createdAt: _createdAt, ...rest } = original;
        const [copy] = await db
          .insert(services)
          .values({
            ...rest,
            name: `${original.name} (copy)`,
            publicBookable: false,
          })
          .returning();
        if (!copy) return c.json({ error: "could not copy" }, 500);

        /**
         * And what it asks before somebody turns up.
         *
         * A duplicate without the questions is a service that silently stops
         * asking for the gate code — the kind of difference nobody notices
         * until the van is outside.
         */
        const asked = await db
          .select()
          .from(bookingQuestions)
          .where(eq(bookingQuestions.serviceId, original.id));
        if (asked.length > 0) {
          await db.insert(bookingQuestions).values(
            asked.map(({ id: _, ...question }) => ({
              ...question,
              serviceId: copy.id,
            })),
          );
        }
        return c.json({ service: copy }, 201);
      },
    );

    /**
     * Removing a service, but never the record of what was booked.
     *
     * Refused while any booking points at it. A business that wants it gone
     * from the page has the switch for that — deleting the row underneath a
     * year of appointments turns the diary and the books into rows that name
     * a service nobody can look up.
     */
    ctx.app.delete(
      "/api/scheduling/services/:id",
      requireSession(),
      requirePermission({ scheduling: ["delete"] }),
      async (c) => {
        const orgId = activeOrganizationId(c.get("session"));
        const id = c.req.param("id");

        /**
         * Whose it is, before anything is removed.
         *
         * The questions, hosts and links below are keyed by service alone, so
         * checking ownership at the end would mean deleting another
         * organization's rows and then refusing to delete the service.
         */
        const [mine] = await db
          .select({ id: services.id })
          .from(services)
          .where(and(eq(services.id, id), eq(services.organizationId, orgId)))
          .limit(1);
        if (!mine) return c.json({ error: "not found" }, 404);

        const [booked] = await db
          .select({ id: bookings.id })
          .from(bookings)
          .where(
            and(eq(bookings.organizationId, orgId), eq(bookings.serviceId, id)),
          )
          .limit(1);
        if (booked) {
          return c.json(
            {
              error:
                "this has been booked, so it cannot be deleted — turn it off instead and it leaves the page while the diary keeps its history",
            },
            409,
          );
        }

        // Its questions, its hosts and its links go with it: they describe
        // this service and nothing else.
        await db
          .delete(bookingQuestions)
          .where(eq(bookingQuestions.serviceId, id));
        await db.delete(serviceHosts).where(eq(serviceHosts.serviceId, id));
        await db.delete(privateLinks).where(eq(privateLinks.serviceId, id));
        await db
          .delete(services)
          .where(and(eq(services.id, id), eq(services.organizationId, orgId)));
        return c.json({ ok: true });
      },
    );

    // --- private links -------------------------------------------------------

    ctx.app.get(
      "/api/scheduling/services/:id/links",
      requireSession(),
      requirePermission({ scheduling: ["read"] }),
      async (c) => {
        const orgId = activeOrganizationId(c.get("session"));
        const rows = await db
          .select()
          .from(privateLinks)
          .where(
            and(
              eq(privateLinks.organizationId, orgId),
              eq(privateLinks.serviceId, c.req.param("id") ?? ""),
            ),
          );
        return c.json({ links: rows });
      },
    );

    ctx.app.post(
      "/api/scheduling/services/:id/links",
      requireSession(),
      requirePermission({ scheduling: ["update"] }),
      async (c) => {
        const orgId = activeOrganizationId(c.get("session"));
        const body = await c.req.json().catch(() => ({}));
        const serviceId = c.req.param("id") ?? "";

        const [service] = await db
          .select({ id: services.id })
          .from(services)
          .where(
            and(eq(services.id, serviceId), eq(services.organizationId, orgId)),
          )
          .limit(1);
        if (!service) return c.json({ error: "not found" }, 404);

        // A day, from the "Until" date input, and the lookup compares days.
        const expiresAt = body.expiresAt ? demandDay(body.expiresAt) : null;
        const maxUses =
          body.maxUses === undefined || body.maxUses === null
            ? null
            : asWholeNumber(body.maxUses, "maxUses");
        if (maxUses !== null && (!Number.isInteger(maxUses) || maxUses < 1)) {
          return c.json({ error: "maxUses must be one or more" }, 400);
        }
        /**
         * One rule or the other, never both.
         *
         * "Ten uses or the fifteenth, whichever comes first" is a sentence
         * somebody has to read twice and will still get wrong, so a dated link
         * ignores the count and this refuses to make one that claims both.
         */
        if (expiresAt && maxUses !== null) {
          return c.json(
            {
              error: "a link expires on a date or after so many uses, not both",
            },
            400,
          );
        }

        const [made] = await db
          .insert(privateLinks)
          .values({
            organizationId: orgId,
            serviceId,
            token: newLinkToken(),
            label: asText(body.label, "label").trim() || null,
            expiresAt,
            maxUses,
          })
          .returning();
        return c.json({ link: made }, 201);
      },
    );

    ctx.app.delete(
      "/api/scheduling/links/:linkId",
      requireSession(),
      requirePermission({ scheduling: ["update"] }),
      async (c) => {
        const orgId = activeOrganizationId(c.get("session"));
        const [gone] = await db
          .delete(privateLinks)
          .where(
            and(
              eq(privateLinks.id, c.req.param("linkId") ?? ""),
              eq(privateLinks.organizationId, orgId),
            ),
          )
          .returning({ id: privateLinks.id });
        if (!gone) return c.json({ error: "not found" }, 404);
        return c.body(null, 204);
      },
    );

    // --- time off ------------------------------------------------------------

    ctx.app.post(
      "/api/scheduling/time-off",
      requireSession(),
      requirePermission({ scheduling: ["create"] }),
      async (c) => {
        const orgId = activeOrganizationId(c.get("session"));
        const body = await c.req.json().catch(() => ({}));
        // Moments: both come from `datetime-local` controls.
        /*
         * Where the business is, not where the browser is.
         *
         * The screen's controls are `datetime-local` and it sends them through
         * `new Date(...)` first, which parses a zone-less time in the *browser's*
         * zone. So a receptionist on a laptop in Berlin booking a Denver
         * business's Friday off blocked out the Thursday evening and most of the
         * Friday morning — and the hours this is compared against are the
         * business's own. An API caller that names a zone is still taken at its
         * word; everything else is a wall clock belonging to this organization.
         *
         * This module's own zone rather than the platform's: the hours a block of
         * time off is compared against come from `scheduling_settings`, and that
         * is the zone `generateSlots` works in. The two agree on any instance
         * where somebody filled in both, and where they do not, the one that
         * decides availability is the one that has to decide this.
         */
        const zone = (await settingsFor(orgId)).timeZone;
        const startsAt = demandMomentTyped(body.startsAt, zone);
        const endsAt = demandMomentTyped(body.endsAt, zone);
        if (
          Number.isNaN(startsAt.getTime()) ||
          Number.isNaN(endsAt.getTime())
        ) {
          return c.json({ error: "startsAt and endsAt are required" }, 400);
        }
        if (endsAt <= startsAt) {
          return c.json({ error: "endsAt must be after startsAt" }, 400);
        }

        /**
         * Whose time it is, if it is one person's.
         *
         * Only somebody who works here: an id from another business would put
         * a stranger's name on this screen, and the list now shows names.
         */
        let userId: string | null = null;
        const askedFor = asTextOrNothing(body.userId, "userId");
        if (askedFor) {
          const [member] = await db
            .select({ userId: schema.member.userId })
            .from(schema.member)
            .where(
              and(
                eq(schema.member.organizationId, orgId),
                eq(schema.member.userId, askedFor),
              ),
            )
            .limit(1);
          if (!member) return c.json({ error: "not one of your people" }, 400);
          userId = member.userId;
        }

        const [row] = await db
          .insert(timeOff)
          .values({
            organizationId: orgId,
            userId,
            startsAt,
            endsAt,
            reason:
              asTextOrNothing(body.reason, "reason")?.trim().slice(0, 120) ||
              null,
          })
          .returning();
        return c.json({ timeOff: row }, 201);
      },
    );

    /**
     * What is already blocked out.
     *
     * There was no way to read this and no way to remove it: time off could be
     * created, was honoured by every slot the engine offered, and then could
     * not be seen or undone from any interface. A fortnight entered by mistake
     * was a fortnight the business could not sell.
     *
     * Past dates are dropped — they cannot affect a booking anybody can still
     * make, and a list that grows forever is a list nobody reads.
     */
    ctx.app.get(
      "/api/scheduling/time-off",
      requireSession(),
      requirePermission({ scheduling: ["read"] }),
      async (c) => {
        const orgId = activeOrganizationId(c.get("session"));
        const rows = await db
          .select()
          .from(timeOff)
          .where(
            and(
              eq(timeOff.organizationId, orgId),
              gte(timeOff.endsAt, new Date()),
            ),
          )
          .orderBy(asc(timeOff.startsAt));

        // Whose it is, by name. A row reading `null` is the whole business.
        const people = await db
          .select({ id: schema.user.id, name: schema.user.name })
          .from(schema.user);
        const named = new Map(people.map((p) => [p.id, p.name]));

        return c.json({
          timeOff: rows.map((row) => ({
            ...row,
            name: row.userId ? (named.get(row.userId) ?? null) : null,
          })),
        });
      },
    );

    ctx.app.delete(
      "/api/scheduling/time-off/:id",
      requireSession(),
      requirePermission({ scheduling: ["delete"] }),
      async (c) => {
        const orgId = activeOrganizationId(c.get("session"));
        const [gone] = await db
          .delete(timeOff)
          .where(
            and(
              eq(timeOff.id, c.req.param("id") ?? ""),
              eq(timeOff.organizationId, orgId),
            ),
          )
          .returning({ id: timeOff.id });
        if (!gone) return c.json({ error: "not found" }, 404);
        return c.json({ deleted: true });
      },
    );

    // --- bookings, internal --------------------------------------------------

    ctx.app.get(
      "/api/scheduling/bookings",
      requireSession(),
      requirePermission({ scheduling: ["read"] }),
      async (c) => {
        const orgId = activeOrganizationId(c.get("session"));
        const from = c.req.query("from");
        const to = c.req.query("to");

        /**
         * The list machinery's contract: `q`, `sort`/`order` from an
         * allow-list, `page`/`perPage`, a `tab` filter, and an answer of
         * `{ bookings, total }`. The diary used to fetch a year of rows and
         * split them in the browser, which meant the split was re-derived on
         * every keystroke and the year was a hard wall nobody had chosen.
         *
         * The four tabs are the four states a business asks about, decided
         * here so a page of twenty-five is a page of the right rows. The
         * boundaries mirror what the screen always did: "unconfirmed" is
         * pending whenever it starts, "upcoming" is confirmed work still
         * ahead, "past" is anything not cancelled that has already begun.
         */
        const now = at(new Date());
        const tabs: Record<string, ReturnType<typeof sql> | undefined> = {
          upcoming: sql`${bookings.status} <> 'cancelled' and ${bookings.status} <> 'pending' and ${bookings.startsAt} >= ${now}`,
          unconfirmed: sql`${bookings.status} = 'pending'`,
          past: sql`${bookings.status} <> 'cancelled' and ${bookings.startsAt} < ${now}`,
          cancelled: sql`${bookings.status} = 'cancelled'`,
        };
        const tabKey = c.req.query("tab") ?? "upcoming";
        const tab = Object.hasOwn(tabs, tabKey) ? tabs[tabKey] : tabs.upcoming;

        const q = (c.req.query("q") ?? "").trim();
        const perPage = Math.min(
          100,
          Math.max(
            1,
            Number.parseInt(c.req.query("perPage") ?? "25", 10) || 25,
          ),
        );
        const page = Math.max(
          1,
          Number.parseInt(c.req.query("page") ?? "1", 10) || 1,
        );

        // An allow-list, so nothing typed into a query string reaches an
        // order-by. "When" reads oldest-first upcoming and the menu flips it
        // for the past.
        const direction = c.req.query("order") === "desc" ? desc : asc;
        const sortFields = {
          startsAt: direction(bookings.startsAt),
          customerName: direction(bookings.customerName),
        };
        const sortKey = c.req.query("sort") ?? "startsAt";
        const ordering = Object.hasOwn(sortFields, sortKey)
          ? sortFields[sortKey as keyof typeof sortFields]
          : sortFields.startsAt;

        const filters = [eq(bookings.organizationId, orgId), tab];
        // Days, read by the shared pair: `to=2026-09-15` means the whole of
        // the fifteenth, as it does in every other list in the product, and a
        // date that is not a date is a 400 rather than "something went wrong".
        if (from) filters.push(gte(bookings.startsAt, demandDay(from)));
        if (to) filters.push(lt(bookings.startsAt, dayAfter(to)));
        if (q) {
          filters.push(
            or(
              ilike(bookings.customerName, `%${q}%`),
              ilike(bookings.customerEmail, `%${q}%`),
            ),
          );
        }

        const [rows, [counted], [tabCounts]] = await Promise.all([
          db
            .select()
            .from(bookings)
            .where(and(...filters))
            // A class books a dozen people into one start, so the id breaks
            // the tie, or a page turn shows one of them twice and another
            // never.
            .orderBy(ordering, direction(bookings.id))
            .limit(perPage)
            .offset((page - 1) * perPage),
          db
            .select({ total: sql<number>`count(*)::int` })
            .from(bookings)
            .where(and(...filters)),
          /**
           * The number on each tab, whatever tab is open.
           *
           * One aggregate over the whole diary rather than four queries —
           * and unfiltered by the search box, because the badge answers "how
           * much is in this state", not "how much of it matches smith".
           */
          db
            .select({
              upcoming: sql<number>`count(*) filter (where ${tabs.upcoming})::int`,
              unconfirmed: sql<number>`count(*) filter (where ${tabs.unconfirmed})::int`,
              past: sql<number>`count(*) filter (where ${tabs.past})::int`,
              cancelled: sql<number>`count(*) filter (where ${tabs.cancelled})::int`,
            })
            .from(bookings)
            .where(eq(bookings.organizationId, orgId)),
        ]);

        /*
         * The answers, against the questions they answer.
         *
         * The rows have carried them since the day questions were built and
         * no screen has ever printed one — labelled here rather than in the
         * browser, because ids belong to the server and a page of
         * twenty-five bookings would otherwise be twenty-five lookups.
         */
        const answered = await labelledAnswers(orgId, rows);
        const named = await namesFor(
          orgId,
          rows.map((row) => row.staffUserId),
        );

        return c.json({
          bookings: rows.map((row) => ({
            ...row,
            answered: answered[row.id] ?? [],
            staffName: row.staffUserId
              ? (named[row.staffUserId] ?? null)
              : null,
          })),
          total: counted?.total ?? 0,
          counts: tabCounts ?? {
            upcoming: 0,
            unconfirmed: 0,
            past: 0,
            cancelled: 0,
          },
          page,
          perPage,
        });
      },
    );

    ctx.app.patch(
      "/api/scheduling/bookings/:id",
      requireSession(),
      requirePermission({ scheduling: ["update"] }),
      async (c) => {
        const orgId = activeOrganizationId(c.get("session"));
        const body = await c.req.json().catch(() => ({}));
        /*
         * Status, who takes it and the notes, and nothing else. The read
         * answers with the whole booking, and a time, a service or a
         * customer's details sent back here were answered 200 and kept as
         * they were — a desk that moved an appointment to Thursday was told
         * it had.
         */
        const moved =
          "is moved by the customer from their booking's own link — or cancel it and book again";
        const theirs = "is what the customer gave when they booked";
        const kept = "is kept by the module and not changed here";
        refuseUnwritable(body, {
          startsAt: moved,
          endsAt: moved,
          serviceId: "is fixed once booked — cancel it and book the other",
          contactId: "follows the customer's email when they book",
          customerName: theirs,
          customerEmail: theirs,
          customerPhone: theirs,
          customerAddress: theirs,
          customerPostcode: theirs,
          answers: theirs,
          cancelledAt: "is set when status becomes cancelled",
          invoiceId: "is set by POST /api/scheduling/bookings/:id/invoice",
          hostUserIds: kept,
          seriesId: kept,
          source: kept,
        });
        // Read once, as one of the statuses or nothing: truthiness let
        // `false` or `0` count as "not given", and a list was refused only
        // because it happened not to be in the list of statuses.
        const status =
          body.status === undefined ||
          body.status === null ||
          body.status === ""
            ? undefined
            : asChoice(body.status, "status", STATUSES);

        const [was] = await db
          .select()
          .from(bookings)
          .where(
            and(
              eq(bookings.id, c.req.param("id") ?? ""),
              eq(bookings.organizationId, orgId),
            ),
          )
          .limit(1);
        if (!was) return c.json({ error: "not found" }, 404);

        /**
         * Who it is being moved to, if anybody.
         *
         * The id is checked against this organization's membership before it
         * is stored. Nothing on the screen offers a stranger, but the route
         * took whatever it was given, and a booking naming somebody who does
         * not work here shows the wrong name on the diary and matches nobody
         * when availability is worked out.
         */
        let assignTo: string | null | undefined;
        if (body.staffUserId === null || body.staffUserId === "") {
          assignTo = null;
        } else if (asTextOrNothing(body.staffUserId, "staffUserId")) {
          const [member] = await db
            .select({ userId: schema.member.userId })
            .from(schema.member)
            .where(
              and(
                eq(schema.member.organizationId, orgId),
                eq(schema.member.userId, body.staffUserId),
              ),
            )
            .limit(1);
          if (!member) return c.json({ error: "not a member here" }, 400);
          assignTo = member.userId;
        }

        /**
         * The status it was in when we read it, pinned into the where-clause.
         *
         * Two people press Confirm on the same request — the owner on a phone
         * and whoever is on the desk — and both read `pending` a moment
         * apart. Without this both go on to raise an invoice, and one
         * appointment becomes two bills, which is the failure that turns a
         * booking system into a billing complaint. The one that loses the
         * race changes nothing and is told so.
         */
        const write = async (conn: DbTx | typeof db) => {
          const [row] = await conn
            .update(bookings)
            .set({
              ...(status ? { status } : {}),
              ...(status === "cancelled" ? { cancelledAt: new Date() } : {}),
              ...(assignTo !== undefined ? { staffUserId: assignTo } : {}),
              ...(body.notes !== undefined
                ? { notes: asTextOrNothing(body.notes, "notes") }
                : {}),
            })
            .where(
              and(
                eq(bookings.id, c.req.param("id")),
                eq(bookings.organizationId, orgId),
                ...(status ? [eq(bookings.status, was.status)] : []),
              ),
            )
            .returning();
          return row;
        };

        /**
         * Taking an hour back, checked the way taking it the first time is.
         *
         * A cancelled booking holds nothing, so its hour went back on the page
         * and somebody else may have booked it — or the last place in the
         * class — since. Restoring it without asking again put two people in
         * one hour, or thirteen in a class of twelve. Asked of the same
         * `offeredSlots` a new booking is, inside the same diary lock, so a
         * booking arriving in between cannot slip past either.
         *
         * Only for an hour still to come: one already gone occupies nothing
         * anybody can be sold. The horizon is dropped, as a private link drops
         * it, because it limits how far ahead a customer may book, not what
         * the business may put back. Known limit: the minimum notice still
         * applies, so a booking restored inside it is refused like a new one.
         */
        const takesTheHourBack =
          status !== undefined &&
          (OCCUPIES_THE_DIARY as readonly string[]).includes(status) &&
          !(OCCUPIES_THE_DIARY as readonly string[]).includes(was.status) &&
          was.startsAt.getTime() > Date.now();
        let booking: typeof bookings.$inferSelect | undefined;
        if (takesTheHourBack) {
          const [service] = await db
            .select()
            .from(services)
            .where(
              and(
                eq(services.id, was.serviceId),
                eq(services.organizationId, orgId),
              ),
            )
            .limit(1);
          if (!service) return c.json({ error: "not found" }, 404);
          const settings = await settingsFor(orgId);
          const date = new Intl.DateTimeFormat("en-CA", {
            timeZone: settings.timeZone,
          }).format(was.startsAt);
          const restored = await inTheDiary(orgId, async (tx) => {
            const open = await offeredSlots(
              orgId,
              service,
              date,
              withoutTheHorizon(settings),
            );
            if (
              !open.some((slot) => slot.getTime() === was.startsAt.getTime())
            ) {
              return { full: true as const };
            }
            return { row: await write(tx) };
          });
          if (!restored || "full" in restored) {
            return c.json(
              {
                error:
                  "that time has been taken since this booking was cancelled, so it cannot be put back",
              },
              409,
            );
          }
          booking = restored.row;
        } else {
          booking = await write(db);
        }
        if (!booking) {
          return c.json(
            { error: "somebody else has just changed that booking" },
            409,
          );
        }

        /**
         * Who changed it, and from what.
         *
         * A status recorded without its previous value answers half the
         * question: "cancelled" is obvious from the row, and "confirmed →
         * cancelled at 4pm by Marion" is the thing somebody actually needs
         * when a customer says nobody told them.
         */
        if (assignTo !== undefined && assignTo !== was.staffUserId) {
          await record(
            orgId,
            booking.id,
            "assigned",
            c.get("session").user.email ?? "staff",
            { from: was.staffUserId ?? null, to: assignTo },
          );
        }
        if (status && status !== was.status) {
          await record(
            orgId,
            booking.id,
            "status",
            c.get("session").user.email ?? "staff",
            { from: was.status, to: status },
          );
        }

        /**
         * What the status change owes the customer and the books.
         *
         * Until 2026-09-27 this route did none of it. It has accepted
         * `status: "confirmed"` since the day it was written and nothing
         * called it, so a service with "requires confirmation" had a queue
         * nobody could empty: the hour was held, the bill was already raised
         * for work nobody had agreed to, and the customer had been emailed a
         * confirmation that was not true.
         */
        if (status && status !== was.status) {
          const [service] = await db
            .select()
            .from(services)
            .where(eq(services.id, booking.serviceId))
            .limit(1);
          const settings = await settingsFor(orgId);

          if (status === "confirmed") {
            /*
             * The bill belongs to the yes, not to the asking.
             *
             * Any arrival at `confirmed`, not only from `pending`: the route
             * will also un-cancel a booking, and one that was called off
             * before it was ever billed still owes a bill when it comes
             * back. `billBooking` refuses to raise a second one for a
             * booking that already carries an invoice, which is what makes
             * that safe rather than clever.
             */
            const invoiceUrl = service
              ? await billBooking(orgId, booking, service, booking.contactId)
              : null;
            await announceBooking({
              orgId: orgId,
              to: booking.customerEmail,
              // The business asked for this; telling it what it just did is
              // the mail nobody wants.
              notifyEmail: null,
              serviceName: service?.name ?? "your appointment",
              startsAt: booking.startsAt,
              timeZone: settings.timeZone,
              customerName: booking.customerName,
              manageUrl: manageLink(booking.manageToken),
              accountUrl: await accountUrlFor(orgId, booking.contactId),
              invoiceUrl,
            });
          }

          if (status === "cancelled") {
            await releaseBill(orgId, booking);
            await announceChange({
              orgId: orgId,
              change: "cancelled",
              by: "the business",
              to: booking.customerEmail,
              notifyEmail: null,
              serviceName: service?.name ?? "your appointment",
              startsAt: booking.startsAt,
              timeZone: settings.timeZone,
              customerName: booking.customerName,
              // A request that was turned down is not a booking that was
              // called off, and saying "cancelled" to somebody who never had
              // one reads as an appointment they have lost.
              wasRequest: was.status === "pending",
            });
          }
        }

        return c.json({ booking });
      },
    );

    /**
     * Try the invoice again, for a booking whose bill was refused.
     *
     * The usual reason is one somebody fixes elsewhere — an exchange rate
     * recorded under Money, a period reopened — and then wants the bill to
     * exist without re-booking the customer. The failure is claimed before
     * anything is raised, so two presses a moment apart are one attempt and
     * one invoice; a second failure writes its reason back onto the row.
     * Cancelled and unconfirmed bookings owe nothing yet, and are refused.
     */
    ctx.app.post(
      "/api/scheduling/bookings/:id/invoice",
      requireSession(),
      requirePermission({ scheduling: ["update"] }),
      async (c) => {
        const orgId = activeOrganizationId(c.get("session"));
        const id = c.req.param("id") ?? "";
        const [claimed] = await db
          .update(bookings)
          .set({ invoiceError: null, invoiceFailedAt: null })
          .where(
            and(
              eq(bookings.id, id),
              eq(bookings.organizationId, orgId),
              isNull(bookings.invoiceId),
              isNotNull(bookings.invoiceError),
              inArray(bookings.status, ["confirmed", "completed", "no_show"]),
            ),
          )
          .returning();
        if (!claimed) {
          const [exists] = await db
            .select({ id: bookings.id })
            .from(bookings)
            .where(and(eq(bookings.id, id), eq(bookings.organizationId, orgId)))
            .limit(1);
          return exists
            ? c.json(
                { error: "this booking has no failed invoice to retry" },
                409,
              )
            : c.json({ error: "not found" }, 404);
        }

        const [service] = await db
          .select()
          .from(services)
          .where(
            and(
              eq(services.id, claimed.serviceId),
              eq(services.organizationId, orgId),
            ),
          )
          .limit(1);
        if (service) {
          await billBooking(orgId, claimed, service, claimed.contactId);
        }

        const [booking] = await db
          .select()
          .from(bookings)
          .where(and(eq(bookings.id, id), eq(bookings.organizationId, orgId)))
          .limit(1);
        return c.json({ booking });
      },
    );

    /**
     * Why a time is not on offer.
     *
     * "Tuesday shows nothing" is the support question this module actually
     * gets, and the answer is always one of a handful of things: the day is
     * outside the hours, an override closed it, somebody's own calendar has an
     * hour in it, the lead time swallowed today, or the booking window ends
     * before the date asked about.
     *
     * It reports what availability *used*, filled by the same call that
     * computed the slots — not gathered a second time. An explanation that
     * re-derives its inputs will one day disagree with the page it is
     * explaining, and a wrong explanation sends somebody hunting a problem
     * they do not have.
     */
    ctx.app.get(
      "/api/scheduling/troubleshoot",
      requireSession(),
      requirePermission({ scheduling: ["read"] }),
      async (c) => {
        const orgId = activeOrganizationId(c.get("session"));
        const serviceId = c.req.query("serviceId") ?? "";
        const [service] = await db
          .select()
          .from(services)
          .where(
            and(eq(services.id, serviceId), eq(services.organizationId, orgId)),
          )
          .limit(1);
        if (!service) return c.json({ error: "not found" }, 404);

        const settings = await settingsFor(orgId);
        const today = new Intl.DateTimeFormat("en-CA", {
          timeZone: settings.timeZone,
        }).format(new Date());
        const asked = c.req.query("date") ?? "";
        const date = /^\d{4}-\d{2}-\d{2}$/.test(asked) ? asked : today;

        const trace: AvailabilityTrace = {
          timeZone: settings.timeZone,
          windows: [],
          overrides: [],
          busy: [],
          leadTimeMinutes: 0,
        };
        const slots = await availableSlots(
          orgId,
          service,
          date,
          settings,
          undefined,
          trace,
        );

        /**
         * The findings, in the order somebody would check them.
         *
         * Said in sentences rather than returned as flags: whoever opens this
         * is looking at an empty Tuesday and wants to be told what to change,
         * not handed a shape to interpret.
         */
        const weekday = new Date(`${date}T12:00:00Z`).getUTCDay();
        const notes: string[] = [];
        const forToday = trace.windows.filter((w) => w.weekday === weekday);
        if (forToday.length === 0) {
          notes.push("No opening hours are set for that weekday.");
        }
        const closure = trace.overrides.find((o) => o.onDate === date);
        if (closure?.closed) {
          notes.push("A date override closes that day.");
        } else if (closure) {
          notes.push(
            `A date override replaces the hours with ${closure.startsAt}–${closure.endsAt}.`,
          );
        }
        /*
         * Days, compared as days, and the reason named.
         *
         * Both ends of a booking window are whole days where the business is, and
         * these compared the date against an instant: west of Greenwich the day
         * *after* the window closed was still `${date}T00:00:00Z` < the end of the
         * last local day, so the troubleshooter said nothing about it. Silence
         * from the tool somebody opens to find out why a day is empty.
         *
         * And three settings can close that window — a rolling number of days on
         * the service, a fixed end date on the service, and how far ahead the
         * instance offers at all. "Past the end of the booking window" was true of
         * all three and no use to somebody working out which box to change; the
         * instance-wide one is the box nobody would think to look in.
         */
        const lastDay = trace.notAfter
          ? utcToZoned(trace.notAfter, trace.timeZone).date
          : null;
        const firstDay = trace.notBefore
          ? utcToZoned(trace.notBefore, trace.timeZone).date
          : null;
        if (lastDay && date > lastDay) {
          notes.push(
            trace.because === "horizon"
              ? `That date is past how far ahead this instance offers — ${lastDay} is the last day. Booking → Settings sets it.`
              : trace.because === "rolling"
                ? `That date is past this service's rolling window — ${lastDay} is the last day.`
                : `That date is past the end of this service's booking window, which closes on ${lastDay}.`,
          );
        }
        if (firstDay && date < firstDay) {
          notes.push(
            `That date is before this service's booking window opens on ${firstDay}.`,
          );
        }
        if (date === today && trace.leadTimeMinutes > 0) {
          notes.push(
            `${trace.leadTimeMinutes} minutes of notice is required, so part of today is never offered.`,
          );
        }
        if (trace.busy.length > 0) {
          notes.push(
            `${trace.busy.length} thing(s) are in the way that day — see below.`,
          );
        }
        if (slots.length > 0 && notes.length === 0) {
          notes.push("Nothing is in the way; those times are on offer.");
        }

        return c.json({
          date,
          timeZone: trace.timeZone,
          service: { id: service.id, name: service.name },
          slots: slots.map((slot) => slot.toISOString()),
          hoursThatDay: forToday,
          overrides: trace.overrides.filter((o) => o.onDate === date),
          busy: trace.busy
            .filter(
              (b) =>
                // That day where the business is, not in UTC.
                b.endsAt > zonedTimeToUtc(date, "00:00", trace.timeZone) &&
                b.startsAt <
                  zonedTimeToUtc(nextDate(date), "00:00", trace.timeZone),
            )
            .map((b) => ({
              startsAt: b.startsAt.toISOString(),
              endsAt: b.endsAt.toISOString(),
              source: b.source,
            })),
          leadTimeMinutes: trace.leadTimeMinutes,
          notes,
        });
      },
    );

    /** Everything that has happened to one booking, oldest first. */
    ctx.app.get(
      "/api/scheduling/bookings/:id/history",
      requireSession(),
      requirePermission({ scheduling: ["read"] }),
      async (c) => {
        const orgId = activeOrganizationId(c.get("session"));
        const [booking] = await db
          .select({ id: bookings.id })
          .from(bookings)
          .where(
            and(
              eq(bookings.id, c.req.param("id") ?? ""),
              eq(bookings.organizationId, orgId),
            ),
          )
          .limit(1);
        if (!booking) return c.json({ error: "not found" }, 404);
        const history = await historyFor(orgId, booking.id);
        // Who an assignment moved between, by name, for a reader who cannot
        // ask the picker's list; see `namesFor`.
        const names = await namesFor(
          orgId,
          history.flatMap((entry) =>
            entry.action === "assigned"
              ? [entry.detail?.from, entry.detail?.to].map((id) =>
                  typeof id === "string" ? id : null,
                )
              : [],
          ),
        );
        return c.json({ history, names });
      },
    );

    // --- the page a customer books on ----------------------------------------

    /**
     * Registered before the SPA's catch-all, so /book belongs to booking
     * rather than falling through to the business's own application. A
     * customer choosing an appointment should never meet a sign-in form.
     */
    ctx.app.get("/book", async (c) => {
      /*
       * The reader's limit, on the pages a customer actually opens.
       *
       * The JSON doors beside these have been limited since they were written —
       * `/api/booking/services` and `/api/booking/slots` — and the HTML pages
       * that do strictly more work had nothing. Drawing this page computes a
       * fortnight of availability to shade the grid, so it is the dearest thing
       * here to ask for and was the only one anybody could ask for without
       * limit. The guard had landed on the route a script would use rather than
       * the one a business's own page serves, which is this module's recurring
       * mistake and now its third fix.
       */
      if (readingTooFast(c)) {
        return c.html(await tooFastHere(), 429);
      }
      const orgId = await openForBooking();
      if (!orgId) return c.notFound();

      const rows = await db
        .select()
        .from(services)
        .where(
          and(
            eq(services.organizationId, orgId),
            eq(services.active, true),
            eq(services.publicBookable, true),
          ),
        )
        .orderBy(asc(services.name));

      /*
       * The business's own currency and its own way of writing one. This
       * module stores a price and no currency, so every price on the public
       * booking page was offered in dollars whoever was offering it.
       */
      const [currency, country] = await Promise.all([
        baseCurrency(orgId),
        businessCountry(orgId),
      ]);
      return c.html(
        servicesPage(
          rows,
          await businessName(orgId),
          currency,
          moneyLocale(country),
          await creditFor(orgId),
        ),
      );
    });

    /**
     * The embed script, served from the instance it embeds.
     *
     * Public and cacheable: it is the same file for every visitor and holds
     * nothing about the business. Cached for an hour rather than forever, so
     * a fix reaches the websites that have already pasted the tag.
     */
    ctx.app.get("/booking/embed.js", (c) => {
      c.header("content-type", "application/javascript; charset=utf-8");
      c.header("cache-control", "public, max-age=3600");
      return c.body(EMBED_SCRIPT);
    });

    ctx.app.get("/book/:serviceId", async (c) => {
      /*
       * The reader's limit, on the pages a customer actually opens.
       *
       * The JSON doors beside these have been limited since they were written —
       * `/api/booking/services` and `/api/booking/slots` — and the HTML pages
       * that do strictly more work had nothing. Drawing this page computes a
       * fortnight of availability to shade the grid, so it is the dearest thing
       * here to ask for and was the only one anybody could ask for without
       * limit. The guard had landed on the route a script would use rather than
       * the one a business's own page serves, which is this module's recurring
       * mistake and now its third fix.
       */
      if (readingTooFast(c)) {
        return c.html(await tooFastHere(), 429);
      }
      const orgId = await openForBooking();
      if (!orgId) return c.notFound();

      const [service] = await db
        .select()
        .from(services)
        .where(
          and(
            eq(services.id, c.req.param("serviceId")),
            eq(services.organizationId, orgId),
            eq(services.active, true),
            eq(services.publicBookable, true),
          ),
        )
        .limit(1);
      if (!service) return c.notFound();

      const settings = await settingsFor(orgId);
      const view = await calendarView(orgId, service, settings, {
        date: c.req.query("date"),
        month: c.req.query("month"),
        clock: c.req.query("clock"),
      });
      // Whose website may frame this — the same list that decides who may
      // call the API from one.
      c.header(
        "content-security-policy",
        frameAncestors(settings.allowedOrigins),
      );
      return c.html(
        slotsPage({
          service,
          businessName: await businessName(orgId),
          credit: await creditFor(orgId),
          currency: await baseCurrency(orgId),
          locale: moneyLocale(await businessCountry(orgId)),
          timeZone: settings.timeZone,
          date: view.date,
          month: view.month,
          minMonth: view.minMonth,
          maxMonth: view.maxMonth,
          openDays: view.openDays,
          clock: view.clock,
          embed: c.req.query("embed") === "1",
          address: addressQuestion(service, settings),
          slots: view.slots.map((s) => s.toISOString()),
          // What this business asks before somebody turns up.
          questions: await questionsFor(orgId, service.id),
          // And whether the whole course can be taken in one go.
          recurring:
            service.recurringMax > 1
              ? {
                  max: service.recurringMax,
                  interval: service.recurringInterval,
                }
              : null,
        }),
      );
    });

    /**
     * The same page, opened with a private link.
     *
     * Its own address rather than a query string on the public one: the token
     * has to survive picking a different day, and a credential that falls off
     * when somebody clicks Thursday is a link that works once and then does
     * not. The service need not be on the public page at all — that is what
     * the link is for.
     */
    ctx.app.get("/book/link/:token", async (c) => {
      /*
       * The reader's limit, on the pages a customer actually opens.
       *
       * The JSON doors beside these have been limited since they were written —
       * `/api/booking/services` and `/api/booking/slots` — and the HTML pages
       * that do strictly more work had nothing. Drawing this page computes a
       * fortnight of availability to shade the grid, so it is the dearest thing
       * here to ask for and was the only one anybody could ask for without
       * limit. The guard had landed on the route a script would use rather than
       * the one a business's own page serves, which is this module's recurring
       * mistake and now its third fix.
       */
      if (readingTooFast(c)) {
        return c.html(await tooFastHere(), 429);
      }
      const orgId = await openForBooking();
      if (!orgId) return c.notFound();
      const token = c.req.param("token") ?? "";
      const link = await resolveLink(token);
      if (!link) {
        return c.html(expiredLinkPage(await businessName(orgId)), 410);
      }

      const [service] = await db
        .select()
        .from(services)
        .where(
          and(
            eq(services.id, link.serviceId),
            eq(services.organizationId, orgId),
            eq(services.active, true),
          ),
        )
        .limit(1);
      if (!service) return c.notFound();

      const settings = await settingsFor(orgId);
      // A link exists to book what the public page does not offer, so how far
      // ahead the *page* reaches is not this link's bound. See
      // `withoutTheHorizon`.
      const view = await calendarView(
        orgId,
        service,
        withoutTheHorizon(settings),
        {
          date: c.req.query("date"),
          month: c.req.query("month"),
          clock: c.req.query("clock"),
        },
      );
      c.header(
        "content-security-policy",
        frameAncestors(settings.allowedOrigins),
      );
      return c.html(
        slotsPage({
          service,
          businessName: await businessName(orgId),
          credit: await creditFor(orgId),
          currency: await baseCurrency(orgId),
          locale: moneyLocale(await businessCountry(orgId)),
          timeZone: settings.timeZone,
          date: view.date,
          month: view.month,
          minMonth: view.minMonth,
          maxMonth: view.maxMonth,
          openDays: view.openDays,
          clock: view.clock,
          embed: c.req.query("embed") === "1",
          address: addressQuestion(service, settings),
          slots: view.slots.map((slot) => slot.toISOString()),
          questions: await questionsFor(orgId, service.id),
          recurring:
            service.recurringMax > 1
              ? {
                  max: service.recurringMax,
                  interval: service.recurringInterval,
                }
              : null,
          linkToken: token,
        }),
      );
    });

    /** And the form on it posts back to the same address. */
    ctx.app.post("/book/link/:token", async (c) => {
      const orgId = await openForBooking();
      if (!orgId) return c.notFound();
      const token = c.req.param("token") ?? "";

      if (bookingTooFast(c)) {
        return c.html(tooFastPage(await businessName(orgId)), 429);
      }

      const form = await c.req.formData().catch(() => null);
      const body = Object.fromEntries(
        [...(form?.entries() ?? [])].map(([k, v]) => [k, String(v)]),
      );

      // Accepted and ignored, as everywhere else a stranger can post. The
      // form beside this one had it and this one did not.
      if (looksAutomated(body)) {
        return c.html(
          confirmedPage({
            businessName: await businessName(orgId),
            credit: await creditFor(orgId),
            serviceName: "your appointment",
            startsAt: new Date().toISOString(),
            timeZone: (await settingsFor(orgId)).timeZone,
            email: null,
          }),
        );
      }

      const result = await createBooking(orgId, {
        serviceId: "",
        startsAt: body.startsAt ?? "",
        name: body.name ?? "",
        email: body.email ?? "",
        phone: body.phone,
        notes: body.notes,
        address: body.address,
        postcode: body.postcode,
        given: body,
        repeat: body.repeat,
        // The link decides the service, not the form: a hidden field naming
        // one would let anybody book anything through a link meant for a
        // single appointment.
        privateToken: token,
      });

      if (result.error === "taken") {
        return c.html(
          takenPage(await businessName(orgId), `link/${token}`),
          409,
        );
      }
      if (result.error || !result.booking) {
        return c.html(expiredLinkPage(await businessName(orgId)), 410);
      }
      return c.redirect(`/booking/manage/${result.booking.manageToken}`, 303);
    });

    /** The form posts here; the JSON endpoint stays for embedded widgets. */
    ctx.app.post("/book/:serviceId", async (c) => {
      const orgId = await openForBooking();
      if (!orgId) return c.notFound();

      if (bookingTooFast(c)) {
        return c.html(tooFastPage(await businessName(orgId)), 429);
      }

      const form = await c.req.formData().catch(() => null);
      const body = Object.fromEntries(
        [...(form?.entries() ?? [])].map(([k, v]) => [k, String(v)]),
      );

      // Accepted and ignored, as everywhere else a stranger can post.
      if (looksAutomated(body)) {
        return c.html(
          confirmedPage({
            businessName: await businessName(orgId),
            credit: await creditFor(orgId),
            serviceName: "your appointment",
            startsAt: new Date().toISOString(),
            timeZone: (await settingsFor(orgId)).timeZone,
            email: null,
          }),
        );
      }

      const result = await createBooking(orgId, {
        serviceId: c.req.param("serviceId"),
        startsAt: body.startsAt ?? "",
        name: body.name ?? "",
        email: body.email ?? "",
        phone: body.phone,
        notes: body.notes,
        address: body.address,
        postcode: body.postcode,
        given: body,
        repeat: body.repeat,
      });

      /*
       * Back to the calendar, with the reason and the times still free.
       *
       * A slot going while somebody was typing used to end on a page of its own
       * — a sentence and a link back to the start — which is a dead end on the
       * one screen in this product a stranger uses. The branch below already
       * had the right answer for every other refusal, so "taken" takes it too:
       * the same calendar, one line saying what happened, and the alternatives
       * on screen rather than a click away.
       *
       * Known limit: the answers are not carried back yet. `given` holds them and
       * `slotsPage` has nowhere to put them; pre-filling would fix this branch
       * and the "taken" one together, and is the next thing to do here.
       */
      const backToSlots = async (problem: string, status: 400 | 409) => {
        const settings = await settingsFor(orgId);
        /*
         * The same four conditions the page itself is fetched under.
         *
         * This asked by id alone — no organization, no `active`, no
         * `publicBookable` — and it is reached whenever `createBooking` returns any
         * error, including the one it returns for a missing name before it has
         * looked at the service at all. So posting an empty body to
         * `/book/<any-service-id>` rendered that service's name, price,
         * description, duration, location and every one of its custom questions
         * with their options: exactly the internal and invitation-only services the
         * GET route three hundred lines up is careful to hide.
         */
        const [service] = await db
          .select()
          .from(services)
          .where(
            and(
              eq(services.id, c.req.param("serviceId")),
              eq(services.organizationId, orgId),
              eq(services.active, true),
              eq(services.publicBookable, true),
            ),
          )
          .limit(1);
        if (!service) return c.notFound();
        const view = await calendarView(orgId, service, settings, {});
        return c.html(
          slotsPage({
            service,
            businessName: await businessName(orgId),
            credit: await creditFor(orgId),
            timeZone: settings.timeZone,
            date: view.date,
            month: view.month,
            minMonth: view.minMonth,
            maxMonth: view.maxMonth,
            openDays: view.openDays,
            slots: view.slots.map((s) => s.toISOString()),
            questions: await questionsFor(orgId, service.id),
            address: addressQuestion(service, settings),
            // Why it came back, rather than an unexplained empty form.
            problem,
          }),
          status,
        );
      };

      if (result.error === "taken") {
        return backToSlots(
          "Someone booked that time while you were filling this in. Nothing has been confirmed and you have not been charged — pick another below.",
          409,
        );
      }
      if (result.error || !result.booking) {
        return backToSlots(
          result.error ?? "That booking could not be taken.",
          400,
        );
      }

      const settings = await settingsFor(orgId);
      return c.html(
        confirmedPage({
          businessName: await businessName(orgId),
          credit: await creditFor(orgId),
          serviceName: result.serviceName ?? "your appointment",
          startsAt: result.booking.startsAt.toISOString(),
          timeZone: settings.timeZone,
          email: result.booking.customerEmail,
          mailWorks: mailConfigured(),
          series: result.series ?? null,
          manageUrl: result.booking.manageToken
            ? `/booking/manage/${result.booking.manageToken}`
            : null,
          // A service that has to be agreed to gets the page that says so.
          pending: result.booking.status === "pending",
        }),
      );
    });

    // --- the customer's own booking ------------------------------------------

    /**
     * Moving or cancelling without an account.
     *
     * The link they were emailed is the credential, the same way a shared
     * invoice works. It is the alternative to ringing up during working hours
     * — and to simply not turning up, which costs the business the slot.
     */
    const bookingByToken = async (token: string) => {
      if (token.length < 32) return null;
      const [row] = await db
        .select()
        .from(bookings)
        .where(eq(bookings.manageToken, token))
        .limit(1);
      // Compared again in constant time: the lookup above is an index probe,
      // and the value it was found by is the whole credential.
      if (!row?.manageToken || !tokenMatches(token, row.manageToken)) {
        return null;
      }
      return row;
    };

    /**
     * How close to the appointment a customer may still change it.
     *
     * Set by James, 21 September: nothing inside twenty-four hours. A slot
     * given up the night before is a slot nobody else can take, and the
     * business has already turned other people away for it.
     *
     * Cancelling is deliberately *not* held to this. Somebody who cannot
     * cancel does not turn up anyway, and a business would rather have the
     * hour's notice than the silence — so the page says plainly that it is
     * too late to move it, and still lets them say they are not coming.
     */
    const CHANGE_CUTOFF_HOURS = 24;
    const stillMovable = (startsAt: Date, now = new Date()) =>
      startsAt.getTime() - now.getTime() > CHANGE_CUTOFF_HOURS * 3_600_000;

    /** The next fortnight, as days somebody can choose between. */
    const daysAhead = async (
      organizationId: string,
      service: typeof services.$inferSelect,
      settings: Awaited<ReturnType<typeof settingsFor>>,
      from: Date,
      /** The booking these are offered as new times for. */
      moving: string,
    ) => {
      const out: {
        date: string;
        label: string;
        free: number;
        slots: Date[];
      }[] = [];
      /*
       * Counted in dates, not in days of milliseconds. From half past eleven
       * at night, twenty-four hours later is half past midnight two dates on
       * when the clocks go forward, so 8 March was never offered, and when
       * they go back 1 November was offered twice.
       */
      const [y, m, d] = new Intl.DateTimeFormat("en-CA", {
        timeZone: settings.timeZone,
      })
        .format(from)
        .split("-")
        .map(Number) as [number, number, number];
      for (let ahead = 0; ahead < 14; ahead++) {
        const date = new Date(Date.UTC(y, m - 1, d + ahead))
          .toISOString()
          .slice(0, 10);
        const at = zonedTimeToUtc(date, "12:00", settings.timeZone);
        const slots = await offeredSlots(
          organizationId,
          service,
          date,
          settings,
          moving,
        );
        out.push({
          date,
          label: new Intl.DateTimeFormat("en-US", {
            timeZone: settings.timeZone,
            weekday: "short",
            day: "numeric",
            month: "short",
          }).format(at),
          free: slots.length,
          slots,
        });
      }
      return out;
    };

    const manageView = async (
      booking: typeof bookings.$inferSelect,
      message?: string,
      showDate?: string,
      theme?: CustomerTheme,
    ) => {
      const settings = await settingsFor(booking.organizationId);
      const [service] = await db
        .select()
        .from(services)
        .where(
          and(
            eq(services.id, booking.serviceId),
            eq(services.organizationId, booking.organizationId),
          ),
        )
        .limit(1);

      const bookedDate = new Intl.DateTimeFormat("en-CA", {
        timeZone: settings.timeZone,
      }).format(booking.startsAt);

      /*
       * A fortnight of days, not one.
       *
       * This offered the booking's own day and nothing else, so "move it"
       * meant "move it by an hour" and anybody who needed next week had to
       * ring. Starting from today rather than from the appointment, because
       * somebody moving a Friday booking usually wants it sooner.
       */
      // A service switched off, or a diary put away under Modules, offers no
      // new times — its existing bookings can still be cancelled, but not
      // moved into a diary that has closed.
      const days =
        service?.active &&
        !(await putAway(booking.organizationId, "scheduling"))
          ? await daysAhead(
              booking.organizationId,
              service,
              settings,
              new Date(),
              booking.id,
            )
          : [];
      const showing =
        days.find((day) => day.date === showDate)?.date ??
        days.find((day) => day.free > 0)?.date ??
        bookedDate;

      // Minus the slot they are already in — it is not a move, and offering it
      // reads as a mistake.
      const open = (days.find((day) => day.date === showing)?.slots ?? [])
        .filter((slot) => slot.getTime() !== booking.startsAt.getTime())
        .slice(0, 24);

      /**
       * The rest of the course, if this is part of one.
       *
       * Only what is still to come and still standing: offering to cancel
       * appointments that have already happened would be a button that reads
       * as though it undoes them.
       */
      const rest = booking.seriesId
        ? await db
            .select({ id: bookings.id })
            .from(bookings)
            .where(
              and(
                eq(bookings.seriesId, booking.seriesId),
                eq(bookings.status, "confirmed"),
                gte(bookings.startsAt, new Date()),
              ),
            )
        : [];

      /*
       * How long the course is, which is the other half of "which one is this".
       *
       * `rest` counts what is still to come, so it cannot say that this is the
       * second of six — a customer two weeks into a course sees four left and
       * no idea where they are. Counted over the whole series, cancellations
       * included, because the course is what they bought.
       */
      const [wholeSeries] = booking.seriesId
        ? await db
            .select({ total: sql<number>`count(*)::int` })
            .from(bookings)
            .where(eq(bookings.seriesId, booking.seriesId))
        : [];

      return managePage({
        businessName: await businessName(booking.organizationId),
        credit: await creditFor(booking.organizationId),
        serviceName: service?.name ?? "your appointment",
        startsAt: booking.startsAt.toISOString(),
        timeZone: settings.timeZone,
        status: booking.status,
        token: booking.manageToken ?? "",
        slots: open.map((slot) => slot.toISOString()),
        days: days.map(({ date, label, free }) => ({ date, label, free })),
        showing,
        canChange: stillMovable(booking.startsAt),
        cutoffHours: CHANGE_CUTOFF_HOURS,
        message,
        series: booking.seriesId
          ? {
              remaining: Math.max(0, rest.length - 1),
              index: booking.seriesIndex,
              total: wholeSeries?.total ?? 0,
            }
          : null,
        path: `/booking/manage/${booking.manageToken ?? ""}`,
        theme,
      });
    };

    ctx.app.get("/booking/manage/:token", async (c) => {
      /*
       * Before the lookup, like the two routes that act on it.
       *
       * Cancel and reschedule have refused early since they were written, so
       * that guessing a token costs a refusal rather than a query. The page
       * itself was the cheap one to ask for and the dearest to answer: a scan
       * of every booking the business has ever taken, and then a fortnight of
       * availability drawn behind it. The index this now has makes the lookup
       * cheap; the fortnight is still fourteen computations, and this is what
       * stops somebody asking for a thousand of them.
       *
       * The reader's limit rather than the booker's: opening this page, pressing
       * "24h" and looking at three days is five requests, and a customer sent
       * here by an email is not somebody enumerating tokens.
       */
      if (readingTooFast(c)) {
        return c.html(await tooFastHere(), 429);
      }
      const booking = await bookingByToken(c.req.param("token") ?? "");
      // A wrong token is a 404 rather than a refusal: telling somebody a link
      // is real but not theirs is telling them something.
      if (!booking) return c.notFound();

      // Light or dark, chosen here or anywhere else the customer has been.
      const { theme, setCookie } = customerThemeFor({
        query: (name) => c.req.query(name),
        header: (name) => c.req.header(name),
      });
      if (setCookie) c.header("set-cookie", setCookie, { append: true });

      return c.html(
        await manageView(booking, undefined, c.req.query("date"), theme),
      );
    });

    ctx.app.post("/booking/manage/:token/cancel", async (c) => {
      // Before the token is looked up, so guessing costs a refusal rather
      // than a query: this cancels somebody's appointment.
      if (bookingTooFast(c)) {
        return c.html(await tooFastHere(), 429);
      }
      const booking = await bookingByToken(c.req.param("token") ?? "");
      if (!booking) return c.notFound();

      /**
       * One, or the rest of the course.
       *
       * Only what is still to come: cancelling a series must not reach back
       * and mark appointments that have already happened as cancelled, which
       * would rewrite what the business actually did.
       */
      const wholeSeries =
        c.req.query("series") === "1" && Boolean(booking.seriesId);

      /*
       * The cancel claims itself: only a row that was not cancelled yet comes
       * back, and only the request that got one tells anybody. Read first and
       * written after, five presses of the button wrote five "cancelled" lines
       * into the history and sent the business five emails about one empty
       * chair.
       */
      const cancelled =
        booking.status === "cancelled"
          ? []
          : await db
              .update(bookings)
              .set({ status: "cancelled", cancelledAt: new Date() })
              .where(
                and(
                  eq(bookings.organizationId, booking.organizationId),
                  wholeSeries
                    ? and(
                        eq(bookings.seriesId, booking.seriesId as string),
                        /*
                         * Anything the course still holds, not only what was
                         * agreed. `pending` took its hour off the page as of
                         * 2026-09-27, so a course of six requests cancelled
                         * here left five hours held against a business nobody
                         * could give them back to.
                         */
                        inArray(bookings.status, ["pending", "confirmed"]),
                        gte(bookings.startsAt, new Date()),
                      )
                    : and(
                        eq(bookings.id, booking.id),
                        ne(bookings.status, "cancelled"),
                      ),
                ),
              )
              .returning({ id: bookings.id });

      if (cancelled.length > 0) {
        // One course is one bill, so asking once covers every session the
        // series cancel just reached.
        await releaseBill(booking.organizationId, booking);
        await record(
          booking.organizationId,
          booking.id,
          "cancelled",
          "customer",
          wholeSeries ? { series: true } : undefined,
        );

        // The business finds out from the record rather than from an empty
        // chair, and the contact's timeline says what happened.
        if (booking.contactId) {
          await db.insert(schema.activities).values({
            organizationId: booking.organizationId,
            contactId: booking.contactId,
            type: "note",
            body: `Canceled their booking for ${whenInWords(
              booking.startsAt,
              await timezoneFor(booking.organizationId),
              moneyLocale(await businessCountry(booking.organizationId)),
            )}`,
            occurredAt: new Date(),
          });
        }

        /*
         * And the business is actually told.
         *
         * The activity row above was the whole of it until 2026-09-27 — a
         * line on a contact's timeline, which nobody is watching at half
         * past four on the day somebody drops out. The hour is back on the
         * page and nobody knows it is free.
         */
        const settings = await settingsFor(booking.organizationId);
        const [service] = await db
          .select({ name: services.name })
          .from(services)
          .where(eq(services.id, booking.serviceId))
          .limit(1);
        await announceChange({
          orgId: booking.organizationId,
          change: "cancelled",
          by: "the customer",
          to: booking.customerEmail,
          notifyEmail: settings.notifyEmail,
          serviceName: service?.name ?? "your appointment",
          startsAt: booking.startsAt,
          timeZone: settings.timeZone,
          customerName: booking.customerName,
          wasRequest: booking.status === "pending",
        });
      }

      return c.html(await manageView({ ...booking, status: "cancelled" }));
    });

    ctx.app.post("/booking/manage/:token/reschedule", async (c) => {
      if (bookingTooFast(c)) {
        return c.html(await tooFastHere(), 429);
      }
      const booking = await bookingByToken(c.req.param("token") ?? "");
      if (!booking) return c.notFound();
      if (booking.status === "cancelled") {
        return c.html(await manageView(booking));
      }

      /*
       * The same rule the page drew itself with.
       *
       * A page held open since yesterday still has its buttons, and a form
       * post is a URL anybody can repeat — so the cutoff is checked here as
       * well, where the booking actually moves.
       */
      if (!stillMovable(booking.startsAt)) {
        return c.html(
          await manageView(
            booking,
            `It is less than ${CHANGE_CUTOFF_HOURS} hours away now, so it can no longer be moved online.`,
          ),
        );
      }

      const form = await c.req.formData().catch(() => null);
      const wanted = asTextOrNothing(form?.get("startsAt"), "startsAt") ?? "";
      const startsAt = new Date(wanted);
      if (Number.isNaN(startsAt.getTime())) {
        return c.html(await manageView(booking, "Pick a time from the list."));
      }

      const settings = await settingsFor(booking.organizationId);
      const [service] = await db
        .select()
        .from(services)
        .where(
          and(
            eq(services.id, booking.serviceId),
            eq(services.organizationId, booking.organizationId),
          ),
        )
        .limit(1);
      if (!service) return c.notFound();
      /*
       * Switched off is switched off for a move as well.
       *
       * Only the new-booking paths asked whether the service was still
       * offered, so a manage link from before it was switched off could take
       * a fresh time in it — the page drew a fortnight of them. Cancelling
       * stays open; it gives the time back rather than taking one.
       */
      if (!service.active) {
        return c.html(
          await manageView(
            booking,
            "This service is no longer offered, so the booking can no longer be moved online.",
          ),
        );
      }

      /*
       * Put away is put away for a move as well. A new time is a new
       * appointment taken, and a business that put Scheduling away under
       * Modules has stopped taking them; cancelling stays open, because it
       * gives a time back.
       */
      if (await putAway(booking.organizationId, "scheduling")) {
        return c.html(
          await manageView(
            booking,
            "Bookings are closed for now, so this one can no longer be moved online.",
          ),
        );
      }

      /**
       * Checked against what is actually free, not against what the page
       * showed: somebody else may have taken it while this page was open. The
       * booking being moved is left out of the diary it is checked against,
       * so moving it a quarter of an hour inside its own time is not refused
       * as a clash with itself.
       *
       * Held under the same advisory lock `createBooking` takes for a new
       * booking, keyed the same way — the check and the write are otherwise
       * two separate statements, and a new booking could slot into the gap
       * between them and land on the same time this reschedule is about to
       * claim.
       */
      const date = new Intl.DateTimeFormat("en-CA", {
        timeZone: settings.timeZone,
      }).format(startsAt);
      const endsAt = new Date(
        startsAt.getTime() + service.durationMinutes * 60_000,
      );
      // The whole diary, the same lock a new booking takes: see `inTheDiary`.
      const moved = await inTheDiary(booking.organizationId, async (tx) => {
        const open = await offeredSlots(
          booking.organizationId,
          service,
          date,
          settings,
          booking.id,
        );
        if (!open.some((slot) => slot.getTime() === startsAt.getTime())) {
          return null;
        }
        /*
         * Who takes it at the new time, decided again.
         *
         * The move kept the hosts it was booked with, so a round-robin
         * booking stayed with somebody who had since left the business — or
         * who was busy then, since the free-time check only proves somebody
         * is. A service with no team keeps whoever the business put on it.
         */
        const assigned =
          service.assignment === "single"
            ? null
            : await hostsFor(
                booking.organizationId,
                service,
                startsAt,
                settings,
                booking.id,
              );
        const [row] = await tx
          .update(bookings)
          .set({
            ...(assigned ?? {}),
            startsAt,
            endsAt,
            // What it was moved from, so the history is not lost in an
            // overwrite — the business needs to know it changed.
            rescheduledFrom: booking.rescheduledFrom ?? booking.startsAt,
            reminderSentAt: null,
          })
          .where(eq(bookings.id, booking.id))
          .returning();
        return row ?? null;
      });
      if (!moved) {
        return c.html(
          await manageView(booking, "That time has just gone. Pick another."),
        );
      }
      await record(
        booking.organizationId,
        booking.id,
        "rescheduled",
        "customer",
        { from: booking.startsAt.toISOString(), to: startsAt.toISOString() },
      );

      if (booking.contactId) {
        await db.insert(schema.activities).values({
          organizationId: booking.organizationId,
          contactId: booking.contactId,
          type: "note",
          body: `Moved their booking to ${whenInWords(
            startsAt,
            await timezoneFor(booking.organizationId),
            moneyLocale(await businessCountry(booking.organizationId)),
          )}`,
          occurredAt: new Date(),
        });
      }

      /*
       * Both of them get the new time in writing.
       *
       * Nothing was sent at all before this. The business had an activity row
       * to notice; the customer had a confirmation email still naming the old
       * hour, which is the one they will read again the night before.
       */
      await announceChange({
        orgId: booking.organizationId,
        change: "moved",
        by: "the customer",
        to: booking.customerEmail,
        notifyEmail: settings.notifyEmail,
        serviceName: service.name,
        startsAt,
        movedFrom: booking.startsAt,
        timeZone: settings.timeZone,
        customerName: booking.customerName,
        manageUrl: manageLink(booking.manageToken),
      });

      return c.html(
        await manageView(moved ?? booking, "Moved. That is your new time."),
      );
    });

    // --- calendar feed -------------------------------------------------------

    /**
     * The subscribe URL, minted on first use. `?rotate=1` issues a new token,
     * which is how a business revokes a feed after handing the link around.
     */
    ctx.app.post(
      "/api/scheduling/calendar",
      requireSession(),
      // The feed carries every booking out of the instance, so handing out
      // its address asks settings: update as well.
      requirePermission({ scheduling: ["update"], settings: ["update"] }),
      async (c) => {
        const orgId = activeOrganizationId(c.get("session"));
        const current = await settingsFor(orgId);
        const rotate = c.req.query("rotate") === "1";

        let token = current.calendarToken;
        if (!token || rotate) {
          token = newCalendarToken();
          await db
            .update(schedulingSettings)
            .set({ calendarToken: token, updatedAt: new Date() })
            .where(eq(schedulingSettings.organizationId, orgId));
        }

        // The instance's own address, never the Host this request named: the
        // customer's calendar client fetches it for months.
        return c.json({
          url: `${baseUrl()}/api/booking/calendar/${token}.ics`,
        });
      },
    );

    /**
     * Read-only feed. Unauthenticated by necessity — a calendar client cannot
     * log in — so the token in the path is the whole credential, compared in
     * constant time and never echoed back.
     */
    ctx.app.get("/api/booking/calendar/:token{.+\\.ics}", async (c) => {
      /*
       * The one worth guessing, so the one worth limiting — and limited before
       * anything is looked up.
       *
       * This feed carries every booking with the customer's name and address
       * on it, behind a token and nothing else. The comparison is constant
       * time, which stops the token leaking a character at a time; a limit is
       * what stops it being enumerated.
       *
       * **First, not after `soleOrganization()`.** It sat after, and on an
       * instance holding more than one organization that call answers nothing
       * and returns 404 — so the limit was never reached and the flood was
       * never refused. CI found it, on a database shaped differently from the
       * one it was written against: locally there was one organization, and
       * the test passed for a reason that had nothing to do with the limit.
       * A guard that runs second only guards what the first check lets
       * through.
       *
       * Sixty a minute, because a calendar feed is *meant* to be polled —
       * every client in an office sits behind one address and asks every
       * quarter of an hour. That is a handful; this is not.
       */
      if (readingTooFast(c)) {
        return c.text("too many requests", 429);
      }

      const supplied = c.req.param("token").replace(/\.ics$/, "");
      const orgId = await soleOrganization();
      if (!orgId) return c.notFound();

      const settings = await settingsFor(orgId);
      if (
        !settings.calendarToken ||
        !tokenMatches(supplied, settings.calendarToken)
      ) {
        return c.notFound();
      }

      // A calendar is for what is coming, plus a little history for context.
      const from = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
      const rows = await db
        .select({
          id: bookings.id,
          serviceId: bookings.serviceId,
          startsAt: bookings.startsAt,
          endsAt: bookings.endsAt,
          status: bookings.status,
          customerName: bookings.customerName,
          customerEmail: bookings.customerEmail,
          customerPhone: bookings.customerPhone,
          answers: bookings.answers,
          notes: bookings.notes,
          serviceName: services.name,
        })
        .from(bookings)
        .leftJoin(services, eq(services.id, bookings.serviceId))
        .where(
          and(eq(bookings.organizationId, orgId), gte(bookings.startsAt, from)),
        )
        .orderBy(asc(bookings.startsAt));

      /*
       * The answers travel with the appointment.
       *
       * This feed is what the business actually looks at — on a phone, in a
       * van, the morning of. The breed of the dog was asked for on the form
       * and stored, and left out of the one place it was going to be needed.
       */
      const answered = await labelledAnswers(orgId, rows);

      const body = toCalendar(
        rows.map((b) => ({
          id: b.id,
          startsAt: b.startsAt,
          endsAt: b.endsAt,
          status: b.status,
          summary: `${b.serviceName ?? "Booking"} — ${b.customerName}`,
          description: [
            b.customerEmail,
            b.customerPhone,
            ...(answered[b.id] ?? []).map((a) => `${a.label}: ${a.value}`),
            b.notes,
          ]
            .filter(Boolean)
            .join("\n"),
        })),
        { name: "Bookings", timeZone: settings.timeZone },
      );

      return c.body(body, 200, {
        "content-type": "text/calendar; charset=utf-8",
        // a feed URL that gets indexed is a feed URL that gets crawled
        "x-robots-tag": "noindex",
        "cache-control": "private, max-age=300",
      });
    });

    // --- the public booking page --------------------------------------------

    ctx.app.options("/api/booking/*", async (c) => {
      const orgId = await soleOrganization();
      const settings = orgId ? await settingsFor(orgId) : null;
      // A preflight is the browser asking about the write that follows, and
      // it always carries an Origin. Said out loud because nobody here gets
      // the default any more.
      const decision = originAllowed(
        c.req.header("origin"),
        settings?.allowedOrigins ?? [],
        "write",
        c.req.url,
      );
      if (!decision.allowed) return c.body(null, 403);
      return c.body(null, 204, corsHeaders(decision.echo));
    });

    /** What a customer may book. */
    /**
     * What a private link opens.
     *
     * Reading it spends nothing: somebody looking at the times has not booked
     * anything, and a link that burned a use on being read would be finished
     * by a customer who decided not to come.
     */
    ctx.app.get("/api/booking/private/:token", async (c) => {
      // The token is the whole credential, so guessing is the attack — and the
      // answer computes a day of availability, so each guess costs work.
      // Before the lookup, so a guess costs a refusal rather than a query, and
      // so the refusal does not depend on the lookup succeeding.
      if (readingTooFast(c)) {
        return c.json({ error: "too_many_requests" }, 429);
      }
      // Closed when the diary is, as the link's own page is: a private link
      // books a new appointment, which a business that put Scheduling away
      // has stopped taking.
      const orgId = await openForBooking();
      if (!orgId) return c.notFound();
      const link = await resolveLink(c.req.param("token") ?? "");
      if (!link) return c.json({ error: "expired or used up" }, 404);

      const [service] = await db
        .select()
        .from(services)
        .where(
          and(
            eq(services.id, link.serviceId),
            eq(services.organizationId, orgId),
            eq(services.active, true),
          ),
        )
        .limit(1);
      if (!service) return c.notFound();

      const settings = await settingsFor(orgId);
      const today = new Intl.DateTimeFormat("en-CA", {
        timeZone: settings.timeZone,
      }).format(new Date());
      const asked = c.req.query("date") ?? "";
      const date = /^\d{4}-\d{2}-\d{2}$/.test(asked) ? asked : today;

      /**
       * The times as well as the service.
       *
       * The public slots endpoint refuses anything not on the booking page,
       * which is exactly what a private link points at — so without this the
       * link works as a page and not at all as an embed, and the first person
       * to put one on their own site finds out the hard way.
       */
      // Dropping the instance-wide reach, as the link's own page does: a link
      // exists to book what the public page does not offer, and an embed of it
      // that answered a shorter list than the page would be the page and the
      // widget disagreeing. See `withoutTheHorizon`.
      const slots = await offeredSlots(
        orgId,
        service,
        date,
        withoutTheHorizon(settings),
      );
      return c.json({
        timeZone: settings.timeZone,
        date,
        service: {
          id: service.id,
          name: service.name,
          description: service.description,
          durationMinutes: service.durationMinutes,
          priceCents: service.priceCents,
          seats: service.seats,
        },
        slots: slots.map((slot) => slot.toISOString()),
      });
    });

    ctx.app.get("/api/booking/services", async (c) => {
      const orgId = await openForBooking();
      if (!orgId) return c.json({ services: [] });
      const settings = await settingsFor(orgId);
      /*
       * A read, so a request with no `Origin` is allowed.
       *
       * The Share screen tells a customer to call this from their website's
       * build step, which sends no `Origin` — and so does a same-origin GET from
       * a browser. Refusing those made listing your own website close the path
       * the product had just recommended, and it protected nothing: this answers
       * what the public booking page shows anybody. A named website that is not
       * on the list is still refused, and so is every write.
       */
      const decision = originAllowed(
        c.req.header("origin"),
        settings.allowedOrigins,
        "read",
        c.req.url,
      );
      if (!decision.allowed) return c.json({ error: "not found" }, 404);
      if (readingTooFast(c)) {
        return c.json(
          { error: "too_many_requests" },
          429,
          corsHeaders(decision.echo),
        );
      }

      const rows = await db
        .select()
        .from(services)
        .where(
          and(
            eq(services.organizationId, orgId),
            eq(services.active, true),
            eq(services.publicBookable, true),
          ),
        )
        // The same order as the page this list stands in for. Without it the
        // order is whatever the heap happens to hold, so a business's embedded
        // list reshuffled itself every time somebody edited a service — and a
        // test that read the first row passed or failed on where a row landed.
        .orderBy(asc(services.name));

      return c.json(
        {
          timeZone: settings.timeZone,
          services: rows.map((s) => ({
            id: s.id,
            name: s.name,
            description: s.description,
            durationMinutes: s.durationMinutes,
            priceCents: s.priceCents,
            // So the page can say "3 places left" rather than only offering a
            // time and hoping. One means an ordinary appointment.
            seats: s.seats,
          })),
        },
        200,
        corsHeaders(decision.echo),
      );
    });

    /** Free start times for one service on one day. */
    ctx.app.get("/api/booking/slots", async (c) => {
      const orgId = await openForBooking();
      if (!orgId) return c.json({ slots: [] });
      const settings = await settingsFor(orgId);
      // A read, for the reason above: the same documented call, one step on.
      const decision = originAllowed(
        c.req.header("origin"),
        settings.allowedOrigins,
        "read",
        c.req.url,
      );
      if (!decision.allowed) return c.json({ error: "not found" }, 404);
      if (readingTooFast(c)) {
        return c.json(
          { error: "too_many_requests" },
          429,
          corsHeaders(decision.echo),
        );
      }

      const serviceId = c.req.query("serviceId");
      const date = c.req.query("date");
      if (!serviceId || !date) {
        return c.json(
          { error: "serviceId and date are required" },
          400,
          corsHeaders(decision.echo),
        );
      }

      const [service] = await db
        .select()
        .from(services)
        .where(
          and(
            eq(services.id, serviceId),
            eq(services.organizationId, orgId),
            eq(services.active, true),
            eq(services.publicBookable, true),
          ),
        )
        .limit(1);
      if (!service)
        return c.json({ error: "not found" }, 404, corsHeaders(decision.echo));

      const slots = await offeredSlots(orgId, service, date, settings);
      return c.json(
        {
          date,
          timeZone: settings.timeZone,
          durationMinutes: service.durationMinutes,
          slots: slots.map((s) => s.toISOString()),
        },
        200,
        corsHeaders(decision.echo),
      );
    });

    ctx.app.post("/api/booking", async (c) => {
      const orgId = await openForBooking();
      if (!orgId) return c.json({ error: "not found" }, 404);
      const settings = await settingsFor(orgId);
      const origin = c.req.header("origin");
      // A booking is the write the allow-list exists for.
      const decision = originAllowed(
        origin,
        settings.allowedOrigins,
        "write",
        c.req.url,
      );
      if (!decision.allowed) return c.json({ error: "not found" }, 404);

      if (bookingTooFast(c)) {
        return c.json({ error: "too_many_requests" }, 429, {
          ...corsHeaders(decision.echo),
          "retry-after": String(BOOK_WINDOW_MS / 1000),
        });
      }

      const body = await c.req.json().catch(() => ({}));
      if (looksAutomated(body)) {
        // Silent acceptance: telling a bot it was caught teaches it to adapt.
        return c.json({ ok: true }, 202, corsHeaders(decision.echo));
      }

      const result = await createBooking(orgId, {
        serviceId: body.serviceId ?? "",
        startsAt: body.startsAt ?? "",
        name: body.name ?? "",
        email: body.email ?? "",
        phone: body.phone,
        notes: body.notes,
        address: body.address,
        postcode: body.postcode,
        given: body,
        repeat: body.repeat,
        // The embed's way in. Without this the JSON endpoint kept the
        // public-only filter and a private link worked as a page and nowhere
        // else — which is where the whole feature was, until a test walked it.
        privateToken: body.privateToken,
      });

      if (result.error) {
        return c.json(
          result.error === "taken"
            ? {
                error: "that time is no longer available",
                slots: result.slots ?? [],
              }
            : { error: result.error },
          result.error === "taken"
            ? 409
            : result.error === "not found"
              ? 404
              : 400,
          corsHeaders(decision.echo),
        );
      }

      return c.json(
        {
          ok: true,
          booking: {
            id: result.booking?.id,
            startsAt: result.booking?.startsAt.toISOString(),
            endsAt: result.booking?.endsAt.toISOString(),
            service: result.serviceName,
            /**
             * Their own way back to it.
             *
             * Returned to the person who just made the booking, on their own
             * request — the same thing the confirmation page shows. A widget
             * on somebody's website has nowhere else to get it from, and a
             * booking that can only be changed by telephone is half a
             * booking system.
             */
            manageToken: result.booking?.manageToken,
            managePath: result.booking?.manageToken
              ? `/booking/manage/${result.booking.manageToken}`
              : null,
          },
        },
        201,
        corsHeaders(decision.echo),
      );
    });
  },
});

/**
 * What a stranger may send, per field.
 *
 * These all land in `text` columns, and Postgres will take a megabyte of any of
 * them from a form that needs no account — three doorways onto it, counting the
 * page, the JSON endpoint and the widget somebody embeds on their own site. The
 * module already knew to bound what it stores: `checkAnswers` has cut the
 * business's own questions to a thousand characters since it was written, while
 * the name and address beside them took whatever arrived.
 *
 * Generous enough that nobody real meets one, small enough that a booking is not
 * somewhere to keep a file. 254 for the address is the length an email address
 * is allowed to be.
 */
const MOST_FIELD = 200;
const MOST_NAME = 120;
const MOST_EMAIL = 254;
const MOST_PHONE = 40;
const MOST_POSTCODE = 24;
const MOST_ADDRESS = 300;
const MOST_NOTES = 2000;

/**
 * Enough of an address to be worth writing to.
 *
 * Deliberately not a grammar for RFC 5322 — that is a famous waste of a regular
 * expression, and the only real test of an address is whether mail reaches it.
 * This catches the shapes that cannot possibly work, which is what stops a
 * booking carrying a "customer email" nobody can answer.
 */
const LOOKS_LIKE_EMAIL = /^[^@\s]+@[^@\s.]+(?:\.[^@\s.]+)+$/;

/**
 * A private link is not the public page, so the public page's reach is not its own.
 *
 * `horizonDays` is described in the schema as *how far ahead the public page will
 * offer*, and the whole point of a private link is to book something the public
 * page does not offer — a site visit in six months, a course that starts next
 * year. Applying the instance-wide reach to it would refuse exactly the booking
 * the business sent somebody a link to make.
 *
 * The service's own window still applies, because that is a statement about the
 * service rather than about the page it is advertised on.
 */
function withoutTheHorizon<T extends { horizonDays: number }>(settings: T): T {
  return { ...settings, horizonDays: 0 };
}

/**
 * One booking, however it was asked for.
 *
 * The JSON endpoint an embedded widget calls and the page a customer fills in
 * are two doorways onto the same act. Keeping the logic here means the
 * availability re-check, the contact record, the activity note and the
 * confirmation email cannot drift apart between them — and a booking made on
 * the page is the same booking, with the same guarantees, as one made through
 * the API.
 */
/**
 * The diary, one writer at a time, for one business.
 *
 * Re-checking availability is not enough on its own: two requests can both
 * read "one place left" and both insert. So every write that takes an hour —
 * a booking, each session of a course, a reschedule — asks again inside this
 * and writes before letting go.
 *
 * **The whole business, not the minute.** The key was the organization and
 * the instant a booking starts, which serialised two people wanting ten
 * o'clock and nobody else: a two-hour job at nine and an hour at ten took
 * different locks, each read a diary that was free, and the one person who
 * works here was booked into both. Any key narrower than the diary has that
 * shape, because what overlaps depends on durations the key cannot see. A
 * small business books a handful an hour; queueing them costs milliseconds.
 *
 * **Waiting off the pool.** The blocking form parked each waiter on a pool
 * connection, and the availability check inside reads through the pool too —
 * so ten people filling a class at once held all ten connections waiting, and
 * the one holding the lock could never get the eleventh it needed. Nobody was
 * booked and the instance froze for a minute. The `try` form gives the
 * connection back between attempts. A diary still busy after `DIARY_WAIT_MS`
 * answers null, which callers treat as the time having gone.
 */
const DIARY_WAIT_MS = 10_000;

/** How long after a booking the same request is taken as sent again. */
const RESENT_WITHIN_MS = 10 * 60_000;
const inTheDiary = <T>(orgId: string, write: (tx: DbTx) => Promise<T>) =>
  oneAtATime(`scheduling-diary:${orgId}`, write);

/** `write` under a transaction lock on `key`, waited for off the pool. */
async function oneAtATime<T>(
  key: string,
  write: (tx: DbTx) => Promise<T>,
): Promise<T | null> {
  const until = Date.now() + DIARY_WAIT_MS;
  for (;;) {
    const done = await db.transaction(async (tx) => {
      const [lock] = (await tx.execute(
        sql`select pg_try_advisory_xact_lock(hashtext(${key})) as held`,
      )) as unknown as { held: boolean }[];
      return lock?.held ? { value: await write(tx) } : null;
    });
    if (done) return done.value;
    if (Date.now() > until) return null;
    await new Promise((r) => setTimeout(r, 5 + Math.random() * 20));
  }
}

async function createBooking(
  orgId: string,
  input: {
    serviceId: string;
    startsAt: string;
    name: string;
    email: string;
    phone?: string;
    notes?: string;
    /** Whatever the form sent; checked against the questions that exist. */
    given?: Record<string, unknown>;
    /** How many of a series to take, when the service offers one. */
    repeat?: unknown;
    /** A private link, when the service is not on the public page. */
    privateToken?: unknown;
    /** Where to go, for a service that goes to the customer. */
    address?: string;
    postcode?: string;
  },
): Promise<{
  error?: string;
  slots?: string[];
  booking?: typeof bookings.$inferSelect;
  serviceName?: string;
  series?: { booked: number; missed: string[] };
}> {
  const settings = await settingsFor(orgId);

  /**
   * Read as text, whatever arrived.
   *
   * This is reached from a form, from the JSON endpoint and from an embedded
   * widget on somebody else's website, so "a string" is a hope rather than a
   * fact: `{"name":[]}` made `input.name.trim()` a TypeError and the public
   * booking endpoint answered 500 "something went wrong" to it. A caller that
   * sends the wrong shape is told what is missing, like one that sends nothing.
   */
  const text = (value: unknown, most = MOST_FIELD) =>
    typeof value === "string" ? value.trim().slice(0, most) : "";
  const name = text(input.name, MOST_NAME);
  const serviceId = text(input.serviceId);
  const when = text(input.startsAt);

  if (!name) return { error: "name is required" };
  if (!serviceId || !when) {
    return { error: "serviceId and startsAt are required" };
  }

  /*
   * An address, or nothing — and never a truncated one.
   *
   * Every other field here is cut to its bound, because a name shortened is
   * still a name and the alternative is refusing somebody over a paste. An email
   * address is not like that: the shortened version is a different address, and
   * one the business would then write to. So this one is refused, and so is
   * something with no shape of an address at all — the page marks the field
   * `type="email"`, which is a courtesy to whoever is typing and nothing at all
   * to the JSON endpoint and the embedded widget that reach this same function.
   */
  const email = text(input.email, MOST_EMAIL + 1).toLowerCase();
  if (email && (email.length > MOST_EMAIL || !LOOKS_LIKE_EMAIL.test(email))) {
    return { error: "that does not look like an email address" };
  }

  /**
   * A private link stands in for the public page.
   *
   * With one, the service need not be on the booking page at all — that is the
   * whole point of the link. Without one, nothing changes: only what the
   * business has published can be booked.
   *
   * Resolved before anything is written, and the use is spent only once the
   * booking is about to be made.
   */
  const link = input.privateToken
    ? await resolveLink(String(input.privateToken))
    : null;
  if (input.privateToken && !link) {
    return { error: "that link has expired or been used up" };
  }

  /*
   * What the page offered has to be what this will take.
   *
   * The private-link page drops the instance-wide reach, because a link exists to
   * book what the public page does not offer. If this re-check kept it, the page
   * would show a slot in eight months and the post would answer "that time is not
   * on offer" — the page and the booking disagreeing, which is the shape of defect
   * availability code produces most often. See `withoutTheHorizon`.
   */
  const reach = link ? withoutTheHorizon(settings) : settings;

  const [service] = await db
    .select()
    .from(services)
    .where(
      and(
        eq(services.id, link ? link.serviceId : serviceId),
        eq(services.organizationId, orgId),
        eq(services.active, true),
        ...(link ? [] : [eq(services.publicBookable, true)]),
      ),
    )
    .limit(1);
  if (!service) return { error: "not found" };

  /**
   * Somewhere the business actually goes.
   *
   * Checked here rather than only on the page: the JSON endpoint and the
   * embedded widget reach this same function, and an area enforced in one of
   * three places is not enforced. Before the slot is locked, because a job
   * outside the patch is not a booking that failed — it is one that was never
   * going to happen.
   */
  const postcode = text(input.postcode, MOST_POSTCODE);
  const address = text(input.address, MOST_ADDRESS);
  if (service.checkServiceArea) {
    if (!address || !postcode) {
      return { error: "an address and postcode are needed for this one" };
    }
    if (!withinServiceArea(settings.serviceAreaCodes, postcode)) {
      const area = describeServiceArea(settings.serviceAreaCodes);
      return {
        error: area
          ? `we do not travel to ${postcode.toUpperCase()} — we cover ${area}`
          : `we do not travel to ${postcode.toUpperCase()}`,
      };
    }
  }

  const startsAt = new Date(when);
  if (Number.isNaN(startsAt.getTime())) {
    return { error: "startsAt must be a date" };
  }

  const date = new Intl.DateTimeFormat("en-CA", {
    timeZone: settings.timeZone,
  }).format(startsAt);

  // Who takes it, decided now rather than by whoever looks at the diary later.
  const assigned = await hostsFor(orgId, service, startsAt, settings);

  /**
   * What they were asked, and what they said.
   *
   * Checked here rather than only in the browser: `required` on a form field
   * is a courtesy to the customer, and this endpoint is reachable without one.
   */
  const questions = await questionsFor(orgId, service.id);
  const checked = checkAnswers(questions, input.given ?? {});
  if (checked.error) return { error: checked.error };

  const endsAt = new Date(
    startsAt.getTime() + service.durationMinutes * 60_000,
  );
  const contact = email
    ? await upsertContact(orgId, name, email, text(input.phone, MOST_PHONE))
    : null;
  const contactId = contact?.id ?? null;

  /**
   * One appointment, or the whole course.
   *
   * Every occurrence is its own booking: people miss one, move one, cancel the
   * last two, and a single row with a rule in it cannot say any of that. The
   * first is the one the customer chose; the rest are taken if they are free,
   * and the ones that are not are reported rather than silently dropped — a
   * course with a hole in it is something they need to know about now.
   */
  const wanted = allowedCount(service, input.repeat);
  const seriesId = wanted > 1 ? crypto.randomUUID() : null;
  const dates =
    wanted > 1
      ? occurrences(
          startsAt,
          isInterval(service.recurringInterval)
            ? service.recurringInterval
            : "weekly",
          wanted,
          settings.timeZone,
        )
      : [startsAt];

  const missed: Date[] = [];
  if (wanted > 1) {
    for (const when of dates.slice(1)) {
      const day = new Intl.DateTimeFormat("en-CA", {
        timeZone: settings.timeZone,
      }).format(when);
      const free = await offeredSlots(orgId, service, day, reach);
      if (!free.some((slot) => slot.getTime() === when.getTime())) {
        missed.push(when);
      }
    }
  }

  /**
   * The link's use, spent here.
   *
   * After availability and the answers, before the row exists: a use burned on
   * a booking that then failed validation is a link somebody cannot use again
   * for a mistake they did not make. The check and the increment are one
   * statement, so two people opening the last use at once cannot both pass.
   */
  if (link && !(await spendUse(link.linkId))) {
    return { error: "that link has expired or been used up" };
  }

  const taken2 = await inTheDiary(orgId, async (tx) => {
    /*
     * The same request, sent twice.
     *
     * The booking page is a plain form, and a double click on Confirm sends it
     * twice. For a service with one seat the second found the time gone and
     * told the customer somebody else had taken it — about their own booking.
     * For a class it found a seat still free and booked it: two places, two
     * invoices and two confirmations for one person. So a booking for the same
     * person at the same time, made moments ago, is the answer to this request
     * too. Name and address together, because a parent booking two children
     * into a class sends the form twice on purpose, under two names.
     */
    if (email) {
      const [same] = await tx
        .select()
        .from(bookings)
        .where(
          and(
            eq(bookings.organizationId, orgId),
            eq(bookings.serviceId, service.id),
            eq(bookings.startsAt, startsAt),
            eq(bookings.customerEmail, email),
            eq(bookings.customerName, name),
            inArray(bookings.status, ["pending", "confirmed"]),
            gte(bookings.createdAt, new Date(Date.now() - RESENT_WITHIN_MS)),
          ),
        )
        .limit(1);
      if (same) return { booking: same, again: true as const };
    }

    // Asked again inside the lock: whatever the page showed, and whatever was
    // true a moment ago, this is the answer that decides.
    const open = await offeredSlots(orgId, service, date, reach);
    if (!open.some((slot) => slot.getTime() === startsAt.getTime())) {
      return { error: "taken" as const, slots: open };
    }

    const [made] = await tx
      .insert(bookings)
      .values({
        organizationId: orgId,
        serviceId: service.id,
        contactId,
        startsAt,
        endsAt,
        seriesId,
        seriesIndex: seriesId ? 1 : null,
        staffUserId: assigned.staffUserId,
        hostUserIds: assigned.hostUserIds,
        customerName: name,
        customerEmail: email || null,
        customerPhone: text(input.phone, MOST_PHONE) || null,
        customerAddress: address || null,
        customerPostcode: postcode || null,
        // A form always sends every field; empty is nothing to say.
        notes: text(input.notes, MOST_NOTES) || null,
        source: "public",
        /**
         * The customer's own way back to this booking.
         *
         * Minted now rather than on demand: the link goes in the confirmation
         * email, and a booking somebody cannot move without ringing up is the
         * difference between a booking system and a form.
         */
        manageToken: newCalendarToken(),
        answers: Object.keys(checked.answers).length ? checked.answers : null,
        // Bookings for a service that has to be agreed wait for somebody to
        // say yes; everything else is confirmed the moment it is made.
        status: service.requiresConfirmation ? "pending" : "confirmed",
      })
      .returning();
    return { booking: made };
  });

  if (!taken2 || ("error" in taken2 && taken2.error)) {
    return {
      error: "taken",
      slots: (taken2?.slots ?? []).map((slot) => slot.toISOString()),
    };
  }
  const booking = "booking" in taken2 ? taken2.booking : undefined;
  // Already booked, invoiced and announced by the first of the two.
  if ("again" in taken2 && booking) {
    return { booking, serviceName: service.name };
  }

  /**
   * The rest of the course, in the order it will happen.
   *
   * Written one at a time rather than in one insert: each carries its own
   * manage token, and a slot that has gone since the check a moment ago is one
   * missing appointment rather than a failed booking for the whole series.
   */
  const taken: Date[] = [];
  /*
   * Every occurrence after the first gets the same lock the first one got.
   *
   * `missed` above was computed before the lock and before this loop, and these
   * inserts used to run on the strength of it with no re-check — a plain
   * read-then-write. Two overlapping series, or one ordinary booking taken in the
   * window between that check and this loop, and a later session went into a minute
   * that was no longer free. The comment here already allowed for a slot having
   * gone, and then skipped on stale information rather than asking again.
   *
   * One transaction per occurrence rather than one for the series, deliberately:
   * each carries its own manage token, and a session that cannot be had is one
   * missing appointment rather than a failed booking for the whole course. That was
   * the right call and it is kept — only the question is asked properly now.
   */
  const missedLate: Date[] = [];
  if (booking && seriesId) {
    let index = 2;
    for (const when of dates.slice(1)) {
      if (missed.some((m) => m.getTime() === when.getTime())) continue;
      const day = new Intl.DateTimeFormat("en-CA", {
        timeZone: settings.timeZone,
      }).format(when);
      const made = await inTheDiary(orgId, async (tx) => {
        const free = await offeredSlots(orgId, service, day, reach);
        if (!free.some((slot) => slot.getTime() === when.getTime())) {
          missedLate.push(when);
          return [undefined];
        }
        return tx
          .insert(bookings)
          .values({
            organizationId: orgId,
            serviceId: service.id,
            contactId,
            startsAt: when,
            endsAt: new Date(when.getTime() + service.durationMinutes * 60_000),
            customerName: name,
            customerEmail: email || null,
            customerPhone: text(input.phone, MOST_PHONE) || null,
            customerAddress: address || null,
            customerPostcode: postcode || null,
            notes: text(input.notes, MOST_NOTES) || null,
            source: "public",
            manageToken: newCalendarToken(),
            answers: Object.keys(checked.answers).length
              ? checked.answers
              : null,
            seriesId,
            seriesIndex: index,
            staffUserId: assigned.staffUserId,
            hostUserIds: assigned.hostUserIds,
            status: service.requiresConfirmation ? "pending" : "confirmed",
          })
          .returning();
      });
      if (!made) missedLate.push(when);
      const [more] = made ?? [];
      if (more) taken.push(when);
      index += 1;
    }
  }

  if (booking) {
    await record(orgId, booking.id, "booked", "customer", {
      service: service.name,
      startsAt: startsAt.toISOString(),
      ...(seriesId ? { sessions: 1 + taken.length } : {}),
      ...(link ? { via: "private link" } : {}),
    });
  }

  /*
   * The bill, but only for work somebody has agreed to.
   *
   * A service that requires confirmation raises nothing here. It used to
   * invoice the moment the request arrived — before anybody had looked at
   * it, and whatever they decided when they did. `billBooking` runs again on
   * the confirm, and refuses to raise a second one.
   */
  const invoiceUrl =
    booking && booking.status !== "pending"
      ? await billBooking(orgId, booking, service, contactId, 1 + taken.length)
      : null;

  if (contactId) {
    const said = whenInWords(
      startsAt,
      await timezoneFor(orgId),
      moneyLocale(await businessCountry(orgId)),
    );
    await db.insert(schema.activities).values({
      organizationId: orgId,
      contactId,
      type: "meeting",
      /*
       * Written as the business would say it, not as a machine stores it.
       *
       * This put an ISO timestamp on a customer's timeline — "for
       * 2026-10-06T15:00:00.000Z" — in the business's own zone and convention
       * now, which is what `whenInWords` is for.
       */
      body:
        taken.length > 0
          ? `Booked ${taken.length + 1} × ${service.name} from ${said}`
          : `Booked ${service.name} for ${said}`,
      occurredAt: new Date(),
    });
  }

  await announceBooking({
    orgId: orgId,
    to: email || null,
    notifyEmail: settings.notifyEmail,
    serviceName: service.name,
    startsAt,
    timeZone: settings.timeZone,
    customerName: name,
    // The bounded one, as stored. The email said whatever arrived.
    notes: text(input.notes, MOST_NOTES) || undefined,
    // Absolute, because this is read in a mail client: a relative link there
    // goes nowhere at all.
    manageUrl: manageLink(booking?.manageToken),
    invoiceUrl,
    /*
     * Only for a contact this booking just created.
     *
     * Nothing in this flow proves the person typing an email address owns it, and
     * `upsertContact` matches an existing CRM contact by email — so an address that
     * already belongs to a customer would hand their portal token to whoever typed
     * it. A contact created by this booking has no history to disclose, which is
     * what makes the link safe here and nowhere else.
     *
     * The mail goes to the address itself, so a stranger who typed somebody else's
     * never sees it either way; this closes the manage page, which they do see.
     */
    accountUrl: contact?.created ? await accountUrlFor(orgId, contactId) : null,
    pending: booking?.status === "pending",
  });

  return {
    booking,
    serviceName: service.name,
    series: seriesId
      ? {
          booked: taken.length + 1,
          /*
           * The dates that were already taken, so the page can say which ones
           * rather than leaving somebody to count.
           *
           * Both lists: the ones that were gone when the series was priced, and the
           * ones that went between then and the insert. The second list used to be
           * impossible, because those occurrences were written without asking —
           * which is how a later session landed in a minute that was no longer free.
           */
          missed: [...missed, ...missedLate].map((m) => m.toISOString()),
        }
      : undefined,
  };
}

/**
 * The bill, when the service charges and the work has been agreed to.
 *
 * Raised through Invoicing rather than taken here: Invoicing owns money on
 * this platform, so there is one place a card is taken, one document the
 * customer recognises, and one answer to what was earned. A booking that grew
 * its own checkout would be a second of each, and the ledger would have two
 * stories about the same hour.
 *
 * Never allowed to fail the booking. The appointment is made and the customer
 * has been told; an invoice that did not go out is something a business can
 * see and fix, while a booking that vanished because the books were busy is a
 * customer who turns up to nothing.
 *
 * One invoice for the whole course, not one per session: six weekly
 * appointments booked in a single press is one thing somebody bought.
 *
 * Its own function since 2026-09-27, because there are now two moments it can
 * happen at. A service that requires confirmation bills when somebody says
 * yes, not when somebody asks — and `invoiceId`, on this booking or on any of
 * its siblings, is what stops a second confirmation raising a second bill.
 */
async function billBooking(
  orgId: string,
  booking: typeof bookings.$inferSelect,
  service: Service,
  contactId: string | null,
  /** How many appointments the bill covers. Counted from the course if unsaid. */
  sessions?: number,
): Promise<string | null> {
  if (service.paymentMode !== "invoice" || service.priceCents <= 0) return null;
  /*
   * A bill that was voided is not a bill. A cancelled booking voids its own
   * (`releaseBill`), and one brought back owes again; reading any invoice id
   * as "billed" left it confirmed with nothing owed anywhere.
   */
  if (booking.invoiceId && !(await isVoid(orgId, booking.invoiceId))) {
    return invoiceLink(orgId, booking.invoiceId);
  }

  try {
    /*
     * Billed once for the course, whichever of its appointments got here.
     *
     * Confirming the second session of a six-week course must not raise a
     * second invoice for the six, so the siblings are asked first — and if
     * one of them already carries a bill, this row is pointed at it rather
     * than left looking unbilled.
     *
     * Asked and answered under one lock on the course (or the booking), in
     * one commit with the invoice. Asked outside it, six sessions confirmed
     * together each found no bill on any sibling and each raised one: one
     * course, six invoices for all six weeks.
     */
    const zone = (await settingsFor(orgId)).timeZone;
    const outcome = await oneAtATime(
      `scheduling-bill:${booking.seriesId ?? booking.id}`,
      async (tx) => {
        const siblings = await tx
          .select({
            id: bookings.id,
            invoiceId: bookings.invoiceId,
            invoiceStatus: schema.invoices.status,
          })
          .from(bookings)
          .leftJoin(
            schema.invoices,
            and(
              eq(schema.invoices.id, bookings.invoiceId),
              eq(schema.invoices.organizationId, orgId),
            ),
          )
          .where(
            and(
              eq(bookings.organizationId, orgId),
              booking.seriesId
                ? and(
                    eq(bookings.seriesId, booking.seriesId),
                    inArray(bookings.status, [...OCCUPIES_THE_DIARY]),
                  )
                : eq(bookings.id, booking.id),
            ),
          );
        const billed = siblings.find(
          (row) => row.invoiceStatus && row.invoiceStatus !== "void",
        )?.invoiceId;
        if (billed) {
          await tx
            .update(bookings)
            .set({
              invoiceId: billed,
              invoiceError: null,
              invoiceFailedAt: null,
            })
            .where(
              and(
                eq(bookings.organizationId, orgId),
                eq(bookings.id, booking.id),
              ),
            );
          return { invoiceId: billed as string | null, raised: null };
        }
        const covered =
          sessions ?? (booking.seriesId ? Math.max(1, siblings.length) : 1);

        /*
         * The day the appointment is on, in the diary's own zone.
         *
         * `startsAt` is a moment — an hour somebody booked — so the day it
         * falls on is a question about where the business is, and
         * `toDateString()` answered it with wherever the machine was. A
         * nine-in-the-evening appointment in Denver was billed as tomorrow.
         * The zone is the diary's rather than the organization's because that
         * is the one every other reading of this booking uses, the
         * confirmation email included, and two answers about one appointment
         * is the fault underneath this one.
         */
        const raised = await raiseInvoice(orgId, {
          contactId,
          notes: `${service.name} — ${calendarDay(dayIn(booking.startsAt, zone))}`,
          lines: [
            {
              description:
                covered > 1
                  ? `${service.name} (${covered} sessions)`
                  : service.name,
              quantity: covered,
              unitPriceCents: service.priceCents,
              taxDefinitionId: service.taxDefinitionId,
              taxRatePpm: await rateForDefinition(
                orgId,
                service.taxDefinitionId,
              ),
              unit: "booking",
            },
          ],
          tx,
        });
        if (!raised) return { invoiceId: null, raised: null };
        // Every appointment the invoice covers points at it — the whole course
        // when there is one, so cancelling any session can find the bill.
        await tx
          .update(bookings)
          .set({
            invoiceId: raised.id,
            invoiceError: null,
            invoiceFailedAt: null,
          })
          .where(
            and(
              eq(bookings.organizationId, orgId),
              booking.seriesId
                ? eq(bookings.seriesId, booking.seriesId)
                : eq(bookings.id, booking.id),
            ),
          );
        return { invoiceId: raised.id, raised };
      },
    );
    // Recorded on the booking like any other failure, so it can be retried.
    if (!outcome) throw new Error("the course was still being billed");
    const { raised } = outcome;
    if (!raised) {
      return outcome.invoiceId ? invoiceLink(orgId, outcome.invoiceId) : null;
    }

    await record(orgId, booking.id, "invoiced", "system", {
      number: raised.number,
      totalCents: raised.totalCents,
    });
    return await invoiceLink(orgId, raised.id);
  } catch (err) {
    console.error(`[booking] ${booking.id} was taken but not invoiced`, err);
    /*
     * Said on the booking, not only in the log.
     *
     * The refusals Invoicing words for a person — a currency with no rate, a
     * period the books are closed through — are shown as they are. Anything
     * else is a fault rather than a reason, and its text is for whoever reads
     * the log, not for the diary.
     */
    const reason =
      err instanceof MoneyError || err instanceof PeriodClosedError
        ? err.message
        : "Invoicing could not raise it. The server log has the detail.";
    await db
      .update(bookings)
      .set({ invoiceError: reason.slice(0, 500), invoiceFailedAt: new Date() })
      .where(
        and(eq(bookings.organizationId, orgId), eq(bookings.id, booking.id)),
      )
      .catch((e) =>
        console.error(`[booking] ${booking.id} failure not recorded`, e),
      );
    return null;
  }
}

async function isVoid(orgId: string, invoiceId: string): Promise<boolean> {
  const [invoice] = await db
    .select({ status: schema.invoices.status })
    .from(schema.invoices)
    .where(
      and(
        eq(schema.invoices.id, invoiceId),
        eq(schema.invoices.organizationId, orgId),
      ),
    )
    .limit(1);
  return invoice?.status === "void";
}

/**
 * The bill a cancelled booking raised, voided when nothing it covers is left.
 *
 * Until 2026-10-12 a cancel never touched it: the appointment was gone and
 * the customer still owed for it, and Receivable carried the debt into every
 * report. Voided only when every booking pointing at the invoice is now
 * cancelled — a course with a session still to come still owes for the
 * course — and only while nothing has been paid or credited against it,
 * which `voidInvoice` refuses on its own. A paid bill for an appointment
 * that will not happen is a refund, and whether to give one is the
 * business's decision, not this module's.
 *
 * Under the same lock `billBooking` takes on the course, so a session being
 * confirmed while another is cancelled cannot see a bill that is about to go.
 *
 * Never allowed to fail the cancel, for `billBooking`'s reason: the booking
 * is off and the customer has been told. A bill left open is something the
 * business can see on Invoicing and void there.
 *
 * Known limit: the bill is voided, not reduced. Cancelling one session of a
 * course leaves the whole course billed, and a credit note for the part is
 * the business's to raise.
 */
async function releaseBill(
  orgId: string,
  booking: typeof bookings.$inferSelect,
): Promise<void> {
  const invoiceId = booking.invoiceId;
  if (!invoiceId) return;
  try {
    await oneAtATime(
      `scheduling-bill:${booking.seriesId ?? booking.id}`,
      async (tx) => {
        const covered = await tx
          .select({ status: bookings.status })
          .from(bookings)
          .where(
            and(
              eq(bookings.organizationId, orgId),
              eq(bookings.invoiceId, invoiceId),
            ),
          );
        if (covered.some((row) => row.status !== "cancelled")) return null;
        return voidInvoice(orgId, invoiceId, { tx });
      },
    );
  } catch (err) {
    console.error(
      `[booking] ${booking.id} was cancelled but its bill was not voided`,
      err,
    );
  }
}

/**
 * The address a customer opens their invoice at.
 *
 * The same link Invoicing's own Share button hands out, minted the same way:
 * kept once made, so a link already sent keeps working. Minted and published
 * here when the invoice has none, because a booking that bills is the
 * business asking for the money in the same breath. An invoice somebody has
 * taken offline on purpose keeps its token and stays offline, and a void one
 * is not a bill.
 */
async function invoiceLink(
  orgId: string,
  invoiceId: string,
): Promise<string | null> {
  const [invoice] = await db
    .select({
      shareToken: schema.invoices.shareToken,
      published: schema.invoices.published,
      status: schema.invoices.status,
    })
    .from(schema.invoices)
    .where(
      and(
        eq(schema.invoices.id, invoiceId),
        eq(schema.invoices.organizationId, orgId),
      ),
    )
    .limit(1);
  if (!invoice || invoice.status === "void") return null;

  let token = invoice.shareToken;
  if (!token) {
    // Twenty-four random bytes in hex, as Invoicing mints them.
    token = Array.from(crypto.getRandomValues(new Uint8Array(24)), (b) =>
      b.toString(16).padStart(2, "0"),
    ).join("");
    await db
      .update(schema.invoices)
      .set({ shareToken: token, published: true, updatedAt: new Date() })
      .where(
        and(
          eq(schema.invoices.id, invoiceId),
          eq(schema.invoices.organizationId, orgId),
        ),
      );
  } else if (!invoice.published) {
    return null;
  }
  // Read in a mail client, so no address configured means no link: the
  // invoice is shared all the same, and the business can send it itself.
  const base = configuredBaseUrl();
  return base ? `${base}/share/invoice/${token}` : null;
}

/**
 * The customer's own link to their booking, for a mail client. With no
 * address configured it is left out: it went out as a bare path, which a mail
 * client opens as nothing.
 */
function manageLink(token: string | null | undefined): string | null {
  const base = configuredBaseUrl();
  return token && base ? `${base}/booking/manage/${token}` : null;
}

/** Settings, created with defaults the first time they are asked for. */
/** 32 random bytes, URL-safe: the feed URL is the credential. */
function newCalendarToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

/** Constant-time: a token check that leaks timing is a token check that leaks. */
function tokenMatches(supplied: string, expected: string): boolean {
  const a = new TextEncoder().encode(supplied);
  const b = new TextEncoder().encode(expected);
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= (a[i] as number) ^ (b[i] as number);
  }
  return diff === 0;
}

/**
 * Sends the reminder for every booking whose time is close enough, across all
 * organisations on this instance.
 *
 * `reminderSentAt` is written before the send, not after: a mailer that throws
 * halfway costs one missed reminder, whereas re-reading an unmarked row every
 * fifteen minutes costs the customer an inbox full of them.
 */
export async function sendBookingReminders(now = new Date()) {
  const mailer = emailAdapter();
  let sent = 0;

  const orgs = await db.select().from(schedulingSettings);
  for (const settings of orgs) {
    if (settings.reminderHoursBefore <= 0) continue;

    const horizon = new Date(
      now.getTime() + settings.reminderHoursBefore * 60 * 60 * 1000,
    );
    const candidates = await db
      .select()
      .from(bookings)
      .where(
        and(
          eq(bookings.organizationId, settings.organizationId),
          eq(bookings.status, "confirmed"),
          isNull(bookings.reminderSentAt),
          gte(bookings.startsAt, now),
          lt(bookings.startsAt, horizon),
        ),
      );

    for (const booking of dueForReminder(
      candidates,
      now,
      settings.reminderHoursBefore,
    )) {
      const [service] = await db
        .select({ name: services.name })
        .from(services)
        .where(eq(services.id, booking.serviceId))
        .limit(1);

      /*
       * The mark is the claim, and it asks again.
       *
       * The candidates were read at the top of the sweep; a booking cancelled
       * since — or claimed by a run that overlapped this one — was marked and
       * reminded all the same.
       */
      const [claimed] = await db
        .update(bookings)
        .set({ reminderSentAt: now })
        .where(
          and(
            eq(bookings.id, booking.id),
            eq(bookings.status, "confirmed"),
            isNull(bookings.reminderSentAt),
          ),
        )
        .returning({ id: bookings.id });
      if (!claimed) continue;
      await record(booking.organizationId, booking.id, "reminded", "system", {
        to: booking.customerEmail,
      });

      /*
       * One address that will not take mail is one reminder, not the rest of
       * the run.
       *
       * Without this the first throw ends the sweep: every organisation after
       * this one gets nothing, and the bookings already marked above are
       * marked for good, so their reminders are lost rather than delayed. A
       * refused connection, a mailbox that no longer exists, a provider having
       * a bad minute — none of them are reasons to stop reminding everybody
       * else. `announceBooking` has always worked this way; this is the same
       * rule applied to the sweep that runs unattended.
       */
      try {
        await mailer.send({
          to: booking.customerEmail as string,
          ...bookingReminderEmail({
            serviceName: service?.name ?? "your appointment",
            startsAt: booking.startsAt,
            timeZone:
              settings.timeZone ||
              (await timezoneFor(settings.organizationId)) ||
              "UTC",
            locale: mailLocale(await businessCountry(booking.organizationId)),
            customerName: booking.customerName,
          }),
        });
        sent += 1;
      } catch (error) {
        console.error("[scheduling] reminder mail failed", error);
      }
    }
  }

  return { sent };
}

/**
 * Mail about a new booking, to the customer and to the business.
 *
 * Never allowed to fail the booking: the appointment is in the database and
 * real, and a mailer outage is not a reason to tell the customer their booking
 * did not happen.
 *
 * `pending` picks the template. It used to send the confirmation whatever the
 * status, so a service with "requires confirmation" emailed "Booking
 * confirmed" to somebody whose request nobody had even seen.
 */
async function announceBooking(args: {
  orgId: string;
  to: string | null;
  notifyEmail: string | null;
  serviceName: string;
  startsAt: Date;
  timeZone: string;
  customerName: string;
  notes?: string | null;
  manageUrl?: string | null;
  /** Confirmation only — `bookingConfirmationEmail` is the one that reads it. */
  accountUrl?: string | null;
  /** The bill this booking raised, as the customer opens it. Confirmation only. */
  invoiceUrl?: string | null;
  /** Booked but not agreed: somebody here still has to say yes. */
  pending?: boolean;
}) {
  try {
    const mail = {
      ...args,
      locale: mailLocale(await businessCountry(args.orgId)),
    };
    await mailEach(
      emailAdapter(),
      [
        args.to
          ? {
              to: args.to,
              ...(args.pending
                ? bookingRequestedEmail(mail)
                : bookingConfirmationEmail(mail)),
            }
          : null,
        args.notifyEmail
          ? {
              to: args.notifyEmail,
              ...newBookingNotification({
                ...mail,
                email: args.to ?? undefined,
              }),
            }
          : null,
      ],
      "booking mail",
    );
  } catch (err) {
    console.error("[scheduling] booking mail failed", err);
  }
}

/**
 * Mail about a booking that has changed, to whichever side did not change it.
 *
 * Both directions were missing until 2026-09-27. A customer cancelling wrote
 * a CRM activity row nobody watches; a business cancelling from the diary
 * sent nothing at all, so the customer turned up. Same shape for a move.
 *
 * Never allowed to fail the change, for the same reason the confirmation
 * cannot fail the booking: the diary is already right, and a mailer having a
 * bad minute is not a reason to refuse an action somebody has taken.
 */
async function announceChange(args: {
  orgId: string;
  change: "cancelled" | "moved";
  by: "the customer" | "the business";
  to: string | null;
  notifyEmail: string | null;
  serviceName: string;
  startsAt: Date;
  timeZone: string;
  customerName: string;
  movedFrom?: Date | null;
  manageUrl?: string | null;
  /** A request that was declined is not a booking that was cancelled. */
  wasRequest?: boolean;
}) {
  try {
    /*
     * Both sides, whichever of them did it.
     *
     * The customer already saw a page saying so, but the page is not what
     * they have in a fortnight — the confirmation they were sent is, and
     * after a move it names a time nobody is expecting them at. The business
     * gets its own note because the alternative was an activity row.
     */
    const mail = {
      ...args,
      locale: mailLocale(await businessCountry(args.orgId)),
    };
    await mailEach(
      emailAdapter(),
      [
        args.to
          ? {
              to: args.to,
              ...(args.change === "cancelled"
                ? bookingCancelledEmail(mail)
                : bookingMovedEmail({
                    ...mail,
                    movedFrom: args.movedFrom as Date,
                  })),
            }
          : null,
        args.notifyEmail
          ? {
              to: args.notifyEmail,
              ...bookingChangedNotification({
                ...mail,
                email: args.to ?? undefined,
                by: args.by,
              }),
            }
          : null,
      ],
      "change mail",
    );
  } catch (err) {
    console.error("[scheduling] change mail failed", err);
  }
}

/** The name above a booking page is the organisation's own. */
async function businessName(orgId: string): Promise<string> {
  const [org] = await db
    .select({ name: schema.organizations.name })
    .from(schema.organizations)
    .where(eq(schema.organizations.id, orgId))
    .limit(1);
  return org?.name ?? "Book an appointment";
}

/** The country on the business's settings screen, for how it writes a number. */
async function businessCountry(orgId: string): Promise<string | null> {
  const [org] = await db
    .select({ countryCode: schema.organizations.countryCode })
    .from(schema.organizations)
    .where(eq(schema.organizations.id, orgId))
    .limit(1);
  return org?.countryCode ?? null;
}

/**
 * The settings, with the zone Booking works in resolved: its own when
 * somebody chose one, otherwise the business's, otherwise UTC.
 *
 * Resolved when it is read rather than copied in when the row is made. The
 * row used to start as "UTC", so a business in Denver opened at two in the
 * morning until somebody found a second timezone box under Booking, and a
 * business that set its zone later was never followed.
 */
async function settingsFor(orgId: string) {
  const row = await settingsRow(orgId);
  const businessTimeZone = (await timezoneFor(orgId)) ?? "UTC";
  return {
    ...row,
    // An empty zone was storable once; it meant "not chosen", as null does.
    ownTimeZone: row.timeZone || null,
    businessTimeZone,
    timeZone: row.timeZone || businessTimeZone,
  };
}

async function settingsRow(orgId: string) {
  const [existing] = await db
    .select()
    .from(schedulingSettings)
    .where(eq(schedulingSettings.organizationId, orgId))
    .limit(1);
  if (existing) return existing;

  const [created] = await db
    .insert(schedulingSettings)
    .values({ organizationId: orgId })
    .onConflictDoNothing()
    .returning();
  if (created) return created;

  const [raced] = await db
    .select()
    .from(schedulingSettings)
    .where(eq(schedulingSettings.organizationId, orgId))
    .limit(1);
  if (!raced) throw new Error("could not create scheduling settings");
  return raced;
}

/**
 * The organisation a public visitor is booking with.
 *
 * A self-hosted instance has exactly one, and a public page has no session to
 * infer it from. If an instance ever holds several, public booking is ambiguous
 * and is switched off rather than guessing which business the visitor meant.
 */
/**
 * The organisation a stranger may book with, if anybody may.
 *
 * `soleOrganization` answers who this instance is. This answers whether the
 * diary is open: a business that puts Scheduling away under Modules has
 * decided to stop taking appointments, and the page a customer books on used
 * to keep taking them — into a section the sidebar no longer showed, which is
 * the worst of both. Only a deliberate "off" closes it; a module nobody has
 * set up yet is unchanged. Looking at or cancelling an existing booking, and
 * its calendar feed, go through `soleOrganization` still, because those
 * belong to the customer; moving one takes a new time, and a private link
 * books one, so both close with the diary.
 */
async function openForBooking(): Promise<string | undefined> {
  const orgId = await soleOrganization();
  if (!orgId) return undefined;
  return (await putAway(orgId, "scheduling")) ? undefined : orgId;
}

async function soleOrganization(): Promise<string | undefined> {
  const orgs = await db
    .select({ id: schema.organizations.id })
    .from(schema.organizations)
    .limit(2);
  if (orgs.length === 1) return orgs[0]?.id;

  // Every public booking page answers 404 from here, and the page gives no
  // hint why — it looks exactly like a service that was never published. Say
  // it once, in the log, so the reason is findable: an instance holding two
  // organizations has usually collected one by accident.
  console.warn(
    `[scheduling] public booking is off: this instance holds ${
      orgs.length === 0 ? "no" : "more than one"
    } organization, and a public page has no session to tell them apart`,
  );
  return undefined;
}

/** What the booking form should ask about where it happens. */
function addressQuestion(service: Service, settings: Settings) {
  return service.checkServiceArea
    ? {
        required: true,
        area: describeServiceArea(settings.serviceAreaCodes),
      }
    : null;
}

type Service = typeof services.$inferSelect;
type Settings = Awaited<ReturnType<typeof settingsFor>>;

/**
 * The statuses that occupy an hour.
 *
 * `pending` is on this list, and leaving it off was a double-booking bug in
 * a booking product. A service with "requires confirmation" creates its
 * bookings `pending`; availability only counted `confirmed` and
 * `completed`; so the hour somebody had just asked for was offered again to
 * the next customer, and the one after that. Found on 2026-09-27, against
 * this module's own written promise that it will not book anybody twice.
 *
 * A request holds the hour until it is declined, which is what a customer
 * on either side of it assumes. `cancelled` and `no_show` release it.
 *
 * Named once and used by both readers of the diary, because that is the
 * shape of the mistake: the two queries agreed with each other and both
 * were wrong.
 */
const OCCUPIES_THE_DIARY = ["pending", "confirmed", "completed"] as const;

/**
 * The times a customer may be offered for one service on one day.
 *
 * With no hosts this is what it always was: the business's diary against the
 * business's hours. With hosts it is asked once per person and then combined —
 * union for round robin, because any of them can take it; intersection for
 * collective, because they all attend.
 */
/**
 * Which days of a month have anything on them.
 *
 * The calendar needs this before somebody picks a day, and asking
 * `offeredSlots` thirty-one times would be thirty-one trips to the database to
 * draw one grid. Everything it needs is fetched once for the whole month and
 * the days are worked out in memory.
 *
 * A day is open when the business has hours on it, no override closes it, it
 * falls inside the booking window, and at least one slot survives what is
 * already in the diary. That last part is why the bookings are fetched at all:
 * a fully booked Tuesday should look full rather than inviting.
 */
export async function openDaysInMonth(
  orgId: string,
  service: Service,
  month: string,
  settings: Settings,
): Promise<Set<string>> {
  const first = new Date(`${month}-01T00:00:00Z`);
  const last = new Date(first);
  last.setUTCMonth(last.getUTCMonth() + 1);

  const from = new Date(first);
  from.setUTCDate(from.getUTCDate() - 1);
  const to = new Date(last);
  to.setUTCDate(to.getUTCDate() + 1);

  const [hours, booked, away, external] = await Promise.all([
    db
      .select()
      .from(businessHours)
      .where(eq(businessHours.organizationId, orgId)),
    db
      .select()
      .from(bookings)
      .where(
        and(
          eq(bookings.organizationId, orgId),
          inArray(bookings.status, [...OCCUPIES_THE_DIARY]),
          gte(bookings.startsAt, from),
          lt(bookings.startsAt, to),
        ),
      ),
    db
      .select()
      .from(timeOff)
      .where(and(eq(timeOff.organizationId, orgId), gte(timeOff.endsAt, from))),
    externalBusyFor(orgId, { from, to }, null),
  ]);

  let windows = hours.map((h) => ({
    weekday: h.weekday,
    opensAt: h.opensAt,
    closesAt: h.closesAt,
  }));
  let zone = settings.timeZone;
  let overrides: {
    onDate: string;
    closed: boolean;
    startsAt?: string | null;
    endsAt?: string | null;
  }[] = [];

  if (service.scheduleId) {
    const [schedule] = await db
      .select()
      .from(schedules)
      .where(
        and(
          eq(schedules.id, service.scheduleId),
          eq(schedules.organizationId, orgId),
        ),
      )
      .limit(1);
    if (schedule) {
      const [intervals, exceptions] = await Promise.all([
        db
          .select()
          .from(scheduleIntervals)
          .where(eq(scheduleIntervals.scheduleId, schedule.id)),
        db
          .select()
          .from(dateOverrides)
          .where(eq(dateOverrides.scheduleId, schedule.id)),
      ]);
      windows = intervals.map((i) => ({
        weekday: i.weekday,
        opensAt: i.startsAt,
        closesAt: i.endsAt,
      }));
      zone = schedule.timeZone ?? settings.timeZone;
      overrides = exceptions.map((o) => ({
        onDate: o.onDate,
        closed: o.closed,
        startsAt: o.startsAt,
        endsAt: o.endsAt,
      }));
    }
  }

  const { notBefore, notAfter, because } = bookableWindow(
    service,
    settings.horizonDays,
    zone,
  );

  const busy = [
    ...external,
    ...(await bookedBusy(orgId, blocking(service, booked))),
    ...away.map((t) => ({ startsAt: t.startsAt, endsAt: t.endsAt })),
  ];

  const open = new Set<string>();
  for (
    let day = new Date(first);
    day < last;
    day.setUTCDate(day.getUTCDate() + 1)
  ) {
    const date = day.toISOString().slice(0, 10);
    const slots = generateSlots({
      date,
      timeZone: zone,
      hours: windows,
      overrides,
      durationMinutes: service.durationMinutes,
      bufferMinutes: service.bufferMinutes,
      bufferBeforeMinutes: service.bufferBeforeMinutes,
      stepMinutes: service.stepMinutes ?? undefined,
      busy,
      notBefore,
      notAfter,
      leadTimeMinutes: service.minimumNoticeMinutes ?? settings.leadTimeMinutes,
    });
    if (slots.length > 0) open.add(date);
  }
  return open;
}

/**
 * Everything the booking page needs to draw itself, from the query string.
 *
 * The month, the chosen day, the clock and the times all have to agree, and
 * three routes render this page. Working it out in one place is why pressing
 * "24h" cannot quietly send somebody back to today.
 *
 * Known limit: the open-day grid is drawn from the business's own hours even for
 * a round-robin service, so a day where every host is full can still look
 * open. The day itself is authoritative — it shows no times — and per-host
 * month availability would be one query per host per month.
 */
async function calendarView(
  orgId: string,
  service: Service,
  settings: Settings,
  query: { date?: string; month?: string; clock?: string },
): Promise<{
  date: string;
  month: string;
  minMonth: string;
  maxMonth: string | null;
  openDays: string[];
  clock: "12" | "24";
  slots: Date[];
}> {
  const today = new Intl.DateTimeFormat("en-CA", {
    timeZone: settings.timeZone,
  }).format(new Date());
  const minMonth = today.slice(0, 7);

  /*
   * The last month with anything in it, so the grid stops where the diary does.
   *
   * The arrow back has been disabled at the current month since the page was
   * written; the arrow forward never was, so a visitor could step to 2031 and be
   * shown an empty grid — and an empty grid reads as "fully booked", which is the
   * misreading this page's own comments say the day fallback exists to prevent.
   * Now that how far ahead a service may be booked is actually honoured, that
   * bound is a month, so the arrow stops there.
   */
  const until = bookableWindow(
    service,
    settings.horizonDays,
    settings.timeZone,
  ).notAfter;
  const maxMonth = until
    ? new Intl.DateTimeFormat("en-CA", { timeZone: settings.timeZone })
        .format(until)
        .slice(0, 7)
    : null;

  const wanted = query.date ?? "";
  const dated = /^\d{4}-\d{2}-\d{2}$/.test(wanted);
  /**
   * The month follows the day when only a day was asked for.
   *
   * A link to a date in March cannot land on August's grid and then discard
   * the date for not being in it — that is what every emailed "book me on the
   * 12th" link looks like.
   */
  const asked = query.month ?? (dated ? wanted.slice(0, 7) : "");
  const inRange =
    /^\d{4}-\d{2}$/.test(asked) &&
    asked >= minMonth &&
    (!maxMonth || asked <= maxMonth);
  const month = inRange ? asked : minMonth;

  const open = await openDaysInMonth(orgId, service, month, settings);
  // Whatever the hours say, a day that has been and gone is not bookable.
  for (const day of [...open]) if (day < today) open.delete(day);
  const openDays = [...open].sort();

  /**
   * The day they asked for, or the first one with anything on it.
   *
   * Landing on an empty day when the month has times free reads as "they are
   * fully booked", which is the opposite of what the grid is showing.
   */
  const askedFor =
    dated && wanted.startsWith(month) && open.has(wanted) ? wanted : null;
  let date =
    askedFor ?? openDays[0] ?? (month === minMonth ? today : `${month}-01`);
  let slots = await offeredSlots(orgId, service, date, settings);

  /*
   * A day that is open is not the same as a day with anything left on it.
   *
   * `openDays` is the hours, minus the days that have been and gone. Today
   * survives that filter all day — including at seven in the evening, when
   * every slot on it has passed — so the page opened on an empty today and
   * said "Nothing free on this day". To a customer that reads as a business
   * with no appointments left, which is the exact misreading the comment
   * above this says the fallback exists to prevent. The code did the thing
   * its own comment forbids, for anybody arriving after closing time.
   *
   * Found on 2026-09-30 by a walk that had passed at 12:34 UTC and failed at
   * 19:19 on the same commit. A bug that only exists in the evening is one
   * nobody catches by opening the page at work.
   *
   * So: when nobody asked for a particular day, step forward to the first one
   * that actually has times. Capped, because each step is a query and a
   * business shut for a fortnight should not cost twenty of them on every
   * page load — past the cap the empty day is shown honestly, with the
   * calendar beside it to pick from.
   *
   * Somebody who DID ask for a day still gets that day, empty or not. They
   * asked; answering with a different date would be the page arguing.
   */
  let showMonth = month;
  let showDays = openDays;

  if (!askedFor && slots.length === 0) {
    const LOOK_AHEAD = 7;

    /*
     * The next month counts, and leaving it out is why this was worse than it
     * looked. `openDays` is one month's worth, so on the last evening of a
     * month there is no later day in it to roll to — the page showed an empty
     * 30 September and left the customer to work out that October was a click
     * away. Month-end and after hours is not a rare combination; it happens
     * twelve times a year to anybody who looks in the evening.
     *
     * So the search runs over this month's remaining days and then the
     * next month's, and the grid follows the day it lands on. A calendar
     * showing September above a time in October would be its own bug.
     */
    const nextMonth = shiftMonth(month, 1);
    const later = [
      ...(await openDaysInMonth(orgId, service, nextMonth, settings)),
    ].sort();

    const candidates: { date: string; month: string }[] = [
      ...openDays
        .filter((day) => day > date)
        .map((day) => ({ date: day, month })),
      ...later.map((day) => ({ date: day, month: nextMonth })),
    ].slice(0, LOOK_AHEAD);

    for (const candidate of candidates) {
      const found = await offeredSlots(
        orgId,
        service,
        candidate.date,
        settings,
      );
      if (found.length > 0) {
        date = candidate.date;
        slots = found;
        if (candidate.month !== month) {
          showMonth = candidate.month;
          showDays = later;
        }
        break;
      }
    }
  }

  return {
    date,
    month: showMonth,
    minMonth,
    maxMonth,
    openDays: showDays,
    clock: query.clock === "24" ? "24" : "12",
    slots,
  };
}

/**
 * What availability actually took into account, for the troubleshooter.
 *
 * Filled by the same call that computes the slots rather than gathered a
 * second time. A troubleshooter that re-derives the windows will one day
 * disagree with the page it is explaining, and an explanation that is wrong
 * sends somebody hunting a problem they do not have.
 */
export interface AvailabilityTrace {
  timeZone: string;
  windows: { weekday: number; opensAt: string; closesAt: string }[];
  overrides: {
    onDate: string;
    closed: boolean;
    startsAt?: string | null;
    endsAt?: string | null;
  }[];
  busy: { startsAt: Date; endsAt: Date; source: string }[];
  leadTimeMinutes: number;
  notBefore?: Date;
  notAfter?: Date;
  /** Which setting closed the far end — see `bookableWindow`. */
  because?: "rolling" | "endsOn" | "horizon";
}

async function availableSlots(
  orgId: string,
  service: Service,
  date: string,
  settings: Settings,
  /** Only this person's diary and hours, when a host is being considered. */
  host?: { userId: string; scheduleId: string | null },
  trace?: AvailabilityTrace,
  /** A booking being moved, which does not stand in its own way. */
  excluding?: string,
): Promise<Date[]> {
  const hours = await db
    .select()
    .from(businessHours)
    .where(eq(businessHours.organizationId, orgId));

  // A day either side, so a booking in another timezone still overlaps correctly.
  const from = new Date(`${date}T00:00:00Z`);
  from.setUTCDate(from.getUTCDate() - 1);
  const to = new Date(`${date}T00:00:00Z`);
  to.setUTCDate(to.getUTCDate() + 2);

  const [booked, away] = await Promise.all([
    db
      .select()
      .from(bookings)
      .where(
        and(
          eq(bookings.organizationId, orgId),
          inArray(bookings.status, [...OCCUPIES_THE_DIARY]),
          gte(bookings.startsAt, from),
          lt(bookings.startsAt, to),
        ),
      ),
    db
      .select()
      .from(timeOff)
      .where(and(eq(timeOff.organizationId, orgId), gte(timeOff.endsAt, from))),
  ]);

  /**
   * The hours this service is bookable in.
   *
   * Its own schedule if it has one, and the business's opening hours if not —
   * which is what every service had before schedules existed, so an instance
   * that never opens the new screen behaves exactly as it did.
   */
  let windows = hours.map((h) => ({
    weekday: h.weekday,
    opensAt: h.opensAt,
    closesAt: h.closesAt,
  }));
  let zone = settings.timeZone;
  let overrides: {
    onDate: string;
    closed: boolean;
    startsAt?: string | null;
    endsAt?: string | null;
  }[] = [];

  const scheduleId = host?.scheduleId ?? service.scheduleId;
  if (scheduleId) {
    const [schedule] = await db
      .select()
      .from(schedules)
      .where(
        and(eq(schedules.id, scheduleId), eq(schedules.organizationId, orgId)),
      )
      .limit(1);

    if (schedule) {
      const [intervals, exceptions] = await Promise.all([
        db
          .select()
          .from(scheduleIntervals)
          .where(eq(scheduleIntervals.scheduleId, schedule.id)),
        db
          .select()
          .from(dateOverrides)
          .where(eq(dateOverrides.scheduleId, schedule.id)),
      ]);

      windows = intervals.map((i) => ({
        weekday: i.weekday,
        opensAt: i.startsAt,
        closesAt: i.endsAt,
      }));
      // Somebody who works in another zone keeps their own hours; the customer
      // is still shown instants, so both of them are right.
      zone = schedule.timeZone ?? settings.timeZone;
      overrides = exceptions.map((o) => ({
        onDate: o.onDate,
        closed: o.closed,
        startsAt: o.startsAt,
        endsAt: o.endsAt,
      }));
    }
  }

  // How far ahead this one can be booked, and from when. Both ends and the
  // instance-wide horizon are resolved in `bookableWindow`.
  const { notBefore, notAfter, because } = bookableWindow(
    service,
    settings.horizonDays,
    zone,
  );

  const external = await externalBusyFor(
    orgId,
    { from, to },
    host?.userId ?? null,
  );
  const ownBookings = await bookedBusy(
    orgId,
    blocking(
      service,
      booked.filter((b) => b.id !== excluding),
    ).filter(
      (b) =>
        !host ||
        b.staffUserId === host.userId ||
        b.staffUserId === null ||
        (b.hostUserIds ?? []).includes(host.userId),
    ),
  );
  const awayFrom = away
    .filter((t) => !host || t.userId === host.userId || t.userId === null)
    .map((t) => ({ startsAt: t.startsAt, endsAt: t.endsAt }));
  const leadTimeMinutes =
    service.minimumNoticeMinutes ?? settings.leadTimeMinutes;

  if (trace) {
    trace.timeZone = zone;
    trace.windows = windows;
    trace.overrides = overrides;
    trace.leadTimeMinutes = leadTimeMinutes;
    trace.notBefore = notBefore;
    trace.notAfter = notAfter;
    trace.because = because;
    // Labelled, because "why is Tuesday empty" is answered by *which* of these
    // it was — somebody's own calendar reads very differently from a booking.
    trace.busy = [
      ...external.map((b) => ({ ...b, source: "a connected calendar" })),
      ...ownBookings.map((b) => ({ ...b, source: "an existing booking" })),
      ...awayFrom.map((b) => ({ ...b, source: "time off" })),
    ];
  }

  return generateSlots({
    date,
    timeZone: zone,
    hours: windows,
    overrides,
    durationMinutes: service.durationMinutes,
    bufferMinutes: service.bufferMinutes,
    bufferBeforeMinutes: service.bufferBeforeMinutes,
    stepMinutes: service.stepMinutes ?? undefined,
    /**
     * What is already in the way.
     *
     * Asked for one person, only their own appointments count — plus anything
     * booked without a name on it, which blocks the business as a whole and so
     * blocks everybody. Their own time off counts; a colleague's does not.
     */
    // The calendars this business already keeps, its own bookings, and the
    // time somebody has taken off — so a booking page cannot sell an hour
    // somebody is at the dentist.
    busy: [...external, ...ownBookings, ...awayFrom],
    notBefore,
    notAfter,
    // The service's own notice, or the business's when it has none: a survey
    // needs three days and a haircut needs an hour.
    leadTimeMinutes,
  });
}

/**
 * What a named tax charges, in millionths of the base (99,750 is 9.975%).
 *
 * Read at the moment of billing rather than stored on the service: a business
 * that changes its VAT rate changes it in one place, and a service holding a
 * copy would keep charging last year's.
 */
async function rateForDefinition(
  orgId: string,
  taxDefinitionId: string | null,
): Promise<number> {
  if (!taxDefinitionId) return 0;
  const [found] = await db
    .select({
      rateBp: schema.taxDefinitions.rateBp,
      ratePpm: schema.taxDefinitions.ratePpm,
    })
    .from(schema.taxDefinitions)
    .where(
      and(
        eq(schema.taxDefinitions.id, taxDefinitionId),
        eq(schema.taxDefinitions.organizationId, orgId),
      ),
    )
    .limit(1);
  // A definition older than the millionths column reads as `rateBp × 100`,
  // the identical rate.
  return found ? (found.ratePpm ?? bpToPpm(found.rateBp)) : 0;
}

/**
 * Which existing bookings stand in the way of this service.
 *
 * Everything booked for something *else* does: an hour spent on a survey is an
 * hour, whoever else wants it. What is different is the service's own
 * bookings, when it has seats — a class of twelve stays on the page until the
 * twelfth person takes it, and the eleven before them are not in each other's
 * way.
 *
 * Compared within the service rather than across the diary, because the hour
 * is still occupied for everything else. A class of twelve is one hour the
 * business cannot also do a survey in.
 */
export function blocking<T extends { serviceId: string; startsAt: Date }>(
  service: { id: string; seats?: number | null },
  booked: T[],
): T[] {
  const capacity = Math.max(1, service.seats ?? 1);
  if (capacity === 1) return booked;

  const taken = new Map<number, number>();
  for (const b of booked) {
    if (b.serviceId !== service.id) continue;
    const at = b.startsAt.getTime();
    taken.set(at, (taken.get(at) ?? 0) + 1);
  }

  return booked.filter(
    (b) =>
      b.serviceId !== service.id ||
      (taken.get(b.startsAt.getTime()) ?? 0) >= capacity,
  );
}

/**
 * What an existing booking actually occupies, its own buffers included.
 *
 * `generateSlots` pads the *candidate* slot with the buffers of the service
 * being booked and compares that against what is already in the diary. Until
 * 2026-09-27 the diary was handed over at bare start and end, so the existing
 * appointment's buffers were in nobody's comparison: a sixty-minute clean
 * with twenty minutes after it was followed immediately by a consultation
 * with no gap before it, and the twenty minutes the business needs to put the
 * kit away had been sold.
 *
 * It only looked right where every service carried the same buffers, which
 * is most instances, which is why it survived a year. Both sides are honoured
 * now, the way anybody setting a gap either side assumes.
 *
 * One query for the whole diary rather than one per row: a micro-business has
 * a handful of services, and the buffers are read from the service the
 * booking was taken for, not from the one being offered.
 */
async function bookedBusy(
  orgId: string,
  rows: { serviceId: string; startsAt: Date; endsAt: Date }[],
): Promise<{ startsAt: Date; endsAt: Date }[]> {
  if (rows.length === 0) return [];
  const ids = [...new Set(rows.map((row) => row.serviceId))];
  const padding = await db
    .select({
      id: services.id,
      before: services.bufferBeforeMinutes,
      after: services.bufferMinutes,
    })
    .from(services)
    .where(and(eq(services.organizationId, orgId), inArray(services.id, ids)));
  const by = new Map(padding.map((row) => [row.id, row]));

  return rows.map((row) => {
    const pad = by.get(row.serviceId);
    return {
      startsAt: new Date(row.startsAt.getTime() - (pad?.before ?? 0) * 60_000),
      endsAt: new Date(row.endsAt.getTime() + (pad?.after ?? 0) * 60_000),
    };
  });
}

/**
 * The times to offer, once the hosts have been taken into account.
 *
 * A service with nobody attached behaves exactly as it did before hosts
 * existed — the business's diary against the business's hours — so nothing
 * had to be migrated and an instance that never opens the screen is unchanged.
 */
async function offeredSlots(
  orgId: string,
  service: Service,
  date: string,
  settings: Settings,
  /** A booking being moved, which does not stand in its own way. */
  excluding?: string,
): Promise<Date[]> {
  if (service.assignment === "single") {
    return availableSlots(
      orgId,
      service,
      date,
      settings,
      undefined,
      undefined,
      excluding,
    );
  }

  const hosts = await currentHosts(service.id);
  if (hosts.length === 0) {
    // Configured to share the work and given nobody to share it with. The
    // business's own diary is a better answer than an empty page.
    return availableSlots(
      orgId,
      service,
      date,
      settings,
      undefined,
      undefined,
      excluding,
    );
  }

  const perHost = await Promise.all(
    hosts.map(async (host) => ({
      userId: host.userId,
      priority: host.priority,
      free: (
        await availableSlots(
          orgId,
          service,
          date,
          settings,
          { userId: host.userId, scheduleId: host.scheduleId },
          undefined,
          excluding,
        )
      ).map((slot) => slot.getTime()),
    })),
  );

  return offerable(
    perHost,
    isAssignment(service.assignment) ? service.assignment : "single",
  ).map((ms) => new Date(ms));
}

/**
 * The people a service shares its work between, who still work here.
 *
 * A host is a user id on a row, and removing somebody from the business
 * touched nothing in this module: whoever had left stayed in the round robin,
 * their old diary offered to customers and the booking given to nobody who
 * could see it. Joined to membership rather than cleaned up on the way out,
 * so a host removed by any route is gone from the very next page.
 */
async function currentHosts(serviceId: string) {
  return db
    .select({
      userId: serviceHosts.userId,
      priority: serviceHosts.priority,
      scheduleId: serviceHosts.scheduleId,
    })
    .from(serviceHosts)
    .innerJoin(
      schema.member,
      and(
        eq(schema.member.userId, serviceHosts.userId),
        eq(schema.member.organizationId, serviceHosts.organizationId),
      ),
    )
    .where(eq(serviceHosts.serviceId, serviceId))
    .orderBy(asc(serviceHosts.priority));
}

/**
 * Who takes it, decided at the moment it is booked.
 *
 * Round robin gives it to whoever has the least on; collective puts everybody
 * on it. Both are checked against the diary again here rather than trusting
 * the page — somebody may have taken a host's time since it was drawn.
 */
async function hostsFor(
  orgId: string,
  service: Service,
  startsAt: Date,
  settings: Settings,
  /** A booking being moved, which does not stand in its own way. */
  excluding?: string,
): Promise<{ staffUserId: string | null; hostUserIds: string[] | null }> {
  if (service.assignment === "single") {
    return { staffUserId: null, hostUserIds: null };
  }

  const hosts = await currentHosts(service.id);
  if (hosts.length === 0) return { staffUserId: null, hostUserIds: null };

  const date = new Intl.DateTimeFormat("en-CA", {
    timeZone: settings.timeZone,
  }).format(startsAt);

  const free: { userId: string; priority: number; upcoming: number }[] = [];
  for (const host of hosts) {
    const slots = await availableSlots(
      orgId,
      service,
      date,
      settings,
      { userId: host.userId, scheduleId: host.scheduleId },
      undefined,
      excluding,
    );
    if (!slots.some((slot) => slot.getTime() === startsAt.getTime())) continue;

    const upcoming = await db
      .select({ id: bookings.id })
      .from(bookings)
      .where(
        and(
          eq(bookings.organizationId, orgId),
          eq(bookings.staffUserId, host.userId),
          eq(bookings.status, "confirmed"),
          gte(bookings.startsAt, new Date()),
        ),
      );
    free.push({
      userId: host.userId,
      priority: host.priority,
      upcoming: upcoming.length,
    });
  }

  if (service.assignment === "collective") {
    // Everybody attends, so everybody has to be free. If one is not, this is
    // not a slot — the caller's own availability check will have said so.
    return free.length === hosts.length
      ? {
          staffUserId: free[0]?.userId ?? null,
          hostUserIds: free.map((h) => h.userId),
        }
      : { staffUserId: null, hostUserIds: null };
  }

  const chosen = assignHost(free);
  return { staffUserId: chosen, hostUserIds: chosen ? [chosen] : null };
}

function isTime(value: unknown): boolean {
  return typeof value === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(value);
}

export * from "./schema";
export * from "./slots";
export { HONEYPOT_FIELD };
