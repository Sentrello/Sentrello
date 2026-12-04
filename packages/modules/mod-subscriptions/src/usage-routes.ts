import {
  activeOrganizationId,
  requirePermission,
  requireSession,
} from "@sentrello/auth/hono";
import {
  and,
  asc,
  db,
  desc,
  eq,
  gte,
  inArray,
  lt,
  schema,
} from "@sentrello/db";
import { MoneyError } from "@sentrello/db/money";
import {
  asChoice,
  asFlag,
  asNumber,
  asNumberOrNothing,
  asTextOrNothing,
  asWholeNumber,
  asWholeNumberOrNothing,
  fits,
} from "@sentrello/db/request-values";
import { asText } from "@sentrello/db/text-columns";
import {
  dayAfter,
  demandDay,
  momentAt,
  timezoneFor,
} from "@sentrello/db/timezone";
import type { ModuleContext, RouteContext } from "@sentrello/module-sdk";
import { type ModuleOnly, refuseUnwritable } from "./helpers";
import { meters, planUsage, readings } from "./schema";
import { type UsageTier, checkCharging } from "./usage-tiers";

/**
 * Meters, what a plan charges for them, and the readings themselves.
 *
 * The recording route is the one with a machine on the other end of it, and
 * everything unusual here follows from that: it is idempotent by a reference the
 * caller chooses, it takes a batch, it names meters by code rather than by id,
 * and it has a permission of its own so a cron job's key cannot also cancel
 * every subscription in the business.
 */

/** Lowercase, dashes and digits: what a script can hold in a constant. */
const CODE = /^[a-z0-9][a-z0-9-]{0,62}$/;

/** Text off the wire, trimmed; a list or an object is refused by name, not read as "". */
const trimmed = (value: unknown, max = 120, field = "value"): string =>
  asText(value, field).trim().slice(0, max);

/** The intervals a charge may settle on, beside the subscription's own. */
const INTERVALS = new Set(["weekly", "monthly", "quarterly", "yearly"]);

/**
 * A tier table off the wire, with its meters resolved and its shape checked.
 *
 * Meters arrive by code rather than id: a code is what a person types and what a
 * script holds in a constant, and a UUID is what somebody has to look up again
 * after every restore. An unknown one is refused by name — a tier quietly priced
 * against nothing is a charge of nought on usage somebody had.
 */
function tiersFrom(
  input: unknown,
  measure: string,
  meterIdByCode: Map<string, string>,
): UsageTier[] {
  if (measure === "cost") return [];
  if (!Array.isArray(input)) {
    throw new MoneyError("tiers must be a list, cheapest first");
  }
  const meterId = (code: unknown) => {
    const found = meterIdByCode.get(trimmed(code, 63, "meter").toLowerCase());
    if (!found) {
      throw new MoneyError(
        `there is no meter called ${trimmed(code, 63, "meter")}`,
      );
    }
    return found;
  };
  // A number or a 400 naming it: `Number([])` was a tier priced at nought.
  const whole = (value: unknown, fallback: number, field: string) =>
    Math.trunc(asNumber(value, field, fallback));
  const open = (value: unknown, field: string) => {
    const n = asNumberOrNothing(value, field);
    return n === null ? null : Math.trunc(n);
  };

  return input.map((raw, t) => {
    const tier = (raw ?? {}) as Record<string, unknown>;
    const at = `tiers[${t}]`;
    if (measure === "peak") {
      const limits = Array.isArray(tier.limits) ? tier.limits : [];
      return {
        limits: limits.map((rawLimit, l) => {
          const limit = (rawLimit ?? {}) as Record<string, unknown>;
          return {
            meterId: meterId(limit.meter),
            max: open(limit.max, `${at}.limits[${l}].max`),
          };
        }),
        blockCents: whole(tier.blockCents, 0, `${at}.blockCents`),
      };
    }
    const blocks = Array.isArray(tier.blocks) ? tier.blocks : [];
    return {
      blocks: blocks.map((rawBlock, b) => {
        const block = (rawBlock ?? {}) as Record<string, unknown>;
        const here = `${at}.blocks[${b}]`;
        return {
          meterId: meterId(block.meter),
          blockSize: whole(block.blockSize, 1, `${here}.blockSize`),
          /*
           * How many blocks this tier covers, not how many units. `blockSize: 10,
           * blocks: 100` is a thousand units at that price — read as units it
           * under-charges every tier whose block is bigger than one and spills
           * the rest into a dearer tier.
           */
          blocks: open(block.blocks, `${here}.blocks`),
          blockCents: whole(block.blockCents, 0, `${here}.blockCents`),
        };
      }),
    };
  });
}

