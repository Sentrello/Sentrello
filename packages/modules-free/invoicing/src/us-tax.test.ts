import { afterAll, beforeAll, expect, test } from "bun:test";
import { auth } from "@sentrello/auth";
import { signUpAsOwner } from "@sentrello/auth/testing";
import { db, schema } from "@sentrello/db";
import type { SentrelloEnv } from "@sentrello/module-sdk";
import { and, eq, inArray } from "drizzle-orm";
import { Hono } from "hono";
import invoicing from "./index";
import { usNexusPosition } from "./us-nexus";
import { US_NEXUS_THRESHOLDS, usStateCode } from "./us-nexus-thresholds";

const suffix = crypto.randomUUID().slice(0, 8);
const email = `us-tax-${suffix}@example.test`;
const app = new Hono<SentrelloEnv>();

let orgId: string;
let headers: Headers;
let companyId: string;
let contactId: string;

beforeAll(async () => {
  invoicing.register({
    app,
    registerNav: () => {},
    registerPermission: () => {},
    registerSummary: () => {},
    registerWidget: () => {},
    registerAccountSection: () => {},
    registerSearch: () => {},
    registerPersonalData: () => {},
    registerOnboarding: () => {},
    registerCrawlable: () => {},
    provide: () => {},
    registerJob: () => {},
  });

  const signUp = await signUpAsOwner({
    email,
    password: "correct-horse-battery-staple",
    name: "Owner",
  });
  const cookie = signUp.headers.get("set-cookie");
  if (!cookie) throw new Error("sign-up returned no session cookie");
  headers = new Headers({ cookie, "content-type": "application/json" });

  const org = await auth.api.createOrganization({
    body: { name: `US Tax ${suffix}`, slug: `us-tax-${suffix}` },
    headers,
  });
  if (!org) throw new Error("could not create organization");
  orgId = org.id;
  await auth.api.setActiveOrganization({
    body: { organizationId: orgId },
    headers,
  });

  const [company] = await db
    .insert(schema.companies)
    .values({
      organizationId: orgId,
      name: "Prairie Supply Co",
      country: "US",
      state: "Kansas",
      city: "Wichita",
    })
    .returning();
  if (!company) throw new Error("could not create test company");
  companyId = company.id;

  const [contact] = await db
    .insert(schema.contacts)
    .values({
      organizationId: orgId,
      name: "Dana Buyer",
      email: "dana@prairie.test",
      companyId,
    })
    .returning();
  if (!contact) throw new Error("could not create test contact");
  contactId = contact.id;
});

afterAll(async () => {
  const entries = await db
    .select({ id: schema.journalEntries.id })
    .from(schema.journalEntries)
    .where(eq(schema.journalEntries.organizationId, orgId));
  const entryIds = entries.map((e) => e.id);
  if (entryIds.length > 0) {
    await db
      .delete(schema.journalLines)
      .where(inArray(schema.journalLines.entryId, entryIds));
  }
  const invoices = await db
    .select({ id: schema.invoices.id })
    .from(schema.invoices)
    .where(eq(schema.invoices.organizationId, orgId));
  const invoiceIds = invoices.map((i) => i.id);
  if (invoiceIds.length > 0) {
    await db
      .delete(schema.invoiceLines)
      .where(inArray(schema.invoiceLines.invoiceId, invoiceIds));
  }
  for (const [table, column] of [
    [schema.journalEntries, schema.journalEntries.organizationId],
    [schema.documentTaxes, schema.documentTaxes.organizationId],
    [schema.exemptionCertificates, schema.exemptionCertificates.organizationId],
    [schema.taxDefinitions, schema.taxDefinitions.organizationId],
    [schema.invoices, schema.invoices.organizationId],
    [schema.accounts, schema.accounts.organizationId],
    [schema.contacts, schema.contacts.organizationId],
    [schema.companies, schema.companies.organizationId],
    [schema.documentCounters, schema.documentCounters.organizationId],
  ] as const) {
    await db.delete(table).where(eq(column, orgId));
  }
  await db.delete(schema.member).where(eq(schema.member.organizationId, orgId));
  await db
    .delete(schema.organizations)
    .where(eq(schema.organizations.id, orgId));
  const [u] = await db
    .select({ id: schema.user.id })
    .from(schema.user)
    .where(eq(schema.user.email, email));
  if (u) {
    await db.delete(schema.session).where(eq(schema.session.userId, u.id));
    await db.delete(schema.account).where(eq(schema.account.userId, u.id));
    await db.delete(schema.user).where(eq(schema.user.id, u.id));
  }
});

/* ------------------------------------------------------------------ */
/* The thresholds table itself: reference data has to stay coherent.  */
/* ------------------------------------------------------------------ */

