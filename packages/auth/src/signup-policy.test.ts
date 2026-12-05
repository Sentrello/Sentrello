import { afterAll, afterEach, expect, test } from "bun:test";
import { db, eq, schema } from "@sentrello/db";
import { auth } from "./index";
import {
  claimIsLocal,
  duringBootstrap,
  setupTokenAccepted,
  setupTokenMissing,
  setupTokenRequired,
  signUpAllowed,
} from "./signup-policy";

const suffix = crypto.randomUUID().slice(0, 8);
const orgId = `signup-policy-${suffix}`;
const password = "correct-horse-battery-staple";
const createdEmails: string[] = [];

async function withOrganization<T>(fn: () => Promise<T>): Promise<T> {
  await db.insert(schema.organizations).values({
    id: orgId,
    name: `Policy ${suffix}`,
    slug: `policy-${suffix}`,
    createdAt: new Date(),
  });
  try {
    return await fn();
  } finally {
    await db
      .delete(schema.organizations)
      .where(eq(schema.organizations.id, orgId));
  }
}

afterEach(() => {
  process.env.SENTRELLO_ALLOW_SIGNUP = undefined;
});

afterAll(async () => {
  for (const email of createdEmails) {
    const [u] = await db
      .select({ id: schema.user.id })
      .from(schema.user)
      .where(eq(schema.user.email, email));
    if (!u) continue;
    await db.delete(schema.session).where(eq(schema.session.userId, u.id));
    await db.delete(schema.account).where(eq(schema.account.userId, u.id));
    await db.delete(schema.user).where(eq(schema.user.id, u.id));
  }
});

test("once claimed, an uninvited stranger is refused", async () => {
  await withOrganization(async () => {
    const decision = await signUpAllowed("stranger@example.test", false);
    expect(decision.allowed).toBe(false);
    expect(decision.reason).toContain("closed");
  });
});

test("a pending invitation lets exactly that address through", async () => {
  await withOrganization(async () => {
    const invited = `invited-${suffix}@example.test`;
    // the inviter is a real user: the table has a foreign key to it
    const inviterId = `inviter-${suffix}`;
    await db.insert(schema.user).values({
      id: inviterId,
      name: "Inviter",
      email: `inviter-${suffix}@example.test`,
      emailVerified: false,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    await db.insert(schema.invitation).values({
      id: `inv-${suffix}`,
      organizationId: orgId,
      email: invited,
      role: "staff",
      status: "pending",
      expiresAt: new Date(Date.now() + 86_400_000),
      inviterId,
    });

    expect((await signUpAllowed(invited, false)).allowed).toBe(true);
    expect(
      (await signUpAllowed("someone-else@example.test", false)).allowed,
    ).toBe(false);

    await db
      .delete(schema.invitation)
      .where(eq(schema.invitation.id, `inv-${suffix}`));
    await db.delete(schema.user).where(eq(schema.user.id, inviterId));
  });
});

test("the opt-in reopens registration for anyone who wants that", async () => {
  await withOrganization(async () => {
    expect((await signUpAllowed("stranger@example.test", true)).allowed).toBe(
      true,
    );
  });
});

test("the guard actually blocks the HTTP sign-up endpoint", async () => {
  await withOrganization(async () => {
    const email = `blocked-${suffix}@example.test`;
    createdEmails.push(email);

    const attempt = auth.api.signUpEmail({
      body: { email, password, name: "Blocked" },
    });
    await expect(attempt).rejects.toThrow();

    // and nothing was written
    const rows = await db
      .select()
      .from(schema.user)
      .where(eq(schema.user.email, email));
    expect(rows).toHaveLength(0);
  });
});

test("the setup token is compared exactly, and in constant time", () => {
  const expected = "s3cret-setup-token";
  expect(setupTokenAccepted("s3cret-setup-token", expected)).toBe(true);
  expect(setupTokenAccepted("s3cret-setup-toke", expected)).toBe(false); // short
  expect(setupTokenAccepted("s3cret-setup-tokenX", expected)).toBe(false); // long
  expect(setupTokenAccepted("S3CRET-SETUP-TOKEN", expected)).toBe(false); // case
  expect(setupTokenAccepted("", expected)).toBe(false);
  expect(setupTokenAccepted(undefined, expected)).toBe(false);
});

test("with no token configured, none is demanded on somebody's own machine", () => {
  expect(setupTokenAccepted(undefined, undefined, true)).toBe(true);
  expect(setupTokenRequired(undefined)).toBe(false);
  expect(setupTokenRequired("anything")).toBe(true);
});

/**
 * Anywhere else, no token is no claim. An instance put together by hand
 * rather than by the installer had none, and belonged to whoever found its
 * address first.
 */
test("with no token configured anywhere else, nothing is accepted", () => {
  expect(setupTokenAccepted(undefined, undefined, false)).toBe(false);
  expect(setupTokenAccepted("anything", undefined, false)).toBe(false);
  expect(setupTokenMissing(undefined, false)).toBe(true);
  expect(setupTokenMissing("a-token", false)).toBe(false);
  expect(setupTokenMissing(undefined, true)).toBe(false);
});

test("only a loopback address in development or a test run is local", () => {
  for (const base of [
    "http://localhost:3000",
    "http://localhost:5173",
    "http://app.localhost",
    "http://127.0.0.1:3000",
    "http://[::1]:3000",
  ]) {
    expect(claimIsLocal(base, "development"), base).toBe(true);
    expect(claimIsLocal(base, "test"), base).toBe(true);
    // The image the installer runs is production, and a hand-run
    // `bun run start` sets nothing: neither is somebody's own machine.
    expect(claimIsLocal(base, "production"), base).toBe(false);
    // Unset: an explicit undefined would take the default, this run's "test".
    expect(claimIsLocal(base, ""), base).toBe(false);
    expect(claimIsLocal(base, "staging"), base).toBe(false);
  }
  // Unset arrives as "", since an explicit undefined takes the default.
  for (const base of [
    "",
    "not a url",
    "https://books.example.com",
    "http://192.168.1.20:3000",
    "http://localhost.example.com",
  ]) {
    expect(claimIsLocal(base, "development"), base).toBe(false);
  }
});

test("a fresh instance still refuses a direct sign-up: claiming goes through bootstrap", async () => {
  // no organization exists in this branch, which used to be enough on its own
  const decision = await signUpAllowed("first-comer@example.test", false);
  expect(decision.allowed).toBe(false);
});

/**
 * The allowance belongs to the call, not to the moment.
 *
 * It used to be held by the process: a flag while the first owner was
 * created. Anybody whose sign-up landed in that window was let in with it.
 * Here the window is held open on purpose, and a request from outside it is
 * made meanwhile.
 */
test("a sign-up arriving while the owner is created is still refused", async () => {
  await withOrganization(async () => {
    const stranger = `racer-${suffix}@example.test`;
    createdEmails.push(stranger);
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered = () => {};
    const inside = new Promise<void>((resolve) => {
      entered = resolve;
    });

    const claim = duringBootstrap(async () => {
      entered();
      await held;
      return signUpAllowed(stranger, false);
    });
    await inside;

    // Outside the bootstrap call, while it is still running.
    expect((await signUpAllowed(stranger, false)).allowed).toBe(false);
    await expect(
      auth.api.signUpEmail({
        body: { email: stranger, password, name: "Racer" },
      }),
    ).rejects.toThrow();

    release();
    // And the call that does hold it was let through.
    expect((await claim).allowed).toBe(true);
    const rows = await db
      .select()
      .from(schema.user)
      .where(eq(schema.user.email, stranger));
    expect(rows).toHaveLength(0);
  });
});
