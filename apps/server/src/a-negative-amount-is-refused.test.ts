import { afterAll, beforeAll, expect, test } from "bun:test";
import { auth } from "@sentrello/auth";
import { signUpAsOwner } from "@sentrello/auth/testing";
import { db, sql } from "@sentrello/db";
import { dropOrganization } from "@sentrello/db/testing";
import pos from "@sentrello/mod-pos";
import scheduling from "@sentrello/mod-scheduling";
import shop from "@sentrello/mod-shop";
import subscriptions from "@sentrello/mod-subscriptions";
import accounting from "@sentrello/module-accounting";
import crm from "@sentrello/module-crm";
import invoicing from "@sentrello/module-invoicing";
import money from "@sentrello/module-money";
import { createModuleApp, registerForTest } from "@sentrello/module-sdk";
import proAccounting from "@sentrello/pro-accounting";
import proProjects from "@sentrello/pro-projects";

/**
 * A figure under nought, sent to every route that takes one and has no use
 * for it.
 *
 * The boxes these are typed into used to carry `min="0"`, and for a good many
 * routes that attribute was the whole of the rule. Once a typed figure is read
 * strictly a leading minus is a negative like any other, so the server is the
 * only thing left to say that a price, a cost or a count of seats does not go
 * below nothing. Sixty fields on twenty-seven routes did not say it. A variant
 * could be priced at minus five dollars and a bookable service at minus
 * twenty-five, a delivery rate could apply from a basket of minus one cent,
 * and a task could last minus three days, each saved with a 200. Nine of the
 * sixty were saved as something else — minus four seats as one, a minimum
 * charge of minus ten dollars as none — and the person who typed it was told
 * it had been kept.
 *
 * **Measured, not listed.** Every case sends -1 and -0.5 and wants a 400, then
 * every row this business owns in every table is compared with what was there
 * before, and only then is the same body sent with a sensible figure and
 * wanted back as a success. That last step is what makes a case mean
 * anything: a 400 for a missing name looks exactly like a 400 for the minus.
 *
 * **Where a negative is right**, the route is in `ALLOWED` with the reason,
 * and the ones cheap to reach are sent -1 and wanted back as a success, so the
 * list cannot quietly go out of date in the other direction either.
 */
const suffix = crypto.randomUUID().slice(0, 8);
const app = createModuleApp();

let headers: Headers;
let orgId: string;
/** Every id a case needs, by a short name. */
const ids: Record<string, string> = {};

async function send(on: string, body: unknown): Promise<Response> {
  const [method, path] = on.split(" ") as [string, string];
  return app.request(`http://localhost${path}`, {
    method,
    headers,
    body: JSON.stringify(body),
  });
}

/** A seed made through its own route, and the id of what it made. */
async function made(on: string, body: unknown, key: string): Promise<string> {
  const res = await send(on, body);
  const answer = (await res.json().catch(() => ({}))) as Record<
    string,
    { id?: string } | undefined
  >;
  const id = answer[key]?.id;
  if (res.status >= 400 || !id) {
    throw new Error(
      `seed ${on} answered ${res.status}: ${JSON.stringify(answer)}`,
    );
  }
  return id;
}

/**
 * Every row this business owns, table by table, as one fingerprint each.
 *
 * The tables are asked for rather than named: anything with an
 * `organization_id` is this business's, in any module's schema, so a table
 * added next year is compared without anybody remembering to add it here.
 */
async function everyRow(): Promise<Record<string, string>> {
  const tables = (await db.execute(sql`
    select table_schema as s, table_name as t
    from information_schema.columns c
    join information_schema.tables using (table_schema, table_name)
    where c.column_name = 'organization_id'
      and table_type = 'BASE TABLE'
      and table_schema not in ('pg_catalog', 'information_schema')
    order by 1, 2
  `)) as unknown as { s: string; t: string }[];
  const prints: Record<string, string> = {};
  for (const { s, t } of tables) {
    const [row] = (await db.execute(
      sql`select count(*)::text || ':' || coalesce(md5(string_agg(x::text, ',' order by x::text)), '') as print
          from ${sql.identifier(s)}.${sql.identifier(t)} x
          where x.organization_id = ${orgId}`,
    )) as unknown as { print: string }[];
    prints[`${s}.${t}`] = row?.print ?? "";
  }
  return prints;
}

