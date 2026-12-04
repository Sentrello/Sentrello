import {
  activeOrganizationId,
  requirePermission,
  requireSession,
} from "@sentrello/auth/hono";
import { and, db, eq, inArray, isNotNull, lt, or, sql } from "@sentrello/db";
import { asFlag } from "@sentrello/db/request-values";
import { record } from "@sentrello/db/security-events";
import { asText } from "@sentrello/db/text-columns";
import type { ModuleContext, RouteContext } from "@sentrello/module-sdk";
import type { ModuleOnly } from "./helpers";
import { registerLinksRetention } from "./retention";
import { clicks, customers, settings, visitorSalts } from "./schema";
import { forget, windowOf } from "./visitors";

/**
 * What is kept about a visitor, and for how long.
 *
 * A retention period that nothing enforces is a promise in a settings screen,
 * so two things have to happen on a schedule: the addresses older than the
 * window the business chose are cleared, and the salt rows whose window has
 * passed are deleted.
 *
 * **The first is the platform's now** — `CLICK_LOG` in `retention.ts`, where
 * the same window is the `emptyAfterDays` half of a policy. What used to be
 * here read every settings row and issued one unbounded `update` per business,
 * which on a two-year-old instance is a row lock on a click log held for the
 * length of the transaction, and which silently did nothing at all for a
 * business that had never opened this screen.
 *
 * The second stays, and is the important one. While a salt exists, its
 * window's hashes are comparable with a hash you could compute yourself if you
 * had somebody's address; once it is gone they are numbers with nothing behind
 * them. That is what makes "we do not keep anything that identifies a visitor"
 * true after the window rather than merely intended. It is not a retention
 * policy because a salt row has no organisation of its own to be swept per —
 * the business is half of its key — and because nothing about it is a log.
 */
