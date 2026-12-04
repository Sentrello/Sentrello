import { afterAll, beforeAll, expect, test } from "bun:test";
import { auth } from "@sentrello/auth";
import { signUpAsOwner } from "@sentrello/auth/testing";
import { db, eq, schema } from "@sentrello/db";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import { dropOrganization, makeOrganization } from "@sentrello/db/testing";
import { registerForTest } from "@sentrello/module-sdk";
import scheduling from "./index";
import { scheduleIntervals, schedules } from "./schema";

/**
 * Correcting a schedule, which nothing could do.
 *
 * `schedules.test.ts` covers `parseIntervals` thoroughly and covers nothing
 * else: it is a pure function, and every defect here lived in the route. A
 * schedule could be created and deleted and nothing in between — no rename, no
 * owner, and no way to change which one a service falls back to.
 */
const suffix = crypto.randomUUID().slice(0, 8);
const OTHER_ORG = `other-${suffix}`;
const app = registerForTest(scheduling);

let headers: Headers;
let orgId: string;
let ownerId: string;

const req = (path: string, init?: RequestInit) =>
  app.request(`http://localhost${path}`, { headers, ...init });

const send = (path: string, method: string, body: unknown) =>
  req(path, { method, body: JSON.stringify(body) });

const make = async (body: Record<string, unknown>) => {
  const res = await send("/api/scheduling/schedules", "POST", body);
  expect(res.status).toBe(201);
  return (await res.json()).schedule as {
    id: string;
    name: string;
    ownerUserId: string | null;
    isDefault: boolean;
  };
};

const read = async (id: string) =>
  (await db.select().from(schedules).where(eq(schedules.id, id)).limit(1))[0];

