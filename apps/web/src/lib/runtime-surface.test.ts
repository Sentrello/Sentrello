import { expect, test } from "bun:test";
import type {
  SentrelloListUi,
  SentrelloUi,
} from "@sentrello/module-sdk/ui-runtime";
import {
  CHART_MEMBERS,
  LIST_UI_MEMBERS,
  UI_MEMBERS,
} from "@sentrello/module-sdk/ui-runtime";
import * as charts from "./charts";
import * as listUi from "./list-ui";
import * as ui from "./ui";

/**
 * What modules are promised, and what Core actually exports, are the same list.
 *
 * Each module used to carry its own hand-written copy of this declaration —
 * eleven of them, none agreeing, several missing primitives that had existed
 * for months. A module can only use what its copy declares, so `Tabs` being
 * absent from three of them is the whole reason three modules hand-rolled tab
 * strips. One declaration, checked here against the real thing.
 */
test("every primitive the SDK promises modules is exported by ui.tsx", () => {
  const exported = new Set(Object.keys(ui));
  const missing = UI_MEMBERS.filter((name) => !exported.has(name));
  expect(missing).toEqual([]);
});

/**
 * Host-only exports — real members of `ui.tsx`, deliberately left out of what
 * modules are promised. Adding a name here is a decision, not a place to park
 * something the SDK side forgot: say why, the way the one entry below does.
 */
const UI_HOST_ONLY = [
  // Sets formatting for the whole application (currency, locale). A module
  // choosing that for every other module would be a module setting policy for
  // the host, not a screen using a primitive.
  "setFormats",
  // The raised-surface style object, exported for `AuthShell` — the card on
  // the four screens that draw before anybody is signed in, and therefore
  // before any module exists to want it. A module wanting a raised surface
  // wants `Card`, which is the same thing with the padding decided.
  "raised",
  // A document line's quantity, for the host's own invoice and quote views.
  // A module prints a count with `formatCount`.
  "formatQuantity",
  // The business's country, for the host's own invoice editor. A module asks
  // `/api/_meta`, which carries the country and the tax regimes together.
  "businessCountry",
  // The question `ConfirmButton` asks, for the host's quotes list, whose row
  // menu closes as an item is pressed. A module asks with `ConfirmButton`.
  "ConfirmDialog",
  // The strict reader of a typed amount, for the host's credit note dialog
  // and payment box. A module has the same reader as `money.read`,
  // `money.problem` and an `Input` with `figure=`.
  "typedMoney",
  // The books' currency, for the host's VAT screen, which has to know whether
  // a return could be filed at all. A module asks `/api/_meta`.
  "booksCurrency",
];

/**
 * The reverse of the test above: a primitive added to `ui.tsx` and forgotten
 * in `UI_MEMBERS` reaches every module at runtime through `window.__sentrello`
 * but stays invisible to a TypeScript-strict module, which can only see what
 * the SDK declares. That gap is the one this branch exists to close — the old
 * per-module declarations missed primitives that had existed for months, and
 * a single shared list that only checks one direction reproduces the same
 * failure in one place instead of eleven.
 */
test("every export of ui.tsx is either promised to modules or explicitly host-only", () => {
  const exported = Object.keys(ui);
  const known = new Set([...UI_MEMBERS, ...UI_HOST_ONLY]);
  const unaccounted = exported.filter((name) => !known.has(name));
  expect(unaccounted).toEqual([]);
});

/**
 * The type side of the same question.
 *
 * The test above catches a name that went away. This catches a name whose
 * *shape* changed — a prop renamed, an argument added — which the runtime check
 * cannot see and which reaches a module as a broken screen rather than an error.
 */
test("ui.tsx still satisfies the declared surface", () => {
  const surface: SentrelloUi = ui;
  expect(typeof surface.Card).toBe("function");
});

/**
 * The same drift check, one layer down, for the list machinery.
 *
 * `SentrelloListUi` promises modules `useListState`, `Pagination`, and the
 * rest. Without this, a member could be renamed or removed in `list-ui.tsx`
 * and nothing here would notice until a module's screen broke on it.
 */
test("every member the SDK promises modules is exported by list-ui.tsx", () => {
  const exported = new Set(Object.keys(listUi));
  const missing = LIST_UI_MEMBERS.filter((name) => !exported.has(name));
  expect(missing).toEqual([]);
});

