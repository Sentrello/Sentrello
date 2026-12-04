import { db, eq } from "@sentrello/db";
import type { ModuleContext } from "@sentrello/module-sdk";
import { documentFolders, documentShares, documents } from "./schema";

/** Its own file: a guard reads `index.ts` and takes an `id`/`label` pair for
 *  a nav entry, and an onboarding step is written in that shape. */
export function registerDocumentsOnboarding(ctx: ModuleContext): void {
  /**
   * What turns a disk into a filing cabinet.
   *
   * Storage is the module most likely to be used once and abandoned: a flat
   * pile of uploads is worse than the shared drive it replaced, and the
   * thing that makes it better — a share link somebody outside can open
   * without an account — is the feature nobody finds on their own.
   */
  ctx.registerOnboarding({
    id: "documents",
    label: "Keeping your files",
    icon: "files",
    requires: { documents: ["create"] },
    steps: [
      /*
       * This step used to say "Permissions are granted on folders, so the
       * shape you choose here is the shape of who can see what."
       *
       * That sold a feature that does not exist, on the first screen a new
       * business sees, and somebody would have built their filing around it.
       * The line below says the opposite, which is true today and better
       * heard on day one than discovered in month three.
       *
       * It describes TODAY, not a principle. The design note used to say
       * folder permissions would never be built; that was reversed on
       * 2026-09-30 under the parity rule — see `Modules/docs/documents-module.md`.
       * The objection it rested on was sound and survives: identity belongs
       * to the Users module and this module will never keep accounts, groups
       * or roles of its own. But an access list is not an identity system, so
       * record-level sharing is being built once in the SDK, keyed on
       * Users-module identities, with this module as its first caller.
       *
       * When that lands, this sentence has to change with it. A first-run
       * step describing a limit the product no longer has is the same fault
       * as the one it replaced, pointing the other way.
       */
      {
        id: "first-folder",
        label: "Make a folder to put things in",
        detail:
          "Anybody who can open Storage can open every file in it, so folders are for finding things again rather than for keeping them apart. Name them the way you would name the drawers.",
        opens: "documents",
        done: async (orgId) => {
          const [row] = await db
            .select({ id: documentFolders.id })
            .from(documentFolders)
            .where(eq(documentFolders.organizationId, orgId))
            .limit(1);
          return Boolean(row);
        },
      },
      /*
       * This one said "Every version is kept, so replacing a file never loses
       * the one it replaced", and it came out on 2026-09-14 because there was
       * no replace-the-file route at all: versions were written by one thing
       * only, editing a text file in place, so a PDF or a photograph could
       * never have a second version. A promise of a safety net under a file
       * somebody is about to overwrite is the worst kind to get wrong.
       *
       * The route exists as of 2026-09-28, so the promise is true and it is
       * said again — carefully, because what is kept is the last ten
       * versions for up to a year, and "every version for ever" would be the
       * same mistake with a longer fuse.
       */
      {
        id: "first-file",
        label: "Upload something",
        detail:
          "Give it an expiry date if it has one — insurance, a license, a certificate — and it turns up on the dashboard before it lapses rather than after. Upload a newer copy over it later and the one it replaced is kept, whatever kind of file it is.",
        opens: "documents",
        done: async (orgId) => {
          const [row] = await db
            .select({ id: documents.id })
            .from(documents)
            .where(eq(documents.organizationId, orgId))
            .limit(1);
          return Boolean(row);
        },
      },
      {
        id: "first-share",
        label: "Send a file to somebody outside",
        detail:
          "A link that expires, with a download limit if you want one — and no account for them to create. It is the thing email attachments are worse at, and the reason to keep files here at all.",
        opens: "documents",
        done: async (orgId) => {
          const [row] = await db
            .select({ id: documentShares.id })
            .from(documentShares)
            .where(eq(documentShares.organizationId, orgId))
            .limit(1);
          return Boolean(row);
        },
      },
    ],
  });
}