export function registerPrivacy(ctx: ModuleContext, moduleOnly: ModuleOnly) {
  registerLinksRetention(ctx);

  ctx.registerJob({
    name: "links-salts",
    cron: "40 3 * * *",
    /**
     * No entitlement check, deliberately.
     *
     * Until 2026-09-12 this checked the Pro tier the module then rode with,
     * which meant a links-only licence never dropped a stale salt. It does not
     * check the module either: deleting what the business promised not to keep
     * is an obligation, not a paid feature, and it holds on a lapsed licence
     * exactly as on a live one — the same reasoning that keeps the shop's
     * basket sweep and the newsletter's vacuum unconditional, and the same
     * reasoning the platform's own retention job is written on.
     */
    handler: async () => sweep(),
  });

  ctx.app.get(
    "/api/links/settings",
    requireSession(),
    requirePermission({ links: ["read"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const [row] = await db
        .select()
        .from(settings)
        .where(eq(settings.organizationId, orgId))
        .limit(1);

      const [kept] = await db
        .select({ count: sql<number>`count(*)::int` })
        .from(clicks)
        .where(
          and(eq(clicks.organizationId, orgId), isNotNull(clicks.visitorIp)),
        );

      return c.json({
        visitorWindowDays: row?.visitorWindowDays ?? 30,
        storeAddresses: row?.storeAddresses ?? false,
        addressRetentionDays: row?.addressRetentionDays ?? 30,
        // Whether a key exists, never the key.
        hasTrackingKey: Boolean(row?.trackingKey),
        // What the setting is actually holding right now, so the sentence on
        // the screen is a fact rather than a policy.
        addressesHeld: kept?.count ?? 0,
      });
    },
  );

  ctx.app.put(
    "/api/links/settings",
    requireSession(),
    requirePermission({ links: ["update"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const body = (await c.req.json().catch(() => ({}))) as Record<
        string,
        unknown
      >;

      const windowDays = whole(body.visitorWindowDays, 1, 365);
      if (windowDays === "bad") {
        return c.json({ error: "between 1 and 365 days" }, 400);
      }
      const retentionDays = whole(body.addressRetentionDays, 1, 365);
      if (retentionDays === "bad") {
        return c.json({ error: "between 1 and 365 days" }, 400);
      }

      const storeAddresses = asFlag(
        body.storeAddresses,
        "storeAddresses",
        false,
      );

      const values = {
        organizationId: orgId,
        ...(windowDays === null ? {} : { visitorWindowDays: windowDays }),
        ...(retentionDays === null
          ? {}
          : { addressRetentionDays: retentionDays }),
        ...(body.storeAddresses === undefined ? {} : { storeAddresses }),
        updatedAt: new Date(),
      };

      await db.insert(settings).values(values).onConflictDoUpdate({
        target: settings.organizationId,
        // The tracking key lives on this row and is not this screen's to
        // change; writing the whole row would revoke it every time somebody
        // adjusted a slider.
        set: values,
      });

      forget(orgId);

      /**
       * Turning it off clears what was already kept, at once.
       *
       * Waiting for the nightly job would mean a business that has just
       * decided not to hold addresses still holding a month of them, which is
       * not what the switch appears to say.
       */
      if (!asFlag(body.storeAddresses, "storeAddresses", true)) {
        await db
          .update(clicks)
          .set({ visitorIp: null })
          .where(eq(clicks.organizationId, orgId));
      }

      await record({
        organizationId: orgId,
        actor: c.get("session").user,
        action: "links.privacy.changed",
        detail: {
          storeAddresses,
          visitorWindowDays: windowDays,
          addressRetentionDays: retentionDays,
        },
      });

      return c.json({ ok: true });
    },
  );

  /**
   * The leads that are this person, by the two things we could know them by.
   *
   * Email, because that is what `/track/lead` is given and what a subject
   * access request arrives with; and the CRM contact id, because a business
   * that has already matched them has done the harder half of the job. An
   * empty subject matches nothing rather than everything — the one mistake
   * here that would hand somebody else's records over.
   */
  async function matchingCustomers(
    orgId: string,
    subject: { email?: string; id?: string },
  ) {
    const email = subject.email?.trim().toLowerCase();
    const contactId = subject.id?.trim();
    if (!email && !contactId) return [];

    const whose = email
      ? contactId
        ? or(
            sql`lower(${customers.email}) = ${email}`,
            eq(customers.contactId, contactId),
          )
        : sql`lower(${customers.email}) = ${email}`
      : eq(customers.contactId, String(contactId));

    return db
      .select()
      .from(customers)
      .where(and(eq(customers.organizationId, orgId), whose));
  }

  /**
   * The same erasure, offered to the platform rather than only to this
   * module's own screen.
   *
   * A person asking a business what it holds does not know the Links module
   * from the CRM. This module is unusual in that what it holds is not a name or
   * an address book entry but a record of *visits* — an IP address, and a hash
   * that ties one visitor's clicks together within a window. That is still
   * personal data in the UK and the EU, and the module's own settings screen
   * says so.
   *
   * **A click** cannot be matched to a person by anything except the address
   * itself, and handing somebody a list of "visits from this IP" would as
   * often be their household, their office or their phone network as it
   * would be them. Saying that plainly is a better answer than a file that
   * implies more certainty than the data has. So clicks are erased by
   * address and never exported.
   *
   * **A lead is different, and this module claimed for months that it was
   * not.** `/track/lead` writes a name and an email into `links.customers`,
   * which is as identifying as anything in the CRM — and this handler
   * exported nothing at all and erased only by IP, while telling the person
   * asking that these records "can only be found by IP address". That was
   * true when it was written and stopped being true when conversion
   * tracking arrived. A subject access request against a live instance
   * would have been answered wrongly. Found 2026-09-27.
   *
   * So a lead is matched the way every other module matches one — by email,
   * or by the CRM contact it is tied to — exported in full, and erased by
   * clearing the name and the email while the row itself stays. The row is
   * the business's own record that a campaign produced a customer, and the
   * attribution survives without the person.
   */
  ctx.registerPersonalData({
    id: "links",
    label: "Link clicks",
    retention:
      "Addresses are kept for the period set on this screen and cleared automatically after it, and the clicks themselves stay as counts with nothing identifying on them once the window ends. Where a sale or a sign-up was reported back to us, the name and email that came with it are kept for as long as the business keeps the record of where that customer came from.",

    export: async (orgId, subject) => {
      const rows = await matchingCustomers(orgId, subject);
      return rows.map((row) => ({
        kind: "Where this customer came from",
        reference: row.externalId,
        data: {
          name: row.name,
          email: row.email,
          arrivedFromLink: row.linkId,
          firstSeen: row.createdAt,
        },
      }));
    },

    erase: async (orgId, subject) => {
      const removed: string[] = [];
      const kept: { what: string; why: string }[] = [];

      /*
       * The lead first, because it is the half that is actually about a
       * person. The row stays and the person comes off it: it is the
       * business's own record that a campaign produced a customer, and the
       * attribution is still true once the name is gone.
       */
      const leads = await matchingCustomers(orgId, subject);
      if (leads.length > 0) {
        await db
          .update(customers)
          .set({ name: null, email: null })
          .where(
            and(
              eq(customers.organizationId, orgId),
              inArray(
                customers.id,
                leads.map((l) => l.id),
              ),
            ),
          );
        removed.push(
          `the name and email on ${leads.length} ${leads.length === 1 ? "record" : "records"} of where a customer came from`,
        );
        kept.push({
          what: "That a customer arrived from a particular link",
          why: "it is the business's own record of which campaign worked, and with the name and email gone it no longer says who",
        });
      }

      const address = subject.address?.trim();
      if (!address) {
        kept.push({
          what: "Link clicks",
          why: "these are records of visits and can only be found by IP address; give one to erase them",
        });
        return { removed, kept };
      }
      const cleared = await db
        .update(clicks)
        .set({ visitorIp: null })
        .where(
          and(eq(clicks.organizationId, orgId), eq(clicks.visitorIp, address)),
        )
        .returning({ id: clicks.id });

      if (cleared.length) {
        removed.push(`the address on ${cleared.length} clicks`);
      }

      return {
        removed,
        kept: [
          ...kept,
          {
            what: "The clicks themselves, as counts",
            why: "they are the business's own traffic figures; deleting them would rewrite last month's report, and nothing on them identifies anybody once the current window ends",
          },
        ],
      };
    },
  });

  /**
   * One person, forgotten.
   *
   * A business asked to erase somebody has to be able to do it without a
   * database console. Given an address, this clears every stored copy of it
   * and — because a hash is only reversible while its salt exists and somebody
   * has the address — says plainly which windows are still linkable.
   */
  ctx.app.post(
    "/api/links/forget",
    requireSession(),
    requirePermission({ links: ["delete"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const body = (await c.req.json().catch(() => ({}))) as Record<
        string,
        unknown
      >;
      const address = asText(body.address, "address").trim();
      if (!address) return c.json({ error: "which address" }, 400);

      const cleared = await db
        .update(clicks)
        .set({ visitorIp: null })
        .where(
          and(eq(clicks.organizationId, orgId), eq(clicks.visitorIp, address)),
        )
        .returning({ id: clicks.id });

      await record({
        organizationId: orgId,
        actor: c.get("session").user,
        action: "links.forgotten",
        detail: { clicks: cleared.length },
      });

      return c.json({
        cleared: cleared.length,
        /**
         * Said rather than implied.
         *
         * The clicks remain as rows — they are the business's own count of its
         * own traffic, and deleting them would rewrite last month's report.
         * What is gone is anything that ties them to a person, once the
         * current window's salt has rotated.
         */
        note: "The clicks are still counted; nothing left on them identifies anybody once the current window ends.",
      });
    },
  );
}

export interface Sweep {
  saltsDeleted: number;
}

/**
 * The salt for any window that has finished.
 *
 * The current one is kept — deleting it would make today's visitors
 * unrecognisable from this afternoon's. Everything before it goes, and with it
 * the only thing that made those hashes mean anything.
 *
 * Per business, because each chose its own window length.
 */
export async function sweep(): Promise<Sweep> {
  const rows = await db.select().from(settings);
  let saltsDeleted = 0;

  for (const row of rows) {
    const current = windowOf(new Date(), row.visitorWindowDays);
    const stale = await db
      .delete(visitorSalts)
      .where(
        and(
          sql`${visitorSalts.window} like ${`${row.organizationId}:%`}`,
          sql`split_part(${visitorSalts.window}, ':', 2)::bigint < ${Number(current)}`,
        ),
      )
      .returning({ window: visitorSalts.window });
    saltsDeleted += stale.length;
  }

  return { saltsDeleted };
}

/** A whole number in range, or nothing, or something that is neither. */
function whole(
  value: unknown,
  min: number,
  max: number,
): number | null | "bad" {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "number" || !Number.isInteger(value)) return "bad";
  if (value < min || value > max) return "bad";
  return value;
}
