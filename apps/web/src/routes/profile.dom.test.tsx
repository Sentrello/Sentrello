import { GlobalRegistrator } from "@happy-dom/global-registrator";

GlobalRegistrator.register({ url: "http://localhost/" });
(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

import { afterAll, afterEach, beforeEach, expect, mock, test } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { NavigationProvider } from "../lib/navigation";
import { type } from "../lib/typing";

/*
 * The session and the second factor, stood in for where the card reads
 * them. Both go through the auth client, which captured `fetch` when it was
 * first imported, so the stub below never answers them; and its methods are
 * made fresh on every read, so a spy on one never sticks. `mock.module`
 * replaces them for the rest of the run, not only this file, so anything
 * left unset here falls through to the real one.
 *
 * Copied out first: once the module is replaced, its namespace reads the
 * stand-in, and a fallback through it would call itself.
 */
const real = { ...(await import("../lib/auth")) };
type Answer = { data?: unknown; error?: { message?: string } | null };
/** Nobody signed in, settled: what a test sees unless it signs somebody in. */
const SIGNED_OUT = { data: null, isPending: false, refetch: () => {} };
let session: unknown = SIGNED_OUT;
let twoFactor: Record<string, (input: unknown) => Promise<Answer>> | null =
  null;
mock.module("../lib/auth", () => ({
  ...real,
  useSession: (() =>
    // biome-ignore lint/correctness/useHookAtTopLevel: which branch runs is fixed for a whole file, never between two renders of one tree.
    session ?? real.useSession()) as unknown as typeof real.useSession,
  authClient: new Proxy(real.authClient, {
    get: (target, key) =>
      key === "twoFactor" && twoFactor ? twoFactor : Reflect.get(target, key),
  }),
}));
const { ProfileScreen } = await import("./profile");

// After a beat: on a slow machine, work React scheduled before the last
// unmount still runs here, and it reads `window`.
afterAll(async () => {
  session = null;
  twoFactor = null;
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
/*
 * Whatever a test drew is taken down here as well as by its own `stop()`,
 * so a failed assertion cannot leave a mounted root behind for every later
 * file to trip over.
 */
const left: (() => void)[] = [];
afterEach(() => {
  for (const undo of left.splice(0)) undo();
  session = SIGNED_OUT;
  twoFactor = null;
  twoFactorRequired = false;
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
  let stopped = false;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    // Unmounted here, or React's scheduled work outlives the DOM that
    // afterAll removes and fails the run with "window is not defined".
    act(() => root.unmount());
    client.clear();
    node.remove();
  };
  left.push(stop);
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
  return { node, stop };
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

/** Signed in, with or without a second factor; `refetch` counts its calls. */
function signedIn(enabled: boolean) {
  const asked = { refetches: 0 };
  session = {
    data: { user: { id: "u1", twoFactorEnabled: enabled } },
    isPending: false,
    refetch: () => {
      asked.refetches++;
    },
  };
  return asked;
}

/** What the auth client is asked, and what each method answers. */
function factor(answers: Record<string, Answer>) {
  const sent: { method: string; input: unknown }[] = [];
  twoFactor = Object.fromEntries(
    ["enable", "verifyTotp", "disable"].map((method) => [
      method,
      async (input: unknown) => {
        sent.push({ method, input });
        return answers[method] ?? { data: null, error: null };
      },
    ]),
  );
  return sent;
}

const URI =
  "otpauth://totp/Sentrello:dana%40example.test?secret=JBSWY3DPEHPK3PXP&issuer=Sentrello";

test("a role that requires a second factor says so while it is off", async () => {
  twoFactorRequired = true;
  signedIn(false);
  const { node, stop } = await draw();
  await until(node, "Your role requires this.");
  expect(node.textContent).toContain("Your role requires this.");
  expect(node.textContent).toContain("Off.");
  expect(button(node, "Set up")?.disabled).toBe(true);
  type(box(node, "Your password"), "old-secret-1");
  expect(button(node, "Set up")?.disabled).toBe(false);
  stop();
});

/*
 * Required and on: it stays on. Turning it off was offered and worked, and
 * then every screen answered 403 until it was set up again.
 */
test("with a second factor required and on, it cannot be turned off here", async () => {
  twoFactorRequired = true;
  signedIn(true);
  const { node, stop } = await draw();
  await until(node, "On. Signing in asks for a code");
  // The moment before the requirement is known offers nothing to press.
  expect(button(node, "Turn off")).toBeFalsy();
  await until(node, "Your role requires it, so it stays on.");
  expect(node.textContent).not.toContain("Your role requires this.");
  expect(node.textContent).toContain("Your role requires it, so it stays on.");
  expect(button(node, "Turn off")).toBeFalsy();
  stop();
});

test("with a second factor on and not required, turning off needs the password", async () => {
  signedIn(true);
  const { node, stop } = await draw();
  await until(node, "On. Signing in asks for a code");
  // The button waits for the requirement to be known.
  await until(node, "Turn off");
  expect(button(node, "Turn off")?.disabled).toBe(true);
  type(box(node, "Your password"), "old-secret-1");
  expect(button(node, "Turn off")?.disabled).toBe(false);
  stop();
});

test("setting up shows the code to scan and type, then turns on only with a code", async () => {
  const asked = signedIn(false);
  const sent = factor({
    enable: {
      data: {
        method: "totp",
        totpURI: URI,
        backupCodes: ["aaaa-1111", "bbbb-2222"],
      },
      error: null,
    },
  });
  const { node, stop } = await draw();
  type(box(node, "Your password"), "old-secret-1");
  await press(node, "Set up");
  expect(sent[0]).toEqual({
    method: "enable",
    input: { password: "old-secret-1" },
  });
  const text = node.textContent ?? "";
  expect(text).toContain("Nothing changes until that code is accepted.");
  // The secret out of the URI, for an app on this same machine.
  expect(text).toContain("JBSWY3DPEHPK3PXP");
  expect(
    node.querySelector('[aria-label="Scan this with your authenticator app"]'),
  ).not.toBeNull();
  expect(text).toContain("aaaa-1111");
  expect(text).toContain("bbbb-2222");
  expect(button(node, "Turn on")?.disabled).toBe(true);

  type(box(node, "Code from the app"), " 123456 ");
  await press(node, "Turn on");
  expect(sent[1]).toEqual({ method: "verifyTotp", input: { code: "123456" } });
  expect(node.textContent).not.toContain("JBSWY3DPEHPK3PXP");
  // The backup codes stay: they are shown once and this is that once.
  expect(node.textContent).toContain("aaaa-1111");
  expect(asked.refetches).toBe(1);
  stop();
});

test("a refused password or code says why and leaves it off", async () => {
  signedIn(false);
  const sent = factor({
    enable: { data: null, error: { message: "Invalid password" } },
  });
  const { node, stop } = await draw();
  type(box(node, "Your password"), "wrong-one");
  await press(node, "Set up");
  expect(node.textContent).toContain("Invalid password");
  expect(node.textContent).toContain("Off.");
  // The password is not left sitting in the box after it was refused.
  expect(box(node, "Your password").value).toBe("");
  expect(sent).toHaveLength(1);

  // An answer for a code by email has nothing to scan, and says so.
  factor({ enable: { data: { method: "otp" }, error: null } });
  type(box(node, "Your password"), "old-secret-1");
  await press(node, "Set up");
  expect(node.textContent).toContain("That did not work");
  expect(node.textContent).not.toContain("Code from the app");

  // A wrong code keeps the code on screen to try again.
  const again = factor({
    enable: {
      data: { method: "totp", totpURI: URI, backupCodes: [] },
      error: null,
    },
    verifyTotp: { data: null, error: { message: "Invalid code" } },
  });
  type(box(node, "Your password"), "old-secret-1");
  await press(node, "Set up");
  type(box(node, "Code from the app"), "000000");
  await press(node, "Turn on");
  expect(again.map((s) => s.method)).toEqual(["enable", "verifyTotp"]);
  expect(node.textContent).toContain("Invalid code");
  expect(node.textContent).toContain("JBSWY3DPEHPK3PXP");
  stop();
});

test("turning off sends the password, and a refusal is shown", async () => {
  const asked = signedIn(true);
  const sent = factor({
    disable: { data: null, error: { message: "Invalid password" } },
  });
  const { node, stop } = await draw();
  await until(node, "Turn off");
  type(box(node, "Your password"), "wrong-one");
  await press(node, "Turn off");
  expect(sent[0]).toEqual({
    method: "disable",
    input: { password: "wrong-one" },
  });
  expect(node.textContent).toContain("Invalid password");
  expect(asked.refetches).toBe(0);

  factor({ disable: { data: { status: true }, error: null } });
  type(box(node, "Your password"), "old-secret-1");
  await press(node, "Turn off");
  expect(node.textContent).not.toContain("Invalid password");
  expect(asked.refetches).toBe(1);
  stop();
});
