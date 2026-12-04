import { afterAll, beforeAll, expect, test } from "bun:test";
import { auth } from "@sentrello/auth";
import { memberWith, signUpAsOwner } from "@sentrello/auth/testing";
import { db, eq, schema, watchQueries } from "@sentrello/db";
import { createModuleApp, registerForTest } from "@sentrello/module-sdk";
import proCore from "./index";

/**
 * The contact timeline, present on Pro and gone the moment the licence is.
 *
 * The loader is the first layer — it never registers this bundle on a Free
 * instance. This pins the second: a licence that lapses while the process
 * runs takes the route with it, per request, without a restart. Checked with
 * `entitled` forced false, since a never-entitled boot never runs
 * `register()` at all.
 */
const suffix = crypto.randomUUID().slice(0, 8);
const email = `crm-lapse-${suffix}@example.test`;
const app = registerForTest(proCore);

let orgId: string;
let headers: Headers;
let contactId: string;

beforeAll(async () => {
  const signUp = await signUpAsOwner({
    email,
    password: "correct-horse-battery-staple",
    name: "Owner",
  });
  const cookie = signUp.headers.get("set-cookie");
  if (!cookie) throw new Error("sign-up returned no session cookie");
  headers = new Headers({ cookie, "content-type": "application/json" });

  const org = await auth.api.createOrganization({
    body: { name: `CRM lapse ${suffix}`, slug: `crm-lapse-${suffix}` },
    headers,
  });
  if (!org) throw new Error("could not create organization");
  orgId = org.id;
  await auth.api.setActiveOrganization({
    body: { organizationId: orgId },
    headers,
  });

  const [contact] = await db
    .insert(schema.contacts)
    .values({
      organizationId: orgId,
      name: "Marguerite",
      email: `m-${suffix}@example.test`,
    })
    .returning();
  if (!contact) throw new Error("could not create contact");
  contactId = contact.id;
});