test("every state, DC and Puerto Rico appear in the thresholds table", () => {
  // 50 states + DC + PR.
  expect(Object.keys(US_NEXUS_THRESHOLDS)).toHaveLength(52);
  // The five with no general sales tax, and only those, carry null.
  const none = Object.entries(US_NEXUS_THRESHOLDS)
    .filter(([, t]) => t === null)
    .map(([s]) => s)
    .sort();
  expect(none).toEqual(["DE", "MT", "NH", "OR"]);
  for (const t of Object.values(US_NEXUS_THRESHOLDS)) {
    if (!t) continue;
    expect(t.salesCents).toBeGreaterThanOrEqual(10_000_000);
    if (t.transactions !== null) {
      expect(t.transactions).toBeGreaterThan(0);
    }
  }
});

test("state names and codes both resolve, garbage does not", () => {
  expect(usStateCode("TX")).toBe("TX");
  expect(usStateCode(" tx ")).toBe("TX");
  expect(usStateCode("Texas")).toBe("TX");
  expect(usStateCode("district of columbia")).toBe("DC");
  expect(usStateCode("Ontario")).toBeNull();
  expect(usStateCode("")).toBeNull();
  expect(usStateCode(null)).toBeNull();
});

/* ------------------------------------------------------------------ */
/* Rates by jurisdiction: the manual path, and the stacked posting.   */
/* ------------------------------------------------------------------ */

let stateTaxId: string;
let cityTaxId: string;

test("a tax rate can carry its jurisdiction, and becomes US sales tax", async () => {
  const res = await app.request("http://localhost/api/invoicing/taxes", {
    method: "POST",
    headers,
    body: JSON.stringify({
      name: "Kansas state tax",
      ratePpm: 65_000, // 6.5%
      jurisdiction: "us-ks",
    }),
  });
  expect(res.status).toBe(201);
  const { tax } = (await res.json()) as {
    tax: typeof schema.taxDefinitions.$inferSelect;
  };
  expect(tax.jurisdiction).toBe("US-KS");
  expect(tax.regime).toBe("us");
  // Sales tax is never reclaimed on a purchase; it is part of the cost.
  expect(tax.recoverable).toBe(false);
  stateTaxId = tax.id;

  const city = await app.request("http://localhost/api/invoicing/taxes", {
    method: "POST",
    headers,
    body: JSON.stringify({
      name: "Wichita city tax",
      ratePpm: 10_000, // 1%
      jurisdiction: "US-KS-WICHITA",
    }),
  });
  expect(city.status).toBe(201);
  cityTaxId = ((await city.json()) as { tax: { id: string } }).tax.id;
});

test("the manual lookup stacks the state rate with the city's", async () => {
  const res = await app.request(
    "http://localhost/api/invoicing/us-taxes?state=Kansas&city=Wichita",
    { headers },
  );
  expect(res.status).toBe(200);
  const body = (await res.json()) as {
    source: string;
    taxes: { id: string; jurisdiction: string; ratePpm: number }[];
  };
  expect(body.source).toBe("manual");
  expect(body.taxes.map((t) => t.jurisdiction).sort()).toEqual([
    "US-KS",
    "US-KS-WICHITA",
  ]);

  // A sale elsewhere in the state gets the state rate alone — the city's
  // rate must never follow a customer out of the city.
  const elsewhere = await app.request(
    "http://localhost/api/invoicing/us-taxes?state=KS&city=Topeka",
    { headers },
  );
  const other = (await elsewhere.json()) as {
    taxes: { jurisdiction: string }[];
  };
  expect(other.taxes.map((t) => t.jurisdiction)).toEqual(["US-KS"]);
});

/**
 * The invoice form asks "who is this for", not "where are they".
 *
 * It used to ask the second question in the browser, by fetching every
 * company and finding the one on the chosen contact. That list is capped at a
 * thousand rows, so at a business with more companies than that the address
 * was simply not found and the invoice went out with no tax on it. The
 * address is the server's to read, from the contact.
 */
test("the lookup resolves the customer's own address from the contact", async () => {
  const res = await app.request(
    `http://localhost/api/invoicing/us-taxes?contactId=${contactId}`,
    { headers },
  );
  expect(res.status).toBe(200);
  const body = (await res.json()) as {
    taxes: { jurisdiction: string; ratePpm: number }[];
  };
  // The same answer the address parameters give for Wichita, Kansas — the
  // state rate and the city's, stacked, in millionths.
  expect(body.taxes.map((t) => t.jurisdiction).sort()).toEqual([
    "US-KS",
    "US-KS-WICHITA",
  ]);
  expect(body.taxes.map((t) => t.ratePpm).sort((a, b) => a - b)).toEqual([
    10_000, 65_000,
  ]);
});

