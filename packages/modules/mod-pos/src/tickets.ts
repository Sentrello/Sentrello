import {
  activeOrganizationId,
  requirePermission,
  requireSession,
} from "@sentrello/auth/hono";
import { and, asc, db, eq, schema } from "@sentrello/db";
import {
  asStoredCentsOrNothing,
  asWholeNumber,
  noughtOrMore,
} from "@sentrello/db/request-values";
import { asText } from "@sentrello/db/text-columns";
import type { ModuleContext, RouteContext } from "@sentrello/module-sdk";
import {
  posSettingsFor,
  postRelief,
  reliefFor,
  taxShareOf,
} from "./adjustments";
import { postingAllowed, rehearsing } from "./books";
import { collectedFor, liveCollectionFor } from "./collect";
import { openDrawerFor, recordCash } from "./drawers";
import { tipSuggestions } from "./gratuity";
import { oneAtATime } from "./helpers";
import {
  firedByLine,
  fireOutstanding,
  firesToKitchen,
  relabelLines,
} from "./kitchen";
import { chosenModifiers, unsatisfiedGroups } from "./modifiers";
import { once } from "./once";
import { deliver, receiptPrinterFor } from "./printers";
import { postRounding, roundCash, roundingIncrement } from "./rounding";
import {
  billParts,
  cardPayments,
  modifierGroups,
  modifiers,
  productModifierGroups,
  ticketLineModifiers,
  tickets,
} from "./schema";
import { applyPolicy } from "./service-charge";
import { shop } from "./shop-api";
import { partsOf } from "./split";
import { recordTip } from "./tips";
import { waitingForACustomer, waitingForATable, wayOf, wayPrice } from "./ways";

/**
 * A ticket, and the basket underneath it.
 *
 * The design note's central claim, made real: **a ticket is a Shop order that
 * has not been paid for yet.** Opening one opens a Shop checkout; ringing an
 * item calls the same `setLine` a website calls, at the same prices, against
 * the same stock. When it is paid for it becomes the same order, posting to the
 * same ledger, and the day's takings reach Accounting with nothing in between.
 *
 * The ticket itself holds only what a counter knows and a website never does:
 * which table, which server, how many people, and what was chosen against each
 * line.
 *
 * Shop's functions are asked for by name at run time rather than imported. A
 * bundle ships on its own and the container links only the platform's
 * packages, so importing the host resolves on a developer's machine and fails
 * on a customer's instance. `requires: ["shop"]` is what guarantees the answer
 * is there.
 */

/** The groups a product asks about, with their choices, ready to judge. */
async function groupsFor(orgId: string, productId: string) {
  const rows = await db
    .select({ group: modifierGroups })
    .from(productModifierGroups)
    .innerJoin(
      modifierGroups,
      eq(productModifierGroups.groupId, modifierGroups.id),
    )
    .where(
      and(
        eq(productModifierGroups.organizationId, orgId),
        eq(productModifierGroups.productId, productId),
      ),
    )
    .orderBy(asc(productModifierGroups.position));

  if (rows.length === 0) return [];

  const choices = await db
    .select()
    .from(modifiers)
    .where(eq(modifiers.organizationId, orgId))
    .orderBy(asc(modifiers.position));

  return rows.map((row) => ({
    id: row.group.id,
    name: row.group.name,
    minChoices: row.group.minChoices,
    maxChoices: row.group.maxChoices,
    modifiers: choices
      .filter((m) => m.groupId === row.group.id)
      .map((m) => ({
        id: m.id,
        name: m.name,
        priceCents: m.priceCents,
        multiplierPct: m.multiplierPct,
      })),
  }));
}

