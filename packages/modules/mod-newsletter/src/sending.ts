import {
  and,
  asc,
  db,
  eq,
  inArray,
  isNull,
  lt,
  lte,
  or,
  sql,
} from "@sentrello/db";
import { tellTheOffice } from "./notices";
import { fillSubject, plainTextOf, track, wrap } from "./render";
import {
  campaignLists,
  campaignMessages,
  campaigns,
  lists,
  newsletterSettings,
  segments,
  subscribers,
  subscriptions,
  templates,
} from "./schema";
import type { SegmentGroup } from "./segments";
import { audienceIds, segmentCondition } from "./segments";
import { bulkMail } from "./smtp";

/**
 * Sending a campaign, a batch at a time.
 *
 * The two things that must hold, and the reasons they must:
 *
 * **Nobody is written to twice.** A job that crashes halfway through eleven
 * thousand emails and restarts from the top has mailed five thousand people
 * twice, and there is no apology for that which works. So the recipients are
 * written down first, as rows, and a row moves from pending to sent exactly
 * once — the row is the record, not a counter.
 *
 * **The instance stays up.** These run on a small self-hosted machine that is
 * also serving the business's own screens. A batch is a hundred by default and
 * the job returns between batches, so the queue can do something else and a
 * campaign never becomes an outage.
 */

export type Settings = typeof newsletterSettings.$inferSelect;

export async function settingsFor(organizationId: string): Promise<Settings> {
  const [existing] = await db
    .select()
    .from(newsletterSettings)
    .where(eq(newsletterSettings.organizationId, organizationId))
    .limit(1);
  if (existing) return existing;

  const [created] = await db
    .insert(newsletterSettings)
    .values({ organizationId })
    .onConflictDoNothing()
    .returning();
  if (created) return created;

  const [raced] = await db
    .select()
    .from(newsletterSettings)
    .where(eq(newsletterSettings.organizationId, organizationId))
    .limit(1);
  if (!raced) throw new Error("could not resolve newsletter settings");
  return raced;
}

/**
 * Who a campaign is actually going to.
 *
 * A person on three of the campaign's lists is one recipient, not three — the
 * unique index does the deduplication, and this is why it exists.
 *
 * Blocklisted people are left out everywhere, and only the confirmed are
 * written to on either kind of list. A single opt-in list confirms a newcomer
 * at once; its unconfirmed are people coming back after a stop, who wait for
 * their inbox to answer, and the unsubscribed are never written to.
 *
 * The selection itself lives in `audienceIds`, shared with the segment
 * preview so the count a screen shows is the count a send produces. A
 * campaign with a segment narrows to the people it matches — and if the
 * segment row has somehow gone, the campaign reaches nobody rather than
 * everybody, because a filter failing open is a send to the whole list.
 */
export async function recipientsFor(
  organizationId: string,
  campaignId: string,
): Promise<string[]> {
  const chosen = await listsOf(campaignId);
  if (chosen.length === 0) return [];

  const [campaign] = await db
    .select({ segmentId: campaigns.segmentId })
    .from(campaigns)
    .where(
      and(
        eq(campaigns.id, campaignId),
        eq(campaigns.organizationId, organizationId),
      ),
    )
    .limit(1);
  if (!campaign) return [];

  let narrow: ReturnType<typeof segmentCondition> | undefined;
  if (campaign.segmentId) {
    const [segment] = await db
      .select({ definition: segments.definition })
      .from(segments)
      .where(
        and(
          eq(segments.id, campaign.segmentId),
          eq(segments.organizationId, organizationId),
        ),
      )
      .limit(1);
    if (!segment) return [];
    narrow = segmentCondition(segment.definition as unknown as SegmentGroup);
  }

  return audienceIds(organizationId, chosen, narrow);
}

/**
 * The lists a campaign goes to that are still in use.
 *
 * An archived list is hidden from campaigns, and one archived after a campaign
 * was set up to it went on being sent to all the same.
 */