test("a customer with no US address is offered nothing rather than refused", async () => {
  const [abroad] = await db
    .insert(schema.companies)
    .values({
      organizationId: orgId,
      name: "Prairie Supply Canada",
      country: "Canada",
      state: "Ontario",
    })
    .returning();
  if (!abroad) throw new Error("could not create the overseas company");
  const [theirBuyer] = await db
    .insert(schema.contacts)
    .values({
      organizationId: orgId,
      name: "Sam Abroad",
      companyId: abroad.id,
    })
    .returning();
  if (!theirBuyer) throw new Error("could not create the overseas contact");

  // No local rates is an answer, not a failure: the form draws no offer and
  // the rest of the invoice is unaffected.
  for (const id of [theirBuyer.id, crypto.randomUUID()]) {
    const res = await app.request(
      `http://localhost/api/invoicing/us-taxes?contactId=${id}`,
      { headers },
    );
    expect(res.status).toBe(200);
    expect(((await res.json()) as { taxes: unknown[] }).taxes).toEqual([]);
  }

  await db.delete(schema.contacts).where(eq(schema.contacts.id, theirBuyer.id));
  await db.delete(schema.companies).where(eq(schema.companies.id, abroad.id));
});

test("stacked jurisdiction taxes total to the cent and post to separate liability accounts", async () => {
  // $1,234.56 at 6.5% + 1%: each tax rounds on its own, per line.
  const res = await app.request("http://localhost/api/invoices", {
    method: "POST",
    headers,
    body: JSON.stringify({
      contactId,
      currency: "USD",
      lines: [
        {
          description: "Shop fittings",
          quantity: 1,
          unitPrice: 123_456,
          taxDefinitionIds: [stateTaxId, cityTaxId],
        },
      ],
    }),
  });
  expect(res.status).toBe(201);
  const { invoice } = (await res.json()) as {
    invoice: typeof schema.invoices.$inferSelect;
  };
  // 123456 × 6.5% = 8024.64 → 8025; × 1% = 1234.56 → 1235.
  expect(invoice.taxCents).toBe(8025 + 1235);
  expect(invoice.totalCents).toBe(123_456 + 8025 + 1235);

  // The entry is balanced and each jurisdiction has its own account.
  const [entry] = await db
    .select({ id: schema.journalEntries.id })
    .from(schema.journalEntries)
    .where(
      and(
        eq(schema.journalEntries.organizationId, orgId),
        eq(schema.journalEntries.source, `invoice:${invoice.id}`),
      ),
    );
  if (!entry) throw new Error("no journal entry for the invoice");
  const lines = await db
    .select({
      code: schema.accounts.code,
      debitCents: schema.journalLines.debitCents,
      creditCents: schema.journalLines.creditCents,
    })
    .from(schema.journalLines)
    .innerJoin(
      schema.accounts,
      eq(schema.journalLines.accountId, schema.accounts.id),
    )
    .where(eq(schema.journalLines.entryId, entry.id));

  const debits = lines.reduce((sum, l) => sum + l.debitCents, 0);
  const credits = lines.reduce((sum, l) => sum + l.creditCents, 0);
  expect(debits).toBe(credits);

  const stateAccount = lines.find(
    (l) => l.code === `2200-${stateTaxId.slice(0, 8)}`,
  );
  const cityAccount = lines.find(
    (l) => l.code === `2200-${cityTaxId.slice(0, 8)}`,
  );
  expect(stateAccount?.creditCents).toBe(8025);
  expect(cityAccount?.creditCents).toBe(1235);
});

test("a lone US tax still gets its own liability account, not the shared one", async () => {
  const res = await app.request("http://localhost/api/invoices", {
    method: "POST",
    headers,
    body: JSON.stringify({
      contactId,
      currency: "USD",
      lines: [
        {
          description: "Consulting",
          quantity: 1,
          unitPrice: 10_000,
          taxDefinitionIds: [stateTaxId],
        },
      ],
    }),
  });
  expect(res.status).toBe(201);
  const { invoice } = (await res.json()) as { invoice: { id: string } };

  const [entry] = await db
    .select({ id: schema.journalEntries.id })
    .from(schema.journalEntries)
    .where(
      and(
        eq(schema.journalEntries.organizationId, orgId),
        eq(schema.journalEntries.source, `invoice:${invoice.id}`),
      ),
    );
  if (!entry) throw new Error("no journal entry for the invoice");
  const lines = await db
    .select({
      code: schema.accounts.code,
      credit: schema.journalLines.creditCents,
    })
    .from(schema.journalLines)
    .innerJoin(
      schema.accounts,
      eq(schema.journalLines.accountId, schema.accounts.id),
    )
    .where(eq(schema.journalLines.entryId, entry.id));
  expect(
    lines.find((l) => l.code === `2200-${stateTaxId.slice(0, 8)}`)?.credit,
  ).toBe(650);
  expect(lines.find((l) => l.code === "2200")).toBeUndefined();
});

