import { afterAll, beforeAll, expect, test } from "bun:test";
import { auth } from "@sentrello/auth";
import { signUpAsOwner } from "@sentrello/auth/testing";
import { db, schema } from "@sentrello/db";
import { type SentrelloEnv, secrets } from "@sentrello/module-sdk";
import { eq } from "drizzle-orm";
import { Hono } from "hono";
import accounting from "./index";

/**
 * A VAT return goes to HMRC in pounds, or it does not go.
 *
 * The nine boxes are the ledger's figures and nothing converts them. A
 * business with a UK VAT registration and books kept in euros could press
 * File, and its euros went to HMRC as that many pounds — on a declaration
 * that cannot be withdrawn. Filing is refused for books that are not in
 * pounds, before HMRC is called at all; working the return out is not.
 */
const suffix = crypto.randomUUID().slice(0, 8);
const email = `mtd-submit-${suffix}@example.test`;
const app = new Hono<SentrelloEnv>();

let orgId: string;
let headers: Headers;
let toHmrc: { url: string; body: string }[] = [];

const realFetch = globalThis.fetch;
const realEnv = {
  id: process.env.HMRC_CLIENT_ID,
  secret: process.env.HMRC_CLIENT_SECRET,
  live: process.env.HMRC_LIVE,
  publicIp: process.env.SENTRELLO_PUBLIC_IP,
};

beforeAll(async () => {
  process.env.HMRC_CLIENT_ID = "test-client";
  process.env.HMRC_CLIENT_SECRET = "test-secret";
  delete process.env.HMRC_LIVE;
  // HMRC's fraud-prevention headers need the server's address and the caller's.
  process.env.SENTRELLO_PUBLIC_IP = "198.51.100.7";
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    toHmrc.push({ url: String(input), body: String(init?.body ?? "") });
    return new Response(
      JSON.stringify({
        processingDate: "2026-12-01T10:00:00.000Z",
        formBundleNumber: "123456789012",
      }),
      { status: 201, headers: { "content-type": "application/json" } },
    );
  }) as typeof fetch;

  accounting.register({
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
    body: { name: `MTD ${suffix}`, slug: `mtd-submit-${suffix}` },
    headers,
  });
  if (!org) throw new Error("could not create organization");
  orgId = org.id;
  await auth.api.setActiveOrganization({
    body: { organizationId: orgId },
    headers,
  });
  await db.insert(schema.mtdConnections).values({
    organizationId: orgId,
    vrn: "123456789",
    accessToken: secrets.seal("access"),
    refreshToken: secrets.seal("refresh"),
    expiresAt: new Date(Date.now() + 3_600_000),
  });
});

afterAll(async () => {
  globalThis.fetch = realFetch;
  for (const [name, value] of [
    ["HMRC_CLIENT_ID", realEnv.id],
    ["HMRC_CLIENT_SECRET", realEnv.secret],
    ["HMRC_LIVE", realEnv.live],
    ["SENTRELLO_PUBLIC_IP", realEnv.publicIp],
  ] as const) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  await db
    .delete(schema.organizations)
    .where(eq(schema.organizations.id, orgId));
  const [u] = await db
    .select({ id: schema.user.id })
    .from(schema.user)
    .where(eq(schema.user.email, email));
  if (u) await db.delete(schema.user).where(eq(schema.user.id, u.id));
});

const keptIn = (baseCurrency: string) =>
  db
    .update(schema.organizations)
    .set({ baseCurrency })
    .where(eq(schema.organizations.id, orgId));

const file = () =>
  app.request("http://localhost/api/accounting/mtd/submit", {
    method: "POST",
    headers: { ...Object.fromEntries(headers), "x-real-ip": "203.0.113.9" },
    body: JSON.stringify({
      periodKey: "26A1",
      from: "2026-07-01",
      to: "2026-09-30",
      finalised: true,
      client: {
        deviceId: crypto.randomUUID(),
        screens: "width=1920&height=1080&scaling-factor=1&colour-depth=24",
        windowSize: "width=1280&height=720",
        timezone: "UTC+00:00",
        userAgent: "Mozilla/5.0",
      },
    }),
  });

test("books kept in euros are not filed, and the return is still shown", async () => {
  await keptIn("EUR");
  toHmrc = [];
  const res = await file();
  expect(res.status).toBe(409);
  const { error } = (await res.json()) as { error: string };
  expect(error).toContain("HMRC takes a VAT return in pounds");
  expect(error).toContain("these books are kept in EUR");
  // Refused here, not by HMRC: nothing left the building.
  expect(toHmrc).toEqual([]);

  // The figures themselves are still there to copy across by hand.
  const shown = await app.request(
    "http://localhost/api/accounting/vat-return?from=2026-07-01&to=2026-09-30",
    { headers },
  );
  expect(shown.status).toBe(200);
  const body = (await shown.json()) as {
    currency: string;
    asSubmitted: Record<string, number>;
  };
  expect(body.currency).toBe("EUR");
  expect(Object.keys(body.asSubmitted).length).toBe(9);
});

test("books kept in pounds are filed", async () => {
  await keptIn("GBP");
  toHmrc = [];
  const res = await file();
  const body = (await res.json()) as {
    error?: string;
    receipt: { formBundleNumber: string };
  };
  expect(body.error).toBeUndefined();
  expect(res.status).toBe(200);
  expect(body.receipt.formBundleNumber).toBe("123456789012");
  expect(toHmrc.length).toBe(1);
  expect(toHmrc[0]?.url).toContain("/organisations/vat/123456789/returns");
  expect(JSON.parse(toHmrc[0]?.body ?? "{}").periodKey).toBe("26A1");
});
