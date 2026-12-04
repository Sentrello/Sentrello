import { db, eq } from "@sentrello/db";
import type { ModuleContext } from "@sentrello/module-sdk";
import { domains, link } from "./schema";

/** Its own file, for the reason the other modules' are. */
export function registerLinksOnboarding(ctx: ModuleContext): void {
  /**
   * The domain comes first, and that is not the obvious order.
   *
   * A link made before there is a domain is a link on whatever host the
   * instance happens to answer on, which is not a name anybody wants on a
   * flyer — and short links are forever, so the ones made on day one are the
   * ones that cannot be changed later.
   */
  ctx.registerOnboarding({
    id: "links",
    label: "Short links",
    icon: "link",
    requires: { links: ["create"] },
    steps: [
      {
        id: "first-domain",
        label: "Add the short domain you want to use",
        detail:
          "Do this before making links. A short link is printed, pasted and forwarded, so the address it was born with is the one it keeps.",
        opens: "links-settings",
        done: async (orgId) => {
          const [row] = await db
            .select({ id: domains.id })
            .from(domains)
            .where(eq(domains.organizationId, orgId))
            .limit(1);
          return Boolean(row);
        },
      },
      {
        id: "first-link",
        label: "Make a link",
        detail:
          "Every click is counted, so a link on a flyer and the same link in an email answer separately for how the campaign went.",
        opens: "links-list",
        done: async (orgId) => {
          const [row] = await db
            .select({ id: link.id })
            .from(link)
            .where(eq(link.organizationId, orgId))
            .limit(1);
          return Boolean(row);
        },
      },
    ],
  });
}
