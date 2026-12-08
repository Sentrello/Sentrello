import { GlobalRegistrator } from "@happy-dom/global-registrator";

GlobalRegistrator.register({ url: "http://localhost/" });
(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

import { afterAll, afterEach, expect, test } from "bun:test";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MenuItem, Row, RowMenu, Table } from "./ui";

afterAll(() => GlobalRegistrator.unregister());

/*
 * Unmounted, not wiped.
 *
 * `document.body.innerHTML = ""` is the usual teardown and it is wrong for a
 * component that portals: it removes the panel from the body behind React's
 * back, and the next unmount throws `removeChild ... not a child of this
 * node`. Which is a fair complaint. Let React take its own nodes out.
 */
const mounted: { unmount: () => void }[] = [];
afterEach(() => {
  for (const root of mounted.splice(0)) act(() => root.unmount());
  document.body.innerHTML = "";
});

/**
 * The menu has to open outside the table, or it is cut in half.
 *
 * James reported this on the CRM's forms screen — "a UI issue when clicking
 * the 3 dots" — and it was on four screens, for one reason belonging to none
 * of them. `Table` wraps itself in `overflow-x-auto` so narrow screens scroll
 * sideways rather than burst, and CSS will not let a box be clipped on one
 * axis and visible on the other: `overflow-x: auto` makes the vertical axis
 * `auto` too. A panel positioned inside a cell is therefore cut off at the
 * table's bottom edge.
 *
 * No z-index fixes that, because clipping is not a stacking question. The only
 * fix is to not be inside the table, which is what this asserts: the panel's
 * parent is `document.body`.
 *
 * Asserting on the DOM parent rather than on a screenshot because that *is*
 * the fix. A visual check would pass on any table short enough to have room
 * beneath it, which is every table in a test and no table in a business.
 */
function openMenu() {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  mounted.push(root);
  act(() => {
    root.render(
      <Table headers={["Name", ""]}>
        <Row>
          <td>Contact us</td>
          <td>
            <RowMenu label="Contact us">
              {(close) => (
                <button type="button" className="menu-item" onClick={close}>
                  Edit questions
                </button>
              )}
            </RowMenu>
          </td>
        </Row>
      </Table>,
    );
  });

  const trigger = document.querySelector<HTMLButtonElement>(
    '[aria-label="More for Contact us"]',
  );
  if (!trigger) throw new Error("no trigger rendered");
  act(() => trigger.click());
  return { trigger, host, root };
}

test("the panel is portalled to the body, not left inside the scrolling table", () => {
  const { host } = openMenu();

  const panel = document.querySelector(".menu-panel");
  expect(panel).not.toBeNull();

  // The whole fix, in one assertion.
  expect(panel?.parentElement).toBe(document.body);

  // And the belt: nothing between the panel and the body clips it.
  expect(host.querySelector(".menu-panel")).toBeNull();
  expect(document.querySelector(".overflow-x-auto")).not.toBeNull();
});

/**
 * A menu, with the keys a menu has.
 *
 * `role="menu"` was on the panel for months with plain buttons inside, which
 * axe calls **critical**: a `menu` may only contain `menuitem`. It was then
 * taken off, rightly, because the role promises arrows, Home and End and none
 * were there. That left a screen reader with an unnamed run of buttons and no
 * word that anything had opened. Now every control in the panel is a
 * `menuitem`, whoever drew it, and the keys work.
 */
test("the panel is a menu, and everything in it is a menu item", () => {
  const { trigger } = openMenu();
  const panel = document.querySelector(".menu-panel");
  expect(panel?.getAttribute("role")).toBe("menu");
  expect(panel?.getAttribute("aria-label")).toBe("More for Contact us");
  expect(trigger.getAttribute("aria-haspopup")).toBe("menu");
  const controls = [...(panel?.querySelectorAll("button, a") ?? [])];
  expect(controls.length).toBeGreaterThan(0);
  // The fixture's item is a plain button, as a module's may be.
  for (const control of controls) {
    expect(control.getAttribute("role")).toBe("menuitem");
  }
});

