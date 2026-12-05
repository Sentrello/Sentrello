/**
 * A browser walking the till, because everything else is blind to what it sees.
 *
 * The test suite in this repository is thorough about what the server does and
 * says nothing at all about what a person in front of a screen gets. That gap
 * has a record: a module whose menu entries opened nothing while every test
 * passed; a sale that answered "something went wrong" because a ticket id was
 * the word null; a button that did less than nothing because state written in
 * one tick was read in the same one. Every one of those was found by somebody
 * clicking, and none of them could have been found any other way by the tests
 * we had.
 *
 * So this drives a real browser through a real instance and fails on anything
 * a person would call broken: a request that 500s, an error in the console, a
 * total that is wrong, a screen that does not draw.
 *
 * **It is deliberately not part of `bun test`.** It needs Postgres, a built
 * web app and a browser, takes a minute rather than a second, and a fast suite
 * that everybody runs beats a thorough one that people learn to skip. Run it
 * before a release, and after touching anything a till does:
 *
 *     bun run smoke
 *
 * somebody is developing against — claiming an instance in a dev database
 * leaves an organization behind and the bootstrap tests then fail with 409s
 * that have nothing to do with the change in front of you.
 */

import { spawn } from "node:child_process";
import { SQL } from "bun";
import {
  type ConsoleMessage,
  type Locator,
  type Page,
  chromium,
} from "playwright";

/**
 * The repository, which is where everything here runs.
 *
 * The modules lived in a repository of their own once, and `build:ui` was
 * handed the platform's directory, which had no such script. The command
 * exited non-zero, the exit code was thrown away, and the walk went on with
 * whatever bundle was last left on disk — on 6 October it walked a till built
 * the previous evening and reported thirty-five green checks about three
 * changes it had never seen. One tree, so one directory; `mustRun` is what
 * stops the exit code being thrown away again.
 */
const ROOT = `${import.meta.dir}/..`;
const DB = "sentrello_smoke";
/**
 * Where Postgres is, which is not the same answer everywhere.
 *
 * Hard-coded to the local development cluster until 6 October, along with a
 * `docker exec core-postgres-1 psql` for making and dropping this walk's own
 * database. Both of those are facts about one laptop, and they are why the only
 * thing in the project that can catch a till screen which does not draw could
 * not run anywhere else — CI has Postgres on another port, under another
 * container name, and `docker exec` into it is not a thing a workflow does.
 */
const PG =
  process.env.SENTRELLO_SMOKE_PG ??
  "postgres://sentrello:sentrello@localhost:5433";
const PORT = 3199;
const BASE = `http://localhost:${PORT}`;

/*
 * What this walk needs loaded, which is two things and not twelve.
 *
 * It listed every module once, and that stopped the walk on an instance
 * carrying exactly the till and the shop — which is exactly what these pages
 * are. The others are never visited here: `goto` is called on `/pos` and
 * `/pos-choices` and nowhere else.
 *
 * "Did everything register" is answered by `meta.failed` below — a module that
 * threw while registering is caught whichever one it is. "Can this walk run"
 * is this list, and it is the till and the catalogue the till sells from.
 */
const EXPECTED_MODULES = ["shop", "pos"];
const OWNER = {
  email: "smoke@example.test",
  password: "correct-horse-battery-staple",
  name: "Smoke Tester",
  organizationName: "Smoke Cafe",
};

const problems: string[] = [];
function check(what: string, ok: boolean, detail = "") {
  if (ok) {
    console.log(`  ok   ${what}`);
    return;
  }
  problems.push(detail ? `${what} — ${detail}` : what);
  console.log(`  FAIL ${what}${detail ? ` — ${detail}` : ""}`);
}

function run(
  command: string,
  args: string[],
  env: Record<string, string> = {},
  // Migrations and a Vite build are pages of noise nobody reads.
  stdio: "ignore" | "inherit" = "ignore",
  /** Where the command runs: the repository root, unless told otherwise. */
  cwd: string = ROOT,
) {
  return new Promise<number>((resolve) => {
    const child = spawn(command, args, {
      cwd,
      env: { ...process.env, ...env },
      stdio,
    });
    child.on("exit", (code) => resolve(code ?? 1));
  });
}

/**
 * The same, for the steps that have to have worked.
 *
 * `run` hands back an exit code and every setup step but one threw it away, so
 * a step that failed outright was indistinguishable from one that worked. That
 * is how the build below came to be skipped for three days without a word —
 * and a setup step that fails silently does not produce a failed walk, it
 * produces a *green* one over the wrong thing.
 */
async function mustRun(
  what: string,
  command: string,
  args: string[],
  env: Record<string, string> = {},
  cwd: string = ROOT,
) {
  const code = await run(command, args, env, "ignore", cwd);
  if (code !== 0) {
    throw new Error(
      `${what} failed with exit ${code}. Nothing below this is worth running: ` +
        `re-run it yourself in ${cwd} to see what it says.`,
    );
  }
}

