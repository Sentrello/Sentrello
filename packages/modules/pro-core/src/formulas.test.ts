import { afterAll, beforeAll, expect, test } from "bun:test";
import { join } from "node:path";
import { auth } from "@sentrello/auth";
import { signUpAsOwner } from "@sentrello/auth/testing";
import { db, eq, inArray, schema, watchQueries } from "@sentrello/db";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import {
  createModuleApp,
  registerForTest,
  type SentrelloModule,
} from "@sentrello/module-sdk";
import { fields as formulaFields } from "./formula-schema";
import { computeFormulas, type FormulaDef } from "./formulas";
import proCore from "./index";

/**
 * Fields a business works out rather than types.
 *
 * Two halves, and both matter. The arithmetic is tested directly, because
 * every one of its failures — a missing input, a division by zero, two
 * formulas that ask for each other — has to come out as a sentence on a screen
 * rather than as a blank that reads exactly like a number somebody forgot.
 * Then the routes, through the real CRM registered beside this bundle, because
 * the promise that actually matters is that a formula cannot reach a number
 * belonging to another business.
 */
const suffix = crypto.randomUUID().slice(0, 8);
const app = createModuleApp();

let headers: Headers;
let otherHeaders: Headers;
let orgId: string;
let otherOrgId: string;

const emails = {
  owner: `formulas-${suffix}@example.test`,
  other: `formulas-other-${suffix}@example.test`,
};

const req = (path: string, init?: RequestInit, who = headers) =>
  app.request(`http://localhost${path}`, { headers: who, ...init });
const put = (path: string, body: unknown, who = headers) =>
  req(path, { method: "PUT", body: JSON.stringify(body) }, who);
const post = (path: string, body: unknown, who = headers) =>
  req(path, { method: "POST", body: JSON.stringify(body) }, who);

/** A deal worth something, with a probability in a custom field. */
async function deal(
  who: Headers,
  name: string,
  amountCents: number,
  probability?: number,
) {
  const made = await post(
    "/api/deals",
    {
      name,
      amountCents,
      ...(probability === undefined ? {} : { customValues: { probability } }),
    },
    who,
  );
  if (!made.ok) throw new Error(await made.text());
  return (await made.json()) as { deal: { id: string } };
}

beforeAll(async () => {
  await runModuleMigrations(
    `${import.meta.dir}/../drizzle`,
    "__drizzle_migrations_pro_core",
  );
  registerForTest(proCore, app);
  const core = join(import.meta.dir, "../../../..");
  const { default: crm } = (await import(
    join(core, "packages/modules-free/crm/src/index.ts")
  )) as { default: SentrelloModule };
  registerForTest(crm, app);

  const signUp = await signUpAsOwner({
    email: emails.owner,
    password: "correct-horse-battery-staple",
    name: "Owner",
  });
  const cookie = signUp.headers.get("set-cookie");
  if (!cookie) throw new Error("sign-up returned no session cookie");
  headers = new Headers({ cookie, "content-type": "application/json" });

  const org = await auth.api.createOrganization({
    body: { name: `Formulas ${suffix}`, slug: `formulas-${suffix}` },
    headers,
  });
  if (!org) throw new Error("could not create organization");
  orgId = org.id;
  await auth.api.setActiveOrganization({
    body: { organizationId: orgId },
    headers,
  });

  // A second business. The question this exists for is the only one that can
  // go catastrophically wrong here: whose numbers a formula is worked out on.
  const otherSignUp = await signUpAsOwner({
    email: emails.other,
    password: "correct-horse-battery-staple",
    name: "Somebody else",
  });
  const otherCookie = otherSignUp.headers.get("set-cookie");
  if (!otherCookie) throw new Error("sign-up returned no session cookie");
  otherHeaders = new Headers({
    cookie: otherCookie,
    "content-type": "application/json",
  });
  const otherOrg = await auth.api.createOrganization({
    body: {
      name: `Formulas other ${suffix}`,
      slug: `formulas-other-${suffix}`,
    },
    headers: otherHeaders,
  });
  if (!otherOrg) throw new Error("could not create organization");
  otherOrgId = otherOrg.id;
  await auth.api.setActiveOrganization({
    body: { organizationId: otherOrgId },
    headers: otherHeaders,
  });

  // The custom field the weighted-value formula multiplies by, defined the way
  // a business defines one.
  for (const business of [orgId, otherOrgId]) {
    await db
      .insert(schema.crmSettings)
      .values({
        organizationId: business,
        customFields: [
          {
            id: "probability",
            label: "Probability",
            type: "number",
            appliesTo: "deal",
          },
        ],
      })
      .onConflictDoUpdate({
        target: schema.crmSettings.organizationId,
        set: {
          customFields: [
            {
              id: "probability",
              label: "Probability",
              type: "number",
              appliesTo: "deal",
            },
          ],
        },
      });
  }
});

