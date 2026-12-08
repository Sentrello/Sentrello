import { GlobalRegistrator } from "@happy-dom/global-registrator";

GlobalRegistrator.register({ url: "http://localhost/" });
(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { NavigationProvider } from "../lib/navigation";
import { type } from "../lib/typing";
import { setFormats } from "../lib/ui";
import { VatFiling } from "./vat-filing";

// After a beat: on a slow machine, work React scheduled before the last
// unmount still runs here, and it reads `window`.
afterAll(async () => {
  await new Promise((done) => setTimeout(done, 50));
  GlobalRegistrator.unregister();
});

/**
 * Filing a UK VAT return, from the scheme to the receipt.
 *
 * This is a legal declaration, so what matters is what the screen shows
 * before somebody files — the rounded figures HMRC will receive — and that
 * nothing goes until the declaration box is ticked.
 */
let status: Record<string, unknown> = {};
let obligations: unknown[] = [];
let calls: { url: string; method: string; body?: string }[] = [];

const scheme = {
  scheme: "standard",
  flatRatePpm: null,
  basis: "accrual",
  reference: {
    checked: "2026-04-01T00:00:00.000Z",
    source: "VAT Notice 733",
    flatRate: {
      joinUnderCents: 15_000_000,
      leaveOverCents: 23_000_000,
      limitedCostRatePpm: 165_000,
    },
    cash: { joinUnderCents: 135_000_000, leaveOverCents: 160_000_000 },
  },
};

let currency = "GBP";
const figures = {
  // As the books hold them, in pence; below, in the units HMRC takes.
  boxes: { vatDueSales: 246_913, totalValueSalesExVAT: 1_234_567 },
  asSubmitted: { vatDueSales: 2469.13, totalValueSalesExVAT: 12345 },
  notCovered: ["Imports under postponed accounting are not included."],
};

const realFetch = globalThis.fetch;
const realOpen = window.open;
beforeEach(() => {
  calls = [];
  currency = "GBP";
  window.open = (() => null) as typeof window.open;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    calls.push({ url, method, body: init?.body as string | undefined });
    const path = url.split("?")[0] ?? "";
    let body: unknown = {};
    if (path === "/api/accounting/mtd" && method === "GET") body = status;
    else if (path === "/api/accounting/vat-scheme") body = scheme;
    else if (path === "/api/accounting/vat-return")
      body = { ...figures, currency };
    else if (path === "/api/accounting/mtd/authorise")
      body = { url: "https://example.test/authorise" };
    else if (path === "/api/accounting/mtd/obligations") body = { obligations };
    else if (path === "/api/accounting/mtd/submit")
      body = {
        receipt: {
          formBundleNumber: "123456789012",
          processingDate: "2026-12-01T10:00:00.000Z",
        },
      };
    return new Response(JSON.stringify(body), {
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
  window.open = realOpen;
});

async function settle() {
  await act(async () => {
    await new Promise((done) => setTimeout(done, 30));
  });
}

async function draw() {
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
  await act(async () => {
    root.render(
      <QueryClientProvider client={client}>
        <NavigationProvider initial={{ moduleId: "accounting", title: "VAT" }}>
          <VatFiling />
        </NavigationProvider>
      </QueryClientProvider>,
    );
  });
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
  await settle();
}

test("without HMRC registration it shows the return to copy by hand", async () => {
  status = { available: false };
  const { node, stop } = await draw();
  const text = node.textContent ?? "";
  expect(text).toContain("cannot file the return for you");
  expect(text).toContain("VAT due on sales");
  expect(text).toContain("£2,469.13");
  // Box 6 as HMRC takes it: whole pounds, rounded down.
  expect(text).toContain("£12,345.00");
  expect(text).toContain("postponed accounting");
  expect(
    calls.some((c) => c.url.startsWith("/api/accounting/vat-return?from=")),
  ).toBe(true);
  stop();
});

/**
 * The boxes are the books' figures, in the books' currency.
 *
 * Nothing converts them, so a business that keeps its books in euros and is
 * registered for UK VAT was shown its euros with a £ in front, on both the
 * table it copies from and the one it attests to.
 */
test("books kept in euros show the return in euros, on both tables", async () => {
  currency = "EUR";
  status = { available: false };
  const byHand = await draw();
  // Exact: whole pounds rounded down is HMRC's rule for pounds, and these
  // are euros still to be converted.
  expect(byHand.node.textContent).toContain("€12,345.67");
  expect(byHand.node.textContent).not.toContain("12,345.00");
  // And nothing says "whole pounds" of figures that are not pounds.
  expect(byHand.node.textContent).not.toContain("are whole pounds");
  expect(byHand.node.textContent).toContain("These figures are in EUR");
  byHand.stop();

  status = {
    available: true,
    connected: true,
    sandbox: true,
    vrn: "123456789",
  };
  obligations = [
    {
      periodKey: "26A1",
      start: "2026-07-01",
      end: "2026-09-30",
      due: "2026-11-07",
      status: "O",
    },
  ];
  const filing = await draw();
  await press(filing.node, "What is due?");
  await press(filing.node, "Prepare it");
  expect(filing.node.textContent).toContain("€2,469.13");
  expect(filing.node.textContent).not.toContain("£2,469.13");
  expect(filing.node.textContent).toContain("€12,345.67");
  expect(filing.node.textContent).not.toContain("12,345.00");

  // Euros cannot go to HMRC as pounds: the button is off, with the reason,
  // and stays off once the declaration is ticked.
  expect(filing.node.textContent).not.toContain("are whole pounds");
  expect(filing.node.textContent).toContain(
    "HMRC takes it in pounds, and your books are kept in EUR",
  );
  const box = filing.node.querySelector<HTMLInputElement>(
    'input[type="checkbox"]',
  );
  act(() => box?.click());
  const file = button(filing.node, "File this return");
  expect(file?.disabled).toBe(true);
  expect(file?.title).toContain("your books are kept in EUR");
  expect(calls.some((c) => c.url === "/api/accounting/mtd/submit")).toBe(false);
  filing.stop();
});

/**
 * The return is there before the connection is.
 *
 * With HMRC's application credentials set and nobody signed in yet, the
 * screen was the scheme and "Your HMRC connection": no boxes anywhere.
 */
test("not connected yet, the return is still there to copy by hand", async () => {
  status = { available: true, connected: false, sandbox: false };
  const { node, stop } = await draw();
  const text = node.textContent ?? "";
  expect(text).toContain("Sign in at HMRC");
  expect(text).toContain("Until this instance is connected to HMRC");
  expect(text).toContain("VAT due on sales");
  expect(text).toContain("£2,469.13");
  expect(text).toContain("£12,345.00");
  stop();
});

/** Books in euros are never filed from here, so theirs is always to copy. */
test("books not in pounds keep the copy-by-hand return once connected", async () => {
  currency = "EUR";
  setFormats({ businessCurrency: "EUR" });
  status = { available: true, connected: true, sandbox: false, vrn: "1" };
  const { node, stop } = await draw();
  const text = node.textContent ?? "";
  setFormats({ businessCurrency: "" });
  expect(text).toContain("Your books are kept in EUR");
  expect(text).toContain("€12,345.67");
  stop();

  // In pounds and connected, the return comes from what HMRC says is due.
  currency = "GBP";
  const sterling = await draw();
  expect(sterling.node.textContent).not.toContain("Your VAT return");
  sterling.stop();
});

test("connecting sends the code and the VAT number, trimmed", async () => {
  status = { available: true, connected: false, sandbox: true, vrn: null };
  const { node, stop } = await draw();
  expect(node.textContent).toContain("Test mode");
  expect(node.textContent).toContain("Eligibility, per VAT Notice 733");
  expect(node.textContent).toContain("£150,000");
  expect(button(node, "Connect")?.disabled).toBe(true);

  await press(node, "Sign in at HMRC");
  expect(calls.some((c) => c.url === "/api/accounting/mtd/authorise")).toBe(
    true,
  );

  const [vrn, code] = [
    node.querySelector<HTMLInputElement>('input[placeholder="123456789"]'),
    [...node.querySelectorAll<HTMLInputElement>("input")].find(
      (i) => !i.placeholder && i.type !== "checkbox",
    ),
  ];
  if (!vrn || !code) throw new Error("no connection boxes");
  type(vrn, " 123456789 ");
  type(code, " abc ");
  await press(node, "Connect");
  const sent = calls.find((c) => c.url === "/api/accounting/mtd/finish");
  expect(JSON.parse(sent?.body ?? "{}")).toEqual({
    code: "abc",
    vrn: "123456789",
  });
  stop();
});

test("the flat rate is sent in millionths", async () => {
  status = { available: true, connected: false, sandbox: false, vrn: null };
  const { node, stop } = await draw();
  const select = node.querySelector("select");
  await act(async () => {
    if (!select) return;
    select.value = "flat-rate";
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  const rate = node.querySelector<HTMLInputElement>(
    'input[placeholder="14.5"]',
  );
  if (!rate) throw new Error("no rate box");
  type(rate, "14.5");
  await press(node, "Save");
  const sent = calls.find(
    (c) => c.url === "/api/accounting/vat-scheme" && c.method === "PUT",
  );
  expect(JSON.parse(sent?.body ?? "{}")).toEqual({
    scheme: "flat-rate",
    basis: "accrual",
    flatRatePpm: 145_000,
  });
  stop();
});

test("filing waits for the declaration, then shows HMRC's receipt", async () => {
  status = {
    available: true,
    connected: true,
    sandbox: false,
    vrn: "123456789",
  };
  obligations = [
    {
      periodKey: "26A1",
      start: "2026-07-01",
      end: "2026-09-30",
      due: "2026-11-07",
      status: "O",
    },
    {
      periodKey: "26A0",
      start: "2026-04-01",
      end: "2026-06-30",
      due: "2026-08-07",
      status: "F",
    },
  ];
  const { node, stop } = await draw();
  expect(node.textContent).toContain("Connected for VAT number 123456789.");

  await press(node, "What is due?");
  expect(node.textContent).toContain("2026-07-01 to 2026-09-30");
  expect(node.textContent).toContain("Filed");

  await press(node, "Prepare it");
  expect(node.textContent).toContain("The return for 2026-07-01 to 2026-09-30");
  expect(node.textContent).toContain("£12,345.00");
  expect(button(node, "File this return")?.disabled).toBe(true);

  const box = node.querySelector<HTMLInputElement>('input[type="checkbox"]');
  act(() => box?.click());
  await press(node, "File this return");

  const sent = calls.find((c) => c.url === "/api/accounting/mtd/submit");
  const body = JSON.parse(sent?.body ?? "{}");
  expect(body.periodKey).toBe("26A1");
  expect(body.from).toBe("2026-07-01");
  expect(body.to).toBe("2026-09-30");
  expect(body.finalised).toBe(true);
  expect(node.textContent).toContain("123456789012");
  stop();
});

test("nothing due says so, and disconnecting deletes the connection", async () => {
  status = {
    available: true,
    connected: true,
    sandbox: false,
    vrn: "123456789",
  };
  obligations = [];
  const { node, stop } = await draw();
  await press(node, "What is due?");
  expect(node.textContent).toContain("Nothing due in this window");
  await press(node, "Disconnect");
  expect(calls).toContainEqual({
    url: "/api/accounting/mtd",
    method: "DELETE",
    body: undefined,
  });
  stop();
});