/**
 * `create database` and `drop database`, over a connection rather than a shell.
 *
 * This shelled out to `docker exec core-postgres-1 psql`, which is a sentence
 * about one laptop: it names a container that exists on mine and nowhere else,
 * and it needs docker to be reachable at all. The driver is already a
 * dependency and talks to whatever `PG` points at, so this works against a
 * local cluster, a CI service container and a box over a tunnel without
 * knowing which it is.
 *
 * Bun's own client, because `Bun.SQL` ships with the runtime this is already
 * pinned to.
 *
 * Against the `postgres` database rather than the walk's own, because you
 * cannot drop a database you are connected to. `max: 1` and an immediate close
 * for the same reason: a connection left open to `sentrello_smoke` is one the
 * drop at the end of the walk waits on for ever.
 */
async function psql(statement: string): Promise<number> {
  const admin = new SQL(`${PG}/postgres`, { max: 1 });
  try {
    await admin.unsafe(statement);
    return 0;
  } catch (err) {
    console.error(`  (${statement}) ${(err as Error).message}`);
    return 1;
  } finally {
    await admin.end();
  }
}

/** Wait for the instance to answer, rather than guessing at a sleep. */
async function waitForServer(): Promise<boolean> {
  for (let i = 0; i < 60; i++) {
    try {
      const res = await fetch(`${BASE}/healthz`);
      if (res.ok) return true;
    } catch {
      // not up yet
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  return false;
}

let cookie = "";
async function call<T>(
  path: string,
  body?: unknown,
  /** For the settings routes, which take a PATCH rather than a POST. */
  method?: "PATCH" | "PUT",
): Promise<T> {
  const res = await fetch(BASE + path, {
    method: method ?? (body === undefined ? "GET" : "POST"),
    headers: { "content-type": "application/json", cookie },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`${path} answered ${res.status}`);
  return (await res.json()) as T;
}

/**
 * What the instance actually loaded, asserted before a single page is opened.
 *
 * Two ways this instance can be wrong, and neither looks like an error from
 * inside the walk:
 *
 *   - Short. A module this walk needs did not load. The walk then opens
 *     `/pos` and reports a missing button, which reads as a broken screen.
 *   - Broken. A module that threw while registering, which the host records
 *     and the sidebar never mentions.
 *
 * Each one is named here rather than left to be inferred from a locator that
 * timed out.
 */
async function assertWhatLoaded() {
  const meta = await call<{ loaded: string[]; failed: string[] }>("/api/_meta");

  const missing = EXPECTED_MODULES.filter((id) => !meta.loaded.includes(id));
  if (missing.length > 0) {
    throw new Error(
      `this instance did not load ${missing.join(", ")}. ` +
        `It loaded ${meta.loaded.length}: ${meta.loaded.join(", ")}.`,
    );
  }

  if (meta.failed.length > 0) {
    throw new Error(
      `${meta.failed.join(", ")} did not load — a module that threw while registering.`,
    );
  }
}

/** A café: two things that ask a question and two that do not. */
async function seed() {
  const bootstrap = await fetch(`${BASE}/api/bootstrap`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(OWNER),
  });
  const setCookie = bootstrap.headers.get("set-cookie");
  if (!setCookie) throw new Error("bootstrap returned no session");
  cookie = setCookie.split(";")[0] ?? "";

  await assertWhatLoaded();

  for (const id of ["shop", "pos"]) {
    await call(`/api/modules/${id}`, { enabled: true });
  }

  const made: Record<string, { id: string; variantId: string }> = {};
  for (const [name, priceCents, stockQty] of [
    ["Flat white", 320, undefined],
    ["Butter croissant", 290, 24],
  ] as const) {
    const out = await call<{
      product: { id: string };
      variant: { id: string };
    }>("/api/shop/products", { name, priceCents, stockQty });
    await fetch(`${BASE}/api/shop/products/${out.product.id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({ status: "published" }),
    });
    made[name] = { id: out.product.id, variantId: out.variant.id };
  }

  /*
   * And the rest of a café's board.
   *
   * Not padding. Every question about a till on a phone is a question about
   * how far down the page the total ends up, and that distance is a function
   * of how long the menu is — so a seed of two products measures a screen no
   * café has. Sixteen is a modest board; a sandwich shop has forty.
   */
  for (const [name, priceCents] of [
    ["Espresso", 250],
    ["Double espresso", 290],
    ["Americano", 300],
    ["Latte", 340],
    ["Cappuccino", 330],
    ["Mocha", 380],
    ["Hot chocolate", 350],
    ["Pot of tea", 260],
    ["Iced latte", 360],
    ["Orange juice", 280],
    ["Sparkling water", 200],
    ["Pain au chocolat", 310],
    ["Almond croissant", 340],
    ["Toasted teacake", 270],
    ["Bacon roll", 480],
    ["Soup of the day", 590],
  ] as const) {
    const out = await call<{ product: { id: string } }>("/api/shop/products", {
      name,
      priceCents,
    });
    await fetch(`${BASE}/api/shop/products/${out.product.id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({ status: "published" }),
    });
  }

  const group = await call<{ group: { id: string } }>(
    "/api/pos/modifier-groups",
    { name: "Milk", minChoices: 1, maxChoices: 1 },
  );
  for (const [name, priceCents] of [
    ["Whole", 0],
    ["Oat", 50],
  ] as const) {
    await call(`/api/pos/modifier-groups/${group.group.id}/modifiers`, {
      name,
      priceCents,
    });
  }
  await call(`/api/pos/products/${made["Flat white"]?.id}/modifier-groups`, {
    groupId: group.group.id,
  });
}

/** Anything the browser complained about, which nobody sees in production. */
/*
 * A request that failed because we cut the line ourselves is the point of the
 * offline section, not a fault. Everything else the browser complains about is
 * kept, including the 409 that gave away a missing operation name.
 */
const EXPECTED = /ERR_INTERNET_DISCONNECTED|ERR_NETWORK_CHANGED/;

/**
 * Wait for something to appear, and say whether it did.
 *
 * `isVisible()` does not wait — it answers about this instant — so a check
 * written with it reports "no" for anything that has not finished rendering
 * yet, and passes only when something earlier in the script happened to take
 * long enough. Two of these checks were doing exactly that, and one of them
 * failed and passed on alternate runs while the code under it never changed.
 */
async function appears(locator: Locator, ms = 20000): Promise<boolean> {
  try {
    await locator.waitFor({ state: "visible", timeout: ms });
    return true;
  } catch {
    return false;
  }
}

function watchConsole(page: Page, noise: string[]) {
  page.on("console", (message: ConsoleMessage) => {
    if (message.type() === "error" && !EXPECTED.test(message.text())) {
      noise.push(message.text());
    }
  });
  page.on("pageerror", (error) => noise.push(String(error)));
  page.on("response", (response) => {
    /*
     * A 4xx is named as well as counted. "the browser reported nothing —
     * status 400" says a request failed and not which one, which is a check
     * that tells you there is a problem and then refuses to say where.
     */
    if (response.status() >= 400) {
      noise.push(
        `${response.status()} from ${response.url().replace(BASE, "")}`,
      );
    }
  });
}

async function walk() {
  const browser = await chromium.launch();
  const page = await browser.newPage({
    viewport: { width: 1400, height: 900 },
  });
  const noise: string[] = [];
  watchConsole(page, noise);

  await page.goto(`${BASE}/sign-in`);
  await page.fill('input[type="email"]', OWNER.email);
  await page.fill('input[type="password"]', OWNER.password);
  await page.click('button[type="submit"]');
  await page.waitForURL(/dashboard/, { timeout: 20000 });
  check("signing in reaches the dashboard", true);

  await page.goto(`${BASE}/pos`);
  await page.getByRole("button", { name: /^Flat white/ }).waitFor({
    timeout: 15000,
  });
  check("the till draws its products", true);

  /*
   * The two columns are two columns, measured rather than looked at.
   *
   * On 6 October a `${` welded to a class name made Tailwind emit no rule for
   * `lg:grid-cols-[2fr_minmax(0,1fr)]`. The grid collapsed to one column, the
   * sale panel landed under the menu with `lg:sticky` holding it over the top,
   * and every product was behind it — unclickable. Nothing in the source was
   * wrong, so no unit test could see it.
   *
   * **Here, before anything is clicked, and that is the whole point.** Written
   * at the end of the walk it never got to speak: the first click on a product
   * timed out thirty seconds later with a message about pointer events, which
   * is the fault described backwards. A diagnostic has to run before the thing
   * it diagnoses breaks, or it is a post-mortem on a walk that already failed
   * for reasons nobody can read.
   *
   * Geometry rather than a screenshot. No baseline to keep, nothing to
   * re-approve when a price changes, and the assertion is a fact somebody can
   * argue with.
   */
  const panel = await page.locator("#the-sale").boundingBox();
  const tile = await page
    .getByRole("button", { name: /^Butter croissant/ })
    .boundingBox();
  check(
    "the sale sits beside the menu rather than on top of it",
    panel !== null && tile !== null && tile.x + tile.width <= panel.x + 1,
    panel && tile
      ? `the menu ends at ${Math.round(tile.x + tile.width)} and the sale starts at ${Math.round(panel.x)}`
      : "one of them was not on the page at all",
  );

  /*
   * Anchored names, because the ticket repeats the menu.
   *
   * A line on the ticket is a button too — it opens the void, discount and comp
   * panel — and its name contains the product's: "1 × Butter croissant $2.90".
   * So /Butter croissant/ matched the menu tile *and* the line, and Playwright
   * refused the click rather than guessing. `^` keeps it to the tile, whose name
   * starts with the product.
   */
  // A product that asks something asks it before it is rung up, and will not
  // let the sale past a required question.
  await page.getByRole("button", { name: /^Flat white/ }).click();
  await page.getByRole("button", { name: /^Oat/ }).waitFor({ timeout: 10000 });
  check("a product with a question asks it first", true);
  await page.getByRole("button", { name: /^Oat/ }).click();
  await page.getByRole("button", { name: /^Add/ }).click();

  // And one that asks nothing goes straight on.
  await page.getByRole("button", { name: /^Butter croissant/ }).click();
  await page.waitForTimeout(1500);

  // 3.20 for the coffee, 0.50 for the milk, 2.90 for the croissant. The
  // surcharge is the part that was silently free for a while.
  const total = await page
    .locator("text=/^\\$\\d+\\.\\d\\d$/")
    .last()
    .innerText();
  check("the total includes what the choices add", total === "$6.60", total);

  await page.getByRole("button", { name: /^Cash \$/ }).click();
  await page.waitForTimeout(2000);
  // The counter's confirmation: an order number to say it out loud, and a way
  // to start the next one. A till that took the money and said nothing is a
  // till somebody charges twice.
  const afterSale = await page.locator("body").innerText();
  check(
    "taking the money names the order it became",
    /S-\d+ paid/.test(afterSale),
    afterSale.slice(300, 420).replace(/\n/g, " · "),
  );
  check("and offers the next sale", afterSale.includes("Next sale"));

  // The sale is a Shop order, which is the whole point of the plugin.
  const orders = await call<{ orders: { number: string; status: string }[] }>(
    "/api/shop/orders",
  );
  check(
    "the sale became a fulfilled Shop order",
    orders.orders[0]?.status === "fulfilled",
    orders.orders[0]?.status ?? "no orders at all",
  );

  await page.goto(`${BASE}/pos-choices`);
  await page.getByText("Milk").first().waitFor({ timeout: 15000 });
  check("the questions screen draws", true);

  /*
   * Pressing Cash twice must not charge twice.
   *
   * The till mints one name for a sale's payment and sends it on every press,
   * so the second is answered rather than repeated. It went out with no name at
   * all for a while — the id was passed to the mutation as an argument and the
   * argument was dropped at the call site, which TypeScript does not catch.
   */
  await page.goto(`${BASE}/pos`);
  await page.getByRole("button", { name: /^Butter croissant/ }).click();
  await page.waitForTimeout(1200);
  const cash = page.getByRole("button", { name: /^Cash \$/ });
  await cash.click();
  await cash.click().catch(() => {
    // Gone after the first press, which is itself the right behaviour.
  });
  await page.waitForTimeout(2500);
  const takings = await call<{ orders: { totalCents: number }[] }>(
    "/api/shop/orders",
  );
  check(
    "pressing Cash twice takes the money once",
    takings.orders.filter((o) => o.totalCents === 290).length === 1,
    `${takings.orders.filter((o) => o.totalCents === 290).length} sales of 2.90`,
  );

  /*
   * The drawer, all the way round: open it with a float, take a sale, pay
   * something out of it, count it and close it.
   *
   * Every one of these was reported by somebody using the till rather than by a
   * test — a drawer that would not close with nothing in it, a "counted" box
   * that looked filled in already, a figure with no explanation beside it. The
   * arithmetic has unit tests; what it did not have was anybody checking that a
   * person can actually work it.
   */
  await page.goto(`${BASE}/pos`);
  await page.getByLabel(/float/i).fill("50.00");
  await page.getByRole("button", { name: /Open drawer/ }).click();
  await page.waitForTimeout(1500);
  const opened = await page.locator("body").innerText();
  check(
    "a drawer opens with its float in it",
    opened.includes("$50.00"),
    opened.slice(600, 760).replace(/\n/g, " · "),
  );

  await page.getByRole("button", { name: /^Butter croissant/ }).click();
  await page.waitForTimeout(1200);
  await page.getByRole("button", { name: /^Cash \$/ }).click();
  await page.waitForTimeout(2000);

  /*
   * A card on the terminal beside the till.
   *
   * The sale is real and none of the money is in the box, so the drawer must not
   * move. Getting this wrong leaves every shift short by exactly the day's card
   * takings, and the person counting notes hunting for money that was never
   * there — which is the kind of fault a unit test can prove and only a person
   * pressing the button can find.
   */
  /*
   * Straight into the next sale without pressing "Next sale" first, because
   * that is what a counter does: the queue is moving and the cashier taps the
   * next customer's first item. It used to post a line to the closed ticket and
   * do nothing visible.
   */
  await page.getByRole("button", { name: /^Butter croissant/ }).click();
  await page.waitForTimeout(1200);
  await page.getByRole("button", { name: /^Card$/ }).click();
  await page.waitForTimeout(400);
  check(
    "choosing Card takes the cash box away",
    !(await page
      .getByLabel(/cash given/i)
      .isVisible()
      .catch(() => false)),
  );
  await page.getByRole("button", { name: /^Card \$/ }).click();
  await page.waitForTimeout(2500);
  const afterCard = await page.locator("body").innerText();
  check("a card sale goes through", /paid/i.test(afterCard));
  check(
    "and the drawer is untouched by it",
    // Fifty of float, one croissant in cash. The card sale is deliberately not
    // in this figure — if it were, the number would be $55.80.
    afterCard.includes("$52.90"),
    afterCard.slice(600, 900).replace(/\n/g, " · "),
  );

  await page.getByLabel(/amount out/i).fill("12.00");
  await page.getByLabel(/what for/i).fill("Milk from the corner shop");
  await page.getByRole("button", { name: /^Payout$/ }).click();
  await page.waitForTimeout(1500);

  // 50 in, 2.90 taken, 12 out.
  const shift = await page.locator("body").innerText();
  check(
    "the drawer adds up what went through it",
    shift.includes("$40.90"),
    shift.slice(600, 900).replace(/\n/g, " · "),
  );

  /*
   * Counted is the one figure the till does not know, so it starts empty and
   * says so. It looked pre-filled once, which invites somebody to press the
   * button without counting anything.
   */
  const counted = page.getByLabel(/counted/i);
  check("the count starts empty", (await counted.inputValue()) === "");

  await counted.fill("40.85");
  await page.getByRole("button", { name: /Count and close/ }).click();
  await page.waitForTimeout(2000);
  const closed = await page.locator("body").innerText();
  check(
    "a shortfall is reported rather than rounded away",
    /Short by/.test(closed) && closed.includes("$0.05"),
    JSON.stringify(closed.slice(500, 1100)),
  );

  /*
   * The outage, which is the only way to know any of it works.
   *
   * Playwright cuts the page off from the network; the till should keep its
   * menu, keep selling, take cash, and send what it did when the connection
   * comes back. Nothing about this can be tested without a real browser: it is
   * IndexedDB, a failed fetch and a queue.
   */
  await page.goto(`${BASE}/pos`);
  await page.getByRole("button", { name: /^Butter croissant/ }).waitFor({
    timeout: 15000,
  });
  /*
   * The page stays open, which is the scenario and also the limit.
   *
   * A broadband line drops mid-service and the tab is still there. What this
   * does *not* survive is a reload while the connection is down: the app itself
   * is served by the instance, so there is nothing to load. Surviving that needs
   * a service worker holding the app, which is a change to the whole web app
   * rather than to this module, and is not pretended at here.
   */
  await page.context().setOffline(true);

  const menuHeld = await appears(
    page.getByRole("button", { name: /^Butter croissant/ }),
  );
  check("the menu is still there with the connection cut", menuHeld);

  await page.getByRole("button", { name: /^Butter croissant/ }).click();
  await page.waitForTimeout(2000);
  const dark = await page.locator("body").innerText();
  check(
    "a sale can still be rung up",
    dark.includes("$2.90") && /waiting to send/.test(dark),
    dark.slice(200, 900).replace(/\n/g, " · "),
  );

  await page.getByRole("button", { name: /^Cash \$/ }).click();
  await page.waitForTimeout(2000);
  const paid = await page.locator("body").innerText();
  check(
    "and cash can still be taken",
    /paid — waiting to send/.test(paid),
    paid.slice(300, 460).replace(/\n/g, " · "),
  );

  /*
   * And a reload with the line still down.
   *
   * The application is served by the instance, so without something holding it
   * on the device this is a blank page — which is what it was until the service
   * worker landed. A till that survives an outage until somebody presses reload
   * has not survived it.
   */
  await page.reload();
  const afterReload = await appears(
    page.getByRole("button", { name: /^Butter croissant/ }),
  );
  check(
    "the till survives a reload with the line still down",
    afterReload,
    JSON.stringify((await page.locator("body").innerText()).slice(0, 200)),
  );
  const carried = await page.locator("body").innerText();
  check(
    "and still knows what it has not sent",
    /waiting to send/.test(carried),
    carried.slice(200, 420).replace(/\n/g, " · "),
  );

  // Nothing reached the server while it was dark.
  const before = await call<{ orders: unknown[] }>("/api/shop/orders");

  await page.context().setOffline(false);
  // The browser's own "online" event is what wakes the queue.
  await page.waitForTimeout(6000);
  const after = await call<{ orders: unknown[] }>("/api/shop/orders");
  check(
    "and the queue reaches the books when the connection comes back",
    after.orders.length === before.orders.length + 1,
    `${before.orders.length} orders before, ${after.orders.length} after`,
  );

  await onAPhone(page);
  await untouchedStaysPut(page);

  check(
    "the browser reported nothing",
    noise.length === 0,
    noise.slice(0, 3).join(" | "),
  );

  await browser.close();
}

/**
 * A thumb, not a pointer.
 *
 * WCAG 2.2 asks 24 CSS pixels at AA, and that minimum is written for somebody
 * sitting down with a page in front of them. A till is used standing up, one
 * hand holding the device or the customer's card, at arm's length, by somebody
 * who is looking at the queue and not at the screen. Every platform's own
 * guidance lands on the same larger number — 44pt, 48dp — and so does WCAG's
 * own AAA level, at 44.
 */
const REACH = 44;

/**
 * The till on a phone, measured rather than looked at.
 *
 * "Mobile-first" is a phrase that can be satisfied by a layout that collapses
 * into one column and is still unusable, so the two questions here are the
 * ones a browser can answer and an opinion cannot: **how far down the page is
 * the money**, and **how big are the things somebody presses**. Both are
 * regressions waiting to happen — the first grows every time the shop adds a
 * product, the second every time a control is added to the ticket — so they
 * are measured on every run rather than judged once.
 */
/**
 * A box nobody touched is saved as it was.
 *
 * Changing the service charge's rate sent the party-size box too, empty
 * because its state was never filled, and the server read the empty box as
 * "charge every bill". Every unit test passed: the route did what it was told.
 * Only the screen, driven as somebody drives it, says what it tells the route.
 */
async function untouchedStaysPut(page: Page) {
  await call(
    "/api/pos/settings",
    {
      serviceChargeNote: "An 18% service charge is added to parties of six.",
      serviceChargeBp: 1800,
      serviceChargeMinGuests: 6,
    },
    "PATCH",
  );
  await page.goto(`${BASE}/pos-gratuity`);
  const rate = page.getByLabel("Charge (%)");
  await rate.waitFor({ timeout: 15000 });
  await rate.fill("20");
  await page.getByRole("button", { name: "Save charge" }).click();
  await page.waitForTimeout(1500);

  const { settings } = await call<{
    settings: {
      serviceChargeBp: number;
      serviceChargeMinGuests: number | null;
    };
  }>("/api/pos/settings");
  check(
    "changing the service charge's rate saves the rate",
    settings.serviceChargeBp === 2000,
    `${settings.serviceChargeBp}`,
  );
  check(
    "and leaves the party size it did not touch",
    settings.serviceChargeMinGuests === 6,
    `${settings.serviceChargeMinGuests}`,
  );
}

async function onAPhone(page: Page) {
  const phone = { width: 390, height: 844 };
  await page.setViewportSize(phone);
  await page.goto(`${BASE}/pos`);
  const croissant = page.getByRole("button", { name: /^Butter croissant/ });
  await croissant.waitFor({ timeout: 15000 });
  await croissant.click();
  await page.waitForTimeout(1500);

  /*
   * Nothing sideways. A page wider than the phone is a page with a row
   * somebody has to drag to read, and nobody drags anything at a counter.
   */
  const sideways = await page.evaluate(
    () =>
      document.documentElement.scrollWidth -
      document.documentElement.clientWidth,
  );
  check(
    "the till does not scroll sideways on a phone",
    sideways <= 1,
    `${sideways}px wider than the screen`,
  );

  /*
   * The two things a sale cannot be finished without, and the reason the bar
   * at the foot exists: with the sale underneath the menu in the flow, both of
   * them sat below the fold by however long the board is, and moved further
   * down every time the shop published something.
   */
  for (const [what, locator] of [
    ["the total", page.getByRole("button", { name: /show the sale/ })],
    [
      "the button that takes the money",
      page.getByRole("button", { name: /^Cash \$/ }),
    ],
  ] as const) {
    const box = await locator.boundingBox();
    const bottom = box ? box.y + box.height : Number.NaN;
    check(
      `${what} is on the screen without scrolling`,
      Boolean(box) && bottom <= phone.height,
      box
        ? `${Math.round(bottom)}px down a ${phone.height}px screen`
        : "not drawn at all",
    );
  }

  // And it is the right number, not merely present.
  const bar = await page
    .getByRole("button", { name: /show the sale/ })
    .innerText();
  check("and the total on it is the sale's", bar.includes("$2.90"), bar);

  /*
   * Everything somebody presses, swept rather than listed.
   *
   * A list would have to be kept in step with the screen by hand, which is the
   * arrangement that had nine copies of one guard and none of them running.
   * This measures whatever is there, so a control added tomorrow is measured
   * tomorrow without anybody editing this file. Run twice — with the sale put
   * away and with it open — because half the till's controls are inside it.
   */
  const sweep = async () =>
    page.$$eval(
      "main button, main input, main select",
      (elements, min) =>
        elements
          .map((element) => ({ element, box: element.getBoundingClientRect() }))
          .filter(
            ({ box }) =>
              box.width > 0 &&
              box.height > 0 &&
              (box.height < min || box.width < min),
          )
          .map(({ element, box }) => {
            const said =
              element.textContent?.trim() ||
              (element as HTMLInputElement).placeholder ||
              element.getAttribute("aria-label") ||
              element.tagName.toLowerCase();
            return `${said.replace(/\s+/g, " ").slice(0, 34)} (${Math.round(box.width)}\u00d7${Math.round(box.height)})`;
          }),
      REACH,
    );

  const putAway = await sweep();
  check(
    `nothing on the till is smaller than ${REACH}px to press`,
    putAway.length === 0,
    putAway.join(" | "),
  );

  // The sale opens from the bar, which is the only way to reach it here.
  await page.getByRole("button", { name: /show the sale/ }).click();
  await page.waitForTimeout(600);
  const open = await page.locator("body").innerText();
  check(
    "tapping the total opens the sale",
    /Butter croissant/.test(open) && /Void, discount or comp/.test(open),
    open.slice(0, 200).replace(/\n/g, " \u00b7 "),
  );

  const opened = await sweep();
  check(
    `nothing inside the sale is smaller than ${REACH}px to press either`,
    opened.length === 0,
    opened.join(" | "),
  );

  await page.getByRole("button", { name: /hide the sale/ }).click();
  await page.waitForTimeout(400);

  /*
   * And the money, through the control the phone layout added.
   *
   * The bar offers cash and card as two buttons, so the press that chooses the
   * method is the press that takes the money — and React does not apply the
   * choice until the next render. A card sale rung here that reached the
   * server as cash would leave the drawer claiming the day's card takings, and
   * the person counting notes hunting for money that was never in the box.
   */
  const drawerBefore = await call<{ expectedCents: number | null }>(
    "/api/pos/drawers/current",
  );
  await page.getByRole("button", { name: /^Card \$/ }).click();
  await page.waitForTimeout(2500);
  const afterCard = await page.locator("body").innerText();
  check("a card sale goes through from the bar", /paid/i.test(afterCard));
  check(
    "and the sale shows itself without being asked, once it is paid",
    /Next sale/.test(afterCard),
    afterCard.slice(0, 200).replace(/\n/g, " \u00b7 "),
  );

  const drawerAfter = await call<{ expectedCents: number | null }>(
    "/api/pos/drawers/current",
  );
  check(
    "and it was taken as a card, so the drawer did not move",
    drawerAfter.expectedCents === drawerBefore.expectedCents,
    `${drawerBefore.expectedCents} before, ${drawerAfter.expectedCents} after`,
  );

  /*
   * A counter tablet on its side is the other device this is built for, and it
   * is deliberately not the same layout: there is room for the menu and the
   * sale at once, so nothing has to be opened and the bar is not drawn at all.
   */
  const tablet = { width: 1024, height: 768 };
  await page.setViewportSize(tablet);
  await page.goto(`${BASE}/pos`);
  await page.getByRole("button", { name: /^Butter croissant/ }).click();
  await page.waitForTimeout(1500);
  const panel = await page
    .getByRole("button", { name: /^Cash \$/ })
    .boundingBox();
  /*
   * What the geometry was, not only that it was wrong.
   *
   * This check failed twice with the same number, 851, and a number that does
   * not move between a fix and its predecessor is the fix saying it did
   * nothing. Which of the three things it depends on had not happened was not
   * in the message, so the second run taught nothing the first had not. The
   * column bounds itself by subtracting its own distance from the top of the
   * page, and all three — the distance, the bound it produced and the height
   * the card ended up with — are readable from the page.
   */
  const why = await page.evaluate(() => {
    const sale = document.getElementById("the-sale");
    const card = sale?.querySelector<HTMLElement>(":scope > *");
    if (!sale || !card) return "no sale column on the page";
    return [
      `--sale-top ${getComputedStyle(sale).getPropertyValue("--sale-top").trim() || "unset"}`,
      `card top ${Math.round(card.getBoundingClientRect().top)}`,
      `max-height ${getComputedStyle(card).maxHeight}`,
      `height ${Math.round(card.getBoundingClientRect().height)}`,
      `scrolls ${getComputedStyle(card).overflowY}`,
    ].join(", ");
  });
  check(
    "on a tablet on its side the sale is a column, with nothing to open",
    Boolean(panel) && (panel?.y ?? 0) + (panel?.height ?? 0) <= tablet.height,
    panel
      ? `${Math.round(panel.y + panel.height)}px down a ${tablet.height}px screen — ${why}`
      : `not drawn at all — ${why}`,
  );
  check(
    "and the bar is not drawn twice over it",
    (await page.getByRole("button", { name: /show the sale/ }).count()) === 0,
  );

  await page.setViewportSize({ width: 1400, height: 900 });

  /*
   * The other way of asking how a sale is served.
   *
   * `pos_settings.serving_prompt` offers two flows and only one existed until
   * 6 October: `inline`, the row over the basket, which everything above walks.
   * `first` asks before the menu appears at all, because in a dining room the
   * answer decides the price band and whether the kitchen sees the order, so
   * being asked after three items is being asked too late.
   *
   * Walked here because it cannot be walked anywhere else. The decision has
   * cases under it in `serving-question.test.ts`, and a decision is not a
   * screen: what those cannot say is whether the question draws, whether the
   * menu is actually out of reach behind it, and whether answering it gives the
   * till back. The first version of this flow passed every unit test in the
   * repository while the layout it shipped with made the whole menu
   * unclickable.
   */
  await call("/api/pos/settings", { servingPrompt: "first" }, "PATCH");
  await page.goto(`${BASE}/pos`);
  await page.waitForTimeout(1500);

  const asked = page.getByText(/How is this served\?/);
  check(
    "the till asks before the menu, where that was asked for",
    await asked.count().then((n) => n > 0),
  );

  /*
   * Out of reach, not merely out of sight. `display: none` is what takes the
   * menu out of the reading order as well as off the screen, and "the heading
   * is on the page" would pass just as well with the menu sitting behind it —
   * which is exactly the fault this flow shipped with.
   */
  check(
    "and the menu is out of reach behind it",
    !(await page
      .getByRole("button", { name: /^Butter croissant/ })
      .isVisible()
      .catch(() => false)),
  );

  const ways = page.locator("button", { hasText: /^Eat in$|^Takeaway$/ });
  if ((await ways.count()) > 0) {
    await ways.first().click();
    await page.waitForTimeout(1200);
  }
  check(
    "answering it gives the till back",
    await page
      .getByRole("button", { name: /^Butter croissant/ })
      .isVisible()
      .catch(() => false),
  );

  // And a sale rings under it, which is the whole point of having been asked.
  await page.getByRole("button", { name: /^Butter croissant/ }).click();
  await page.waitForTimeout(1200);
  const underIt = await page.locator("body").innerText();
  check(
    "and a sale rings up under the answer",
    /Butter croissant/.test(underIt),
    underIt.slice(0, 200).replace(/\n/g, " · "),
  );

  // Put it back, so anything added after this walks the flow everybody gets.
  await call("/api/pos/settings", { servingPrompt: "inline" }, "PATCH");
}

async function main() {
  console.log("smoke: making a database");
  await psql(`drop database if exists ${DB}`);
  await psql(`create database ${DB}`);

  const env = {
    DATABASE_URL: `${PG}/${DB}`,
    PORT: String(PORT),
    SENTRELLO_BASE_URL: BASE,
  };

  console.log("smoke: migrating");
  await mustRun("the migrations", "bun", ["run", "db:migrate"], env);
  console.log("smoke: building the web app");
  await mustRun(
    "building the shell",
    "bun",
    ["run", "--cwd", "apps/web", "build"],
    env,
  );

  /*
   * And the module's own screens, which are what this walks.
   *
   * The shell is `apps/web`; every screen the till draws comes out of
   * `packages/mod-pos/ui/index.js`, built by Vite and committed nowhere. This
   * script built the shell and not that — so it walked whatever the last
   * `build:ui` had left behind, which on 3 October was a copy of the till from
   * four hours earlier. A layout fix was made, smoked, and reported as not
   * working, because the browser never saw it.
   *
   * It is the one thing in this script whose staleness is invisible: a missing
   * bundle fails loudly, an old one passes or fails for reasons that have
   * nothing to do with the change in front of you.
   */
  console.log("smoke: building the screens this walks");
  await mustRun(
    "building the modules' screens",
    "bun",
    ["run", "build:ui"],
    env,
  );

  console.log("smoke: starting an instance");
  const server = spawn("bun", ["run", "apps/server/src/index.ts"], {
    cwd: ROOT,
    // The server only, never the builds above: a development build of the
    // screens wants a JSX runtime the app does not serve. A claim without a
    // setup token is accepted only in development.
    env: { ...process.env, ...env, NODE_ENV: "development" },
    stdio: "ignore",
  });

  try {
    if (!(await waitForServer()))
      throw new Error("the instance never answered");
    await seed();
    console.log("smoke: walking");
    await walk();
  } finally {
    server.kill();
    await psql(`drop database if exists ${DB}`);
  }

  if (problems.length > 0) {
    console.error(`\nsmoke: ${problems.length} problem(s)`);
    for (const problem of problems) console.error(`  - ${problem}`);
    process.exit(1);
  }
  console.log("\nsmoke: everything a person would notice is working");
}

/*
 * The message, not the stack.
 *
 * The routine failure here is a statement about the instance — short of a
 * module — and it is a sentence somebody has to read and act on. Sixty lines
 * of source context above it is how a clear message gets skimmed past.
 */
await main().catch((error: unknown) => {
  console.error(`\nsmoke: ${(error as Error).message}`);
  process.exit(1);
});
