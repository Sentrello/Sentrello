import { GlobalRegistrator } from "@happy-dom/global-registrator";

GlobalRegistrator.register({ url: "http://localhost/" });
(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

import { afterAll, afterEach, expect, test } from "bun:test";
import { act } from "react";
import { type } from "../../apps/web/src/lib/typing";
import {
  button,
  choose,
  draw,
  field,
  installRuntime,
  press,
  Refusal,
  serve,
  settle,
} from "./module-screen";

installRuntime();
await import("../modules/mod-shop/ui/src/index");

// After a beat: on a slow machine, work React scheduled before the last
// unmount still runs here, and it reads `window`.
afterAll(async () => {
  await new Promise((done) => setTimeout(done, 50));
  GlobalRegistrator.unregister();
});

/**
 * The shop's screens, as somebody running a shop reads them.
 *
 * Two of them were wrong in ways only a drawn screen shows. The categories
 * screen read one of the two lists its route answers with, so every
 * collection a shop had made sat under "None yet." beside the form that had
 * just made it. And a price set in a second currency carried the first
 * one's struck-through "was" price with it, in the wrong money.
 */
let server = serve({});
afterEach(() => server.restore());

/** What a request sent, parsed. */
const sent = (path: string, method?: string) => {
  const call = server.calls.find(
    (c) =>
      c.path === path && (method ? c.method === method : c.method !== "GET"),
  );
  return call?.body === undefined ? undefined : JSON.parse(call.body);
};

const labelled = <T extends Element = HTMLInputElement>(label: string) => {
  const found = document.querySelector<T & Element>(`[aria-label="${label}"]`);
  if (!found) throw new Error(`nothing labelled ${label}`);
  return found as T;
};

/**
 * Types into a box that saves when it is left, and leaves it. These boxes
 * hold their own value (`defaultValue`), so there is no onChange for
 * `type()` to drive; React hears the leaving as `focusout`.
 */
async function blur(box: HTMLInputElement, value: string) {
  box.value = value;
  await act(async () => {
    box.dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
  });
  await settle();
}

// --- the dashboard -----------------------------------------------------------

test("the dashboard shows the figures, the months, what waits and what sells", async () => {
  server = serve({
    "/api/shop/dashboard": {
      figures: [
        { label: "Taken this month", value: 123_450, kind: "money" },
        { label: "Orders", value: 7, kind: "count" },
      ],
      months: [
        { month: "2026-10", soldCents: 50_000 },
        { month: "2026-11", soldCents: 123_450 },
      ],
      waiting: [
        {
          id: "o1",
          number: "S-1001",
          customerName: "Marion Cole",
          totalCents: 4_500,
          currency: "USD",
          placedAt: "2026-11-30T00:00:00.000Z",
        },
      ],
      best: [{ name: "Beeswax candle", soldCents: 90_000, units: 30 }],
    },
  });
  const screen = await draw("shop-dashboard");
  const text = screen.text();
  expect(text).toContain("$1,234.50");
  expect(text).toContain("Taken by month");
  expect(text).toContain("S-1001");
  expect(text).toContain("Marion Cole");
  expect(text).toContain("$45.00");
  expect(text).toContain("Beeswax candle");
  expect(text).toContain("$900.00");
  screen.stop();
});

test("a new shop's dashboard says nothing is waiting and nothing has sold", async () => {
  server = serve({
    "/api/shop/dashboard": { figures: [], months: [], waiting: [], best: [] },
  });
  const screen = await draw("shop-dashboard");
  expect(screen.text()).toContain("Nothing waiting.");
  expect(screen.text()).toContain("Nothing sold yet in the last six months.");
  expect(screen.text()).not.toContain("Taken by month");
  screen.stop();
});

// --- products ----------------------------------------------------------------

const candle = {
  id: "p1",
  name: "Beeswax candle",
  slug: "beeswax-candle",
  description: null,
  status: "draft",
  kind: "physical",
  productTypeId: "t1",
  categoryId: null,
  taxClassId: null,
  weightGrams: null,
  externalCheckoutUrl: null,
  seoTitle: null,
  seoDescription: null,
  collectionIds: [],
  media: [],
  attributes: [],
  variants: [
    {
      id: "v1",
      name: "Small",
      sku: "BC-S",
      barcode: null,
      priceCents: 1_200,
      costCents: null,
      stock: 4,
      onHand: 4,
      trackStock: true,
      active: true,
      prices: [],
    },
    {
      id: "v2",
      name: "Large",
      sku: "BC-L",
      priceCents: 2_400,
      stock: 3,
      onHand: 3,
      trackStock: true,
      active: true,
    },
  ],
};

const colour = {
  id: "a1",
  name: "Colour",
  slug: "colour",
  inputType: "dropdown",
  unit: null,
  filterable: true,
  values: [
    { id: "red", name: "Red", swatch: "#c00", position: 0 },
    { id: "blue", name: "Blue", swatch: null, position: 1 },
  ],
};
const scent = {
  id: "a2",
  name: "Scent",
  slug: "scent",
  inputType: "text",
  unit: null,
  filterable: false,
  values: [],
};

const catalogue = {
  // The shop's own currency, which every price on these screens is in.
  "/api/shop/settings": { settings: { currency: "USD" } },
  "/api/shop/products": { products: [candle], total: 1 },
  "/api/shop/categories": {
    categories: [
      {
        id: "c1",
        kind: "category",
        name: "Candles",
        slug: "candles",
        description: null,
        parentId: null,
        position: 0,
      },
    ],
    collections: [
      {
        id: "k1",
        kind: "collection",
        name: "Winter",
        slug: "winter",
        description: null,
        parentId: null,
        position: 0,
      },
    ],
  },
  "/api/shop/attributes": { attributes: [colour, scent] },
  "/api/shop/product-types": {
    productTypes: [
      {
        id: "t1",
        name: "Candle",
        slug: "candle",
        kind: "physical",
        hasVariants: true,
        attributes: [
          { attributeId: "a1", scope: "variant", required: false, position: 0 },
          { attributeId: "a2", scope: "product", required: true, position: 1 },
        ],
      },
    ],
  },
  "/api/shop/tax": {
    classes: [{ id: "x1", name: "Reduced", isDefault: false, rates: [] }],
  },
};

test("the product list shows each price and how many are on the shelf", async () => {
  server = serve(catalogue);
  const screen = await draw("shop-products");
  const text = screen.text();
  expect(text).toContain("Beeswax candle");
  expect(text).toContain("/beeswax-candle · 2 variants");
  expect(text).toContain("$12.00");
  // Seven across both sizes, not the first size's four.
  expect(screen.node.querySelector("tbody")?.textContent).toContain("7");
  expect(text).toContain("1 product");
  screen.stop();
});

/**
 * A price is in the shop's currency, not the business's.
 *
 * A shop can trade in a currency its business does not. The list printed a
 * price with no currency named, which is the business's: "$100.00" for a
 * US-dollar shop under a Canadian business, beside a till charging US$100.00.
 */
test("the product list prices in the shop's currency", async () => {
  server = serve({
    ...catalogue,
    "/api/shop/settings": { settings: { currency: "EUR" } },
  });
  const screen = await draw("shop-products");
  expect(screen.text()).toContain("€12.00");
  expect(screen.text()).not.toContain("$12.00");
  screen.stop();
});

test("ticking products offers publishing them, and publishing patches each", async () => {
  server = serve({ ...catalogue, "PATCH /api/shop/products/p1": {} });
  const screen = await draw("shop-products");
  await act(async () =>
    labelled<HTMLInputElement>("Choose Beeswax candle").click(),
  );
  expect(screen.text()).toContain("1 chosen");
  await press("Publish", screen.node);
  expect(sent("/api/shop/products/p1", "PATCH")).toEqual({
    status: "published",
  });
  screen.stop();
});

test("an empty catalogue says what a product needs", async () => {
  server = serve({
    ...catalogue,
    "/api/shop/products": { products: [], total: 0 },
  });
  const screen = await draw("shop-products");
  expect(screen.text()).toContain("Nothing for sale yet");
  expect(screen.text()).toContain("A product needs a name and a price.");
  screen.stop();
});

test("a new product is sent in cents, with its stock and its kind", async () => {
  server = serve({
    ...catalogue,
    "/api/shop/products": { products: [], total: 0 },
    "POST /api/shop/products": { product: { id: "p9" } },
  });
  const screen = await draw("shop-products");
  await press("New product");
  expect(button("Create as draft", screen.node)?.disabled).toBe(true);
  type(field("Name", screen.node), "Tea light");
  type(field("Price", screen.node), "3.50");
  type(field("Cost", screen.node), "1.10");
  type(field("In stock", screen.node), "40");
  choose(field<HTMLSelectElement>("Kind", screen.node), "digital");
  choose(field<HTMLSelectElement>("Kind of thing", screen.node), "t1");
  await press("Create as draft", screen.node);
  expect(sent("/api/shop/products", "POST")).toEqual({
    name: "Tea light",
    priceCents: 350,
    costCents: 110,
    kind: "digital",
    productTypeId: "t1",
    stockQty: 40,
  });
  screen.stop();
});

test("a product's page saves its details and its facts together", async () => {
  server = serve({ ...catalogue, "PATCH /api/shop/products/p1": {} });
  const screen = await draw("shop-products");
  await press("Beeswax candle", screen.node);
  const text = screen.text();
  expect(text).toContain("/beeswax-candle · draft");
  expect(text).toContain("What it is");
  expect(text).toContain("Build the variants");
  expect(button("Save", screen.node)?.disabled).toBe(true);

  type(field("Name", screen.node), "Beeswax pillar");
  choose(field<HTMLSelectElement>("Status", screen.node), "published");
  choose(field<HTMLSelectElement>("Category", screen.node), "c1");
  choose(field<HTMLSelectElement>("Tax class", screen.node), "x1");
  type(field("Scent", screen.node), "Honey");
  type(field("Weight in grams", screen.node), "heavy");
  expect(screen.text()).toContain("A weight is a number of grams.");
  expect(button("Save", screen.node)?.disabled).toBe(true);
  type(field("Weight in grams", screen.node), "250");
  await press("Save", screen.node);
  expect(sent("/api/shop/products/p1", "PATCH")).toMatchObject({
    name: "Beeswax pillar",
    status: "published",
    categoryId: "c1",
    taxClassId: "x1",
    weightGrams: 250,
    externalCheckoutUrl: null,
    attributes: [{ attributeId: "a2", value: "Honey" }],
  });
  screen.stop();
});

test("ticking a collection files the product in it at once", async () => {
  server = serve({ ...catalogue, "PUT /api/shop/products/p1/collections": {} });
  const screen = await draw("shop-products");
  await press("Beeswax candle", screen.node);
  const winter = [...screen.node.querySelectorAll("label")].find(
    (l) => l.textContent === "Winter",
  );
  await act(async () => winter?.querySelector("input")?.click());
  await settle();
  expect(sent("/api/shop/products/p1/collections", "PUT")).toEqual({
    collectionIds: ["k1"],
  });
  screen.stop();
});

test("building variants counts what will be made and sends the ticks", async () => {
  server = serve({
    ...catalogue,
    "POST /api/shop/products/p1/generate-variants": {},
  });
  const screen = await draw("shop-products");
  await press("Beeswax candle", screen.node);
  expect(screen.text()).toContain("Nothing ticked yet.");
  for (const name of ["Red", "Blue"]) {
    const box = [...screen.node.querySelectorAll("label")]
      .find((l) => l.textContent === name)
      ?.querySelector("input");
    await act(async () => box?.click());
  }
  expect(screen.text()).toContain("2 things to sell");
  type(field("Price for new ones", screen.node), "15");
  await press("Build variants", screen.node);
  expect(sent("/api/shop/products/p1/generate-variants")).toEqual({
    attributes: [{ attributeId: "a1", valueIds: ["red", "blue"] }],
    priceCents: 1_500,
  });
  screen.stop();
});

test("a barcode scanned in and a cost typed in are each saved on their own", async () => {
  server = serve({ ...catalogue, "PATCH /api/shop/variants/v1": {} });
  const screen = await draw("shop-products");
  await press("Beeswax candle", screen.node);
  await blur(labelled("Barcode of Small"), "5012345678900");
  await blur(labelled("Cost of Small"), "4.25");
  const patches = server.calls
    .filter((c) => c.path === "/api/shop/variants/v1")
    .map((c) => JSON.parse(c.body ?? "{}"));
  expect(patches).toEqual([{ barcode: "5012345678900" }, { costCents: 425 }]);
  screen.stop();
});

test("a second currency's price does not carry the first one's was-price", async () => {
  server = serve({ ...catalogue, "PUT /api/shop/variants/v1/prices": {} });
  const screen = await draw("shop-products");
  await press("Beeswax candle", screen.node);
  const prices = [...screen.node.querySelectorAll("button")].find(
    (b) => b.textContent === "Prices",
  );
  await act(async () => prices?.click());
  expect(screen.text()).toContain("None, so it is sold at $12.00 everywhere.");
  const panel = screen.node;
  const boxes = () =>
    [...panel.querySelectorAll("label")].filter((l) =>
      ["Currency", "Price", "Was"].includes(
        l.querySelector("span")?.textContent ?? "",
      ),
    );
  const box = (name: string) =>
    boxes()
      .filter((l) => l.querySelector("span")?.textContent === name)
      .at(-1)
      ?.querySelector("input") as HTMLInputElement;
  type(box("Currency"), "eur");
  type(box("Price"), "11");
  type(box("Was"), "14");
  await press("Set", panel);
  type(box("Currency"), "GBP");
  type(box("Price"), "10");
  await press("Set", panel);
  const puts = server.calls
    .filter((c) => c.path === "/api/shop/variants/v1/prices")
    .map((c) => JSON.parse(c.body ?? "{}"));
  expect(puts).toEqual([
    { currency: "EUR", priceCents: 1_100, compareAtCents: 1_400 },
    { currency: "GBP", priceCents: 1_000, compareAtCents: null },
  ]);
  screen.stop();
});

test("a price already set in another currency is listed, and removed by its code", async () => {
  const priced = {
    ...candle,
    variants: [
      {
        ...candle.variants[0],
        prices: [
          { currency: "EUR", priceCents: 1_100 },
          { currency: "GBP", priceCents: 990 },
        ],
      },
      candle.variants[1],
    ],
  };
  server = serve({
    ...catalogue,
    "/api/shop/products": { products: [priced], total: 1 },
    "PUT /api/shop/variants/v1/prices": (call: { body?: string }) =>
      JSON.parse(call.body ?? "{}").currency === "USD"
        ? new Refusal(400, "USD is the shop's own currency; set it above.")
        : {},
  });
  const screen = await draw("shop-products");
  await press("Beeswax candle", screen.node);
  const prices = [...screen.node.querySelectorAll("button")].find(
    // Counted once there are any, so it is told from the other variant's.
    (b) => b.textContent === "Prices (2)",
  );
  await act(async () => prices?.click());
  const text = screen.text();
  expect(text).toContain("Small in other currencies");
  expect(text).toContain("EUR11.00");
  expect(text).toContain("GBP9.90");
  expect(text).not.toContain("None, so it is sold at");

  await act(async () => labelled<HTMLElement>("Remove the GBP price").click());
  await settle();
  // Null is what takes it away, so the variant's own price applies again.
  expect(sent("/api/shop/variants/v1/prices", "PUT")).toEqual({
    currency: "GBP",
    priceCents: null,
  });

  // Three letters or nothing is sent, and the server's reason is shown.
  const currency = field("Currency", screen.node);
  type(currency, "us");
  type(field("Price", screen.node), "13");
  expect(button("Set", screen.node)?.disabled).toBe(true);
  type(currency, "usd");
  await press("Set", screen.node);
  expect(
    server.calls
      .filter((c) => c.method === "PUT")
      .map((c) => JSON.parse(c.body ?? "{}").currency),
  ).toEqual(["GBP", "USD"]);
  expect(screen.text()).toContain(
    "USD is the shop's own currency; set it above.",
  );
  screen.stop();
});

test("putting a variant on presale sends the date, the limit and the note", async () => {
  server = serve({ ...catalogue, "PATCH /api/shop/variants/v1": {} });
  const screen = await draw("shop-products");
  await press("Beeswax candle", screen.node);
  const open = [...screen.node.querySelectorAll("button")].find(
    (b) => b.textContent === "Availability",
  );
  await act(async () => open?.click());
  choose(field<HTMLSelectElement>("On presale", screen.node), "yes");
  type(field("Until", screen.node), "2027-03-14");
  type(field("How many", screen.node), "50");
  type(field("What the buyer is told", screen.node), "Ships in March");
  choose(
    field<HTMLSelectElement>("Sell it when there is none left", screen.node),
    "yes",
  );
  const save = [...screen.node.querySelectorAll("button")].filter(
    (b) => b.textContent === "Save",
  );
  await act(async () => save.at(-1)?.click());
  await settle();
  expect(sent("/api/shop/variants/v1", "PATCH")).toEqual({
    preorder: true,
    preorderEndsAt: "2027-03-14T00:00:00.000Z",
    preorderLimit: 50,
    preorderNote: "Ships in March",
    allowBackorder: true,
  });
  screen.stop();
});

test("a recipe adds a component by what it is called", async () => {
  server = serve({
    ...catalogue,
    "/api/shop/variants/v1/recipe": (call: { method: string }) =>
      call.method === "GET"
        ? {
            recipe: [
              {
                componentVariantId: "v2",
                quantity: 2,
                name: "Beeswax candle — Large",
              },
            ],
          }
        : {},
  });
  const screen = await draw("shop-products");
  await press("Beeswax candle", screen.node);
  const open = [...screen.node.querySelectorAll("button")].find(
    (b) => b.textContent === "Made of",
  );
  await act(async () => open?.click());
  await settle();
  expect(screen.text()).toContain("Small is made of");
  // Neither itself nor what is already in it is offered.
  const pick = field<HTMLSelectElement>("Add a component", screen.node);
  expect([...pick.options].map((o) => o.value)).toEqual([""]);
  await press(
    "Remove",
    labelled<HTMLElement>("Remove Beeswax candle — Large from this bundle")
      .parentElement ?? undefined,
  );
  expect(sent("/api/shop/variants/v1/recipe", "PUT")).toEqual({ recipe: [] });
  screen.stop();
});

// --- types and attributes ---------------------------------------------------

test("attributes and product types are listed, added and given choices", async () => {
  server = serve({
    ...catalogue,
    "POST /api/shop/attributes": {},
    "POST /api/shop/attributes/a1/values": {},
    "POST /api/shop/product-types": {},
    "PUT /api/shop/product-types/t1/attributes": {},
    "DELETE /api/shop/attributes/a2": {},
  });
  const screen = await draw("shop-types");
  const text = screen.text();
  expect(text).toContain("Red, Blue");
  expect(text).toContain("has variants");
  expect(text).toContain("Colour (variants), Scent");

  type(field("Name", screen.node), "Size");
  type(field("Choices", screen.node), "S, M, , L");
  await press("Add attribute", screen.node);
  expect(sent("/api/shop/attributes", "POST")).toEqual({
    name: "Size",
    inputType: "dropdown",
    values: ["S", "M", "L"],
  });

  const add = labelled<HTMLInputElement>("Add a choice to Colour");
  type(add, "Green");
  await act(async () => add.form?.requestSubmit());
  await settle();
  expect(sent("/api/shop/attributes/a1/values")).toEqual({ name: "Green" });

  await act(async () =>
    labelled<HTMLButtonElement>("Remove the Scent attribute").click(),
  );
  await settle();
  expect(
    server.calls.some(
      (c) => c.method === "DELETE" && c.path === "/api/shop/attributes/a2",
    ),
  ).toBe(true);

  const names = [...screen.node.querySelectorAll("label")].filter(
    (l) => l.querySelector("span")?.textContent === "Name",
  );
  type(names.at(-1)?.querySelector("input") as HTMLInputElement, "Print");
  choose(field<HTMLSelectElement>("Sold as", screen.node), "single");
  await press("Add type", screen.node);
  expect(sent("/api/shop/product-types", "POST")).toEqual({
    name: "Print",
    hasVariants: false,
  });

  const edit = screen.node.querySelector<HTMLButtonElement>("[aria-expanded]");
  await act(async () => edit?.click());
  choose(labelled<HTMLSelectElement>("How Scent is used"), "none");
  await press("Save attributes", screen.node);
  expect(sent("/api/shop/product-types/t1/attributes", "PUT")).toEqual({
    attributes: [{ attributeId: "a1", scope: "variant" }],
  });
  screen.stop();
});

// --- categories --------------------------------------------------------------

test("collections are listed beside categories, as the route answers them", async () => {
  server = serve({
    ...catalogue,
    "POST /api/shop/categories": {},
    "PATCH /api/shop/categories/c1": {},
    "DELETE /api/shop/categories/k1": {},
  });
  const screen = await draw("shop-categories");
  expect(labelled<HTMLInputElement>("Rename Candles").value).toBe("Candles");
  // The collection the route answered with, under its own heading.
  expect(labelled<HTMLInputElement>("Rename Winter").value).toBe("Winter");
  expect(screen.text()).toContain("/winter");

  await blur(labelled("Rename Candles"), "Pillar candles");
  expect(sent("/api/shop/categories/c1", "PATCH")).toEqual({
    name: "Pillar candles",
  });

  type(field("Name", screen.node), "Gifts");
  choose(field<HTMLSelectElement>("Which", screen.node), "collection");
  await press("Add", screen.node);
  expect(sent("/api/shop/categories", "POST")).toEqual({
    name: "Gifts",
    kind: "collection",
  });

  await act(async () =>
    labelled<HTMLButtonElement>("Remove the Winter collection").click(),
  );
  expect(document.body.textContent).toContain(
    "Any sale aimed at it quietly stops applying",
  );
  await press("Remove it");
  expect(
    server.calls.some(
      (c) => c.method === "DELETE" && c.path === "/api/shop/categories/k1",
    ),
  ).toBe(true);
  screen.stop();
});

test("a shop with no categories says so under each heading", async () => {
  server = serve({
    "/api/shop/categories": { categories: [], collections: [] },
  });
  const screen = await draw("shop-categories");
  expect(screen.text().match(/None yet\./g)).toHaveLength(2);
  screen.stop();
});

// --- discounts ---------------------------------------------------------------

const discounts = {
  // The shop's own currency, which every price on these screens is in.
  "/api/shop/settings": { settings: { currency: "USD" } },
  "/api/shop/discounts": {
    discounts: [
      {
        id: "d1",
        code: null,
        kind: "percent",
        value: 1_250,
        collectionId: "k1",
        minSubtotalCents: 0,
        startsAt: null,
        endsAt: null,
        maxRedemptions: null,
        redemptions: 3,
        active: true,
      },
      {
        id: "d2",
        code: "WINTER5",
        kind: "fixed",
        value: 500,
        collectionId: "gone",
        minSubtotalCents: 2_000,
        startsAt: null,
        endsAt: null,
        maxRedemptions: 100,
        redemptions: 12,
        active: false,
      },
      {
        id: "d3",
        code: "POSTFREE",
        kind: "shipping",
        value: 0,
        collectionId: null,
        minSubtotalCents: 0,
        startsAt: null,
        endsAt: null,
        maxRedemptions: null,
        redemptions: 0,
        active: true,
      },
    ],
  },
  "/api/shop/categories": catalogue["/api/shop/categories"],
};

test("sales and codes are told apart, with what each is worth and on what", async () => {
  server = serve({ ...discounts, "PATCH /api/shop/discounts/d2": {} });
  const screen = await draw("shop-discounts");
  const text = screen.text();
  expect(text).toContain("12.50%");
  expect(text).toContain("Winter");
  expect(text).toContain("WINTER5");
  expect(text).toContain("$5.00");
  expect(text).toContain("a collection that has gone");
  expect(text).toContain("Free delivery");

  await act(async () =>
    labelled<HTMLButtonElement>("Switch on WINTER5").click(),
  );
  await settle();
  expect(sent("/api/shop/discounts/d2", "PATCH")).toEqual({ active: true });
  screen.stop();
});

test("a new code is sent in hundredths of a percent; a sale is the same with no code", async () => {
  server = serve({
    ...discounts,
    "/api/shop/discounts": { discounts: [] },
    "POST /api/shop/discounts": {},
  });
  const screen = await draw("shop-discounts");
  expect(screen.text()).toContain("No sale running");
  expect(screen.text()).toContain("No codes yet");
  type(field("Code", screen.node), "SPRING");
  type(field("Percent", screen.node), "15");
  type(field("Spend at least", screen.node), "30");
  type(field("Times it can be used", screen.node), "50");
  choose(field<HTMLSelectElement>("What it applies to", screen.node), "k1");
  await press("Add code", screen.node);
  const posts = () =>
    server.calls
      .filter((c) => c.method === "POST")
      .map((c) => JSON.parse(c.body ?? "{}"));
  expect(posts()[0]).toEqual({
    code: "SPRING",
    kind: "percent",
    value: 1_500,
    minSubtotalCents: 3_000,
    collectionId: "k1",
    maxRedemptions: 50,
  });
  choose(field<HTMLSelectElement>("What it does", screen.node), "fixed");
  type(field("Amount", screen.node), "4.99");
  await press("Start a sale instead", screen.node);
  expect(posts()[1]).toMatchObject({ code: null, kind: "fixed", value: 499 });
  screen.stop();
});

/**
 * A blank box is answered by the form, in the form's words.
 *
 * "Start a sale instead" with Percent empty went to the server and came back
 * "value must be basis points (1000 is 10%)"; with Amount empty, "value must
 * be integer cents". Neither is a thing the person typed or could type.
 */
test("a discount with no percentage or amount is refused before it is sent", async () => {
  server = serve({
    ...discounts,
    "/api/shop/discounts": { discounts: [] },
    "POST /api/shop/discounts": {},
  });
  const screen = await draw("shop-discounts");
  const posts = () => server.calls.filter((c) => c.method === "POST").length;
  await press("Start a sale instead", screen.node);
  expect(screen.text()).toContain("Enter a percentage.");
  type(field("Percent", screen.node), "150");
  await press("Start a sale instead", screen.node);
  expect(screen.text()).toContain("A percentage can't be more than 100.");
  choose(field<HTMLSelectElement>("What it does", screen.node), "fixed");
  type(field("Amount", screen.node), "");
  await press("Start a sale instead", screen.node);
  expect(screen.text()).toContain("Enter an amount.");
  expect(posts()).toBe(0);
  // Free delivery has no figure to ask for.
  choose(field<HTMLSelectElement>("What it does", screen.node), "shipping");
  await press("Start a sale instead", screen.node);
  expect(posts()).toBe(1);
  screen.stop();
});

// --- inventory ---------------------------------------------------------------

const inventory = {
  "/api/shop/warehouses": {
    warehouses: [
      {
        id: "w1",
        name: "The workshop",
        slug: "workshop",
        addressLine1: "1 Mill Lane",
        addressLine2: null,
        city: "Leeds",
        region: null,
        postcode: "LS1 1AA",
        country: "GB",
        email: null,
        collection: false,
        sellable: true,
      },
      {
        id: "w2",
        name: "Repairs",
        slug: "repairs",
        addressLine1: null,
        addressLine2: null,
        city: null,
        region: null,
        postcode: null,
        country: null,
        email: null,
        collection: false,
        sellable: false,
      },
    ],
  },
  "/api/shop/warehouses/w1/stock": {
    stock: [
      {
        stockId: "s1",
        variantId: "v1",
        sku: "BC-S",
        variantName: "Small",
        productName: "Beeswax candle",
        quantity: 4,
        allocated: 4,
        available: 0,
      },
    ],
    total: 1,
  },
  "/api/shop/stock-moves": {
    "stock-moves": [
      {
        id: "m1",
        delta: -2,
        reason: "fulfilment",
        reference: "S-1001",
        note: null,
        createdAt: "2026-11-30T00:00:00.000Z",
        sku: "BC-S",
        productName: "Beeswax candle",
      },
      {
        id: "m2",
        delta: 10,
        reason: "receipt",
        reference: null,
        note: "From the supplier",
        createdAt: "2026-11-29T00:00:00.000Z",
        sku: null,
        productName: "Tea light",
      },
    ],
    total: 2,
  },
};

test("stock says what is claimed, and a recount is sent with what it was", async () => {
  server = serve({ ...inventory, "PUT /api/shop/warehouses/w1/stock": {} });
  const screen = await draw("shop-inventory");
  // The stock is asked for once the places have said which is first.
  await settle();
  const text = screen.text();
  expect(text).toContain("Repairs — not for sale");
  expect(text).toContain("all on orders not yet sent");
  expect(text).toContain("Went out with an order");
  expect(text).toContain("+10");
  expect(text).toContain("From the supplier");
  expect(text).toContain("2 changes");

  type(labelled("Count of Beeswax candle"), "6");
  choose(
    labelled<HTMLSelectElement>("Why the count of Beeswax candle changed"),
    "receipt",
  );
  type(labelled("Note about Beeswax candle"), "Two more poured");
  await press("Save", screen.node.querySelector("tbody") ?? undefined);
  expect(sent("/api/shop/warehouses/w1/stock", "PUT")).toEqual({
    variantId: "v1",
    quantity: 6,
    expectedQuantity: 4,
    reason: "receipt",
    note: "Two more poured",
  });
  screen.stop();
});

test("a place's address is saved as typed, and a new place is named", async () => {
  server = serve({
    ...inventory,
    "PATCH /api/shop/warehouses/w1": {},
    "POST /api/shop/warehouses": {},
  });
  const screen = await draw("shop-inventory");
  // The stock is asked for once the places have said which is first.
  await settle();
  type(field("Email", screen.node), "workshop@shop.test");
  await press("Save", screen.node);
  expect(sent("/api/shop/warehouses/w1", "PATCH")).toMatchObject({
    name: "The workshop",
    email: "workshop@shop.test",
    country: "GB",
  });

  await press("Add a place");
  const names = [...screen.node.querySelectorAll("label")].filter(
    (l) => l.querySelector("span")?.textContent === "Name",
  );
  type(names[0]?.querySelector("input") as HTMLInputElement, "The stall");
  await press("Add", screen.node);
  expect(sent("/api/shop/warehouses", "POST")).toEqual({ name: "The stall" });
  screen.stop();
});

test("an empty place and an empty history each say what will appear", async () => {
  server = serve({
    ...inventory,
    "/api/shop/warehouses/w1/stock": { stock: [], total: 0 },
    "/api/shop/stock-moves": { "stock-moves": [], total: 0 },
  });
  const screen = await draw("shop-inventory");
  // The stock is asked for once the places have said which is first.
  await settle();
  expect(screen.text()).toContain("Nothing counted here yet");
  expect(screen.text()).toContain("Nothing has moved yet");
  screen.stop();
});

// --- orders ------------------------------------------------------------------

const order = {
  id: "o1",
  number: "S-1001",
  status: "paid",
  fulfillmentStatus: "unfulfilled",
  email: "marion@example.test",
  customerName: "Marion Cole",
  currency: "USD",
  totalCents: 5_340,
  placedAt: "2026-11-30T00:00:00.000Z",
  testMode: true,
  rehearsal: false,
};

const orders = {
  "/api/shop/orders": {
    orders: [
      order,
      {
        ...order,
        id: "o2",
        number: "S-1002",
        testMode: false,
        rehearsal: true,
        customerName: null,
      },
    ],
    total: 2,
    totals: { paidCount: 2, paidCents: 10_680, awaiting: 1 },
  },
  "/api/shop/orders/o1": {
    order: {
      ...order,
      shippingAddress: {
        name: "Marion Cole",
        line1: "2 High St",
        city: "York",
        country: "GB",
      },
      billingAddress: null,
      subtotalCents: 4_800,
      shippingCents: 495,
      discountCents: 300,
      discountCode: "WINTER3",
      taxCents: 345,
      paidCents: 5_340,
      refundedCents: 0,
      feeCents: 185,
      shippingName: "Standard post",
      provider: "card",
      providerReference: "ch_123",
      note: null,
    },
    lines: [
      {
        id: "l1",
        name: "Beeswax candle",
        sku: "BC-S",
        quantity: 4,
        unitPriceCents: 1_200,
        taxCents: 345,
        fulfilledQty: 1,
      },
    ],
    fulfillments: [
      {
        id: "f1",
        carrier: "Royal Mail",
        trackingNumber: "RM1",
        trackingUrl: "https://track.example.test/RM1",
        lines: null,
        createdAt: "2026-12-01T00:00:00.000Z",
      },
    ],
    events: [
      {
        id: "e1",
        type: "paid",
        body: "Paid by card",
        createdAt: "2026-11-30T00:00:00.000Z",
      },
    ],
    pricesIncludeTax: false,
  },
};

test("the order list says what was paid, what waits, and which were practice", async () => {
  server = serve(orders);
  const screen = await draw("shop-orders");
  const text = screen.text();
  expect(text).toContain("2 paid · $106.80 · 1 waiting to be sent");
  expect(text).toContain("sandbox");
  expect(text).toContain("practice");
  expect(text).toContain("marion@example.test");
  expect(text).toContain("$53.40");
  screen.stop();
});

test("an order reads its goods, discount, delivery and tax back to the total", async () => {
  server = serve(orders);
  const screen = await draw("shop-orders");
  await act(async () =>
    labelled<HTMLButtonElement>("Open order S-1001").click(),
  );
  await settle();
  const text = screen.text();
  expect(text).toContain("2 High St");
  expect(text).toContain("1/4");
  expect(text).toContain("Goods $48.00");
  expect(text).toContain("Discount (WINTER3) −$3.00");
  expect(text).toContain("Standard post $4.95");
  expect(text).toContain("Tax $3.45");
  expect(text).toContain("Total $53.40");
  expect(text).toContain("$1.85");
  expect(text).toContain("Royal Mail · RM1");
  expect(text).toContain("Paid by card");
  screen.stop();
});

test("an order paid in euros reads in euros, down to the refund it offers", async () => {
  const detail = orders["/api/shop/orders/o1"];
  server = serve({
    ...orders,
    "/api/shop/orders": {
      ...orders["/api/shop/orders"],
      orders: [{ ...order, currency: "EUR" }],
    },
    "/api/shop/orders/o1": {
      ...detail,
      order: { ...detail.order, currency: "EUR", refundedCents: 1_000 },
    },
  });
  const screen = await draw("shop-orders");
  // The takings across the top are the business's own money, already
  // converted by the server, so they stay in dollars.
  expect(screen.text()).toContain("2 paid · $106.80");
  expect(screen.text()).toContain("€53.40");
  await act(async () =>
    labelled<HTMLButtonElement>("Open order S-1001").click(),
  );
  await settle();
  const text = screen.text();
  expect(text).toContain("Goods €48.00");
  expect(text).toContain("Discount (WINTER3) −€3.00");
  expect(text).toContain("Total €53.40");
  expect(text).toContain("€10.00");
  expect(text).toContain("Leave empty to refund all €43.40.");
  expect(text).not.toContain("$48.00");
  await press("Refund", screen.node);
  expect(document.body.textContent).toContain(
    "The whole €43.40 goes back to the buyer.",
  );
  screen.stop();
});

test("part of an order is sent, part refunded, and a note added", async () => {
  server = serve({
    ...orders,
    "POST /api/shop/orders/o1/fulfillments": {},
    "POST /api/shop/orders/o1/refund": {},
    "POST /api/shop/orders/o1/notes": {},
  });
  const screen = await draw("shop-orders");
  await act(async () =>
    labelled<HTMLButtonElement>("Open order S-1001").click(),
  );
  await settle();

  const sending = screen.node.querySelectorAll<HTMLInputElement>(
    'input[inputmode="numeric"]',
  );
  type(sending[0] as HTMLInputElement, "2");
  type(field("Carrier", screen.node), "Royal Mail");
  type(field("Tracking number", screen.node), "RM2");
  await press("Mark sent", screen.node);
  expect(sent("/api/shop/orders/o1/fulfillments")).toEqual({
    carrier: "Royal Mail",
    trackingNumber: "RM2",
    trackingUrl: "",
    lines: [{ lineId: "l1", quantity: 2 }],
  });

  type(field("Refund", screen.node), "10");
  await press("Refund", screen.node);
  expect(document.body.textContent).toContain("$10.00 goes back to the buyer.");
  await press("Refund it");
  expect(sent("/api/shop/orders/o1/refund")).toEqual({ amountCents: 1_000 });

  type(field("Add a note", screen.node), "Rang, Thursday is fine");
  const add = [...screen.node.querySelectorAll("button")].filter(
    (b) => b.textContent === "Add",
  );
  await act(async () => add.at(-1)?.click());
  await settle();
  expect(sent("/api/shop/orders/o1/notes")).toEqual({
    body: "Rang, Thursday is fine",
  });
  screen.stop();
});

test("an unpaid order can be cancelled, and a till sale is refunded at the till", async () => {
  const detail = orders["/api/shop/orders/o1"];
  server = serve({
    ...orders,
    "/api/shop/orders/o1": {
      ...detail,
      order: { ...detail.order, status: "pending", provider: null },
    },
    "POST /api/shop/orders/o1/cancel": {},
  });
  const screen = await draw("shop-orders");
  await act(async () =>
    labelled<HTMLButtonElement>("Open order S-1001").click(),
  );
  await settle();
  expect(screen.text()).toContain(
    "Taken at the till, so it is refunded from the till.",
  );
  expect(screen.text()).not.toContain("Mark sent");
  await press("Cancel the order", screen.node);
  await press("Cancel it");
  expect(
    server.calls.some((c) => c.path === "/api/shop/orders/o1/cancel"),
  ).toBe(true);
  screen.stop();
});

test("no orders says when they arrive", async () => {
  server = serve({ "/api/shop/orders": { orders: [], total: 0 } });
  const screen = await draw("shop-orders");
  expect(screen.text()).toContain("No orders yet");
  expect(screen.text()).toContain("0 paid");
  screen.stop();
});

// --- customers ---------------------------------------------------------------

test("customers are worked out from orders, and one opens on what they bought", async () => {
  server = serve({
    "/api/shop/customers": {
      customers: [
        {
          email: "marion@example.test",
          name: "Marion",
          contactId: "c1",
          contactName: "Marion Cole",
          orders: 3,
          spentCents: 12_300,
          currency: "USD",
          firstOrderAt: "2026-09-01T00:00:00.000Z",
          lastOrderAt: "2026-11-30T00:00:00.000Z",
          hasAccount: true,
          lastSignInAt: null,
        },
      ],
      total: 1,
    },
    "/api/shop/customers/marion%40example.test": {
      customer: {
        email: "marion@example.test",
        name: "Marion",
        contactId: "c1",
        contactName: "Marion Cole",
        orders: 3,
        spentCents: 12_300,
        currency: "USD",
        firstOrderAt: "2026-09-01T00:00:00.000Z",
        lastOrderAt: "2026-11-30T00:00:00.000Z",
        hasAccount: true,
        lastSignInAt: null,
      },
      orders: [
        {
          id: "o1",
          number: "S-1001",
          status: "refunded",
          fulfillmentStatus: "fulfilled",
          currency: "USD",
          totalCents: 4_100,
          paidCents: 4_100,
          refundedCents: 1_000,
          placedAt: "2026-11-30T00:00:00.000Z",
        },
      ],
    },
  });
  const screen = await draw("shop-customers");
  expect(screen.text()).toContain("Marion Cole");
  expect(screen.text()).toContain("$123.00");
  await press("Marion Cole", screen.node);
  const text = screen.text();
  expect(text).toContain("What they have bought");
  expect(text).toContain("S-1001");
  expect(text).toContain("$41.00");
  expect(text).toContain("$10.00");
  await press("Back to customers", screen.node);
  expect(screen.text()).not.toContain("What they have bought");
  screen.stop();
});

test("a shop nobody has bought from says where customers come from", async () => {
  server = serve({ "/api/shop/customers": { customers: [], total: 0 } });
  const screen = await draw("shop-customers");
  expect(screen.text()).toContain("Nobody has bought yet");
  screen.stop();
});

// --- where it sells ----------------------------------------------------------

const selling = {
  // The shop's own currency, which every price on these screens is in.
  "/api/shop/settings": { settings: { currency: "USD" } },
  "/api/shop/shipping": {
    zones: [
      {
        id: "z1",
        name: "United Kingdom",
        countries: ["GB"],
        rates: [
          {
            id: "r1",
            name: "Standard post",
            kind: "flat",
            priceCents: 495,
            minOrderCents: null,
            maxOrderCents: 4_999,
            minWeightGrams: null,
            maxWeightGrams: 2_000,
            minDeliveryDays: 2,
            maxDeliveryDays: 4,
            pickupAddress: null,
          },
        ],
      },
    ],
  },
  "/api/shop/regions": {
    regions: [
      {
        id: "g1",
        name: "Home",
        currency: "GBP",
        countries: [],
        isDefault: true,
      },
      {
        id: "g2",
        name: "The euro states",
        currency: "EUR",
        countries: ["DE", "FR"],
        isDefault: false,
      },
    ],
  },
  "/api/shop/tax": {
    classes: [
      {
        id: "x1",
        name: "Standard",
        isDefault: true,
        rates: [
          {
            id: "tr1",
            country: "CA",
            region: "QC",
            rateBp: 0,
            ratePpm: 99_750,
            // As the server words it; the screen prints it under the rates.
            warning: "A sale in QC will be charged 9.975%, not what you meant.",
          },
          {
            id: "tr2",
            country: "GB",
            region: null,
            rateBp: 2_000,
            ratePpm: null,
          },
        ],
      },
    ],
  },
};

test("regions, zones and tax rates read back as a shopkeeper set them", async () => {
  server = serve({ ...selling, "PATCH /api/shop/regions/g2": {} });
  const screen = await draw("shop-selling");
  const text = screen.text();
  expect(text).toContain("everywhere else");
  expect(text).toContain("DE, FR");
  expect(text).toContain(
    "Standard post $4.95 · cart any to $49.99 · 0g to 2000g · 2–4 days",
  );
  expect(text).toContain("9.975%");
  expect(text).toContain("20.00%");
  expect(text).toContain("Used when a product names none");
  await press("Make default", screen.node);
  expect(sent("/api/shop/regions/g2", "PATCH")).toEqual({ isDefault: true });
  screen.stop();
});

test("a region, a zone, a rate and a tax class are each sent as typed", async () => {
  server = serve({
    ...selling,
    "POST /api/shop/regions": {},
    "POST /api/shop/shipping/zones": {},
    "POST /api/shop/shipping/rates": {},
    "POST /api/shop/tax/classes": {},
  });
  const screen = await draw("shop-selling");
  type(field("Region name", screen.node), "North America");
  type(field("Currency", screen.node), "USD");
  const countries = [...screen.node.querySelectorAll("label")].filter(
    (l) => l.querySelector("span")?.textContent === "Countries",
  );
  type(countries[0]?.querySelector("input") as HTMLInputElement, "US, CA,");
  await press("Add region", screen.node);
  expect(sent("/api/shop/regions", "POST")).toEqual({
    name: "North America",
    currency: "USD",
    countries: ["US", "CA"],
  });

  type(field("Delivery zone", screen.node), "Ireland");
  type(countries[1]?.querySelector("input") as HTMLInputElement, "IE");
  await press("Add zone", screen.node);
  expect(sent("/api/shop/shipping/zones", "POST")).toEqual({
    name: "Ireland",
    countries: ["IE"],
  });

  type(field("Option", screen.node), "Free over fifty");
  type(field("Cart from", screen.node), "50");
  type(field("Arrives in (days, from)", screen.node), "3");
  // The zone's own Add, then the tax class's.
  const adds = () =>
    [...screen.node.querySelectorAll("button")].filter(
      (b) => b.textContent === "Add",
    );
  await act(async () => adds()[0]?.click());
  await settle();
  expect(sent("/api/shop/shipping/rates", "POST")).toEqual({
    zoneId: "z1",
    name: "Free over fifty",
    kind: "flat",
    priceCents: 0,
    minOrderCents: 5_000,
    minDeliveryDays: 3,
  });

  type(field("Tax class", screen.node), "Zero");
  await act(async () => adds()[1]?.click());
  await settle();
  expect(sent("/api/shop/tax/classes", "POST")).toEqual({ name: "Zero" });
  screen.stop();
});

test("a tax rate is sent in millionths, and a region narrows it", async () => {
  server = serve({
    ...selling,
    "PUT /api/shop/tax/rates": {},
    "DELETE /api/shop/tax/rates/tr2": {},
  });
  const screen = await draw("shop-selling");
  // A rate that will not charge what it looks like says so on the screen.
  expect(screen.node.querySelector('[role="status"]')?.textContent).toBe(
    "A sale in QC will be charged 9.975%, not what you meant.",
  );
  choose(field<HTMLSelectElement>("Country", screen.node), "CA");
  choose(field<HTMLSelectElement>("State or province", screen.node), "ON");
  type(field("Rate %", screen.node), "13");
  await press("Set rate", screen.node);
  expect(sent("/api/shop/tax/rates", "PUT")).toEqual({
    taxClassId: "x1",
    country: "CA",
    region: "ON",
    ratePpm: 130_000,
  });
  await act(async () =>
    labelled<HTMLButtonElement>("Remove the 20.00% rate for GB").click(),
  );
  await settle();
  expect(
    server.calls.some(
      (c) => c.method === "DELETE" && c.path === "/api/shop/tax/rates/tr2",
    ),
  ).toBe(true);
  screen.stop();
});

test("a zone asks before it goes with its rates", async () => {
  server = serve({ ...selling, "DELETE /api/shop/shipping/zones/z1": {} });
  const screen = await draw("shop-selling");
  const zone = [...screen.node.querySelectorAll("button")].filter(
    (b) => b.textContent === "Delete",
  );
  // The regions' own Delete first, then the zone's.
  await act(async () => zone.at(-1)?.click());
  expect(server.calls.some((c) => c.method === "DELETE")).toBe(false);
  await press("Delete, with its rates", screen.node);
  expect(
    server.calls.some(
      (c) => c.method === "DELETE" && c.path === "/api/shop/shipping/zones/z1",
    ),
  ).toBe(true);
  screen.stop();
});

test("nowhere to deliver and no tax yet each say what that means", async () => {
  server = serve({
    "/api/shop/shipping": { zones: [] },
    "/api/shop/regions": { regions: [] },
    "/api/shop/tax": { classes: [] },
  });
  const screen = await draw("shop-selling");
  expect(screen.text()).toContain("Nowhere to deliver to yet");
  expect(screen.text()).toContain("No tax classes yet");
  screen.stop();
});

// --- timed prices -------------------------------------------------------------

const windows = {
  "/api/shop/price-windows": {
    windows: [
      {
        id: "pw1",
        name: "Happy hour",
        weekdays: [1, 2, 3, 4, 5],
        startMinute: 17 * 60,
        endMinute: 60,
        atTill: true,
        online: false,
        active: true,
        onNow: false,
        items: [
          {
            variantId: "v1",
            variantName: "Pale ale",
            currency: "GBP",
            priceCents: 400,
            ordinaryCents: 550,
          },
        ],
      },
    ],
  },
  "/api/shop/settings": { settings: { currency: "GBP" } },
  "/api/shop/products": {
    products: [
      {
        id: "p1",
        name: "Pale ale",
        variants: [{ id: "v1", name: null, priceCents: 550 }],
      },
      {
        id: "p2",
        name: "Cider",
        variants: [{ id: "v3", name: "Pint", priceCents: 600 }],
      },
    ],
  },
};

test("a timed price says when, where, and what it costs while on", async () => {
  server = serve({
    ...windows,
    "PUT /api/shop/price-windows/pw1": {},
    "PUT /api/shop/price-windows/pw1/items": {},
  });
  const screen = await draw("shop-price-windows");
  await settle();
  const text = screen.text();
  expect(text).toContain("17:00–01:00");
  expect(text).toContain("(through to the next morning)");
  expect(text).toContain("Counter only");
  expect(text).toContain("Pale ale £4.00");
  expect(text).toContain("was £5.50");

  await press("On", screen.node);
  expect(sent("/api/shop/price-windows/pw1", "PUT")).toEqual({ active: false });

  choose(field<HTMLSelectElement>("Add", screen.node), "v3");
  type(field("Price while on", screen.node), "4.50");
  const add = [...screen.node.querySelectorAll("button")].filter(
    (b) => b.textContent === "Add",
  );
  await act(async () => add[0]?.click());
  await settle();
  expect(sent("/api/shop/price-windows/pw1/items", "PUT")).toEqual({
    items: [
      { variantId: "v1", currency: "GBP", priceCents: 400 },
      { variantId: "v3", currency: "GBP", priceCents: 450 },
    ],
  });
  screen.stop();
});

test("a new offer is sent with its days, its hours and where it applies", async () => {
  server = serve({
    ...windows,
    "/api/shop/price-windows": { windows: [] },
    "POST /api/shop/price-windows": {},
  });
  const screen = await draw("shop-price-windows");
  expect(screen.text()).toContain("Nothing on a timer");
  type(field("Name", screen.node), "Lunch deal");
  await press("Fri ✓", screen.node);
  await press("Sat", screen.node);
  await press("On the website", screen.node);
  await press("Add offer", screen.node);
  expect(sent("/api/shop/price-windows", "POST")).toEqual({
    name: "Lunch deal",
    weekdays: [1, 2, 3, 4, 6],
    startMinute: "12:00",
    endMinute: "16:00",
    atTill: true,
    online: true,
  });
  screen.stop();
});

// --- settings -----------------------------------------------------------------

const settings = {
  "/api/shop/settings": {
    settings: {
      name: "Hive & Wick",
      currency: "GBP",
      pricesIncludeTax: true,
      allowedOrigins: ["https://hive.example.test"],
      hostedStorefront: true,
      orderPrefix: "S",
      notifyEmail: null,
      postToLedger: true,
      costBasis: "fifo",
      logoPath: "logo.png",
    },
    logoUrl: "/api/shop/settings/logo",
  },
};

test("settings save the whole shop, upper-cased where it has to be", async () => {
  server = serve({
    ...settings,
    "PATCH /api/shop/settings": {},
    "DELETE /api/shop/settings/logo": {},
  });
  const screen = await draw("shop-settings");
  expect(screen.text()).toContain("This shop's own logo.");
  expect(button("Save", screen.node)?.disabled).toBe(true);
  type(field("Currency", screen.node), "eur");
  type(field("Order numbers start with", screen.node), "hivewick");
  choose(
    field<HTMLSelectElement>("What the prices you type mean", screen.node),
    "net",
  );
  choose(
    field<HTMLSelectElement>(
      "What stock is worth when you sell it",
      screen.node,
    ),
    "average",
  );
  await press("Save", screen.node);
  expect(sent("/api/shop/settings", "PATCH")).toMatchObject({
    currency: "EUR",
    orderPrefix: "HIVEWI",
    pricesIncludeTax: false,
    costBasis: "average",
    allowedOrigins: ["https://hive.example.test"],
  });
  await press("Use the business logo", screen.node);
  expect(
    server.calls.some(
      (c) => c.method === "DELETE" && c.path === "/api/shop/settings/logo",
    ),
  ).toBe(true);
  screen.stop();
});

/**
 * The currency box says where its figure came from.
 *
 * It said "Three letters, like USD or GBP." over a currency the shop had
 * never been given: one that follows the business's and moves when it does.
 */
test("the currency box says whether the shop follows the business", async () => {
  server = serve({
    "/api/shop/settings": {
      ...settings["/api/shop/settings"],
      settings: {
        ...settings["/api/shop/settings"].settings,
        currency: "CAD",
        currencyChosen: false,
      },
    },
  });
  const following = await draw("shop-settings");
  expect(following.text()).toContain(
    "Follows your business's currency, CAD, until you choose one here.",
  );
  following.stop();

  server.restore();
  server = serve({
    "/api/shop/settings": {
      ...settings["/api/shop/settings"],
      settings: {
        ...settings["/api/shop/settings"].settings,
        currencyChosen: true,
      },
    },
  });
  const own = await draw("shop-settings");
  expect(own.text()).toContain("This shop's own: GBP");
  expect(own.text()).not.toContain("Follows your business's currency");
  own.stop();
});

test("a refused logo says why", async () => {
  server = serve({
    ...settings,
    "POST /api/shop/settings/logo": new Refusal(
      422,
      "That picture is too small to print.",
    ),
  });
  const screen = await draw("shop-settings");
  const input = labelled<HTMLInputElement>("Upload a logo for the shop");
  const file = new File(["x"], "logo.png", { type: "image/png" });
  Object.defineProperty(input, "files", { value: [file], configurable: true });
  await act(async () =>
    input.dispatchEvent(new Event("change", { bubbles: true })),
  );
  await settle();
  expect(screen.text()).toContain("That picture is too small to print.");
  screen.stop();
});

test("what is held about somebody is shown, then forgotten with the count", async () => {
  server = serve({
    ...settings,
    "/api/shop/privacy/export": {
      email: "marion@example.test",
      orders: [{ number: "S-1001" }],
      openBaskets: [],
      crmContact: null,
    },
    "POST /api/shop/privacy/erase": {
      erased: 2,
      basketsRemoved: 1,
      kept: "the amounts and dates",
    },
  });
  const screen = await draw("shop-settings");
  type(field("Email address", screen.node), " marion@example.test ");
  await press("Show what we hold", screen.node);
  expect(
    server.calls.some(
      (c) => c.url === "/api/shop/privacy/export?email=marion%40example.test",
    ),
  ).toBe(true);
  expect(screen.text()).toContain("This is what would be sent to them");
  expect(screen.text()).toContain("S-1001");
  await press("Forget them", screen.node);
  await press("Erase, and keep the orders", screen.node);
  expect(sent("/api/shop/privacy/erase")).toEqual({
    email: "marion@example.test",
  });
  expect(screen.text()).toContain(
    "2 orders no longer say who they were, 1 unfinished cart gone entirely. Kept: the amounts and dates.",
  );
  screen.stop();
});

test("an address nothing is held about says so, and the change log pages back", async () => {
  server = serve({
    ...settings,
    "/api/shop/privacy/export": {
      email: "x@example.test",
      orders: [],
      openBaskets: [],
      crmContact: null,
    },
    "/api/shop/audit-log": (_call: unknown, url: URL) =>
      url.searchParams.get("before")
        ? {
            entries: [
              {
                id: "a2",
                at: "2026-11-01T00:00:00.000Z",
                userEmail: null,
                method: "DELETE",
                path: "/api/shop/tax/rates/x",
                status: 200,
                detail: null,
              },
            ],
            before: null,
          }
        : {
            entries: [
              {
                id: "a1",
                at: "2026-12-01T00:00:00.000Z",
                userEmail: "owner@shop.test",
                method: "PATCH",
                path: "/api/shop/settings",
                status: 200,
                detail: null,
              },
            ],
            before: "2026-12-01T00:00:00.000Z",
          },
  });
  const screen = await draw("shop-settings");
  type(field("Email address", screen.node), "x@example.test");
  await press("Show what we hold", screen.node);
  expect(screen.text()).toContain("Nothing is held about that address");
  await press("Show the log", screen.node);
  expect(screen.text()).toContain("owner@shop.test");
  expect(screen.text()).toContain("PATCH /api/shop/settings");
  await press("Show older", screen.node);
  expect(screen.text()).toContain("the shop");
  expect(screen.text()).toContain("DELETE /api/shop/tax/rates/x");
  screen.stop();
});
