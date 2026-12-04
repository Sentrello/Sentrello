import {
  activeOrganizationId,
  mayAccess,
  requirePermission,
  requireSession,
} from "@sentrello/auth/hono";
import {
  type DbTx,
  and,
  db,
  desc,
  eq,
  gte,
  inArray,
  isNull,
  schema,
  sql,
} from "@sentrello/db";
import { RATE_SCALE, baseCurrency, rateOn } from "@sentrello/db/currency";
import {
  CORE_ACCOUNTS,
  ensureAccount,
  exchangeAccount,
  ownedAccount,
  ownedContact,
  postJournalEntry,
} from "@sentrello/db/ledger";
import { asFlag, asTextOrNothing } from "@sentrello/db/request-values";
import { record } from "@sentrello/db/security-events";
import { asText } from "@sentrello/db/text-columns";
import type { ModuleContext, RouteContext } from "@sentrello/module-sdk";
import { banking, secrets } from "@sentrello/module-sdk";
import { credentialsFor } from "./bank-feeds";
import {
  type ProOnly,
  archivedRefusal,
  asDayOrNothing,
  fits,
  refuseUnwritable,
} from "./helpers";
import { billPaymentAmounts, billStatus, lockedSettlement } from "./purchases";

/**
 * Sending money, which is the one thing here that cannot be taken back.
 *
 * Everything else in this module can be corrected: a wrong entry is reversed,
 * a wrong rule is undone, a wrong reconciliation is abandoned. A payment that
 * has left the bank has left the bank, and the person pressing the button is
 * usually not the person who will find out it was wrong.
 *
 * So the rules here are stricter than anywhere else in the product:
 *
 *  - **Its own permission.** `payments.send` is not `bookkeeping.update`. A
 *    bookkeeper reconciles and categorises all day and never needs to move a
 *    penny, and the two being one permission is how a compromised bookkeeping
 *    login becomes a bank transfer.
 *  - **Written down before it is sent.** If the provider answers and the
 *    process dies, the record exists and the status can be asked for. A
 *    payment we cannot account for is worse than one that failed.
 *  - **One press is one payment.** Every attempt carries a key, unique per
 *    business, so a double-click finds the first attempt instead of sending a
 *    second.
 *  - **The books follow the money, never lead it.** The journal entry is
 *    posted after the provider has accepted, from what the provider said —
 *    books that record a payment the bank refused are books that disagree with
 *    the statement for ever.
 *  - **Nothing is offered that the provider cannot do.** A bank with no
 *    payments, or no repeating payments, says so, and the screen does not ask.
 */
