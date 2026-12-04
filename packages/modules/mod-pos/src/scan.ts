import {
  activeOrganizationId,
  requirePermission,
  requireSession,
} from "@sentrello/auth/hono";
import type { ModuleContext } from "@sentrello/module-sdk";
import type { ModuleOnly } from "./helpers";
import { shop } from "./shop-api";

/**
 * A scanner, which is a keyboard that types very fast and presses Enter.
 *
 * That is the whole of the hardware story and the reason this is a small file:
 * every counter scanner sold is a USB HID device in keyboard-wedge mode, so
 * nothing has to be driven, installed or paired. What the till needs is one
 * question — "what is this code?" — and somewhere for the answer to go.
 *
 * **The code is not the SKU.** A SKU is the shop's own name for a thing,
 * meaningful inside one business. A barcode is the manufacturer's, printed on
 * the packet, the same in every shop in the country. A product routinely has
 * both and they are rarely equal, which is why `shop.shop_variants` grew a
 * column rather than the till reading the one that was already there.
 *
 * **A miss is the common case and is not an error.** Somebody at a counter
 * scans a loyalty card, a delivery note, a book, the back of their hand. 200
 * with nothing found, so the till shows "nothing matched that" and keeps the
 * queue moving; a 404 would have the screen draw a failure for a thing that
 * happens twenty times a day.
 */
export function registerScan(ctx: ModuleContext, moduleOnly: ModuleOnly) {
  ctx.app.get(
    "/api/pos/scan",
    moduleOnly,
    requireSession(),
    requirePermission({ pos: ["read"] }),
    async (c) => {
      const organizationId = activeOrganizationId(c.get("session"));
      if (!organizationId) return c.json({ error: "no organization" }, 400);

      /*
       * Whitespace out, and a length bound.
       *
       * A wedge occasionally sends a trailing space, and a code that differs by
       * one would not match tomorrow. The bound is not validation — there are
       * five symbologies a counter meets and a shop prints its own labels for
       * loose goods — it is only a refusal to hash a megabyte somebody pasted.
       */
      const code = (c.req.query("code") ?? "").replace(/\s+/g, "").slice(0, 64);
      if (!code) return c.json({ error: "nothing was scanned" }, 400);

      const found = await shop().variantByBarcode(organizationId, code);
      if (!found) return c.json({ code, found: null });

      /*
       * Shaped like a line the till is about to ring, not like a variant.
       *
       * The screen's own `ringUp` wants a product id, a variant id and a price;
       * handing it a database row would make it translate, and a translation in
       * a screen is a place two shapes can drift. The name is joined up here for
       * the same reason a receipt's is: "Latte — Large" is one thing at a
       * counter.
       */
      return c.json({
        code,
        found: {
          productId: found.product.id,
          variantId: found.variant.id,
          name: found.variant.name
            ? `${found.product.name} — ${found.variant.name}`
            : found.product.name,
          priceCents: found.variant.priceCents,
          sku: found.variant.sku,
        },
      });
    },
  );
}
