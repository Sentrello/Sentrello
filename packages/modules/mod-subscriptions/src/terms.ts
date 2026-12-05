import { and, type DbTx, db, eq, isNull, schema } from "@sentrello/db";
import { asIdOrNothing } from "@sentrello/db/request-values";
import {
  type DiscountOutcome,
  discountAfterChange,
  pricedAfterDiscount,
  settleDiscountAfterChange,
} from "./discounts";
import {
  type AppliedChange,
  applyProration,
  type ChangeTarget,
  type ProrationQuote,
  prorationPolicyFor,
  quoteChange,
  resolveTarget,
  targetPatch,
} from "./proration";

/**
 * Changing what a subscription bills — the one path, for every door.
 *
 * There are three ways what somebody pays can change: a different plan, a
 * different agreed price, a different number of seats. There used to be two
 * *implementations* of that, because the staff screen and the Shop's account
 * page each grew their own — and the second one wrote the new seat count
 * straight onto the subscription. No quote, no proration, no discount
 * settled: a customer could move themselves from two seats to twenty and the
 * first they or the business heard of the price was the invoice.
 *
 * So the question "what happens when what somebody pays changes" is answered
 * once, here, and both doors ask it. A door decides *who may ask* — staff with
 * the permission, a signed-in customer about their own subscription — and
 * nothing else. What it costs, when it is charged, what happens to a standing
 * discount and whether the figure is still the one that was quoted are this
 * file's business, and they cannot differ by door because there is nowhere for
 * them to differ.
 */

type Profile = typeof schema.recurringProfiles.$inferSelect;

export interface TermsBody {
  planItemId?: unknown;
  unitPriceCents?: unknown;
  quantity?: unknown;
  /** The figure the person was shown. See `changeTerms`. */
  expectTotalCents?: unknown;
}

/** Whether this request is asking to change what the subscription bills. */
export const changesTerms = (body: TermsBody): boolean =>
  asIdOrNothing(body.planItemId, "planItemId") !== null ||
  body.unitPriceCents !== undefined ||
  body.quantity !== undefined;

export interface TermsRefusal {
  error: string;
  status: 400 | 409;
  /** Returned with a stale quote, so the caller can show the new figures. */
  quote?: ProrationQuote;
}

export interface TermsQuote {
  quote: ProrationQuote;
  target: ChangeTarget;
  discount: DiscountOutcome;
}

const refused = (v: TermsQuote | TermsRefusal): v is TermsRefusal =>
  "error" in v;

/**
 * What the change would cost, and what it would do to a standing discount.
 *
 * Writes nothing. The quote prices the subscription **as it will actually be
 * billed** — so a discount that carries over is already off the figure, and a
 * discount the change ends is already off the renewal. A quote that showed
 * the list price while the change billed the discounted one would be a
 * promise the invoice breaks.
 */
export async function quoteTerms(
  orgId: string,
  profile: Profile,
  body: TermsBody,
  now: Date,
): Promise<TermsQuote | TermsRefusal> {
  if (profile.status === "cancelled") {
    /*
     * A cancelled subscription is not a price list. It still sits inside the
     * period the scheduler last billed, so a change raises a proration
     * invoice against that period and puts it to the card on file — money
     * taken automatically from somebody the business had already stopped
     * billing.
     */
    return { error: "that subscription has ended", status: 409 };
  }
  /*
   * Nor one parked by dunning or stopped by its end date, for the same
   * reason: both still sit inside the period last billed, so a change
   * prorated against it and put the difference to the card of somebody the
   * business had stopped billing. A pause is the one stop that keeps its
   * terms open, because it is coming back on them.
   */
  if (
    profile.status === "unpaid" ||
    (!profile.active && profile.status !== "paused")
  ) {
    return { error: "that subscription is not running", status: 409 };
  }

  const resolved = await resolveTarget(orgId, profile, body);
  if ("error" in resolved) return { error: resolved.error, status: 400 };

  const discount = await discountAfterChange(orgId, profile, resolved);
  if ("error" in discount) return { error: discount.error, status: 400 };

  const target: ChangeTarget = {
    ...resolved,
    unitPriceCents: pricedAfterDiscount(discount, resolved.unitPriceCents),
  };
  const quote = await quoteChange(
    orgId,
    profile,
    target,
    now,
    await prorationPolicyFor(orgId),
  );
  return { quote, target, discount };
}

export interface TermsChanged {
  subscription: Profile | undefined;
  quote: ProrationQuote;
  applied: AppliedChange;
}

/**
 * Make the change, for exactly the figure that was quoted.
 *
 * `expectTotalCents` is the promise kept: a caller that showed somebody a
 * figure says so, and a change whose amount has moved since — a period rolled
 * over midnight, someone else edited the price — is refused rather than made
 * for a different number. `confirm: "required"` makes that mandatory, which
 * is what a customer changing their own subscription gets: they are charging
 * their own card, so they have to have been shown the figure first.
 */