afterAll(async () => {
  for (const org of [orgId, otherOrgId]) {
    await db.delete(formulaFields).where(eq(formulaFields.organizationId, org));
    await db
      .delete(schema.recordEvents)
      .where(eq(schema.recordEvents.organizationId, org));
    for (const table of [
      schema.deals,
      schema.contacts,
      schema.companies,
      schema.crmSettings,
    ]) {
      await db.delete(table).where(eq(table.organizationId, org));
    }
    await db.delete(schema.member).where(eq(schema.member.organizationId, org));
    await db
      .delete(schema.organizations)
      .where(eq(schema.organizations.id, org));
  }
  const users = await db
    .select({ id: schema.user.id })
    .from(schema.user)
    .where(inArray(schema.user.email, [emails.owner, emails.other]));
  for (const u of users) {
    await db.delete(schema.session).where(eq(schema.session.userId, u.id));
    await db.delete(schema.account).where(eq(schema.account.userId, u.id));
    await db.delete(schema.user).where(eq(schema.user.id, u.id));
  }
});

const PROBABILITY = [
  {
    id: "probability",
    label: "Probability",
    type: "number" as const,
    appliesTo: "deal",
  },
];

const def = (
  key: string,
  expression: FormulaDef["expression"],
  result: FormulaDef["result"] = "whole",
): FormulaDef => ({
  subject: "deal",
  key,
  label: key,
  result,
  expression,
});

test("each operation, on real numbers", () => {
  const record = { amountCents: 100_000, customValues: { probability: 30 } };
  const answers = computeFormulas(
    [
      def("plus", {
        op: "add",
        left: { op: "field", name: "amountCents" },
        right: { op: "number", value: 500 },
      }),
      def("minus", {
        op: "subtract",
        left: { op: "field", name: "amountCents" },
        right: { op: "number", value: 500 },
      }),
      def("times", {
        op: "multiply",
        left: { op: "custom", name: "probability" },
        right: { op: "number", value: 3 },
      }),
      def("over", {
        op: "divide",
        left: { op: "field", name: "amountCents" },
        right: { op: "number", value: 8 },
      }),
      def("bare", { op: "field", name: "amountCents" }),
      def("borrowed", {
        op: "add",
        left: { op: "formula", name: "bare" },
        right: { op: "number", value: 1 },
      }),
    ],
    record,
    PROBABILITY,
  );

  expect(answers.plus?.value).toBe(100_500);
  expect(answers.minus?.value).toBe(99_500);
  expect(answers.times?.value).toBe(90);
  // Rounded to the nearest whole number at the step it happens, which is the
  // only answer available when the unit is a cent.
  expect(answers.over?.value).toBe(12_500);
  expect(answers.bare?.value).toBe(100_000);
  expect(answers.borrowed?.value).toBe(100_001);
});

test("days since a date is whole days, counted in UTC", () => {
  const now = new Date("2026-09-17T09:00:00.000Z");
  const answers = computeFormulas(
    [
      {
        subject: "contact",
        key: "quiet",
        label: "Days quiet",
        result: "days",
        expression: { op: "daysSince", field: "lastSeenAt" },
      },
    ],
    { lastSeenAt: new Date("2026-09-10T23:30:00.000Z") },
    [],
    now,
  );
  expect(answers.quiet).toEqual({ value: 7, kind: "days" });
});

