import {
  activeOrganizationId,
  requirePermission,
  requireSession,
} from "@sentrello/auth/hono";
import { and, db, eq } from "@sentrello/db";
import { asFlag } from "@sentrello/db/request-values";
import type { ModuleContext, RouteContext } from "@sentrello/module-sdk";
import { posSettingsFor } from "./adjustments";
import { serviceCharge } from "./gratuity";
import type { ModuleOnly } from "./helpers";
import { tickets } from "./schema";
import { type ShopCheckout, shop } from "./shop-api";

/**
 * Putting a mandatory charge on a bill, and taking it off again.
 *
 * The till decides *whether* a charge applies — the policy, the party size and
 * the disclosure are its business. What the charge is a percentage *of* is
 * Shop's, because only Shop knows what the goods come to after a discount. So
 * this route hands over a rate and the wording, and never an amount.
 *
 * A manager can take one off. A table that complains about an automatic
 * gratuity is a conversation that ends with somebody removing it, and a till
 * that could not would send them to the owner's laptop.
 *
 * **The party size is not set here.** The till sends it when the bill is opened
 * and `pos.tickets.guests` has carried it since the floor plan shipped — a
 * second route for the same fact would be two places to change it and two
 * answers when they disagreed. `applyPolicy` is exported for the ticket handler
 * to call where the number actually arrives.
 */
export function registerServiceCharge(
  ctx: ModuleContext,
  moduleOnly: ModuleOnly,
) {
  const ticketFor = async (orgId: string, id: string) => {
    const [row] = await db
      .select()
      .from(tickets)
      .where(and(eq(tickets.id, id), eq(tickets.organizationId, orgId)))
      .limit(1);
    return row ?? null;
  };

  /**
   * Take the charge off, or put it back on.
   *
   * `off` is a manager's decision, which is why it asks for `pos:manage`
   * rather than the permission that sells: removing a disclosed charge is
   * giving money away, and the business decides who may.
   */
  ctx.app.put(
    "/api/pos/tickets/:id/service-charge",
    requireSession(),
    requirePermission({ pos: ["manage"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const ticket = await ticketFor(orgId, c.req.param("id") ?? "");
      if (!ticket) return c.json({ error: "not found" }, 404);
      if (ticket.status !== "open") {
        return c.json({ error: "that bill is closed" }, 409);
      }

      const body = (await c.req.json().catch(() => ({}))) as Record<
        string,
        unknown
      >;
      const checkout = ticket.checkoutToken
        ? await shop().checkoutByToken(orgId, ticket.checkoutToken)
        : null;
      if (!checkout) return c.json({ error: "that bill has gone" }, 409);

      if (!asFlag(body.on, "on", true)) {
        await shop().setServiceCharge(checkout, null);
        return c.json({ serviceCharge: null });
      }

      const applied = await applyPolicy(orgId, checkout, ticket.guests);
      if (!applied) {
        return c.json(
          {
            error:
              "no service charge applies — check it is switched on, has wording, and that the party is big enough",
          },
          400,
        );
      }
      return c.json({ serviceCharge: applied });
    },
  );
}

/**
 * Apply the business's policy to one bill, and return what it decided.
 *
 * Takes the checkout rather than looking one up. The caller always has it —
 * ringing a line up needs it, and so does the route that removes a charge — and
 * re-reading the ticket to find its token was how the first version of this
 * quietly did nothing: the token is not on the row at the moment a line lands,
 * so the lookup returned null, `applyPolicy` gave up, and a party of six was
 * charged nothing with no error anywhere.
 *
 * The policy says yes or no; this writes the rate and the words that were
 * disclosed onto the bill, which is what the sale is priced and printed from.
 */
export async function applyPolicy(
  orgId: string,
  checkout: ShopCheckout,
  guests: number | null,
): Promise<{ bp: number; note: string } | null> {
  const settings = await posSettingsFor(orgId);

  const view = await shop().viewCheckout(checkout);
  const goods = view
    ? view.lines.reduce((n, l) => n + l.quantity * l.unitPriceCents, 0)
    : 0;

  /*
   * Asked of the policy with the figures it needs, and what comes back is used
   * for its *decision* rather than its amount.
   *
   * `serviceCharge` works out a number so it can refuse a bill of nothing, and
   * that number is thrown away here on purpose: Shop prices the charge off the
   * post-discount subtotal, which this side cannot see. Two places working out
   * one figure is how they come to disagree.
   */
  const decided = serviceCharge(
    {
      enabled: settings.serviceChargeEnabled,
      bp: settings.serviceChargeBp,
      minGuests: settings.serviceChargeMinGuests,
      note: settings.serviceChargeNote,
      taxable: settings.serviceChargeTaxable,
    },
    { subtotalCents: goods, guests },
  );
  if (!decided) {
    await shop().setServiceCharge(checkout, null);
    return null;
  }

  const set = await shop().setServiceCharge(checkout, {
    bp: settings.serviceChargeBp,
    note: decided.note,
  });
  if ("error" in set) return null;
  return { bp: settings.serviceChargeBp, note: decided.note };
}