async function listsOf(campaignId: string) {
  return db
    .select({ listId: campaignLists.listId, optin: lists.optin })
    .from(campaignLists)
    .innerJoin(lists, eq(lists.id, campaignLists.listId))
    .where(
      and(eq(campaignLists.campaignId, campaignId), eq(lists.archived, false)),
    );
}

/**
 * Writes down who is to be written to, then starts.
 *
 * The list is fixed at this moment on purpose. Somebody who subscribes while a
 * campaign is going out is not part of that campaign — a send whose recipients
 * change under it can never finish, and can never be counted.
 */
export async function startCampaign(
  organizationId: string,
  campaignId: string,
): Promise<{ toSend: number } | { error: string }> {
  const [campaign] = await db
    .select()
    .from(campaigns)
    .where(
      and(
        eq(campaigns.id, campaignId),
        eq(campaigns.organizationId, organizationId),
      ),
    )
    .limit(1);
  if (!campaign) return { error: "not found" };
  if (campaign.status === "running")
    return { error: "it is already going out" };
  if (campaign.status === "finished") {
    return { error: "that campaign has already been sent" };
  }
  if (campaign.status === "cancelled") {
    return { error: "that campaign was cancelled" };
  }
  if (!campaign.subject.trim() || !campaign.bodyHtml.trim()) {
    return { error: "a campaign needs a subject and something to say" };
  }
  /**
   * Asked of the server this campaign would go out through, not of the
   * platform alone: a business sending through its own server here has no
   * platform mail to have configured, and used to be refused by a check that
   * could not see the server it had connected.
   *
   * Better here than eleven thousand rows later.
   */
  const settings = await settingsFor(organizationId);
  if (
    !(await bulkMail(
      organizationId,
      campaign.fromEmail ?? settings.fromEmail ?? null,
    ))
  ) {
    return { error: "this instance has no email provider configured" };
  }

  const recipients = await recipientsFor(organizationId, campaignId);
  if (recipients.length === 0) {
    return { error: "nobody on those lists would receive it" };
  }

  /*
   * One start, however many arrive together.
   *
   * Everything above is a read, and ten presses of Send all passed it. So the
   * move to running is the claim — conditional on the state this call read and
   * checked — and the queue is built in the same transaction. A second caller
   * waits on the row the first one updated, then finds it no longer in that
   * state and is refused. Building the queue inside it also means nothing sees
   * a running campaign with no messages yet, which the send job would close as
   * finished.
   */
  const total = await db.transaction(async (tx) => {
    const [claimed] = await tx
      .update(campaigns)
      .set({
        status: "running",
        startedAt: campaign.startedAt ?? new Date(),
        pausedReason: null,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(campaigns.id, campaignId),
          eq(campaigns.organizationId, organizationId),
          eq(campaigns.status, campaign.status),
        ),
      )
      .returning({ id: campaigns.id });
    if (!claimed) return null;

    /**
     * Resuming keeps what has already gone.
     *
     * `onConflictDoNothing` on the (campaign, subscriber) index is what makes
     * this safe to call again on a campaign that was paused: the rows that
     * exist are left exactly as they are, sent ones included.
     */
    // In slices: three parameters a row, and postgres.js refuses a query past
    // 65,534 of them, so one insert stopped at about 21,800 recipients.
    for (let at = 0; at < recipients.length; at += 5_000) {
      await tx
        .insert(campaignMessages)
        .values(
          recipients.slice(at, at + 5_000).map((subscriberId) => ({
            organizationId,
            campaignId,
            subscriberId,
          })),
        )
        .onConflictDoNothing();
    }

    /**
     * Resuming a campaign the sender stopped puts its failures back in the
     * queue.
     *
     * Those messages were never delivered — the send threw — so trying them
     * again is not a second copy, it is the first one. And somebody who paused
     * to fix a mail server and pressed send again means "try them", not "carry
     * on past them". Without this the resumed campaign also starts life over
     * the error threshold and stops at the very next failure, having fixed
     * nothing.
     *
     * Addresses that are genuinely dead fail again and stop it again, which is
     * the right answer and is visible on the screen either way.
     */
    if (campaign.status === "paused") {
      await tx
        .update(campaignMessages)
        .set({ status: "pending", error: null })
        .where(
          and(
            eq(campaignMessages.campaignId, campaignId),
            eq(campaignMessages.status, "failed"),
          ),
        );
    }

    const [counted] = await tx
      .select({ total: sql<number>`count(*)::int` })
      .from(campaignMessages)
      .where(eq(campaignMessages.campaignId, campaignId));
    const n = counted?.total ?? recipients.length;
    await tx
      .update(campaigns)
      .set({ toSend: n })
      .where(eq(campaigns.id, campaignId));
    return n;
  });
  if (total === null) return { error: "it is already going out" };

  return { toSend: total };
}