/**
 * The reverse, for the list machinery — no exceptions today. Unlike `ui.tsx`,
 * nothing in `list-ui.tsx` is host-only: every export is something a list
 * screen uses, Core's own included.
 */
test("every export of list-ui.tsx is promised to modules", () => {
  const exported = Object.keys(listUi);
  const known = new Set<string>(LIST_UI_MEMBERS);
  const unaccounted = exported.filter((name) => !known.has(name));
  expect(unaccounted).toEqual([]);
});

/**
 * The shape check for the list machinery, same reasoning as the one above for
 * `SentrelloUi`: a member surviving under the same name but a changed shape —
 * a renamed prop, an added argument — passes the name checks above and would
 * only surface as a broken module screen.
 *
 * `FilterGroup.icon` is excluded: the SDK widens it to `string` rather than
 * `IconName`, because typing it precisely would put a dependency on Core's
 * icon set into the SDK, which every module would then inherit.
 */
test("list-ui.tsx still satisfies the declared surface, apart from FilterGroup", () => {
  const surface: Omit<SentrelloListUi, "FilterGroup"> = listUi;
  expect(typeof surface.useListState).toBe("function");
});

/**
 * A prop Core honours and the SDK never mentions.
 *
 * `needs` was added to `Input` in `ui.tsx` and not to the declaration modules
 * read, and every test in this file stayed green: a component that accepts
 * *more* props is still assignable to one declaring fewer, because the extra
 * one is optional. So Core worked, and a module writing `needs` on an `Input`
 * got TS2769 with no hint that the implementation had it all along. Found in
 * a module the same afternoon the prop was added.
 *
 * Typed through the declared surface rather than through `ui.tsx`, which is
 * the whole point: this fails to compile when the SDK forgets one, and the
 * failure lands here rather than in somebody else's repository.
 */
test("every primitive that can be refused declares it to modules", () => {
  const needs = { crm: ["update"] };

  /*
   * One constant each, never a union.
   *
   * The first version of this test put all five in an
   * `Array<A | B | C | D | E>`, which checks nothing: an object literal
   * carrying `needs` satisfies the array if *any* member declares it, so four
   * of the five could lose the prop in silence. A guard written to catch a
   * gap and unable to see four fifths of it is the same bug as the one it was
   * written about.
   */
  const button: React.ComponentProps<SentrelloUi["Button"]> = {
    children: "Delete",
    needs,
  };
  const menuItem: React.ComponentProps<SentrelloUi["MenuItem"]> = {
    children: "Delete",
    needs,
  };
  const select: React.ComponentProps<SentrelloUi["Select"]> = {
    children: "Open",
    needs,
  };
  const input: React.ComponentProps<SentrelloUi["Input"]> = { needs };
  const confirm: React.ComponentProps<SentrelloUi["ConfirmButton"]> = {
    title: "Delete it?",
    message: "This cannot be undone.",
    onConfirm: () => {},
    children: "Delete",
    needs,
  };

  for (const props of [button, menuItem, select, input, confirm]) {
    expect(props.needs).toEqual(needs);
  }
});

/**
 * The charts, by the same rule as everything else.
 *
 * They were Core's alone for months while every module drew its own divs — and
 * the divs are not the same chart: a bar that is a button, the series as one
 * sentence for a screen reader, a zero drawn as a hairline, and a bar that
 * opens the rows behind it are all things that were found and fixed here while
 * the copies stayed as they were.
 */
test("every chart the SDK promises modules is exported by charts.tsx", () => {
  const exported = new Set(Object.keys(charts));
  expect(CHART_MEMBERS.filter((name) => !exported.has(name))).toEqual([]);
});

/**
 * Host-only chart exports: real members of `charts.tsx` deliberately not
 * promised. Both are types or a type's helper rather than something to draw.
 */
const CHART_HOST_ONLY = [
  // The axis formatter's own type. A module passes a function; it does not need
  // the name of the shape.
  "Format",
];

test("every export of charts.tsx is promised or explicitly host-only", () => {
  const known = new Set<string>([...CHART_MEMBERS, ...CHART_HOST_ONLY]);
  expect(Object.keys(charts).filter((name) => !known.has(name))).toEqual([]);
});
