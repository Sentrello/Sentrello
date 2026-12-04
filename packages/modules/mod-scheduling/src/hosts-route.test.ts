import { afterAll, beforeAll, expect, test } from "bun:test";
import { auth } from "@sentrello/auth";
import { signUpAsOwner } from "@sentrello/auth/testing";
import { db, eq, schema } from "@sentrello/db";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import { dropOrganization, makeOrganization } from "@sentrello/db/testing";
import { registerForTest } from "@sentrello/module-sdk";
import scheduling from "./index";
import {
  bookingEvents,
  bookings,
  scheduleIntervals,
  schedules,
  serviceHosts,
  services,
  timeOff,
} from "./schema";

/**
 * The two routes a screen was about to be built on, exercised as routes.
 *
 * `hosts.test.ts` covers `offerable` and `assignHost` and covers them well,
 * but both are pure functions: nothing in the suite had ever called the
 * endpoint, and the endpoint is where both of these defects lived.
 */
const suffix = crypto.randomUUID().slice(0, 8);
const SOMEONE_ELSE = `someone-else-${suffix}`;
const OTHER_ORG = `other-${suffix}`;
const app = registerForTest(scheduling);

let headers: Headers;
let orgId: string;
let ownerId: string;
let serviceId: string;

const req = (path: string, init?: RequestInit) =>
  app.request(`http://localhost${path}`, { headers, ...init });

const send = (path: string, method: string, body: unknown) =>
  req(path, { method, body: JSON.stringify(body) });

beforeAll(async () => {
  // The other businesses are real rows now: every organization_id in this
  // module's tables has a foreign key behind it as of 2026-09-27.
  await makeOrganization(SOMEONE_ELSE);
  await makeOrganization(OTHER_ORG);
  await runModuleMigrations(
    `${import.meta.dir}/../drizzle`,
    "__drizzle_migrations_scheduling",
  );

  const signUp = await signUpAsOwner({
    email: `hostsroute-${suffix}@x.test`,
    password: "correct-horse-battery-staple",
    name: "Owner",
  });
  const cookie = signUp.headers.get("set-cookie");
  if (!cookie) throw new Error("sign-up returned no session cookie");
  headers = new Headers({ cookie, "content-type": "application/json" });

  const org = await auth.api.createOrganization({
    body: { name: `Hosts ${suffix}`, slug: `hostsroute-${suffix}` },
    headers,
  });
  if (!org) throw new Error("could not create organization");
  orgId = org.id;
  await auth.api.setActiveOrganization({
    body: { organizationId: orgId },
    headers,
  });

  const [member] = await db
    .select({ userId: schema.member.userId })
    .from(schema.member)
    .where(eq(schema.member.organizationId, orgId))
    .limit(1);
  if (!member) throw new Error("the owner is not a member of their own org");
  ownerId = member.userId;

  const [service] = await db
    .insert(services)
    .values({
      organizationId: orgId,
      name: "Consultation",
      durationMinutes: 30,
    })
    .returning();
  if (!service) throw new Error("could not create the service");
  serviceId = service.id;
});

afterAll(async () => {
  await dropOrganization(SOMEONE_ELSE, OTHER_ORG);
  for (const t of [bookingEvents, bookings, serviceHosts, timeOff, services]) {
    await db.delete(t).where(eq(t.organizationId, orgId));
  }
  await db.delete(schema.member).where(eq(schema.member.organizationId, orgId));
  await db
    .delete(schema.organizations)
    .where(eq(schema.organizations.id, orgId));
});

const hostsOf = () =>
  db.select().from(serviceHosts).where(eq(serviceHosts.serviceId, serviceId));

const assignmentOf = async () =>
  (
    await db
      .select({ assignment: services.assignment })
      .from(services)
      .where(eq(services.id, serviceId))
      .limit(1)
  )[0]?.assignment;

test("a host is one of this organization's people", async () => {
  const res = await send(`/api/scheduling/services/${serviceId}/hosts`, "PUT", {
    hosts: [{ userId: "somebody-elses-user-id" }],
  });
  expect(res.status).toBe(200);
  expect(await hostsOf()).toHaveLength(0);
});

test("hosts and an assignment are stored together", async () => {
  const res = await send(`/api/scheduling/services/${serviceId}/hosts`, "PUT", {
    hosts: [{ userId: ownerId, priority: 0 }],
    assignment: "round_robin",
  });
  expect(res.status).toBe(200);
  expect(await hostsOf()).toHaveLength(1);
  expect(await assignmentOf()).toBe("round_robin");
});