/**
 * One pass: takes a batch of pending messages and sends them.
 *
 * Claimed with `for update skip locked` so two workers — or two passes that
 * overlap because one ran long — cannot take the same rows. Without it the
 * duplicate this whole design exists to prevent arrives by another door.
 */
export async function sendBatch(args: {
  organizationId: string;
  campaignId: string;
  baseUrl: string;
  businessName: string;
}): Promise<{
  sent: number;
  failed: number;
  done: boolean;
  /** Set when the sender stopped itself, in the words the screen shows. */
  paused?: string;
}> {
  const settings = await settingsFor(args.organizationId);

  const [campaign] = await db
    .select()
    .from(campaigns)
    .where(eq(campaigns.id, args.campaignId))
    .limit(1);
  if (!campaign || campaign.status !== "running") {
    return { sent: 0, failed: 0, done: true };
  }

  const [template] = campaign.templateId
    ? await db
        .select()
        .from(templates)
        .where(eq(templates.id, campaign.templateId))
        .limit(1)
    : [undefined];

  /*
   * Rows a dead pass left in its hands go back in the queue.
   *
   * A claim moves rows to `sending`, and a pass that dies mid-batch — a
   * deploy, a crash, the OOM killer — leaves them there. Nothing else moves
   * them, so those people never got the campaign, and because `sending` counts
   * as in flight the campaign never finished.
   *
   * Stale means older than any live batch could be. A batch is paced at
   * `messageRate` a second over `batchSize` rows, so it takes up to
   * batchSize / messageRate seconds; twice that, and never under thirty
   * minutes, leaves room for a slow mail server without reaching a pass that
   * is still working. A rate of nothing is unpaced, so thirty minutes. A null
   * claim is a row stranded before claims were stamped.
   */
  const paceSeconds =
    settings.messageRate > 0
      ? (2 * settings.batchSize) / settings.messageRate
      : 0;
  const staleAfterMs = Math.max(30 * 60, paceSeconds) * 1000;
  await db
    .update(campaignMessages)
    .set({ status: "pending", claimedAt: null })
    .where(
      and(
        eq(campaignMessages.organizationId, args.organizationId),
        eq(campaignMessages.campaignId, args.campaignId),
        eq(campaignMessages.status, "sending"),
        or(
          isNull(campaignMessages.claimedAt),
          lt(campaignMessages.claimedAt, new Date(Date.now() - staleAfterMs)),
        ),
      ),
    );

  const claimed = await db.execute<{
    id: string;
    subscriber_id: string;
    claim: string;
  }>(
    sql`
      update ${campaignMessages}
      -- In UTC, as Drizzle reads and writes this zoneless column; a bare
      -- now() is in the session's zone, and a server set to New York would
      -- stamp every claim five hours old or five hours new.
      set status = 'sending', claimed_at = (now() at time zone 'utc')
      where id in (
        select id from ${campaignMessages}
        where organization_id = ${args.organizationId}
          and campaign_id = ${args.campaignId} and status = 'pending'
        order by id
        limit ${settings.batchSize}
        for update skip locked
      )
      -- As text, to the microsecond: the stamp is this pass's name for its
      -- rows, and a Date would round it to the millisecond and match nothing.
      returning id, subscriber_id, claimed_at::text as claim
    `,
  );

  const rows = [...claimed] as {
    id: string;
    subscriber_id: string;
    claim: string;
  }[];
  if (rows.length === 0) {
    await finishIfDone(args.campaignId);
    return { sent: 0, failed: 0, done: true };
  }
  const claim = rows[0]?.claim ?? "";

  /*
   * This pass's rows, still this pass's, of a campaign still going out.
   *
   * Asked of each row just before it goes. A pause or a cancel used to let
   * the batch in flight run to its end — a campaign stopped for the wrong
   * link sent up to a whole batch more of it — and the pause also put this
   * pass's rows back in the queue while it was still working through them,
   * so a resume in that window had a second pass send them again.
   *
   * One conditional write, so it is a claim and not a look: the row moves
   * only if it is still `sending` under this pass's stamp and the campaign is
   * still running. A row a later pass took over as stale carries that pass's
   * stamp, and this one leaves it alone. The stamp is renewed as it is
   * taken, so a slow batch does not look stranded to the next pass while it
   * is still sending.
   */
  const stillMine = async (id: string): Promise<boolean> => {
    const taken = await db.execute(sql`
      update ${campaignMessages}
      set claimed_at = (now() at time zone 'utc')
      where id = ${id} and status = 'sending'
        and claimed_at = ${claim}::timestamp
        and exists (
          select 1 from ${campaigns}
          where ${campaigns.id} = ${args.campaignId}
            and ${campaigns.status} = 'running'
        )
      returning id
    `);
    return [...taken].length > 0;
  };
  let halted = false;

  const people = await db
    .select()
    .from(subscribers)
    .where(
      inArray(
        subscribers.id,
        rows.map((r) => r.subscriber_id),
      ),
    );
  const byId = new Map(people.map((p) => [p.id, p]));
  /*
   * Asked again at the moment of sending, not only when the campaign started.
   *
   * The queue is fixed at the start so the send can finish and be counted —
   * but consent is not. Somebody who unsubscribed, was blocklisted or bounced
   * after the queue was written, or whose list was archived, was written to
   * anyway; a campaign paused for a week and resumed reached them days after
   * they had said stop. The same consent conditions the start used, narrowed
   * to this batch; a segment is not asked again, because who it matched was
   * the business's choice at the start.
   */
  const stillWanted = new Set(
    await audienceIds(
      args.organizationId,
      await listsOf(args.campaignId),
      inArray(
        subscribers.id,
        rows.map((r) => r.subscriber_id),
      ),
    ),
  );
  /**
   * The mail server this campaign goes out through.
   *
   * One of the module's own if any is configured, chosen by the from-address
   * so a business with a server per domain gets the right one; otherwise the
   * platform's, so an instance that has never thought about this still sends.
   *
   * Resolved once for the run rather than per message: opening a sealed
   * password and building a connection pool eleven thousand times is eleven
   * thousand times more work than it needs to be.
   */
  const bulk = await bulkMail(
    args.organizationId,
    campaign.fromEmail ?? settings.fromEmail ?? null,
  );
  if (!bulk) {
    await db
      .update(campaigns)
      .set({
        status: "paused",
        pausedReason: "this instance has no email provider configured",
        updatedAt: new Date(),
      })
      .where(eq(campaigns.id, args.campaignId));
    return { sent: 0, failed: 0, done: true };
  }
  const mail = bulk.mail;
  const ownHeaders = bulk.server?.customHeaders ?? {};

  let sent = 0;
  let failed = 0;

  /**
   * How hard to push, and when to stop pushing.
   *
   * Both of these were saved, shown on the settings screen and read by
   * nothing: a campaign went out as fast as the loop could turn, and a dead
   * mail server took eleven thousand addresses down with it before anybody
   * looked. The batch size was doing the whole job on its own.
   *
   * The rate is a floor on the gap between sends rather than a sleep after
   * each one, so a slow mail server is not also a throttled one — if a send
   * takes longer than the gap, nothing waits.
   */
  const gapMs = settings.messageRate > 0 ? 1000 / settings.messageRate : 0;
  let nextSendAt = Date.now();

  /*
   * Counted for the campaign rather than for this pass. A hundred failures
   * spread over ten passes is the same broken thing as a hundred in one, and
   * only the first of those would ever be caught by a per-pass count.
   */
  const [before] = await db
    .select({
      total: sql<number>`count(*) filter (where status = 'failed')::int`,
    })
    .from(campaignMessages)
    .where(eq(campaignMessages.campaignId, args.campaignId));
  let failedSoFar = before?.total ?? 0;
  let stopped: string | null = null;

  /**
   * One failure, recorded, counted, and possibly the last straw.
   *
   * Both kinds go through here — a message that threw and a subscriber that
   * has gone — because the threshold is about how much is going wrong, and a
   * list full of deleted people is going just as wrong as a dead mail server.
   * It was two code paths and one of them counted.
   */
  const noteFailure = async (id: string, why: string) => {
    failed += 1;
    failedSoFar += 1;
    await db
      .update(campaignMessages)
      .set({ status: "failed", error: why })
      .where(eq(campaignMessages.id, id));
    if (settings.maxErrors > 0 && failedSoFar >= settings.maxErrors) {
      stopped = `paused after ${failedSoFar} failures — the last one said: ${why}`;
    }
  };

  for (const row of rows) {
    if (gapMs > 0) {
      const wait = nextSendAt - Date.now();
      if (wait > 0) await new Promise((go) => setTimeout(go, wait));
      nextSendAt += gapMs;
    }
    if (!(await stillMine(row.id))) {
      halted = true;
      break;
    }

    const person = byId.get(row.subscriber_id);
    if (!person) {
      await noteFailure(row.id, "the subscriber has gone");
      if (stopped) break;
      continue;
    }
    if (!stillWanted.has(person.id)) {
      // Not a failure: nothing went wrong, they said stop before it reached them.
      await db
        .update(campaignMessages)
        .set({
          status: "cancelled",
          error: "no longer subscribed when it was sent",
        })
        .where(eq(campaignMessages.id, row.id));
      continue;
    }

    const ctx = {
      recipient: {
        email: person.email,
        name: person.name,
        token: person.token,
        attribs: person.attribs,
      },
      campaignName: campaign.name,
      subject: campaign.subject,
      businessName: args.businessName,
      baseUrl: args.baseUrl,
      archiveUrl:
        campaign.archive && campaign.archiveSlug
          ? `${args.baseUrl}/newsletter/archive/${campaign.archiveSlug}`
          : null,
      businessAddress: settings.businessAddress,
    };

    const body = wrap({
      body: campaign.bodyHtml,
      template: template?.body ?? null,
      ctx,
    });

    const html = track(body, {
      baseUrl: args.baseUrl,
      campaignId: campaign.id,
      // Off means the counts are kept and the identity is not.
      subscriberToken: settings.identifyTracking ? person.token : null,
      clicks: settings.trackClicks,
      views: settings.trackViews,
    });

    try {
      await mail.send({
        /*
         * The row is the message, so a row put back after a crash where the
         * provider had already taken it is recognised as the same one and not
         * delivered again.
         *
         * Known limit: only an API provider honours this. An SMTP server has
         * no such key, so a crash between the server accepting a message and
         * the row being marked sent sends that one message twice after it is
         * put back.
         */
        idempotencyKey: `newsletter/${row.id}`,
        to: person.email,
        subject: fillSubject(campaign.subject, ctx),
        html,
        from: fromHeader(
          campaign.fromName ?? settings.fromName,
          campaign.fromEmail ?? settings.fromEmail,
        ),
        /**
         * The header that lets a mail client offer one-click unsubscribe.
         *
         * Gmail and Outlook show the button when it is here and weigh its
         * absence against a sender's reputation — so a bulk sender without it
         * is one whose mail gradually stops arriving. It points at the same
         * token-bearing URL as the link in the footer, which already works
         * with no account and no session.
         *
         * `One-Click` as well, because a client that has to open a browser to
         * unsubscribe is a client whose user presses "spam" instead.
         */
        headers: {
          ...ownHeaders,
          ...(settings.listUnsubscribeHeader
            ? {
                "List-Unsubscribe": `<${args.baseUrl}/newsletter/unsubscribe/${person.token}>`,
                "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
              }
            : {}),
        },
      });
      sent += 1;
      await db
        .update(campaignMessages)
        .set({ status: "sent", sentAt: new Date(), error: null })
        .where(eq(campaignMessages.id, row.id));
    } catch (err) {
      /**
       * A failure is recorded and not retried in this pass.
       *
       * Retrying inside the loop is how one bad address turns into a stalled
       * campaign. The row stays failed, is visible on the screen, and can be
       * tried again deliberately.
       */
      /*
       * Stop, rather than work through the rest of the list against whatever
       * is broken. Zero means never stop, which is a real choice for somebody
       * sending to a mail server they own and can watch.
       */
      await noteFailure(row.id, String((err as Error).message ?? err));
      if (stopped) break;
    }
  }

  /*
   * Whatever this pass claimed and did not get to goes back to pending, or a
   * paused campaign resumes by skipping the rows it never tried — and to
   * cancelled when the campaign was cancelled under it, or a cancelled
   * campaign keeps rows that look queued for ever. Only rows still under this
   * pass's stamp: another pass's are that pass's to finish.
   */
  if (stopped || halted) {
    const [now] = await db
      .select({ status: campaigns.status })
      .from(campaigns)
      .where(eq(campaigns.id, args.campaignId))
      .limit(1);
    await db
      .update(campaignMessages)
      .set({
        status: now?.status === "cancelled" ? "cancelled" : "pending",
        claimedAt: null,
      })
      .where(
        and(
          eq(campaignMessages.campaignId, args.campaignId),
          eq(campaignMessages.status, "sending"),
          inArray(
            campaignMessages.id,
            rows.map((r) => r.id),
          ),
          sql`${campaignMessages.claimedAt} = ${claim}::timestamp`,
        ),
      );
  }
  if (stopped) {
    const [halted] = await db
      .update(campaigns)
      .set({
        status: "paused",
        pausedReason: stopped,
        updatedAt: new Date(),
      })
      .where(eq(campaigns.id, args.campaignId))
      .returning({
        organizationId: campaigns.organizationId,
        subject: campaigns.subject,
      });

    /*
     * And tell whoever asked to be told that sending stopped.
     *
     * The third of the three things the settings hint promises, and the one that
     * matters most: a campaign paused mid-send goes nowhere until somebody
     * notices, and the only place it says so is a screen nobody is watching at
     * four in the morning. The reason goes in the message, because "it stopped"
     * without it sends somebody to the wrong screen.
     */
    if (halted) {
      await tellTheOffice(
        halted.organizationId,
        `"${halted.subject}" has stopped sending`,
        `Sending was paused: ${stopped}. Nothing more will go out until it is started again.`,
      );
    }
  }

  const [progress] = await db
    .select({
      total: sql<number>`count(*) filter (where status = 'sent')::int`,
    })
    .from(campaignMessages)
    .where(eq(campaignMessages.campaignId, args.campaignId));

  await db
    .update(campaigns)
    .set({ sent: progress?.total ?? 0, updatedAt: new Date() })
    .where(eq(campaigns.id, args.campaignId));

  if (stopped) return { sent, failed, done: true, paused: stopped };

  const done = await finishIfDone(args.campaignId);
  return { sent, failed, done };
}

