import { afterAll, beforeAll, expect, test } from "bun:test";
import { auth } from "@sentrello/auth";
import { signUpAsOwner } from "@sentrello/auth/testing";
import { and, db, eq, schema } from "@sentrello/db";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import { registerForTest } from "@sentrello/module-sdk";
import proCore from "./index";
import { RETRY_AFTER_MS, runByHand, sweepWorkflows } from "./workflow-engine";
import { definitions, runSteps, runs, versions } from "./workflow-schema";
import { runStep } from "./workflow-steps";

/**
 * A step that failed for a reason that may pass is tried three times.
 *
 * A mail server restarting for a minute failed the run outright, and nothing
 * happened until somebody read the log and replayed it. Now the run waits and
 * tries the same step again, twice, and only then is called failed.
 */

const suffix = crypto.randomUUID().slice(0, 8);
const app = registerForTest(proCore);

let orgId: string;
let headers: Headers;
let userId: string;
const saved = { host: process.env.SMTP_HOST, port: process.env.SMTP_PORT };

const post = (path: string, body: unknown) =>
  app.request(`http://localhost${path}`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });

beforeAll(async () => {
  await runModuleMigrations(
    `${import.meta.dir}/../drizzle`,
    "__drizzle_migrations_pro_core",
  );
  const signUp = await signUpAsOwner({
    email: `wf-retry-${suffix}@example.test`,
    password: "correct-horse-battery-staple",
    name: "Owner",
  });
  const cookie = signUp.headers.get("set-cookie");
  if (!cookie) throw new Error("sign-up returned no session cookie");
  userId = signUp.response.user.id;
  headers = new Headers({ cookie, "content-type": "application/json" });
  const org = await auth.api.createOrganization({
    body: { name: `Retry ${suffix}`, slug: `wf-retry-${suffix}` },
    headers,
  });
  if (!org) throw new Error("could not create organization");
  orgId = org.id;
  await auth.api.setActiveOrganization({
    body: { organizationId: org.id },
    headers,
  });
  // A mail server nobody is listening on: every send throws.
  process.env.SMTP_HOST = "127.0.0.1";
  process.env.SMTP_PORT = "1";
});

afterAll(async () => {
  if (saved.host === undefined)
    Reflect.deleteProperty(process.env, "SMTP_HOST");
  else process.env.SMTP_HOST = saved.host;
  if (saved.port === undefined)
    Reflect.deleteProperty(process.env, "SMTP_PORT");
  else process.env.SMTP_PORT = saved.port;
  for (const t of [
    runSteps,
    runs,
    versions,
    definitions,
    schema.recordEvents,
  ]) {
    await db.delete(t).where(eq(t.organizationId, orgId));
  }
  await db.delete(schema.member).where(eq(schema.member.organizationId, orgId));
  await db
    .delete(schema.organizations)
    .where(eq(schema.organizations.id, orgId));
  await db.delete(schema.session).where(eq(schema.session.userId, userId));
  await db.delete(schema.account).where(eq(schema.account.userId, userId));
  await db.delete(schema.user).where(eq(schema.user.id, userId));
});

test("a send that fails is tried twice more before the run fails", async () => {
  const made = await post("/api/workflows", {
    name: "Tell the office",
    trigger: { kind: "record", entity: "contact", action: "created" },
    steps: [
      {
        name: "tell",
        kind: "send-email",
        settings: {
          to: `office-${suffix}@example.test`,
          subject: "New contact",
          body: "Somebody new.",
          purpose: "service",
        },
      },
    ],
  });
  if (made.status !== 201) throw new Error(await made.text());
  const { workflow } = (await made.json()) as { workflow: { id: string } };
  const live = await post(`/api/workflows/${workflow.id}/publish`, {});
  if (live.status !== 200) throw new Error(await live.text());

  const outcome = await runByHand(orgId, workflow.id, "contact", {
    id: crypto.randomUUID(),
    name: "Ada",
  });
  if (!("runId" in outcome)) throw new Error(JSON.stringify(outcome));
  const run = async () => {
    const [row] = await db
      .select()
      .from(runs)
      .where(eq(runs.id, outcome.runId));
    return row;
  };
  const tries = async () =>
    db
      .select()
      .from(runSteps)
      .where(and(eq(runSteps.runId, outcome.runId), eq(runSteps.position, 0)));

  // First failure: waiting, not failed, and due back after the first delay.
  expect(outcome.status).toBe("waiting");
  const first = await run();
  expect(first?.status).toBe("waiting");
  expect(first?.detail).toContain("try again");
  expect(first?.wakeAt).not.toBeNull();

  // Not before it is due.
  await sweepWorkflows(new Date());
  expect(await tries()).toHaveLength(1);

  let at = Date.now();
  for (const delay of RETRY_AFTER_MS) {
    at += delay + 1000;
    await sweepWorkflows(new Date(at));
  }

  const last = await run();
  expect(await tries()).toHaveLength(3);
  expect(last?.status).toBe("failed");
  expect(last?.detail).not.toContain("try again");
});

test("a step that will say no again fails at once", async () => {
  const made = await post("/api/workflows", {
    name: "No address",
    trigger: { kind: "record", entity: "contact", action: "created" },
    steps: [
      {
        name: "tell",
        kind: "call-out",
        settings: { url: "" },
      },
    ],
  });
  if (made.status !== 201) throw new Error(await made.text());
  const { workflow } = (await made.json()) as { workflow: { id: string } };
  const live = await post(`/api/workflows/${workflow.id}/publish`, {});
  if (live.status !== 200) throw new Error(await live.text());

  const outcome = await runByHand(orgId, workflow.id, "contact", {
    id: crypto.randomUUID(),
    name: "Ada",
  });
  expect("status" in outcome && outcome.status).toBe("failed");
});

/**
 * A retried call says it is the same call.
 *
 * A call that timed out may have arrived, and its retry then delivers it
 * twice. The key is the same on every try and different for another record,
 * so a receiver that keeps it can drop the repeat.
 */
test("a call-out carries the same key on every try, and another for another record", async () => {
  const realFetch = globalThis.fetch;
  const keys: string[] = [];
  globalThis.fetch = (async (_url: string, init?: RequestInit) => {
    keys.push(new Headers(init?.headers).get("idempotency-key") ?? "");
    return new Response("ok", { status: 200 });
  }) as unknown as typeof fetch;
  try {
    const step = {
      name: "tell the warehouse",
      kind: "call-out",
      settings: { url: "https://example.com/hook", body: "{}" },
    };
    const env = (id: string) => ({
      organizationId: orgId,
      runId: "run-1",
      context: { record: { id }, entity: "contact", steps: {} },
    });
    await runStep(step, env("a"));
    await runStep(step, env("a"));
    await runStep(step, env("b"));
  } finally {
    globalThis.fetch = realFetch;
  }
  expect(keys).toHaveLength(3);
  expect(keys[0]).toMatch(/^[0-9a-f]{64}$/);
  expect(keys[1]).toBe(keys[0]);
  expect(keys[2]).not.toBe(keys[0]);
});
