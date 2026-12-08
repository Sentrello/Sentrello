import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { everyProduct } from "./every-product";
import { api, money, ui } from "./runtime";

const {
  Button,
  Card,
  ConfirmButton,
  Empty,
  ErrorNote,
  Field,
  Input,
  Loading,
  Page,
  Row,
  SectionHeading,
  Select,
  Table,
  Toolbar,
  Writable,
  formatMoney,
  muted,
} = ui;

/**
 * Prices that are on for part of the week.
 *
 * A happy hour, a lunch deal, a late licence. The screen is one list because
 * that is the question a publican has — "what is on offer, and is it on now" —
 * and the answer has to be readable without doing arithmetic on minutes.
 */

interface WindowItem {
  variantId: string;
  variantName: string | null;
  currency: string;
  priceCents: number;
  ordinaryCents: number;
}

interface PriceWindow {
  id: string;
  name: string;
  weekdays: number[];
  startMinute: number;
  endMinute: number;
  atTill: boolean;
  online: boolean;
  active: boolean;
  onNow: boolean;
  items: WindowItem[];
}

/** ISO weekdays, in the order anybody reads a week. */
const DAYS = [
  [1, "Mon"],
  [2, "Tue"],
  [3, "Wed"],
  [4, "Thu"],
  [5, "Fri"],
  [6, "Sat"],
  [7, "Sun"],
] as const;

const clock = (minute: number) =>
  `${String(Math.floor(minute / 60) % 24).padStart(2, "0")}:${String(
    minute % 60,
  ).padStart(2, "0")}`;

/**
 * "Mon–Fri" where the days run together, and "Mon, Wed, Fri" where they do not.
 *
 * Seven checkboxes read back as seven checkboxes, which is unreadable at a
 * glance on a list of offers. A publican knows "Mon–Fri" at sight.
 */
function days(weekdays: number[]): string {
  if (weekdays.length === 0) return "No days — never on";
  if (weekdays.length === 7) return "Every day";
  const sorted = [...weekdays].sort((a, b) => a - b);
  const label = (n: number) => DAYS.find(([d]) => d === n)?.[1] ?? String(n);
  const runs: number[][] = [];
  for (const day of sorted) {
    const last = runs[runs.length - 1];
    if (last && day === (last[last.length - 1] ?? 0) + 1) last.push(day);
    else runs.push([day]);
  }
  return runs
    .map((run) =>
      run.length >= 3
        ? `${label(run[0] ?? 0)}–${label(run[run.length - 1] ?? 0)}`
        : run.map(label).join(", "),
    )
    .join(", ");
}