beforeAll(async () => {
  // The other businesses are real rows now: every organization_id in this
  // module's tables has a foreign key behind it as of 2026-09-27.
  await makeOrganization(OTHER_ORG);
  await runModuleMigrations(
    `${import.meta.dir}/../drizzle`,
    "__drizzle_migrations_scheduling",
  );

  const signUp = await signUpAsOwner({
    email: `schedroute-${suffix}@x.test`,
    password: "correct-horse-battery-staple",
    name: "Owner",
  });
  const cookie = signUp.headers.get("set-cookie");
  if (!cookie) throw new Error("sign-up returned no session cookie");
  headers = new Headers({ cookie, "content-type": "application/json" });

  const org = await auth.api.createOrganization({
    body: { name: `Sched ${suffix}`, slug: `schedroute-${suffix}` },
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
});

afterAll(async () => {
  await dropOrganization(OTHER_ORG);
  const mine = await db
    .select({ id: schedules.id })
    .from(schedules)
    .where(eq(schedules.organizationId, orgId));
  for (const row of mine) {
    await db
      .delete(scheduleIntervals)
      .where(eq(scheduleIntervals.scheduleId, row.id));
  }
  await db.delete(schedules).where(eq(schedules.organizationId, orgId));
  await db.delete(schema.member).where(eq(schema.member.organizationId, orgId));
  await db
    .delete(schema.organizations)
    .where(eq(schema.organizations.id, orgId));
});

test("a schedule belongs to somebody who works here, or to nobody", async () => {
  const mine = await make({ name: "Site visits", ownerUserId: ownerId });
  expect(mine.ownerUserId).toBe(ownerId);

  const shared = await make({ name: "Consultations" });
  expect(shared.ownerUserId).toBeNull();

  const refused = await send("/api/scheduling/schedules", "POST", {
    name: "Somebody else's",
    ownerUserId: "not-a-member-here",
  });
  expect(refused.status).toBe(400);
});

test("it can be renamed and handed over without losing its week", async () => {
  const schedule = await make({
    name: "Tuesdays",
    intervals: [{ weekday: 2, startsAt: "09:00", endsAt: "17:00" }],
  });

  const renamed = await send(
    `/api/scheduling/schedules/${schedule.id}`,
    "PATCH",
    { name: "Tuesday mornings", ownerUserId: ownerId },
  );
  expect(renamed.status).toBe(200);

  const after = await read(schedule.id);
  expect(after?.name).toBe("Tuesday mornings");
  expect(after?.ownerUserId).toBe(ownerId);

  // The hours are the part that took the work; rebuilding to rename loses them.
  const week = await db
    .select()
    .from(scheduleIntervals)
    .where(eq(scheduleIntervals.scheduleId, schedule.id));
  expect(week).toHaveLength(1);

  // And handing it back to the business is a real answer, not a missing one.
  const back = await send(`/api/scheduling/schedules/${schedule.id}`, "PATCH", {
    ownerUserId: null,
  });
  expect(back.status).toBe(200);
  expect((await read(schedule.id))?.ownerUserId).toBeNull();

  const refused = await send(
    `/api/scheduling/schedules/${schedule.id}`,
    "PATCH",
    { ownerUserId: "not-a-member-here" },
  );
  expect(refused.status).toBe(400);
  expect((await read(schedule.id))?.ownerUserId).toBeNull();
});

/**
 * The first schedule a business makes is its default, and until now that was
 * permanent — the answer chosen when there was one schedule, still standing
 * when there were four.
 */
test("promoting one demotes the rest, and none is refused", async () => {
  const first = await make({ name: "First", isDefault: true });
  const second = await make({ name: "Second" });
  expect(first.isDefault).toBe(true);

  const promoted = await send(
    `/api/scheduling/schedules/${second.id}`,
    "PATCH",
    { isDefault: true },
  );
  expect(promoted.status).toBe(200);
  expect((await read(second.id))?.isDefault).toBe(true);
  expect((await read(first.id))?.isDefault).toBe(false);

  // Exactly one, across the whole business.
  const defaults = (
    await db
      .select({ isDefault: schedules.isDefault })
      .from(schedules)
      .where(eq(schedules.organizationId, orgId))
  ).filter((r) => r.isDefault);
  expect(defaults).toHaveLength(1);

  // Leaving none is refused: a new event type would have nothing to point at.
  const emptied = await send(
    `/api/scheduling/schedules/${second.id}`,
    "PATCH",
    { isDefault: false },
  );
  expect(emptied.status).toBe(400);
  expect((await read(second.id))?.isDefault).toBe(true);
});

test("another business's schedule is not found", async () => {
  const mine = await make({ name: "Mine" });
  const [stranger] = await db
    .insert(schedules)
    .values({ organizationId: OTHER_ORG, name: "Theirs" })
    .returning();
  if (!stranger) throw new Error("could not create the other schedule");

  const res = await send(`/api/scheduling/schedules/${stranger.id}`, "PATCH", {
    name: "Renamed by somebody else",
  });
  expect(res.status).toBe(404);
  expect((await read(stranger.id))?.name).toBe("Theirs");
  expect((await read(mine.id))?.name).toBe("Mine");

  await db.delete(schedules).where(eq(schedules.id, stranger.id));
});

/**
 * A schedule keeps its own timezone, and refuses one that does not exist.
 *
 * The column has been read by the slot engine since schedules were built and
 * set by both of these routes, with no field on any screen — the
 * somebody-works-elsewhere case, which is the case the feature exists for.
 * The Schedules tab has one as of 2026-09-27, and a field that can be typed
 * into is a field somebody mistypes: every slot the engine works out goes
 * through `Intl.DateTimeFormat`, which throws on a zone it does not know, so
 * an unchecked typo empties the booking page and explains itself with a
 * stack trace.
 */
test("a schedule keeps its own timezone", async () => {
  const made = await make({ name: "Lisbon hours", timeZone: "Europe/Lisbon" });
  expect((await read(made.id))?.timeZone).toBe("Europe/Lisbon");

  const moved = await send(`/api/scheduling/schedules/${made.id}`, "PATCH", {
    timeZone: "America/Denver",
  });
  expect(moved.status).toBe(200);
  expect((await read(made.id))?.timeZone).toBe("America/Denver");

  // Empty puts it back on the business's own, which is what the field's
  // placeholder promises.
  const cleared = await send(`/api/scheduling/schedules/${made.id}`, "PATCH", {
    timeZone: "",
  });
  expect(cleared.status).toBe(200);
  expect((await read(made.id))?.timeZone).toBeNull();
});

test("a timezone this runtime does not know is refused, not stored", async () => {
  const refused = await send("/api/scheduling/schedules", "POST", {
    name: "Nowhere",
    timeZone: "Amerika/Denver",
  });
  expect(refused.status).toBe(400);

  const made = await make({ name: "Real", timeZone: "Europe/Lisbon" });
  const patched = await send(`/api/scheduling/schedules/${made.id}`, "PATCH", {
    timeZone: "Middle/Earth",
  });
  expect(patched.status).toBe(400);
  // And the one it had is untouched: a refused change that half-applied is
  // worse than one that did not arrive.
  expect((await read(made.id))?.timeZone).toBe("Europe/Lisbon");
});

/**
 * A week left out is not an empty week.
 *
 * The hours route replaces the week as a whole, and a body without
 * `intervals` read as no hours at all: every day closed and a 200. An empty
 * list is still how a schedule closes every day.
 */
test("saving a schedule's hours without the week is refused", async () => {
  const made = await send("/api/scheduling/schedules", "POST", {
    name: "Weekdays",
    intervals: [{ weekday: 1, startsAt: "09:00", endsAt: "17:00" }],
  });
  const { id } = ((await made.json()) as { schedule: { id: string } }).schedule;
  const week = () =>
    db
      .select()
      .from(scheduleIntervals)
      .where(eq(scheduleIntervals.scheduleId, id));

  const res = await send(`/api/scheduling/schedules/${id}/hours`, "PUT", {});
  expect(res.status).toBe(400);
  expect(((await res.json()) as { error: string }).error).toContain(
    "intervals",
  );
  expect(await week()).toHaveLength(1);

  const closed = await send(`/api/scheduling/schedules/${id}/hours`, "PUT", {
    intervals: [],
  });
  expect(closed.status).toBe(200);
  expect(await week()).toHaveLength(0);
});

/**
 * The week and its exceptions have their own routes.
 *
 * The read answers with both beside the name, so a whole-object save sends
 * them back here, where they were answered 200 and left as they were.
 */
test("a schedule's week sent to its edit is refused by name", async () => {
  const schedule = await make({ name: "Edited" });
  for (const field of ["intervals", "overrides"]) {
    const res = await send(
      `/api/scheduling/schedules/${schedule.id}`,
      "PATCH",
      {
        name: "Renamed",
        [field]: [],
      },
    );
    expect([field, res.status]).toEqual([field, 400]);
    expect(((await res.json()) as { error: string }).error).toContain(field);
  }
  expect((await read(schedule.id))?.name).toBe("Edited");
});

/**
 * A refusal keeps nothing.
 *
 * Demoting the only default is refused, and it used to be asked after the
 * name had been written — so the 400 arrived with half the request kept.
 */
test("a refused demotion does not rename the schedule on its way out", async () => {
  const only = (
    await db.select().from(schedules).where(eq(schedules.organizationId, orgId))
  ).find((row) => row.isDefault);
  if (!only) throw new Error("expected a default schedule");
  const res = await send(`/api/scheduling/schedules/${only.id}`, "PATCH", {
    name: "Half saved",
    isDefault: false,
  });
  expect(res.status).toBe(400);
  expect((await read(only.id))?.name).toBe(only.name);
});
