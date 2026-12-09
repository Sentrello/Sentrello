import { GlobalRegistrator } from "@happy-dom/global-registrator";

GlobalRegistrator.register({ url: "http://localhost/" });
(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { setGrants } from "../lib/api";
import { NavigationProvider } from "../lib/navigation";
import { type } from "../lib/typing";
import { InvoiceDetail } from "./invoice-detail";

// After a beat: on a slow machine, work React scheduled before the last
// unmount still runs here, and it reads `window`.
afterAll(async () => {
  await new Promise((done) => setTimeout(done, 50));
  GlobalRegistrator.unregister();
});

/**
 * One invoice: the document, the money against it, and what can be done.
 *
 * Nothing loaded this screen in a test. The figures in its side card — what
 * was paid, what was credited, what is still due — are the ones a business
 * reads out to a customer on the phone, and the actions offered depend on
 * where the document is, so both are read back here.
 */
function detail(over: Record<string, unknown> = {}) {
  const { invoice: inv, ...rest } = over as { invoice?: object };
  return {
    invoice: {
      id: "inv-1",
      number: "INV-0042",
      kind: "invoice",
      status: "issued",
      currency: "USD",
      contactId: "c1",
      issueDate: "2026-11-02T00:00:00.000Z",
      dueDate: "2026-12-02T00:00:00.000Z",
      subtotalCents: 30_000,
      discountCents: 0,
      discountType: null,
      taxCents: 2_400,
      totalCents: 32_400,
      notes: "Thanks for the work.",
      paymentTerms: "Net 30",
      published: true,
      shareToken: "tok",
      viewCount: 3,
      firstViewedAt: "2026-11-03T12:00:00.000Z",
      lastViewedAt: "2026-11-20T12:00:00.000Z",
      referenceInvoiceId: null,
      ...inv,
    },
    earlyPayment: {
      deadline: null,
      savingCents: 0,
      discountedTotalCents: 0,
      open: false,
    },
    earlyDiscountTakenCents: 0,
    lines: [
      {
        id: "l1",
        description: "Roof survey",
        quantityMilli: 1500,
        unit: "hour",
        unitPriceCents: 20_000,
        taxRateBp: 800,
      },
    ],
    payments: [],
    bands: [{ id: "b1", name: "State tax 8%", rateBp: 800, taxCents: 2_400 }],
    contact: { id: "c1", name: "Harbour Bakery", email: null },
    tags: [],
    paidCents: 0,
    creditedCents: 0,
    balanceDue: 32_400,
    computedStatus: "issued",
    availableCreditCents: 0,
    ...rest,
  };
}

let served: ReturnType<typeof detail> = detail();
let ready = {
  ready: false,
  missing: ["a buyer country"],
  addressedTo: "",
  country: "FR",
  inScope: true,
};
let calls: { url: string; method: string; body?: string }[] = [];
let refuse = "";

const realFetch = globalThis.fetch;
beforeEach(() => {
  calls = [];
  refuse = "";
  served = detail();
  ready = {
    ready: false,
    missing: ["a buyer country"],
    addressedTo: "",
    country: "FR",
    inScope: true,
  };
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    calls.push({ url, method, body: init?.body as string | undefined });
    const path = url.split("?")[0] ?? "";
    let body: unknown = {};
    let status = 200;
    if (refuse && path === refuse) {
      status = 409;
      body = { error: "The books are closed for that day." };
    } else if (path === "/api/invoices/inv-1" && method === "GET") {
      body = served;
    } else if (path === "/api/invoices/inv-1/einvoice") {
      body = ready;
    } else if (path === "/api/einvoice/connection") {
      body = { connection: null };
    } else if (path === "/api/invoices/inv-1/einvoice/submissions") {
      body = { submissions: [] };
    } else if (path === "/api/invoices/inv-1/payments") {
      body = { creditGrantedCents: 1_000 };
    } else if (path === "/api/tags") {
      body = { tags: [] };
    } else if (path.endsWith("/share") || path.endsWith("/portal-link")) {
      body = { url: "http://localhost/p/x" };
    }
    return new Response(JSON.stringify(body), {
      status,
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
  setGrants(undefined);
});

async function settle() {
  await act(async () => {
    await new Promise((done) => setTimeout(done, 30));
  });
}

async function draw(recordId: string | null = "inv-1") {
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
          initial={{
            moduleId: "invoicing",
            recordId: recordId ?? undefined,
            title: "Invoice",
          }}
        >
          <InvoiceDetail />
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

test("the document reads as the customer sees it, with its figures", async () => {
  const { node, stop } = await draw();
  const text = node.textContent ?? "";
  expect(text).toContain("Invoice INV-0042");
  expect(text).toContain("Harbour Bakery");
  expect(text).toContain("Roof survey");
  // 1.5 hours at $200, printed with the decimals it has and no more. To
  // two, a quantity of 1.234 read "1.23" beside a total worked out on 1.234.
  expect(text).toContain("1.5 hour");
  expect(text).not.toContain("1.50 hour");
  expect(text).toContain("$300.00");
  expect(text).toContain("State tax 8%$24.00");
  expect(text).toContain("Total$324.00");
  expect(text).toContain("Still due$324.00");
  expect(text).toContain("Net 30");
  expect(text).toContain("Thanks for the work.");
  expect(text).toContain("3 times, last on Nov 20, 2026");
  expect(text).toContain("Nothing received yet.");
  // Why it cannot go out as a structured e-invoice yet.
  expect(text).toContain(
    "Not yet sendable as a structured e-invoice: a buyer country.",
  );
  stop();
});

test("with no record chosen it says so rather than asking for nothing", async () => {
  const { node, stop } = await draw(null);
  expect(node.textContent).toContain("No invoice selected");
  expect(calls.filter((c) => c.url.includes("undefined"))).toEqual([]);
  stop();
});

test("a draft is issued from here, and cannot be paid yet", async () => {
  served = detail({
    invoice: { status: "draft", published: false, firstViewedAt: null },
    computedStatus: "draft",
  });
  const { node, stop } = await draw();
  expect(node.textContent).toContain("No link sent");
  expect(node.textContent).not.toContain("Still due");
  expect(node.textContent).not.toContain("Payments");
  expect(node.textContent).not.toContain("Credit note");

  await act(async () => button(node, "Issue it")?.click());
  await settle();
  expect(calls).toContainEqual({
    url: "/api/invoices/inv-1/issue",
    method: "POST",
    body: undefined,
  });
  stop();
});

test("a part-paid invoice shows the money against it and offers no void", async () => {
  served = detail({
    payments: [
      {
        id: "p1",
        amountCents: 10_000,
        method: "cash",
        receivedAt: "2026-11-10T00:00:00.000Z",
      },
    ],
    paidCents: 10_000,
    creditedCents: 2_400,
    balanceDue: 20_000,
    computedStatus: "partial",
  });
  const { node, stop } = await draw();
  const text = node.textContent ?? "";
  expect(text).toContain("Paid−$100.00");
  expect(text).toContain("Credited−$24.00");
  expect(text).toContain("Still due$200.00");
  expect(text).toContain("cash");
  expect(text).toContain("Stored as “issued”, but the payments say “partial”");
  expect(button(node, "Void it")).toBeUndefined();
  expect(button(node, "Credit note")).toBeDefined();
  stop();
});

test("recording a payment sends the amount in cents, the method and the reference", async () => {
  const { node, stop } = await draw();
  const amount = node.querySelector<HTMLInputElement>(
    '[aria-label="Amount received"]',
  );
  const ref = node.querySelector<HTMLInputElement>(
    '[aria-label="Payment reference"]',
  );
  if (!amount || !ref) throw new Error("no payment form");
  type(amount, "1,234.56");
  type(ref, "  FT123  ");
  const how = node.querySelector<HTMLSelectElement>(
    '[aria-label="Payment method"]',
  );
  await act(async () => {
    if (!how) return;
    how.value = "card";
    how.dispatchEvent(new Event("change", { bubbles: true }));
  });

  await act(async () => button(node, "Record it")?.click());
  await settle();
  const sent = calls.find(
    (c) => c.url === "/api/invoices/inv-1/payments" && c.method === "POST",
  );
  expect(JSON.parse(sent?.body ?? "{}")).toEqual({
    amountCents: 123_456,
    method: "card",
    receivedAt: null,
    applyEarlyDiscount: false,
    gatewayRef: "FT123",
  });
  // More than owed is held as credit, and the screen says so.
  expect(node.textContent).toContain("$10.00 more than owed");
  stop();
});

test("paid in full fills in the balance", async () => {
  const { node, stop } = await draw();
  act(() => button(node, "Paid in full")?.click());
  expect(
    node.querySelector<HTMLInputElement>('[aria-label="Amount received"]')
      ?.value,
  ).toBe("324.00");
  stop();
});

test("an early payment can take its discount, at the discounted total", async () => {
  served = detail({
    earlyPayment: {
      deadline: "2026-11-12T00:00:00.000Z",
      savingCents: 648,
      discountedTotalCents: 31_752,
      open: true,
    },
  });
  const { node, stop } = await draw();
  expect(node.textContent).toContain("They paid early — take $6.48 off");
  const box = [...node.querySelectorAll<HTMLInputElement>("label input")].find(
    (i) => i.type === "checkbox",
  );
  act(() => box?.click());
  expect(
    node.querySelector<HTMLInputElement>('[aria-label="Amount received"]')
      ?.value,
  ).toBe("317.52");
  stop();
});

test("credit the customer already holds can be applied", async () => {
  served = detail({ availableCreditCents: 5_000 });
  const { node, stop } = await draw();
  expect(node.textContent).toContain("$50.00 of credit");
  await act(async () => button(node, "Apply it")?.click());
  await settle();
  expect(calls.some((c) => c.url === "/api/invoices/inv-1/apply-credit")).toBe(
    true,
  );
  stop();
});

test("a refused action says why", async () => {
  refuse = "/api/invoices/inv-1/void";
  const { node, stop } = await draw();
  await act(async () => button(node, "Void it")?.click());
  await settle();
  expect(node.textContent).toContain("The books are closed for that day.");
  stop();
});

/**
 * A credit note is asked about, with its amount and its customer.
 *
 * "Credit note" was one press: the whole invoice credited, a numbered
 * document in the books, no question. It says what it will do first, and
 * takes a smaller amount, which the route always accepted.
 */
test("a credit note asks first, says how much and to whom, and takes a part", async () => {
  const { node, stop } = await draw();
  const credits = () =>
    calls.filter((c) => c.url === "/api/invoices/inv-1/credit");
  const ask = async () => {
    await act(async () => button(node, "Credit note")?.click());
    await settle();
    const dialog = document.querySelector("dialog[open]");
    const box = dialog?.querySelector("input");
    if (!dialog || !box) throw new Error("no question was asked");
    return { dialog, box };
  };
  const confirm = async () => {
    await act(async () =>
      button(document.body, "Raise the credit note")?.click(),
    );
    await settle();
  };

  const first = await ask();
  // Nothing yet: the press opened a question.
  expect(credits()).toEqual([]);
  expect(first.dialog.textContent).toContain("the full $324.00");
  expect(first.dialog.textContent).toContain("against INV-0042");
  expect(first.dialog.textContent).toContain(", to Harbour Bakery");
  await confirm();
  expect(credits().length).toBe(1);
  const whole = JSON.parse(credits()[0]?.body ?? "{}").amountCents;
  expect(whole).toBe(32_400);

  // A part of it, typed.
  const second = await ask();
  type(second.box, "12.50");
  await settle();
  expect(document.querySelector("dialog[open]")?.textContent).toContain(
    "$12.50",
  );
  await confirm();
  expect(JSON.parse(credits().at(-1)?.body ?? "{}")).toEqual({
    amountCents: 1_250,
  });

  stop();
});

/**
 * An amount the route will refuse is refused in the dialog it was typed in.
 *
 * $300.00 against $219.95 left, and -5, were both previewed as "This raises
 * a credit note for…" with the button live. Pressing it closed the dialog,
 * and the refusal arrived on the page behind it.
 */
test("a credit note for too much, or for less than nothing, cannot be confirmed", async () => {
  served = detail({ creditedCents: 10_405 });
  const { node, stop } = await draw();
  await act(async () => button(node, "Credit note")?.click());
  await settle();
  const dialog = () => document.querySelector("dialog[open]");
  const box = dialog()?.querySelector("input");
  if (!box) throw new Error("no question was asked");
  const confirm = () => button(document.body, "Raise the credit note");
  expect(confirm()?.disabled).toBe(false);

  for (const [typed, why] of [
    ["300", "That is more than the $219.95 left to credit on INV-0042."],
    ["-5", "A credit note is for an amount above zero."],
    ["0", "A credit note is for an amount above zero."],
  ] as const) {
    type(box, typed);
    await settle();
    expect(dialog()?.textContent).toContain(why);
    // Not announced as though it were about to happen.
    expect(dialog()?.textContent).not.toContain("credit note for");
    expect(confirm()?.disabled).toBe(true);
    await act(async () => confirm()?.click());
  }
  expect(calls.some((c) => c.url.endsWith("/credit"))).toBe(false);
  expect(dialog()).not.toBeNull();

  // And what is left, to the cent, is taken.
  type(box, "219.95");
  await settle();
  expect(dialog()?.textContent).toContain("credit note for $219.95");
  expect(confirm()?.disabled).toBe(false);
  stop();
});

/** The server's own refusal is read where the amount still is. */
test("a credit note the server refuses leaves the dialog open, with the reason", async () => {
  refuse = "/api/invoices/inv-1/credit";
  const { node, stop } = await draw();
  await act(async () => button(node, "Credit note")?.click());
  await settle();
  await act(async () =>
    button(document.body, "Raise the credit note")?.click(),
  );
  await settle();
  const dialog = document.querySelector("dialog[open]");
  expect(dialog?.textContent).toContain("The books are closed for that day.");
  expect(dialog?.querySelector("input")).not.toBeNull();
  stop();
});

/**
 * What is typed is what is credited, or nothing is.
 *
 * "1,50" was read as one dollar, and a credit note for 100 cents went into
 * the books. "1.999" was two dollars, "1,234.56" one, "1e2" a hundred and
 * "5 dollars" five: the box read a float and kept whatever it understood.
 */
test("a credit amount that cannot be read exactly is refused in the dialog", async () => {
  const { node, stop } = await draw();
  await act(async () => button(node, "Credit note")?.click());
  await settle();
  const dialog = () => document.querySelector("dialog[open]");
  const box = dialog()?.querySelector("input");
  if (!box) throw new Error("no question was asked");
  const confirm = () => button(document.body, "Raise the credit note");

  for (const [typed, why] of [
    ["1.999", "An amount has at most two decimal places."],
    ["1e2", "An amount is figures only"],
    ["5 dollars", "An amount is figures only"],
    ["1,2345", "could be read two ways"],
  ] as const) {
    type(box, typed);
    await settle();
    expect(dialog()?.textContent).toContain(why);
    expect(dialog()?.textContent).not.toContain("credit note for");
    expect(confirm()?.disabled).toBe(true);
    await act(async () => confirm()?.click());
  }
  expect(calls.some((c) => c.url.endsWith("/credit"))).toBe(false);

  // A grouped amount is the amount, and a decimal comma is a decimal.
  type(box, "1,234.56");
  await settle();
  expect(dialog()?.textContent).toContain("more than the $324.00 left");
  type(box, "1,50");
  await settle();
  expect(dialog()?.textContent).toContain("credit note for $1.50");
  await act(async () => confirm()?.click());
  await settle();
  const sent = calls.filter((c) => c.url.endsWith("/credit"));
  expect(sent.map((c) => JSON.parse(c.body ?? "{}"))).toEqual([
    { amountCents: 150 },
  ]);
  stop();
});

/**
 * After the server says no, the dialog is still the place to put it right.
 *
 * The refusal stayed above an amount that had since been changed, the hint
 * went on offering to credit what was left before the refusal, and focus had
 * gone to the page behind the modal.
 */
test("after a refusal the dialog rereads the invoice, keeps focus and drops the old reason", async () => {
  refuse = "/api/invoices/inv-1/credit";
  const { node, stop } = await draw();
  await act(async () => button(node, "Credit note")?.click());
  await settle();
  const dialog = () => document.querySelector("dialog[open]");
  const box = dialog()?.querySelector("input");
  if (!box) throw new Error("no question was asked");
  expect(dialog()?.textContent).toContain("credit all $324.00");
  type(box, "300");
  // Somebody else credited part of it while this dialog was open.
  served = detail({ creditedCents: 10_405 });
  (document.activeElement as HTMLElement | null)?.blur();
  await act(async () =>
    button(document.body, "Raise the credit note")?.click(),
  );
  await settle();
  expect(dialog()?.textContent).toContain("The books are closed for that day.");
  expect(dialog()?.textContent).toContain("credit all $219.95");
  expect(dialog()?.contains(document.activeElement)).toBe(true);
  expect(document.activeElement).toBe(box);

  type(box, "20");
  await settle();
  expect(dialog()?.textContent).not.toContain("The books are closed");
  stop();
});

/** The payment box read the same way: "1,50" was a hundred and fifty. */
test("a payment amount that cannot be read exactly is not recorded", async () => {
  const { node, stop } = await draw();
  const amount = node.querySelector<HTMLInputElement>(
    '[aria-label="Amount received"]',
  );
  if (!amount) throw new Error("no payment form");
  const posted = () =>
    calls.filter((c) => c.url.endsWith("/payments") && c.method === "POST");
  for (const typed of ["1e2", "5 dollars", "1.999", "0"]) {
    type(amount, typed);
    await settle();
    expect(button(node, "Record it")?.disabled).toBe(true);
    expect(node.querySelector('[role="alert"]')?.textContent).toBeTruthy();
    await act(async () => button(node, "Record it")?.click());
  }
  expect(posted()).toEqual([]);

  type(amount, "1,50");
  await settle();
  await act(async () => button(node, "Record it")?.click());
  await settle();
  expect(JSON.parse(posted()[0]?.body ?? "{}").amountCents).toBe(150);
  stop();
});

/** A credited invoice can still be sent, and the question does not say "pay". */
test("sending an invoice with nothing due offers a link to view, not to pay", async () => {
  served = detail({
    creditedCents: 32_400,
    balanceDue: 0,
    computedStatus: "credited",
  });
  const { node, stop } = await draw();
  await act(async () => button(node, "Send again")?.click());
  await settle();
  const dialog = document.querySelector("dialog[open]");
  expect(dialog?.textContent).toContain("with a link to view it");
  expect(dialog?.textContent).toContain("Nothing is due on it");
  expect(dialog?.textContent).not.toContain("view and pay");
  stop();
});

/**
 * Nothing left to credit, nothing offered.
 *
 * A fully credited invoice went on offering Credit note, and the dialog it
 * opened asked about "the full $0.00".
 */
test("a fully credited invoice does not offer another credit note", async () => {
  served = detail({ creditedCents: 32_400, computedStatus: "credited" });
  const { node, stop } = await draw();
  const offer = button(node, "Credit note");
  expect(offer?.disabled).toBe(true);
  expect(offer?.title).toBe(
    "INV-0042 is credited in full, so there is nothing left to credit.",
  );
  // Said to a screen reader as well as on hover.
  const said = document.getElementById(
    offer?.getAttribute("aria-describedby") ?? "none",
  );
  expect(said?.textContent).toContain("credited in full");
  await act(async () => offer?.click());
  expect(document.querySelector("dialog[open]")).toBeNull();
  stop();
});

test("sharing and the portal link both post, and say they copied", async () => {
  const { node, stop } = await draw();
  await act(async () => button(node, "Copy a link")?.click());
  await act(async () => button(node, "Copy portal link")?.click());
  await settle();
  expect(node.textContent).toContain("Link copied");
  expect(node.textContent).toContain("Portal link copied");
  expect(calls.map((c) => c.url)).toContain("/api/contacts/c1/portal-link");
  await act(async () => button(node, "Stop sharing")?.click());
  await settle();
  expect(calls.map((c) => c.url)).toContain("/api/invoices/inv-1/unshare");
  stop();
});

/**
 * An invoice a schedule or a subscription emailed before sending gave its
 * page an address: marked shared, with no link anybody could open. It read
 * "Not opened yet" for ever, and offered to stop sharing what was not shared.
 */
test("an invoice emailed before its page had an address says so", async () => {
  served = detail({
    invoice: { published: true, shareToken: null, firstViewedAt: null },
  });
  const { node, stop } = await draw();
  expect(node.textContent).toContain("Sent by email");
  expect(node.textContent).toContain("Its own page is not shared");
  expect(node.textContent).not.toContain("Not opened yet");
  expect(button(node, "Stop sharing")).toBeUndefined();
  // The way to put it up is still there.
  expect(button(node, "Copy a link")).toBeDefined();
  stop();

  // Sent since, it has an address and waits to be opened.
  served = detail({ invoice: { firstViewedAt: null } });
  const now = await draw();
  expect(now.node.textContent).toContain("Not opened yet");
  expect(button(now.node, "Stop sharing")).toBeDefined();
  now.stop();
});

/**
 * An invoice can be emailed from its own screen.
 *
 * The route has sent one since the first packet and no screen called it. It
 * asks first, as a quote does: who it goes to, at what address, for how much.
 */
const withAddress = {
  id: "c1",
  name: "Harbour Bakery",
  email: "ap@harbour.test",
};
const sends = () =>
  calls.filter((c) => c.method === "POST" && c.url.endsWith("/send"));

test("sending an invoice asks first, naming the address it goes to", async () => {
  served = detail({
    contact: withAddress,
    invoice: { published: false, shareToken: null, firstViewedAt: null },
  });
  const { node, stop } = await draw();
  await act(async () => button(node, "Send it")?.click());
  await settle();
  const dialog = document.querySelector("dialog[open]") as Element;
  expect(sends()).toEqual([]);
  expect(dialog.textContent).toContain("Send INV-0042?");
  expect(dialog.textContent).toContain("$324.00");
  expect(dialog.textContent).toContain("to Harbour Bakery at ap@harbour.test");
  // Issued, so nothing about a draft.
  expect(dialog.querySelector("[data-draft-note]")).toBeNull();
  await act(async () => button(dialog, "Send it")?.click());
  await settle();
  expect(sends().map((c) => c.url)).toEqual(["/api/invoices/inv-1/send"]);
  expect(document.querySelector("dialog[open]")).toBeNull();
  stop();
});

test("an invoice for somebody with no address cannot be confirmed for sending", async () => {
  served = detail({ invoice: { published: false, shareToken: null } });
  const { node, stop } = await draw();
  await act(async () => button(node, "Send it")?.click());
  await settle();
  const dialog = document.querySelector("dialog[open]") as Element;
  expect(dialog.textContent).toContain(
    "There is no email address on file for Harbour Bakery.",
  );
  expect(button(dialog, "Send it")?.disabled).toBe(true);
  await act(async () => button(dialog, "Send it")?.click());
  expect(sends()).toEqual([]);
  stop();
});

test("somebody who may not send sees the button dimmed, and nothing is asked", async () => {
  setGrants({ invoicing: ["read"] }, ["invoicing"]);
  served = detail({
    contact: withAddress,
    invoice: { published: false, shareToken: null },
  });
  const { node, stop } = await draw();
  const send = button(node, "Send it");
  expect(send?.disabled).toBe(true);
  await act(async () => send?.click());
  expect(document.querySelector("dialog[open]")).toBeNull();
  expect(calls.every((c) => c.method === "GET")).toBe(true);
  stop();
});

test("a shared invoice is sent again and prints; a void one is not sent", async () => {
  served = detail({ contact: withAddress });
  const { node, stop } = await draw();
  expect(button(node, "Send it")).toBeUndefined();
  expect(button(node, "Send again")).toBeDefined();
  // The customer's page is the copy that prints.
  const print = [...node.querySelectorAll("a")].find(
    (a) => a.textContent === "Print or save as PDF",
  );
  expect(print?.getAttribute("href")).toBe("/share/invoice/tok");
  stop();

  // Not shared, so no page to print. And a draft is not sent: the route
  // refuses it, so the button is dimmed and says what to do first.
  served = detail({
    contact: withAddress,
    invoice: { status: "draft", published: false, shareToken: null },
  });
  const draft = await draw();
  expect(draft.node.textContent).not.toContain("Print or save as PDF");
  const dimmed = button(draft.node, "Send it");
  expect(dimmed?.disabled).toBe(true);
  expect(
    document.getElementById(dimmed?.getAttribute("aria-describedby") ?? "none")
      ?.textContent,
  ).toBe("Issue it first, then send it");
  await act(async () => dimmed?.click());
  await settle();
  expect(document.querySelector("dialog[open]")).toBeNull();
  expect(sends()).toEqual([]);
  draft.stop();

  // The route refuses a void invoice, so it is not offered.
  served = detail({ contact: withAddress, invoice: { status: "void" } });
  const gone = await draw();
  expect(button(gone.node, "Send it")).toBeUndefined();
  expect(button(gone.node, "Send again")).toBeUndefined();
  gone.stop();
});

test("a ready document offers the structured downloads", async () => {
  ready = { ...ready, ready: true, missing: [] };
  const { node, stop } = await draw();
  expect(button(node, "E-invoice (XML)")).toBeDefined();
  expect(button(node, "Peppol XML")).toBeDefined();
  expect(node.textContent).not.toContain("Not yet sendable");
  stop();
});

test("a credit note is never paid against", async () => {
  served = detail({ invoice: { kind: "credit_note" } });
  const { node, stop } = await draw();
  expect(node.textContent).toContain("Credit note INV-0042");
  expect(node.textContent).not.toContain("Record a payment");
  stop();
});
