import { createHash } from "node:crypto";
import {
  and,
  db,
  eq,
  inArray,
  isNotNull,
  isNull,
  lte,
  or,
  schema,
  sql,
} from "@sentrello/db";
import { dayIn, dayOf } from "@sentrello/db/day";
import { partsIn, timezoneFor } from "@sentrello/db/timezone";
import { emailAdapter, mailConfigured } from "@sentrello/email";
import type { ModuleContext } from "@sentrello/module-sdk";
import { documents } from "./schema";

/**
 * Telling somebody before the certificate lapses.
 *
 * The module has held an expiry date since it was written, the screen has
 * drawn it in red, and the published line says it "starts shouting a month
 * before it expires". It did not shout. It registered no notification of any
 * kind, so the warning reached exactly the people who opened the app and
 * scrolled to the right folder — which is nobody, because the whole point of
 * the feature is the certificate you have forgotten about.
 *
 * A digest a week, per business, covering everything inside the window and
 * everything already past it. A week rather than a day because thirty daily
 * emails about the same certificate is how somebody learns to filter mail
 * from their own software, and then misses the one that mattered.
 */

/** How far ahead to warn, matching what the screen calls "expiring". */
const WINDOW_DAYS = 30;

/** How long before the same document is worth mentioning again. */
const QUIET_DAYS = 7;

const DAY = 86_400_000;

/**
 * The hour a business starts being told, where the business is.
 *
 * Seven in the morning, which is what the schedule has always claimed and what
 * it did only in Greenwich. See the gate in the loop below for why the sweep is
 * hourly and this is a floor rather than an exact hour.
 */
const NOTICE_FROM_HOUR = 7;

export function registerExpiryNotices(ctx: ModuleContext) {
  ctx.registerJob({
    name: "documents-expiry-notices",
    // Early, and once a day. Whether a given document is due to be mentioned
    // is decided from when it was last mentioned rather than from the
    // calendar, so an instance that was off over the weekend still sends one
    // digest rather than three.
    // Hourly, and the run decides for itself whether morning has come where each
    // business is — see `NOTICE_FROM_HOUR`. Twenty past the hour so the one long
    // sweep of the night is not sharing the box with it.
    cron: "20 * * * *",
    handler: async () => {
      if (!ctx.entitled({ module: "documents" })) {
        return { skipped: "not entitled" };
      }
      return sendExpiryNotices();
    },
  });
}

export interface NoticeRun {
  businesses: number;
  documents: number;
  skipped?: string;
}