/* ------------------------------------------------------------------ */
/* Nexus: warned before the threshold, not after.                     */
/* ------------------------------------------------------------------ */

test("a business approaching a state's threshold is warned before crossing it", async () => {
  // Kansas: $100,000. The two invoices above put ~$1,345 into KS; add a
  // large one to reach ~85% of the threshold.
  const res = await app.request("http://localhost/api/invoices", {
    method: "POST",
    headers,
    body: JSON.stringify({
      contactId,
      currency: "USD",
      lines: [
        {
          description: "Annual supply contract",
          quantity: 1,
          unitPrice: 8_365_000, // $83,650
          taxDefinitionIds: [stateTaxId],
        },
      ],
    }),
  });
  expect(res.status).toBe(201);

  const position = await usNexusPosition(orgId);
  const ks = position.states.find((s) => s.state === "KS");
  if (!ks) throw new Error("Kansas missing from the nexus position");
  // 123456 + 10000 + 8365000 = 8498456 ≈ 85% of 10,000,000.
  expect(ks.yearCents).toBe(123_456 + 10_000 + 8_365_000);
  expect(ks.status).toBe("approaching");
  expect(ks.collecting).toBe(true); // the US-KS rate exists

  const route = await app.request("http://localhost/api/invoicing/us-nexus", {
    headers,
  });
  expect(route.status).toBe(200);
  const body = (await route.json()) as {
    states: { state: string; status: string; advice: string }[];
  };
  const row = body.states.find((s) => s.state === "KS");
  expect(row?.status).toBe("approaching");
  expect(row?.advice).toContain("approaching");
});

test("crossing the threshold turns the warning into 'over'", async () => {
  const res = await app.request("http://localhost/api/invoices", {
    method: "POST",
    headers,
    body: JSON.stringify({
      contactId,
      currency: "USD",
      lines: [
        {
          description: "Second supply contract",
          quantity: 1,
          unitPrice: 2_000_000, // $20,000 — over $100k cumulative
          taxDefinitionIds: [stateTaxId],
        },
      ],
    }),
  });
  expect(res.status).toBe(201);

  const position = await usNexusPosition(orgId);
  const ks = position.states.find((s) => s.state === "KS");
  expect(ks?.status).toBe("over");

  /*
   * And for books not kept in dollars nothing is compared: the same sales in
   * Canadian dollars are not over, under or near a US-dollar threshold.
   */
  const [was] = await db
    .select({ baseCurrency: schema.organizations.baseCurrency })
    .from(schema.organizations)
    .where(eq(schema.organizations.id, orgId));
  await db
    .update(schema.organizations)
    .set({ baseCurrency: "CAD" })
    .where(eq(schema.organizations.id, orgId));
  try {
    const canadian = await usNexusPosition(orgId);
    expect(canadian.currency).toBe("CAD");
    expect(canadian.states.find((s) => s.state === "KS")?.status).toBe(
      "unknown",
    );
  } finally {
    await db
      .update(schema.organizations)
      .set({ baseCurrency: was?.baseCurrency ?? "USD" })
      .where(eq(schema.organizations.id, orgId));
  }
});

/* ------------------------------------------------------------------ */
/* Exemption certificates: evidence recorded, expiry enforced.        */
/* ------------------------------------------------------------------ */

let certificateId: string;

test("an exempt sale with a valid certificate charges no tax and records the evidence", async () => {
  const cert = await app.request("http://localhost/api/invoicing/exemptions", {
    method: "POST",
    headers,
    body: JSON.stringify({
      companyId,
      number: "KS-EX-004521",
      state: "Kansas",
      reason: "resale",
      expiresAt: new Date(Date.now() + 365 * 86_400_000).toISOString(),
    }),
  });
  expect(cert.status).toBe(201);
  const created = (await cert.json()) as {
    certificate: { id: string; state: string; status: string };
  };
  expect(created.certificate.state).toBe("KS");
  expect(created.certificate.status).toBe("valid");
  certificateId = created.certificate.id;

  // The browser sends taxed lines; the certificate overrides them all.
  const res = await app.request("http://localhost/api/invoices", {
    method: "POST",
    headers,
    body: JSON.stringify({
      contactId,
      currency: "USD",
      exemptionCertificateId: certificateId,
      lines: [
        {
          description: "Wholesale stock",
          quantity: 10,
          unitPrice: 5_000,
          taxDefinitionIds: [stateTaxId, cityTaxId],
        },
      ],
    }),
  });
  expect(res.status).toBe(201);
  const { invoice } = (await res.json()) as {
    invoice: typeof schema.invoices.$inferSelect;
  };
  expect(invoice.taxCents).toBe(0);
  expect(invoice.totalCents).toBe(50_000);
  expect(invoice.exemptionCertificateId).toBe(certificateId);

  // The document's tax band says exempt — the figure a return asks for.
  const bands = await db
    .select()
    .from(schema.documentTaxes)
    .where(
      and(
        eq(schema.documentTaxes.documentType, "invoice"),
        eq(schema.documentTaxes.documentId, invoice.id),
      ),
    );
  expect(bands).toHaveLength(1);
  expect(bands[0]?.categoryCode).toBe("E");
  expect(bands[0]?.taxCents).toBe(0);
  expect(bands[0]?.taxableCents).toBe(50_000);
});

