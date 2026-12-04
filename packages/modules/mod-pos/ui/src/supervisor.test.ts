import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Who is shown the drawers on other tills, asked the server's way.
 *
 * The server opens that list, and the figures with it, to `pos:supervise` or
 * `pos:manage` (`seesTheCount`). The screen asked `refund` or `manage`, which
 * the default policies happen to pair with `supervise` — so a role written
 * with `supervise` and not `refund` never saw the panel it was given, and one
 * with `refund` and not `supervise` asked for the list on every visit and was
 * refused. Two copies of one rule; this pins the screen's to the server's.
 */
const here = import.meta.dir;
const screen = readFileSync(join(here, "index.tsx"), "utf8");
const server = readFileSync(
  join(here, "..", "..", "src", "drawers.ts"),
  "utf8",
);

test("the other drawers panel is gated on the permission the server checks", () => {
  const rule = server.match(
    /const SUPERVISES = \{ pos: \["([a-z-]+)"\] \};/,
  )?.[1];
  expect(rule).toBe("supervise");
  const gate = screen.match(/const supervises =([^;]+);/)?.[1] ?? "";
  expect(gate).toContain(`may("pos", "${rule}")`);
  expect(gate).toContain('may("pos", "manage")');
  expect(gate).not.toContain('"refund"');
});