export async function sendExpiryNotices(
  now: Date = new Date(),
): Promise<NoticeRun> {
  if (!mailConfigured()) {
    /*
     * Nothing to send it with. Said once here rather than swallowed: an
     * instance that cannot send mail has a feature that cannot work, and the
     * job log is where somebody looking for the missing email will end up.
     */
    return { businesses: 0, documents: 0, skipped: "no email provider" };
  }

  // A day wider than the window, because the window is counted in each
  // business's own days and is narrowed to exactly that below.
  const horizon = new Date(now.getTime() + (WINDOW_DAYS + 1) * DAY);
  const quietUntil = new Date(now.getTime() - QUIET_DAYS * DAY);

  const due = await db
    .select()
    .from(documents)
    .where(
      and(
        isNotNull(documents.expiresOn),
        isNull(documents.deletedAt),
        lte(documents.expiresOn, horizon),
        or(
          isNull(documents.expiryNotifiedAt),
          lte(documents.expiryNotifiedAt, quietUntil),
        ),
      ),
    )
    .orderBy(documents.expiresOn);

  if (due.length === 0) return { businesses: 0, documents: 0 };

  const byOrg = new Map<string, typeof due>();
  for (const row of due) {
    byOrg.set(row.organizationId, [
      ...(byOrg.get(row.organizationId) ?? []),
      row,
    ]);
  }

  let businesses = 0;
  let told = 0;

  for (const [organizationId, everyRow] of byOrg) {
    const zone = await timezoneFor(organizationId);
    const today = dayIn(now, zone);
    const lastDay = today.getTime() + WINDOW_DAYS * DAY;
    const candidates = everyRow.filter(
      (r) => dayOf(r.expiresOn as Date).getTime() <= lastDay,
    );
    if (candidates.length === 0) continue;

    /*
     * Early in the morning where the business is.
     *
     * The schedule said `20 7 * * *` and the comment beside it said "early" —
     * twenty past seven **UTC**, which is twenty past one in the morning in
     * Denver. A digest a business is meant to act on arrived in the night and was
     * at the bottom of an inbox by the time anybody read it, which is how a
     * message about an insurance certificate about to lapse gets missed.
     *
     * So the sweep is hourly and this is the gate. A floor rather than an exact
     * hour, and nothing is marked told on the way past: whether a document is due
     * to be mentioned is decided from when it was last mentioned, so the first
     * hour at or after seven sends one digest and every later hour finds nothing
     * due — and an hour the process spent restarting is caught up at eight rather
     * than skipped for the day.
     */
    if (partsIn(now, zone).hours < NOTICE_FROM_HOUR) continue;

    /*
     * Claimed before anything is sent, not marked after.
     *
     * Marked after, a crash between the send and the mark sent the same digest
     * again on the next run, and two runs that overlapped both read the rows
     * as due and both sent it. The claim is a conditional update: a row
     * another run has already stamped is no longer due, so it is not returned
     * here and not in this digest.
     */
    const rows = await claim(candidates, now, quietUntil);
    if (rows.length === 0) continue;
    const to = await whoToTell(organizationId, rows);
    if (to.length === 0) {
      /*
       * Nobody with an address. Left claimed, as told, or every run re-reads
       * the same rows for ever and the log fills with a problem that is not
       * about documents.
       */
      continue;
    }

    /*
     * Expired means the day has gone, not that midnight has.
     *
     * `expiresOn` is a day somebody typed, held as midnight UTC, so
     * `expiresOn < now` called a certificate valid *through today* expired from
     * one second past midnight — and from the evening before on any host west of
     * Greenwich. This mail is what a business acts on: an insurance certificate
     * reported as expired while it is still good is a phone call to a broker and
     * a reason to stop reading the next one.
     */
    const hasGone = (r: { expiresOn: unknown }) =>
      dayOf(r.expiresOn as Date).getTime() < today.getTime();
    const lapsed = rows.filter(hasGone);
    const soon = rows.filter((r) => !hasGone(r));

    const lines = [
      ...(lapsed.length
        ? [
            `${lapsed.length === 1 ? "One document has" : `${lapsed.length} documents have`} expired:`,
            ...lapsed.map(
              (r) => `  - ${r.name} — expired ${onlyTheDay(r.expiresOn)}`,
            ),
            "",
          ]
        : []),
      ...(soon.length
        ? [
            `${soon.length === 1 ? "One document expires" : `${soon.length} documents expire`} within ${WINDOW_DAYS} days:`,
            ...soon.map(
              (r) => `  - ${r.name} — expires ${onlyTheDay(r.expiresOn)}`,
            ),
          ]
        : []),
    ];

    const subject =
      lapsed.length > 0
        ? `${lapsed.length} document${lapsed.length === 1 ? " has" : "s have"} expired`
        : `${soon.length} document${soon.length === 1 ? "" : "s"} expiring soon`;

    /*
     * One message per person. A single message to everybody put every
     * administrator's address in front of all the others. Each is sent on its
     * own so one bad address does not cost the rest theirs.
     */
    const mail = emailAdapter();
    const html = `<pre style="font: 14px/1.5 ui-monospace, monospace">${plainTextOf(lines.join("\n"))}</pre>`;
    /*
     * The key is the claim: these rows, as they stood before this run stamped
     * them. A claim released after a failure and taken again by the next run
     * is the same claim, so a message the provider took before the failure is
     * recognised and not delivered twice.
     *
     * Known limit: only an API provider honours the key. An SMTP server has
     * none, and a crash after the claim and before the send leaves these rows
     * told for a week without the digest having gone.
     */
    const claimed = createHash("sha256")
      .update(
        rows
          .map((r) => `${r.id}:${r.expiryNotifiedAt?.toISOString() ?? ""}`)
          .sort()
          .join(","),
      )
      .digest("hex");
    let delivered = 0;
    for (const address of to) {
      try {
        await mail.send({
          to: address,
          subject,
          html,
          idempotencyKey: `documents-expiry/${claimed}/${address}`,
        });
        delivered += 1;
      } catch (err) {
        console.error(
          `[documents] could not send the expiry digest: ${(err as Error).message}`,
        );
      }
    }
    /*
     * Kept once anybody has it. Nobody at all is released, so the next run
     * tries again rather than treating a bounce as delivery; one failed
     * address is not a reason to send everybody else a second copy.
     */
    if (delivered > 0) {
      told += rows.length;
      businesses += 1;
    } else {
      await release(rows, now);
    }
  }

  return { businesses, documents: told };
}