test("an expired certificate does not silently keep exempting", async () => {
  // The certificate dies.
  await db
    .update(schema.exemptionCertificates)
    .set({ expiresAt: new Date(Date.now() - 86_400_000) })
    .where(eq(schema.exemptionCertificates.id, certificateId));

  const res = await app.request("http://localhost/api/invoices", {
    method: "POST",
    headers,
    body: JSON.stringify({
      contactId,
      currency: "USD",
      exemptionCertificateId: certificateId,
      lines: [{ description: "More stock", quantity: 1, unitPrice: 5_000 }],
    }),
  });
  expect(res.status).toBe(422);
  const body = (await res.json()) as { error: string };
  expect(body.error).toContain("expired");

  // And the list says so, rather than leaving it to be discovered.
  const list = await app.request("http://localhost/api/invoicing/exemptions", {
    headers,
  });
  const { certificates } = (await list.json()) as {
    certificates: { id: string; status: string }[];
  };
  expect(certificates.find((c) => c.id === certificateId)?.status).toBe(
    "expired",
  );
});

/**
 * A certificate expiring today is good today.
 *
 * The expiry is a day — `dayFrom` writes it, as midnight UTC of the day somebody
 * typed — and the status compared it with an *instant*. So a certificate valid
 * through the 15th read "expired" from one second past midnight on the 15th, and
 * from six in the evening on the 14th for a business in Denver. The state's own
 * test is whether it was valid *on the day of the sale*, which the schema comment
 * beside the table says in those words.
 *
 * The enforcement already compared it with the invoice's issue date, which is also
 * a day, and was therefore right — so the screen said expired while the sale would
 * have been exempted. Two answers to one question, and the one a person reads was
 * the wrong one: somebody chases a customer for a certificate they do not need, or
 * charges tax they should not.
 */
test("a certificate whose last day is today still exempts, and says valid", async () => {
  const today = new Date();
  today.setUTCHours(0, 0, 0, 0);
  await db
    .update(schema.exemptionCertificates)
    .set({ expiresAt: today, revokedAt: null })
    .where(eq(schema.exemptionCertificates.id, certificateId));

  const list = await app.request("http://localhost/api/invoicing/exemptions", {
    headers,
  });
  const { certificates } = (await list.json()) as {
    certificates: { id: string; status: string }[];
  };
  const status = certificates.find((c) => c.id === certificateId)?.status;
  expect(status, "a certificate good until today read as expired").not.toBe(
    "expired",
  );

  /*
   * And the sale it covers is accepted, which is the half that refused.
   *
   * Taken away again afterwards: the filing report further down this file sums
   * every exempt sale in the period, so a draft left here is five thousand cents
   * added to a figure another test asserts exactly. Found by that test failing.
   */
  const res = await app.request("http://localhost/api/invoices", {
    method: "POST",
    headers,
    body: JSON.stringify({
      contactId,
      currency: "USD",
      exemptionCertificateId: certificateId,
      lines: [{ description: "Last day stock", quantity: 1, unitPrice: 5_000 }],
    }),
  });
  expect(res.status).toBe(201);
  const { invoice } = (await res.json()) as { invoice: { id: string } };
  await db
    .delete(schema.invoiceLines)
    .where(eq(schema.invoiceLines.invoiceId, invoice.id));
  await db.delete(schema.invoices).where(eq(schema.invoices.id, invoice.id));
});

test("a draft written under a certificate is re-checked on the day it is issued", async () => {
  // Bring the certificate back to life, draft under it, kill it, issue.
  await db
    .update(schema.exemptionCertificates)
    .set({ expiresAt: new Date(Date.now() + 30 * 86_400_000) })
    .where(eq(schema.exemptionCertificates.id, certificateId));

  const draft = await app.request("http://localhost/api/invoices", {
    method: "POST",
    headers,
    body: JSON.stringify({
      contactId,
      currency: "USD",
      status: "draft",
      exemptionCertificateId: certificateId,
      lines: [{ description: "Held order", quantity: 1, unitPrice: 7_500 }],
    }),
  });
  expect(draft.status).toBe(201);
  const { invoice } = (await draft.json()) as { invoice: { id: string } };

  await db
    .update(schema.exemptionCertificates)
    .set({ expiresAt: new Date(Date.now() - 86_400_000) })
    .where(eq(schema.exemptionCertificates.id, certificateId));

  const issue = await app.request(
    `http://localhost/api/invoices/${invoice.id}/issue`,
    { method: "POST", headers, body: JSON.stringify({}) },
  );
  expect(issue.status).toBe(422);
  expect(((await issue.json()) as { error: string }).error).toContain(
    "expired",
  );
});

