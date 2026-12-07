import { GlobalRegistrator } from "@happy-dom/global-registrator";

GlobalRegistrator.register({ url: "http://localhost/" });
(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

import { afterAll, afterEach, expect, test } from "bun:test";
import { act } from "react";
import { type } from "../../apps/web/src/lib/typing";
import {
  button,
  choose,
  draw,
  field,
  installRuntime,
  press,
  Refusal,
  serve,
  settle,
} from "./module-screen";

installRuntime();
await import("../modules/mod-scheduling/ui/src/index");

// After a beat: on a slow machine, work React scheduled before the last
// unmount still runs here, and it reads `window`.
afterAll(async () => {
  await new Promise((done) => setTimeout(done, 50));
  GlobalRegistrator.unregister();
});

/**
 * The booking module's screens: the diary, the services and who takes them,
 * the hours, the links a customer books through, and the page that says why
 * a day has no times on it.
 *
 * Read back as the person running the diary reads them, and by what each
 * button sends, because the module's own tests reach only its routes.
 */
let server = serve({});
afterEach(() => server.restore());

/** Presses the control a screen names for somebody who cannot see it. */
async function pressNamed(name: string) {
  const found = document.querySelector<HTMLElement>(`[aria-label="${name}"]`);
  if (!found) throw new Error(`nothing named ${name}`);
  await act(async () => found.click());
  await settle();
}

/**
 * Waits until `check` holds, for a screen whose second request waits on its
 * first: one settle is enough on a quiet machine and not on a busy runner.
 */
async function until(check: () => boolean) {
  for (let i = 0; i < 50 && !check(); i++) await settle(20);
}

const sent = (method: string, path: string) => () =>
  server.calls.some((c) => c.method === method && c.path === path);

/** The confirming button in the dialog a ConfirmButton has just opened. */
async function confirm(label: string) {
  const open = document.querySelector("dialog[open]");
  if (!open) throw new Error(`no dialog open to say ${label}`);
  await press(label, open);
}

const body = (path: string, method?: string) =>
  JSON.parse(
    server.calls.find(
      (c) => c.path === path && (!method || c.method === method),
    )?.body ?? "{}",
  );

const service = (over: Record<string, unknown>) => ({
  id: "s1-aaaaaaaa",
  name: "Puppy class",
  description: null,
  durationMinutes: 45,
  bufferMinutes: 0,
  bufferBeforeMinutes: 0,
  stepMinutes: null,
  priceCents: 2_500,
  seats: 6,
  paymentMode: "invoice",
  active: true,
  publicBookable: true,
  checkServiceArea: false,
  locationKind: "in_person",
  locationDetail: null,
  minimumNoticeMinutes: null,
  rollingDays: null,
  windowStartsOn: null,
  windowEndsOn: null,
  requiresConfirmation: false,
  recurringMax: 1,
  recurringInterval: "weekly",
  scheduleId: null,
  assignment: "round_robin",
  taxDefinitionId: null,
  ...over,
});

const services = {
  services: [
    service({}),
    service({
      id: "s2-bbbbbbbb",
      name: "Grooming",
      priceCents: 0,
      seats: 1,
      paymentMode: "none",
      checkServiceArea: true,
      publicBookable: false,
      active: false,
    }),
  ],
};

const people = {
  people: [
    { userId: "u1", name: "Dana Reyes", email: "dana@example.test" },
    { userId: "u2", name: null, email: "sam@example.test" },
  ],
};

const booking = (over: Record<string, unknown>) => ({
  id: "b1",
  startsAt: "2026-12-20T15:00:00.000Z",
  endsAt: "2026-12-20T15:45:00.000Z",
  status: "confirmed",
  customerName: "Ann Ash",
  customerEmail: "ann@example.test",
  customerAddress: null,
  customerPostcode: null,
  serviceId: "s1-aaaaaaaa",
  answered: [],
  staffUserId: null,
  staffName: null,
  invoiceError: null,
  ...over,
});

const diary = (rows: unknown[]) => ({
  "/api/profile/columns": { columns: {} },
  "/api/scheduling/bookings": {
    bookings: rows,
    total: rows.length,
    counts: { upcoming: rows.length, unconfirmed: 1 },
  },
  "/api/scheduling/services": services,
  "/api/scheduling/people": people,
  "PATCH /api/scheduling/bookings/b1": {},
  "PATCH /api/scheduling/bookings/b2": {},
  "PATCH /api/scheduling/bookings/b3": {},
  "POST /api/scheduling/bookings/b3/invoice": {},
  "/api/scheduling/bookings/b1/history": {
    history: [
      {
        id: "h1",
        action: "booked",
        actor: "Ann Ash",
        at: "2026-12-01T10:00:00.000Z",
        detail: { via: "private link" },
      },
      {
        id: "h2",
        action: "assigned",
        actor: "Dana Reyes",
        at: "2026-12-02T10:00:00.000Z",
        detail: { from: null, to: "u1" },
      },
      {
        id: "h3",
        action: "status",
        actor: "Dana Reyes",
        at: "2026-12-02T11:00:00.000Z",
        detail: { from: "pending", to: "confirmed" },
      },
    ],
  },
});

test("the diary says who booked what, what they answered, and what failed", async () => {
  server = serve(
    diary([
      booking({
        customerAddress: "4 Mill Lane\nHebden",
        customerPostcode: "HX7 8AA",
        answered: [{ label: "Breed", value: "Collie" }],
        staffUserId: "u1",
      }),
      booking({
        id: "b2",
        customerName: "Ben Birch",
        status: "pending",
        serviceId: "gone",
      }),
      booking({
        id: "b3",
        customerName: "Cy Cole",
        startsAt: "2026-11-01T15:00:00.000Z",
        invoiceError: "The customer has no billing address.",
      }),
    ]),
  );
  const screen = await draw("booking-diary");
  const text = screen.text();
  expect(text).toContain("Puppy class");
  expect(text).toContain("Ann Ash");
  expect(text).toContain("4 Mill Lane, Hebden HX7 8AA");
  expect(text).toContain("Breed: Collie");
  // A service since deleted is a dash, not a blank.
  expect(text).toContain("—");
  expect(text).toContain(
    "Invoice not raised: The customer has no billing address.",
  );
  const who = screen.node.querySelector<HTMLSelectElement>(
    `[aria-label="Who is doing Ann Ash's booking"]`,
  );
  expect(who?.value).toBe("u1");

  await pressNamed("Confirm: Ben Birch's booking");
  expect(body("/api/scheduling/bookings/b2")).toEqual({ status: "confirmed" });

  // Past and confirmed: whether they came is now a question.
  await pressNamed("No-show: Cy Cole's booking");
  expect(body("/api/scheduling/bookings/b3", "PATCH")).toEqual({
    status: "no_show",
  });
  await pressNamed("Retry the invoice for Cy Cole's booking");
  expect(server.calls).toContainEqual(
    expect.objectContaining({
      method: "POST",
      path: "/api/scheduling/bookings/b3/invoice",
    }),
  );

  if (who) choose(who, "u2");
  await settle();
  expect(body("/api/scheduling/bookings/b1")).toEqual({ staffUserId: "u2" });
  screen.stop();
});

test("a booking's history reads as sentences, with names for ids", async () => {
  server = serve(diary([booking({})]));
  const screen = await draw("scheduling");
  await pressNamed("History of Ann Ash's booking");
  const text = screen.text();
  expect(text).toContain("Booked through a private link");
  expect(text).toContain("— Ann Ash");
  expect(text).toContain("nobody → Dana Reyes");
  expect(text).toContain("pending → confirmed");
  screen.stop();
});

test("a pending request is declined only after asking", async () => {
  server = serve(diary([booking({ id: "b2", status: "pending" })]));
  const screen = await draw("booking-diary");
  await pressNamed("Decline Ann Ash's booking");
  expect(server.calls.some((c) => c.method === "PATCH")).toBe(false);
  await confirm("Decline it");
  expect(body("/api/scheduling/bookings/b2")).toEqual({ status: "cancelled" });
  screen.stop();
});

test("an empty diary says where bookings come from", async () => {
  server = serve(diary([]));
  const screen = await draw("booking-diary");
  expect(screen.text()).toContain("Nothing here");
  expect(screen.text()).toContain("Bookings taken from your public page");
  screen.stop();
});

const serviceRoutes = {
  "/api/scheduling/services": services,
  "/api/scheduling/people": people,
  "/api/scheduling/schedules": {
    schedules: [
      {
        id: "sc1",
        name: "Weekends",
        timeZone: null,
        ownerUserId: null,
        isDefault: false,
        intervals: [],
        overrides: [],
      },
    ],
  },
  "/api/scheduling/taxes": {
    taxes: [{ id: "tx1", name: "Sales tax", rateBp: 825, ratePpm: 82_500 }],
  },
  "/api/scheduling/services/s1-aaaaaaaa/questions": {
    questions: [
      {
        id: "q1",
        label: "Breed",
        kind: "text",
        options: null,
        required: true,
        position: 0,
      },
      {
        id: "q2",
        label: "Size",
        kind: "select",
        options: ["Small", "Large"],
        required: false,
        position: 1,
      },
    ],
  },
  "/api/scheduling/services/s1-aaaaaaaa/hosts": {
    hosts: [
      {
        userId: "u1",
        priority: 0,
        scheduleId: null,
        name: "Dana Reyes",
        email: "dana@example.test",
      },
    ],
  },
  "POST /api/scheduling/services": {},
  "PATCH /api/scheduling/services/s1-aaaaaaaa": {},
  "PATCH /api/scheduling/services/s2-bbbbbbbb": {},
  "POST /api/scheduling/services/s1-aaaaaaaa/duplicate": {},
  "DELETE /api/scheduling/services/s2-bbbbbbbb": {},
  "POST /api/scheduling/services/s1-aaaaaaaa/questions": {},
  "PUT /api/scheduling/services/s1-aaaaaaaa/hosts": {},
};

test("each service says how long, how much and where, and a new one is sent in cents", async () => {
  server = serve(serviceRoutes);
  const screen = await draw("booking-services");
  const text = screen.text();
  expect(text).toContain("45 min · $25.00 · 6 places · invoices on booking");
  expect(text).toContain("/book/s1-aaaaa");
  expect(text).toContain("GroomingInactive");
  expect(text).toContain("at the customer");

  type(field("Name"), "Nail trim");
  type(field("Minutes"), "15");
  type(field("Price"), "12.50");
  const charge = [
    ...screen.node.querySelectorAll<HTMLInputElement>('input[type="checkbox"]'),
  ][0];
  await act(async () => charge?.click());
  expect(screen.text()).toContain("The customer gets an invoice for 12.50");
  await press("Add", screen.node);
  expect(body("/api/scheduling/services", "POST")).toEqual({
    name: "Nail trim",
    durationMinutes: 15,
    priceCents: 1_250,
    seats: 1,
    paymentMode: "invoice",
    checkServiceArea: false,
  });

  await pressNamed("Duplicate Puppy class");
  expect(server.calls).toContainEqual(
    expect.objectContaining({
      path: "/api/scheduling/services/s1-aaaaaaaa/duplicate",
    }),
  );
  // Delete asks twice by changing its word.
  await pressNamed("Delete Grooming");
  expect(server.calls.some((c) => c.method === "DELETE")).toBe(false);
  expect(screen.text()).toContain("Really delete?");
  await pressNamed("Delete Grooming");
  expect(server.calls).toContainEqual(
    expect.objectContaining({
      method: "DELETE",
      path: "/api/scheduling/services/s2-bbbbbbbb",
    }),
  );
  screen.stop();
});

test("the service editor saves the price in cents, its questions and its hosts", async () => {
  server = serve(serviceRoutes);
  const screen = await draw("booking-services");
  await pressNamed("Edit Puppy class");
  const text = screen.text();
  expect(text).toContain("Breed");
  expect(text).toContain("Must be answered");
  expect(text).toContain("Small, Large");
  expect(text).toContain("Dana Reyes");

  // Sam takes it too, on the service's own hours.
  const boxes = [
    ...screen.node.querySelectorAll<HTMLInputElement>('input[type="checkbox"]'),
  ];
  const sam = boxes.find((b) =>
    b.parentElement?.textContent?.includes("sam@example.test"),
  );
  await act(async () => sam?.click());
  await settle();
  expect(body("/api/scheduling/services/s1-aaaaaaaa/hosts", "PUT")).toEqual({
    hosts: [
      { userId: "u1", scheduleId: null, priority: 0 },
      { userId: "u2", scheduleId: null, priority: 1 },
    ],
    assignment: "round_robin",
  });

  type(field("Question"), "Vaccinated?");
  const kind = field<HTMLSelectElement>("Answered with");
  choose(kind, "checkbox");
  const ask = kind.closest("div")?.parentElement ?? screen.node;
  await press("Add", ask);
  await until(sent("POST", "/api/scheduling/services/s1-aaaaaaaa/questions"));
  expect(
    body("/api/scheduling/services/s1-aaaaaaaa/questions", "POST"),
  ).toEqual({ label: "Vaccinated?", kind: "checkbox", required: false });

  // The second Price on the page: the first is the new-service row above.
  const price = [...screen.node.querySelectorAll("label")]
    .filter((l) => l.querySelector("span")?.textContent?.trim() === "Price")
    .at(-1)
    ?.querySelector("input");
  if (!price) throw new Error("no price box in the editor");
  type(price, "30");
  await press("Save", screen.node);
  await until(sent("PATCH", "/api/scheduling/services/s1-aaaaaaaa"));
  expect(body("/api/scheduling/services/s1-aaaaaaaa", "PATCH")).toMatchObject({
    name: "Puppy class",
    priceCents: 3_000,
  });
  screen.stop();
});

test("no services yet says what a service is", async () => {
  server = serve({ "/api/scheduling/services": { services: [] } });
  const screen = await draw("booking-services");
  expect(screen.text()).toContain("No services yet");
  screen.stop();
});

const settings = {
  settings: {
    // Booking follows the business: no zone of its own.
    timeZone: "America/Denver",
    ownTimeZone: null,
    businessTimeZone: "America/Denver",
    leadTimeMinutes: 60,
    horizonDays: 60,
    reminderHoursBefore: 24,
    notifyEmail: null,
    allowedOrigins: [],
    serviceAreaCodes: ["802"],
  },
  hours: [
    { weekday: 1, opensAt: "09:00", closesAt: "12:00" },
    { weekday: 1, opensAt: "13:00", closesAt: "17:00" },
  ],
  country: "US",
};

test("opening hours open a closed day and save the whole week", async () => {
  server = serve({
    "/api/scheduling/settings": settings,
    "PUT /api/scheduling/hours": {},
  });
  const screen = await draw("booking-availability");
  expect(screen.text()).toContain("Times are in America/Denver");
  expect(button("Save hours", screen.node)?.disabled).toBe(true);
  expect(
    screen.node.querySelector('[aria-label="Monday breaks at"]'),
  ).not.toBeNull();
  await press("Open Tuesday", screen.node);
  await press("Close Monday", screen.node);
  await press("Save hours", screen.node);
  expect(body("/api/scheduling/hours")).toEqual({
    hours: [{ weekday: 2, opensAt: "09:00", closesAt: "17:00" }],
  });
  screen.stop();
});

test("schedules are added, opened and given a day that is different", async () => {
  server = serve({
    "/api/scheduling/settings": settings,
    "/api/scheduling/people": people,
    "/api/scheduling/schedules": {
      schedules: [
        {
          id: "sc1",
          name: "Weekends",
          timeZone: null,
          ownerUserId: null,
          isDefault: true,
          intervals: [
            { id: "i1", weekday: 6, startsAt: "10:00", endsAt: "14:00" },
          ],
          overrides: [
            {
              id: "o1",
              onDate: "2026-12-26",
              closed: true,
              startsAt: null,
              endsAt: null,
            },
          ],
        },
      ],
    },
    "POST /api/scheduling/schedules": {},
    "PUT /api/scheduling/schedules/sc1/hours": {},
    "DELETE /api/scheduling/schedules/sc1": {},
  });
  const screen = await draw("booking-availability");
  await press("Schedules", screen.node);
  expect(screen.text()).toContain("1 days a week, 1 exception");

  type(field("New schedule"), "Site visits");
  choose(field<HTMLSelectElement>("Whose"), "u1");
  await press("Add", screen.node);
  expect(body("/api/scheduling/schedules", "POST")).toEqual({
    name: "Site visits",
    isDefault: false,
    ownerUserId: "u1",
  });

  await press("Edit", screen.node);
  await pressNamed("Open Monday");
  await press("Save week", screen.node);
  const week = body("/api/scheduling/schedules/sc1/hours");
  expect(week.intervals).toHaveLength(2);
  expect(week.intervals).toContainEqual(
    expect.objectContaining({ weekday: 6, startsAt: "10:00", endsAt: "14:00" }),
  );

  await press("Delete", screen.node);
  await press("Really delete", screen.node);
  expect(server.calls).toContainEqual(
    expect.objectContaining({
      method: "DELETE",
      path: "/api/scheduling/schedules/sc1",
    }),
  );
  screen.stop();
});

test("time off and calendars say who they block, and what went wrong", async () => {
  server = serve({
    "/api/scheduling/settings": settings,
    "/api/scheduling/people": people,
    "/api/scheduling/time-off": {
      timeOff: [
        {
          id: "to1",
          userId: null,
          name: null,
          startsAt: "2026-12-24T00:00:00.000Z",
          endsAt: "2026-12-27T00:00:00.000Z",
          reason: "Christmas",
        },
      ],
    },
    "/api/scheduling/calendars": {
      calendars: [
        {
          id: "c1",
          name: "Dana's diary",
          host: "calendar.example.test",
          userId: "u1",
          lastFetchedAt: null,
          lastError: "The address answered 404.",
        },
      ],
    },
    "POST /api/scheduling/time-off": {},
    "DELETE /api/scheduling/time-off/to1": {},
    "POST /api/scheduling/calendars": {},
    "POST /api/scheduling/calendars/c1/refresh": {},
    "DELETE /api/scheduling/calendars/c1": {},
  });
  const screen = await draw("booking-availability");
  await press("Time off", screen.node);
  expect(screen.text()).toContain("Everybody");
  expect(screen.text()).toContain("Christmas");
  type(field("Reason"), "Training day");
  expect(button("Block it out", screen.node)?.disabled).toBe(true);
  await press("Remove", screen.node);
  expect(server.calls).toContainEqual(
    expect.objectContaining({
      method: "DELETE",
      path: "/api/scheduling/time-off/to1",
    }),
  );

  await press("Calendars", screen.node);
  expect(screen.text()).toContain("Dana Reyes");
  expect(screen.text()).toContain("The address answered 404.");
  type(field("Name"), "Front desk");
  type(field("Secret address"), "https://calendar.example.test/x.ics");
  await press("Connect", screen.node);
  await until(sent("POST", "/api/scheduling/calendars"));
  expect(body("/api/scheduling/calendars", "POST")).toEqual({
    name: "Front desk",
    url: "https://calendar.example.test/x.ics",
    userId: null,
  });
  await press("Check now", screen.node);
  await press("Remove", screen.node);
  await confirm("Remove it");
  expect(server.calls).toContainEqual(
    expect.objectContaining({
      method: "DELETE",
      path: "/api/scheduling/calendars/c1",
    }),
  );
  screen.stop();
});

test("settings send only what changed, and the calendar address is shown", async () => {
  server = serve({
    "/api/scheduling/settings": settings,
    "PUT /api/scheduling/settings": {},
    "POST /api/scheduling/calendar": {
      url: "https://example.test/cal/abc.ics",
    },
  });
  const screen = await draw("booking-settings");
  // Empty, because Booking has no zone of its own; the business's is shown.
  expect(field("Timezone").value).toBe("");
  expect(field("Timezone").placeholder).toContain("America/Denver");
  expect(button("Save settings", screen.node)?.disabled).toBe(true);
  type(field("Least notice (minutes)"), "120");
  type(
    field("Sites allowed to embed booking"),
    "https://a.test, https://b.test",
  );
  await press("Save settings", screen.node);
  expect(body("/api/scheduling/settings", "PUT")).toEqual({
    leadTimeMinutes: 120,
    allowedOrigins: ["https://a.test", "https://b.test"],
  });
  await press("Get address", screen.node);
  expect(screen.text()).toContain("https://example.test/cal/abc.ics");
  await press("Rotate", screen.node);
  expect(server.calls.at(-1)?.url).toBe("/api/scheduling/calendar?rotate=1");
  screen.stop();
});

test("sharing lists the public services and makes a private link", async () => {
  server = serve({
    "/api/scheduling/services": services,
    "/api/scheduling/services/s1-aaaaaaaa/links": {
      links: [
        {
          id: "lk1",
          serviceId: "s1-aaaaaaaa",
          token: "tok123",
          label: "Mrs Achterberg",
          expiresAt: null,
          maxUses: 2,
          usedCount: 1,
        },
      ],
    },
    "POST /api/scheduling/services/s1-aaaaaaaa/links": {},
    "DELETE /api/scheduling/links/lk1": {},
  });
  const screen = await draw("booking-share");
  await until(() => screen.text().includes("tok123"));
  const text = screen.text();
  expect(text).toContain("Puppy class");
  expect(text).toContain("Grooming (internal)");
  expect(text).toContain("http://localhost/book/link/tok123");
  expect(text).toContain("2 booking(s)");
  expect(text).toContain('data-sentrello-booking="s1-aaaaaaaa"');

  type(field("What it is for"), "Mr Oduya");
  choose(field<HTMLSelectElement>("Good for"), "uses");
  type(field("How many bookings"), "3");
  await press("Make one", screen.node);
  expect(body("/api/scheduling/services/s1-aaaaaaaa/links", "POST")).toEqual({
    label: "Mr Oduya",
    expiresAt: null,
    maxUses: 3,
  });
  await press("Revoke", screen.node);
  expect(server.calls).toContainEqual(
    expect.objectContaining({
      method: "DELETE",
      path: "/api/scheduling/links/lk1",
    }),
  );
  screen.stop();
});

test("troubleshooting says how many times a day offers and what was in the way", async () => {
  server = serve({
    "/api/scheduling/services": services,
    "/api/scheduling/troubleshoot": {
      date: "2026-12-21",
      timeZone: "America/Denver",
      slots: ["09:00", "09:45"],
      hoursThatDay: [{ opensAt: "09:00", closesAt: "12:00" }],
      overrides: [],
      busy: [
        {
          startsAt: "2026-12-21T17:30:00.000Z",
          endsAt: "2026-12-21T18:30:00.000Z",
          source: "booking",
        },
      ],
      leadTimeMinutes: 60,
      notes: ["Two places are already taken at 10:30."],
    },
  });
  const screen = await draw("booking-troubleshoot");
  const text = screen.text();
  expect(text).toContain("2 time(s) on offer");
  expect(text).toContain("Two places are already taken at 10:30.");
  expect(text).toContain(
    "Hours that day: 09:00–12:00 · Notice required: 60 min · Times shown in America/Denver",
  );
  expect(server.calls.find((c) => c.path.endsWith("troubleshoot"))?.url).toBe(
    "/api/scheduling/troubleshoot?serviceId=s1-aaaaaaaa&date=",
  );
  screen.stop();
});

test("troubleshooting with no services, and a refusal, say so", async () => {
  server = serve({ "/api/scheduling/services": { services: [] } });
  const empty = await draw("booking-troubleshoot");
  expect(empty.text()).toContain("Add one, then ask about a day.");
  empty.stop();

  server.restore();
  server = serve({
    "/api/scheduling/services": new Refusal(403, "You may not see services."),
  });
  const refused = await draw("booking-troubleshoot");
  expect(refused.text()).toContain("You may not see services.");
  refused.stop();
});