export function registerBankPayments(ctx: ModuleContext, proOnly: ProOnly) {
  /**
   * Twice an hour, the ones that never reached the books.
   *
   * A payment is written down, sent, and then posted — and a process that dies
   * between the second and the third leaves money gone from the bank and
   * nothing in the ledger. This finds those and posts them.
   *
   * It does **not** ask the bank what became of a pending payment. Neither
   * provider adapter can be asked yet, and a job that pretended to would be
   * worse than one that says what it does: the status a payment carries is
   * what the provider said when it was sent, and the bank feed is what proves
   * the money actually moved.
   */
  ctx.registerJob({
    name: "bank-payments",
    cron: "9,39 * * * *",
    handler: async () => {
      if (!ctx.entitled({ tier: "pro" })) return { skipped: "not entitled" };
      return { checked: await settleOutstanding() };
    },
  });

  ctx.app.get(
    "/api/payees",
    requireSession(),
    requirePermission({ payments: ["read"] }),
    proOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      /*
       * Retired ones only when asked for.
       *
       * They were not readable at all until 25 September, which made
       * "retired rather than deleted" a promise the product did not keep: the
       * row survived, the account number survived sealed inside it, and
       * nothing anywhere could see either. Somebody who retired a supplier by
       * mistake had to type the account number again from a bank statement.
       */
      const wantsRetired = c.req.query("archived") === "1";
      const rows = await db
        .select()
        .from(schema.payees)
        .where(
          and(
            eq(schema.payees.organizationId, orgId),
            ...(wantsRetired ? [] : [isNull(schema.payees.archivedAt)]),
          ),
        );
      return c.json({
        payees: rows.map((row) => ({
          id: row.id,
          contactId: row.contactId,
          name: row.name,
          kind: row.kind,
          retired: row.archivedAt !== null,
          // The numbers themselves never leave the database: on their own they
          // are enough to take money out of an account.
          accountLast4: row.accountLast4,
        })),
        maySend: await mayAccess(c.req.raw.headers, { payments: ["send"] }),
      });
    },
  );

  ctx.app.post(
    "/api/payees",
    requireSession(),
    requirePermission({ payments: ["connect"] }),
    proOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const body = (await c.req.json().catch(() => ({}))) as Record<
        string,
        unknown
      >;

      const name = asText(body.name, "name").trim().slice(0, 120);
      if (!name) return c.json({ error: "who is being paid" }, 400);

      const accountNumber = asText(body.accountNumber, "accountNumber").replace(
        /\D/g,
        "",
      );
      const routingNumber = asText(body.routingNumber, "routingNumber").replace(
        /\D/g,
        "",
      );
      if (accountNumber.length < 4 || accountNumber.length > 17) {
        return c.json({ error: "that is not an account number" }, 400);
      }
      if (routingNumber.length !== 9) {
        // US routing numbers are nine digits and carry a check digit; both are
        // worth refusing on, because the money goes wherever the number says.
        return c.json({ error: "a routing number is nine digits" }, 400);
      }
      if (!validRouting(routingNumber)) {
        return c.json(
          { error: "that routing number does not check out — read it again" },
          400,
        );
      }

      const kind = asText(body.kind, "kind", "business");
      if (kind !== "business" && kind !== "personal") {
        return c.json({ error: "a business or a person" }, 400);
      }

      // A payee may stand alone, but one linked to a contact has to link to
      // this organization's own — not an id pointed at another business's book.
      if (
        body.contactId &&
        !(await ownedContact(orgId, asText(body.contactId, "contactId")))
      ) {
        return c.json({ error: "no such contact" }, 404);
      }

      const [payee] = await db
        .insert(schema.payees)
        .values({
          organizationId: orgId,
          contactId: body.contactId
            ? asText(body.contactId, "contactId")
            : null,
          name,
          kind,
          accountNumber: secrets.seal(accountNumber),
          routingNumber: secrets.seal(routingNumber),
          accountLast4: accountNumber.slice(-4),
        })
        .returning();

      await record({
        organizationId: orgId,
        actor: c.get("session").user,
        action: "payee.added",
        detail: { name, last4: accountNumber.slice(-4) },
      });

      return c.json(
        {
          payee: {
            id: payee?.id,
            name,
            kind,
            accountLast4: accountNumber.slice(-4),
          },
        },
        201,
      );
    },
  );

  /**
   * Back off the retired list, the way a dimension comes back.
   *
   * The same shape as `PATCH /api/dimensions/:id`, which has had both halves
   * since it was written: `archived: false` clears the date, anything else
   * sets it. A retire with no way back is not a retire.
   */
  ctx.app.patch(
    "/api/payees/:id",
    requireSession(),
    requirePermission({ payments: ["connect"] }),
    proOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const body = (await c.req.json().catch(() => ({}))) as Record<
        string,
        unknown
      >;
      /*
       * Retiring and restoring, and nothing else. A name or a number sent here
       * was answered 200 — and, since a body without `archived` reads as
       * retire, it took the payee off the list as well. Where money goes is
       * checked once, when the payee is added; a change to it is a new payee.
       */
      const fixed =
        "is fixed once a payee is added — retire this one and add the corrected payee";
      refuseUnwritable(body, {
        name: fixed,
        kind: fixed,
        contactId: fixed,
        accountNumber: fixed,
        routingNumber: fixed,
        accountLast4:
          "comes from the account number, which is fixed once added",
        retired: "is answered on a read — send archived: true or false",
      });
      const [row] = await db
        .update(schema.payees)
        .set({
          archivedAt: !asFlag(body.archived, "archived", true)
            ? null
            : new Date(),
        })
        .where(
          and(
            eq(schema.payees.id, c.req.param("id") ?? ""),
            eq(schema.payees.organizationId, orgId),
          ),
        )
        .returning();
      if (!row) return c.json({ error: "not found" }, 404);
      await record({
        organizationId: orgId,
        actor: c.get("session").user,
        action: !asFlag(body.archived, "archived", true)
          ? "payee.restored"
          : "payee.removed",
        detail: { name: row.name, last4: row.accountLast4 },
      });
      return c.json({
        payee: { id: row.id, retired: row.archivedAt !== null },
      });
    },
  );

  ctx.app.delete(
    "/api/payees/:id",
    requireSession(),
    requirePermission({ payments: ["connect"] }),
    proOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const [gone] = await db
        .update(schema.payees)
        .set({ archivedAt: new Date() })
        .where(
          and(
            eq(schema.payees.id, c.req.param("id") ?? ""),
            eq(schema.payees.organizationId, orgId),
          ),
        )
        .returning();
      if (!gone) return c.json({ error: "not found" }, 404);
      // Retired rather than deleted: payments already sent point at it, and a
      // payment whose payee has vanished cannot be explained to anybody.
      await record({
        organizationId: orgId,
        actor: c.get("session").user,
        action: "payee.removed",
        detail: { name: gone.name },
      });
      return c.json({ ok: true });
    },
  );

  ctx.app.get(
    "/api/bank-payments",
    requireSession(),
    requirePermission({ payments: ["read"] }),
    proOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const [payments, schedules] = await Promise.all([
        db
          .select()
          .from(schema.bankPayments)
          .where(eq(schema.bankPayments.organizationId, orgId))
          .orderBy(desc(schema.bankPayments.createdAt))
          .limit(200),
        db
          .select()
          .from(schema.bankPaymentSchedules)
          .where(eq(schema.bankPaymentSchedules.organizationId, orgId)),
      ]);
      return c.json({ payments, schedules });
    },
  );

  /**
   * Sending one.
   *
   * `payments.send`, and nothing else in the product uses it.
   */
  ctx.app.post(
    "/api/bank-payments",
    requireSession(),
    requirePermission({ payments: ["send"] }),
    proOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const body = (await c.req.json().catch(() => ({}))) as Record<
        string,
        unknown
      >;

      const prepared = await prepare(orgId, body);
      if ("error" in prepared) {
        return c.json({ error: prepared.error }, prepared.status);
      }

      /**
       * The same key twice is the same payment.
       *
       * Answered before anything is sent, and again by the unique constraint
       * underneath — two requests arriving together both pass this check, and
       * only one of them gets a row.
       */
      const key = asText(body.idempotencyKey, "idempotencyKey").slice(0, 100);
      if (!key) {
        return c.json(
          { error: "a payment needs a key so it cannot be sent twice" },
          400,
        );
      }
      const [seen] = await db
        .select()
        .from(schema.bankPayments)
        .where(
          and(
            eq(schema.bankPayments.organizationId, orgId),
            eq(schema.bankPayments.idempotencyKey, key),
          ),
        )
        .limit(1);
      if (seen) return c.json({ payment: seen, repeated: true });

      if (!prepared.provider.pay) {
        return c.json(
          {
            error: `${prepared.provider.capabilities().name} cannot send payments`,
          },
          409,
        );
      }

      /**
       * Written down before it is sent, and only then sent.
       *
       * If the provider answers and this process dies, the row exists and its
       * state can be asked for. A payment nobody can account for is worse than
       * one that failed loudly.
       */
      let payment: typeof schema.bankPayments.$inferSelect | undefined;
      let over: string | null = null;
      let repeated = false;
      try {
        payment = await db.transaction(async (tx) => {
          /*
           * Against a bill, never more than it still owes — asked under the
           * bill's lock, counting what is settled and what is on its way.
           *
           * Two people paying one bill from the bank with two different keys
           * both sent the whole of it, because nothing here asked what was
           * left. Money already sent is still recorded whatever it does to the
           * balance; this refuses the second payment before it is sent.
           */
          if (prepared.billId) {
            const { settled, inFlight, status } = await lockedSettlement(
              tx,
              prepared.billId,
            );
            const [repeat] = await tx
              .select()
              .from(schema.bankPayments)
              .where(
                and(
                  eq(schema.bankPayments.organizationId, orgId),
                  eq(schema.bankPayments.idempotencyKey, key),
                ),
              )
              .limit(1);
            if (repeat) {
              repeated = true;
              return repeat;
            }
            const [bill] = await tx
              .select({ totalCents: schema.bills.totalCents })
              .from(schema.bills)
              .where(eq(schema.bills.id, prepared.billId));
            const left = (bill?.totalCents ?? 0) - settled - inFlight;
            if (status !== "open" && status !== "partial") {
              over = `that bill is ${status}, so nothing is owed on it`;
              return undefined;
            }
            if (prepared.amountCents > left) {
              over = `that bill has ${Math.max(left, 0)} cents left to pay, counting payments already on their way`;
              return undefined;
            }
          }
          const [made] = await tx
            .insert(schema.bankPayments)
            .values({
              organizationId: orgId,
              payeeId: prepared.payee.id,
              billId: prepared.billId,
              connectionId: prepared.connection.id,
              fromAccountReference: prepared.fromAccountReference,
              fromLedgerAccountId: prepared.fromLedgerAccountId,
              amountCents: prepared.amountCents,
              currency: prepared.currency,
              description: prepared.description,
              idempotencyKey: key,
              status: "draft",
              createdBy: c.get("session").user.id,
            })
            .returning();
          return made;
        });
      } catch {
        // The unique constraint: two presses arriving together.
        const [other] = await db
          .select()
          .from(schema.bankPayments)
          .where(
            and(
              eq(schema.bankPayments.organizationId, orgId),
              eq(schema.bankPayments.idempotencyKey, key),
            ),
          )
          .limit(1);
        if (other) return c.json({ payment: other, repeated: true });
        throw new Error("the payment could not be recorded");
      }
      if (over) return c.json({ error: over }, 409);
      if (!payment) throw new Error("the payment could not be recorded");
      // The same key, already written under the lock: the payment it made.
      if (repeated) return c.json({ payment, repeated: true });

      await record({
        organizationId: orgId,
        actor: c.get("session").user,
        action: "payment.sent",
        detail: {
          payee: prepared.payee.name,
          amountCents: prepared.amountCents,
          last4: prepared.payee.accountLast4,
        },
      });

      let result: banking.PaymentResult;
      try {
        result = await prepared.provider.pay(
          prepared.credentials,
          secrets.open(prepared.connection.accessToken),
          {
            fromAccountReference: prepared.fromAccountReference,
            amountCents: prepared.amountCents,
            currency: prepared.currency,
            description: prepared.description,
            payee: prepared.payeeDetails,
            // The row, so a retry of this payment is this payment to the bank.
            idempotencyKey: payment.id,
          },
        );
      } catch (err) {
        const message = (err as Error).message;
        await db
          .update(schema.bankPayments)
          .set({ status: "failed", lastError: message, updatedAt: new Date() })
          .where(eq(schema.bankPayments.id, payment.id));
        // The refusal, in the bank's own words: "insufficient funds" is
        // something a person can act on and "payment failed" is not.
        return c.json({ error: message, paymentId: payment.id }, 502);
      }

      const [sent] = await db
        .update(schema.bankPayments)
        .set({
          status: result.status,
          providerReference: result.reference,
          expectedAt: result.expectedAt,
          updatedAt: new Date(),
        })
        .where(eq(schema.bankPayments.id, payment.id))
        .returning();

      await postPayment(sent ?? payment, result.status);

      return c.json({ payment: sent ?? payment }, 201);
    },
  );

  /**
   * Setting one up to repeat.
   *
   * Only where the provider schedules them itself. A product that pretended to
   * by running its own timer would be a business's rent depending on our
   * server being awake.
   */
  ctx.app.post(
    "/api/bank-payments/recurring",
    requireSession(),
    requirePermission({ payments: ["send"] }),
    proOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const body = (await c.req.json().catch(() => ({}))) as Record<
        string,
        unknown
      >;

      const prepared = await prepare(orgId, body);
      if ("error" in prepared) {
        return c.json({ error: prepared.error }, prepared.status);
      }
      if (!prepared.provider.payRepeatedly) {
        return c.json(
          {
            error: `${prepared.provider.capabilities().name} cannot schedule repeating payments`,
          },
          409,
        );
      }

      const every = asText(body.every, "every");
      if (!["week", "month", "quarter", "year"].includes(every)) {
        return c.json({ error: "weekly, monthly, quarterly or yearly" }, 400);
      }
      // Days. `new Date` stored a timestamp as the instant it was and rolled
      // the 30th of February into March, which pays somebody on a day nobody
      // chose.
      const startsOn = asDayOrNothing(body.startsOn, "startsOn");
      if (!startsOn) {
        return c.json({ error: "when it should start" }, 400);
      }
      const endsOn = asDayOrNothing(body.endsOn, "endsOn");
      if (endsOn && endsOn <= startsOn) {
        return c.json({ error: "it would end before it began" }, 400);
      }

      /**
       * Written down before the bank is asked, and only once.
       *
       * It used to ask the bank first and write afterwards, with nothing in
       * front: two presses, or a browser resending a request that timed out,
       * set up two standing instructions and the payee was paid twice every
       * month. The same instruction set up in the last ten minutes is the
       * same request arriving again, and the lock makes two presses arriving
       * together agree on that. Ten minutes and not for ever: a business may
       * mean two identical standing payments, and the table has no key the
       * screen could send to tell the two apart.
       *
       * Known limit: a process that dies between this row and the bank's
       * answer leaves a live row with no reference; it reads as not set up
       * at the bank, and blocks an identical request for those ten minutes.
       */
      const claim = await db.transaction(async (tx) => {
        await tx.execute(
          sql`select pg_advisory_xact_lock(hashtext(${`bank-schedule:${orgId}`}))`,
        );
        const [same] = await tx
          .select()
          .from(schema.bankPaymentSchedules)
          .where(
            and(
              eq(schema.bankPaymentSchedules.organizationId, orgId),
              eq(schema.bankPaymentSchedules.active, true),
              eq(schema.bankPaymentSchedules.payeeId, prepared.payee.id),
              eq(
                schema.bankPaymentSchedules.connectionId,
                prepared.connection.id,
              ),
              eq(
                schema.bankPaymentSchedules.fromAccountReference,
                prepared.fromAccountReference,
              ),
              eq(schema.bankPaymentSchedules.amountCents, prepared.amountCents),
              eq(schema.bankPaymentSchedules.currency, prepared.currency),
              eq(schema.bankPaymentSchedules.every, every),
              gte(
                schema.bankPaymentSchedules.createdAt,
                new Date(Date.now() - 10 * 60_000),
              ),
              eq(schema.bankPaymentSchedules.startsOn, startsOn),
              endsOn
                ? eq(schema.bankPaymentSchedules.endsOn, endsOn)
                : isNull(schema.bankPaymentSchedules.endsOn),
            ),
          )
          .limit(1);
        if (same) return { schedule: same, repeated: true };
        const [made] = await tx
          .insert(schema.bankPaymentSchedules)
          .values({
            organizationId: orgId,
            payeeId: prepared.payee.id,
            connectionId: prepared.connection.id,
            fromAccountReference: prepared.fromAccountReference,
            fromLedgerAccountId: prepared.fromLedgerAccountId,
            amountCents: prepared.amountCents,
            currency: prepared.currency,
            description: prepared.description,
            every,
            startsOn,
            endsOn,
            createdBy: c.get("session").user.id,
          })
          .returning();
        if (!made) throw new Error("the schedule could not be recorded");
        return { schedule: made, repeated: false };
      });
      if (claim.repeated) {
        return c.json({ schedule: claim.schedule, repeated: true });
      }

      let result: banking.PaymentResult;
      try {
        result = await prepared.provider.payRepeatedly(
          prepared.credentials,
          secrets.open(prepared.connection.accessToken),
          {
            fromAccountReference: prepared.fromAccountReference,
            amountCents: prepared.amountCents,
            currency: prepared.currency,
            description: prepared.description,
            payee: prepared.payeeDetails,
            schedule: { every, startsOn, endsOn },
            idempotencyKey: claim.schedule.id,
          },
        );
      } catch (err) {
        // Not live, so asking again is a fresh attempt rather than a repeat.
        const message = (err as Error).message;
        await db
          .update(schema.bankPaymentSchedules)
          .set({ active: false, lastError: message })
          .where(eq(schema.bankPaymentSchedules.id, claim.schedule.id));
        return c.json({ error: message, scheduleId: claim.schedule.id }, 502);
      }

      const [schedule] = await db
        .update(schema.bankPaymentSchedules)
        .set({ providerReference: result.reference })
        .where(eq(schema.bankPaymentSchedules.id, claim.schedule.id))
        .returning();

      await record({
        organizationId: orgId,
        actor: c.get("session").user,
        action: "payment.scheduled",
        detail: {
          payee: prepared.payee.name,
          amountCents: prepared.amountCents,
          every,
        },
      });

      return c.json({ schedule }, 201);
    },
  );

  ctx.app.post(
    "/api/bank-payments/recurring/:id/stop",
    requireSession(),
    requirePermission({ payments: ["send"] }),
    proOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const [stopped] = await db
        .update(schema.bankPaymentSchedules)
        .set({ active: false })
        .where(
          and(
            eq(schema.bankPaymentSchedules.id, c.req.param("id") ?? ""),
            eq(schema.bankPaymentSchedules.organizationId, orgId),
          ),
        )
        .returning();
      if (!stopped) return c.json({ error: "not found" }, 404);

      await record({
        organizationId: orgId,
        actor: c.get("session").user,
        action: "payment.scheduled",
        detail: { stopped: true, amountCents: stopped.amountCents },
      });

      /**
       * Said plainly rather than claimed.
       *
       * The arrangement lives at the bank. Marking it stopped here is this
       * instance's record; whether the bank has stopped it is between the
       * business and the bank, and pretending otherwise would have somebody
       * discover a payment they thought they had cancelled.
       */
      return c.json({
        ok: true,
        note: "Stopped here. Check with your bank that the standing instruction is canceled too.",
      });
    },
  );
}