/**
 * Routes that refused a minus in words about something else.
 *
 * A price of -500 was told it "must be a whole number of cents", which it is.
 * A quantity of -5000 "must be whole thousandths", which it is. A journal
 * line of -500 "has no amount on it". Each reached somebody through a screen,
 * who then looked for a decimal they had not typed. These are held to the one
 * reason `noughtOrMore` gives, by the start of the route and the field.
 */
const SAYS_THE_MINUS: [on: string, field: string][] = [
  ["POST /api/invoicing/items", "unitPriceCents"],
  ["PATCH /api/invoicing/items/", "unitPriceCents"],
  ["POST /api/shop/products", "priceCents"],
  ["PUT /api/shop/variants/", "priceCents"],
  ["POST /api/subscriptions/plans", "unitPriceCents"],
  ["POST /api/subscriptions", "unitPriceCents"],
  ["POST /api/invoices", "lines[].quantityMilli"],
  ["POST /api/journal/entries", "lines[].debitCents"],
];

type Case = {
  /** `METHOD /path`, with the ids already in it. */
  on: string;
  /** The field, as the report names it. */
  field: string;
  /** The body, with the figure under test set to `n`. */
  body: (n: number) => unknown;
  /** A figure the route should take, to prove the rest of the body is good. */
  good: number;
};

const line = (n: Partial<Record<string, number>>) => [
  {
    description: "Rent",
    unitPriceCents: 1000,
    accountId: ids.rent,
    ...n,
  },
];
const day = "2026-06-15";