/**
 * Who hears about it.
 *
 * Whoever uploaded the documents in question, and the business's owners and
 * administrators — because the person who filed the certificate two years ago
 * may well have left, and an expired insurance certificate is not a private
 * matter between them and the folder.
 */
async function whoToTell(
  organizationId: string,
  rows: { uploadedBy: string | null }[],
): Promise<string[]> {
  const uploaders = [
    ...new Set(rows.map((r) => r.uploadedBy).filter(Boolean)),
  ] as string[];

  const people = await db
    .select({ email: schema.user.email, id: schema.user.id })
    .from(schema.member)
    .innerJoin(schema.user, eq(schema.user.id, schema.member.userId))
    .where(
      and(
        eq(schema.member.organizationId, organizationId),
        // Somebody suspended cannot sign in to act on it.
        isNull(schema.member.disabledAt),
        or(
          // Comma separated once somebody is in a group, so an administrator
          // in Sales read as "admin,sales" and heard nothing. And `admins` is
          // the policy the seeded Admins group grants, which is how most
          // administrators after the first one hold it.
          // A renamed admins policy is not recognised; asking each
          // member's permissions for documents:update would be.
          sql`string_to_array(${schema.member.role}, ',') && array['owner', 'admin', 'admins']`,
          uploaders.length
            ? inArray(schema.member.userId, uploaders)
            : sql`false`,
        ),
      ),
    );

  return [...new Set(people.map((p) => p.email).filter(Boolean))];
}

type Due = typeof documents.$inferSelect;

/**
 * Stamp the rows still due as told by this run, and return the ones it got.
 *
 * Each row is returned as it was read, with the stamp it had before, so a
 * release can put that stamp back.
 */
async function claim(rows: Due[], at: Date, quietUntil: Date): Promise<Due[]> {
  if (rows.length === 0) return [];
  const got = await db
    .update(documents)
    .set({ expiryNotifiedAt: at })
    .where(
      and(
        inArray(
          documents.id,
          rows.map((r) => r.id),
        ),
        or(
          isNull(documents.expiryNotifiedAt),
          lte(documents.expiryNotifiedAt, quietUntil),
        ),
      ),
    )
    .returning({ id: documents.id });
  const ids = new Set(got.map((r) => r.id));
  return rows.filter((r) => ids.has(r.id));
}

/**
 * Give a claim back, so the next run sends what this one could not.
 *
 * Only where the stamp is still this run's: one a later run has taken since is
 * that run's to keep.
 */
async function release(rows: Due[], at: Date): Promise<void> {
  for (const row of rows) {
    await db
      .update(documents)
      .set({ expiryNotifiedAt: row.expiryNotifiedAt })
      .where(and(eq(documents.id, row.id), eq(documents.expiryNotifiedAt, at)));
  }
}

/** The day, not the instant: paperwork expires on a date, not at a time. */
function onlyTheDay(when: Date | null): string {
  return when ? when.toISOString().slice(0, 10) : "an unknown date";
}

/** A document is named by whoever uploaded it, so it goes in as text. */
function plainTextOf(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}
