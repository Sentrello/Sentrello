import { GlobalRegistrator } from "@happy-dom/global-registrator";

GlobalRegistrator.register({ url: "http://localhost/accept-invitation" });
(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { type } from "../lib/typing";
import { AcceptInvitation } from "./accept-invitation";

// After a beat: on a slow machine, work React scheduled before the last
// unmount still runs here, and it reads `window`.
afterAll(async () => {
  await new Promise((done) => setTimeout(done, 50));
  GlobalRegistrator.unregister();
});

/**
 * The page an invitation link opens.
 *
 * Three people arrive here: somebody new, who chooses a name and a password;
 * somebody who already has an account, who only gives the password; and a
 * link that no longer works, which has to say so rather than draw a form.
 */
let invitation: { status: number; body: unknown } = { status: 200, body: {} };
let accepted: { status: number; body: unknown } = { status: 200, body: {} };
let calls: { url: string; method: string; body?: string }[] = [];

const realFetch = globalThis.fetch;
beforeEach(() => {
  calls = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    calls.push({ url, method, body: init?.body as string | undefined });
    const answer = url.endsWith("/accept")
      ? accepted
      : url.startsWith("/api/invitations/")
        ? invitation
        : { status: 200, body: {} };
    return new Response(JSON.stringify(answer.body), {
      status: answer.status,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
});
/*
 * Whatever a test drew is taken down here as well as by its own `stop()`,
 * so a failed assertion cannot leave a mounted root behind for every
 * later file to trip over.
 */
const left: (() => void)[] = [];
afterEach(() => {
  for (const undo of left.splice(0)) undo();
  globalThis.fetch = realFetch;
});

async function settle() {
  await act(async () => {
    await new Promise((done) => setTimeout(done, 30));
  });
}

async function draw(search: string) {
  window.history.replaceState({}, "", `/accept-invitation${search}`);
  const node = document.createElement("div");
  document.body.append(node);
  const root = createRoot(node);
  left.push(() => {
    act(() => root.unmount());
    node.remove();
  });
  await act(async () => root.render(<AcceptInvitation />));
  await settle();
  // And on until the screen is past its loading line: the shared runner is
  // many times slower than a laptop, and a fixed wait alone was not enough.
  for (let i = 0; i < 100 && node.textContent?.includes("Loading…"); i++) {
    await settle();
  }
  return {
    node,
    stop: () => {
      // Unmounted here, or React's scheduled work outlives the DOM that
      // afterAll removes and fails the run with "window is not defined".
      act(() => root.unmount());
      node.remove();
    },
  };
}

async function submit(node: HTMLElement) {
  await act(async () => {
    node
      .querySelector("form")
      ?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
  await settle();
}

const fresh = {
  email: "dana@example.test",
  role: "staff",
  organization: "Harbour Bakery",
  userExists: false,
  signedInAsInvitee: false,
};

test("a link with no token says so and asks nothing of the server", async () => {
  const { node, stop } = await draw("");
  expect(node.textContent).toContain("This link no longer works");
  expect(node.textContent).toContain("missing its token");
  expect(calls.filter((c) => c.url.startsWith("/api/invitations"))).toEqual([]);
  stop();
});

test("an invitation the server no longer has says the server's reason", async () => {
  invitation = {
    status: 410,
    body: { message: "This invitation was withdrawn on 3 December." },
  };
  const { node, stop } = await draw("?token=abc");
  expect(node.textContent).toContain("withdrawn on 3 December");
  expect(node.querySelector("form")).toBeNull();
  stop();
});

test("somebody new chooses a name and a password, and both are sent", async () => {
  invitation = { status: 200, body: fresh };
  accepted = { status: 400, body: { message: "That password is too common." } };
  const { node, stop } = await draw("?token=a%2Fb");
  expect(node.textContent).toContain("Join Harbour Bakery");
  expect(node.textContent).toContain("dana@example.test");
  expect(node.textContent).toContain("Choose a password");

  const [name, password] = [
    ...node.querySelectorAll<HTMLInputElement>("input"),
  ];
  if (!name || !password) throw new Error("no name and password boxes");
  type(name, "Dana Reyes");
  type(password, "correct horse battery");
  await submit(node);

  const sent = calls.find((c) => c.method === "POST");
  // The token is sent as the link carried it, encoded once.
  expect(sent?.url).toBe("/api/invitations/a%2Fb/accept");
  expect(JSON.parse(sent?.body ?? "{}")).toEqual({
    name: "Dana Reyes",
    password: "correct horse battery",
  });
  // The refusal is shown in the server's words, and the form stays.
  expect(node.textContent).toContain("That password is too common.");
  expect(node.querySelector("form")).not.toBeNull();
  stop();
});

test("somebody with an account here is only asked for their password", async () => {
  invitation = { status: 200, body: { ...fresh, userExists: true } };
  const { node, stop } = await draw("?token=abc");
  expect(node.textContent).toContain("Your password");
  expect(node.textContent).not.toContain("Your name");
  expect(node.querySelectorAll("input")).toHaveLength(1);
  stop();
});

test("somebody already signed in as the invitee sends nothing but the press", async () => {
  invitation = { status: 200, body: { ...fresh, signedInAsInvitee: true } };
  accepted = { status: 409, body: { error: "Already a member." } };
  const { node, stop } = await draw("?token=abc");
  expect(node.querySelectorAll("input")).toHaveLength(0);
  await submit(node);
  const sent = calls.find((c) => c.method === "POST");
  expect(JSON.parse(sent?.body ?? "null")).toEqual({});
  expect(node.textContent).toContain("Already a member.");
  stop();
});
