import { ne } from "@sentrello/db";
import type { ModuleContext, RetentionPolicy } from "@sentrello/module-sdk";
import {
  bounces,
  campaignClicks,
  campaignMessages,
  campaignViews,
} from "./schema";

/**
 * What a mailing list keeps once a campaign is old.
 *
 * Four tables here grow with every send rather than with the business, and the
 * largest of them grows by the size of the list: eleven thousand subscribers
 * and a weekly newsletter is half a million rows a year in `campaign_messages`
 * alone, plus an open and a click row on top of each one that was read. On a
 * self-hosted box with nobody watching the disk that is an incident in two
 * years, and "buy a bigger server" is not an answer to give somebody with no
 * IT department.
 *
 * **The vacuum screen is not this.** `maintenance.ts` is somebody deciding to
 * clear out a date they picked, and it is off unless a business turns it on.
 * This is the floor under it: what happens on an instance where nobody ever
 * opens that screen, which is most of them.
 *
 * **Two years, and only removal.** There is no payload half here worth having
 * — a view is a campaign id, a subscriber id and a timestamp, and taking any
 * of them out leaves a row that means nothing. What is lost at two years is
 * the ability to recompute an open rate for a campaign from 2024, and what is
 * kept is every campaign, every list and every subscriber, which is what a
 * business actually goes back to.
 */
const SEND_DAYS = 730;

/**
 * Who a campaign was sent to.
 *
 * `sentAt`, which is null until it goes. A pending row is the send queue and a
 * failed one is a send the business may still retry — both are live state the
 * sender is working through, and the engine never touches a row whose clock is
 * null whatever its age. A campaign that failed wholesale therefore keeps its
 * rows, which is the right way round: those are the ones somebody is about to
 * ask about.
 */
export const CAMPAIGN_MESSAGES: RetentionPolicy<typeof campaignMessages> = {
  id: "newsletter-campaign-messages",
  label: "Campaign recipients",
  table: campaignMessages,
  clock: campaignMessages.sentAt,
  window: () => ({ removeAfterDays: SEND_DAYS }),
};

export const CAMPAIGN_VIEWS: RetentionPolicy<typeof campaignViews> = {
  id: "newsletter-campaign-views",
  label: "Campaign opens",
  table: campaignViews,
  clock: campaignViews.at,
  window: () => ({ removeAfterDays: SEND_DAYS }),
};

export const CAMPAIGN_CLICKS: RetentionPolicy<typeof campaignClicks> = {
  id: "newsletter-campaign-clicks",
  label: "Campaign clicks",
  table: campaignClicks,
  clock: campaignClicks.at,
  window: () => ({ removeAfterDays: SEND_DAYS }),
};

/**
 * Bounces, of which only one kind is housekeeping.
 *
 * A soft bounce is a mailbox that was full on Tuesday. It matters for as long
 * as it takes to decide whether the address is going bad, and a year is
 * generous for that.
 *
 * A hard bounce and a complaint are not that at all. They are the evidence for
 * why this business stopped mailing somebody — the answer to a regulator
 * asking why an address was suppressed, and the reason a re-import must not
 * quietly start mailing a dead address again. They are spared for ever, by
 * name, rather than by a window long enough that nobody notices.
 */
export const BOUNCES: RetentionPolicy<typeof bounces> = {
  id: "newsletter-bounces",
  label: "Soft bounces",
  table: bounces,
  clock: bounces.at,
  keep: ne(bounces.kind, "soft"),
  window: () => ({ removeAfterDays: 365 }),
};

export function registerNewsletterRetention(ctx: ModuleContext) {
  ctx.registerRetention?.(CAMPAIGN_MESSAGES);
  ctx.registerRetention?.(CAMPAIGN_VIEWS);
  ctx.registerRetention?.(CAMPAIGN_CLICKS);
  ctx.registerRetention?.(BOUNCES);
}
