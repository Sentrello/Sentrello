import { mkdir, unlink, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  activeOrganizationId,
  requirePermission,
  requireSession,
} from "@sentrello/auth/hono";
import { and, asc, db, eq, schema } from "@sentrello/db";
import { asTextOrNothing } from "@sentrello/db/request-values";
import type { ModuleContext, RouteContext } from "@sentrello/module-sdk";
import {
  AVATAR_RULES,
  PRODUCT_IMAGE_RULES,
  processImage,
  uploadBodyLimit,
} from "@sentrello/module-sdk";
import type { ModuleOnly } from "./helpers";
import { shopMedia, shopProducts, shopSettings } from "./schema";
import { settingsFor } from "./settings";

/**
 * The two picture doors, limited while the body arrives.
 *
 * Counted off the stream at each rule's own cap, so a body past it is refused
 * before it is parsed into memory rather than after — `file.size` exists only
 * once the whole thing has been read. Registered ahead of the audit trail,
 * which reads a JSON body before any route runs: a limit placed on the route
 * itself then found the body already taken and answered 500.
 */
export function limitPictureUploads(ctx: ModuleContext): void {
  ctx.app.use(
    "/api/shop/products/:id/media",
    uploadBodyLimit(PRODUCT_IMAGE_RULES.maxBytes),
  );
  ctx.app.use(
    "/api/shop/settings/logo",
    uploadBodyLimit(AVATAR_RULES.maxBytes),
  );
}

/**
 * Product photographs.
 *
 * A shop is pictures. What arrives is a phone photograph or a camera file and
 * what is stored is a WebP this process produced — the platform's own image
 * pipeline does the work, which is also what makes an upload safe to serve
 * back: nothing survives being decoded to pixels and encoded again.
 *
 * Served without a session. Product photographs are what a storefront on
 * somebody else's domain puts in an `<img>` tag, and a picture that needs a
 * cookie is a picture that does not appear.
 */

const imagesDir = () =>
  join(resolve(process.env.SENTRELLO_DATA_DIR ?? "/data"), "shop-images");

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** What the logo upload writes: a uuid and the extension it was encoded as. */
const LOGO_FILE = /^[0-9a-f-]{36}\.webp$/i;

/**
 * The logo a storefront shows, as an address on this instance.
 *
 * The shop's own when it has one; otherwise the one on the business's default
 * invoice template — the same template, found the same way, that Invoicing
 * puts at the head of every bill, and served by Invoicing's own public route.
 * Null when neither exists, and the storefront shows the name alone.
 */
export async function shopLogo(orgId: string): Promise<string | null> {
  const settings = await settingsFor(orgId);
  if (settings.logoPath) return `/api/shop/logo/${settings.logoPath}`;
  const [template] = await db
    .select({
      id: schema.documentTemplates.id,
      logoPath: schema.documentTemplates.logoPath,
    })
    .from(schema.documentTemplates)
    .where(
      and(
        eq(schema.documentTemplates.organizationId, orgId),
        eq(schema.documentTemplates.isDefault, true),
      ),
    )
    .limit(1);
  return template?.logoPath ? `/share/template/${template.id}/logo` : null;
}

/** How many pictures one product may carry. */
const MAX_PER_PRODUCT = 12;