/** A campaign is finished when nothing is pending and nothing is in flight. */
async function finishIfDone(campaignId: string): Promise<boolean> {
  const [left] = await db
    .select({ total: sql<number>`count(*)::int` })
    .from(campaignMessages)
    .where(
      and(
        eq(campaignMessages.campaignId, campaignId),
        inArray(campaignMessages.status, ["pending", "sending"]),
      ),
    );
  if ((left?.total ?? 0) > 0) return false;

  const [landed] = await db
    .update(campaigns)
    .set({ status: "finished", finishedAt: new Date(), updatedAt: new Date() })
    .where(and(eq(campaigns.id, campaignId), eq(campaigns.status, "running")))
    .returning({
      organizationId: campaigns.organizationId,
      subject: campaigns.subject,
    });

  /*
   * And tell whoever asked to be told that it landed.
   *
   * Only on the update that actually moved it: this is called on every batch and
   * `status = "running"` in the where is what makes it once. Without that the
   * office would be told the same campaign had finished as many times as the job
   * ticked after it did.
   */
  if (landed) {
    const [progress] = await db
      .select({
        sent: sql<number>`count(*) filter (where status = 'sent')::int`,
      })
      .from(campaignMessages)
      .where(eq(campaignMessages.campaignId, campaignId));
    await tellTheOffice(
      landed.organizationId,
      `"${landed.subject}" has finished sending`,
      `The campaign "${landed.subject}" has landed: ${progress?.sent ?? 0} sent.`,
    );
  }
  return true;
}