export function registerUsage(ctx: ModuleContext, moduleOnly: ModuleOnly) {
  // -------------------------------------------------------------------------
  // Meters — the things a business counts
  // -------------------------------------------------------------------------

  ctx.app.get(
    "/api/subscriptions/meters",
    requireSession(),
    requirePermission({ subscriptions: ["read"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const rows = await db
        .select()
        .from(meters)
        .where(eq(meters.organizationId, orgId))
        .orderBy(asc(meters.label));
      return c.json({ meters: rows });
    },
  );

  ctx.app.post(
    "/api/subscriptions/meters",
    requireSession(),
    requirePermission({ subscriptions: ["manage"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const body = (await c.req.json().catch(() => ({}))) as Record<
        string,
        unknown
      >;
      const code = trimmed(body.code, 63, "code").toLowerCase();
      const label = trimmed(body.label, 120, "label");
      if (!CODE.test(code)) {
        return c.json(
          {
            error:
              "a meter's code is lowercase letters, numbers and dashes — it is what a script sends, so it has to be typeable",
          },
          400,
        );
      }
      if (!label) return c.json({ error: "a meter needs a label" }, 400);

      /*
       * The code is unique per business, so this can only mean one thing: the
       * meter already exists. Answered as a conflict rather than quietly
       * updating the label — two people setting up metering at once should both
       * find out, and renaming is its own request.
       */
      const [existing] = await db
        .select({ id: meters.id })
        .from(meters)
        .where(and(eq(meters.organizationId, orgId), eq(meters.code, code)))
        .limit(1);
      if (existing) {
        return c.json({ error: `a meter called ${code} already exists` }, 409);
      }

      const [made] = await db
        .insert(meters)
        .values({
          organizationId: orgId,
          code,
          label,
          unit: trimmed(body.unit, 32, "unit") || "unit",
        })
        .returning();
      return c.json({ meter: made }, 201);
    },
  );

  /**
   * Renaming a meter, or retiring it.
   *
   * The code never changes: it is what a cron job has been sending for a year,
   * and a business that renames "API calls" to "Requests" must not break it.
   * Archiving stops it being offered on new plans and leaves every reading and
   * every charge exactly where it was — the readings for the period now closing
   * were taken while it was live, and they are still billed.
   */
  ctx.app.patch(
    "/api/subscriptions/meters/:id",
    requireSession(),
    requirePermission({ subscriptions: ["manage"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const body = (await c.req.json().catch(() => ({}))) as Record<
        string,
        unknown
      >;
      // The code is what scripts send, so it is fixed; sent here it was
      // answered 200 and kept as it was.
      refuseUnwritable(body, {
        code: "never changes — scripts send it; add a new meter for a new code",
      });
      const label = trimmed(body.label, 120, "label");
      // A blank label beside another change was skipped with a 200, as the
      // create refuses it.
      if (body.label !== undefined && !label) {
        return c.json({ error: "a meter needs a label" }, 400);
      }
      const [updated] = await db
        .update(meters)
        .set({
          ...(label ? { label } : {}),
          ...(body.unit === undefined
            ? {}
            : { unit: trimmed(body.unit, 32, "unit") || "unit" }),
          // Read as a flag, not by truthiness: the text "false" archived it.
          ...(body.archived === undefined
            ? {}
            : {
                archivedAt: asFlag(body.archived, "archived")
                  ? new Date()
                  : null,
              }),
        })
        .where(
          and(
            eq(meters.id, c.req.param("id") ?? ""),
            eq(meters.organizationId, orgId),
          ),
        )
        .returning();
      if (!updated) return c.json({ error: "not found" }, 404);
      return c.json({ meter: updated });
    },
  );

  // -------------------------------------------------------------------------
  // What a plan charges for usage
  // -------------------------------------------------------------------------

  ctx.app.get(
    "/api/subscriptions/plans/:id/usage",
    requireSession(),
    requirePermission({ subscriptions: ["read"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const rows = await db
        .select()
        .from(planUsage)
        .where(
          and(
            eq(planUsage.organizationId, orgId),
            eq(planUsage.planItemId, c.req.param("id") ?? ""),
          ),
        )
        .orderBy(asc(planUsage.name));
      return c.json({ charges: rows });
    },
  );

  /**
   * Pricing a usage charge on a plan, or repricing one.
   *
   * **Repricing changes what the period now running will be billed**, because
   * usage is billed in arrear and the tiers are read when the invoice is raised.
   * That is the honest behaviour for a price list and the opposite of the
   * recurring price, which is copied onto each subscription at signup — a
   * subscriber's monthly fee is an agreement, and what a gigabyte costs this
   * month is a price. Said out loud here because the two sit side by side on one
   * screen and look like they should behave the same way.
   *
   * Named rather than numbered: `PUT …/usage/minutes` is the charge called
   * "minutes", so a business can keep its own names and a second call with the
   * same one is a reprice rather than a duplicate.
   */
  ctx.app.put(
    "/api/subscriptions/plans/:id/usage/:name",
    requireSession(),
    requirePermission({ subscriptions: ["manage"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const planItemId = c.req.param("id") ?? "";
      const name = trimmed(c.req.param("name"), 80);
      if (!name) return c.json({ error: "a charge needs a name" }, 400);

      const body = (await c.req.json().catch(() => ({}))) as Record<
        string,
        unknown
      >;

      // This business's plan, checked in the query that finds it rather than
      // taken from the address.
      const [plan] = await db
        .select({ id: schema.billableItems.id })
        .from(schema.billableItems)
        .where(
          and(
            eq(schema.billableItems.id, planItemId),
            eq(schema.billableItems.organizationId, orgId),
          ),
        )
        .limit(1);
      if (!plan) return c.json({ error: "not found" }, 404);

      const measure = asChoice(
        body.measure,
        "measure",
        ["total", "peak", "cost"],
        "total",
      );
      const pricing = asChoice(
        body.pricing,
        "pricing",
        ["each_tier", "top_tier"],
        "each_tier",
      );

      /*
       * Every meter a tier names has to be this business's, resolved by code
       * because that is what a person types and a script holds. An unknown one is
       * refused by name: a tier quietly priced against nothing is a charge of
       * nought on usage somebody had.
       */
      const ours = await db
        .select({
          id: meters.id,
          code: meters.code,
          archivedAt: meters.archivedAt,
        })
        .from(meters)
        .where(eq(meters.organizationId, orgId));
      const known = new Map(ours.map((row) => [row.code, row.id]));

      let tiers: UsageTier[];
      try {
        tiers = tiersFrom(body.tiers, measure, known);
        checkCharging({ measure, pricing, tiers });
      } catch (err) {
        return c.json({ error: (err as Error).message }, 400);
      }

      /*
       * An archived meter is not offered, so it is not priced either: the
       * screen hides it, and a code typed into the request put it on a plan
       * all the same. One this charge already prices is left alone, because
       * the screen sends the whole table back with every edit and refusing
       * it would refuse every change to a charge whose meter was archived
       * since.
       */
      const metersOf = (list: UsageTier[]) =>
        list.flatMap((tier) => [
          ...(tier.blocks ?? []).map((block) => block.meterId),
          ...(tier.limits ?? []).map((limit) => limit.meterId),
        ]);
      const [current] = await db
        .select({ tiers: planUsage.tiers })
        .from(planUsage)
        .where(
          and(
            eq(planUsage.organizationId, orgId),
            eq(planUsage.planItemId, planItemId),
            eq(planUsage.name, name),
          ),
        )
        .limit(1);
      const priced = new Set(metersOf((current?.tiers ?? []) as UsageTier[]));
      const shelved = ours.find(
        (meter) =>
          meter.archivedAt !== null &&
          !priced.has(meter.id) &&
          metersOf(tiers).includes(meter.id),
      );
      if (shelved) {
        return c.json({ error: `the meter ${shelved.code} is archived` }, 400);
      }

      /*
       * The three that decide when a period is worth invoicing at all, read as
       * whole numbers and floored at nought: a negative allowance would charge
       * for usage nobody had, and a negative minimum is a minimum of nothing
       * written the long way round.
       */
      // A number or a 400 naming it: `Number([])` was an allowance of nought.
      const whole = (value: unknown, field: string, fallback = 0) =>
        Math.max(0, Math.trunc(asNumber(value, field, fallback)));
      // One of the intervals, or a 400: a typo was billed with the plan.
      const billEvery = asChoice(
        body.billEvery,
        "billEvery",
        ["subscription", ...INTERVALS],
        "subscription",
      );

      const set = {
        measure,
        pricing,
        tiers,
        includedMicros: whole(body.includedMicros, "includedMicros"),
        minimumCents: fits(
          whole(body.minimumCents, "minimumCents"),
          "minimumCents",
        ),
        carryPeriods: fits(
          whole(body.carryPeriods, "carryPeriods", 3),
          "carryPeriods",
        ),
        billEvery,
      };
      /*
       * Renaming, in place.
       *
       * The address names the charge and the body may give it a new name. The
       * screen used to put the new name in the address, and since a charge is
       * found by its plan and name, that created a second charge beside the
       * first — and both were billed. Moving the row keeps its id, which the
       * periods already settled against it point at.
       */
      const renamed =
        body.name === undefined ? name : trimmed(body.name, 80, "name");
      if (!renamed) return c.json({ error: "a charge needs a name" }, 400);
      if (renamed !== name) {
        const [taken] = await db
          .select({ id: planUsage.id })
          .from(planUsage)
          .where(
            and(
              eq(planUsage.organizationId, orgId),
              eq(planUsage.planItemId, planItemId),
              eq(planUsage.name, renamed),
            ),
          )
          .limit(1);
        if (taken) {
          return c.json(
            { error: `this plan already has a charge called ${renamed}` },
            409,
          );
        }
        const [moved] = await db
          .update(planUsage)
          .set({ ...set, name: renamed })
          .where(
            and(
              eq(planUsage.organizationId, orgId),
              eq(planUsage.planItemId, planItemId),
              eq(planUsage.name, name),
            ),
          )
          .returning();
        if (moved) return c.json({ charge: moved });
      }

      const [saved] = await db
        .insert(planUsage)
        .values({ organizationId: orgId, planItemId, name: renamed, ...set })
        .onConflictDoUpdate({
          target: [planUsage.planItemId, planUsage.name],
          set,
        })
        .returning();
      return c.json({ charge: saved });
    },
  );

  ctx.app.delete(
    "/api/subscriptions/plans/:id/usage/:name",
    requireSession(),
    requirePermission({ subscriptions: ["manage"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const [gone] = await db
        .delete(planUsage)
        .where(
          and(
            eq(planUsage.organizationId, orgId),
            eq(planUsage.planItemId, c.req.param("id") ?? ""),
            eq(planUsage.name, trimmed(c.req.param("name"), 80)),
          ),
        )
        .returning({ id: planUsage.id });
      if (!gone) return c.json({ error: "not found" }, 404);
      /*
       * The readings stay, and so does anything already billed. Taking a charge
       * off a plan stops it being charged from now on; it does not rewrite what a
       * customer was invoiced for last month.
       */
      return c.json({ removed: true });
    },
  );

  // -------------------------------------------------------------------------
  // Readings — what a subscription actually used
  // -------------------------------------------------------------------------

  /**
   * Recording what was used. The one route here with a machine on the far end.
   *
   * **`reference` is the whole defence against double billing.** The caller is a
   * script on a schedule, every HTTP client retries, and a batch posted twice is
   * a customer charged twice for the same gigabytes. So the caller sends an id of
   * its own — the day, a job run, a log offset — and the second attempt loses in
   * the database rather than in a comparison somebody wrote. A repeat answers
   * 200 with what was already recorded, because a retry that gets an error
   * retries again.
   *
   * Meters are named by code, not by id: a cron job holds `api-calls` in a
   * constant, not a UUID somebody has to look up after every restore.
   */
  ctx.app.post(
    "/api/subscriptions/:id/readings",
    requireSession(),
    requirePermission({ subscriptions: ["meter"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const profileId = c.req.param("id") ?? "";
      const body = (await c.req.json().catch(() => ({}))) as Record<
        string,
        unknown
      >;

      const [profile] = await db
        .select({ id: schema.recurringProfiles.id })
        .from(schema.recurringProfiles)
        .where(
          and(
            eq(schema.recurringProfiles.id, profileId),
            eq(schema.recurringProfiles.organizationId, orgId),
            eq(schema.recurringProfiles.kind, "subscription"),
          ),
        )
        .limit(1);
      if (!profile) return c.json({ error: "not found" }, 404);

      const reference = trimmed(body.reference, 120, "reference");
      if (!reference) {
        return c.json(
          {
            error:
              "a reference is required: send an id of your own for this batch — the day, a job run — so a retry cannot record it twice",
          },
          400,
        );
      }

      const incoming = Array.isArray(body.readings) ? body.readings : [];
      if (incoming.length === 0) {
        return c.json({ error: "no readings were sent" }, 400);
      }
      if (incoming.length > 200) {
        return c.json(
          { error: "200 readings at a time; send the rest in another batch" },
          400,
        );
      }

      const byCode = new Map(
        (
          await db
            .select({ id: meters.id, code: meters.code })
            .from(meters)
            .where(eq(meters.organizationId, orgId))
        ).map((row) => [row.code, row.id]),
      );

      const rows: (typeof readings.$inferInsert)[] = [];
      for (const [i, raw] of incoming.entries()) {
        const row = (raw ?? {}) as Record<string, unknown>;
        const code = trimmed(row.meter, 63, "meter").toLowerCase();
        const meterId = byCode.get(code);
        if (!meterId) {
          return c.json(
            { error: `reading ${i + 1}: there is no meter called ${code}` },
            400,
          );
        }
        // Not `Number()`: `Number(["400"])` is 400 and `Number([])` is 0.
        const field = `readings[${i}]`;
        // Kept in a 32-bit column: one past it is a 400 naming the reading.
        const quantity = fits(
          asWholeNumber(row.quantity, `${field}.quantity`),
          `${field}.quantity`,
        );
        if (quantity < 0) {
          return c.json(
            {
              error: `reading ${i + 1}: a quantity is a whole number of units, and not negative`,
            },
            400,
          );
        }
        /*
         * When it was used, which the caller usually knows better than we do —
         * a batch posted at two in the morning is yesterday's traffic. An
         * unparseable date is refused rather than quietly stamped `now`, because
         * that silently moves usage into the wrong billing period.
         */
        // Text or nothing: `String(["500"])` is "500", the year 500.
        const when = asTextOrNothing(row.at, `${field}.at`);
        const at = when === null ? new Date() : new Date(when);
        if (Number.isNaN(at.getTime())) {
          return c.json(
            { error: `reading ${i + 1}: "${when}" is not a date` },
            400,
          );
        }
        /*
         * What it cost, where the price is not ours to work out.
         *
         * Millionths, because a resold call can cost a fraction of a penny and a
         * thousand of them have to add up to what was actually spent. Refused
         * rather than ignored when it is not a whole number: a silently dropped
         * amount is a period that bills less than it should and says nothing.
         */
        // `Number([])` is 0, which passed as an amount of nothing.
        const amount = asWholeNumberOrNothing(
          row.amountMicros,
          `${field}.amountMicros`,
        );
        if (amount !== null) {
          if (amount < 0) {
            return c.json(
              {
                error: `reading ${i + 1}: an amount is a whole number of millionths, and not negative`,
              },
              400,
            );
          }
        }

        rows.push({
          organizationId: orgId,
          profileId,
          meterId,
          quantity,
          amountMicros: amount,
          at,
          reference,
        });
      }

      /*
       * One statement, and the repeats drop out.
       *
       * `UNIQUE (organization_id, reference, meter_id)` means a batch resent
       * whole inserts nothing the second time. The answer says what is on record
       * for that reference either way — a caller that gets a 409 on a retry has
       * no way to tell "already done" from "never worked".
       */
      await db.insert(readings).values(rows).onConflictDoNothing();

      const recorded = await db
        .select({
          meterId: readings.meterId,
          quantity: readings.quantity,
          at: readings.at,
        })
        .from(readings)
        .where(
          and(
            eq(readings.organizationId, orgId),
            eq(readings.profileId, profileId),
            eq(readings.reference, reference),
          ),
        );

      const codeById = new Map([...byCode].map(([code, id]) => [id, code]));
      return c.json({
        reference,
        recorded: recorded.map((row) => ({
          meter: codeById.get(row.meterId) ?? null,
          quantity: row.quantity,
          at: row.at,
        })),
      });
    },
  );

  /**
   * What has been recorded, newest first, for one subscription.
   *
   * Paged, because a meter posted hourly is seven hundred rows a month and a
   * business looking at this is answering "did anything arrive" rather than
   * reading every row.
   */
  ctx.app.get(
    "/api/subscriptions/:id/readings",
    requireSession(),
    requirePermission({ subscriptions: ["read"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const profileId = c.req.param("id") ?? "";
      const page = Math.max(1, Number(c.req.query("page") ?? 1) || 1);
      const perPage = Math.min(
        100,
        Math.max(1, Number(c.req.query("perPage") ?? 25) || 25),
      );

      /*
       * Days, where the business is.
       *
       * `from` and `to` are days somebody picked, and a reading's stamp is an
       * instant. They were compared as midnight UTC and 23:59:59.999 UTC, so a
       * business in New York asking for the 12th saw the evening of the 11th and
       * lost its own evening of the 12th; and the stray millisecond before
       * midnight was dropped by the `lt` besides. Each day now opens at its own
       * midnight in the organization's zone and runs to the next one — no zone
       * set means UTC — and a day that cannot be read is a 400, not a 500.
       */
      const from = c.req.query("from");
      const to = c.req.query("to");
      const zone = from || to ? await timezoneFor(orgId) : null;
      const where = and(
        eq(readings.organizationId, orgId),
        eq(readings.profileId, profileId),
        ...(from ? [gte(readings.at, dayBegins(demandDay(from), zone))] : []),
        ...(to ? [lt(readings.at, dayBegins(dayAfter(to), zone))] : []),
      );

      const rows = await db
        .select({
          id: readings.id,
          quantity: readings.quantity,
          at: readings.at,
          reference: readings.reference,
          meterId: readings.meterId,
          label: meters.label,
          unit: meters.unit,
        })
        .from(readings)
        .innerJoin(meters, eq(meters.id, readings.meterId))
        .where(where)
        // A batch of readings sent at once shares its stamp; the id orders
        // them, so a page turn neither repeats one nor drops another.
        .orderBy(desc(readings.at), desc(readings.id))
        .limit(perPage)
        .offset((page - 1) * perPage);

      const counted = await db
        .select({ id: readings.id })
        .from(readings)
        .where(where);

      return c.json({ readings: rows, total: counted.length });
    },
  );
}

/** The moment a day (as its midnight UTC) begins, where the business is. */
function dayBegins(day: Date, zone: string | null): Date {
  return momentAt(
    {
      year: day.getUTCFullYear(),
      month: day.getUTCMonth() + 1,
      day: day.getUTCDate(),
      hours: 0,
      minutes: 0,
    },
    zone,
  );
}
