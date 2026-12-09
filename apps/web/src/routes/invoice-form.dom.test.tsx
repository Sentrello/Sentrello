import { GlobalRegistrator } from "@happy-dom/global-registrator";

GlobalRegistrator.register({ url: "http://localhost/" });
(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { documentTotals } from "@sentrello/db/money";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { type } from "../lib/typing";
import { InvoiceForm } from "./invoice-form";

afterAll(() => GlobalRegistrator.unregister());
// Unmounted, not only removed from the page: a mounted form keeps its
// queries and its picker's timers running, and the next file's React tree
// shares this process with them.
const roots: Root[] = [];
afterEach(() => {
  act(() => {
    for (const root of roots.splice(0)) root.unmount();
  });
  document.body.innerHTML = "";
});

/**
 * Which tax a US customer is charged, at a business with more companies than
 * an unpaged list will return.
 *
 * The form used to fetch `/api/companies` whole and look the customer's
 * company up in the browser. That route is capped at a thousand rows and says
 * `truncated: true` when it has cut; nothing here read the flag. So past the
 * thousandth company the address was simply not found, the offer to use the
 * customer's own rates never appeared, and the invoice went out with no tax
 * on it. Quieter than a missing customer and worse: the document looks
 * finished, and the figure on it is wrong.
 *
 * The stand-in below is the real route's behaviour — the same cap, the same
 * silence about it — and the company that matters sorts last, which is
 * exactly where the cut falls.
 */
const CAP = 1000;

/** 6.25%, in millionths. Texas's state rate, and the right answer here. */
const TEXAS_PPM = 62_500;
/** 7.25%, in millionths. California's, and the wrong answer. */
const CALIFORNIA_PPM = 72_500;

const companies = Array.from({ length: 1200 }, (_, i) => ({
  id: `co-${i}`,
  name: `${String(i).padStart(4, "0")} Holdings`,
  country: "US",
  // Everybody is in California except the last one, so "found a company" and
  // "found the *right* company" cannot be mistaken for each other.
  state: i === 1199 ? "TX" : "CA",
  city: i === 1199 ? "Austin" : "Fresno",
  postcode: i === 1199 ? "78701" : "93701",
}));

/** The customer, at the company that sorts last. */
const buyer = { id: "contact-1", name: "Zeta Buyer", companyId: "co-1199" };

const taxes = [
  {
    id: "tax-ca",
    name: "California sales tax",
    ratePpm: CALIFORNIA_PPM,
    rateBp: CALIFORNIA_PPM / 100,
    categoryCode: "standard",
    compound: false,
    isDefault: false,
    active: true,
  },
  {
    id: "tax-tx",
    name: "Texas sales tax",
    ratePpm: TEXAS_PPM,
    rateBp: TEXAS_PPM / 100,
    categoryCode: "standard",
    compound: false,
    isDefault: false,
    active: true,
  },
];

/** One invoice already raised for that customer: a hundred dollars, no tax. */
const invoice = {
  invoice: {
    contactId: buyer.id,
    notes: null,
    templateId: null,
    discountType: null,
    discountValue: null,
    dueDate: null,
    paymentTerms: null,
    buyerReference: null,
    exemptionCertificateId: null,
  },
  contact: buyer,
  lines: [
    {
      description: "Roof survey",
      quantityMilli: 1000,
      unitPriceCents: 10_000,
      unit: "piece",
      taxDefinitionId: null,
      taxes: null,
    },
  ],
};

/** The invoice the edit screen opens; a test may swap in another. */
let editing: unknown = invoice;
/** The customer's exemption certificates; none unless a test records one. */
let certificates: {
  id: string;
  companyId: string;
  number: string;
  state: string;
  status: string;
}[] = [];
let asked: string[] = [];
/** Rates the customer's province charges and the business lacks, by name. */
let missing: string[] = [];
/** The business's own rate for a missing one, on file with no jurisdiction. */
let unfiled: Record<string, string> = {};
/** What the last save sent, so a test can read the body rather than infer it. */
let sent: Record<string, unknown> | null = null;
/**
 * What the settings route says about currency.
 *
 * Null is an instance that has never recorded a rate, which is nearly all of
 * them — and the answer the two tax tests above run against, so the picker
 * has to be absent for them to keep passing.
 */
let money: { baseCurrency: string; currencies: string[] } | null = null;
/** What the business sells, which is also the only way to fill a line in. */
let catalogue: {
  id: string;
  name: string;
  description: string;
  unitPriceCents: number;
  unit: string;
  taxDefinitionId: string | null;
  active: boolean;
}[] = [];

function serve(url: string): unknown {
  asked.push(url);
  const at = new URL(url, "http://localhost");
  const params = at.searchParams;

  switch (at.pathname) {
    case "/api/contacts": {
      const q = (params.get("q") ?? "").toLowerCase();
      const matched = [buyer].filter((c) => c.name.toLowerCase().includes(q));
      return { contacts: matched, total: matched.length };
    }
    case "/api/companies": {
      // The route as it stands: a thousand rows, sorted, and an honest flag
      // that used to go unread. The customer's company is not among them.
      const rows = companies.slice(0, CAP);
      return {
        companies: rows,
        total: rows.length,
        ...(companies.length > CAP ? { truncated: true } : {}),
      };
    }
    case "/api/invoicing/us-taxes": {
      // The server resolves the address from the customer, which is the whole
      // point: the browser cannot see past the cap. The old `state`/`city`
      // parameters still answer, so this fails on the lookup being impossible
      // rather than on the route having changed shape.
      const contactId = params.get("contactId");
      if (missing.length)
        return {
          source: "place-of-supply",
          taxes: [],
          missing,
          missingRates: missing.map((name) => ({
            name,
            ratePpm: name.startsWith("GST") ? 50_000 : 99_750,
            jurisdiction: name.startsWith("GST") ? "CA" : "CA-QC",
            ...(unfiled[name] ? { unfiled: unfiled[name] } : {}),
          })),
        };
      const company = contactId
        ? companies.find((c) => c.id === buyer.companyId)
        : companies.find(
            (c) => c.state === (params.get("state") ?? "").toUpperCase(),
          );
      if (!company) return { source: "manual", taxes: [] };
      const applies = company.state === "TX" ? "tax-tx" : "tax-ca";
      return { source: "manual", taxes: taxes.filter((t) => t.id === applies) };
    }
    case "/api/invoicing/us-taxes/missing":
      // The press added it, so the next ask finds nothing missing.
      missing = [];
      return { added: 1 };
    case "/api/invoices/inv-1":
      return editing;
    case "/api/invoicing/taxes":
      return { taxes, categories: [] };
    case "/api/invoicing/items":
      return { items: catalogue };
    case "/api/invoicing/templates":
      return { templates: [] };
    case "/api/invoicing/exemptions":
      return { certificates };
    case "/api/invoicing/settings":
      return {
        ...(money ?? {}),
        settings: { paymentTermOptions: [], units: ["piece"] },
      };
    case "/api/invoices":
      return { invoice: { id: "inv-new", number: "INV-002" } };
    default:
      throw new Error(`the form asked for ${url}, which nothing here serves`);
  }
}

/**
 * The stub goes on for each test and comes off after it.
 *
 * It used to be a bare assignment at module scope. Bun loads every test file
 * into one process before it runs any of them, so four files each installing
 * their own `globalThis.fetch` at import time left whichever loaded last
 * serving all four — and a form asking for a URL that file does not know
 * about fell through to the real network. That is the ECONNREFUSED that has
 * been read as contention twice: 2,284 tests pass and two fail, never the
 * same two, and never when the file is run on its own.
 */
const realFetch = globalThis.fetch;
beforeEach(() => {
  editing = invoice;
  missing = [];
  money = null;
  sent = null;
  catalogue = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (init?.body) sent = JSON.parse(String(init.body));
    return new Response(JSON.stringify(serve(String(input))), {
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = realFetch;
});

function mount(node: React.ReactNode): HTMLElement {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const point = document.createElement("div");
  document.body.append(point);
  const root = createRoot(point);
  roots.push(root);
  act(() => {
    root.render(
      <QueryClientProvider client={client}>{node}</QueryClientProvider>,
    );
  });
  return point;
}

/** The picker's debounce, then whatever the queries do with their answers. */
async function settle() {
  await act(async () => {
    await new Promise((done) => setTimeout(done, 300));
  });
}

function click(el: Element) {
  act(() => {
    el.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
}

function labelled<T extends Element>(host: HTMLElement, label: string): T {
  const found = host.querySelector<T>(`[aria-label="${label}"]`);
  if (!found) throw new Error(`nothing on the form is labelled "${label}"`);
  return found;
}

/** The offer to apply the customer's own jurisdictions' rates. */
function localRatesOffer(host: HTMLElement): HTMLButtonElement {
  const found = [...host.querySelectorAll("button")].find((b) =>
    b.textContent?.includes("local rates"),
  );
  if (!found) {
    throw new Error("the form offered no local rates for this customer");
  }
  return found;
}

test("a customer at the twelve-hundredth company gets that company's rate", async () => {
  asked = [];
  const host = mount(<InvoiceForm onDone={() => {}} />);
  await settle();

  // Chosen the way somebody chooses one: focus the picker, take what it offers.
  const search = host.querySelector<HTMLInputElement>('input[type="search"]');
  if (!search) throw new Error("the form drew no customer picker");
  act(() => {
    search.dispatchEvent(new Event("focusin", { bubbles: true }));
  });
  await settle();
  const option = [...host.querySelectorAll("button")].find(
    (b) => b.textContent === buyer.name,
  );
  if (!option) throw new Error("the picker did not offer the customer");
  click(option);
  await settle();

  // The offer exists at all: the old code looked this company up in a list
  // that stopped 199 rows short of it and concluded there was no address.
  click(localRatesOffer(host));
  await settle();

  // Texas, because that is where this customer is — not California, which
  // 1,199 of the 1,200 companies are in and which any "found something"
  // assertion would have accepted.
  expect(labelled<HTMLSelectElement>(host, "Line 1 tax 1").value).toBe(
    "tax-tx",
  );

  // And never by fetching the companies table, which is where the silence was.
  expect(asked.some((url) => url.startsWith("/api/companies"))).toBe(false);
});

/** Picks the one customer, the way somebody does. */
async function pickBuyer(host: HTMLElement) {
  const search = host.querySelector<HTMLInputElement>('input[type="search"]');
  if (!search) throw new Error("the form drew no customer picker");
  act(() => {
    search.dispatchEvent(new Event("focusin", { bubbles: true }));
  });
  await settle();
  const option = [...host.querySelectorAll("button")].find(
    (b) => b.textContent === buyer.name,
  );
  if (!option) throw new Error("the picker did not offer the customer");
  click(option);
  await settle();
}

/**
 * The customer's rates, on the lines, without a press.
 *
 * Picking a customer left every line on No tax, with the rates one button
 * away. A Canadian business invoicing Ontario saw exactly this. Suggested on
 * every line nobody has set, a line added afterwards included.
 */
test("picking a customer suggests their rates on a line nobody has set", async () => {
  const host = mount(<InvoiceForm onDone={() => {}} />);
  await settle();
  await pickBuyer(host);

  expect(labelled<HTMLSelectElement>(host, "Line 1 tax 1").value).toBe(
    "tax-tx",
  );
  const add = [...host.querySelectorAll("button")].find(
    (b) => b.textContent === "Add a line",
  );
  if (!add) throw new Error("the form has no way to add a line");
  click(add);
  await settle();
  expect(labelled<HTMLSelectElement>(host, "Line 2 tax 1").value).toBe(
    "tax-tx",
  );
});

test("a tax somebody chose is never suggested over", async () => {
  catalogue = [
    {
      id: "item-1",
      name: "Fence panel",
      description: "",
      unitPriceCents: 5_000,
      unit: "piece",
      taxDefinitionId: "tax-ca",
      active: true,
    },
  ];
  const host = mount(<InvoiceForm onDone={() => {}} />);
  await settle();
  choose(
    labelled<HTMLSelectElement>(host, "Line 1 from the catalog"),
    "item-1",
  );
  await settle();
  await pickBuyer(host);

  expect(labelled<HTMLSelectElement>(host, "Line 1 tax 1").value).toBe(
    "tax-ca",
  );
});

test("the tax that lands on the invoice is that state's, in cents", async () => {
  asked = [];
  const host = mount(<InvoiceForm documentId="inv-1" onDone={() => {}} />);
  await settle();

  click(localRatesOffer(host));
  await settle();

  // $100.00 at Texas's 6.25% is $6.25 of tax and $106.25 owed. California's
  // 7.25% would read $7.25, and the old outcome — no address found, so no
  // rate offered — left an invoice for a flat $100.00.
  expect(host.textContent).toContain("$6.25");
  expect(host.textContent).toContain("$106.25");
  expect(host.textContent).not.toContain("$7.25");
  expect(asked.some((url) => url.startsWith("/api/companies"))).toBe(false);
});

function choose(el: HTMLSelectElement, value: string) {
  act(() => {
    el.value = value;
    el.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

/** The currency picker, or nothing when the form drew none. */
function currencyPicker(host: HTMLElement): HTMLSelectElement | undefined {
  return [...host.querySelectorAll("select")].find((s) =>
    [...s.options].some((o) => o.value === "EUR"),
  );
}

/**
 * An invoice in the customer's money, raised from the form that raises one.
 *
 * All of the machinery shipped and none of it could be reached. A rate is
 * stored per document, converted into the ledger at that rate, carried
 * through settlement gain and loss and period-end revaluation, and
 * `pro-accounting` has a screen to record a rate on. The form hard-coded
 * `"USD"`, then omitted the field entirely — so the only currency a business
 * could invoice in was its own, while multi-currency sat on the price list
 * the whole time. Found 2026-09-28.
 *
 * Driven through the catalogue rather than by typing: React's `onChange`
 * never fires for a text input under happy-dom, so a test that types into
 * one and then asserts on the result is asserting on an empty form. Every
 * control touched below is a `select`, which does work.
 */
test("a business with no rates recorded is never asked which currency", async () => {
  const host = mount(<InvoiceForm onDone={() => {}} />);
  await settle();

  // One answer is not a question. `money` is null here, which is the shape of
  // an instance that has never opened the currency screen — nearly all of
  // them, and none of them should meet this field.
  expect(currencyPicker(host)).toBeUndefined();
  expect(host.textContent).not.toContain("Currency");
});

test("an invoice can be raised in a currency the business has priced", async () => {
  money = { baseCurrency: "GBP", currencies: ["GBP", "EUR"] };
  catalogue = [
    {
      id: "item-1",
      name: "Roof survey",
      description: "Roof survey",
      unitPriceCents: 10_000,
      unit: "piece",
      taxDefinitionId: null,
      active: true,
    },
  ];
  const host = mount(<InvoiceForm onDone={() => {}} />);
  await settle();

  const picker = currencyPicker(host);
  if (!picker) throw new Error("the form offered no currency to choose from");

  // The business's own is what it starts on, and the one below it is the one
  // a rate was recorded for. Nothing else: a currency with no rate is a
  // document the route refuses, so offering it would be offering a dead end.
  expect(picker.value).toBe("GBP");
  expect([...picker.options].map((o) => o.value)).toEqual(["GBP", "EUR"]);

  choose(
    labelled<HTMLSelectElement>(host, "Line 1 from the catalog"),
    "item-1",
  );
  await settle();
  expect(host.textContent).toContain("£100.00");

  choose(picker, "EUR");
  await settle();

  // The totals are what the customer will be asked for, so they are in the
  // customer's money. A euro invoice showing a pound sign is a figure nobody
  // can act on, and it is the figure this screen is for.
  expect(host.textContent).toContain("€100.00");
  expect(host.textContent).not.toContain("£100.00");

  const raise = [...host.querySelectorAll("button")].find(
    (b) => b.textContent === "Raise it",
  );
  if (!raise) throw new Error("the form offered no way to raise the invoice");
  click(raise);
  await settle();

  expect(sent?.currency).toBe("EUR");
});

test("the currency the business keeps its books in is not sent", async () => {
  money = { baseCurrency: "GBP", currencies: ["GBP", "EUR"] };
  catalogue = [
    {
      id: "item-1",
      name: "Roof survey",
      description: "Roof survey",
      unitPriceCents: 10_000,
      unit: "piece",
      taxDefinitionId: null,
      active: true,
    },
  ];
  const host = mount(<InvoiceForm onDone={() => {}} />);
  await settle();

  choose(
    labelled<HTMLSelectElement>(host, "Line 1 from the catalog"),
    "item-1",
  );
  await settle();

  const raise = [...host.querySelectorAll("button")].find(
    (b) => b.textContent === "Raise it",
  );
  if (!raise) throw new Error("the form offered no way to raise the invoice");
  click(raise);
  await settle();

  /*
   * Omitted rather than stated, so there is one answer to "what currency is
   * this" and it stays on the server. A form that names the base currency on
   * every document keeps sending last week's answer after a business changes
   * it.
   */
  expect(sent).not.toBeNull();
  expect("currency" in (sent ?? {})).toBe(false);
});

/**
 * A draft with a discount and an early-payment offer, opened and saved
 * untouched, sends back what it holds.
 *
 * The boxes were filled with the stored numbers, which are cents and basis
 * points, and Save reads them as money and percent: $5.00 off came back as
 * $500.00 and 2% as 200%. The early-payment offer was not filled in at all.
 */
test("saving a draft untouched keeps its discount and its early-payment offer", async () => {
  editing = {
    ...invoice,
    invoice: {
      ...invoice.invoice,
      discountType: "amount",
      discountValue: 500,
      earlyDiscountType: "percent",
      earlyDiscountValue: 200,
      earlyDiscountDays: 14,
    },
  };
  const host = mount(<InvoiceForm documentId="inv-1" onDone={() => {}} />);
  await settle();

  const save = [...host.querySelectorAll("button")].find(
    (b) => b.textContent === "Save changes",
  );
  if (!save) throw new Error("the edit screen offered no Save");
  click(save);
  await settle();

  expect(sent?.discountType).toBe("amount");
  expect(sent?.discountValue).toBe(500);
  expect(sent?.earlyDiscountType).toBe("percent");
  expect(sent?.earlyDiscountValue).toBe(200);
  expect(sent?.earlyDiscountDays).toBe(14);
});

/**
 * An older document opens with the federal tax in the first box.
 *
 * A line keeps its taxes in the order they were saved, which used to be by
 * rate: QST, then GST. The document has printed GST first since 2.0.7 and
 * the editor still opened it the other way round. Only the order of the
 * boxes changes: the same taxes go back, and they come to the same money.
 */
test("a saved line's taxes open federal first, and save as the same taxes", async () => {
  const canadian = [
    {
      id: "tax-qst",
      name: "QST 9.975%",
      ratePpm: 99_750,
      rateBp: 998,
      categoryCode: "S",
      compound: false,
      isDefault: false,
      active: true,
      jurisdiction: "CA-QC",
    },
    {
      id: "tax-gst",
      name: "GST 5%",
      ratePpm: 50_000,
      rateBp: 500,
      categoryCode: "S",
      compound: false,
      isDefault: false,
      active: true,
      jurisdiction: "CA",
    },
  ];
  taxes.push(...canadian);
  // As a quote saved before 2.0.6 holds them: the higher rate first.
  const stored = [
    { taxDefinitionId: "tax-qst", ratePpm: 99_750 },
    { taxDefinitionId: "tax-gst", ratePpm: 50_000 },
  ];
  editing = {
    ...invoice,
    lines: [{ ...invoice.lines[0], taxes: stored }],
  };
  try {
    const host = mount(<InvoiceForm documentId="inv-1" onDone={() => {}} />);
    await settle();
    expect(labelled<HTMLSelectElement>(host, "Line 1 tax 1").value).toBe(
      "tax-gst",
    );
    expect(labelled<HTMLSelectElement>(host, "Line 1 tax 2").value).toBe(
      "tax-qst",
    );

    const save = [...host.querySelectorAll("button")].find(
      (b) => b.textContent === "Save changes",
    );
    if (!save) throw new Error("the edit screen offered no Save");
    click(save);
    await settle();
    const line = ((sent?.lines ?? []) as { taxDefinitionIds: string[] }[])[0];
    expect([...(line?.taxDefinitionIds ?? [])].sort()).toEqual([
      "tax-gst",
      "tax-qst",
    ]);

    // And the order is worth nothing: $100.00 comes to $114.98 either way.
    const totalled = (order: typeof stored) =>
      documentTotals([{ quantity: 1, unitPrice: 10_000, taxes: order }]);
    const asStored = totalled(stored);
    const asOpened = totalled([...stored].reverse());
    expect(asOpened.total).toBe(11_498);
    expect(asOpened.total).toBe(asStored.total);
    expect(asOpened.tax).toBe(asStored.tax);
  } finally {
    taxes.splice(-canadian.length);
  }
});

/**
 * A new invoice's lines start at the rate the business made its default.
 *
 * "Make it the default" saved, and the form never read it, so every line on
 * every new invoice started at "No tax" and VAT was typed in by hand.
 */
test("a new invoice's lines start at the default rate", async () => {
  const texas = taxes[1] as { isDefault: boolean };
  texas.isDefault = true;
  try {
    const host = mount(<InvoiceForm onDone={() => {}} />);
    await settle();
    const onTexas = () =>
      [...host.querySelectorAll("select")].filter((s) => s.value === "tax-tx");
    expect(onTexas()).toHaveLength(1);

    const add = [...host.querySelectorAll("button")].find(
      (b) => b.textContent === "Add a line",
    );
    if (!add) throw new Error("no Add a line button");
    click(add);
    await settle();
    expect(onTexas()).toHaveLength(2);
  } finally {
    texas.isDefault = false;
  }
});

/**
 * An exempt sale takes no tax, the default rate included.
 *
 * The default filled any line the customer's rates did not, and an exempt
 * sale is suggested nothing, so a certificate put the default on every
 * untouched line instead of clearing them.
 */
test("a sale exempt under a certificate leaves an untouched line untaxed", async () => {
  const texas = taxes[1] as { isDefault: boolean };
  texas.isDefault = true;
  certificates = [
    {
      id: "cert-1",
      companyId: buyer.companyId,
      number: "EX-1",
      state: "TX",
      status: "valid",
    },
  ];
  try {
    const host = mount(<InvoiceForm onDone={() => {}} />);
    await settle();
    await pickBuyer(host);
    const exemption = [...host.querySelectorAll("select")].find((s) =>
      [...s.options].some((o) => o.value === "cert-1"),
    );
    if (!exemption) throw new Error("the form offered no exemption");
    choose(exemption, "cert-1");
    await settle();
    const taxed = [...host.querySelectorAll("select")].filter((s) =>
      taxes.some((t) => t.id === s.value),
    );
    expect(taxed).toHaveLength(0);
  } finally {
    texas.isDefault = false;
    certificates = [];
  }
});

/**
 * A province's rates are all there or the line is left alone.
 *
 * A Quebec customer of a business with GST as its default and no QST got the
 * default: GST alone, $105.00 where $114.98 was owed, and nothing said so.
 */
test("a customer whose province needs a rate the business lacks is not given the default", async () => {
  const texas = taxes[1] as { isDefault: boolean };
  texas.isDefault = true;
  try {
    const host = mount(<InvoiceForm onDone={() => {}} />);
    await settle();
    expect(labelled<HTMLSelectElement>(host, "Line 1 tax 1").value).toBe(
      "tax-tx",
    );
    missing = ["QST 9.975%"];
    await pickBuyer(host);

    const taxed = [...host.querySelectorAll("select")].filter((s) =>
      taxes.some((t) => t.id === s.value),
    );
    expect(taxed).toHaveLength(0);
    const hint = host.querySelector('[role="status"]');
    expect(hint?.textContent).toContain("QST 9.975%");
    // Where it has to be filed to count, for anybody adding it by hand —
    expect(hint?.textContent).toContain("jurisdiction CA-QC");
    // — and a button that does it, so nobody has to.
    const add = [...host.querySelectorAll("button")].find(
      (b) => b.textContent === "Add QST 9.975%",
    );
    await act(async () => add?.click());
    await settle();
    expect(sent).toEqual({ contactId: buyer.id });
    expect(asked).toContain("/api/invoicing/us-taxes/missing");
    expect(host.querySelector('[role="status"]')).toBeNull();
  } finally {
    texas.isDefault = false;
  }
});

/**
 * The hint says which of two things is wrong, and in the right number.
 *
 * Two rates absent read "you have no rate for it yet… with the jurisdiction
 * CA and CA-QC". And a business that had typed its own "TVQ 9,975 %" with no
 * jurisdiction was told it had no rate, while looking at it in the picker.
 */
test("the missing-rate hint counts its rates, and knows one on file with no province", async () => {
  try {
    missing = ["GST 5%", "QST 9.975%"];
    const two = mount(<InvoiceForm onDone={() => {}} />);
    await settle();
    await pickBuyer(two);
    const both = two.querySelector('[role="status"]')?.textContent ?? "";
    expect(both).toContain(
      "charges GST 5% and QST 9.975%, and you have no rates for them yet",
    );
    expect(both).toContain("with the jurisdictions CA and CA-QC");
    // And what the line is until then, in so many words.
    expect(both).toContain(
      "Until you add them, lines you haven't set a tax on carry no tax at all",
    );
    expect(both).not.toContain("rate for it");

    missing = ["QST 9.975%"];
    unfiled = { "QST 9.975%": "TVQ 9,975 %" };
    const typed = mount(<InvoiceForm onDone={() => {}} />);
    await settle();
    await pickBuyer(typed);
    const own = typed.querySelector('[role="status"]')?.textContent ?? "";
    expect(own).toContain(
      'Your "TVQ 9,975 %" rate is on file with no jurisdiction set',
    );
    expect(own).not.toContain("you have no rate");
    expect(own).toContain("with the jurisdiction CA-QC");
    expect(own).toContain("Set it here");
    expect(own).toContain("Set the jurisdiction on TVQ 9,975 %");

    // GST's jurisdiction is CA, which is no province; and two are "them".
    missing = ["GST 5%", "QST 9.975%"];
    unfiled = { "GST 5%": "TPS 5 %", "QST 9.975%": "TVQ 9,975 %" };
    const pair = mount(<InvoiceForm onDone={() => {}} />);
    await settle();
    await pickBuyer(pair);
    const theirs = pair.querySelector('[role="status"]')?.textContent ?? "";
    expect(theirs).toContain(
      'Your "TPS 5 %" and "TVQ 9,975 %" rates are on file with no jurisdiction set',
    );
    expect(theirs).toContain("Set them here");
    expect(theirs).toContain("Set the jurisdiction on TPS 5 % and TVQ 9,975 %");
    expect(theirs).not.toContain("province set");
    expect(theirs).not.toContain("Set it here");
  } finally {
    missing = [];
    unfiled = {};
  }
});

/**
 * A quote is priced for the same customer in the same place.
 *
 * The lookup was switched off for quotes, so the figure a customer accepted
 * carried no tax and the invoice made from it carried none either.
 */
test("a quote gets the customer's rates as an invoice does", async () => {
  const host = mount(<InvoiceForm asQuote onDone={() => {}} />);
  await settle();
  await pickBuyer(host);
  expect(labelled<HTMLSelectElement>(host, "Line 1 tax 1").value).toBe(
    "tax-tx",
  );
});

/**
 * A line reads what was typed, or does not save.
 *
 * The form read a float with the commas taken out. "1,50" was a hundred and
 * fifty dollars, "12abc" was twelve, and a quantity of "1,5" was fifteen.
 * Every box is read strictly now, and one that cannot be read says so under
 * itself and shuts the button.
 */
test("a price of 1,50 is saved as one fifty, and 12abc is not saved at all", async () => {
  editing = invoice;
  const host = mount(<InvoiceForm documentId="inv-1" onDone={() => {}} />);
  await settle();
  const save = () => {
    const found = [...host.querySelectorAll("button")].find(
      (b) => b.textContent === "Save changes",
    );
    if (!found) throw new Error("the edit screen offered no Save");
    return found;
  };
  const price = () => labelled<HTMLInputElement>(host, "Line 1 unit price");
  const quantity = () => labelled<HTMLInputElement>(host, "Line 1 quantity");

  type(price(), "12abc");
  await settle();
  expect(save().disabled).toBe(true);
  expect(price().getAttribute("aria-invalid")).toBe("true");
  const said = host.querySelector(
    `[id="${price().getAttribute("aria-describedby")}"]`,
  );
  expect(said?.textContent).toContain("figures only");
  expect(said?.textContent).toContain("1,234.50");

  type(price(), "1,234.5");
  type(quantity(), "six");
  await settle();
  expect(save().disabled).toBe(true);
  expect(host.querySelector("[data-unread]")?.textContent).toContain(
    "A quantity is figures only",
  );

  type(price(), "1,50");
  type(quantity(), "1,5");
  await settle();
  expect(host.querySelector("[data-unread]")).toBeNull();
  expect(save().disabled).toBe(false);
  click(save());
  await settle();
  expect(sent?.lines).toMatchObject([
    { unitPriceCents: 150, quantityMilli: 1500 },
  ]);
});

test("a discount of 12,5 % is twelve and a half percent, and 5 dollars is refused", async () => {
  editing = {
    ...invoice,
    invoice: {
      ...invoice.invoice,
      discountType: "percent",
      discountValue: 1000,
    },
  };
  const host = mount(<InvoiceForm documentId="inv-1" onDone={() => {}} />);
  await settle();
  const save = [...host.querySelectorAll("button")].find(
    (b) => b.textContent === "Save changes",
  ) as HTMLButtonElement;
  const box = [...host.querySelectorAll("input")].find(
    (i) => i.value === "10",
  ) as HTMLInputElement;

  type(box, "5 dollars");
  await settle();
  expect(save.disabled).toBe(true);
  expect(host.querySelector("[data-unread]")?.textContent).toContain(
    "A percentage is figures only",
  );

  type(box, "12,5 %");
  await settle();
  expect(save.disabled).toBe(false);
  click(save);
  await settle();
  expect(sent?.discountValue).toBe(1250);
});

/**
 * What a box refuses before the click, and what the button says about it.
 *
 * "-5" in a quantity or a discount kept Save open and the server refused
 * after the press. A blank quantity or price went out as nought. A discount
 * of 150% or of more than the subtotal was capped without a word. And one
 * line priced under nought shut Save with "At least one line with a
 * description", on a form that had exactly that.
 */
test("a minus, a blank and too much off are each refused in the box, with the reason", async () => {
  editing = invoice;
  const host = mount(<InvoiceForm documentId="inv-1" onDone={() => {}} />);
  await settle();
  const save = () =>
    [...host.querySelectorAll("button")].find(
      (b) => b.textContent === "Save changes",
    ) as HTMLButtonElement;
  const price = () => labelled<HTMLInputElement>(host, "Line 1 unit price");
  const quantity = () => labelled<HTMLInputElement>(host, "Line 1 quantity");
  const under = (box: HTMLInputElement) =>
    host.querySelector(`[id="${box.getAttribute("aria-describedby")}"]`)
      ?.textContent ?? "";
  const blocked = () => host.querySelector("#save-blocked")?.textContent ?? "";

  type(price(), "100");
  type(quantity(), "1");
  await settle();
  expect(save().disabled).toBe(false);

  // A quantity under nought.
  type(quantity(), "-5");
  await settle();
  expect(save().disabled).toBe(true);
  expect(under(quantity())).toBe("A quantity cannot be less than nought here.");

  // A quantity left out, and a price left out.
  type(quantity(), "");
  await settle();
  expect(save().disabled).toBe(true);
  expect(under(quantity())).toBe("Enter a quantity.");
  expect(blocked()).toContain("missing its quantity or its price");
  type(quantity(), "1");
  type(price(), "");
  await settle();
  expect(save().disabled).toBe(true);
  expect(under(price())).toContain("Enter a price");
  // Nought typed is nought meant.
  type(price(), "0");
  await settle();
  expect(save().disabled).toBe(false);

  // One line, and it is a deduction: the true reason, not "a description".
  type(price(), "-5");
  await settle();
  expect(save().disabled).toBe(true);
  expect(blocked()).toContain("deduction");
  expect(blocked()).not.toContain("At least one line");
  type(price(), "100");
  await settle();
  expect(save().disabled).toBe(false);
});

test("a discount under nought, over a hundred per cent or over the subtotal is refused in the box", async () => {
  editing = {
    ...invoice,
    invoice: {
      ...invoice.invoice,
      discountType: "percent",
      discountValue: 1000,
    },
  };
  const host = mount(<InvoiceForm documentId="inv-1" onDone={() => {}} />);
  await settle();
  const save = [...host.querySelectorAll("button")].find(
    (b) => b.textContent === "Save changes",
  ) as HTMLButtonElement;
  const box = [...host.querySelectorAll("input")].find(
    (i) => i.value === "10",
  ) as HTMLInputElement;
  const said = () => host.querySelector("[data-unread]")?.textContent ?? "";

  type(box, "-5");
  await settle();
  expect(save.disabled).toBe(true);
  expect(said()).toBe("A percentage cannot be less than nought here.");

  type(box, "150");
  await settle();
  expect(save.disabled).toBe(true);
  expect(said()).toBe("A percentage is at most 100 here.");

  type(box, "100");
  await settle();
  expect(save.disabled).toBe(false);
});
