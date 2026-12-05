import { expect, test } from "bun:test";
import { QUEUE_NAME } from "@sentrello/jobs";
import account from "@sentrello/module-account";
import archive from "@sentrello/module-archive";
import crm from "@sentrello/module-crm";
import dashboard from "@sentrello/module-dashboard";
import money from "@sentrello/module-money";
import profile from "@sentrello/module-profile";
import type { SentrelloEnv } from "@sentrello/module-sdk";
import settings from "@sentrello/module-settings";
import users from "@sentrello/module-users";
import { Hono } from "hono";
import { loadModules } from "./loader";
import { discoverOptionalModules } from "./optional-modules";

/**
 * Every job a module registers has a name pg-boss 12 will take.
 *
 * Module jobs were joined with a `:` (`crm:forms-digest`) until pg-boss 12,
 * which allows only letters, digits, `_`, `-`, `.` and `/` in a queue name and
 * would have refused every one of them at `createQueue`: each module's jobs
 * reported unusable, and none of them run. A job's own name is the module's
 * choice, so a module added tomorrow could bring the same failure back. This
 * loads every module in the checkout, the optional ones included, and asks.
 */
test("every registered job name is one pg-boss 12 accepts", async () => {
  const optional = await discoverOptionalModules(undefined, undefined);
  const { jobs } = loadModules(new Hono<SentrelloEnv>(), [
    dashboard,
    crm,
    money,
    settings,
    profile,
    users,
    archive,
    account,
    ...optional,
  ]);

  // Not vacuous: the optional modules are where most jobs are.
  expect(optional.length).toBeGreaterThan(0);
  expect(jobs.length).toBeGreaterThan(10);

  const refused = jobs.map((j) => j.name).filter((n) => !QUEUE_NAME.test(n));
  expect(refused).toEqual([]);
});
