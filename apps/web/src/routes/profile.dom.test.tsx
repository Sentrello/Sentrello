import { GlobalRegistrator } from "@happy-dom/global-registrator";

GlobalRegistrator.register({ url: "http://localhost/" });
(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

import { afterAll, afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import * as auth from "../lib/auth";
import { NavigationProvider } from "../lib/navigation";
import { type } from "../lib/typing";
import { ProfileScreen } from "./profile";

// After a beat: on a slow machine, work React scheduled before the last
// unmount still runs here, and it reads `window`.
afterAll(async () => {
  await new Promise((done) => setTimeout(done, 50));
  GlobalRegistrator.unregister();
});

/**
 * Your own profile: name and preferences, the sign-in email, the password,
 * a second factor, and where you are signed in.
 *
 * Every card here either sends something on your behalf or shows you
 * something about your own account, so each test reads back one of those.
 */
const profile = {
  user: { name: "Dana Reyes", email: "dana@example.test" },
  preferences: {
    timezone: "",
    dateFormat: "MDY",
    currency: "",
    landingPage: "dashboard",
    workingHours: { start: "09:00", end: "17:00", days: [1, 2, 3, 4, 5] },
  },
  sessions: [
    {
      id: "s1",
      current: true,
      signedInAt: "2026-11-01T09:00:00.000Z",
      lastSeenAt: "2026-12-01T09:00:00.000Z",
      ipAddress: "203.0.113.4",
      userAgent:
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15",
    },
    {
      id: "s2",
      current: false,
      signedInAt: "2026-11-02T09:00:00.000Z",
      lastSeenAt: "2026-11-20T09:00:00.000Z",
      ipAddress: null,
      userAgent:
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36",
    },
  ],
};

let twoFactorRequired = false;
let calls: { path: string; method: string; body?: string }[] = [];

const realFetch = globalThis.fetch;
beforeEach(() => {
  calls = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input).split("?")[0] ?? "";
    const method = init?.method ?? "GET";
    const body = init?.body as string | undefined;
    calls.push({ path, method, body });
    let answer: unknown = {};
    if (path === "/api/profile") answer = profile;
    else if (path === "/api/users/me/security")
      answer = {
        roles: ["staff"],
        twoFactorEnabled: false,
        twoFactorRequired,
        minPasswordLength: 12,
      };
    else if (path === "/api/profile/email")
      answer = { requested: true, message: "Check the new address." };
    return new Response(JSON.stringify(answer), {
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = realFetch;
});

async function settle(ms = 30) {
  await act(async () => {
    await new Promise((done) => setTimeout(done, ms));
  });
}

/**
 * Until the screen has drawn past its loading line, or two seconds.
 *
 * A fixed wait was enough here and not on the shared runner, which is many
 * times slower: there the assertions ran against "Loading…".
 */
async function drawn(node: HTMLElement) {
  for (let i = 0; i < 100; i++) {
    const text = node.textContent ?? "";
    if (text && !text.includes("Loading…")) return;
    await settle(20);
  }
}

/** Until `text` is on the screen, or two seconds: it arrives on its own query. */
async function until(node: HTMLElement, text: string) {
  for (let i = 0; i < 100 && !node.textContent?.includes(text); i++) {
    await settle(20);
  }
}

async function draw() {
  const node = document.createElement("div");
  document.body.append(node);
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const root = createRoot(node);
  await act(async () => {
    root.render(
      <QueryClientProvider client={client}>
        <NavigationProvider initial={{ moduleId: "profile", title: "Profile" }}>
          <ProfileScreen />
        </NavigationProvider>
      </QueryClientProvider>,
    );
  });
  await drawn(node);
  return {
    node,
    stop: () => {
      // Unmounted here, or React's scheduled work outlives the DOM that
      // afterAll removes and fails the run with "window is not defined".
      act(() => root.unmount());
      client.clear();
      node.remove();
    },
  };
}

function button(node: ParentNode, label: string) {
  return [...node.querySelectorAll("button")].find(
    (b) => b.textContent?.trim() === label,
  );
}

async function press(node: ParentNode, label: string) {
  const b = button(node, label);
  if (!b) throw new Error(`no button ${label}`);
  await act(async () => b.click());
  await settle(60);
}

/** A text box by the label of the field around it. */
function box(node: ParentNode, label: string): HTMLInputElement {
  const found = [...node.querySelectorAll("label")].find((l) =>
    l.textContent?.startsWith(label),
  );
  const input =
    found?.querySelector("input") ??
    (found?.htmlFor
      ? node.querySelector<HTMLInputElement>(`#${CSS.escape(found.htmlFor)}`)
      : null);
  if (!input) throw new Error(`no box labelled ${label}`);
  return input as HTMLInputElement;
}

test("saving sends the name and every preference, days in order", async () => {
  const { node, stop } = await draw();
  type(box(node, "Name"), "Dana R. Reyes");
  type(box(node, "Currency"), "gbp");
  // Saturday on, Monday off.
  const days = [
    ...node.querySelectorAll<HTMLInputElement>('input[type="checkbox"]'),
  ];
  act(() => days[6]?.click());
  act(() => days[1]?.click());
  await press(node, "Save");

  const sent = calls.find(
    (c) => c.path === "/api/profile" && c.method === "PATCH",
  );
  const body = JSON.parse(sent?.body ?? "{}");
  expect(body.name).toBe("Dana R. Reyes");
  expect(body.preferences.currency).toBe("GBP");
  expect(body.preferences.workingHours.days).toEqual([2, 3, 4, 5, 6]);
  stop();
});

test("each session names its device, and only the others can be signed out", async () => {
  const { node, stop } = await draw();
  const text = node.textContent ?? "";
  expect(text).toContain("Safari on macOS");
  expect(text).toContain("this device");
  expect(text).toContain("203.0.113.4 · last used");
  expect(text).toContain("Chrome on Windows");
  const outs = [...node.querySelectorAll("button")].filter(
    (b) => b.textContent === "Sign this one out",
  );
  expect(outs).toHaveLength(1);
  await act(async () => outs[0]?.click());
  await settle();
  expect(calls).toContainEqual({
    path: "/api/profile/sessions/s2",
    method: "DELETE",
    body: undefined,
  });
  stop();
});

test("changing the email and the password send what was typed", async () => {
  const { node, stop } = await draw();
  expect(node.textContent).toContain("You sign in with dana@example.test.");
  expect(button(node, "Change email")?.disabled).toBe(true);
  type(box(node, "New email"), "dana@new.example.test");
  await press(node, "Change email");
  expect(
    JSON.parse(
      calls.find((c) => c.path === "/api/profile/email")?.body ?? "{}",
    ),
  ).toEqual({ newEmail: "dana@new.example.test" });
  expect(node.textContent).toContain("Check the new address.");

  type(box(node, "Current password"), "old-secret-1");
  type(box(node, "New password"), "new-secret-22");
  await press(node, "Change password");
  expect(
    JSON.parse(
      calls.find((c) => c.path === "/api/profile/password")?.body ?? "{}",
    ),
  ).toEqual({ currentPassword: "old-secret-1", newPassword: "new-secret-22" });
  expect(node.textContent).toContain(
    "Changed. Your other devices stay signed in.",
  );
  stop();
});

/*
 * The second factor goes through the auth client, which captured `fetch` once
 * when it was first imported, so the stub above cannot answer it. What this
 * card decides on its own — whether it is on, whether the role requires it,
 * and that a refusal leaves it off — is read here; the session is the one
 * thing replaced, and only for the test that needs it.
 */
function signedIn(enabled: boolean) {
  return spyOn(auth, "useSession").mockImplementation((() => ({
    data: { user: { id: "u1", twoFactorEnabled: enabled } },
    refetch: () => {},
  })) as unknown as typeof auth.useSession);
}

test("a role that requires a second factor says so while it is off", async () => {
  twoFactorRequired = true;
  const session = signedIn(false);
  const { node, stop } = await draw();
  await until(node, "Your role requires this.");
  expect(node.textContent).toContain("Your role requires this.");
  expect(node.textContent).toContain("Off.");
  expect(button(node, "Set up")?.disabled).toBe(true);
  type(box(node, "Your password"), "old-secret-1");
  expect(button(node, "Set up")?.disabled).toBe(false);
  // Not pressed: the auth client keeps the fetch it had when it was first
  // imported, so a press here goes to a real address and waits on whatever
  // is or is not listening there.
  stop();
  session.mockRestore();
});

test("with a second factor on, the requirement is met and turning off needs the password", async () => {
  twoFactorRequired = true;
  const session = signedIn(true);
  const { node, stop } = await draw();
  await until(node, "On. Signing in asks for a code");
  expect(node.textContent).toContain("On. Signing in asks for a code");
  expect(node.textContent).not.toContain("Your role requires this.");
  expect(button(node, "Turn off")?.disabled).toBe(true);
  type(box(node, "Your password"), "old-secret-1");
  expect(button(node, "Turn off")?.disabled).toBe(false);
  stop();
  session.mockRestore();
});
