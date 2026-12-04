import {
  activeOrganizationId,
  requirePermission,
  requireSession,
} from "@sentrello/auth/hono";
import { and, db, eq } from "@sentrello/db";
import { configuredBaseUrl } from "@sentrello/db/base-url";
import { contentDisposition } from "@sentrello/module-sdk";
import type { ModuleContext, RouteContext } from "@sentrello/module-sdk";
import { renderSVG } from "uqr";
import type { ModuleOnly } from "./helpers";
import { domains, link as linkTable } from "./schema";

/**
 * The link as a picture, for the places a link cannot be clicked.
 *
 * A QR code is a short link for print — a poster, packaging, a table tent —
 * and the click row has distinguished a `qr` trigger since this module was
 * written. This is the other half: the image itself.
 *
 * SVG, deliberately. A QR code exists to be printed, and a vector scales to
 * a business card or a billboard from the same file, needs no raster encoder,
 * and weighs a kilobyte. The encoder is `uqr` (MIT, no dependencies of its
 * own) — the one thing here that must not be hand-rolled, because a subtly
 * wrong error-correction table is a code that scans on one phone in three.
 */

/** Medium error correction: survives a scuffed poster without bloating. */
const QR_OPTIONS = { ecc: "M" as const, border: 2 };

/**
 * What the code encodes: the short address, saying it was scanned.
 *
 * `?qr=1` is how the click row tells a printed code from a pasted link —
 * there is no other way to know, and a business that ran the same campaign
 * on a poster and in an email needs the two counted apart.
 */
export function qrTarget(
  key: string,
  domainHost: string | null,
  base: string,
): string {
  return domainHost
    ? `https://${domainHost}/${key}?qr=1`
    : `${base.replace(/\/$/, "")}/l/${key}?qr=1`;
}

/** The SVG for a target, in one place so a test can ask for the same one. */
export function qrSvg(target: string): string {
  return renderSVG(target, QR_OPTIONS);
}

export function registerQr(ctx: ModuleContext, moduleOnly: ModuleOnly) {
  ctx.app.get(
    "/api/links/:id/qr",
    requireSession(),
    requirePermission({ links: ["read"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const id = c.req.param("id") ?? "";
      const [found] = await db
        .select()
        .from(linkTable)
        .where(and(eq(linkTable.id, id), eq(linkTable.organizationId, orgId)))
        .limit(1);
      if (!found) return c.json({ error: "not found" }, 404);

      /**
       * The address on the code is the address people are served on: the
       * business's own domain where one is verified, and this instance's
       * `/l/` prefix otherwise. A code encoding an unverified domain would
       * print an address that answers nothing.
       */
      const [domain] = found.domainId
        ? await db
            .select()
            .from(domains)
            .where(eq(domains.id, found.domainId))
            .limit(1)
        : [];
      const host = domain?.verifiedAt ? domain.host : null;
      // Printed and read for years, so never a guessed address: a code for
      // `/l/key` alone opens nothing on a phone.
      const base = configuredBaseUrl();
      if (!host && !base) {
        return c.json(
          { error: "set this instance's address before printing a code" },
          409,
        );
      }

      return c.body(qrSvg(qrTarget(found.key, host, base ?? "")), 200, {
        "content-type": "image/svg+xml",
        // A file with the link's own name, for the person saving it to send
        // to a printer. An attachment, because an SVG opened as a page on our
        // origin is a document that can carry script; the screen draws it in
        // an `<img>`, which ignores the disposition and runs nothing.
        "content-disposition": contentDisposition(
          "attachment",
          `${found.key}-qr.svg`,
        ),
        "x-content-type-options": "nosniff",
        "content-security-policy":
          "default-src 'none'; style-src 'unsafe-inline'",
      });
    },
  );
}