test("a weighted value stays exact to the cent", () => {
  // £1,234.57 at 30% — the arithmetic that would drift if a formula were ever
  // allowed to hold 0.3.
  const answers = computeFormulas(
    [
      def(
        "weighted",
        {
          op: "divide",
          left: {
            op: "multiply",
            left: { op: "field", name: "amountCents" },
            right: { op: "custom", name: "probability" },
          },
          right: { op: "number", value: 100 },
        },
        "money",
      ),
    ],
    { amountCents: 123_457, customValues: { probability: 30 } },
    PROBABILITY,
  );
  expect(answers.weighted).toEqual({ value: 37_037, kind: "money" });
  expect(Number.isInteger(answers.weighted?.value)).toBe(true);
});

test("a missing input is a dash and a reason, not a zero", () => {
  const answers = computeFormulas(
    [
      def("weighted", {
        op: "multiply",
        left: { op: "field", name: "amountCents" },
        right: { op: "custom", name: "probability" },
      }),
    ],
    { amountCents: 100_000, customValues: {} },
    PROBABILITY,
  );
  expect(answers.weighted?.value).toBeNull();
  expect(answers.weighted?.reason).toBe("no value for Probability");
});

test("a value that is not a whole number is refused rather than rounded", () => {
  const answers = computeFormulas(
    [def("half", { op: "custom", name: "probability" })],
    { customValues: { probability: 2.5 } },
    PROBABILITY,
  );
  expect(answers.half?.value).toBeNull();
  expect(answers.half?.reason).toBe("Probability is not a whole number");
});

test("dividing by zero says so", () => {
  const answers = computeFormulas(
    [
      def("share", {
        op: "divide",
        left: { op: "field", name: "amountCents" },
        right: { op: "custom", name: "probability" },
      }),
    ],
    { amountCents: 100_000, customValues: { probability: 0 } },
    PROBABILITY,
  );
  expect(answers.share?.value).toBeNull();
  expect(answers.share?.reason).toBe("divided by zero");
});

test("two formulas that ask for each other produce a sentence, not a hang", () => {
  const answers = computeFormulas(
    [
      def("one", { op: "formula", name: "two" }),
      def("two", { op: "formula", name: "one" }),
    ],
    { amountCents: 1 },
    [],
  );
  expect(answers.one?.value).toBeNull();
  expect(answers.one?.reason).toBe("this formula ends up asking for itself");
  expect(answers.two?.value).toBeNull();
});

test("a formula naming a field that no longer exists still draws", () => {
  const answers = computeFormulas(
    [def("gone", { op: "custom", name: "boiler_size" })],
    { customValues: {} },
    PROBABILITY,
  );
  expect(answers.gone).toEqual({
    value: null,
    kind: "whole",
    reason: '"boiler_size" is not a field any more',
  });
});

test("a formula is defined, read back, and worked out over real deals", async () => {
  await deal(headers, `Boiler swap ${suffix}`, 123_457, 30);
  await deal(headers, `No probability ${suffix}`, 50_000);

  const saved = await put("/api/crm/formulas", {
    formulas: [
      {
        subject: "deal",
        label: "Weighted value",
        result: "money",
        expression: {
          op: "divide",
          left: {
            op: "multiply",
            left: { op: "field", name: "amountCents" },
            right: { op: "custom", name: "probability" },
          },
          right: { op: "number", value: 100 },
        },
      },
    ],
  });
  expect(saved.status).toBe(200);
  expect((await saved.json()) as { formulas: { key: string }[] }).toMatchObject(
    {
      formulas: [{ key: "weighted_value", label: "Weighted value" }],
    },
  );

  const values = await req("/api/crm/formulas/values?subject=deal");
  expect(values.status).toBe(200);
  const body = (await values.json()) as {
    rows: {
      name: string;
      values: Record<string, { value: number | null; reason?: string }>;
    }[];
  };
  const worked = body.rows.find((row) => row.name.startsWith("Boiler swap"));
  const missing = body.rows.find((row) =>
    row.name.startsWith("No probability"),
  );
  expect(worked?.values.weighted_value?.value).toBe(37_037);
  expect(missing?.values.weighted_value?.value).toBeNull();
  expect(missing?.values.weighted_value?.reason).toBe(
    "no value for Probability",
  );
});