test("arrows, Home, End and a letter move through the items, and wrap", () => {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  mounted.push(root);
  act(() => {
    root.render(
      <RowMenu label="INV-0042">
        {() => (
          <>
            <MenuItem>Send it</MenuItem>
            <MenuItem unavailable="Nothing is owed on it">Void</MenuItem>
            <MenuItem>Copy</MenuItem>
            <MenuItem>Delete</MenuItem>
          </>
        )}
      </RowMenu>,
    );
  });
  act(() =>
    document
      .querySelector<HTMLButtonElement>('[aria-label="More for INV-0042"]')
      ?.click(),
  );
  const at = () => document.activeElement?.textContent;
  const press = (key: string) => {
    const event = new KeyboardEvent("keydown", {
      key,
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      document.dispatchEvent(event);
    });
    return event.defaultPrevented;
  };
  expect(at()).toBe("Send it");
  // Past the dimmed one, and the page does not scroll under the key.
  expect(press("ArrowDown")).toBe(true);
  expect(at()).toBe("Copy");
  press("ArrowDown");
  expect(at()).toBe("Delete");
  press("ArrowDown");
  expect(at()).toBe("Send it");
  press("ArrowUp");
  expect(at()).toBe("Delete");
  press("Home");
  expect(at()).toBe("Send it");
  press("End");
  expect(at()).toBe("Delete");
  press("c");
  expect(at()).toBe("Copy");
  // A key that is nothing here is left to the browser.
  expect(press("x")).toBe(false);
  expect(at()).toBe("Copy");
  expect(document.querySelector(".menu-panel")).not.toBeNull();
});

/** Outside a menu the same component is a plain inline action. */
test("a menu item outside a menu claims no menu role", () => {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  mounted.push(root);
  act(() => {
    root.render(<MenuItem>Retire</MenuItem>);
  });
  expect(host.querySelector("button")?.getAttribute("role")).toBeNull();
});

/**
 * Focus follows the press into the panel.
 *
 * The panel is portalled onto `document.body`, so it sits at the end of the
 * document however near the row it looks. Tab from the trigger therefore went
 * to the next row, and the only way to reach Void or Delete without a mouse
 * was to tab through the rest of the screen. Escape and returning focus to
 * the trigger were here already; this is the other half of them.
 */
/**
 * The same component, two shapes, decided by whether a menu is around it.
 *
 * `MenuItem` became the shape of every small inline action, because it is the
 * only primitive that takes a permission without drawing a full button — and
 * `.menu-item` is a menu line: full width, its own line, left-aligned. In a
 * table's right-aligned last cell holding two actions, all three are wrong.
 */
test("a menu item is a menu line inside a menu and an inline action outside one", () => {
  openMenu();
  const inside = document.querySelector(".menu-panel .menu-item");
  expect(inside).not.toBeNull();
  expect(inside?.className).not.toContain("menu-item-inline");

  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  mounted.push(root);
  act(() => {
    root.render(<MenuItem>Retire</MenuItem>);
  });
  const outside = host.querySelector("button");
  expect(outside?.className).toContain("menu-item-inline");
  expect(outside?.className.split(/\s+/)).not.toContain("menu-item");
});

test("opening it moves focus into the panel", () => {
  openMenu();
  const item = document.querySelector<HTMLButtonElement>(".menu-item");
  expect(document.activeElement).toBe(item);
});

test("the trigger says whether it is open, and the items can close it", () => {
  const { trigger } = openMenu();
  expect(trigger.getAttribute("aria-expanded")).toBe("true");
  expect(trigger.getAttribute("aria-haspopup")).toBe("menu");

  const item = document.querySelector<HTMLButtonElement>(".menu-item");
  if (!item) throw new Error("no item rendered");
  act(() => item.click());

  expect(document.querySelector(".menu-panel")).toBeNull();
  expect(trigger.getAttribute("aria-expanded")).toBe("false");
});

test("Escape closes it", () => {
  const { trigger } = openMenu();
  act(() => {
    document.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
    );
  });
  expect(document.querySelector(".menu-panel")).toBeNull();
  expect(trigger.getAttribute("aria-expanded")).toBe("false");
});

/**
 * Focus lands back on the trigger, not on the body.
 *
 * The panel unmounted under a focused item and focus fell to the body, so a
 * keyboard user went back to the top of the page after every row action. An
 * item that opens a dialog was worse: the dialog recorded the body as its
 * opener and lost focus a second time on close.
 */
test("pressing an item puts focus back on the trigger", () => {
  const { trigger } = openMenu();
  const item = document.querySelector<HTMLButtonElement>(".menu-item");
  if (!item) throw new Error("no item rendered");
  item.focus();
  act(() => item.click());
  expect(document.activeElement).toBe(trigger);
});

test("tabbing out of the panel closes it", () => {
  const { trigger } = openMenu();
  const elsewhere = document.createElement("button");
  document.body.append(elsewhere);
  act(() => elsewhere.focus());
  expect(document.querySelector(".menu-panel")).toBeNull();
  expect(trigger.getAttribute("aria-expanded")).toBe("false");
});
