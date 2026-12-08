import { GlobalRegistrator } from "@happy-dom/global-registrator";

GlobalRegistrator.register({ url: "http://localhost/" });
(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { type } from "../lib/typing";
import { CanadianTax } from "./ca-tax";

// After a beat: on a slow machine, work React scheduled before the last
// unmount still runs here, and it reads `window`.
afterAll(async () => {
  await new Promise((done) => setTimeout(done, 50));
  GlobalRegistrator.unregister();
});

/**
 * Canada's returns: GST/HST to the CRA, QST to Quebec, and each province's
 * own sales tax, every figure on the return of the government it is owed to.
 *
 * The warning about tax that fits no return held two paragraphs inside the
 * warning's own paragraph — markup a browser repairs by moving them out of
 * the box, so the sentence that matters most drew outside the warning.
 */
let answer: unknown = {};
let calls: string[] = [];

const realFetch = globalThis.fetch;
beforeEach(() => {
  calls = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    calls.push(String(input));
    return new Response(JSON.stringify(answer), {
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
        <CanadianTax />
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

const line = (over: Record<string, unknown>) => ({
  definitionId: "gst",
  name: "GST 5%",
  jurisdiction: "CA",
  collectedCents: 5_000,
  paidOnPurchasesCents: 0,
  documentTaxCents: 5_000,
  documentTaxableCents: 100_000,
  ...over,
});

test("each return draws its own lines, and a disagreement is flagged", async () => {
  answer = {
    // As the route sends it: the books' currency, named on every figure.
    currency: "CAD",
    gstHst: {
      line101SalesCents: 100_000,
      line105CollectedCents: 5_000,
      line108ItcsCents: 1_200,
      line109NetTaxCents: 3_800,
      taxes: [line({})],
    },
    qst: {
      line201SalesCents: 40_000,
      line205CollectedCents: 3_990,
      line208ItrsCents: 0,
      line209NetTaxCents: 3_990,
      // The ledger holds a cent the documents do not.
      taxes: [
        line({
          definitionId: "qst",
          name: "QST 9.975%",
          collectedCents: 3_990,
          documentTaxCents: 3_989,
        }),
      ],
    },
    pst: [
      {
        jurisdiction: "CA-BC",
        salesCents: 20_000,
        collectedCents: 1_400,
        dueCents: 1_400,
        taxes: [],
      },
    ],
    unbandedCents: 0,
    notes: ["File quarterly unless the CRA has said otherwise."],
  };
  const { node, stop } = await draw();
  const text = node.textContent ?? "";
  expect(text).toContain("GST/HST return — CRA");
  expect(text).toContain("109 — Net tax");
  expect(text).toContain("$38.00");
  expect(text).toContain("QST return — Revenu Québec");
  expect(text).toContain("BC provincial sales tax return");
  expect(text).toContain("No tax in this period");
  expect(text).toContain("File quarterly");
  const flagged = [...node.querySelectorAll("td")].filter(
    (td) =>
      td.title ===
      "The documents and the ledger disagree — check before filing.",
  );
  expect(flagged.map((td) => td.textContent)).toEqual(["CA$39.89"]);
  stop();
});

test("tax that fits no return is warned about inside the warning", async () => {
  answer = {
    gstHst: null,
    qst: null,
    pst: [
      {
        jurisdiction: "CA-BC",
        salesCents: 0,
        collectedCents: 0,
        dueCents: 0,
        taxes: [],
      },
    ],
    unbandedCents: 2_150,
    notes: [],
  };
  const { node, stop } = await draw();
  expect(node.textContent).toContain("$21.50");
  expect(node.textContent).toContain("against no named tax");
  // A paragraph inside a paragraph is moved out of it by the browser.
  expect(node.querySelector("p p")).toBeNull();
  stop();
});

/**
 * The warning says what the amount is, where that can be known.
 *
 * A Quebec invoice whose only tax was a blank "TVQ" was "usually a shop or
 * till sale" here, and a till sale at the Canada-wide 5% from before 2.0.8
 * was not said to be GST. The figures are in the books' currency.
 */
test("the no-named-tax warning names an invoice's rate, and a 5% till sale as GST", async () => {
  answer = {
    currency: "USD",
    gstHst: null,
    qst: null,
    pst: [
      {
        jurisdiction: "CA-BC",
        salesCents: 0,
        collectedCents: 0,
        dueCents: 0,
        taxes: [],
      },
    ],
    unbandedCents: 2_495,
    unbandedRates: [
      { definitionId: "tvq", name: "TVQ 9,975 %", collectedCents: 1_995 },
    ],
    notes: [],
  };
  const { node, stop } = await draw();
  const text = node.textContent ?? "";
  expect(text).toContain("$24.95 of sales tax was collected");
  expect(text).not.toContain("CA$");
  expect(text).toContain(
    "$19.95 of it is from invoices whose only tax was TVQ 9,975 %",
  );
  expect(text).toContain("The rest is usually one of three things");
  expect(text).toContain("that is GST, and belongs on line 105");
  expect(node.querySelector("p p")).toBeNull();
  stop();
});

/** Tax no rate claims is on the US screen too, and says it is one amount. */
test("the shared figure the US screen shows too says it is one amount", async () => {
  answer = {
    currency: "CAD",
    gstHst: null,
    qst: null,
    pst: [],
    unbandedCents: 608,
    unbandedRates: [
      { definitionId: "tvq", name: "TVQ 9,975 %", collectedCents: 408 },
    ],
    unbandedAlsoOn: { screen: "us", cents: 200 },
    notes: [],
  };
  const { node, stop } = await draw();
  expect(node.querySelector("[data-shared-also]")?.textContent).toBe(
    "CA$2.00 of this is also shown on the US sales tax screen, because no rate says which country it belongs to. It is one amount, not two: file it once, where it belongs.",
  );
  stop();
});

test("no Canadian rates says how to make one", async () => {
  answer = { gstHst: null, qst: null, pst: [], unbandedCents: 0, notes: [] };
  const { node, stop } = await draw();
  expect(node.textContent).toContain("No Canadian tax rates yet");
  // And when each return turns up, which "always there" overstated.
  expect(node.textContent).toContain(
    "The federal return appears with your first Canadian rate.",
  );
  expect(node.textContent).not.toContain("Before you file");
  stop();
});

test("changing the period asks for that period", async () => {
  answer = { gstHst: null, qst: null, pst: [], unbandedCents: 0, notes: [] };
  const { node, stop } = await draw();
  const [from, to] = [
    ...node.querySelectorAll<HTMLInputElement>('input[type="date"]'),
  ];
  if (!from || !to) throw new Error("no period boxes");
  type(from, "2026-01-01");
  type(to, "2026-03-31");
  await settle();
  expect(calls.at(-1)).toBe(
    "/api/accounting/ca-returns?from=2026-01-01&to=2026-03-31",
  );
  stop();
});

/**
 * Tax taken under a rate with no jurisdiction is said, with the rate's name.
 *
 * It sits on that rate's own account, so it was in neither a return nor the
 * warning about the shared one: a Quebec business that typed its own QST saw
 * GST alone and nothing about the rest.
 */
test("tax under a rate with no jurisdiction is named, even with no return", async () => {
  answer = {
    gstHst: null,
    qst: null,
    pst: [],
    unbandedCents: 0,
    unplacedRates: [
      { definitionId: "tvq", name: "TVQ 9,975 %", collectedCents: 998 },
    ],
    notes: [],
  };
  const { node, stop } = await draw();
  const text = node.textContent ?? "";
  expect(text).toContain("$9.98 of sales tax was collected");
  expect(text).toContain("TVQ 9,975 %: ");
  expect(text).toContain("CA-QC for QST");
  stop();
});

/**
 * A business that also files in the US is told what this screen leaves out.
 *
 * GST $5.00 and a blank TVQ's $9.98 here, $26.98 in the tax accounts: the
 * other $12.00 was a New York rate's, on the US screen, and nothing said so.
 * The blank rate is on that screen's list too, and is one amount.
 */
test("the other screen's tax is named by amount, and a shared rate is one amount", async () => {
  answer = {
    currency: "CAD",
    gstHst: {
      line101SalesCents: 40_000,
      line105CollectedCents: 500,
      line108ItcsCents: 0,
      line109NetTaxCents: 500,
      taxes: [
        line({ name: "TPS 5 %", collectedCents: 500, documentTaxCents: 500 }),
      ],
    },
    qst: null,
    pst: [],
    unbandedCents: 0,
    unplacedRates: [
      {
        definitionId: "tvq",
        name: "TVQ 9,975 %",
        collectedCents: 998,
        alsoOn: "us",
      },
    ],
    otherScreens: [{ screen: "us", cents: 1_200 }],
    taxAccountsCents: 2_698,
    notes: [],
  };
  const { node, stop } = await draw();
  const other = node.querySelector("[data-other-screens]")?.textContent ?? "";
  expect(other).toContain("$12.00 of sales tax in this period");
  expect(other).toContain("It is on the US sales tax screen");
  expect(other).toContain("$26.98");
  expect(node.querySelector("[data-also-listed]")?.textContent).toContain(
    "also listed on the US sales tax screen. It is one amount, not two",
  );
  // And which line the blank rate would go on, from what it is called.
  expect(node.textContent).toContain(
    "TVQ 9,975 %: CA$9.98. Line 205 of the QST return, if it is QST.",
  );
  expect(node.querySelector("p p")).toBeNull();
  stop();
});

/**
 * What a placed rate collected alone is sent to a line, not to "its return".
 */
test("a placed rate's lone tax names the line it belongs on", async () => {
  answer = {
    currency: "CAD",
    gstHst: null,
    qst: {
      line201SalesCents: 0,
      line205CollectedCents: 0,
      line208ItrsCents: 0,
      line209NetTaxCents: 0,
      taxes: [
        line({
          definitionId: "tvq",
          name: "TVQ 9,975 %",
          jurisdiction: "CA-QC",
          collectedCents: 0,
          documentTaxCents: 0,
        }),
      ],
    },
    pst: [],
    unbandedCents: 1_995,
    unbandedRates: [
      { definitionId: "tvq", name: "TVQ 9,975 %", collectedCents: 1_995 },
    ],
    // As the route sends them now: nothing about the amount above.
    notes: ["QST is a separate tax with its own net."],
  };
  const { node, stop } = await draw();
  const text = node.textContent ?? "";
  expect(text).toContain("It belongs on line 205 of the QST return: add it");
  expect(text.split("of it is from invoices").length).toBe(2);
  expect(node.querySelector("[data-other-screens]")).toBeNull();
  stop();
});