export function registerMedia(ctx: ModuleContext, moduleOnly: ModuleOnly) {
  ctx.app.post(
    "/api/shop/products/:id/media",
    requireSession(),
    requirePermission({ shop: ["update"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const id = c.req.param("id");
      if (!id || !UUID.test(id)) return c.json({ error: "not found" }, 404);

      const [product] = await db
        .select({ id: shopProducts.id })
        .from(shopProducts)
        .where(
          and(eq(shopProducts.id, id), eq(shopProducts.organizationId, orgId)),
        )
        .limit(1);
      if (!product) return c.json({ error: "not found" }, 404);

      const existing = await db
        .select({ id: shopMedia.id })
        .from(shopMedia)
        .where(eq(shopMedia.productId, product.id));
      if (existing.length >= MAX_PER_PRODUCT) {
        return c.json(
          { error: `a product can have ${MAX_PER_PRODUCT} pictures` },
          409,
        );
      }

      const form = await c.req.formData().catch(() => null);
      const file = form?.get("image");
      if (!(file instanceof File)) {
        return c.json({ error: "no image was sent" }, 400);
      }

      let processed: Awaited<ReturnType<typeof processImage>>;
      try {
        processed = await processImage(
          new Uint8Array(await file.arrayBuffer()),
          PRODUCT_IMAGE_RULES,
        );
      } catch (err) {
        if (err instanceof RangeError) {
          return c.json({ error: err.message }, 400);
        }
        throw err;
      }

      // Generated, never the uploaded name: nothing a caller sends should ever
      // decide where a file lands.
      const name = `${crypto.randomUUID()}.webp`;
      await mkdir(imagesDir(), { recursive: true });
      await writeFile(join(imagesDir(), name), processed.bytes);

      const [media] = await db
        .insert(shopMedia)
        .values({
          organizationId: orgId,
          productId: product.id,
          path: name,
          alt: asTextOrNothing(form?.get("alt"), "alt")?.trim() || null,
          width: processed.width,
          height: processed.height,
          position: existing.length,
        })
        .returning();
      return c.json({ media }, 201);
    },
  );

  ctx.app.delete(
    "/api/shop/media/:id",
    requireSession(),
    requirePermission({ shop: ["update"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const id = c.req.param("id");
      if (!id || !UUID.test(id)) return c.json({ error: "not found" }, 404);

      const [gone] = await db
        .delete(shopMedia)
        .where(and(eq(shopMedia.id, id), eq(shopMedia.organizationId, orgId)))
        .returning();
      if (!gone) return c.json({ error: "not found" }, 404);

      await unlink(join(imagesDir(), gone.path)).catch(() => {
        // The row is gone and the caller has been told. A file left behind is
        // tidier than a row pointing at nothing.
      });
      return c.json({ ok: true });
    },
  );

  /**
   * The picture itself.
   *
   * No session: this is an `<img src>` on somebody's storefront, which may be
   * on another domain entirely. What it gives away is a product photograph
   * from a public shop — and the id is a uuid rather than a number, so the
   * catalogue cannot be walked by counting.
   */
  ctx.app.get("/api/shop/media/:id", async (c: RouteContext) => {
    const id = c.req.param("id");
    if (!id || !UUID.test(id)) return c.notFound();

    const [media] = await db
      .select()
      .from(shopMedia)
      .where(eq(shopMedia.id, id))
      .limit(1);
    if (!media) return c.notFound();

    const file = Bun.file(join(imagesDir(), media.path));
    if (!(await file.exists())) return c.notFound();

    return new Response(file, {
      headers: {
        "content-type": "image/webp",
        // The name changes whenever the bytes do, so this can be cached hard.
        "cache-control": "public, max-age=31536000, immutable",
        "x-content-type-options": "nosniff",
        // Any site may show it. It is a product photograph in a public shop,
        // and a storefront is expected to live somewhere else.
        "access-control-allow-origin": "*",
      },
    });
  });

  /**
   * The shop's own logo, in place of the business's.
   *
   * Through the same pipeline as a product photograph, at a logo's size: what
   * is stored is a WebP this process encoded, never the file that was sent.
   */
  ctx.app.post(
    "/api/shop/settings/logo",
    requireSession(),
    requirePermission({ shop: ["update"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const form = await c.req.formData().catch(() => null);
      const file = form?.get("image");
      if (!(file instanceof File)) {
        return c.json({ error: "no image was sent" }, 400);
      }

      let processed: Awaited<ReturnType<typeof processImage>>;
      try {
        processed = await processImage(
          new Uint8Array(await file.arrayBuffer()),
          AVATAR_RULES,
        );
      } catch (err) {
        if (err instanceof RangeError) {
          return c.json({ error: err.message }, 400);
        }
        throw err;
      }

      const name = `${crypto.randomUUID()}.webp`;
      await mkdir(imagesDir(), { recursive: true });
      await writeFile(join(imagesDir(), name), processed.bytes);

      const was = (await settingsFor(orgId)).logoPath;
      await db
        .update(shopSettings)
        .set({ logoPath: name, updatedAt: new Date() })
        .where(eq(shopSettings.organizationId, orgId));
      if (was) await unlink(join(imagesDir(), was)).catch(() => {});
      return c.json({ logoUrl: await shopLogo(orgId) }, 201);
    },
  );

  /** Back to the business's own logo. */
  ctx.app.delete(
    "/api/shop/settings/logo",
    requireSession(),
    requirePermission({ shop: ["update"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const was = (await settingsFor(orgId)).logoPath;
      await db
        .update(shopSettings)
        .set({ logoPath: null, updatedAt: new Date() })
        .where(eq(shopSettings.organizationId, orgId));
      if (was) await unlink(join(imagesDir(), was)).catch(() => {});
      return c.json({ logoUrl: await shopLogo(orgId) });
    },
  );

  /**
   * The logo itself, for a storefront that may be on another domain.
   *
   * Only a name a shop's settings actually hold: the directory also keeps
   * product photographs, and this route answers for logos and nothing else.
   */
  ctx.app.get("/api/shop/logo/:file", async (c: RouteContext) => {
    const file = c.req.param("file") ?? "";
    if (!LOGO_FILE.test(file)) return c.notFound();
    const [owner] = await db
      .select({ organizationId: shopSettings.organizationId })
      .from(shopSettings)
      .where(eq(shopSettings.logoPath, file))
      .limit(1);
    if (!owner) return c.notFound();

    const stored = Bun.file(join(imagesDir(), file));
    if (!(await stored.exists())) return c.notFound();
    return new Response(stored, {
      headers: {
        "content-type": "image/webp",
        // A new upload is a new name, so this one never changes.
        "cache-control": "public, max-age=31536000, immutable",
        "x-content-type-options": "nosniff",
        "access-control-allow-origin": "*",
      },
    });
  });

  /** The order pictures appear in, set as a whole. */
  ctx.app.put(
    "/api/shop/products/:id/media/order",
    requireSession(),
    requirePermission({ shop: ["update"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const id = c.req.param("id");
      if (!id || !UUID.test(id)) return c.json({ error: "not found" }, 404);

      const body = (await c.req.json().catch(() => ({}))) as { ids?: unknown };
      const wanted = Array.isArray(body.ids)
        ? body.ids.filter((v): v is string => typeof v === "string")
        : [];

      const media = await db
        .select()
        .from(shopMedia)
        .where(
          and(eq(shopMedia.productId, id), eq(shopMedia.organizationId, orgId)),
        )
        .orderBy(asc(shopMedia.position));
      if (media.length === 0) return c.json({ error: "not found" }, 404);

      // Anything the caller left out keeps its place at the end, so a stale
      // list from a screen opened five minutes ago cannot lose a picture.
      const ordered = [
        ...wanted.filter((wantedId) => media.some((m) => m.id === wantedId)),
        ...media.filter((m) => !wanted.includes(m.id)).map((m) => m.id),
      ];
      for (const [position, mediaId] of ordered.entries()) {
        await db
          .update(shopMedia)
          .set({ position })
          .where(eq(shopMedia.id, mediaId));
      }
      return c.json({ ids: ordered });
    },
  );
}
