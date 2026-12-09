import { GlobalRegistrator } from "@happy-dom/global-registrator";

GlobalRegistrator.register({ url: "http://localhost/" });
(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { NavigationProvider } from "../lib/navigation";
import { type } from "../lib/typing";
import { Journal, Money } from "./accounting";

afterAll(() => GlobalRegistrator.unregister());

/**
 * The books read what was typed, or post nothing.
 *
 * A journal line and an expense were read as a float, which keeps whatever
 * comes before the first character it does not like. A debit of "1,50" went
 * in as one dollar, "1,234.56" as one dollar, and a line of "12abc" as
 * twelve. The entry still balanced, because the other side was misread the
 * same way, so nothing refused it. Every box is read strictly now: the
 * figure that was typed, or the reason under the box and a shut button.
 */
const accounts = [
  { id: "cash", code: "1000", name: "Cash", type: "asset", isBank: true },
  { id: "fuel", code: "6100", name: "Fuel", type: "expense" },
];
const answers: Record<string, unknown> = {
  "/api/journal": { lines: [], mayPost: true, total: 0 },
  "/api/accounts": { accounts },
  "/api/transactions": {
    transactions: [],
    total: 0,
    totals: { inCents: 0, outCents: 0, netCents: 0 },
  },
};

let sent: { url: string; body: Record<string, unknown> }[] = [];
const realFetch = globalThis.fetch;
const roots: Root[] = [];
beforeEach(() => {
  sent = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input).split("?")[0] ?? "";
    if (init?.method === "POST") {
      sent.push({ url, body: JSON.parse(String(init.body)) });
    }
    return new Response(JSON.stringify(answers[url] ?? {}), {
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
});
afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  document.body.innerHTML = "";
  globalThis.fetch = realFetch;
});

async function settle() {
  await act(async () => {
    await new Promise((done) => setTimeout(done, 50));
  });
}

async function mount(node: React.ReactNode): Promise<HTMLElement> {
  // The shell's slot for a page's own buttons, which is where "New entry"
  // is drawn. Inside the host, so one search finds every button.
  const host = document.createElement("div");
  host.innerHTML = '<div id="page-actions"></div><div id="app"></div>';
  document.body.append(host);
  const root = createRoot(host.querySelector("#app") as HTMLElement);
  roots.push(root);
  await act(async () => {
    root.render(
      <QueryClientProvider
        client={
          new QueryClient({ defaultOptions: { queries: { retry: false } } })
        }
      >
        <NavigationProvider
          initial={{ moduleId: "accounting", title: "Journal" }}
        >
          {node}
        </NavigationProvider>
      </QueryClientProvider>,
    );
  });
  await settle();
  return host;
}

function button(host: HTMLElement, label: string): HTMLButtonElement {
  const found = [...host.querySelectorAll("button")].find(
    (b) => b.textContent === label,
  );
  if (!found) throw new Error(`no button reads "${label}"`);
  return found;
}

function click(el: Element) {
  act(() => {
    el.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
}

function labelled<T extends Element>(host: HTMLElement, label: string): T {
  const found = host.querySelector<T>(`[aria-label="${label}"]`);
  if (!found) throw new Error(`nothing is labelled "${label}"`);
  return found;
}

function choose(el: HTMLSelectElement, value: string) {
  act(() => {
    el.value = value;
    el.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

/** The box a `Field` labels: the screen's own boxes carry no other name. */
function field(host: HTMLElement, label: string): HTMLInputElement {
  const found = [...host.querySelectorAll("label")].find((l) =>
    l.textContent?.startsWith(label),
  );
  const box = found?.querySelector("input");
  if (!box) throw new Error(`no box is labelled "${label}"`);
  return box;
}

test("a journal line of 1,50 posts one fifty, and 12abc posts nothing", async () => {
  const host = await mount(<Journal />);
  click(button(host, "New entry"));
  await settle();

  type(field(host, "What this entry is for"), "Fuel, in cash");
  choose(labelled(host, "Account for line 1"), "fuel");
  choose(labelled(host, "Account for line 2"), "cash");
  const debit = () => labelled<HTMLInputElement>(host, "Debit for line 1");
  const credit = () => labelled<HTMLInputElement>(host, "Credit for line 2");

  // Misread alike on both sides, this balanced at twelve dollars and posted.
  type(debit(), "12abc");
  type(credit(), "12abc");
  await settle();
  expect(button(host, "Post entry").disabled).toBe(true);
  expect(debit().getAttribute("aria-invalid")).toBe("true");
  expect(host.querySelector("[data-unread]")?.textContent).toContain(
    "An amount is figures only",
  );

  // Each side is its own column, so neither takes a minus. "-5" on both
  // balanced, left the button open, and was refused after the press as a
  // line with no amount on it.
  type(debit(), "-5");
  type(credit(), "-5");
  await settle();
  expect(button(host, "Post entry").disabled).toBe(true);
  expect(host.querySelector("[data-unread]")?.textContent).toBe(
    "An amount cannot be less than nought here.",
  );

  type(debit(), "1,50");
  type(credit(), "1,50");
  await settle();
  expect(host.querySelector("[data-unread]")).toBeNull();
  expect(host.textContent).toContain("Balanced at $1.50");
  click(button(host, "Post entry"));
  await settle();
  expect(sent).toHaveLength(1);
  expect(sent[0]?.body.lines).toEqual([
    { accountId: "fuel", debitCents: 150 },
    { accountId: "cash", creditCents: 150 },
  ]);
});

test("a grouped journal amount is read whole", async () => {
  const host = await mount(<Journal />);
  click(button(host, "New entry"));
  await settle();
  type(field(host, "What this entry is for"), "Van");
  choose(labelled(host, "Account for line 1"), "fuel");
  choose(labelled(host, "Account for line 2"), "cash");
  type(labelled<HTMLInputElement>(host, "Debit for line 1"), "1,234.56");
  type(labelled<HTMLInputElement>(host, "Credit for line 2"), "1234.56");
  await settle();
  click(button(host, "Post entry"));
  await settle();
  expect(sent[0]?.body.lines).toEqual([
    { accountId: "fuel", debitCents: 123_456 },
    { accountId: "cash", creditCents: 123_456 },
  ]);
});

test("an expense of 1,50 is recorded as one fifty, and 5 dollars is not recorded", async () => {
  const host = await mount(<Money />);
  const amount = () => field(host, "Amount");

  type(amount(), "5 dollars");
  await settle();
  expect(button(host, "Record").disabled).toBe(true);
  expect(host.querySelector("[data-unread]")?.textContent).toContain(
    "Write it like 1,234.50.",
  );
  // A text box with the decimal keyboard: a number box hands back nothing
  // for "1,50" in one browser and 1.5 in the next.
  expect(amount().type).toBe("text");
  expect(amount().inputMode).toBe("decimal");

  type(amount(), "-5");
  await settle();
  expect(button(host, "Record").disabled).toBe(true);
  expect(host.querySelector("[data-unread]")?.textContent).toBe(
    "An amount cannot be less than nought here.",
  );

  type(amount(), "1,50");
  await settle();
  click(button(host, "Record"));
  await settle();
  expect(sent).toHaveLength(1);
  expect(sent[0]?.url).toBe("/api/transactions");
  expect(sent[0]?.body.amountCents).toBe(150);
});