/**
 * The refusal has to arrive before the deletion, not after it.
 *
 * It used to run last: the request was refused with 400, and the hosts it was
 * protecting had already been deleted. The service kept `round_robin`, had
 * nobody to assign to, and offered no times at all — the exact state the error
 * message describes.
 */
test("a refused assignment leaves the hosts it was protecting", async () => {
  const res = await send(`/api/scheduling/services/${serviceId}/hosts`, "PUT", {
    hosts: [],
    assignment: "collective",
  });
  expect(res.status).toBe(400);
  // The whole point: still there.
  expect(await hostsOf()).toHaveLength(1);
  expect(await assignmentOf()).toBe("round_robin");
});

test("emptying a round robin's hosts is refused on its own", async () => {
  // No `assignment` in the body at all — the commoner path, and the one that
  // reached the delete even after the first guard was moved.
  const res = await send(`/api/scheduling/services/${serviceId}/hosts`, "PUT", {
    hosts: [],
  });
  expect(res.status).toBe(400);
  expect(await hostsOf()).toHaveLength(1);
});

test("going back to one host empties the list", async () => {
  const res = await send(`/api/scheduling/services/${serviceId}/hosts`, "PUT", {
    hosts: [],
    assignment: "single",
  });
  expect(res.status).toBe(200);
  expect(await hostsOf()).toHaveLength(0);
  expect(await assignmentOf()).toBe("single");
});

/**
 * Time off could be created and never seen or removed.
 *
 * Every slot the engine offers respects it, so a fortnight entered by mistake
 * was a fortnight the business could not sell and could not get back.
 */
test("time off can be listed and taken back", async () => {
  const startsAt = new Date(Date.now() + 86_400_000);
  const endsAt = new Date(Date.now() + 2 * 86_400_000);
  const made = await send("/api/scheduling/time-off", "POST", {
    startsAt,
    endsAt,
    reason: "Half term",
  });
  expect(made.status).toBe(201);
  const { timeOff: row } = (await made.json()) as { timeOff: { id: string } };

  const listed = await req("/api/scheduling/time-off");
  expect(listed.status).toBe(200);
  const { timeOff: rows } = (await listed.json()) as {
    timeOff: { id: string; reason: string | null }[];
  };
  expect(rows.map((r) => r.id)).toContain(row.id);
  expect(rows.find((r) => r.id === row.id)?.reason).toBe("Half term");

  const removed = await req(`/api/scheduling/time-off/${row.id}`, {
    method: "DELETE",
  });
  expect(removed.status).toBe(200);

  const after = await req("/api/scheduling/time-off");
  const { timeOff: left } = (await after.json()) as {
    timeOff: { id: string }[];
  };
  expect(left.map((r) => r.id)).not.toContain(row.id);
});

test("time off that has already finished is not listed", async () => {
  const [old] = await db
    .insert(timeOff)
    .values({
      organizationId: orgId,
      startsAt: new Date(Date.now() - 3 * 86_400_000),
      endsAt: new Date(Date.now() - 2 * 86_400_000),
      reason: "Last week",
    })
    .returning();
  if (!old) throw new Error("could not create the row");

  const listed = await req("/api/scheduling/time-off");
  const { timeOff: rows } = (await listed.json()) as {
    timeOff: { id: string }[];
  };
  expect(rows.map((r) => r.id)).not.toContain(old.id);
});

test("time off cannot be booked against somebody who does not work here", async () => {
  const res = await send("/api/scheduling/time-off", "POST", {
    startsAt: new Date(Date.now() + 86_400_000),
    endsAt: new Date(Date.now() + 2 * 86_400_000),
    userId: "not-a-member",
  });
  expect(res.status).toBe(400);
});

test("another organization's time off cannot be deleted", async () => {
  const [theirs] = await db
    .insert(timeOff)
    .values({
      organizationId: SOMEONE_ELSE,
      startsAt: new Date(Date.now() + 86_400_000),
      endsAt: new Date(Date.now() + 2 * 86_400_000),
    })
    .returning();
  if (!theirs) throw new Error("could not create the row");

  const res = await req(`/api/scheduling/time-off/${theirs.id}`, {
    method: "DELETE",
  });
  expect(res.status).toBe(404);

  const [still] = await db
    .select()
    .from(timeOff)
    .where(eq(timeOff.id, theirs.id));
  expect(still).toBeTruthy();
  await db.delete(timeOff).where(eq(timeOff.id, theirs.id));
});