export async function changeTerms(
  orgId: string,
  profile: Profile,
  body: TermsBody,
  now: Date,
  confirm: "required" | "optional" = "optional",
): Promise<TermsChanged | TermsRefusal> {
  const quoted = await quoteTerms(orgId, profile, body, now);
  if (refused(quoted)) return quoted;
  const { quote, target, discount } = quoted;

  if (confirm === "required" && body.expectTotalCents === undefined) {
    return {
      error: "ask for a quote and send back what it said before changing this",
      status: 400,
      quote,
    };
  }
  if (
    body.expectTotalCents !== undefined &&
    body.expectTotalCents !== quote.totalCents
  ) {
    return {
      error:
        "what this change costs has moved since it was quoted — check the figures again",
      status: 409,
      quote,
    };
  }

  /*
   * The move is claimed against the terms it was quoted from.
   *
   * Every figure above was worked out from `profile` as it was read, so two
   * changes sent together — two tabs, a staff member and the customer — each
   * quoted the same seats and each settled in full: ten different upgrades
   * at once charged ten differences against one period and left whichever
   * wrote last. The update only lands while the plan, price and seats are
   * still the ones quoted, so one request wins and the rest are refused
   * before any money moves.
   */
  let subscription: Profile | undefined;
  const claimTerms = async (tx: DbTx | typeof db = db) => {
    [subscription] = await tx
      .update(schema.recurringProfiles)
      .set(targetPatch(target))
      .where(
        and(
          eq(schema.recurringProfiles.id, profile.id),
          eq(schema.recurringProfiles.organizationId, orgId),
          profile.planItemId === null
            ? isNull(schema.recurringProfiles.planItemId)
            : eq(schema.recurringProfiles.planItemId, profile.planItemId),
          profile.unitPriceCents === null
            ? isNull(schema.recurringProfiles.unitPriceCents)
            : eq(
                schema.recurringProfiles.unitPriceCents,
                profile.unitPriceCents,
              ),
          eq(schema.recurringProfiles.quantity, profile.quantity),
        ),
      )
      .returning();
    return subscription !== undefined;
  };

  /*
   * A credit settles before the subscription moves; a charge settles after.
   *
   * Both settle the period already billed on the old terms, and neither reads
   * the row — `applyProration` is handed the profile as it was. What differs
   * is what a refusal costs. Crediting touches nothing outside the database,
   * so the move and the credit are one commit: a closed accounting period or
   * a lost connection leaves the subscriber exactly where they were and the
   * change can simply be made again. Run after the row moved, the same
   * refusal put them on the cheaper plan and quietly kept the money they had
   * already paid for the rest of the month — and a second attempt quotes
   * nothing, because they are on that plan now.
   *
   * A charge cannot be made that way: it raises an invoice and puts it to a
   * card, and neither can be taken back by rolling anything back. It stays
   * after the move, claimed by a key derived from the change itself.
   */
  const creditsBack = quote.when === "immediate" && quote.totalCents < 0;
  const settled = creditsBack
    ? await applyProration(orgId, profile, target, quote, now, claimTerms)
    : null;
  if (!creditsBack) await claimTerms();

  if (!subscription) {
    /*
     * Somebody else moved it first. Onto these same terms is this change made
     * already — a double-clicked confirm — and answered as a repeat; onto
     * anything else, what was quoted no longer describes the subscription.
     */
    const [current] = await db
      .select()
      .from(schema.recurringProfiles)
      .where(
        and(
          eq(schema.recurringProfiles.id, profile.id),
          eq(schema.recurringProfiles.organizationId, orgId),
        ),
      )
      .limit(1);
    if (
      current &&
      current.planItemId === target.planItemId &&
      current.unitPriceCents === target.unitPriceCents &&
      current.quantity === target.quantity
    ) {
      return {
        subscription: current,
        quote,
        applied: {
          when: quote.when,
          invoiceId: null,
          creditCents: 0,
          charged: false,
          repeated: true,
        },
      };
    }
    return {
      error:
        "this subscription was changed while you were looking at it — check the figures again",
      status: 409,
      quote,
    };
  }

  /*
   * The discount once the move is ours: it decides what price the
   * subscription is written with, and ending it here means no later sweep
   * "restores" a list price the subscriber has left. After the claim, so a
   * change that loses the race does not rewrite it for terms never taken.
   */
  await settleDiscountAfterChange(orgId, profile.id, discount, now);

  const applied =
    settled ?? (await applyProration(orgId, profile, target, quote, now));
  return { subscription, quote, applied };
}