export function registerTicketLines(ctx: ModuleContext) {
  /**
   * Ring an item onto a ticket.
   *
   * The order of the checks is the whole design. The modifiers are judged
   * *before* anything is written, because a ticket that reaches the kitchen
   * missing a required choice is a member of staff walking back to ask, and the
   * till is the only place that can prevent it.
   */
  ctx.app.post(
    "/api/pos/tickets/:id/lines",
    requireSession(),
    requirePermission({ pos: ["sell"] }),
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const [ticket] = await db
        .select()
        .from(tickets)
        .where(
          and(
            eq(tickets.id, c.req.param("id") ?? ""),
            eq(tickets.organizationId, orgId),
          ),
        )
        .limit(1);
      if (!ticket) return c.json({ error: "no such ticket" }, 404);

      const body = (await c.req.json().catch(() => ({}))) as {
        productId?: string;
        variantId?: string;
        quantity?: number;
        modifiers?: { modifierId: string; multiplierPct?: number }[];
        /** "no onions". Free text, no price, straight to the kitchen. */
        note?: string;
        /** The terminal's own name for this change, so a replay is not a repeat. */
        operationId?: string;
      };
      const variantId = asText(body.variantId, "variantId");
      const productId = asText(body.productId, "productId");
      if (!variantId || !productId) {
        return c.json({ error: "a line needs a product and a variant" }, 400);
      }
      const quantity = asWholeNumber(body.quantity, "quantity", 1);
      const picked = Array.isArray(body.modifiers) ? body.modifiers : [];
      /*
       * One line of it, and one line only.
       *
       * A note is read off a screen by somebody with their hands full, and it
       * is printed on a 40-column roll. Newlines are flattened rather than
       * refused — a till keyboard puts them there by accident — and the length
       * is capped so a paragraph pasted into the field cannot push the rest of
       * the order off the pass.
       */
      const note = asText(body.note, "note")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 140);

      // The variant decides which product this is, not the request: a line
      // naming a product other than its variant's skipped that product's
      // required questions, and another business's product skipped them too.
      if ((await shop().productOfVariant(orgId, variantId)) !== productId) {
        return c.json({ error: "that is not a product here" }, 404);
      }

      const groups = await groupsFor(orgId, productId);
      const problems = unsatisfiedGroups(groups, picked);
      if (problems.length > 0) {
        // Named, all of them, because a counter fixing one at a time is a queue
        // getting longer one question at a time.
        return c.json({ error: problems[0], problems }, 400);
      }

      /*
       * From here on the request changes things, so it happens once however
       * many times it arrives. Everything above only reads and refuses.
       */
      const done = await once(
        orgId,
        body.operationId,
        "line",
        ticket.id,
        async () => {
          // Inside the wrapper for the same reason the tender's is: a queue
          // draining after an outage can replay a line onto a ticket that has
          // since been paid for and closed.
          if (ticket.status !== "open") {
            return { failed: "that ticket is closed" };
          }

          /*
           * Not while a reader is holding a figure.
           *
           * `collect` tells the reader what to take from the basket as it
           * stands. Another item rung onto it between the ask and the tap is
           * exactly how the amount taken and the amount owed come apart, and
           * the tender would then refuse the whole sale. Refusing the line is
           * the smaller and earlier refusal: the cashier cancels on the
           * reader, adds the item, and asks again.
           */
          if (await liveCollectionFor(orgId, ticket.id)) {
            return {
              failed:
                "the card machine is waiting for this sale — cancel it there first",
            };
          }

          /*
           * The table before the items, where this way of selling asks which.
           * A 409 rather than a 400: nothing is wrong with the line, the sale
           * is waiting for something else first.
           */
          const way = await wayOf(orgId, ticket);
          const noTable = await waitingForATable(orgId, ticket, way);
          if (noTable) return { failed: noTable, status: 409 };

          /*
           * The basket is opened on the first item rather than when the ticket is
           * started. A till gets tapped by accident, and a checkout for a ticket
           * nobody ever rang anything onto is a row that exists to be cleaned up.
           */
          let checkout = ticket.checkoutToken
            ? await shop().checkoutByToken(orgId, ticket.checkoutToken)
            : null;
          if (!checkout) {
            // Handed over at a counter: no email, nowhere to send a receipt, and
            // nobody to come back and look the order up.
            checkout = await shop().createCheckout(orgId, {
              origin: null,
              inPerson: true,
              // The basket inherits the bill's answer, so Shop refuses to post
              // the order without the till having to ask it to.
              rehearsal: ticket.sandbox,
            });
            await db
              .update(tickets)
              .set({ checkoutToken: checkout.token })
              .where(eq(tickets.id, ticket.id));
          }

          /*
           * What makes this one different from the last one.
           *
           * Two flat whites, one with oat milk and one without, are the same
           * variant made two ways. Without this they were one basket line of
           * two — and the choices, which are stored against the line, were
           * overwritten by whichever was rung up second. One customer got the
           * other's drink and the shop charged for neither's milk.
           *
           * Sorted, so the same choices made in a different order are the same
           * drink. A customer does not care which button was pressed first.
           */
          const chosenNow = chosenModifiers(groups, picked);
          const chosenKey = chosenNow
            .map((m) => `${m.modifierId}:${m.multiplierPct}`)
            .sort()
            .join(",");
          /*
           * The note is part of what makes a line different, for the same
           * reason the choices are: two of the same burger, one of them
           * without onions, are two lines. Appended rather than mixed in, so
           * a line rung before notes existed keeps the key it already has.
           */
          const variationKey = note ? `${chosenKey}|note:${note}` : chosenKey;
          const surchargeCents = chosenNow.reduce(
            (n, m) => n + m.priceCents,
            0,
          );

          /*
           * Added to what is there, not set.
           *
           * `setLine` sets a quantity — it is the endpoint a basket page uses when
           * somebody types 3 into a box. A till taps: two taps on a coffee is two
           * coffees, and passing the tapped quantity straight through meant the
           * second tap silently did nothing. The storefront embed learned this the
           * same way.
           */
          const alreadyThere = await shop().viewCheckout(checkout);
          const standing =
            alreadyThere?.lines.find(
              (l) =>
                l.variantId === variantId && l.variationKey === variationKey,
            )?.quantity ?? 0;
          const added = await shop().setLine(
            checkout,
            variantId,
            standing + quantity,
            {
              key: variationKey,
              surchargeCents,
              // This way of selling's own price, where it has one. Asked on
              // every tap rather than once, so a second coffee rung after the
              // price changed is not charged at the first one's.
              priceCents: await wayPrice(orgId, way?.id ?? null, variantId),
            },
          );
          /*
           * Returned as a value rather than a response, because this is inside the
           * once-only wrapper now: a `c.json` here would become the closure's
           * result and be stored as though the line had been added.
           */
          if ("error" in added) {
            /*
             * Said properly, because the person reading it works here.
             *
             * A shopper is told "there are not enough left" and no number: a
             * count on a public page tells a competitor what the business turns
             * over. Somebody at the till is staff with a queue in front of them,
             * and the difference between "none free" and "only two free" is the
             * difference between checking the stock room and apologising.
             *
             * Free to sell, not what is on the shelf — the gap between the two
             * is stock already promised to orders that have not gone out, and a
             * till that quoted the shelf would be offering things that belong to
             * somebody else.
             */
            const free = added.available;
            return {
              failed:
                free === undefined
                  ? added.error
                  : free === 0
                    ? "there are none free to sell"
                    : `only ${free} free to sell`,
            };
          }

          /*
           * The business's service-charge policy, reconsidered now there is a
           * basket to look at.
           *
           * Not when the bill was opened: there is no checkout then, so nothing
           * to price a percentage against and nothing for the policy to refuse.
           * It is a rate rather than an amount, so the charge follows the basket
           * from here without being asked again — this call is about *whether*
           * it applies, which turns on the party size the ticket already
           * carries.
           */
          await applyPolicy(orgId, checkout, ticket.guests);

          /*
           * Read again, because the policy may have just changed the bill.
           *
           * `viewCheckout` prices the row it is handed, and the one in hand was
           * read before the charge was written to it — so the first version of
           * this applied the charge correctly and then returned a total that did
           * not have it in, with no error anywhere. Every input to the policy
           * was right and the answer was still wrong, which is why it took
           * printing them to see.
           */
          const priced =
            (await shop().checkoutByToken(orgId, checkout.token)) ?? checkout;
          const view = await shop().viewCheckout(priced);
          const line = view?.lines.find(
            (l) => l.variantId === variantId && l.variationKey === variationKey,
          );

          /*
           * The choices are written as a snapshot beside the line: the name and the
           * price as they were at this moment. A receipt has to still say what it
           * said, whatever the menu is renamed to next week — the same view Shop
           * takes of an order line, for the same reason.
           */
          const chosen = chosenNow;
          if (line && (chosen.length > 0 || note)) {
            await db
              .delete(ticketLineModifiers)
              .where(
                and(
                  eq(ticketLineModifiers.ticketId, ticket.id),
                  eq(ticketLineModifiers.lineId, line.id),
                ),
              );
            await db.insert(ticketLineModifiers).values([
              ...chosen.map((m) => ({
                organizationId: orgId,
                ticketId: ticket.id,
                lineId: line.id,
                modifierId: m.modifierId,
                name: m.name,
                priceCents: m.priceCents,
                multiplierPct: m.multiplierPct,
              })),
              /*
               * The note rides on the same table as the choices, with no
               * modifier behind it and no price on it. It belongs to the line
               * and dies with the line, which is exactly what the void and
               * refund paths already do to this table — a note left behind on
               * a cancelled line is an instruction to a kitchen for food
               * nobody is making.
               */
              ...(note
                ? [
                    {
                      organizationId: orgId,
                      ticketId: ticket.id,
                      lineId: line.id,
                      modifierId: null,
                      name: note,
                      priceCents: 0,
                      multiplierPct: 100,
                    },
                  ]
                : []),
            ]);
          }

          return {
            ticket: { id: ticket.id, number: ticket.number },
            line,
            modifiers: chosen,
            note: note || null,
            /*
             * What the modifiers add, kept apart from the line's own total.
             *
             * Shop prices the variant; the choices are ours. Reporting them
             * separately is what lets a business see that half its coffee
             * revenue is oat milk, and stops the two arithmetics being
             * confused for one.
             */
            modifiersCents:
              chosen.reduce((n, m) => n + m.priceCents, 0) * quantity,
            totals: view?.totals,
          };
        },
        body,
      );

      /*
       * A refusal is not recorded as done.
       *
       * It is stored — the terminal asked, and this is the answer to that
       * question — but it is answered with the status it deserves, so a queue
       * draining after an outage can tell "already rung up" from "would not
       * ring up".
       */
      if ("failed" in done.result) {
        /*
         * The status the refusal names, where it names one.
         *
         * This said 400 flat, which was true of everything this handler
         * refuses — a closed ticket, an unsatisfied question. A reused
         * operation id is a conflict rather than a bad request, and the two
         * siblings of this handler already read the status rather than
         * assuming it.
         */
        return c.json(
          { error: done.result.failed },
          ("status" in done.result ? (done.result.status as 400 | 409) : 400) ??
            400,
        );
      }

      // Said plainly, so a terminal draining a queue can tell what it changed
      // from what it had already changed.
      return c.json({ ...done.result, replayed: done.replayed });
    },
  );

  /** Everything on a ticket, with what was chosen against each line. */
  ctx.app.get(
    "/api/pos/tickets/:id",
    requireSession(),
    requirePermission({ pos: ["read"] }),
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const [ticket] = await db
        .select()
        .from(tickets)
        .where(
          and(
            eq(tickets.id, c.req.param("id") ?? ""),
            eq(tickets.organizationId, orgId),
          ),
        )
        .limit(1);
      if (!ticket) return c.json({ error: "no such ticket" }, 404);

      const checkout = ticket.checkoutToken
        ? await shop().checkoutByToken(orgId, ticket.checkoutToken)
        : null;
      const view = checkout ? await shop().viewCheckout(checkout) : null;
      // The owner's tipping policy, for the suggestions at the bottom.
      const settings = await posSettingsFor(orgId);
      const chosen = await db
        .select()
        .from(ticketLineModifiers)
        .where(
          and(
            eq(ticketLineModifiers.organizationId, orgId),
            eq(ticketLineModifiers.ticketId, ticket.id),
          ),
        );

      /*
       * How much of each line the kitchen already has.
       *
       * On the line rather than on the ticket, because what a server needs to
       * see is which two of the four coffees are new — a ticket-level "sent"
       * would be true and useless the moment anything was added to it.
       */
      const fired = await firedByLine(orgId, ticket.id);

      // Who it is for, by name, where a way of selling asked.
      const [customer] = ticket.contactId
        ? await db
            .select({ id: schema.contacts.id, name: schema.contacts.name })
            .from(schema.contacts)
            .where(
              and(
                eq(schema.contacts.organizationId, orgId),
                eq(schema.contacts.id, ticket.contactId),
              ),
            )
            .limit(1)
        : [];

      return c.json({
        ticket,
        customer: customer ?? null,
        lines: (view?.lines ?? []).map((line) => ({
          ...line,
          // A note is not a choice off the menu: it has no modifier behind it,
          // it costs nothing, and the pass reads it differently.
          modifiers: chosen.filter(
            (m) => m.lineId === line.id && m.modifierId !== null,
          ),
          note:
            chosen.find((m) => m.lineId === line.id && m.modifierId === null)
              ?.name ?? null,
          firedQuantity: fired.get(line.id) ?? 0,
        })),
        totals: view?.totals ?? null,
        /** The wording the customer was shown, when a charge is on this bill. */
        serviceChargeNote: view?.serviceChargeNote ?? null,
        /*
         * What the owner's percentages come to on this bill.
         *
         * Worked out here rather than on the till, because the policy and the
         * figures both live on this side — a counter computing its own base
         * would be a second place deciding one number, and the receipt would
         * eventually disagree with the screen. Empty when the business does not
         * take tips, which is the default and is right for two of our markets.
         */
        tipSuggestions: view
          ? tipSuggestions(
              {
                enabled: settings.tipsEnabled,
                base: settings.tipBase === "total" ? "total" : "subtotal",
                presetsBp: settings.tipPresetsBp,
              },
              {
                subtotalCents: view.totals.subtotalCents,
                totalCents: view.totals.totalCents,
              },
            )
          : [],
      });
    },
  );
}