export function TimedPrices() {
  const qc = useQueryClient();
  const [name, setName] = useState("");
  const [start, setStart] = useState("12:00");
  const [end, setEnd] = useState("16:00");
  const [chosen, setChosen] = useState<number[]>([1, 2, 3, 4, 5]);
  const [atTill, setAtTill] = useState(true);
  const [online, setOnline] = useState(false);

  const list = useQuery({
    queryKey: ["shop", "price-windows"],
    queryFn: () => api<{ windows: PriceWindow[] }>("/api/shop/price-windows"),
  });
  const refresh = () =>
    qc.invalidateQueries({ queryKey: ["shop", "price-windows"] });

  const create = useMutation({
    mutationFn: () =>
      api("/api/shop/price-windows", {
        method: "POST",
        body: JSON.stringify({
          name,
          weekdays: chosen,
          startMinute: start,
          endMinute: end,
          atTill,
          online,
        }),
      }),
    onSuccess: () => {
      setName("");
      refresh();
    },
  });

  const change = useMutation({
    mutationFn: (input: {
      id: string;
      active?: boolean;
      online?: boolean;
      atTill?: boolean;
    }) =>
      api(`/api/shop/price-windows/${input.id}`, {
        method: "PUT",
        body: JSON.stringify({
          ...(input.active === undefined ? {} : { active: input.active }),
          ...(input.online === undefined ? {} : { online: input.online }),
          ...(input.atTill === undefined ? {} : { atTill: input.atTill }),
        }),
      }),
    onSuccess: refresh,
  });

  const remove = useMutation({
    mutationFn: (id: string) =>
      api(`/api/shop/price-windows/${id}`, { method: "DELETE" }),
    onSuccess: refresh,
  });

  /**
   * What the offer covers, sent as a whole list.
   *
   * The route replaces the list rather than taking a row at a time, so two
   * people editing at once cannot silently merge their answers — and the screen
   * never has to reconcile.
   */
  const setItems = useMutation({
    mutationFn: (input: { id: string; items: WindowItem[] }) =>
      api(`/api/shop/price-windows/${input.id}/items`, {
        method: "PUT",
        body: JSON.stringify({
          items: input.items.map((i) => ({
            variantId: i.variantId,
            currency: i.currency,
            priceCents: i.priceCents,
          })),
        }),
      }),
    onSuccess: refresh,
  });

  /**
   * The shop's own currency, because an offer is priced in it.
   *
   * Read rather than assumed: `?? "USD"` would price a British or Canadian
   * shop's happy hour in dollars, and this platform has written that bug
   * enough times to have a guard for it.
   */
  const settings = useQuery({
    queryKey: ["shop", "settings"],
    queryFn: () =>
      api<{ settings: { currency: string } }>("/api/shop/settings"),
  });

  /** Everything sellable, so an offer can be hung on any of it. */
  const choices = useQuery({
    queryKey: ["shop", "variants", "all"],
    queryFn: () =>
      everyProduct((path) =>
        api<{
          products: {
            name: string;
            variants: {
              id: string;
              name: string | null;
              priceCents: number;
            }[];
          }[];
        }>(path),
      ),
  });

  if (list.isLoading) return <Loading />;
  if (list.error) return <ErrorNote error={list.error} />;
  const windows = list.data?.windows ?? [];

  const toggleDay = (day: number) =>
    setChosen((was) =>
      was.includes(day) ? was.filter((d) => d !== day) : [...was, day],
    );

  /** Where it applies, said in words rather than two ticks. */
  const where = (w: PriceWindow) =>
    w.atTill && w.online
      ? "Counter and website"
      : w.atTill
        ? "Counter only"
        : w.online
          ? "Website only"
          : "Nowhere";

  return (
    <Page>
      <Card className="p-0">
        <div className="p-(--pad-panel) pb-0">
          <SectionHeading>Timed prices</SectionHeading>
          <p className="mt-1 text-sm" style={muted}>
            An offer that switches itself on and off — a happy hour, a lunch
            deal, a late licence. It changes the price of the things you put on
            it and nothing else. Times are your own, read off the timezone on
            your business.
          </p>
        </div>

        {windows.length === 0 ? (
          <Empty title="Nothing on a timer">
            Add one below. Monday to Friday, noon until four, is the usual
            shape.
          </Empty>
        ) : (
          <div className="p-(--pad-panel)">
            <Table
              headers={["Offer", "When", "Where", "On", "Now", "Items", ""]}
            >
              {windows.map((w) => (
                <Row key={w.id}>
                  <td className="py-2 font-medium">{w.name}</td>
                  <td style={muted}>
                    {days(w.weekdays)}, {clock(w.startMinute)}–
                    {clock(w.endMinute)}
                    {/*
                      An offer that runs past midnight is the one people get
                      wrong, so the screen says so rather than leaving somebody
                      to notice the second number is smaller than the first.
                    */}
                    {w.endMinute <= w.startMinute ? (
                      <span className="ml-1 text-xs" style={muted}>
                        (through to the next morning)
                      </span>
                    ) : null}
                  </td>
                  <td style={muted}>{where(w)}</td>
                  <td>
                    <Button
                      needs={{ shop: ["update"] }}
                      onClick={() =>
                        change.mutate({ id: w.id, active: !w.active })
                      }
                    >
                      {w.active ? "On" : "Off"}
                    </Button>
                  </td>
                  {/*
                    Whether it is on at this moment, answered by the server with
                    the same function the pricing uses.

                    A schedule is the one setting nobody can check by reading it
                    back: "Mon–Fri 12:00–16:00" looks right whether or not the
                    code agrees, and an offer that is quietly never on is a
                    business wondering why nobody is getting it.
                  */}
                  <td style={muted}>{w.onNow ? "Yes" : "No"}</td>
                  <td style={muted}>
                    <OnOffer
                      window={w}
                      currency={settings.data?.settings.currency ?? null}
                      products={choices.data?.products ?? []}
                      onChange={(items) => setItems.mutate({ id: w.id, items })}
                    />
                  </td>
                  <td>
                    <ConfirmButton
                      needs={{ shop: ["delete"] }}
                      title={`Remove ${w.name}?`}
                      message="The prices on it go back to normal straight away. Nothing already sold changes."
                      danger
                      onConfirm={() => remove.mutate(w.id)}
                    >
                      Remove
                    </ConfirmButton>
                  </td>
                </Row>
              ))}
            </Table>
            {change.error ? <ErrorNote error={change.error} /> : null}
            {remove.error ? <ErrorNote error={remove.error} /> : null}
            {setItems.error ? <ErrorNote error={setItems.error} /> : null}
          </div>
        )}
      </Card>

      <Card>
        <SectionHeading>Add an offer</SectionHeading>
        {/* The day and place toggles are buttons that only shape the form, so
            they had no `needs` of their own; the fieldset dims them with the
            boxes, since all of it ends in a post on `shop:["create"]`. */}
        <Writable needs={{ shop: ["create"] }}>
          <Toolbar>
            <Field label="Name">
              <Input
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="Happy hour"
              />
            </Field>
            <Field label="From">
              <Input
                type="time"
                value={start}
                onChange={(e) => setStart(e.target.value)}
              />
            </Field>
            <Field label="Until">
              <Input
                type="time"
                value={end}
                onChange={(e) => setEnd(e.target.value)}
              />
            </Field>
          </Toolbar>

          <div className="mt-2 flex flex-wrap gap-2">
            {DAYS.map(([day, label]) => (
              <Button
                key={day}
                onClick={() => toggleDay(day)}
                aria-pressed={chosen.includes(day)}
              >
                {chosen.includes(day) ? `${label} ✓` : label}
              </Button>
            ))}
          </div>

          <div className="mt-2 flex flex-wrap gap-2">
            <Button onClick={() => setAtTill(!atTill)} aria-pressed={atTill}>
              {atTill ? "At the counter ✓" : "At the counter"}
            </Button>
            <Button onClick={() => setOnline(!online)} aria-pressed={online}>
              {online ? "On the website ✓" : "On the website"}
            </Button>
          </div>
          <p className="mt-2 text-sm" style={muted}>
            Most offers like this are for people who are there. Turn the website
            on only if somebody ordering a delivery at half past two should get
            it too.
          </p>

          <Toolbar>
            <Button
              needs={{ shop: ["create"] }}
              onClick={() => create.mutate()}
              disabled={!name.trim() || chosen.length === 0}
            >
              Add offer
            </Button>
          </Toolbar>
        </Writable>
        {create.error ? <ErrorNote error={create.error} /> : null}
        <p className="mt-2 text-sm" style={muted}>
          Add the offer first, then choose which drinks and dishes are on it
          from the product itself.
        </p>
      </Card>
    </Page>
  );
}

