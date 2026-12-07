import { expect, test } from "bun:test";
import { sessionStillLoading, stillDeciding } from "./App";

/**
 * The shell waits for the first answer and must never wait again.
 *
 * `isLoading` cannot express that. A query holding no data goes back to
 * `pending` the moment anything refetches it, clearing the error it had
 * already reported — so a second observer mounting is enough to turn
 * `isLoading` true again. The Profile screen reads the same `["profile"]`
 * query the shell waits on, and that was the whole loop: shell gives up,
 * draws itself, mounts Profile, Profile's observer refetches, the query
 * returns to pending, the shell goes back to `Loading…` and unmounts
 * Profile. Twice a second, for ever, on a bare page with no way out.
 */
test("nothing has come back yet, so wait", () => {
  expect(stillDeciding({ isLoading: true, isFetched: false })).toBe(true);
});

test("an answer arrived, so never wait again", () => {
  expect(stillDeciding({ isLoading: false, isFetched: true })).toBe(false);
});

/**
 * The case the bug lived in: it failed, something asked again, and the query
 * is back to pending. The shell has already been told; it must carry on and
 * let the screen report it.
 */
test("it failed once and is being asked again — carry on", () => {
  expect(stillDeciding({ isLoading: true, isFetched: true })).toBe(false);
});

/**
 * The session follows the same rule. A refetch while signed out is reported
 * as pending, and waiting on it unmounted the sign-in form at the moment it
 * asked for an authenticator code.
 */
test("the session's first answer is waited for", () => {
  expect(sessionStillLoading({ isPending: true, isRefetching: false })).toBe(
    true,
  );
});

test("a refetch while signed out is not waited for", () => {
  expect(sessionStillLoading({ isPending: true, isRefetching: true })).toBe(
    false,
  );
});
