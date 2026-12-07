import { expect, test } from "bun:test";
import subscriptions from "@sentrello/mod-subscriptions";
import crm from "@sentrello/module-crm";
import dashboard from "@sentrello/module-dashboard";
import money from "@sentrello/module-money";
import type { SentrelloEnv } from "@sentrello/module-sdk";
import settings from "@sentrello/module-settings";
import users from "@sentrello/module-users";
import { Hono } from "hono";
import { loadModules } from "./loader";

/**
 * The shell lands on the first entry of the menu, so the first entry has to
 * be a page a person means to start on.
 *
 * Subscriptions registers its pages without an order of their own, and read
 * as 0 they sorted ahead of everything: turning the module on sent every
 * visit, and every unknown address, to "Subscribers".
 */
const { nav } = loadModules(new Hono<SentrelloEnv>(), [
  dashboard,
  crm,
  money,
  subscriptions,
  settings,
  users,
]);

test("the menu starts with a top-level page", () => {
  expect(nav[0]?.parent, `menu starts with ${nav[0]?.id}`).toBeUndefined();
});