/** Built after the seeds, because every path and body has an id in it. */
function cases(): Case[] {
  let n = 0;
  /** A name nothing else has, for the routes that refuse a second of one. */
  const name = (what: string) => `${what} ${suffix} ${++n}`;
  const service = (extra: Record<string, number>) => ({
    name: name("Cut"),
    durationMinutes: 30,
    priceCents: 2500,
    ...extra,
  });
  const product = (extra: Record<string, number>) => ({
    name: name("Mug"),
    priceCents: 900,
    ...extra,
  });
  const rate = (extra: Record<string, number>) => ({
    zoneId: ids.zone,
    name: name("Post"),
    priceCents: 500,
    ...extra,
  });
  const discount = (extra: Record<string, number>) => ({
    name: name("Sale"),
    kind: "fixed",
    value: 500,
    ...extra,
  });
  const asset = (extra: Record<string, number>) => ({
    name: name("Van"),
    costCents: 120_000,
    salvageCents: 0,
    acquiredOn: day,
    lifeMonths: 12,
    assetAccountId: ids.building,
    expenseAccountId: ids.depreciation,
    accumulatedAccountId: ids.accumulated,
    ...extra,
  });
  const task = (extra: Record<string, number>) => ({
    subject: name("Fit"),
    ...extra,
  });

  return [
    // --- the books ---------------------------------------------------------
    {
      on: "POST /api/transactions",
      field: "amountCents",
      body: (v) => ({ kind: "expense", amountCents: v, description: "Post" }),
      good: 4500,
    },
    {
      on: `PATCH /api/transactions/${ids.transaction}`,
      field: "amountCents",
      body: (v) => ({ amountCents: v }),
      good: 4600,
    },
    {
      on: "POST /api/transfers",
      field: "amountCents",
      body: (v) => ({
        fromAccountId: ids.bank,
        toAccountId: ids.savings,
        amountCents: v,
      }),
      good: 5000,
    },
    {
      on: "POST /api/journal/entries",
      field: "lines[].debitCents",
      body: (v) => ({
        memo: "Correction",
        lines: [
          { accountId: ids.rent, debitCents: v },
          { accountId: ids.bank, creditCents: v },
        ],
      }),
      good: 700,
    },
    {
      on: "POST /api/bills",
      field: "lines[].unitPriceCents",
      body: (v) => ({ billDate: day, lines: line({ unitPriceCents: v }) }),
      good: 1000,
    },
    {
      on: "POST /api/bills",
      field: "lines[].quantityMilli",
      body: (v) => ({ billDate: day, lines: line({ quantityMilli: v }) }),
      good: 2000,
    },
    {
      on: "POST /api/bills",
      field: "lines[].taxRatePpm",
      body: (v) => ({ billDate: day, lines: line({ taxRatePpm: v }) }),
      good: 50_000,
    },
    {
      on: `POST /api/bills/${ids.bill}/payments`,
      field: "amountCents",
      body: (v) => ({ amountCents: v }),
      good: 100,
    },
    {
      on: `POST /api/bills/${ids.bill}/payments`,
      field: "withheldCents",
      body: (v) => ({ amountCents: 100, withheldCents: v }),
      good: 10,
    },
    {
      on: "POST /api/vendor-credits",
      field: "amountCents",
      body: (v) => ({ amountCents: v, expenseAccountId: ids.rent }),
      good: 300,
    },
    {
      on: `PUT /api/budgets/${ids.budget}/lines`,
      field: "lines[].amountCents",
      body: (v) => ({
        lines: [{ accountId: ids.rent, month: 1, amountCents: v }],
      }),
      good: 90_000,
    },
    {
      on: "POST /api/accounting/currencies",
      field: "rateMicro",
      body: (v) => ({ code: "EUR", rateMicro: v }),
      good: 1_080_000,
    },
    {
      on: "POST /api/fixed-assets",
      field: "costCents",
      body: (v) => asset({ costCents: v }),
      good: 120_000,
    },
    {
      on: "POST /api/fixed-assets",
      field: "salvageCents",
      body: (v) => asset({ salvageCents: v }),
      good: 1000,
    },
    {
      on: "POST /api/bank-rules",
      field: "minCents",
      body: (v) => ({
        name: name("Fuel"),
        matchText: "acme fuel",
        accountId: ids.rent,
        minCents: v,
      }),
      good: 100,
    },

    // --- invoicing ---------------------------------------------------------
    {
      on: "POST /api/invoicing/items",
      field: "unitPriceCents",
      body: (v) => ({ name: name("Hour"), unitPriceCents: v }),
      good: 9000,
    },
    {
      on: `PATCH /api/invoicing/items/${ids.item}`,
      field: "unitPriceCents",
      body: (v) => ({ unitPriceCents: v }),
      good: 9100,
    },
    {
      on: "POST /api/invoicing/taxes",
      field: "ratePpm",
      body: (v) => ({ name: name("Tax"), ratePpm: v }),
      good: 80_000,
    },
    {
      on: "PUT /api/invoicing/settings",
      field: "lateFeeValue",
      body: (v) => ({ lateFeeType: "amount", lateFeeValue: v }),
      good: 1500,
    },
    {
      on: "PUT /api/invoicing/settings",
      field: "defaultDueDays",
      body: (v) => ({ defaultDueDays: v }),
      good: 14,
    },
    {
      on: "PUT /api/invoicing/settings",
      field: "lateFeeGraceDays",
      body: (v) => ({ lateFeeGraceDays: v }),
      good: 3,
    },
    {
      on: "POST /api/invoices",
      field: "lines[].quantityMilli",
      body: (v) => ({
        contactId: ids.contact,
        lines: [{ description: "Work", quantityMilli: v, unitPriceCents: 100 }],
      }),
      good: 1000,
    },
    {
      on: "POST /api/invoices",
      field: "discountValue",
      body: (v) => ({
        contactId: ids.contact,
        discountType: "amount",
        discountValue: v,
        lines: [{ description: "Work", quantity: 1, unitPriceCents: 10_000 }],
      }),
      good: 500,
    },
    {
      on: `POST /api/invoices/${ids.invoice}/payments`,
      field: "amountCents",
      body: (v) => ({ amountCents: v }),
      good: 100,
    },
    {
      on: `POST /api/invoices/${ids.invoice}/credit`,
      field: "amountCents",
      body: (v) => ({ amountCents: v, reason: "Goodwill" }),
      good: 100,
    },
    {
      on: "POST /api/deals",
      field: "amountCents",
      body: (v) => ({ name: name("Deal"), amountCents: v }),
      good: 50_000,
    },

    // --- jobs --------------------------------------------------------------
    {
      on: "POST /api/projects/cost-types",
      field: "unitCostCents",
      body: (v) => ({ name: name("Skip"), unitCostCents: v }),
      good: 24_000,
    },
    {
      on: "POST /api/projects/cost-types",
      field: "unitChargeCents",
      body: (v) => ({ name: name("Skip"), unitChargeCents: v }),
      good: 30_000,
    },
    {
      on: "POST /api/projects/settings/rates",
      field: "costCents",
      body: (v) => ({
        validFrom: "2026-02-01",
        costCents: v,
        chargeCents: 9000,
      }),
      good: 4000,
    },
    {
      on: "POST /api/projects/settings/rates",
      field: "chargeCents",
      body: (v) => ({
        validFrom: "2026-03-01",
        costCents: 4000,
        chargeCents: v,
      }),
      good: 9000,
    },
    {
      on: `POST /api/projects/${ids.project}/budgets`,
      field: "lines[].quantity",
      body: (v) => ({
        name: "Plan",
        pricedOn: day,
        lines: [{ kind: "units", costTypeId: ids.costType, quantity: v }],
      }),
      good: 2000,
    },
    {
      on: "POST /api/projects/time",
      field: "minutes",
      body: (v) => ({ taskId: ids.task, spentOn: day, minutes: v }),
      good: 60,
    },
    {
      on: `POST /api/projects/${ids.project}/tasks`,
      field: "durationDays",
      body: (v) => task({ durationDays: v }),
      good: 3,
    },
    {
      on: `POST /api/projects/${ids.project}/tasks`,
      field: "estimateMinutes",
      body: (v) => task({ estimateMinutes: v }),
      good: 90,
    },
    {
      on: `PATCH /api/projects/tasks/${ids.task}`,
      field: "durationDays",
      body: (v) => ({ durationDays: v }),
      good: 2,
    },
    {
      on: `PATCH /api/projects/tasks/${ids.task}`,
      field: "estimateMinutes",
      body: (v) => ({ estimateMinutes: v }),
      good: 45,
    },
    {
      on: `PATCH /api/projects/tasks/${ids.task}`,
      field: "priority",
      body: (v) => ({ priority: v }),
      good: 1,
    },
    {
      on: `POST /api/projects/tasks/${ids.task}/move`,
      field: "position",
      body: (v) => ({ position: v }),
      good: 2,
    },

    // --- the shop ----------------------------------------------------------
    {
      on: "POST /api/shop/products",
      field: "priceCents",
      body: (v) => product({ priceCents: v }),
      good: 900,
    },
    {
      on: "POST /api/shop/products",
      field: "costCents",
      body: (v) => product({ costCents: v }),
      good: 400,
    },
    {
      on: "POST /api/shop/products",
      field: "weightGrams",
      body: (v) => product({ weightGrams: v }),
      good: 350,
    },
    {
      on: "POST /api/shop/products",
      field: "stockQty",
      body: (v) => product({ stockQty: v }),
      good: 12,
    },
    {
      on: `PATCH /api/shop/products/${ids.product}`,
      field: "weightGrams",
      body: (v) => ({ weightGrams: v }),
      good: 360,
    },
    ...(
      [
        ["priceCents", 950],
        ["costCents", 410],
        ["compareAtCents", 1200],
        ["lowStockThreshold", 3],
        ["weightGrams", 370],
        ["preorderLimit", 20],
      ] as const
    ).map(
      ([field, good]): Case => ({
        on: `PATCH /api/shop/variants/${ids.variant}`,
        field,
        body: (v) => ({ [field]: v }),
        good,
      }),
    ),
    {
      on: `PUT /api/shop/variants/${ids.variant}/prices`,
      field: "priceCents",
      body: (v) => ({ currency: "EUR", priceCents: v }),
      good: 850,
    },
    {
      on: `PUT /api/shop/variants/${ids.variant}/prices`,
      field: "compareAtCents",
      body: (v) => ({ currency: "EUR", priceCents: 850, compareAtCents: v }),
      good: 1100,
    },
    ...(
      [
        ["priceCents", 500],
        ["minWeightGrams", 100],
        ["maxWeightGrams", 2000],
        ["minOrderCents", 1000],
        ["maxOrderCents", 50_000],
        ["minDeliveryDays", 1],
        ["maxDeliveryDays", 5],
      ] as const
    ).map(
      ([field, good]): Case => ({
        on: "POST /api/shop/shipping/rates",
        field,
        body: (v) => rate({ [field]: v }),
        good,
      }),
    ),
    {
      on: "PUT /api/shop/tax/rates",
      field: "ratePpm",
      body: (v) => ({
        taxClassId: ids.taxClass,
        country: "US",
        region: "CO",
        ratePpm: v,
      }),
      good: 29_000,
    },
    {
      on: "POST /api/shop/discounts",
      field: "value",
      body: (v) => discount({ value: v }),
      good: 500,
    },
    {
      on: "POST /api/shop/discounts",
      field: "minSubtotalCents",
      body: (v) => discount({ minSubtotalCents: v }),
      good: 2500,
    },
    {
      on: "POST /api/shop/discounts",
      field: "maxRedemptions",
      body: (v) => discount({ maxRedemptions: v }),
      good: 10,
    },
    {
      on: `PATCH /api/shop/discounts/${ids.discount}`,
      field: "maxRedemptions",
      body: (v) => ({ maxRedemptions: v }),
      good: 11,
    },
    {
      on: `PUT /api/shop/price-windows/${ids.window}/items`,
      field: "items[].priceCents",
      body: (v) => ({
        items: [{ variantId: ids.variant, currency: "USD", priceCents: v }],
      }),
      good: 700,
    },
    {
      on: `PATCH /api/shop/categories/${ids.category}`,
      field: "position",
      body: (v) => ({ position: v }),
      good: 2,
    },

    // --- the till ----------------------------------------------------------
    {
      on: "POST /api/pos/modifier-groups",
      field: "minChoices",
      body: (v) => ({ name: name("Milk"), minChoices: v }),
      good: 1,
    },
    {
      on: "POST /api/pos/modifier-groups",
      field: "maxChoices",
      body: (v) => ({ name: name("Milk"), maxChoices: v }),
      good: 2,
    },
    {
      on: "POST /api/pos/modifier-groups",
      field: "position",
      body: (v) => ({ name: name("Milk"), position: v }),
      good: 3,
    },
    ...(
      [
        ["minChoices", 1],
        ["maxChoices", 4],
        ["position", 2],
      ] as const
    ).map(
      ([field, good]): Case => ({
        on: `PATCH /api/pos/modifier-groups/${ids.group}`,
        field,
        body: (v) => ({ [field]: v }),
        good,
      }),
    ),
    {
      on: `POST /api/pos/modifier-groups/${ids.group}/modifiers`,
      field: "multiplierPct",
      body: (v) => ({ name: name("Oat"), multiplierPct: v }),
      good: 150,
    },
    {
      on: `POST /api/pos/modifier-groups/${ids.group}/modifiers`,
      field: "position",
      body: (v) => ({ name: name("Oat"), position: v }),
      good: 1,
    },
    {
      on: "PUT /api/pos/way-prices",
      field: "priceCents",
      body: (v) => ({
        variantId: ids.variant,
        orderTypeId: ids.orderType,
        priceCents: v,
      }),
      good: 800,
    },
    ...(
      [
        ["staffDiscountMaxPct", 10],
        ["staffDiscountMaxCents", 500],
        ["managerDiscountMaxCents", 5000],
        ["cashRoundingCents", 5],
        ["serviceChargeBp", 1250],
        ["serviceChargeMinGuests", 6],
        ["splitMaxWays", 4],
      ] as const
    ).map(
      ([field, good]): Case => ({
        on: "PATCH /api/pos/settings",
        field,
        body: (v) => ({ [field]: v }),
        good,
      }),
    ),
    {
      on: "POST /api/pos/floors",
      field: "position",
      body: (v) => ({ name: name("Patio"), position: v }),
      good: 2,
    },
    {
      on: `PATCH /api/pos/floors/${ids.floor}`,
      field: "position",
      body: (v) => ({ position: v }),
      good: 3,
    },
    {
      on: "POST /api/pos/tables",
      field: "seats",
      body: (v) => ({ name: name("T"), floorId: ids.floor, seats: v }),
      good: 4,
    },
    {
      on: `PATCH /api/pos/tables/${ids.table}`,
      field: "seats",
      body: (v) => ({ seats: v }),
      good: 6,
    },
    {
      on: "POST /api/pos/order-types",
      field: "position",
      body: (v) => ({ name: name("Kerb"), position: v }),
      good: 7,
    },
    {
      on: `PATCH /api/pos/order-types/${ids.orderType}`,
      field: "position",
      body: (v) => ({ position: v }),
      good: 8,
    },
    {
      on: "POST /api/pos/tickets",
      field: "guests",
      body: (v) => ({ terminalId: "T9", guests: v }),
      good: 2,
    },
    {
      on: "POST /api/pos/drawers",
      field: "openingFloatCents",
      body: (v) => ({ openingFloatCents: v, terminalId: "T9" }),
      good: 5000,
    },

    // --- bookings ----------------------------------------------------------
    ...(
      [
        ["priceCents", 2500],
        ["durationMinutes", 45],
        ["bufferMinutes", 10],
        ["bufferBeforeMinutes", 5],
        ["stepMinutes", 15],
        ["seats", 3],
        ["minimumNoticeMinutes", 60],
        ["rollingDays", 30],
      ] as const
    ).flatMap(([field, good]): Case[] => [
      {
        on: "POST /api/scheduling/services",
        field,
        body: (v) => service({ [field]: v }),
        good,
      },
      {
        on: `PATCH /api/scheduling/services/${ids.service}`,
        field,
        body: (v) => ({ [field]: v }),
        good,
      },
    ]),
    ...(["leadTimeMinutes", "horizonDays", "reminderHoursBefore"] as const).map(
      (field): Case => ({
        on: "PUT /api/scheduling/settings",
        field,
        body: (v) => ({ [field]: v }),
        good: 24,
      }),
    ),

    // --- subscriptions -----------------------------------------------------
    {
      on: "POST /api/subscriptions/plans",
      field: "unitPriceCents",
      body: (v) => ({
        name: name("Care"),
        unitPriceCents: v,
        billingInterval: "monthly",
      }),
      good: 2500,
    },
    {
      on: "POST /api/subscriptions/plans",
      field: "billingIntervalCount",
      body: (v) => ({
        name: name("Care"),
        unitPriceCents: 2500,
        billingInterval: "monthly",
        billingIntervalCount: v,
      }),
      good: 3,
    },
    {
      on: "POST /api/subscriptions",
      field: "unitPriceCents",
      body: (v) => ({
        contactId: ids.contact,
        planItemId: ids.plan,
        unitPriceCents: v,
      }),
      good: 2000,
    },
    {
      on: "POST /api/subscriptions",
      field: "quantity",
      body: (v) => ({
        contactId: ids.contact,
        planItemId: ids.plan,
        quantity: v,
      }),
      good: 2,
    },
    {
      on: `PUT /api/subscriptions/plans/${ids.plan}/usage/Calls`,
      field: "minimumCents",
      body: (v) => ({ ...usage(), minimumCents: v }),
      good: 500,
    },
    {
      on: `PUT /api/subscriptions/plans/${ids.plan}/usage/Calls`,
      field: "includedMicros",
      body: (v) => ({ ...usage(), includedMicros: v }),
      good: 1_000_000,
    },
    {
      on: `PUT /api/subscriptions/plans/${ids.plan}/usage/Calls`,
      field: "carryPeriods",
      body: (v) => ({ ...usage(), carryPeriods: v }),
      good: 2,
    },
    {
      on: `PUT /api/subscriptions/plans/${ids.plan}/usage/Calls`,
      field: "tiers[].blocks[].blockCents",
      body: (v) => usage(v),
      good: 7,
    },
  ];
}