/**
 * Taking the money, and closing the ticket.
 *
 * Cash first, because counter service is where this plugin starts and cash is
 * the half a processor cannot do. The sale becomes a Shop order through Shop's
 * own `placeOrder`, and is marked paid through the same `applyPaymentEvent` a
 * webhook uses — so it reserves the same stock, posts the same balanced journal
 * entry, and appears in the same reports as a sale made on the website. There
 * is no second path for money.
 *
 * **No processor means no confirmation, and that is correct rather than a
 * shortcut.** `applyPaymentEvent` asks a provider to confirm before believing a
 * webhook, because a message claiming payment is not payment. Cash has already
 * happened: the note is in the drawer and the person who took it is standing
 * there. Asking anything to confirm it would be asking a question nobody can
 * answer.
 */
export function registerTender(ctx: ModuleContext) {
  ctx.app.post(
    "/api/pos/tickets/:id/tender",
    requireSession(),
    requirePermission({ pos: ["sell"] }),
    (c: RouteContext) =>
      oneAtATime(
        activeOrganizationId(c.get("session")),
        [c.req.param("id") ?? ""],
        async () => {
          const orgId = activeOrganizationId(c.get("session"));
          const [ticket] = await db
            .select()
            .from(tickets)
            .where(
              and(
                eq(tickets.id, c.req.param("id") ?? ""),
                eq(tickets.organizationId, orgId),
              ),
            )
            .limit(1);
          if (!ticket) return c.json({ error: "no such ticket" }, 404);

          const body = (await c.req.json().catch(() => ({}))) as {
            method?: string;
            tenderedCents?: number;
            /**
             * How much of this sale went through the card machine.
             *
             * A split, said the only way it needs saying. The card takes an exact
             * amount and whatever is left is settled in coins — which covers both
             * halves of what a counter actually hears: "twenty on the card and the
             * rest in cash" and "this much cash and the rest on the card" are the
             * same instruction with the card's share named.
             */
            cardCents?: number;
            /**
             * What the card machine printed, where somebody is reading it off a
             * slip.
             *
             * Every field optional, and the whole object optional, because a till
             * that refused a sale over a missing authorisation code would be a till
             * that stops a queue to do bookkeeping. What is given is kept; what is
             * not is not invented.
             */
            card?: {
              reference?: string;
              brand?: string;
              lastFour?: string;
              authCode?: string;
              tipCents?: number;
            };
            /**
             * Which share of a split bill this payment settles.
             *
             * Absent for an ordinary sale, which is every sale until somebody asks
             * to split one. Present, it names a row in `pos.bill_parts` and the
             * whole of this handler works on that share's amount instead of the
             * bill's — the same arithmetic, a smaller number.
             */
            partId?: string;
            /** The terminal's own name for this tender. */
            operationId?: string;
          };
          /**
           * How the money was taken.
           *
           * `cash` is a note in the box. `card` is the machine standing beside the
           * till — the customer has already tapped it, and what the till is being
           * told is that the sale is settled, not asked to settle it.
           *
           * That distinction is the whole of this feature. Sentrello does not drive
           * a card reader, and offering a payment link to somebody holding a card at
           * a counter would be worse than refusing. But nearly every small shop has
           * a standalone terminal, and a till that cannot record what it took is a
           * till that cannot be used: seven in ten sales would have nowhere to go.
           */
          const method = asText(body.method, "method", "cash");
          if (method !== "cash" && method !== "card") {
            return c.json(
              { error: "the counter takes cash, or a card on the terminal" },
              400,
            );
          }
          // Each kept in a 32-bit column, so a slip of the keypad past it is
          // a 400 naming the figure rather than the database's 500.
          // And none of them under nought: a tip of minus two dollars was
          // quietly a tip of nothing, and the till was told it had worked.
          const cardAsked = noughtOrMore(
            asStoredCentsOrNothing(body.cardCents, "cardCents"),
            "cardCents",
          );
          const tenderedAsked = noughtOrMore(
            asStoredCentsOrNothing(body.tenderedCents, "tenderedCents"),
            "tenderedCents",
          );
          const tipAsked =
            noughtOrMore(
              asStoredCentsOrNothing(body.card?.tipCents, "card.tipCents"),
              "card.tipCents",
            ) ?? 0;

          /*
           * The one that must never happen twice.
           *
           * A queue draining after an outage can send the same tender again, and
           * taking a customer's money twice for one coffee is the worst thing this
           * module can do. The payment event is already keyed per ticket, which
           * stops the *posting* repeating; this stops a second order being placed
           * and a second lot of stock being taken with it.
           */
          const done = await once(
            orgId,
            body.operationId,
            "tender",
            ticket.id,
            async () => {
              /*
               * Inside the wrapper, deliberately.
               *
               * A tender closes its ticket, so a replay arrives at a ticket that is no
               * longer open — and a status check in front of the wrapper refuses it
               * before the wrapper can recognise it. That is the ordinary case after an
               * outage, not an edge one: the queue drains, the first send worked, the
               * second is told the ticket is closed and a till concludes the sale
               * failed.
               */
              if (ticket.status !== "open") {
                return { failed: "that ticket is closed", status: 409 };
              }
              if (!ticket.checkoutToken) {
                return { failed: "nothing has been rung up", status: 400 };
              }
              const way = await wayOf(orgId, ticket);
              const noCustomer = waitingForACustomer(ticket, way);
              if (noCustomer) return { failed: noCustomer, status: 409 };

              const api = shop();
              const checkout = await api.checkoutByToken(
                orgId,
                ticket.checkoutToken,
              );
              if (!checkout)
                return { failed: "that cart has gone", status: 409 };

              /*
               * Whatever was taken off before anybody paid.
               *
               * Read here rather than at the moment it was given, because a
               * discount on an open ticket has moved no money yet: nothing posts
               * until the sale completes, and a sale that is voided instead leaves
               * the books untouched.
               */
              const relief = await reliefFor(orgId, ticket.id);

              /*
               * The shares, where this bill has been split.
               *
               * Read before anything is placed, because what happens below depends
               * on whether this payment finishes the bill or only part of it.
               */
              const parts = await partsOf(orgId, ticket.id);
              const share = body.partId
                ? parts.find((row) => row.id === body.partId)
                : null;
              if (body.partId && !share) {
                return {
                  failed: "that is not a share of this bill",
                  status: 404,
                };
              }
              if (share && share.status === "settled") {
                return { failed: "that share is already paid", status: 409 };
              }
              /*
               * A split bill is paid share by share, so a payment that names none
               * is a till that has not been told the bill was split — refused
               * rather than taking the whole amount off whoever is standing there.
               */
              if (parts.length > 0 && !share) {
                return {
                  failed: "this bill is split — say which share is being paid",
                  status: 409,
                };
              }

              /*
               * Placed once, by whoever pays first.
               *
               * An ordinary sale places its order here and that is the end of it.
               * A split bill comes through this handler several times, and the
               * order belongs to the sale rather than to the payment — placing it
               * again for the second share would claim the stock twice and leave
               * the first order orphaned. So the first share through writes
               * `orderId` onto the ticket and everyone after it finds it there.
               *
               * The goods are claimed when the first person pays rather than when
               * the last one does, which is also the truer account: the table has
               * eaten, and the stock went when the kitchen plated it.
               */
              const existingOrderId = ticket.orderId;

              /*
               * The kitchen hears about it before the money is posted.
               *
               * A counter type has no Send button and should not need one: a coffee
               * paid for at a till is a coffee ordered, and asking somebody to press
               * two buttons for one sale is how a queue backs up. A table has
               * usually fired already and this is a no-op; where it is not — the
               * last round rung and paid in one move — firing it here is still the
               * right answer.
               *
               * Before `placeOrder`, so the chit keys on basket lines and is carried
               * onto the order by `relabelLines` below with everything else that
               * does. Only for the first payer, because a bill split ten ways must
               * not ring the kitchen ten times.
               */
              if (!existingOrderId && (await firesToKitchen(orgId, ticket))) {
                await fireOutstanding(orgId, ticket, {
                  userId: c.get("session").user.id,
                });
              }

              const placed = existingOrderId
                ? null
                : await api.placeOrder(checkout);
              if (placed && "error" in placed) {
                return { failed: placed.error, status: 409 };
              }
              if (placed) {
                await db
                  .update(tickets)
                  .set({ orderId: placed.order.id })
                  .where(eq(tickets.id, ticket.id));
                /*
                 * Who it was for, onto the order, before it is paid: Shop links a
                 * paid order to a contact by its email, and a counter sale has
                 * none, so without this the customer the till insisted on would
                 * stop at the ticket.
                 */
                if (ticket.contactId) {
                  await api.setOrderContact(
                    orgId,
                    placed.order.id,
                    ticket.contactId,
                  );
                }
              }
              const orderId = existingOrderId ?? placed?.order.id;
              if (!orderId)
                return { failed: "the sale could not be started", status: 409 };

              /*
               * The choices and the note follow the line onto the order.
               *
               * They were written against the *basket* line, because that is the
               * only line that exists while a ticket is open. Placing the order
               * copies every basket line into an order line with a new id, and the
               * receipt is built from those — so without this, every modifier and
               * every note vanished at the moment somebody paid, which is the one
               * moment they have to survive.
               *
               * The kitchen's chits key on the same line id and so follow in the
               * same call. They were nearly missed: the loop that used to live here
               * named one table, and a second table keying on a line id is exactly
               * the kind of thing that gets found a month later by a pass showing
               * an order nobody can match to a sale.
               */
              await relabelLines(
                orgId,
                ticket.id,
                (placed?.view.lines ?? []).flatMap((was, i) => {
                  const now = placed?.lines[i];
                  return now ? [{ was: was.id, now: now.id }] : [];
                }),
              );

              /*
               * Two figures, and keeping them apart is the point.
               *
               * `total` is what the goods cost and is what Shop posts as the sale,
               * because that is what was sold. `due` is what the customer hands
               * over. The difference is the discount and the comp, and each lands
               * in its own account below rather than quietly shrinking revenue.
               */
              /*
               * The order, from wherever it came from.
               *
               * One shape whether it was just placed or is being read back by the
               * second person to pay, so nothing below has to know which. A share
               * paying second reads the figures rather than re-pricing a basket
               * that has already become an order.
               */
              const read = placed
                ? null
                : await api.orderWithLines(orgId, orderId);
              const order = placed
                ? {
                    id: placed.order.id,
                    number: placed.order.number,
                    totalCents: placed.order.totalCents,
                    taxCents: placed.order.taxCents,
                  }
                : read
                  ? {
                      id: orderId,
                      number: read.order.number,
                      totalCents: read.order.totalCents,
                      taxCents: read.order.taxCents,
                    }
                  : null;
              if (!order) return { failed: "that sale has gone", status: 409 };

              const total = order.totalCents;
              const due = total - relief.discountCents - relief.compCents;
              if (due < 0) {
                return {
                  failed: "more has been taken off this sale than it is worth",
                  status: 409,
                };
              }
              /*
               * How the sale was settled, and the one rule that keeps cash and card
               * both correct on the same basket: **the card takes its exact share
               * first, and only what is left to settle in coins is rounded.**
               *
               * Where the smallest coin has gone — Canada since 2013, seven euro
               * states, and now arguably the United States — a cash total cannot
               * land on a cent that does not exist. A card total can, and does. So
               * the same basket costs a card customer the exact figure and a cash
               * customer up to two cents more or less, simultaneously, and a split
               * payment is the case that catches an implementation that rounded the
               * total instead of the coins.
               */
              /*
               * What this payment is for: the bill, or one share of it.
               *
               * Everything below works on `owed`. For an ordinary sale that is the
               * whole bill and nothing changes; for a share it is that share's own
               * figure, worked out when the bill was split and written down then
               * rather than recomputed now — a discount given between the split and
               * the payment must not quietly move what somebody was told to pay.
               */
              const owed = share ? share.amountCents : due;

              const onCard = method === "card" ? owed : (cardAsked ?? 0);
              if (onCard < 0 || onCard > owed) {
                return {
                  failed: "that is not how this sale splits",
                  status: 400,
                  totalCents: owed,
                };
              }
              /*
               * If a reader took the money, the two figures have to agree.
               *
               * `collect` names an amount from the basket before the order is
               * placed; this is worked out from the order itself. They are meant
               * to be the same number and all but always are — a line added
               * between the two is the way they come apart, and the ticket is
               * locked against that while an attempt is live.
               *
               * All but always is not the standard to hold here. On a mismatch the
               * sale does not settle: the payment exists at the processor, nothing
               * reaches the books, and the cashier is told both figures and asked
               * to refund and ring it again. Posting at whatever the card happened
               * to take is the one thing a double-entry ledger must never be
               * talked into, and finding out hours later on a cash-up is finding
               * out after the customer has gone.
               */
              const collected = await collectedFor(orgId, ticket.id);
              if (collected && collected.amountCents !== onCard) {
                return {
                  failed:
                    `the reader took ${collected.amountCents} for a sale worth ` +
                    `${onCard}. Refund it on the reader and ring it again.`,
                  status: 409,
                  totalCents: owed,
                };
              }

              const cashDue = owed - onCard;
              const place = await api.shopPlace(orgId);
              const increment = await roundingIncrement(orgId, place.country);
              /*
               * Rounded here and nowhere else. Not the lines, not the tax: both
               * Canada's guidance and the euro convention say items and taxes are
               * tabulated in their exact amount and only the final cash figure
               * moves, and a till that rounded a line would charge a different
               * price for the same coffee depending on what else was on the ticket.
               */
              const cashTaken = roundCash(cashDue, increment);
              const roundingCents = cashTaken - cashDue;

              /*
               * A card takes the exact amount. Somebody does not hand a terminal
               * fifty dollars for a twelve dollar bag and wait for change, so a
               * `tenderedCents` sent for a sale with no cash half is a till sending
               * something it should not and is ignored rather than obeyed.
               */
              const tendered =
                cashTaken === 0 ? 0 : (tenderedAsked ?? cashTaken);
              if (tendered < cashTaken) {
                /*
                 * Refused after the order exists, which is deliberate: the order is
                 * written before money is taken everywhere else in this product, and a
                 * counter is no different. The ticket stays open and the sale can be
                 * completed with the rest of the money.
                 */
                return {
                  failed: "that is less than the total",
                  status: 400,
                  totalCents: cashTaken + onCard,
                };
              }
              const settledBy =
                onCard > 0 && cashTaken > 0
                  ? "split"
                  : onCard > 0
                    ? "card"
                    : "cash";

              /*
               * Whether this payment finishes the bill.
               *
               * For an ordinary sale, always. For a share, only when every other
               * share is already settled — the sale posts once, for the whole
               * amount, however many people paid it. Ten people paying a tenth
               * each is one sale in the books and ten rows in `bill_parts`, which
               * is the difference between a ledger that balances and one that
               * shows ten sales of a tenth.
               */
              const lastToPay =
                !share ||
                parts.every(
                  (row) => row.id === share.id || row.status === "settled",
                );

              const applied = lastToPay
                ? await api.applyPaymentEvent(orgId, {
                    reference: order.id,
                    status: "paid",
                    // Unique per ticket, so a till that sends the same tender twice — a
                    // double tap, a retried request — cannot post the sale twice. The
                    // method is in the name so a ledger entry says how it was taken.
                    // A split bill names itself rather than whichever share happened
                    // to pay last: one event per ticket either way, and "pos-cash"
                    // on a bill seven people put on cards would be a lie in the
                    // ledger's own description of itself.
                    eventId:
                      parts.length > 0
                        ? `pos-split:${ticket.id}`
                        : `pos-${settledBy}:${ticket.id}`,
                    // What the customer handed over, not what was rung up. The two
                    // differ by whatever was discounted or comped, and an order
                    // claiming the full amount was paid overstates the sale, the
                    // customer's spend, and what may later be refunded. The ledger is
                    // unaffected: Shop posts the sale at the price of the goods and
                    // the relief entry below takes the give-away back out of Till
                    // Discounts Clearing.
                    amountCents: due,
                    // What went on a card — every share's, for a split bill — so
                    // the card money waits for the payout and only the notes are
                    // Cash. Shop debited Cash for all of it, card or coins.
                    cardCents: share
                      ? parts
                          .filter(
                            (row) =>
                              row.id !== share.id && row.status === "settled",
                          )
                          .reduce((n, row) => n + (row.cardCents ?? 0), onCard)
                      : onCard,
                    // What was given away, which the relief entry below meets in
                    // Till Discounts Clearing rather than putting through Cash.
                    reliefCents: relief.discountCents + relief.compCents,
                  })
                : { applied: true as const, reason: undefined };
              if (!applied.applied) {
                return {
                  failed: applied.reason ?? "the sale could not be completed",
                  status: 409,
                };
              }

              /*
               * The goods go over the counter now.
               *
               * Placing the order only claimed them — right for a warehouse, where
               * they sit on a shelf until somebody packs a parcel, and wrong for a
               * counter, where the customer is already walking out with them. Left
               * unfulfilled the stock stayed allocated for ever: the shelf had four
               * candles and the report said eight, and counting them again would
               * never have reconciled the two.
               *
               * Silently, because "your order has been despatched" is a strange
               * thing to email somebody standing in front of you holding it — and a
               * counter sale has no address to send it to anyway.
               */
              if (lastToPay) {
                await api.fulfil(orgId, order.id, {
                  userId: c.get("session").user.id,
                  notify: false,
                });
              }

              /*
               * The drawer hears about cash and nothing else.
               *
               * A card sale is real money and it is not in the box: it is at the
               * processor, on its way to a bank statement somebody else is already
               * keeping a record of. Crediting the drawer for it would make every
               * shift close short by exactly the day's card takings, and the person
               * counting notes would be hunting for money that was never there.
               *
               * The ledger is told either way, by Shop, and its cash account holds
               * both — which is why `expectedCents` is computed from the drawer's
               * own events rather than from the books. The two answer different
               * questions and both are right.
               *
               * Only the total goes in. The change came straight back out of the
               * same box and never belonged to the business.
               */
              if (cashTaken > 0) {
                // What went in the box, which is the rounded figure and not what
                // the sale was worth. A drawer reconciles against the notes and
                // coins that are in it.
                await recordCash(
                  orgId,
                  c.get("session").user.id,
                  "sale",
                  cashTaken,
                  {
                    ticketId: ticket.id,
                  },
                );
              }

              /*
               * And the two entries Shop cannot post, because Shop was not told
               * about them: it sold the goods at the price of the goods.
               *
               * Discount: Dr Sales Discounts and its share of Tax Payable, Cr Till
               * Discounts Clearing. Comp: Dr Comps and Staff Meals, Cr the same.
               * The sale debited the clearing account with what was given away,
               * so the two meet there and Cash never moves by a discount.
               *
               * Cash then stands at what was actually handed over, income at what
               * was earned, and both give-aways are their own line in the P&L
               * rather than an unexplained dip in takings.
               */
              const discountTaxCents = taxShareOf(
                relief.discountCents,
                total,
                order.taxCents,
              );
              if (await postingAllowed(orgId, ticket.sandbox)) {
                await postRelief(
                  orgId,
                  ticket,
                  { ...relief, discountTaxCents },
                  { orderId: order.id },
                );
                /*
                 * And the cents the coins could not express.
                 *
                 * Shop has debited Cash with what the sale was worth; the customer
                 * handed over something up to two cents away from it. Without this
                 * entry the Cash account and the box disagree — by two cents, then
                 * by four, and by the end of a year by a figure somebody spends an
                 * afternoon looking for.
                 */
                await postRounding(orgId, ticket, roundingCents);
              }

              /*
               * Which shift this belonged to, cash or card.
               *
               * A card sale never touches the drawer's events, so without this the
               * cash-up could say what somebody took in notes and nothing at all
               * about what they put through the machine.
               */
              const drawer = await openDrawerFor(
                orgId,
                c.get("session").user.id,
              );

              /*
               * The share, written down as paid.
               *
               * Each one carries how it was taken and which drawer took it,
               * because the whole point of a split is that different people pay
               * different ways — three in cash on one till and seven on a card is
               * a cash-up that has to know which three.
               */
              if (share) {
                await db
                  .update(billParts)
                  .set({
                    status: "settled",
                    tenderMethod: settledBy,
                    cashCents: cashTaken,
                    cardCents: onCard,
                    roundingCents,
                    drawerId: drawer?.id ?? null,
                    settledAt: new Date(),
                  })
                  .where(eq(billParts.id, share.id));
              }

              /*
               * The ticket closes when nothing is left to pay.
               *
               * A bill split ten ways stays open through nine payments, which is
               * the state a part-paid table actually is in: somebody has gone to
               * the cashpoint, somebody is still deciding. The till can say who
               * has paid and who has not, because every share says so itself.
               *
               * The figures on the ticket are the bill's, not this payment's: cash
               * and card are summed across every share, so a ticket paid three in
               * cash and seven on cards reports both and the two add up to what
               * the bill was worth.
               */
              if (lastToPay) {
                const settled = share
                  ? [
                      ...parts.filter((row) => row.id !== share.id),
                      {
                        ...share,
                        cashCents: cashTaken,
                        cardCents: onCard,
                        roundingCents,
                      },
                    ]
                  : [];
                const sum = (
                  pick: (row: {
                    cashCents: number | null;
                    cardCents: number | null;
                    roundingCents: number | null;
                  }) => number | null,
                ) =>
                  settled.reduce(
                    (running, row) => running + (pick(row) ?? 0),
                    0,
                  );

                await db
                  .update(tickets)
                  .set({
                    status: "closed",
                    /*
                     * Closed as far as money goes, whatever the way of selling:
                     * the sale is posted and the drawer has it. Where paying does
                     * not end it — a delivery still out, a tab still at the table —
                     * it stays on the open list until somebody ends it.
                     */
                    awaitingClose: way ? !way.closesOnPayment : false,
                    orderId: order.id,
                    tenderMethod: share ? "split-bill" : settledBy,
                    drawerId: drawer?.id ?? null,
                    paidCents: due,
                    cashCents: share ? sum((row) => row.cashCents) : cashTaken,
                    cardCents: share ? sum((row) => row.cardCents) : onCard,
                    roundingCents: share
                      ? sum((row) => row.roundingCents)
                      : roundingCents,
                    discountTaxCents,
                    closedAt: new Date(),
                  })
                  .where(eq(tickets.id, ticket.id));
              }

              /*
               * What the machine said, kept so the day can be reconciled.
               *
               * After the ticket is closed and deliberately outside anything that
               * could refuse the sale: this is a record *of* a payment that has
               * already happened, and a till that threw away a completed sale
               * because its note about the card would not save would be trading
               * money for bookkeeping.
               *
               * `onConflictDoNothing` on the claimed reference. A terminal
               * replaying its queue presents the same authorisation again, and the
               * second one is the same payment — recognised rather than written
               * down twice as two.
               */
              /*
               * A payment the till drove records itself, with no slip to key in:
               * the processor's reference is the one it already gave us, and
               * `source` says it came from a reader rather than off a printed
               * slip — which is what tells the two apart on a batch report.
               */
              if (onCard > 0 && collected?.reference) {
                await db
                  .insert(cardPayments)
                  .values({
                    organizationId: orgId,
                    ticketId: ticket.id,
                    source: "stripe",
                    reference: collected.reference,
                    amountCents: onCard,
                    readerId: collected.readerId,
                  })
                  .onConflictDoNothing();
              } else if (onCard > 0 && body.card?.reference) {
                const four = asText(
                  body.card.lastFour,
                  "card.lastFour",
                ).replace(/\D/g, "");
                await db
                  .insert(cardPayments)
                  .values({
                    organizationId: orgId,
                    ticketId: ticket.id,
                    source: "terminal",
                    reference: body.card.reference,
                    brand: body.card.brand ?? null,
                    // Four digits or nothing. A machine that prints six is not
                    // giving us the last four, and half a number on a receipt is
                    // worse than none.
                    lastFour: four.length === 4 ? four : null,
                    authCode: body.card.authCode ?? null,
                    amountCents: onCard,
                    tipCents: tipAsked,
                  })
                  .onConflictDoNothing();
              }

              /*
               * The tip, which is not part of the sale and never was.
               *
               * The machine took the bill plus whatever was added on it, so the
               * business is now holding money it owes the person who served the
               * table. `pos.card_payments.tip_cents` has recorded that figure since
               * card slips were added and nothing read it — the sale posted, the tip
               * did not, and the acquirer settled the pair into the bank. A
               * reconciliation off by the night's tips every night is one a business
               * stops attempting.
               *
               * Inside the idempotency wrapper, so a queue draining twice does not
               * credit somebody twice; keyed on the row's own id in the ledger, so
               * the posting cannot double either. Per share, because ten people
               * paying one bill can leave ten different tips.
               */
              const tipCents = tipAsked;
              if (tipCents > 0) {
                await recordTip(orgId, ticket, {
                  amountCents: tipCents,
                  tendering: c.get("session").user.id,
                  drawerId: drawer?.id ?? null,
                  billPartId: share?.id ?? null,
                });
              }

              return {
                order: {
                  id: order.id,
                  number: order.number,
                  totalCents: total,
                },
                method: settledBy,
                /** What the sale was worth: the total, less mercy. */
                dueCents: due,
                discountCents: relief.discountCents,
                compCents: relief.compCents,
                /** And what was actually handed over, which the coins decide. */
                cashCents: cashTaken,
                cardCents: onCard,
                roundingCents,
                payableCents: cashTaken + onCard,
                // What to hand back, worked out here rather than in somebody's head
                // at the end of a long shift. A card takes the exact amount, so
                // there is never change from one — and a till that offered some
                // would have somebody opening the drawer for no reason.
                changeCents: cashTaken > 0 ? tendered - cashTaken : 0,
              };
            },
            body,
          );

          if ("failed" in done.result) {
            return c.json(
              { error: done.result.failed },
              (done.result.status as 400 | 409) ?? 400,
            );
          }

          /*
           * And the box opens, if there is a box and cash went in it.
           *
           * A drawer is wired to the back of the receipt printer, so the kick goes
           * out the same socket a receipt would — which is why this is here and not
           * in the drawer module: that module records what is in the box, and this
           * is the solenoid.
           *
           * Not on a replay. A queue draining after an outage sends the same tender
           * again, and a drawer that springs open on its own is the one thing on a
           * counter nobody can explain away. A cashier whose drawer did not open has
           * the no-sale press, which is logged, which is the right way round.
           *
           * Not on a card either. There is no change to give from a card, and a
           * drawer that opens for every tap is a drawer that spends the day open.
           */
          let drawerOpened: boolean | null = null;
          if (!done.replayed && done.result.cashCents > 0) {
            const printer = await receiptPrinterFor(orgId, ticket.terminalId);
            const pin = printer?.drawerPin;
            if (printer && (pin === 2 || pin === 5)) {
              const kicked = await deliver(printer, {
                kind: "drawer",
                body: "",
                cut: false,
                drawerPin: pin,
              });
              /*
               * Null when it is only on its way. A polling printer opens the drawer
               * within a poll and the till must not claim it already happened — the
               * cashier is looking at the box.
               */
              drawerOpened =
                kicked.ok && "queued" in kicked && kicked.queued
                  ? null
                  : kicked.ok;
            }
          }

          /*
           * The same order number and the same change, every time it is asked.
           * A second, differently-worded answer leaves somebody at a counter
           * holding two figures and no way to know which the customer was given.
           */
          return c.json({
            ...done.result,
            drawerOpened,
            replayed: done.replayed,
          });
        },
      ),
  );
}