test("putting a certificate on a draft keeps its discount", async () => {
  // The re-price from the stored lines read the discount from the body, which
  // had none, so the certificate took 10% off the customer's price back off.
  await db
    .update(schema.exemptionCertificates)
    .set({ expiresAt: new Date(Date.now() + 30 * 86_400_000) })
    .where(eq(schema.exemptionCertificates.id, certificateId));
  const draft = await app.request("http://localhost/api/invoices", {
    method: "POST",
    headers,
    body: JSON.stringify({
      contactId,
      currency: "USD",
      status: "draft",
      discountType: "percent",
      discountValue: 1000,
      lines: [{ description: "Discounted", quantity: 1, unitPrice: 10_000 }],
    }),
  });
  expect(draft.status).toBe(201);
  const { invoice } = (await draft.json()) as { invoice: { id: string } };
  const patched = await app.request(
    `http://localhost/api/invoices/${invoice.id}`,
    {
      method: "PATCH",
      headers,
      body: JSON.stringify({ exemptionCertificateId: certificateId }),
    },
  );
  expect(patched.status).toBe(200);
  const [row] = await db
    .select()
    .from(schema.invoices)
    .where(eq(schema.invoices.id, invoice.id));
  expect(row?.exemptionCertificateId).toBe(certificateId);
  expect(row?.discountType).toBe("percent");
  expect(row?.discountCents).toBe(1_000);
  // Taken away again: the filing report below sums every exempt sale.
  await db
    .delete(schema.invoiceLines)
    .where(eq(schema.invoiceLines.invoiceId, invoice.id));
  await db.delete(schema.invoices).where(eq(schema.invoices.id, invoice.id));
});

test("a revoked certificate refuses too", async () => {
  await db
    .update(schema.exemptionCertificates)
    .set({ expiresAt: new Date(Date.now() + 30 * 86_400_000) })
    .where(eq(schema.exemptionCertificates.id, certificateId));
  const revoke = await app.request(
    `http://localhost/api/invoicing/exemptions/${certificateId}/revoke`,
    { method: "POST", headers },
  );
  expect(revoke.status).toBe(200);

  const res = await app.request("http://localhost/api/invoices", {
    method: "POST",
    headers,
    body: JSON.stringify({
      contactId,
      currency: "USD",
      exemptionCertificateId: certificateId,
      lines: [{ description: "Stock", quantity: 1, unitPrice: 5_000 }],
    }),
  });
  expect(res.status).toBe(422);
  expect(((await res.json()) as { error: string }).error).toContain("revoked");
});

/* ------------------------------------------------------------------ */
/* Filing figures: per jurisdiction, reconciled to the ledger.        */
/* ------------------------------------------------------------------ */

test("filing figures for the period reconcile to the ledger, jurisdiction by jurisdiction", async () => {
  const year = new Date().getUTCFullYear();
  const res = await app.request(
    `http://localhost/api/invoicing/us-filing?from=${year}-01-01&to=${year}-12-31`,
    { headers },
  );
  expect(res.status).toBe(200);
  const report = (await res.json()) as {
    jurisdictions: {
      jurisdiction: string;
      taxableCents: number;
      taxCents: number;
      ledgerTaxCents: number;
    }[];
    exempt: { state: string; exemptCents: number; invoices: number }[];
  };

  const ks = report.jurisdictions.find((j) => j.jurisdiction === "US-KS");
  const wichita = report.jurisdictions.find(
    (j) => j.jurisdiction === "US-KS-WICHITA",
  );
  if (!ks || !wichita) throw new Error("jurisdictions missing from filing");

  // Every taxed invoice above: 123456 + 10000 + 8365000 + 2000000 to the
  // state; the city taxed only the first.
  expect(ks.taxableCents).toBe(123_456 + 10_000 + 8_365_000 + 2_000_000);
  expect(wichita.taxableCents).toBe(123_456);
  expect(wichita.taxCents).toBe(1235);

  // The check an accountant runs before filing: documents and books agree.
  expect(ks.ledgerTaxCents).toBe(ks.taxCents);
  expect(wichita.ledgerTaxCents).toBe(wichita.taxCents);

  // The exempt sale is accounted for, under its certificate's state.
  const exemptKs = report.exempt.find((e) => e.state === "KS");
  expect(exemptKs?.exemptCents).toBe(50_000);
  expect(exemptKs?.invoices).toBe(1);
});