/** One open tier on the seeded meter, priced `blockCents` a unit. */
const usage = (blockCents = 5) => ({
  tiers: [
    {
      blocks: [
        { meter: `calls-${suffix}`, blockSize: 1, blocks: null, blockCents },
      ],
    },
  ],
});

/**
 * Where a figure under nought is the right thing to send.
 *
 * `probe`, where there is one, is sent as it stands and wanted back as a
 * success — a reason nobody checks is a reason that stops being true.
 */
const ALLOWED: {
  on: string;
  field: string;
  why: string;
  probe?: () => [string, unknown];
}[] = [
  {
    on: "POST /api/pos/modifier-groups/:id/modifiers",
    field: "priceCents",
    why: "a smaller portion for fifty pence less is on real menus",
    probe: () => [
      `POST /api/pos/modifier-groups/${ids.group}/modifiers`,
      { name: `Small ${suffix}`, priceCents: -50 },
    ],
  },
  {
    on: "POST /api/projects/costs",
    field: "unitsMilli",
    why: "a cost logged by mistake has no delete: minus the same units posts the entry that takes it back",
    probe: () => [
      "POST /api/projects/costs",
      {
        projectId: ids.project,
        costTypeId: ids.costType,
        spentOn: day,
        unitsMilli: -500,
      },
    ],
  },
  {
    on: "POST /api/projects/tasks/:taskId/relations",
    field: "lagDays",
    why: "a negative lag is a lead: the next task starts before this one ends",
  },
  {
    on: "POST /api/invoices, /api/quotes (and their edits)",
    field: "lines[].unitPriceCents",
    why: "a deduction on its own line — a deposit taken off, a trade-in — is how an invoice says it",
    probe: () => [
      "POST /api/invoices",
      {
        contactId: ids.contact,
        lines: [
          { description: "Work", quantity: 1, unitPriceCents: 10_000 },
          { description: "Deposit paid", quantity: 1, unitPriceCents: -2500 },
        ],
      },
    ],
  },
  {
    on: "POST /api/reconciliations",
    field: "statementBalanceCents",
    why: "an overdrawn account closes below nothing",
  },
  {
    on: "POST /api/invoicing/reminders (and its edit)",
    field: "daysOffset",
    why: "a reminder before the due date is a negative number of days after it",
  },
  {
    on: "POST /api/journal/entries",
    field: "the sign of a line",
    why: "a line's direction is which of debitCents and creditCents it fills; each is still nought or more, and is probed above",
  },
  {
    on: "PUT /api/pos/tables/positions",
    field: "x, y, width, height, rotation",
    why: "a place on a drawing, pulled back onto the plan rather than refused; rotation turns either way",
  },
];

