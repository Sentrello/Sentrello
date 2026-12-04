import { expect, test } from "bun:test";
import { blocking } from "./index";

/**
 * Seats: a class with twelve places.
 *
 * The rule is narrow and the two halves of it pull opposite ways. Within the
 * service, eleven people who have booked the ten o'clock class are not in the
 * twelfth's way. Outside it, that hour is as occupied as any other — the
 * business cannot also do a survey in it — and a capacity rule that leaked
 * across the diary would sell the same hour twice.
 */

const at = (hhmm: string) => new Date(`2026-09-01T${hhmm}:00Z`);
const booking = (serviceId: string, time: string) => ({
  serviceId,
  startsAt: at(time),
});

test("a service with one seat is blocked by every one of its bookings", () => {
  const service = { id: "haircut", seats: 1 };
  const booked = [booking("haircut", "10:00"), booking("haircut", "11:00")];
  expect(blocking(service, booked)).toHaveLength(2);
});

test("a service with no seats set behaves exactly as it always did", () => {
  // Every service that existed before the column. Undefined, not zero.
  const service = { id: "haircut" };
  const booked = [booking("haircut", "10:00")];
  expect(blocking(service, booked)).toHaveLength(1);
});

test("a class stays open until its last place goes", () => {
  const service = { id: "yoga", seats: 3 };

  // Two of three taken: the ten o'clock is still offered.
  const twoTaken = [booking("yoga", "10:00"), booking("yoga", "10:00")];
  expect(blocking(service, twoTaken)).toHaveLength(0);

  // The third fills it, and now it blocks.
  const full = [...twoTaken, booking("yoga", "10:00")];
  expect(blocking(service, full)).toHaveLength(3);
});

test("filling one class does not close another at a different hour", () => {
  const service = { id: "yoga", seats: 2 };
  const booked = [
    booking("yoga", "10:00"),
    booking("yoga", "10:00"),
    booking("yoga", "11:00"),
  ];
  // Only the ten o'clock is in the way; eleven has a place left.
  const out = blocking(service, booked);
  expect(out).toHaveLength(2);
  expect(out.every((b) => b.startsAt.getTime() === at("10:00").getTime())).toBe(
    true,
  );
});

/**
 * The one that would be expensive to get wrong.
 *
 * A class of twelve is still one hour the business is busy. If capacity leaked
 * across the diary, the survey at ten would be offered to a customer while
 * eleven people were already in the room.
 */
test("a class with places left still blocks every other service", () => {
  const survey = { id: "survey", seats: 1 };
  const booked = [booking("yoga", "10:00"), booking("yoga", "10:00")];
  expect(blocking(survey, booked)).toHaveLength(2);
});

test("a booking for something else is never freed by this service's capacity", () => {
  const service = { id: "yoga", seats: 10 };
  const booked = [booking("survey", "10:00"), booking("yoga", "10:00")];
  const out = blocking(service, booked);
  // The survey still blocks; the yoga does not, because there is room.
  expect(out).toHaveLength(1);
  expect(out[0]?.serviceId).toBe("survey");
});
