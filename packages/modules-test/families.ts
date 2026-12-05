import { readdirSync } from "node:fs";
import { join } from "node:path";

/**
 * The optional modules, in the two families they were written as.
 *
 * `mod-*` and `pro-*` lived in separate repositories until they were moved
 * under `packages/modules`, and several guards in this directory were written
 * against one family and have only ever been true of it: a rule about tax
 * rates that the shop's screens keep and a depreciation rate does not break,
 * a convention for where a table is declared that one family follows and the
 * other never adopted.
 *
 * Moving the files did not make those rules true of code they were never
 * asked of. A guard that names a family here is saying which code it has
 * actually been held over. Widening one is a change to make on purpose, with
 * the findings fixed in the same commit, rather than a side effect of a
 * directory being renamed.
 */
const MODULES = join(import.meta.dir, "..", "modules");
const FREE = join(import.meta.dir, "..", "modules-free");

function family(prefix: string): string[] {
  return readdirSync(MODULES, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && entry.name.startsWith(prefix))
    .map((entry) => join(MODULES, entry.name))
    .sort();
}

/** Absolute paths of the `mod-*` packages. */
export const MOD = family("mod-");

/** Absolute paths of the `pro-*` packages. */
export const PRO = family("pro-");

/**
 * Where `request-values-are-read` walks: the `pro-*` family, where it began,
 * and each module brought under it since. It grows a few modules at a time,
 * each with its findings fixed, until it is every module (#70).
 */
export const SWEPT = [
  ...PRO,
  ...[
    "mod-docs",
    "mod-documents",
    "mod-links",
    "mod-newsletter",
    "mod-pos",
    "mod-scheduling",
    "mod-seo",
    "mod-shop",
    "mod-subscriptions",
  ].map((name) => join(MODULES, name)),
  ...[
    "account",
    "accounting",
    "archive",
    "crm",
    "dashboard",
    "invoicing",
    "money",
    "profile",
    "settings",
    "users",
  ].map((name) => join(FREE, name)),
];