beforeAll(async () => {
  for (const module of [
    accounting,
    money,
    crm,
    invoicing,
    proAccounting,
    proProjects,
    shop,
    pos,
    scheduling,
    subscriptions,
  ]) {
    registerForTest(module, app);
  }

  const signUp = await signUpAsOwner({
    email: `negative-${suffix}@x.test`,
    password: "correct-horse-battery-staple",
    name: "Owner",
  });
  const cookie = signUp.headers.get("set-cookie");
  if (!cookie) throw new Error("sign-up returned no session cookie");
  headers = new Headers({ cookie, "content-type": "application/json" });
  const org = await auth.api.createOrganization({
    body: { name: `Negative ${suffix}`, slug: `negative-${suffix}` },
    headers,
  });
  if (!org) throw new Error("could not create organization");
  orgId = org.id;
  await auth.api.setActiveOrganization({
    body: { organizationId: orgId },
    headers,
  });

  for (const [key, code, label, type] of [
    ["bank", "1010", "Operating account", "asset"],
    ["savings", "1020", "Reserve account", "asset"],
    ["building", "1600", "Buildings", "asset"],
    ["accumulated", "1690", "Accumulated depreciation", "asset"],
    ["depreciation", "6500", "Depreciation", "expense"],
    ["rent", "6100", "Rent", "expense"],
  ] as const) {
    ids[key] = await made(
      "POST /api/accounts",
      { code, name: label, type },
      "account",
    );
  }
  ids.contact = await made(
    "POST /api/contacts",
    { name: `Customer ${suffix}` },
    "contact",
  );
  ids.transaction = await made(
    "POST /api/transactions",
    { kind: "expense", amountCents: 4500, description: "Courier" },
    "transaction",
  );
  ids.bill = await made(
    "POST /api/bills",
    { billDate: day, lines: line({ unitPriceCents: 120_000 }) },
    "bill",
  );
  const approved = await send(`POST /api/bills/${ids.bill}/approve`, {});
  if (approved.status >= 400) {
    throw new Error(`approving answered ${approved.status}`);
  }
  ids.budget = await made(
    "POST /api/budgets",
    { name: `Plan ${suffix}`, year: 2027 },
    "budget",
  );
  ids.item = await made(
    "POST /api/invoicing/items",
    { name: `Item ${suffix}`, unitPriceCents: 9000 },
    "item",
  );
  ids.invoice = await made(
    "POST /api/invoices",
    {
      contactId: ids.contact,
      lines: [{ description: "Work", quantity: 1, unitPriceCents: 50_000 }],
    },
    "invoice",
  );
  ids.project = await made(
    "POST /api/projects",
    { name: `Job ${suffix}`, key: `N${suffix.slice(0, 4).toUpperCase()}` },
    "project",
  );
  ids.task = await made(
    `POST /api/projects/${ids.project}/tasks`,
    { subject: "Fit the units" },
    "task",
  );
  ids.costType = await made(
    "POST /api/projects/cost-types",
    { name: `Skip ${suffix}`, unitCostCents: 24_000, unitChargeCents: 30_000 },
    "costType",
  );

  const res = await send("POST /api/shop/products", {
    name: `Mug ${suffix}`,
    priceCents: 900,
  });
  const { product, variant } = (await res.json()) as {
    product: { id: string };
    variant: { id: string };
  };
  ids.product = product.id;
  ids.variant = variant.id;
  ids.category = await made(
    "POST /api/shop/categories",
    { name: `Cups ${suffix}` },
    "category",
  );
  ids.taxClass = await made(
    "POST /api/shop/tax/classes",
    { name: `Standard ${suffix}` },
    "taxClass",
  );
  ids.zone = await made(
    "POST /api/shop/shipping/zones",
    { name: `US ${suffix}`, countries: ["US"] },
    "zone",
  );
  ids.discount = await made(
    "POST /api/shop/discounts",
    { name: `Sale ${suffix}`, kind: "fixed", value: 500 },
    "discount",
  );
  ids.window = await made(
    "POST /api/shop/price-windows",
    {
      name: `Lunch ${suffix}`,
      weekdays: [1, 2, 3],
      start: "12:00",
      end: "14:00",
      atTill: true,
    },
    "window",
  );

  ids.group = await made(
    "POST /api/pos/modifier-groups",
    { name: `Milk ${suffix}` },
    "group",
  );
  ids.floor = await made(
    "POST /api/pos/floors",
    { name: `Main ${suffix}` },
    "floor",
  );
  ids.table = await made(
    "POST /api/pos/tables",
    { name: `Six ${suffix}`, floorId: ids.floor, seats: 4 },
    "table",
  );
  ids.orderType = await made(
    "POST /api/pos/order-types",
    { name: `Window ${suffix}` },
    "orderType",
  );

  ids.service = await made(
    "POST /api/scheduling/services",
    { name: `Cut ${suffix}`, durationMinutes: 30, priceCents: 2500 },
    "service",
  );
  ids.plan = await made(
    "POST /api/subscriptions/plans",
    {
      name: `Care ${suffix}`,
      unitPriceCents: 2500,
      billingInterval: "monthly",
    },
    "plan",
  );
  // Each makes its one row the first time it is asked for anything, so both
  // are asked here: otherwise a refusal is the request that creates the row.
  for (const path of ["/api/pos/settings", "/api/scheduling/settings"]) {
    await app.request(`http://localhost${path}`, { headers });
  }
  const meter = await send("POST /api/subscriptions/meters", {
    code: `calls-${suffix}`,
    label: "Calls",
  });
  if (meter.status >= 400) {
    throw new Error(`a meter answered ${meter.status}: ${await meter.text()}`);
  }
});