/**
 * The guard has to hold on both roads.
 *
 * `assignment` is a settable field on the service PATCH as well as on the
 * hosts route, so a check that lives only in one of them is a check anybody
 * walks around by sending the other request.
 */
test("a service cannot be made round robin with nobody on it", async () => {
  const res = await send(`/api/scheduling/services/${serviceId}`, "PATCH", {
    assignment: "round_robin",
  });
  expect(res.status).toBe(400);
  expect(await assignmentOf()).toBe("single");
});

test("it can once somebody is on it", async () => {
  const added = await send(
    `/api/scheduling/services/${serviceId}/hosts`,
    "PUT",
    { hosts: [{ userId: ownerId }] },
  );
  expect(added.status).toBe(200);

  const res = await send(`/api/scheduling/services/${serviceId}`, "PATCH", {
    assignment: "collective",
  });
  expect(res.status).toBe(200);
  expect(await assignmentOf()).toBe("collective");
});

/**
 * Moving a booking to somebody else.
 *
 * The column has been there since the module was written and the route has
 * always accepted it; until the diary got a picker, nothing could send it, and
 * the route took whatever string it was handed. A booking naming a stranger
 * shows the wrong name on the diary and matches nobody when the next slot is
 * worked out, so the id is checked against this organization's membership.
 */
test("a booking can be moved to somebody who works here", async () => {
  const [booking] = await db
    .insert(bookings)
    .values({
      organizationId: orgId,
      serviceId,
      customerName: "Mrs Okafor",
      startsAt: new Date("2026-10-01T09:00:00Z"),
      endsAt: new Date("2026-10-01T09:30:00Z"),
    })
    .returning();
  if (!booking) throw new Error("could not create the booking");

  const res = await send(`/api/scheduling/bookings/${booking.id}`, "PATCH", {
    staffUserId: ownerId,
  });
  expect(res.status).toBe(200);
  expect((await res.json()).booking.staffUserId).toBe(ownerId);

  // And the trail says who it moved from and to, which is the whole reason
  // anybody opens it.
  const trail = await db
    .select()
    .from(bookingEvents)
    .where(eq(bookingEvents.bookingId, booking.id));
  const moved = trail.find((e) => e.action === "assigned");
  expect(moved?.detail).toEqual({ from: null, to: ownerId });

  /*
   * And both say who, by name, without the list of people.
   *
   * That list is the picker's, behind the permission to pick, so a reader got
   * a 403 for it and every booking's "Who" said "Nobody yet" — a select whose
   * value matches no option draws its first one. The rows carry the name now.
   */
  const listed = (await (
    await req("/api/scheduling/bookings?tab=past")
  ).json()) as { bookings: { id: string; staffName: string | null }[] };
  expect(listed.bookings.find((b) => b.id === booking.id)?.staffName).toBe(
    "Owner",
  );
  const history = (await (
    await req(`/api/scheduling/bookings/${booking.id}/history`)
  ).json()) as { names: Record<string, string> };
  expect(history.names[ownerId]).toBe("Owner");

  // Taking somebody off it again is a real answer, not a missing one.
  const off = await send(`/api/scheduling/bookings/${booking.id}`, "PATCH", {
    staffUserId: null,
  });
  expect(off.status).toBe(200);
  expect((await off.json()).booking.staffUserId).toBeNull();

  const refused = await send(
    `/api/scheduling/bookings/${booking.id}`,
    "PATCH",
    {
      staffUserId: "somebody-elses-user-id",
    },
  );
  expect(refused.status).toBe(400);
});

/**
 * A host keeps their own hours, which nothing could say.
 *
 * `serviceHosts.scheduleId` is honoured everywhere the engine reads it, and
 * the hosts editor sent a list of user ids and nothing else — so it was
 * always null and a round robin ran every host against the same week. The
 * person who works Thursdays was offered every Monday. Found on 2026-09-27.
 *
 * And because nothing ever sent the column, nothing ever checked it either:
 * a schedule belonging to another business would be stored here and then
 * silently ignored by the engine, which scopes its lookup to the
 * organization. A host quietly keeping different hours from the ones the
 * screen shows is the worst of the three possible answers.
 */
