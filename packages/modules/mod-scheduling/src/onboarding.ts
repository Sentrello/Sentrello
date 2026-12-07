import { db, eq } from "@sentrello/db";
import { timezoneFor } from "@sentrello/db/timezone";
import type { ModuleContext } from "@sentrello/module-sdk";
import { schedules, schedulingSettings, services } from "./schema";

/**
 * In its own file, like the Shop's.
 *
 * `test/screens.test.ts` reads `index.ts` as text and takes every
 * `id: "…", label: "…"` pair for a nav entry that must have a screen behind
 * it. An onboarding step is written in exactly that shape and is not a page.
 */
export function registerSchedulingOnboarding(ctx: ModuleContext): void {
  /**
   * What has to exist before anybody can book anything.
   *
   * Booking is the module where an empty instance looks most like a working
   * one: the diary draws, the share page loads, and every time somebody tries
   * to book they are told there is nothing available — which reads as a
   * broken page rather than as an unfinished setup.
   *
   * The time zone is first because it is the one that silently ruins the
   * others. It defaults to UTC, so a business in Denver that never touches it
   * offers eight in the morning to customers who are asleep, and nothing
   * about that looks wrong until a customer says so.
   */
  ctx.registerOnboarding({
    id: "scheduling",
    label: "Taking bookings",
    icon: "calendar",
    requires: { scheduling: ["update"] },
    steps: [
      {
        id: "time-zone",
        label: "Set the time zone you work in",
        detail:
          "Booking uses your business's time zone. Until one is set, every slot you offer is in UTC, somebody else's day, and the diary still looks right.",
        opens: "booking-settings",
        // Done when the business has a zone, or Booking has one of its own.
        done: async (orgId) => {
          if (await timezoneFor(orgId)) return true;
          const [row] = await db
            .select({ timeZone: schedulingSettings.timeZone })
            .from(schedulingSettings)
            .where(eq(schedulingSettings.organizationId, orgId))
            .limit(1);
          return Boolean(row?.timeZone);
        },
      },
      {
        id: "first-service",
        label: "Say what can be booked",
        detail:
          "A service is the thing somebody picks: how long it takes, what it costs, and who can do it.",
        opens: "booking-services",
        done: async (orgId) => {
          const [row] = await db
            .select({ id: services.id })
            .from(services)
            .where(eq(services.organizationId, orgId))
            .limit(1);
          return Boolean(row);
        },
      },
      {
        id: "first-schedule",
        label: "Say when you are available",
        detail:
          "Without hours there is nothing to offer, and the booking page tells every visitor it is fully booked.",
        opens: "booking-availability",
        done: async (orgId) => {
          const [row] = await db
            .select({ id: schedules.id })
            .from(schedules)
            .where(eq(schedules.organizationId, orgId))
            .limit(1);
          return Boolean(row);
        },
      },
      {
        id: "allowed-site",
        label: "Name the website the booking page sits on",
        detail:
          "Embedded on your own site, this instance refuses a browser from a domain it has not been told about — and the refusal looks like a broken page rather than a setting.",
        opens: "booking-settings",
        done: async (orgId) => {
          const [row] = await db
            .select({ allowedOrigins: schedulingSettings.allowedOrigins })
            .from(schedulingSettings)
            .where(eq(schedulingSettings.organizationId, orgId))
            .limit(1);
          return (row?.allowedOrigins ?? []).length > 0;
        },
      },
    ],
  });
}
