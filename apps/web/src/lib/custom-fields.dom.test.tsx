import { GlobalRegistrator } from "@happy-dom/global-registrator";

GlobalRegistrator.register({ url: "http://localhost/" });
(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

import { afterAll, afterEach, expect, test } from "bun:test";
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { CustomField } from "./crm-settings";
import { CustomFieldEditor, CustomFields, CustomValues } from "./custom-fields";
import { type } from "./typing";

// After a beat: on a slow machine, work React scheduled before the last
// unmount still runs here, and it reads `window`.
afterAll(async () => {
  await new Promise((done) => setTimeout(done, 50));
  GlobalRegistrator.unregister();
});

/**
 * A business's own fields: filled in on a form, shown on the record, and
 * defined in settings.
 *
 * The value each kind of box hands back is what is stored, so it is read back
 * here — a number field that stored "12" as text, or an emptied box that
 * stored "" rather than nothing, would show on the record and sort wrongly in
 * a list.
 */
const roots: Root[] = [];
afterEach(() => {
  // Unmounted, or React's scheduled work outlives the DOM that afterAll
  // removes and fails the run with "window is not defined".
  act(() => {
    for (const root of roots.splice(0)) root.unmount();
  });
  document.body.innerHTML = "";
});

function draw(element: React.ReactNode) {
  const node = document.createElement("div");
  document.body.append(node);
  const root = createRoot(node);
  roots.push(root);
  act(() => root.render(element));
  return node;
}

const fields: CustomField[] = [
  { id: "gate", label: "Gate code", type: "text", appliesTo: "contact" },
  { id: "dogs", label: "Dogs", type: "number", appliesTo: "contact" },
  { id: "since", label: "Customer since", type: "date", appliesTo: "contact" },
  {
    id: "access",
    label: "Access",
    type: "select",
    appliesTo: "contact",
    options: ["Key safe", "Tenant lets us in"],
  },
  { id: "vip", label: "VIP", type: "checkbox", appliesTo: "contact" },
];

type Values = Record<string, string | number | boolean | null>;

/** What the last render held, so a test can read what a box stored. */
let latest: Values = {};
function Form() {
  const [values, setValues] = useState<Values>({ gate: "1234" });
  latest = values;
  return <CustomFields fields={fields} values={values} onChange={setValues} />;
}

let defined: CustomField[] = [];
function Editor() {
  const [list, setList] = useState<CustomField[]>([]);
  defined = list;
  return (
    <CustomFieldEditor
      fields={list}
      onChange={setList}
      subjects={[
        { value: "contact", label: "Contacts" },
        { value: "company", label: "Companies" },
      ]}
      needs={{ crm: ["update"] }}
    />
  );
}

test("each kind of box stores its own kind of value", () => {
  const node = draw(<Form />);
  const inputs = [...node.querySelectorAll<HTMLInputElement>("input")];
  const [gate, dogs, since, vip] = inputs;
  if (!gate || !dogs || !since || !vip) throw new Error("missing boxes");
  expect(gate.value).toBe("1234");
  expect(dogs.type).toBe("number");
  expect(since.type).toBe("date");

  type(dogs, "2");
  expect(latest.dogs).toBe(2);
  type(gate, "");
  expect(latest.gate).toBeNull();
  type(since, "2026-03-01");
  expect(latest.since).toBe("2026-03-01");
  act(() => vip.click());
  expect(latest.vip).toBe(true);

  const select = node.querySelector("select");
  act(() => {
    if (!select) return;
    select.value = "Key safe";
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  expect(latest.access).toBe("Key safe");
  act(() => {
    if (!select) return;
    select.value = "";
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  expect(latest.access).toBeNull();
});

test("no fields draws nothing at all", () => {
  const node = draw(
    <CustomFields fields={[]} values={{}} onChange={() => {}} />,
  );
  expect(node.innerHTML).toBe("");
});

test("the record shows only what was filled in, each in its own words", () => {
  const node = draw(
    <CustomValues
      fields={fields}
      values={{
        gate: "",
        dogs: 0,
        since: "2026-03-01T00:00:00.000Z",
        access: null,
        vip: false,
      }}
    />,
  );
  const text = node.textContent ?? "";
  expect(text).not.toContain("Gate code");
  expect(text).not.toContain("Access");
  // Zero dogs and a no are answers, not blanks.
  expect(text).toContain("Dogs0");
  expect(text).toContain("VIPNo");
  expect(text).toContain("Mar 1, 2026");
});

test("nothing filled in leaves no empty panel on the record", () => {
  const node = draw(<CustomValues fields={fields} values={null} />);
  expect(node.innerHTML).toBe("");
});

test("settings can add, rename, retype and remove a field", () => {
  const node = draw(<Editor />);
  expect(node.textContent).toContain("None yet.");

  const add = [...node.querySelectorAll("button")].find(
    (b) => b.textContent === "Add a field",
  );
  act(() => add?.click());
  expect(defined).toEqual([
    { id: "", label: "", type: "text", appliesTo: "contact" },
  ]);

  const name = node.querySelector<HTMLInputElement>(
    '[aria-label="Field name"]',
  );
  if (!name) throw new Error("no name box");
  type(name, "Floor");
  for (const [label, value] of [
    ["Kind of field", "select"],
    ["Where it appears", "company"],
  ]) {
    const select = node.querySelector<HTMLSelectElement>(
      `[aria-label="${label}"]`,
    );
    act(() => {
      if (!select) return;
      select.value = value as string;
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
  }
  expect(defined[0]).toMatchObject({
    label: "Floor",
    type: "select",
    appliesTo: "company",
  });
  // A list field asks for its choices.
  expect(
    node.querySelector('[placeholder="Key safe, Tenant lets us in"]'),
  ).not.toBeNull();

  act(() =>
    node
      .querySelector<HTMLButtonElement>('[aria-label="Remove the Floor field"]')
      ?.click(),
  );
  expect(defined).toEqual([]);
});
