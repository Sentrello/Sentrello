import { expect, test } from "bun:test";
import { statement } from "@sentrello/auth";
import {
  allSummaries,
  clearSearchProviders,
  registerForTest,
  searchProviders,
} from "@sentrello/module-sdk";
import { MODULES } from "./modules";

/**
 * A module that can be searched asks for a permission that exists.
 *
 * The search box checks permission *before* asking a provider, which is right —
 * filtering results afterwards means the rows were read. It also means a
 * provider naming a permission nobody has, or a resource that is not a
 * resource, is never asked and never complains. The module simply cannot be
 * found, and every screen, every route and every other test still passes.
 *
 * This is the second time the same shape of mistake has come up in this
 * feature: the first was a provider opening a screen id that did not exist, and
 * the result looked perfect until somebody pressed it. Both are a string typed
 * in one file and defined in another, with nothing between them.
 */

/*
 * The whole repository, from the one list. It used to be seven names written
 * here, and Links and Subscriptions were never added to them — so a provider in
 * either naming a permission that does not exist would have gone unnoticed,
 * which is the exact failure this test exists for.
 */
const modules = Object.values(MODULES);

test("every searchable module asks for a permission that exists", () => {
  clearSearchProviders();
  for (const module of modules) registerForTest(module);

  const known = statement as unknown as Record<string, readonly string[]>;
  const wrong: string[] = [];

  for (const provider of searchProviders()) {
    for (const [resource, actions] of Object.entries(provider.requires ?? {})) {
      const allowed = known[resource];
      if (!allowed) {
        wrong.push(
          `${provider.moduleId} wants "${resource}", which is not a thing`,
        );
        continue;
      }
      for (const action of actions) {
        if (!allowed.includes(action)) {
          wrong.push(
            `${provider.moduleId} wants "${resource}:${action}", and ${resource} has no such action`,
          );
        }
      }
    }
  }

  // A sweep that found no providers would pass this while proving nothing —
  // which is exactly what happened the first time this was written, and why
  // the mutation that was supposed to prove it failed was itself wrong.
  expect(searchProviders().length).toBeGreaterThan(0);
  expect(wrong).toEqual([]);
  clearSearchProviders();
});

/**
 * The same question of the dashboard, which fails the same way.
 *
 * A summary whose requirement names nothing is a panel that never appears, on
 * the first screen a business looks at, with every test still green. It is the
 * same string-in-one-file-defined-in-another mistake as the search provider
 * above, and there is no reason to wait for it to happen twice.
 */
test("every module's dashboard panel asks for a permission that exists", () => {
  clearSearchProviders();
  for (const module of modules) registerForTest(module);

  const known = statement as unknown as Record<string, readonly string[]>;
  const wrong: string[] = [];

  for (const summary of allSummaries()) {
    for (const [resource, actions] of Object.entries(summary.requires ?? {})) {
      const allowed = known[resource];
      if (!allowed) {
        wrong.push(`${summary.id} wants "${resource}", which is not a thing`);
        continue;
      }
      for (const action of actions) {
        if (!allowed.includes(action)) {
          wrong.push(`${summary.id} wants "${resource}:${action}"`);
        }
      }
    }
  }

  // A sweep that found no panels would pass this while proving nothing.
  expect(allSummaries().length).toBeGreaterThan(0);
  expect(wrong).toEqual([]);
  clearSearchProviders();
});

/**
 * And asks for something, rather than nothing.
 *
 * A provider with no requirement is asked for everybody, including the
 * contractor who was given access to one job and nothing else. Every module
 * here holds a business's own records; none of them is public.
 */
test("no searchable module is readable by anybody at all", () => {
  clearSearchProviders();
  for (const module of modules) registerForTest(module);

  const open = searchProviders()
    .filter((provider) => !provider.requires)
    .map((provider) => provider.moduleId ?? "something unnamed");

  expect(open).toEqual([]);
  clearSearchProviders();
});
