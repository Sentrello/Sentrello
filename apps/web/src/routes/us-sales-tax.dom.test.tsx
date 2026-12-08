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
import { UsSalesTax } from "./us-sales-tax";

// After a beat: on a slow machine, work React scheduled before the last
// unmount still runs here, and it reads `window`.
afterAll(async () => {
  await new Promise((done) => setTimeout(done, 50));
  GlobalRegistrator.unregister();
});

/**
 * US sales tax: where a business stands against each state's threshold, the
 * certificates that let it charge none, and the figures it files.
 *
 * The filing card's one job is to say when the documents and the books
 * disagree, and when tax was collected against no state at all — both are
 * read back here.
 */
let nexus: unknown = {};
let filing: unknown = {};
let certificates: unknown[] = [];
let calls: { url: string; method: string; body?: string }[] = [];

const realFetch = globalThis.fetch;
beforeEach(() => {
  calls = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    calls.push({ url, method, body: init?.body as string | undefined });
    const path = url.split("?")[0] ?? "";
    let body: unknown = {};
    if (path === "/api/invoicing/us-nexus") body = nexus;
    else if (path === "/api/invoicing/us-filing") body = filing;
    else if (path === "/api/invoicing/exemptions" && method === "GET")
      body = { certificates };
    else if (path === "/api/companies")
      body = {
        companies: [{ id: "co-1", name: "Lone Star Resale" }],
        total: 1,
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
});

async function settle(ms = 30) {
  await act(async () => {
    await new Promise((done) => setTimeout(done, ms));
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
        <NavigationProvider
          initial={{ moduleId: "invoicing", title: "US sales tax" }}
        >
          <UsSalesTax />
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

const quiet = {
  checked: "2026-10-01T00:00:00.000Z",
  states: [],
  unattributedCents: 0,
  basis: "Issued invoices, net of tax.",
};

test("each state's sales sit beside its threshold and a standing", async () => {
  nexus = {
    ...quiet,
    states: [
      {
        state: "TX",
        yearCents: 52_000_000,
        priorYearCents: 10_000_000,
        yearTransactions: 140,
        priorYearTransactions: 20,
        threshold: { salesCents: 50_000_000, transactions: null },
        collecting: true,
        status: "over",
        advice: "Register in Texas.",
      },
      {
        state: "NY",
        yearCents: 40_000_000,
        priorYearCents: 0,
        yearTransactions: 90,
        priorYearTransactions: 0,
        threshold: { salesCents: 50_000_000, transactions: 100 },
        collecting: false,
        status: "approaching",
        advice: "Watch New York.",
      },
    ],
    unattributedCents: 120_000,
  };
  filing = { jurisdictions: [], exempt: [], unbandedCents: 0 };
  certificates = [];
  const { node, stop } = await draw();
  const text = node.textContent ?? "";
  expect(text).toContain("TXcollecting");
  expect(text).toContain("$520,000.00");
  expect(text).toContain("Over the threshold");
  expect(text).toContain("$500,000.00 / 100 sales");
  expect(text).toContain("Approaching");
  expect(text).toContain("$1,200.00 of US sales could not be placed");
  expect(text).toContain("Issued invoices, net of tax.");
  expect(text).toContain("No US sales tax collected in this period.");
  expect(text).toContain("None yet.");
  stop();
});

test("no US sales at all says there is nothing to watch", async () => {
  nexus = quiet;
  filing = { jurisdictions: [], exempt: [], unbandedCents: 0 };
  certificates = [];
  const { node, stop } = await draw();
  expect(node.textContent).toContain("No sales into US states yet");
  stop();
});

test("filing figures flag tax that reached no state", async () => {
  nexus = quiet;
  filing = {
    jurisdictions: [
      {
        jurisdiction: "TX",
        names: ["Texas state", "Austin city"],
        taxableCents: 1_000_000,
        taxCents: 82_500,
        ledgerTaxCents: 80_000,
      },
    ],
    exempt: [{ state: "TX", exemptCents: 250_000, invoices: 3 }],
    unbandedCents: 4_200,
  };
  certificates = [];
  const { node, stop } = await draw();
  const text = node.textContent ?? "";
  expect(text).toContain("Texas state, Austin city");
  expect(text).toContain("$825.00");
  const books = [...node.querySelectorAll("td")].find(
    (td) => td.textContent === "$800.00",
  );
  expect(books?.title).toContain("disagree");
  expect(text).toContain("Exempt sales");
  expect(text).toContain("$2,500.00");
  expect(text).toContain("$42.00 of sales tax was collected");
  // The warning is a paragraph; one inside another is invalid markup.
  expect(node.querySelector("p p")).toBeNull();
  stop();
});

/**
 * Tax taken under a rate with no jurisdiction is said, with the rate's name.
 *
 * Charged beside another rate it sits on its own account, so it was on no
 * line and not in the warning about the shared account either: a business
 * that typed its city's rate by hand saw the state's figure and filed short.
 */
test("tax under a rate with no jurisdiction is named, even with no line", async () => {
  nexus = quiet;
  filing = {
    jurisdictions: [],
    exempt: [],
    unbandedCents: 0,
    unplacedRates: [
      { definitionId: "city", name: "Austin city 2%", collectedCents: 160 },
      { definitionId: "county", name: "Travis county", collectedCents: 40 },
    ],
  };
  certificates = [];
  const { node, stop } = await draw();
  const text = node.textContent ?? "";
  expect(text).toContain("$2.00 of sales tax was collected");
  expect(text).toContain("Austin city 2%: $1.60");
  expect(text).toContain("Travis county: $0.40");
  expect(text).toContain("If it is a US sales tax");
  expect(text).toContain("US-TX for Texas");
  // Not under a sentence saying none was collected.
  expect(text).not.toContain("No US sales tax collected in this period.");
  expect(node.querySelector("p p")).toBeNull();
  stop();
});

/**
 * What a placed rate collected alone is named inside the warning, once.
 *
 * It was on the rate's line and in this warning both: $4.00 counted twice,
 * and a return filed $4.00 over. Now on no line, and said here by name.
 */
test("the warning names what a placed rate collected alone", async () => {
  nexus = quiet;
  filing = {
    currency: "USD",
    jurisdictions: [
      {
        jurisdiction: "US-TX-AUSTIN",
        names: ["Austin city 2%"],
        taxableCents: 6_000,
        taxCents: 120,
        ledgerTaxCents: 120,
      },
    ],
    exempt: [],
    unbandedCents: 400,
    unbandedRates: [
      {
        definitionId: "city",
        name: "Austin city 2%",
        jurisdiction: "US-TX-AUSTIN",
        collectedCents: 400,
      },
    ],
  };
  certificates = [];
  const { node, stop } = await draw();
  const text = node.textContent ?? "";
  expect(text).toContain(
    "$4.00 of it is from invoices whose only tax was Austin city 2%",
  );
  expect(text).toContain("It belongs on the US-TX-AUSTIN line");
  // All of it is named, so there is no guessing sentence under it.
  expect(text).not.toContain("usually a shop or till sale");
  expect(node.querySelector("p p")).toBeNull();
  stop();
});

/** Tax no rate claims is on the Canadian screen too: one amount, said. */
test("the shared figure the Canadian screen shows too says it is one amount", async () => {
  nexus = quiet;
  filing = {
    jurisdictions: [],
    exempt: [],
    unbandedCents: 800,
    unbandedRates: [
      {
        definitionId: "city",
        name: "Austin city 2%",
        jurisdiction: "US-TX",
        collectedCents: 600,
      },
    ],
    unbandedAlsoOn: { screen: "ca", cents: 200 },
  };
  certificates = [];
  const { node, stop } = await draw();
  expect(node.querySelector("[data-shared-also]")?.textContent).toContain(
    "$2.00 of this is also shown on the Canadian tax screen",
  );
  stop();
});

/**
 * Figures are in the books' currency, and say so.
 *
 * A Canadian business collecting a US state's tax keeps Canadian-dollar
 * books, and its C$3.00 was printed as US$3.00 on every line of this screen.
 */
test("a business with Canadian-dollar books is not shown US dollars", async () => {
  nexus = {
    ...quiet,
    currency: "CAD",
    unattributedCents: 1_300,
    states: [
      {
        state: "TX",
        yearCents: 4_800,
        priorYearCents: 0,
        yearTransactions: 1,
        priorYearTransactions: 0,
        threshold: { salesCents: 50_000_000, transactions: null },
        collecting: true,
        status: "under",
        advice: "",
      },
    ],
  };
  filing = {
    currency: "CAD",
    jurisdictions: [
      {
        jurisdiction: "US-TX",
        names: ["TX state 6.25%"],
        taxableCents: 5_200,
        taxCents: 300,
        ledgerTaxCents: 300,
      },
    ],
    exempt: [{ state: "TX", exemptCents: 1_100, invoices: 1 }],
    unbandedCents: 700,
    unplacedRates: [
      { definitionId: "city", name: "Austin city 2%", collectedCents: 900 },
    ],
  };
  certificates = [];
  const { node, stop } = await draw();
  const text = node.textContent ?? "";
  // Sales this year, unplaced sales, taxable, collected, exempt, the shared
  // account's warning and the blank rate's: each in Canadian dollars.
  /*
   * And its Canadian dollars are not measured against a US-dollar line.
   * "Under" stood beside CA$48.00 and US$500,000.00, a comparison nobody had
   * made: the standing is withheld, in words, whatever the answer carries.
   */
  expect(text).toContain("Threshold, in US dollars");
  expect(text).toContain("Convert to compare");
  expect(text).not.toContain("Under");
  expect(node.querySelector("[data-not-dollars]")?.textContent).toContain(
    "Your sales here are in CAD",
  );
  for (const figure of [
    "48.00",
    "13.00",
    "52.00",
    "3.00",
    "11.00",
    "7.00",
    "9.00",
  ]) {
    expect(text).toContain(`CA$${figure}`);
  }
  // A state's threshold is in US dollars, whatever the books are in, and it
  // is the only bare dollar figure left.
  expect(text).toContain("$500,000.00");
  expect(text.replaceAll("CA$", "").split("$").length - 1).toBe(1);
  stop();
});

test("a certificate is recorded against the chosen company", async () => {
  nexus = quiet;
  filing = { jurisdictions: [], exempt: [], unbandedCents: 0 };
  certificates = [];
  const { node, stop } = await draw();
  expect(button(node, "Add it")?.disabled).toBe(true);

  const picker = node.querySelector<HTMLInputElement>(
    'input[placeholder="Choose a company"]',
  );
  if (!picker) throw new Error("no company picker");
  act(() => {
    picker.dispatchEvent(new Event("focusin", { bubbles: true }));
  });
  await settle(300);
  const option = button(node, "Lone Star Resale");
  if (!option) throw new Error("the picker offered nothing");
  act(() => {
    option.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });

  const number = node.querySelector<HTMLInputElement>(
    'input[placeholder="As printed on it"]',
  );
  const state = node.querySelector<HTMLInputElement>('input[placeholder="TX"]');
  if (!number || !state) throw new Error("no certificate boxes");
  type(number, " RS-88 ");
  type(state, "TX");
  await act(async () => button(node, "Add it")?.click());
  await settle();

  const sent = calls.find(
    (c) => c.url === "/api/invoicing/exemptions" && c.method === "POST",
  );
  expect(JSON.parse(sent?.body ?? "{}")).toEqual({
    companyId: "co-1",
    number: "RS-88",
    state: "TX",
    reason: "resale",
    expiresAt: null,
    documentPath: null,
  });
  stop();
});

test("revoking a certificate asks first, then posts to its own route", async () => {
  nexus = quiet;
  filing = { jurisdictions: [], exempt: [], unbandedCents: 0 };
  certificates = [
    {
      id: "cert-1",
      companyId: "co-1",
      companyName: "Lone Star Resale",
      number: "RS-88",
      state: "TX",
      reason: "resale",
      notes: null,
      expiresAt: "2027-01-31T00:00:00.000Z",
      documentPath: "https://example.test/rs-88.pdf",
      status: "expiring-soon",
    },
    {
      id: "cert-2",
      companyId: "co-2",
      companyName: null,
      number: "GV-1",
      state: "CA",
      reason: "government",
      notes: null,
      expiresAt: null,
      documentPath: null,
      status: "revoked",
    },
  ];
  const { node, stop } = await draw();
  const text = node.textContent ?? "";
  expect(text).toContain("Expiring soon");
  expect(text).toContain("2027-01-31");
  expect(text).toContain("No expiry");
  expect(text).toContain("Revoked");
  expect(
    node.querySelector('a[href="https://example.test/rs-88.pdf"]'),
  ).not.toBeNull();
  // Only the one still in force can be revoked.
  const revokes = [...node.querySelectorAll("button")].filter(
    (b) => b.textContent?.trim() === "Revoke",
  );
  expect(revokes).toHaveLength(1);

  act(() => revokes[0]?.click());
  expect(calls.some((c) => c.url.endsWith("/revoke"))).toBe(false);
  await act(async () => button(document.body, "Revoke it")?.click());
  await settle();
  expect(calls).toContainEqual({
    url: "/api/invoicing/exemptions/cert-1/revoke",
    method: "POST",
    body: undefined,
  });
  stop();
});

/**
 * A business that also files in Canada is told what this screen leaves out.
 *
 * The lines came to $12.00 and the blank rate to $9.98; the tax accounts held
 * $26.98, and nothing said the other $5.00 was GST on the Canadian screen,
 * or that the $9.98 listed on both is one amount.
 */
test("the other screen's tax is named by amount, and a shared rate is one amount", async () => {
  nexus = quiet;
  filing = {
    currency: "CAD",
    jurisdictions: [
      {
        jurisdiction: "US-NY",
        names: ["NY state 4%"],
        taxableCents: 30_000,
        taxCents: 1_200,
        ledgerTaxCents: 1_200,
      },
    ],
    exempt: [],
    unbandedCents: 0,
    unplacedRates: [
      {
        definitionId: "tvq",
        name: "TVQ 9,975 %",
        collectedCents: 998,
        alsoOn: "ca",
      },
    ],
    otherScreens: [{ screen: "ca", cents: 500 }],
    taxAccountsCents: 2_698,
  };
  certificates = [];
  const { node, stop } = await draw();
  const other = node.querySelector("[data-other-screens]")?.textContent ?? "";
  expect(other).toContain("CA$5.00 of sales tax in this period");
  expect(other).toContain("It is on the Canadian tax screen");
  expect(other).toContain("CA$26.98");
  expect(node.querySelector("[data-also-listed]")?.textContent).toContain(
    "also listed on the Canadian tax screen. It is one amount, not two",
  );
  expect(node.querySelector("p p")).toBeNull();
  stop();
});

test("a business with US rates alone is told of no other screen", async () => {
  nexus = quiet;
  filing = {
    jurisdictions: [],
    exempt: [],
    unbandedCents: 0,
    unplacedRates: [
      { definitionId: "city", name: "Austin city 2%", collectedCents: 160 },
    ],
    otherScreens: [],
    taxAccountsCents: 160,
  };
  certificates = [];
  const { node, stop } = await draw();
  expect(node.querySelector("[data-other-screens]")).toBeNull();
  expect(node.querySelector("[data-also-listed]")).toBeNull();
  stop();
});
