/**
 * A module's screens, drawn the way an instance draws them.
 *
 * A module's browser code is built on its own and served as a script that
 * finds the host's kit on `window.__sentrello`, so nothing in either package
 * ever rendered one in a test: the module cannot import the host, and the
 * host's build may not compile the module. Here both are plain imports. The
 * host's own `installRuntime` puts the kit where the script looks, the
 * module's `index.tsx` registers its screens into it exactly as its bundle
 * does, and a test draws one by the id the menu would open.
 *
 * What the screens ask the server is answered from a table the test passes
 * in, by path. A path nobody answered gets a 404 and is remembered, so a
 * test can say which requests it expected rather than finding out from a
 * blank screen.
 *
 * The file that uses this registers happy-dom first, the way every DOM test
 * here does; this only draws.
 */
import { afterEach } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import {
  installRuntime,
  setModuleRecord,
} from "../../apps/web/src/lib/module-ui";
import { NavigationProvider } from "../../apps/web/src/lib/navigation";

export { installRuntime };

/*
 * Whatever a test drew is taken down after it as well as by its own `stop`,
 * so a failed assertion cannot leave a mounted root, an open act() or a
 * stubbed fetch behind for every later file. Registered here, while the
 * test file that imports this is loading, so it applies to that file.
 */
const left: (() => void)[] = [];
afterEach(() => {
  for (const undo of left.splice(0).reverse()) undo();
});

/** One request a screen made, so a test can read what a button sent. */
export interface Call {
  method: string;
  /** The path without its query string, which is what routes are keyed on. */
  path: string;
  url: string;
  body?: string;
}

/** An answer that is not a 200. */
export class Refusal {
  constructor(
    readonly status: number,
    readonly error: string,
  ) {}
}

/**
 * What a path answers: a body, or a function of the request that returns
 * one. Keys are a path (`/api/links`) for every method, or a method and a
 * path (`POST /api/links`) for one.
 */
export type Routes = Record<
  string,
  unknown | ((call: Call, url: URL) => unknown)
>;

/**
 * Answers every request from `routes` until `restore` is called.
 *
 * `calls` holds every request in order; `unserved` the ones nothing
 * answered, which got a 404.
 */
export function serve(routes: Routes) {
  const calls: Call[] = [];
  const unserved: string[] = [];
  const real = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), "http://localhost");
    const call: Call = {
      method: init?.method ?? "GET",
      path: url.pathname,
      url: `${url.pathname}${url.search}`,
      body: typeof init?.body === "string" ? init.body : undefined,
    };
    calls.push(call);
    const key = `${call.method} ${call.path}`;
    const route = key in routes ? routes[key] : routes[call.path];
    if (route === undefined) {
      unserved.push(key);
      return reply(404, { error: "Not found" });
    }
    const body =
      typeof route === "function"
        ? (route as (call: Call, url: URL) => unknown)(call, url)
        : route;
    if (body instanceof Refusal) {
      return reply(body.status, { error: body.error });
    }
    return reply(200, body ?? {});
  }) as typeof fetch;
  const restore = () => {
    globalThis.fetch = real;
  };
  left.push(restore);
  return { calls, unserved, restore };
}

function reply(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/** Long enough for a screen's queries to answer and draw. */
export async function settle(ms = 40) {
  await act(async () => {
    await new Promise((done) => setTimeout(done, ms));
  });
}

/**
 * Waits until `within` has stopped changing and is past any loading line,
 * up to four seconds.
 *
 * A fixed wait was enough on a laptop and not on the shared runner, which
 * is many times slower: there a screen's second query answered after the
 * assertions had read the first.
 */
export async function quiet(within: ParentNode = document.body) {
  let before = within.textContent;
  for (let i = 0; i < 100; i++) {
    await settle();
    const now = within.textContent;
    if (now === before && !now?.includes("Loading…")) return;
    before = now;
  }
}

/**
 * Draws a registered screen by its id, optionally opened on one record.
 *
 * Returns the node it drew into and `stop`, which must be called before the
 * test ends: an unmounted root's scheduled work outlives the DOM that the
 * file's `afterAll` removes, and fails the whole run with "window is not
 * defined".
 */
export async function draw(screenId: string, recordId?: string) {
  const runtime = installRuntime();
  const Screen = runtime.screens[screenId];
  if (!Screen) {
    throw new Error(
      `no screen called ${screenId}; registered: ${Object.keys(runtime.screens).join(", ")}`,
    );
  }
  setModuleRecord(recordId);
  // Where a screen's primary action is drawn, by the shell everywhere else.
  const actions = document.createElement("div");
  actions.id = "page-actions";
  const node = document.createElement("div");
  document.body.append(actions, node);
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const root = createRoot(node);
  let stopped = false;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    act(() => root.unmount());
    client.clear();
    node.remove();
    actions.remove();
  };
  left.push(stop);
  await act(async () => {
    root.render(
      <QueryClientProvider client={client}>
        <NavigationProvider
          initial={{ moduleId: screenId, recordId, title: screenId }}
        >
          <Screen />
        </NavigationProvider>
      </QueryClientProvider>,
    );
  });
  await quiet(document.body);
  return {
    node,
    /** The screen and its primary action, as one piece of text. */
    text: () => `${actions.textContent ?? ""} ${node.textContent ?? ""}`,
    stop,
  };
}

/** The button whose words are exactly `label`, wherever it was drawn. */
export function button(label: string, within: ParentNode = document.body) {
  return [...within.querySelectorAll("button")].find(
    (b) => b.textContent?.trim() === label,
  );
}

/** Presses a button and waits for what it sent to come back. */
export async function press(label: string, within: ParentNode = document.body) {
  const found = button(label, within);
  if (!found) throw new Error(`no button saying ${label}`);
  await act(async () => found.click());
  await quiet();
}

/**
 * The box under a field's label, by the label's words.
 *
 * Type into it with `type()` from the host's `lib/typing`: React's
 * `onChange` does not fire for a text box under happy-dom any other way.
 */
export function field<T extends Element = HTMLInputElement>(
  label: string,
  within: ParentNode = document.body,
): T {
  for (const holder of within.querySelectorAll("label")) {
    if (holder.querySelector("span")?.textContent?.trim() !== label) continue;
    const box = holder.querySelector("input, select, textarea");
    if (box) return box as unknown as T;
  }
  throw new Error(`no field labelled ${label}`);
}

/** Chooses an option in a select, which happy-dom does let React hear. */
export function choose(select: HTMLSelectElement, value: string) {
  act(() => {
    select.value = value;
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
}