interface Prepared {
  provider: banking.BankProvider;
  credentials: banking.BankCredentials;
  connection: typeof schema.bankConnections.$inferSelect;
  payee: typeof schema.payees.$inferSelect;
  payeeDetails: banking.PaymentRequest["payee"];
  fromAccountReference: string;
  fromLedgerAccountId: string | null;
  amountCents: number;
  currency: string;
  description: string;
  billId: string | null;
}

/**
 * Everything a payment needs, checked before any of it is used.
 *
 * One function for the single payment and the repeating one, because the two
 * differ only in what the provider is asked to do — and two copies of these
 * checks is one copy that eventually lets something through.
 */
async function prepare(
  organizationId: string,
  body: Record<string, unknown>,
): Promise<Prepared | { error: string; status: 400 | 404 | 409 }> {
  const amountCents = body.amountCents;
  if (
    typeof amountCents !== "number" ||
    !Number.isInteger(amountCents) ||
    amountCents <= 0
  ) {
    return { error: "how much, in whole cents", status: 400 };
  }
  fits(amountCents, "amountCents");

  const [payee] = await db
    .select()
    .from(schema.payees)
    .where(
      and(
        eq(schema.payees.id, asText(body.payeeId, "payeeId")),
        eq(schema.payees.organizationId, organizationId),
        isNull(schema.payees.archivedAt),
      ),
    )
    .limit(1);
  if (!payee) return { error: "who is being paid", status: 404 };

  const [connection] = await db
    .select()
    .from(schema.bankConnections)
    .where(
      and(
        eq(
          schema.bankConnections.id,
          asText(body.connectionId, "connectionId"),
        ),
        eq(schema.bankConnections.organizationId, organizationId),
      ),
    )
    .limit(1);
  if (!connection) return { error: "which bank it comes from", status: 404 };

  const provider = banking.bankProvider(connection.provider);
  const credentials = await credentialsFor(organizationId, connection.provider);
  if (!provider || !credentials) {
    return { error: "the details for that bank are missing", status: 409 };
  }
  if (!provider.capabilities().payments) {
    // A provider that only reads is offered no button; this is the other half
    // of that, for anything reaching the route another way.
    return {
      error: `${provider.capabilities().name} can read your bank but cannot pay from it`,
      status: 409,
    };
  }

  const fromAccountReference = asText(
    body.fromAccountReference,
    "fromAccountReference",
  );
  if (!fromAccountReference) {
    return { error: "which account it leaves", status: 400 };
  }

  const fromLedgerAccountId = body.fromLedgerAccountId
    ? asText(body.fromLedgerAccountId, "fromLedgerAccountId")
    : null;
  // The payment posts out of it, so an archived account is closed to it.
  if (
    fromLedgerAccountId &&
    !(await ownedAccount(organizationId, fromLedgerAccountId, {}))
  ) {
    const closed = await archivedRefusal(organizationId, [fromLedgerAccountId]);
    return closed
      ? { error: closed, status: 400 }
      : { error: "that is not an account of yours", status: 404 };
  }

  let billId: string | null = null;
  let billCurrency: string | null = null;
  if (body.billId) {
    const [bill] = await db
      .select()
      .from(schema.bills)
      .where(
        and(
          eq(schema.bills.id, asText(body.billId, "billId")),
          eq(schema.bills.organizationId, organizationId),
        ),
      )
      .limit(1);
    if (!bill) return { error: "that bill is not yours", status: 404 };
    /*
     * Only a bill that is owed. A draft is not in the books until it is
     * approved, so paying one would take money off a debt that was never
     * recorded; a void or settled one is owed nothing. Refused here, before
     * any money is asked of the bank.
     */
    if (bill.status === "draft") {
      return { error: "approve the bill before paying it", status: 409 };
    }
    if (bill.status !== "open" && bill.status !== "partial") {
      return {
        error: `that bill is ${bill.status}, so nothing is owed on it`,
        status: 409,
      };
    }
    /*
     * And in the bill's currency. The amount is checked against what the bill
     * still owes, which is a figure in its currency, so a payment labelled in
     * any other was a sum of two currencies before it was sent.
     */
    const asked = asTextOrNothing(body.currency, "currency");
    if (asked && asked.slice(0, 3).toUpperCase() !== bill.currency) {
      return {
        error: `that bill is in ${bill.currency}, so the payment is too`,
        status: 400,
      };
    }
    billId = bill.id;
    billCurrency = bill.currency;
  }

  return {
    provider,
    credentials,
    connection,
    payee,
    payeeDetails: {
      name: payee.name,
      // Opened at the last possible moment and never held anywhere else.
      accountNumber: secrets.open(payee.accountNumber),
      routingNumber: secrets.open(payee.routingNumber),
      kind: payee.kind === "personal" ? "personal" : "business",
    },
    fromAccountReference,
    fromLedgerAccountId,
    amountCents,
    /*
     * The account's own currency when the caller does not say.
     *
     * `?? "USD"` sent a payment from a GBP bank account labelled in
     * dollars, which is a figure the provider reads and the books then
     * disagree with. Nothing on the screen asks for a currency, so the
     * fallback was the answer on every payment a non-American business
     * made. Found 2026-09-28.
     */
    // Text or a 400: `String({})` sliced to "[ob" was sent as the currency.
    currency: (
      billCurrency ??
      asTextOrNothing(body.currency, "currency") ??
      (await baseCurrency(organizationId))
    ).slice(0, 3),
    description: asText(body.description, "description", "Payment").slice(
      0,
      120,
    ),
    billId,
  };
}