/**
 * Which things an offer covers, and what they cost while it is on.
 *
 * Its own component because the row would otherwise be a table inside a table
 * cell, and because adding a drink to a happy hour is the thing somebody does
 * most on this screen — it should not be three clicks away on another page.
 *
 * The ordinary price is shown beside the offer price, since "£4" means nothing
 * without "was £7" and a publican setting one up is deciding the gap.
 */
function OnOffer({
  window: w,
  currency,
  products,
  onChange,
}: {
  window: PriceWindow;
  /** The shop's own, and null until it has loaded. */
  currency: string | null;
  products: {
    name: string;
    variants: { id: string; name: string | null; priceCents: number }[];
  }[];
  onChange: (items: WindowItem[]) => void;
}) {
  const [variantId, setVariantId] = useState("");
  const [price, setPrice] = useState("");

  const everything = products.flatMap((p) =>
    p.variants.map((v) => ({
      id: v.id,
      label: v.name ? `${p.name} — ${v.name}` : p.name,
      priceCents: v.priceCents,
    })),
  );
  const already = new Set(w.items.map((i) => i.variantId));
  const addable = everything.filter((v) => !already.has(v.id));

  const add = () => {
    const chosen = everything.find((v) => v.id === variantId);
    if (!chosen) return;
    // Cents, from pounds-and-pence typed into a box. Money is integer cents
    // everywhere in this platform and the conversion belongs at the edge.
    // Read as figures and never as a float: "1,50" was not a number and
    // "1e2" was a hundred.
    const got = money.read(price);
    if ("reason" in got || got.value < 0) return;
    const cents = got.value;
    onChange([
      ...w.items,
      {
        variantId: chosen.id,
        variantName: chosen.label,
        // The shop's own currency, and never a guess at one. A second currency
        // on the same window is set through the API.
        currency: w.items[0]?.currency ?? currency ?? "",
        priceCents: cents,
        ordinaryCents: chosen.priceCents,
      },
    ]);
    setVariantId("");
    setPrice("");
  };

  return (
    <div className="flex flex-col gap-1">
      {w.items.length === 0 ? (
        <span style={muted}>
          Nothing on it yet, so this offer changes no prices.
        </span>
      ) : (
        w.items.map((i) => (
          <span key={i.variantId}>
            {/* In the item's own currency: the shop's can differ from the
                business's, which is what a bare formatMoney prints. */}
            {i.variantName ?? "An item"} {formatMoney(i.priceCents, i.currency)}{" "}
            <span style={muted}>
              was {formatMoney(i.ordinaryCents, i.currency)}
            </span>{" "}
            <Button
              needs={{ shop: ["update"] }}
              onClick={() =>
                onChange(w.items.filter((x) => x.variantId !== i.variantId))
              }
            >
              Take off
            </Button>
          </span>
        ))
      )}
      <Toolbar>
        <Field label="Add">
          {/* `needs` on each rather than a fieldset: this sits in every row,
              and a fieldset would say its sentence once per offer. */}
          <Select
            value={variantId}
            needs={{ shop: ["update"] }}
            onChange={(e) => setVariantId(e.target.value)}
          >
            <option value="">Choose something…</option>
            {addable.map((v) => (
              <option key={v.id} value={v.id}>
                {v.label} ({formatMoney(v.priceCents, currency ?? undefined)})
              </option>
            ))}
          </Select>
        </Field>
        <Field label="Price while on">
          <Input
            figure="money"
            value={price}
            needs={{ shop: ["update"] }}
            onChange={(e) => setPrice(e.target.value)}
            placeholder="4.00"
          />
        </Field>
        <Button
          needs={{ shop: ["update"] }}
          onClick={add}
          // Nothing can be added before the shop's currency is known: a price
          // with no currency on it is not a price.
          disabled={
            !variantId ||
            price.trim() === "" ||
            money.problem(price) !== undefined ||
            !currency
          }
        >
          Add
        </Button>
      </Toolbar>
    </div>
  );
}
