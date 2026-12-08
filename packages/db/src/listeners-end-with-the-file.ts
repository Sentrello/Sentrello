/**
 * Preloaded by `bunfig.toml`: what a test file told to listen for record
 * changes stops listening when another file is running.
 *
 * Bun runs the whole suite in one process and `onRecordChanged` keeps its
 * listeners in one map, so a file that registered the automations module left
 * its dispatcher behind for the rest of the run. Every later file's record
 * events were then dispatched, and marked as handled, by modules that file
 * never loaded. The CRM's own suite asserts that nobody has looked at a new
 * event; it failed whenever a file that loads automations had run before it,
 * and Bun does not promise an order, so it failed in about half of all full
 * runs and never when it ran alone.
 *
 * Before each test rather than after each file, because a preloaded
 * `afterAll` runs once, when the whole run is over. `Bun.main` is the file
 * being run, at registration and here, which is how the listeners a file
 * added for itself (at module scope, or in its own `beforeAll`) are told
 * apart from the ones it inherited.
 */
import { beforeEach } from "bun:test";
import { clearRecordListeners } from "./record-events";

beforeEach(() => {
  clearRecordListeners({ registeredBy: Bun.main });
});