afterAll(async () => {
  if (!orgId) return;
  await db.execute(
    sql`delete from journal_lines where entry_id in
        (select id from journal_entries where organization_id = ${orgId})`,
  );
  await dropOrganization(orgId);
});

test("no route keeps a figure under nought where one has no meaning", async () => {
  const table = cases();
  const before = await everyRow();

  /** Every case that came back as anything but a refusal. */
  const accepted: string[] = [];
  /** Refused, and for a reason that is not the one. */
  const misnamed: string[] = [];
  for (const one of table) {
    for (const bad of [-1, -0.5]) {
      const res = await send(one.on, one.body(bad));
      if (res.status !== 400) {
        accepted.push(`${one.on} ${one.field}=${bad} answered ${res.status}`);
        continue;
      }
      // Said in words, not a bare status: the person who typed it reads this.
      const { error } = (await res.json()) as { error?: unknown };
      if (typeof error !== "string" || error.length < 8) {
        accepted.push(
          `${one.on} ${one.field}=${bad} was refused without a reason`,
        );
        continue;
      }
      // And the true reason. A whole figure under nought is whole, and has an
      // amount on it; what is wrong with it is the minus.
      if (
        bad === -1 &&
        SAYS_THE_MINUS.some(
          ([on, field]) => one.on.startsWith(on) && one.field === field,
        ) &&
        !error.includes("less than nought")
      ) {
        misnamed.push(`${one.on} ${one.field}=${bad} was told: ${error}`);
      }
    }
  }
  // Nothing written, nothing posted, nothing changed: every row as it was.
  const after = await everyRow();
  const moved = Object.keys(after).filter((t) => after[t] !== before[t]);

  /*
   * And the same bodies with a figure that makes sense, which is the half
   * that proves the refusals above were about the minus.
   */
  const broken: string[] = [];
  for (const one of table) {
    const res = await send(one.on, one.body(one.good));
    if (res.status >= 400) {
      broken.push(
        `${one.on} ${one.field}=${one.good} answered ${res.status}: ${await res.text()}`,
      );
    }
  }
  expect(accepted).toEqual([]);
  expect(misnamed).toEqual([]);
  expect(moved).toEqual([]);
  expect(broken).toEqual([]);
}, 120_000);

test("where a figure under nought is right, it is still taken", async () => {
  for (const allowed of ALLOWED) {
    expect(allowed.why.length).toBeGreaterThan(20);
    if (!allowed.probe) continue;
    const [on, body] = allowed.probe();
    const res = await send(on, body);
    expect(res.status, `${allowed.on} ${allowed.field}`).toBeLessThan(400);
  }
});