/**
 * The books follow the money.
 *
 * Posted only once the provider has accepted, and only once — a payment
 * recorded that the bank refused is books that disagree with the statement for
 * ever, and one recorded twice is a bank balance that goes wrong quietly.
 */
async function postPayment(
  payment: typeof schema.bankPayments.$inferSelect,
  status: string,
): Promise<boolean> {
  if (status === "failed" || status === "cancelled") return false;
  if (payment.entryId) return false;
  if (!payment.fromLedgerAccountId) return false;

  const other = payment.billId
    ? await ensureAccount(payment.organizationId, CORE_ACCOUNTS.accountsPayable)
    : await ensureAccount(payment.organizationId, CORE_ACCOUNTS.generalExpense);

  /*
   * A bill's payment is in the bill's currency, and the books are not.
   *
   * The amount went to the payable and the bank account as it stood, so 900
   * euros paid on a euro bill recorded at 1.1 took 900 dollars off a payable
   * of 990 and left 90 owing on a bill that read as paid. Converted the way
   * the bill's own payment route converts it, by the same function: the debt
   * at the bill's rate, the money at today's, the gap to exchange. Both the
   * rate and the exchange account are found before the transaction, which
   * cannot ask the pool for a second connection.
   */
  const [bill] = payment.billId
    ? await db
        .select({
          currency: schema.bills.currency,
          rateMicro: schema.bills.rateMicro,
        })
        .from(schema.bills)
        .where(
          and(
            eq(schema.bills.id, payment.billId),
            eq(schema.bills.organizationId, payment.organizationId),
          ),
        )
        .limit(1)
    : [];
  // The moment the money is booked as gone, not a day: the entry and the
  // rate both take an instant and read its day in the business's zone.
  const paidAt = new Date();
  const paidRate = bill
    ? ((await rateOn(payment.organizationId, bill.currency, paidAt)) ??
      bill.rateMicro)
    : RATE_SCALE;
  const exchange =
    bill && (bill.rateMicro !== RATE_SCALE || paidRate !== RATE_SCALE)
      ? await exchangeAccount(payment.organizationId)
      : null;

  /**
   * And the bill is paid, not only the payable debited.
   *
   * Naming a bill moved the debit onto Accounts Payable and then recorded
   * nothing against the bill, so the ledger said the debt was cleared while
   * the bill screen, the bill list and the aged payables report all still
   * showed it outstanding — and a business working through its payables would
   * pay it a second time. Two halves of one fact, kept in two places and
   * allowed to disagree.
   *
   * Keyed on this payment, so the sweep that finds payments which never
   * reached the books cannot record a second one.
   */
  /*
   * The bill payment, the entry and the link back, in one commit.
   *
   * These were three. The bill payment was written and committed first, so a
   * posting the ledger refused — a closed period, above all — left the bill
   * marked paid and the supplier settled with nothing in the books, and the
   * sweep below then found a payment with no entry and tried the same thing
   * again on the next run. Money leaving the bank and the entry recording it
   * live or die together.
   */
  const from = payment.fromLedgerAccountId;
  return db.transaction(async (tx) => {
    /*
     * Claimed by locking the payment's row and asking again under the lock.
     *
     * `payment.entryId` above is what the caller read, and the sending route
     * and the sweep read it separately — two of them arriving together both
     * saw none, both settled the bill and both posted; the conditional update
     * below kept only one link and left the second entry in the books.
     */
    const [current] = await tx
      .select({
        entryId: schema.bankPayments.entryId,
        status: schema.bankPayments.status,
      })
      .from(schema.bankPayments)
      .where(eq(schema.bankPayments.id, payment.id))
      .for("update");
    if (!current || current.entryId) return false;
    /*
     * And the status asked again under the same lock.
     *
     * The sweep passes whatever it read, and a payment still `draft` is one
     * the bank has not answered yet: the route writes the row, then asks the
     * bank. A sweep landing in between booked money leaving that had not left,
     * and when the bank then refused, the entry, and the bill marked paid,
     * stayed. Only a payment the bank accepted reaches the books.
     */
    if (["draft", "failed", "cancelled"].includes(current.status)) return false;

    const settled = payment.billId ? await settleBill(payment, tx) : null;
    const amounts =
      bill && settled !== null
        ? billPaymentAmounts(
            bill.rateMicro,
            settled,
            payment.amountCents,
            0,
            paidRate,
          )
        : null;

    const entry = await postJournalEntry(
      payment.organizationId,
      `Paid ${payment.description ?? "a supplier"}`,
      `bank-payment:${payment.id}`,
      amounts
        ? [
            { accountId: other, debitCents: amounts.clearedCents },
            { accountId: from, creditCents: amounts.leftCents },
            ...(exchange && amounts.difference !== 0
              ? [
                  amounts.difference > 0
                    ? { accountId: exchange, creditCents: amounts.difference }
                    : { accountId: exchange, debitCents: -amounts.difference },
                ]
              : []),
          ]
        : [
            { accountId: other, debitCents: payment.amountCents },
            { accountId: from, creditCents: payment.amountCents },
          ],
      paidAt,
      { tx },
    );

    await tx
      .update(schema.bankPayments)
      .set({ entryId: entry.id })
      .where(
        and(
          eq(schema.bankPayments.id, payment.id),
          // Only while it has none, so two runs cannot post two entries.
          isNull(schema.bankPayments.entryId),
        ),
      );
    return true;
  });
}