/**
 * A return filed up to today includes today.
 *
 * The route read "to=2026-03-31" as an instant, which for a bare date is
 * midnight — so every document raised on the period's last day fell out of
 * both columns of the return. Both columns agreed with each other, so the
 * figure looked reconciled and was short by a day's sales, every quarter.
 */
test("the period's last day is in the period", async () => {
  const year = new Date().getUTCFullYear();
  const today = new Date().toISOString().slice(0, 10);
  const whole = (await (
    await app.request(
      `http://localhost/api/invoicing/us-filing?from=${year}-01-01&to=${year}-12-31`,
      { headers },
    )
  ).json()) as { jurisdictions: { jurisdiction: string; taxCents: number }[] };
  const toToday = (await (
    await app.request(
      `http://localhost/api/invoicing/us-filing?from=${year}-01-01&to=${today}`,
      { headers },
    )
  ).json()) as { jurisdictions: { jurisdiction: string; taxCents: number }[] };

  const of = (report: typeof whole, jurisdiction: string) =>
    report.jurisdictions.find((j) => j.jurisdiction === jurisdiction)?.taxCents;
  expect(of(whole, "US-KS")).toBeGreaterThan(0);
  expect(of(toToday, "US-KS")).toBe(of(whole, "US-KS") as number);
});

/**
 * A Canadian business invoicing a customer in Ontario.
 *
 * Picking the customer left every line on No tax, because this route only
 * ever answered for the US. Place of supply follows the buyer, so Ontario is
 * HST at 13% from Montreal too, and a buyer in Kansas is a zero-rated export.
 */
