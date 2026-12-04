/*
 * Loaded for its side effect: this module says which of its tables are
 * evidence of money and which are not, before it registers a policy that
 * sweeps one. `addRetention` refuses a table no repository has placed.
 */
import "./classification";
import {
  defineMiddleware,
  defineModule,
  publicBodyLimit,
} from "@sentrello/module-sdk";
import { registerAnalytics } from "./analytics";
import { registerConversions } from "./conversions";
import { registerLinks } from "./links";
import { registerLinksOnboarding } from "./onboarding";
import { registerPrivacy } from "./privacy";
import { registerQr } from "./qr";
import { registerRedirect } from "./redirect";
import { customers } from "./schema";
import { registerLinksSummary } from "./summary";
import { registerWebhooks } from "./webhooks";

/**
 * Short links, and what became of the people who followed them.
 *
 * A module bought on its own rather than a feature of the paid tier. It rode
 * with Pro until 2026-09-12 and shares nothing with it: `pro-core` is the paid
 * half of CRM, invoicing and the books, while this is a public redirect service
 * with a database behind it. Selling it separately is what that difference was
 * always saying — a business's marketing links should not come and go with its
 * accounting features.
 *
 * The migration ledger keeps its old name. It is a table on instances that
 * already ran these migrations, and renaming it would present an empty ledger
 * to the migrator, which would then try to create tables that are already
 * there.
 *
 * **The whole of the value is the third number.** A shortener counts clicks.
 * This follows a person from the click to signing up to buying, so the answer
 * to "was that campaign worth running" is money rather than traffic.
 */
export default defineModule({
  id: "links",
  tier: "module",
  ui: `${import.meta.dir}/../ui/index.js`,
  migrations: {
    dir: `${import.meta.dir}/../drizzle`,
    table: "__drizzle_migrations_pro_links",
  },
  register(ctx) {
    // What names a CRM contact, so a merge moves it and a delete asks.
    ctx.registerContactLink?.({
      id: "customers",
      table: customers,
      contact: customers.contactId,
      organization: customers.organizationId,
      one: "referred customer",
      onDelete: "unlink",
    });
    /*
     * How much a stranger may post, on every public door this module opens.
     *
     * The server's own ceiling is sized for the one feature that legitimately
     * wants half a gigabyte — reading an archive back in, behind a session and a
     * permission. Everything here is a form: a few hundred bytes, from a caller
     * with no account. Counted off the stream rather than taken from
     * `content-length`, which is a claim by the sender.
     */
    for (const doors of ["/l/*", "/:key"]) {
      ctx.app.use(doors, publicBodyLimit());
    }

    registerLinksOnboarding(ctx);
    registerLinksSummary(ctx);

    ctx.registerNav({
      id: "links",
      label: "Links",
      icon: "link",
      order: 45,
      group: "Marketing",
      requires: { links: ["read"] },
    });
    for (const page of [
      { id: "links-list", label: "Links", icon: "link" },
      { id: "links-analytics", label: "Analytics", icon: "chart" },
      { id: "links-settings", label: "Domains and tracking", icon: "settings" },
    ].entries()) {
      ctx.registerNav({
        ...page[1],
        // Fractions of the parent's own order, so these sort beside it rather
        // than among another module's small numbers.
        order: 45 + (page[0] + 1) / 100,
        parent: "links",
        group: "Marketing",
        requires: { links: ["read"] },
      });
    }

    for (const action of ["read", "create", "update", "delete", "domains"]) {
      ctx.registerPermission(`links:${action}`);
    }

    /**
     * Checked per request as well as at load.
     *
     * The loader already refuses this bundle on an unentitled instance — that
     * is the first layer. This is the second: a licence can lapse while the
     * process is running, and the moment it does these endpoints should stop
     * existing rather than answer until the next restart. 404 rather than
     * 403, so an unlicensed instance looks the same as one that never had
     * the bundle.
     *
     * The redirect routes do not take this middleware: `/:key` matches every
     * single-segment path on the instance, and a 404 there would swallow
     * `/healthz` and the application's own screens. On a lapsed instance they
     * decline via `next()` instead — the same falling-through an instance
     * that never loaded this bundle would do.
     *
     * The predicate is the loader's own: the module's id. If this bundle
     * ever gains `includedWith`, this check gains it too, or the routes of a
     * paying customer vanish while their licence stands.
     */
    const moduleOnly = defineMiddleware(async (c, next) => {
      if (!ctx.entitled({ module: "links" })) return c.notFound();
      await next();
    });

    registerLinks(ctx, moduleOnly);
    registerAnalytics(ctx, moduleOnly);
    registerConversions(ctx, moduleOnly);
    registerPrivacy(ctx, moduleOnly);
    registerWebhooks(ctx, moduleOnly);
    registerQr(ctx, moduleOnly);
    /**
     * Last, deliberately.
     *
     * It owns `/:key`, which matches anything with one segment. Registering it
     * before the module's own `/api/...` routes would be fine — Hono matches
     * on the whole path — but a later reader should not have to work that out,
     * and the ordering says what the risk is.
     */
    registerRedirect(ctx);
  },
});