/**
 * The bill payment behind a bank payment, written once.
 *
 * The reference carries this payment's id — the same shape a reconciled
 * statement line uses — so a retry, the sweep, or two of them at once find
 * the row that is already there instead of settling the bill twice.
 *
 * Answers what settled the bill before this payment, which is what the entry
 * converts its running total from, or null when there is no bill to settle.
 */
async function settleBill(
  payment: typeof schema.bankPayments.$inferSelect,
  /** The caller's transaction: this and the entry are one commit. */
  tx: DbTx,
): Promise<number | null> {
  if (!payment.billId) return null;
  const reference = `bank-payment:${payment.id}`;
  const { settled } = await lockedSettlement(tx, payment.billId);
  const [already] = await tx
    .select({ id: schema.billPayments.id })
    .from(schema.billPayments)
    .where(
      and(
        eq(schema.billPayments.organizationId, payment.organizationId),
        eq(schema.billPayments.reference, reference),
      ),
    )
    .limit(1);
  if (already) return settled - payment.amountCents;

  const [bill] = await tx
    .select()
    .from(schema.bills)
    .where(
      and(
        eq(schema.bills.id, payment.billId),
        eq(schema.bills.organizationId, payment.organizationId),
      ),
    )
    .limit(1);
  if (!bill) return null;

  await tx.insert(schema.billPayments).values({
    organizationId: payment.organizationId,
    billId: bill.id,
    amountCents: payment.amountCents,
    paidAt: payment.createdAt,
    method: "bank",
    reference,
    paidThroughAccountId: payment.fromLedgerAccountId,
  });

  /**
   * The money has gone, so the record follows it whatever it does to the
   * balance. A payment larger than the bill is somebody to talk to, not a
   * reason to have no record of money that left the bank.
   */
  const { status } = billStatus(bill.totalCents, settled + payment.amountCents);
  await tx
    .update(schema.bills)
    .set({ status, updatedAt: new Date() })
    .where(
      and(
        eq(schema.bills.id, bill.id),
        eq(schema.bills.organizationId, payment.organizationId),
        inArray(schema.bills.status, ["open", "partial", "paid"]),
      ),
    );
  return settled;
}