test("a Canadian business is offered the rates of its customer's province", async () => {
  await db
    .update(schema.organizations)
    .set({ countryCode: "CA", region: "QC" })
    .where(eq(schema.organizations.id, orgId));
  const rate = (
    name: string,
    ratePpm: number,
    jurisdiction: string,
    categoryCode = "S",
  ) => ({
    organizationId: orgId,
    name,
    rateBp: Math.round(ratePpm / 100),
    ratePpm,
    jurisdiction,
    categoryCode,
    regime: "ca",
  });
  const made = await db
    .insert(schema.taxDefinitions)
    .values([
      rate("GST 5%", 50_000, "CA"),
      rate("HST 13% (Ontario)", 130_000, "CA-ON"),
      rate("QST 9.975%", 99_750, "CA-QC"),
      rate("Zero-rated", 0, "CA", "Z"),
    ])
    .returning({
      id: schema.taxDefinitions.id,
      name: schema.taxDefinitions.name,
    });
  const idOf = (name: string) => made.find((m) => m.name === name)?.id;

  const [ontario] = await db
    .insert(schema.companies)
    .values({
      organizationId: orgId,
      name: "Lakeshore Ltd",
      country: "CA",
      state: "Ontario",
    })
    .returning();
  const [buyer] = await db
    .insert(schema.contacts)
    .values({
      organizationId: orgId,
      name: "Sam Ontario",
      companyId: ontario?.id,
    })
    .returning();
  const [quebec] = await db
    .insert(schema.companies)
    .values({
      organizationId: orgId,
      name: "Plateau Inc",
      country: "CA",
      state: "QC",
    })
    .returning();
  const [quebecer] = await db
    .insert(schema.contacts)
    .values({
      organizationId: orgId,
      name: "Sam Quebec",
      companyId: quebec?.id,
    })
    .returning();
  const answer = async (id: string) =>
    (await (
      await app.request(
        `http://localhost/api/invoicing/us-taxes?contactId=${id}`,
        {
          headers,
        },
      )
    ).json()) as {
      source: string;
      taxes: { id: string }[];
      missing: string[];
      missingRates?: unknown[];
    };
  const ask = async (id: string) => (await answer(id)).taxes.map((t) => t.id);

  try {
    expect(await ask(buyer?.id ?? "")).toEqual([
      idOf("HST 13% (Ontario)") ?? "",
    ]);
    // The Kansas customer from the top of this file: an export.
    expect(await ask(contactId)).toEqual([idOf("Zero-rated") ?? ""]);

    // Quebec with both rates on file is both, and nothing is missing.
    expect(await answer(quebecer?.id ?? "")).toMatchObject({
      taxes: [{ id: idOf("GST 5%") }, { id: idOf("QST 9.975%") }],
      missing: [],
    });
    // Without the QST there is no suggestion, and the answer says why: the
    // form used to fill the gap with the default rate, GST alone.
    await db
      .update(schema.taxDefinitions)
      .set({ active: false })
      .where(eq(schema.taxDefinitions.id, idOf("QST 9.975%") ?? ""));
    expect(await answer(quebecer?.id ?? "")).toEqual({
      source: "place-of-supply",
      taxes: [],
      missing: ["QST 9.975%"],
      // And where it has to be filed to count: the name alone sent people to
      // add it with no jurisdiction, which nothing matches.
      missingRates: [
        { name: "QST 9.975%", ratePpm: 99_750, jurisdiction: "CA-QC" },
      ],
    });

    const press = async () =>
      (await (
        await app.request("http://localhost/api/invoicing/us-taxes/missing", {
          method: "POST",
          headers,
          body: JSON.stringify({ contactId: quebecer?.id }),
        })
      ).json()) as { added: number };
    const named = async () =>
      (
        await db
          .select()
          .from(schema.taxDefinitions)
          .where(
            and(
              eq(schema.taxDefinitions.organizationId, orgId),
              eq(schema.taxDefinitions.ratePpm, 99_750),
            ),
          )
      ).map((r) => ({
        id: r.id,
        active: r.active,
        jurisdiction: r.jurisdiction,
      }));

    // One press: the retired rate comes back rather than gaining a twin.
    expect(await press()).toEqual({ added: 1 });
    expect(await named()).toEqual([
      { id: idOf("QST 9.975%") ?? "", active: true, jurisdiction: "CA-QC" },
    ]);
    expect((await answer(quebecer?.id ?? "")).missing).toEqual([]);
    // Nothing missing, nothing added.
    expect(await press()).toEqual({ added: 0 });

    // Typed by hand with no jurisdiction, as the old hint asked: the press
    // gives that rate the jurisdiction instead of adding a second QST.
    await db
      .update(schema.taxDefinitions)
      .set({ jurisdiction: null, regime: null })
      .where(eq(schema.taxDefinitions.id, idOf("QST 9.975%") ?? ""));
    expect((await answer(quebecer?.id ?? "")).missing).toEqual(["QST 9.975%"]);
    expect(await press()).toEqual({ added: 1 });
    expect(await named()).toEqual([
      { id: idOf("QST 9.975%") ?? "", active: true, jurisdiction: "CA-QC" },
    ]);

    // And with nothing of its own to reuse, the rate is added, filed right.
    await db
      .update(schema.taxDefinitions)
      .set({ ratePpm: 95_000, rateBp: 950 })
      .where(eq(schema.taxDefinitions.id, idOf("QST 9.975%") ?? ""));
    expect(await press()).toEqual({ added: 1 });
    const fresh = await named();
    expect(fresh).toHaveLength(1);
    expect(fresh[0]).toMatchObject({ active: true, jurisdiction: "CA-QC" });
    made.push({ id: fresh[0]?.id ?? "", name: "added" });
    expect((await answer(quebecer?.id ?? "")).taxes).toHaveLength(2);

    /*
     * A QST it retired, and the one in use: "TVQ 9,975 %", typed by hand with
     * no jurisdiction. The press brought the retired one back and left the
     * one on the invoices blank, so the business had the same tax twice and
     * the one it charged with was still on no return.
     */
    const retired = fresh[0]?.id ?? "";
    await db
      .update(schema.taxDefinitions)
      .set({ active: false })
      .where(eq(schema.taxDefinitions.id, retired));
    const [tvq] = await db
      .insert(schema.taxDefinitions)
      .values({
        organizationId: orgId,
        name: "TVQ 9,975 %",
        rateBp: 998,
        ratePpm: 99_750,
      })
      .returning({ id: schema.taxDefinitions.id });
    made.push({ id: tvq?.id ?? "", name: "typed" });
    // The answer says the rate is on file and filed nowhere.
    expect((await answer(quebecer?.id ?? "")).missingRates).toEqual([
      {
        name: "QST 9.975%",
        ratePpm: 99_750,
        jurisdiction: "CA-QC",
        unfiled: "TVQ 9,975 %",
      },
    ]);
    expect(await press()).toEqual({ added: 1 });
    const both = await named();
    // The one in use gains its jurisdiction; the retired one stays retired.
    expect(both.find((r) => r.id === tvq?.id)).toEqual({
      id: tvq?.id ?? "",
      active: true,
      jurisdiction: "CA-QC",
    });
    expect(both.find((r) => r.id === retired)?.active).toBe(false);
    // One QST to charge, never two.
    expect(both.filter((r) => r.active)).toHaveLength(1);
    const after = await answer(quebecer?.id ?? "");
    expect(after.missing).toEqual([]);
    expect(after.taxes.map((t) => t.id)).toEqual([
      idOf("GST 5%") ?? "",
      tvq?.id ?? "",
    ]);
  } finally {
    await db
      .update(schema.organizations)
      .set({ countryCode: null, region: null })
      .where(eq(schema.organizations.id, orgId));
    await db
      .update(schema.taxDefinitions)
      .set({ active: false })
      .where(
        inArray(
          schema.taxDefinitions.id,
          made.map((m) => m.id),
        ),
      );
  }
});