/**
 * The job: whatever is due, and whatever is already going.
 *
 * Scheduled campaigns start themselves. Running ones get a batch. Both in one
 * pass, because a campaign scheduled for nine o'clock should not wait for the
 * next tick after it starts.
 */
export async function runDueCampaigns(args: {
  baseUrl: string;
  businessName: (organizationId: string) => Promise<string>;
}): Promise<{ started: number; sent: number }> {
  const due = await db
    .select({ id: campaigns.id, organizationId: campaigns.organizationId })
    .from(campaigns)
    .where(
      and(
        eq(campaigns.status, "scheduled"),
        or(isNull(campaigns.sendAt), lte(campaigns.sendAt, new Date())),
      ),
    )
    .orderBy(asc(campaigns.sendAt));

  let started = 0;
  for (const row of due) {
    const result = await startCampaign(row.organizationId, row.id);
    if ("error" in result) {
      // A campaign that cannot start must not be tried every minute forever.
      // Only one still waiting: a send pressed at the same moment may have
      // started it, and that refusal must not pull a running campaign back.
      await db
        .update(campaigns)
        .set({ status: "draft", updatedAt: new Date() })
        .where(
          and(eq(campaigns.id, row.id), eq(campaigns.status, "scheduled")),
        );
      continue;
    }
    started += 1;
  }

  const running = await db
    .select({ id: campaigns.id, organizationId: campaigns.organizationId })
    .from(campaigns)
    .where(eq(campaigns.status, "running"));

  let sent = 0;
  for (const row of running) {
    const result = await sendBatch({
      organizationId: row.organizationId,
      campaignId: row.id,
      baseUrl: args.baseUrl,
      businessName: await args.businessName(row.organizationId),
    });
    sent += result.sent;
  }

  return { started, sent };
}