/**
 * Payments that were accepted and never reached the books.
 *
 * Nothing here re-sends anything, and nothing here asks the bank anything. It
 * finds accepted payments with no journal entry — the ones where the process
 * died between the provider saying yes and the books being written — and posts
 * them. A failed payment is skipped by the same rule that skips it everywhere
 * else, and one already posted is left alone.
 */
export async function settleOutstanding(): Promise<number> {
  /**
   * Recent payments with no entry, and `postPayment` decides which of them
   * need anything.
   *
   * Only "no entry yet" is filtered here, because a payment with one is
   * finished by definition and there is nothing for the sweep to do — reading
   * a month of every organization's posted payments to skip them was the
   * whole cost of the run. Whether a payment *should* be posted (refused,
   * cancelled, no ledger account) is still decided in one place, inside
   * `postPayment`, and its lock re-asks the entry question anyway.
   *
   * Bounded by age rather than by state, because a payment older than a month
   * that never reached the books is not going to be fixed by another sweep;
   * it wants somebody looking at it.
   */
  const since = new Date(Date.now() - 31 * 24 * 60 * 60 * 1000);
  const recent = await db
    .select()
    .from(schema.bankPayments)
    .where(
      and(
        gte(schema.bankPayments.createdAt, since),
        isNull(schema.bankPayments.entryId),
      ),
    );

  let posted = 0;
  for (const payment of recent) {
    // `postPayment` is the only thing that decides, and says whether it did.
    if (await postPayment(payment, payment.status)) posted += 1;
  }
  return posted;
}

/**
 * The check digit every US routing number carries.
 *
 * A mistyped number is the difference between a supplier being paid and money
 * going somewhere nobody can get it back from, and this catches most single
 * mistyped digits before anything is sent. It is not a guarantee that the
 * bank exists — nothing offline is — which is why the screen also shows the
 * name and the last four before the button.
 */
export function validRouting(routing: string): boolean {
  if (!/^\d{9}$/.test(routing)) return false;
  const d = [...routing].map(Number);
  const sum =
    3 * ((d[0] ?? 0) + (d[3] ?? 0) + (d[6] ?? 0)) +
    7 * ((d[1] ?? 0) + (d[4] ?? 0) + (d[7] ?? 0)) +
    1 * ((d[2] ?? 0) + (d[5] ?? 0) + (d[8] ?? 0));
  return sum % 10 === 0;
}
