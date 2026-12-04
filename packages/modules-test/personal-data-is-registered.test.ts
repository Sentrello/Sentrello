import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { sourceFiles } from "@sentrello/module-sdk";
import { packageNames } from "./modules";

/**
 * A module that holds something about a person says so, or this fails.
 *
 * The platform's privacy screen exports and erases "across every installed
 * module at once", and it can only reach what a module registers. Three of
 * them registered nothing while holding plenty:
 *
 *  - **Subscriptions** kept a card on file — the handle that charges it, the
 *    brand, the last four digits, and when the person agreed to it. A business
 *    that told somebody it had deleted everything could still take money off
 *    their card afterwards.
 *  - **Storage** files documents against a contact, so a subject access
 *    request was answered with everything except the file with that person's
 *    name on it.
 *  - **The till** keeps the address a receipt was emailed to.
 *
 * Found 2026-09-28, by reading the modules rather than by anything failing.
 * So: a module whose schema names a person — an email, a phone number, a
 * contact — registers a source. The list of what counts is deliberately
 * crude, because the failure this catches is a whole module being silent and
 * not a column being missed.
 */

const dir = (name: string) => join(import.meta.dir, "..", "modules", name);

/** Columns that mean a person, as a schema spells them. */
const NAMES_A_PERSON =
  /\b(contact_id|customer_email|customer_phone|customer_name|sent_to|subscriber|recipient_email|email\b)/i;

/** Modules that hold nothing about a person, and why. */
const HOLDS_NOTHING: Record<string, string> = {
  // The published manual: pages out of a repository, and a version dropdown.
  // Nobody's name is in any of it — the authors are Git's business.
  docs: "documentation pages come out of a repository and name nobody",
};

const packages = packageNames();

test("there are modules to check", () => {
  expect(packages.length).toBeGreaterThan(5);
});

test.each(packages)(
  "%s: holds personal data, or registers a source",
  (name) => {
    const id = name.replace(/^mod-/, "");
    const files = sourceFiles(join(dir(name), "src"), [".ts"]);

    const schema = files
      .filter((file) => file.includes("schema"))
      .map((file) => readFileSync(file, "utf8"))
      .join("\n");
    const holdsSomething = NAMES_A_PERSON.test(schema);
    if (!holdsSomething) return;

    if (HOLDS_NOTHING[id]) return;

    const registers = files.some((file) =>
      readFileSync(file, "utf8").includes("registerPersonalData"),
    );
    expect(
      registers,
      `${name} holds a column naming a person and registers no personal-data source, so the privacy screen cannot export or erase any of it`,
    ).toBe(true);
  },
);