/** The words of a campaign, for the archive and for a plain-text reader. */
/**
 * The From header, with a name in front of the address.
 *
 * `from_name` has been a column on the settings and on every campaign since
 * the module was written, and nothing ever read it. Every message this
 * module has sent went out as a bare address — so a business that typed
 * "Bickerstaff Joinery" into Settings → General had eleven thousand people
 * receive mail from `hello@bickerstaff.example`, which is most of what an
 * inbox shows before the subject line.
 *
 * Per field rather than per pair: a campaign that sets only an address keeps
 * the business's name, because that is what setting only an address means.
 *
 * A line break in either half ends the header and starts another — the
 * oldest trick in SMTP, and `from` is a header like any other. Core's email
 * package guards `headers` and `subject`; it does not guard this one, so the
 * guard is here, at the only place in this module that builds one. Dropped
 * rather than stripped, for the reason Core gives: half of somebody's
 * attempt is not a thing to deliver.
 */
export function fromHeader(
  name: string | null | undefined,
  email: string | null | undefined,
): string | undefined {
  const address = (email ?? "").trim();
  if (!address || /[\r\n]/.test(address)) return undefined;

  const display = (name ?? "").trim();
  if (!display || /[\r\n]/.test(display)) return address;

  // Quoted always: a comma or a full stop in a business's name splits an
  // address list, and "Bickerstaff, Joinery" is a name people really type.
  return `"${display.replace(/["\\]/g, "")}" <${address}>`;
}

export function textOf(html: string): string {
  return plainTextOf(html);
}