test("a formula cannot read another business's numbers", async () => {
  await deal(otherHeaders, `Somebody else's deal ${suffix}`, 999_999, 90);

  // The other business has no formulas of its own, and cannot see ours.
  const theirs = await req("/api/crm/formulas", undefined, otherHeaders);
  expect(((await theirs.json()) as { formulas: unknown[] }).formulas).toEqual(
    [],
  );

  // And our preview, with our formula on it, never reaches their deal.
  const values = await req("/api/crm/formulas/values?subject=deal");
  const body = (await values.json()) as { rows: { name: string }[] };
  expect(body.rows.some((row) => row.name.includes("Somebody else's"))).toBe(
    false,
  );

  // Stated against the rows the database holds rather than against the API
  // only, so a change to the route cannot quietly make this pass.
  const stored = await db
    .select({ organizationId: formulaFields.organizationId })
    .from(formulaFields);
  expect(stored.every((row) => row.organizationId === orgId)).toBe(true);
});

test("a formula that would end up asking for itself is refused on the way in", async () => {
  const refused = await put("/api/crm/formulas", {
    formulas: [
      {
        subject: "deal",
        label: "One",
        result: "whole",
        expression: { op: "formula", name: "two" },
      },
      {
        subject: "deal",
        label: "Two",
        result: "whole",
        expression: { op: "formula", name: "one" },
      },
    ],
  });
  expect(refused.status).toBe(400);
  expect((await refused.json()) as { error: string }).toMatchObject({
    error: '"One" ends up asking for itself',
  });
});

test("nothing outside the allow-list can be named", async () => {
  for (const [expression, saying] of [
    [
      { op: "field", name: "organizationId" },
      'there is no field called "organizationId" here',
    ],
    [
      { op: "field", name: "createdAt" },
      '"Opened" is a date — use "days since" to turn it into a number',
    ],
    [
      { op: "sqrt", of: { op: "number", value: 4 } },
      '"sqrt" is not something a formula can do',
    ],
    [
      { op: "number", value: 1.5 },
      "a number in a formula must be a whole number",
    ],
  ] as const) {
    const refused = await put("/api/crm/formulas", {
      formulas: [
        { subject: "deal", label: "Naughty", result: "whole", expression },
      ],
    });
    expect(refused.status).toBe(400);
    expect(((await refused.json()) as { error: string }).error).toBe(saying);
  }
});

/**
 * And the half that makes the other half worth having: the values on the
 * lists.
 *
 * A computed field lived on its own settings screen until now — defined,
 * correct, and in front of nobody. Somebody looks at their contacts, their
 * companies and their deals in the lists, so these tests go through the CRM's
 * real list route rather than through the arithmetic, which was never the part
 * in doubt.
 */

/** Enough rows that a query per record would be obvious in the count. */
const PAGE = 24;

async function contacts(
  who: string,
  label: string,
  seenDaysAgo: (number | null)[],
) {
  return db
    .insert(schema.contacts)
    .values(
      seenDaysAgo.map((days, i) => ({
        organizationId: who,
        name: `${label} ${i} ${suffix}`,
        email: `${label}-${i}-${suffix}-${who.slice(0, 6)}@example.test`
          .toLowerCase()
          .replace(/\s+/g, "-"),
        lastSeenAt:
          days === null ? null : new Date(Date.now() - days * 86_400_000),
      })),
    )
    .returning({ id: schema.contacts.id, name: schema.contacts.name });
}

/** The one formula these tests read off a contact row. */
const daysQuiet = {
  subject: "contact",
  label: "Days quiet",
  result: "days",
  expression: { op: "daysSince", field: "lastSeenAt" },
};

type Listed = {
  contacts: {
    id: string;
    name: string;
    computed?: Record<
      string,
      { value: number | null; kind?: string; reason?: string }
    >;
  }[];
  computedColumns?: { key: string; label: string; kind?: string }[];
};

const listContacts = async (who = headers, perPage = 100) =>
  (
    await req(`/api/contacts?perPage=${perPage}`, undefined, who)
  ).json() as Promise<Listed>;

test("a formula shows up on the contact list, not only where it was defined", async () => {
  await contacts(
    orgId,
    "Listed",
    Array.from({ length: PAGE }, (_, i) => i + 1),
  );
  const saved = await put("/api/crm/formulas", { formulas: [daysQuiet] });
  expect(saved.status).toBe(200);

  const body = await listContacts();
  expect(body.computedColumns).toEqual([
    { key: "days_quiet", label: "Days quiet", kind: "days" },
  ]);
  const row = body.contacts.find((c) => c.name === `Listed 0 ${suffix}`);
  expect(row?.computed?.days_quiet?.value).toBe(1);
});