afterAll(async () => {
  await db
    .delete(schema.contacts)
    .where(eq(schema.contacts.organizationId, orgId));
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

test("the timeline does not exist without entitlement", async () => {
  // A real contact, so the entitled answer is 200 — a fictional id would be
  // refused by the route's own lookup, and a gate that had gone would look
  // exactly like one that refused.
  const entitled = await app.request(
    `http://localhost/api/contacts/${contactId}/timeline`,
    { headers },
  );
  expect(entitled.status).toBe(200);

  const lapsed = registerForTest(proCore, createModuleApp(), () => false);
  const refused = await lapsed.request(
    `http://localhost/api/contacts/${contactId}/timeline`,
    { headers },
  );
  expect(refused.status).toBe(404);
});

/*
 * ---------------------------------------------------------------------------
 * Deals on the timeline.
 *
 * "What are we actually selling this person, and where has it got to" is the
 * question a salesperson opens a contact to ask, and it was the one thing the
 * 360° timeline could not answer. It was left out because the deal model moved
 * from one contact to several and the old query was a rename away from being
 * wrong; the model has been settled for some time, so this is the answer to it.
 *
 * Three decisions, each pinned by a test below.
 *
 * **Two lines per deal at most** — opened, and decided. Not one per stage move:
 * a deal that walked through five columns would bury the notes under its own
 * bookkeeping, and the opened line already carries the stage it has reached, so
 * nothing is lost by leaving the walk out. `decidedAt` earns its line because
 * it is the outcome and because it is the one movement the schema already holds
 * apart from the rest.
 *
 * **Every contact on the deal** — a deal with three people on it is the same
 * deal to all three, and there is no primary among them to prefer.
 *
 * **Retrospectively** — somebody added in week six sees the deal from its
 * opening. The alternative needs a joined-on date that no column holds, and a
 * timeline that starts with "won" and never says the deal was opened reads as a
 * bug rather than as a rule.
 */

let second: string;
let late: string;
let otherOrgId: string;
let dealId: string;

const timelineOf = async (id: string, as: Headers = headers) => {
  const res = await app.request(
    `http://localhost/api/contacts/${id}/timeline`,
    { headers: as },
  );
  expect(res.status).toBe(200);
  const body = (await res.json()) as {
    timeline: {
      kind: string;
      id: string;
      event?: string;
      summary: string | null;
      detail?: string | null;
      amountCents?: number;
    }[];
  };
  return body.timeline;
};

const dealsOn = async (id: string) =>
  (await timelineOf(id)).filter((row) => row.kind === "deal");

beforeAll(async () => {
  const people = await db
    .insert(schema.contacts)
    .values([
      {
        organizationId: orgId,
        name: "Ines",
        email: `i-${suffix}@example.test`,
      },
      {
        organizationId: orgId,
        name: "Late",
        email: `l-${suffix}@example.test`,
      },
    ])
    .returning();
  second = people[0]?.id ?? "";
  late = people[1]?.id ?? "";

  const [deal] = await db
    .insert(schema.deals)
    .values({
      organizationId: orgId,
      name: "The Henderson job",
      contactIds: [contactId, second],
      stage: "proposal",
      amountCents: 412_50,
    })
    .returning();
  if (!deal) throw new Error("could not create deal");
  dealId = deal.id;

  /*
   * Another business, with a deal of its own naming *our* contact.
   *
   * Written deliberately rather than as an accident of fixtures: a jsonb
   * containment filter that forgot its organization would match this, and no
   * assertion about the rows that came back could tell, because a database
   * with one business in it answers the same either way.
   */
  otherOrgId = `org-other-${suffix}`;
  await db.insert(schema.organizations).values({
    id: otherOrgId,
    name: `Somebody else ${suffix}`,
    slug: `somebody-else-${suffix}`,
    createdAt: new Date(),
  });
  await db.insert(schema.deals).values({
    organizationId: otherOrgId,
    name: "Not ours",
    contactIds: [contactId, second],
    stage: "proposal",
    amountCents: 999_99,
  });
});

afterAll(async () => {
  await db.delete(schema.deals).where(eq(schema.deals.organizationId, orgId));
  await db
    .delete(schema.deals)
    .where(eq(schema.deals.organizationId, otherOrgId));
  await db
    .delete(schema.recordEvents)
    .where(eq(schema.recordEvents.organizationId, orgId));
  await db
    .delete(schema.organizations)
    .where(eq(schema.organizations.id, otherOrgId));
});

test("a deal appears on the timeline of every contact attached to it", async () => {
  for (const id of [contactId, second]) {
    const deals = await dealsOn(id);
    expect(deals.map((row) => row.summary)).toEqual(["The Henderson job"]);
    expect(deals[0]?.event).toBe("opened");
    expect(deals[0]?.id).toBe(dealId);
    // Integer cents, and the figure the board shows — the timeline discloses
    // what the deal discloses, never a rounded or a prettier version of it.
    expect(deals[0]?.amountCents).toBe(41250);
    expect(deals[0]?.detail).toBe("proposal");
  }

  // And on nobody else's.
  expect(await dealsOn(late)).toEqual([]);
});

test("another organisation's deal is never on the timeline", async () => {
  for (const id of [contactId, second]) {
    const summaries = (await timelineOf(id)).map((row) => row.summary);
    expect(summaries).not.toContain("Not ours");
  }
});

test("the stage walk is not on the timeline; opening and deciding are", async () => {
  /*
   * The walk as the CRM records it — one change event per column. The timeline
   * reads the deal, not this feed, and these rows exist so that the test can
   * tell the two apart: without them a route that read the feed would pass by
   * finding nothing in it.
   */
  for (const [from, to] of [
    ["proposal", "negotiation"],
    ["negotiation", "contract"],
    ["contract", "won"],
  ]) {
    await db.insert(schema.recordEvents).values({
      organizationId: orgId,
      entity: "deal",
      entityId: dealId,
      action: "updated",
      changed: ["stage"],
      before: { stage: from },
      after: { stage: to },
    });
  }
  await db
    .update(schema.deals)
    .set({ stage: "won", decidedAt: new Date() })
    .where(eq(schema.deals.id, dealId));

  const deals = await dealsOn(contactId);
  // Two lines, not five: opened, and the outcome.
  expect(deals.map((row) => row.event)).toEqual(["closed", "opened"]);
  expect(deals.every((row) => row.detail === "won")).toBe(true);
});

test("a contact added late sees the deal from its opening", async () => {
  await db
    .update(schema.deals)
    .set({ contactIds: [contactId, second, late] })
    .where(eq(schema.deals.id, dealId));

  const deals = await dealsOn(late);
  expect(deals.map((row) => row.event)).toEqual(["closed", "opened"]);
  expect(deals[0]?.summary).toBe("The Henderson job");
});

test("a viewer without CRM read is never told the deal exists", async () => {
  const outsider = await signUpAsOwner({
    email: `crm-nogrant-${suffix}@example.test`,
    password: "correct-horse-battery-staple",
    name: "No Grant",
  });
  const cookie = outsider.headers.get("set-cookie");
  if (!cookie) throw new Error("sign-up returned no session cookie");
  const theirs = new Headers({ cookie, "content-type": "application/json" });

  // A member of this business holding the compiled `member` role, which carries
  // no CRM statement. A stranger would be refused by the session guard and
  // would prove nothing about the permission guard behind it.
  await db.insert(schema.member).values({
    id: crypto.randomUUID(),
    organizationId: orgId,
    userId: outsider.response.user.id,
    role: "member",
    baseRole: "member",
    createdAt: new Date(),
  });
  await auth.api.setActiveOrganization({
    body: { organizationId: orgId },
    headers: theirs,
  });

  const res = await app.request(
    `http://localhost/api/contacts/${contactId}/timeline`,
    { headers: theirs },
  );
  // 403, because they are a member who lacks a permission — not 404, which is
  // what an unlicensed instance answers. `crm: read` is the same grant the deal
  // board is behind, so the timeline can disclose nothing the deal itself does
  // not.
  expect(res.status).toBe(403);
  expect(await res.text()).not.toContain("41250");

  await db
    .delete(schema.session)
    .where(eq(schema.session.userId, outsider.response.user.id));
  await db
    .delete(schema.account)
    .where(eq(schema.account.userId, outsider.response.user.id));
  await db
    .delete(schema.user)
    .where(eq(schema.user.id, outsider.response.user.id));
});

test("the deals cost one query however many there are", async () => {
  const count = async () => {
    let queries = 0;
    watchQueries.onQuery = () => {
      queries += 1;
    };
    await timelineOf(contactId);
    watchQueries.onQuery = undefined;
    return queries;
  };

  const one = await count();

  await db.insert(schema.deals).values(
    Array.from({ length: 12 }, (_, n) => ({
      organizationId: orgId,
      name: `Deal ${n}`,
      contactIds: [contactId],
      stage: "proposal",
      amountCents: 1_00 * (n + 1),
      decidedAt: new Date(),
    })),
  );

  expect((await dealsOn(contactId)).length).toBe(26); // 13 deals, two lines each
  // The same number of statements, not thirteen more: a deal per query is how
  // a timeline that was fine on a demo database becomes a page that times out
  // on a real one.
  expect(await count()).toBe(one);
});

/**
 * The quote, which is where most of these stories start.
 *
 * The route read activities, invoices, payments, deals and the mailbox, and
 * two marketing surfaces promised "every quote, invoice, payment and
 * conversation" — so the one line that explains why an invoice exists was the
 * line missing from the stream. A declined quote earns its place as much as an
 * accepted one: it is the record of a price somebody said no to.
 */
test("a quote reaches the timeline, carrying where it got to", async () => {
  const [quote] = await db
    .insert(schema.quotes)
    .values({
      organizationId: orgId,
      contactId,
      number: `Q-${suffix}`,
      status: "declined",
      totalCents: 90_00,
    })
    .returning();
  if (!quote) throw new Error("could not create the quote");

  const quotes = (await timelineOf(contactId)).filter(
    (row) => row.kind === "quote",
  );
  expect(quotes).toHaveLength(1);
  expect(quotes[0]?.summary).toBe(`Q-${suffix}`);
  // Not "sent". A quote that was turned down and one still waiting for an
  // answer are the same row with one word between them.
  expect(quotes[0]?.detail).toBe("declined");
  expect(quotes[0]?.amountCents).toBe(90_00);

  // And it is this organization's, like everything else on this stream.
  const [theirs] = await db
    .insert(schema.quotes)
    .values({
      organizationId: otherOrgId,
      contactId,
      number: `Q-other-${suffix}`,
      status: "sent",
      totalCents: 10_00,
    })
    .returning();
  if (!theirs) throw new Error("could not create the other quote");
  const after = (await timelineOf(contactId)).filter(
    (row) => row.kind === "quote",
  );
  expect(after.map((row) => row.summary)).toEqual([`Q-${suffix}`]);
});

/**
 * What a contact was billed is the invoicing screen's to show.
 *
 * The timeline is behind `crm: read`, and it carried every quote, invoice and
 * payment with its figure — so a salesperson with no invoicing rights, who is
 * refused the invoice list, read what each customer was billed and paid by
 * opening the contact. The money lines are included only for somebody who
 * may read invoicing; the rest of the stream is unchanged.
 */
test("a crm reader without invoicing sees no quote, invoice or payment", async () => {
  const [invoice] = await db
    .insert(schema.invoices)
    .values({
      organizationId: orgId,
      contactId,
      number: `INV-hidden-${suffix}`,
      status: "open",
      totalCents: 77_77,
    })
    .returning();
  if (!invoice) throw new Error("no invoice");
  await db.insert(schema.payments).values({
    organizationId: orgId,
    invoiceId: invoice.id,
    amountCents: 66_66,
    receivedAt: new Date(),
  });

  const seller = await memberWith({
    organizationId: orgId,
    ownerHeaders: headers,
    permission: { crm: ["read"] },
    email: `crm-seller-${suffix}@example.test`,
  });
  try {
    const kinds = (await timelineOf(contactId, seller.headers)).map(
      (row) => row.kind,
    );
    expect(kinds).toContain("deal");
    expect(kinds).not.toContain("quote");
    expect(kinds).not.toContain("invoice");
    expect(kinds).not.toContain("payment");

    // The owner, who may read invoicing, still sees all three.
    const owners = (await timelineOf(contactId)).map((row) => row.kind);
    expect(owners).toContain("quote");
    expect(owners).toContain("invoice");
    expect(owners).toContain("payment");
  } finally {
    await db
      .delete(schema.session)
      .where(eq(schema.session.userId, seller.userId));
    await db
      .delete(schema.account)
      .where(eq(schema.account.userId, seller.userId));
    await db.delete(schema.user).where(eq(schema.user.id, seller.userId));
  }
});
