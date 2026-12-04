/**
 * Creates this instance's documentation site and points it at a repository.
 *
 *   docker compose exec -w /srv/Modules/packages/mod-docs -e HOME=/data app \
 *     bun run scripts/create-site.ts \
 *       --org <organization id> --repo owner/name --path docs --branch main \
 *       --title "Documentation" --hostname docs.example.com
 *
 * Idempotent: run it again and it updates the connection rather than making a
 * second site. The settings screen does the same job for a customer; this is
 * for setting one up from the server, which is how ours was built.
 *
 * Run from this package's directory, not from deploy/. The imports resolve
 * against the links the container puts in `Modules/packages/mod-docs/
 * node_modules/@sentrello`, and deploy/ has no link to this module.
 */
import { db } from "@sentrello/db";
import { and, eq } from "@sentrello/db/orm";
import { docLocales, docSites, docVersions } from "../src/schema";

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i === -1 ? undefined : process.argv[i + 1];
}
const organizationId = arg("org");
const repository = arg("repo");
if (!organizationId || !repository)
  throw new Error("--org and --repo are required");

const [existing] = await db
  .select()
  .from(docSites)
  .where(eq(docSites.organizationId, organizationId))
  .limit(1);

const values = {
  organizationId,
  title: arg("title") ?? "Documentation",
  basePath: "/docs",
  hostname: arg("hostname") ?? null,
  repository,
  repositoryBranch: arg("branch") ?? "main",
  repositoryPath: arg("path") ?? "docs",
  primaryColor: "#2e8555",
  sidebarHideable: true,
  footerCopyright: `© ${new Date().getFullYear()} Sentrello`,
  updatedAt: new Date(),
};

const site = existing
  ? ((
      await db
        .update(docSites)
        .set(values)
        .where(eq(docSites.id, existing.id))
        .returning()
    )[0] ?? existing)
  : (await db.insert(docSites).values(values).returning())[0];
if (!site) throw new Error("no site");

const [version] = await db
  .select()
  .from(docVersions)
  .where(and(eq(docVersions.siteId, site.id), eq(docVersions.isDefault, true)))
  .limit(1);
if (!version) {
  await db.insert(docVersions).values({
    organizationId,
    siteId: site.id,
    label: "Current",
    slug: "",
    isDefault: true,
    isCurrent: true,
    position: 0,
  });
}
const [locale] = await db
  .select()
  .from(docLocales)
  .where(and(eq(docLocales.siteId, site.id), eq(docLocales.isDefault, true)))
  .limit(1);
if (!locale) {
  await db.insert(docLocales).values({
    organizationId,
    siteId: site.id,
    code: "en",
    label: "English",
    isDefault: true,
    position: 0,
  });
}
console.log(
  JSON.stringify({ site: site.id, ...values, updatedAt: undefined }, null, 1),
);
process.exit(0);