test("a host can be given their own schedule, and only one of ours", async () => {
  const made = await send("/api/scheduling/schedules", "POST", {
    name: "Thursdays",
    intervals: [{ weekday: 4, startsAt: "09:00", endsAt: "17:00" }],
  });
  expect(made.status).toBe(201);
  const scheduleId = ((await made.json()) as { schedule: { id: string } })
    .schedule.id;

  const saved = await send(
    `/api/scheduling/services/${serviceId}/hosts`,
    "PUT",
    {
      assignment: "round_robin",
      hosts: [{ userId: ownerId, scheduleId, priority: 0 }],
    },
  );
  expect(saved.status).toBe(200);
  expect((await hostsOf())[0]?.scheduleId).toBe(scheduleId);

  // It comes back on the read, or the editor cannot show what it saved.
  const listed = await req(`/api/scheduling/services/${serviceId}/hosts`);
  const { hosts } = (await listed.json()) as {
    hosts: { scheduleId: string | null; name: string | null }[];
  };
  expect(hosts[0]?.scheduleId).toBe(scheduleId);
  // Named, which is all a reader has to go on: the list of people to choose
  // from is behind the permission to choose.
  expect(hosts[0]?.name).toBe("Owner");

  // Somebody else's schedule is refused by name. It used to be dropped with
  // a 200, so the host lost the hours they had and the screen said saved.
  const [stranger] = await db
    .insert(schedules)
    .values({ organizationId: OTHER_ORG, name: "Theirs" })
    .returning();
  if (!stranger) throw new Error("could not create the other schedule");
  const refused = await send(
    `/api/scheduling/services/${serviceId}/hosts`,
    "PUT",
    {
      assignment: "round_robin",
      hosts: [{ userId: ownerId, scheduleId: stranger.id, priority: 0 }],
    },
  );
  expect(refused.status).toBe(400);
  expect(((await refused.json()) as { error: string }).error).toContain(
    "hosts[0].scheduleId",
  );
  expect((await hostsOf())[0]?.scheduleId).toBe(scheduleId);

  await db.delete(schedules).where(eq(schedules.id, stranger.id));
  // The week goes with it: intervals hang from the schedule rather than
  // from the organization, so nothing else here would ever collect them.
  await db
    .delete(scheduleIntervals)
    .where(eq(scheduleIntervals.scheduleId, scheduleId));
  await db.delete(schedules).where(eq(schedules.id, scheduleId));
});

/**
 * The set is the whole set, so leaving it out is not "nobody".
 *
 * A body with an assignment and no `hosts` read as an empty list: every host
 * deleted and a 200, from a request that only meant to change how they were
 * picked. An explicit empty list still clears them.
 */
test("leaving the hosts out is refused, not read as nobody", async () => {
  await send(`/api/scheduling/services/${serviceId}/hosts`, "PUT", {
    hosts: [{ userId: ownerId }],
    assignment: "single",
  });
  const res = await send(`/api/scheduling/services/${serviceId}/hosts`, "PUT", {
    assignment: "single",
  });
  expect(res.status).toBe(400);
  expect(((await res.json()) as { error: string }).error).toContain("hosts");
  expect(await hostsOf()).toHaveLength(1);
});

/**
 * A booking's time, service and customer are not this route's to change.
 *
 * The read answers with the whole booking, and a time sent back here was
 * answered 200 and kept as it was: a desk that moved an appointment to
 * Thursday was told it had. Each is refused by name, and nothing else in the
 * request is written either.
 */
test("a booking's time and customer sent to its edit are refused by name", async () => {
  const [booking] = await db
    .insert(bookings)
    .values({
      organizationId: orgId,
      serviceId,
      customerName: "Mr Adeyemi",
      startsAt: new Date("2026-10-02T09:00:00Z"),
      endsAt: new Date("2026-10-02T09:30:00Z"),
    })
    .returning();
  if (!booking) throw new Error("could not create the booking");

  for (const [field, value] of [
    ["startsAt", "2026-10-09T09:00:00Z"],
    ["endsAt", "2026-10-09T09:30:00Z"],
    ["serviceId", crypto.randomUUID()],
    ["customerName", "Somebody Else"],
    ["customerEmail", "else@x.test"],
  ] as const) {
    const res = await send(`/api/scheduling/bookings/${booking.id}`, "PATCH", {
      notes: "moved",
      [field]: value,
    });
    expect([field, res.status]).toEqual([field, 400]);
    expect(((await res.json()) as { error: string }).error).toContain(field);
  }
  const [after] = await db
    .select()
    .from(bookings)
    .where(eq(bookings.id, booking.id));
  expect(after?.startsAt.toISOString()).toBe("2026-10-02T09:00:00.000Z");
  expect(after?.customerName).toBe("Mr Adeyemi");
  expect(after?.notes).toBeNull();

  // What the screens send still works.
  const ok = await send(`/api/scheduling/bookings/${booking.id}`, "PATCH", {
    status: "confirmed",
  });
  expect(ok.status).toBe(200);
});
