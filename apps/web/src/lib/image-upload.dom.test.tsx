import { GlobalRegistrator } from "@happy-dom/global-registrator";

GlobalRegistrator.register({ url: "http://localhost/" });
(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { ImageUpload } from "./image-upload";

// After a beat: on a slow machine, work React scheduled before the last
// unmount still runs here, and it reads `window`.
afterAll(async () => {
  await new Promise((done) => setTimeout(done, 50));
  GlobalRegistrator.unregister();
});

/**
 * A contact's or company's picture: add it, change it, take it off.
 *
 * The server says why a picture was refused — too large, not an image — and
 * the screen threw that sentence as a plain Error, which the error note draws
 * as "Something went wrong. Try again." So somebody with a 9MB photo was told
 * to try again with the same photo.
 */
let answer: { status: number; body: unknown } = { status: 200, body: {} };
let calls: { url: string; method: string; body?: unknown }[] = [];

const realFetch = globalThis.fetch;
beforeEach(() => {
  calls = [];
  answer = { status: 200, body: {} };
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({
      url: String(input),
      method: init?.method ?? "GET",
      body: init?.body,
    });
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

function draw(hasImage: boolean) {
  const node = document.createElement("div");
  document.body.append(node);
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const root = createRoot(node);
  left.push(() => {
    act(() => root.unmount());
    client.clear();
    node.remove();
  });
  act(() =>
    root.render(
      <QueryClientProvider client={client}>
        <ImageUpload
          subject="contacts"
          id="c1"
          name="Marion Cole"
          hasImage={hasImage}
        />
      </QueryClientProvider>,
    ),
  );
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

/** Choosing a file, the way the hidden picker hands one over. */
async function pick(node: HTMLElement, file: File) {
  const input = node.querySelector<HTMLInputElement>('input[type="file"]');
  if (!input) throw new Error("no picker");
  const key = Object.keys(input).find((k) => k.startsWith("__reactProps$"));
  const props = (
    input as unknown as Record<string, { onChange: (e: unknown) => void }>
  )[key ?? ""];
  await act(async () =>
    props?.onChange({ target: { files: [file], value: "" } }),
  );
  await settle();
}

test("no picture offers to add one, and nothing to remove", () => {
  const { node, stop } = draw(false);
  expect(node.querySelector('[aria-label="Add a picture"]')).not.toBeNull();
  expect(node.querySelector('[aria-label="Remove the picture"]')).toBeNull();
  stop();
});

test("a chosen file is sent as the image, and the picture then shows", async () => {
  const { node, stop } = draw(false);
  await pick(node, new File(["x"], "me.png", { type: "image/png" }));
  const sent = calls.find((c) => c.method === "POST");
  expect(sent?.url).toBe("/api/crm/contacts/c1/image");
  expect((sent?.body as FormData | undefined)?.get("image")).toBeInstanceOf(
    File,
  );
  expect(
    node.querySelector('[aria-label="Change the picture"]'),
  ).not.toBeNull();
  expect(
    node.querySelector('[aria-label="Remove the picture"]'),
  ).not.toBeNull();
  stop();
});

test("a refused picture says the server's reason, not try again", async () => {
  answer = { status: 413, body: { error: "That picture is over 5MB." } };
  const { node, stop } = draw(false);
  await pick(node, new File(["x"], "big.png", { type: "image/png" }));
  expect(node.textContent).toContain("That picture is over 5MB.");
  expect(node.textContent).not.toContain("Something went wrong");
  stop();
});

test("removing the picture takes it off and offers to add one again", async () => {
  const { node, stop } = draw(true);
  await act(async () =>
    node
      .querySelector<HTMLButtonElement>('[aria-label="Remove the picture"]')
      ?.click(),
  );
  await settle();
  expect(calls).toContainEqual({
    url: "/api/crm/contacts/c1/image",
    method: "DELETE",
    body: undefined,
  });
  expect(node.querySelector('[aria-label="Add a picture"]')).not.toBeNull();
  stop();
});

test("a refused removal says why", async () => {
  answer = { status: 409, body: {} };
  const { node, stop } = draw(true);
  await act(async () =>
    node
      .querySelector<HTMLButtonElement>('[aria-label="Remove the picture"]')
      ?.click(),
  );
  await settle();
  expect(node.textContent).toContain("That picture could not be removed.");
  stop();
});