test("the definitions are read once for the page, not once for a row", async () => {
  const count = async (perPage: number) => {
    let queries = 0;
    watchQueries.onQuery = () => {
      queries += 1;
    };
    const body = await listContacts(headers, perPage);
    watchQueries.onQuery = undefined;
    return { queries, rows: body.contacts.length };
  };

  const few = await count(4);
  const many = await count(PAGE);

  // The number of rows on the page changed by six times; the number of
  // statements behind it did not change at all. That is the whole contract:
  // the definitions and the business's custom fields are read for the page,
  // and every input a formula wants is already on the row.
  expect(many.rows).toBeGreaterThan(few.rows * 2);
  expect(many.queries).toBe(few.queries);
});

test("a formula that cannot be worked out costs one cell, not the list", async () => {
  // Somebody nobody has ever spoken to: there is no date to count from.
  const [quiet] = await contacts(orgId, "Never spoken to", [null]);

  const body = await listContacts();
  const missing = body.contacts.find((c) => c.id === quiet?.id);
  expect(missing?.computed?.days_quiet).toEqual({
    value: null,
    kind: "days",
    reason: "no value for Last contact",
  });

  // And every other row still has its number.
  const rest = body.contacts.filter((c) => c.id !== quiet?.id);
  expect(rest.length).toBeGreaterThan(1);
  expect(
    rest.every((c) => typeof c.computed?.days_quiet?.value === "number"),
  ).toBe(true);
});

test("the list a formula is worked out over is one business's, never two", async () => {
  await contacts(otherOrgId, "Theirs", [5, 6, 7]);

  const ours = await listContacts();
  expect(ours.contacts.some((c) => c.name.startsWith("Listed 0"))).toBe(true);

  // Their list: their rows, and no column at all — they defined no formula,
  // and ours is not theirs to be worked out over.
  const theirs = await listContacts(otherHeaders);
  expect(theirs.contacts.length).toBe(3);
  expect("computedColumns" in theirs).toBe(false);
  for (const row of theirs.contacts) expect("computed" in row).toBe(false);

  // Stated against the ids rather than the names, so neither list can be
  // carrying the other's rows under a name that happens to match.
  const ourIds = new Set(ours.contacts.map((c) => c.id));
  expect(theirs.contacts.some((c) => ourIds.has(c.id))).toBe(false);
});

/**
 * Deleting a number field a formula used must not lock the page.
 *
 * Every add and remove sends the whole list, and each entry was checked
 * against today's fields: with two formulas on a deleted field, removing either
 * was refused for naming the other's. A formula keeps the field it already
 * had; a new one naming a field that is gone is still refused.
 */
test("a deleted number field does not stop the other formulas being saved", async () => {
  const fieldsAre = (ids: string[]) =>
    db
      .update(schema.crmSettings)
      .set({
        customFields: ids.map((id) => ({
          id,
          label: id,
          type: "number",
          appliesTo: "deal",
        })),
      })
      .where(eq(schema.crmSettings.organizationId, orgId));
  const onGone = (label: string) => ({
    subject: "deal",
    label,
    result: "whole",
    expression: { op: "custom", name: "gone" },
  });

  await fieldsAre(["probability", "gone"]);
  expect(
    (await put("/api/crm/formulas", { formulas: [onGone("A"), onGone("B")] }))
      .status,
  ).toBe(200);
  await fieldsAre(["probability"]);

  const listed = (await (await req("/api/crm/formulas")).json()) as {
    formulas: unknown[];
  };
  const removedOne = await put("/api/crm/formulas", {
    formulas: listed.formulas.slice(0, 1),
  });
  expect(removedOne.status).toBe(200);

  const newlyNamed = await put("/api/crm/formulas", {
    formulas: [...listed.formulas.slice(0, 1), onGone("C")],
  });
  expect(newlyNamed.status).toBe(400);

  await put("/api/crm/formulas", { formulas: [] });
});
