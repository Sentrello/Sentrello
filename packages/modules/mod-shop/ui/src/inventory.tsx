import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { api, listUi, ui } from "./runtime";

const {
  Button,
  ConfirmButton,
  Card,
  Empty,
  ErrorNote,
  CountrySelect,
  Field,
  Input,
  Loading,
  Page,
  PageActions,
  Row,
  SectionHeading,
  Select,
  Table,
  Toolbar,
  Writable,
  formatDate,
  muted,
} = ui;
const { useListState, Pagination, SortMenu, useColumns, ColumnsMenu } = listUi;

import { addressLabels } from "../../src/address-labels";
import { RegionField } from "./region-field";

/**
 * Stock, and where it is.
 *
 * The shop kept one number per variant and no location, which is enough for a
 * maker with a shelf and wrong for everybody else. This screen is the
 * shopkeeper's end of the model the Inventory module will read: what is in
 * each place, what an order has already claimed, and why a count changed.
 *
 * What is deliberately not here is a way to edit `allocated`. It is the sum of
 * what orders hold, and a screen that let somebody type over it would be a
 * screen that makes the orders and the shelf disagree.
 */

interface Warehouse {
  id: string;
  name: string;
  slug: string;
  addressLine1: string | null;
  addressLine2: string | null;
  city: string | null;
  region: string | null;
  postcode: string | null;
  country: string | null;
  email: string | null;
  collection: boolean;
  sellable: boolean;
}

interface StockLine {
  stockId: string;
  variantId: string;
  sku: string | null;
  variantName: string | null;
  productName: string;
  quantity: number;
  allocated: number;
  available: number;
}

interface Move {
  id: string;
  delta: number;
  reason: string;
  reference: string | null;
  note: string | null;
  createdAt: string;
  sku: string | null;
  productName: string;
}

/**
 * The words a business would use, not the ones the table stores.
 *
 * `REASONS` is what somebody may *choose* when they correct a count by hand.
 * `ALL_REASONS` adds the ones the shop writes for itself — a parcel going out
 * is not something anybody types — so the feed's filter can offer every value
 * that actually appears in it without the correction form offering "Went out"
 * as a way to explain a recount.
 */
const REASONS: [string, string][] = [
  ["correction", "Counted it"],
  ["receipt", "Delivery arrived"],
  ["breakage", "Damaged or lost"],
  ["return", "Came back"],
];

const ALL_REASONS: [string, string][] = [
  ...REASONS,
  ["fulfilment", "Went out with an order"],
];

const reasonLabel = (reason: string) =>
  ALL_REASONS.find(([value]) => value === reason)?.[1] ?? reason;

export function Inventory() {
  const qc = useQueryClient();
  const [placeId, setPlaceId] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);

  const places = useQuery({
    queryKey: ["shop", "warehouses"],
    queryFn: () => api<{ warehouses: Warehouse[] }>("/api/shop/warehouses"),
  });

  const chosen = placeId ?? places.data?.warehouses[0]?.id ?? null;

  const refresh = () => {
    // The stock list's own cache key is the resource `useListQuery` fetched,
    // not this screen's — see `StockCard` below.
    qc.invalidateQueries({ queryKey: [`shop/warehouses/${chosen}/stock`] });
    qc.invalidateQueries({ queryKey: ["shop/stock-moves"] });
    qc.invalidateQueries({ queryKey: ["shop/products"] });
  };

  const remove = useMutation({
    mutationFn: (id: string) =>
      api(`/api/shop/warehouses/${id}`, { method: "DELETE" }),
    onSuccess: () => {
      setPlaceId(null);
      qc.invalidateQueries({ queryKey: ["shop", "warehouses"] });
    },
  });

  if (places.isLoading) return <Loading />;
  /*
   * And it has to say so when it cannot be answered.
   *
   * This screen returned `<Loading />` while the places query was in flight and
   * drew nothing at all about it failing — so a page whose calls were all
   * refused sat on a spinner and said nothing, for as long as that one query
   * took. Everything below it, including the error the stock list would have
   * reported, is behind this line.
   *
   * It passed the walk that checks for exactly this until the day the page
   * gained one more request and the timing moved. The defect was not the
   * request; it was that the only honest answer this screen had was the
   * spinner's.
   */
  if (places.error) return <ErrorNote error={places.error} />;
  const warehouses = places.data?.warehouses ?? [];
  const place = warehouses.find((w) => w.id === chosen);

  return (
    <Page>
      <PageActions>
        {/* `POST /api/shop/warehouses` asks for `shop:["create"]`; this asked
            for nothing, so a stock reader was offered it and refused. */}
        <Button
          variant="secondary"
          needs={{ shop: ["create"] }}
          onClick={() => setAdding(true)}
        >
          Add a place
        </Button>
      </PageActions>

      <Toolbar>
        <Field label="Where">
          <Select
            value={chosen ?? ""}
            onChange={(e) => setPlaceId(e.target.value)}
          >
            {warehouses.map((w) => (
              <option key={w.id} value={w.id}>
                {w.name}
                {w.sellable ? "" : " — not for sale"}
              </option>
            ))}
          </Select>
        </Field>
        {place && warehouses.length > 1 ? (
          <ConfirmButton
            needs={{ shop: ["delete"] }}
            variant="secondary"
            title={`Remove ${place.name}?`}
            message="Anything still counted there has to be moved or zeroed first, so this only goes through on an empty place."
            confirmLabel="Remove it"
            danger
            onConfirm={() => remove.mutate(place.id)}
          >
            Remove
          </ConfirmButton>
        ) : null}
      </Toolbar>
      {remove.error ? <ErrorNote error={remove.error} /> : null}

      {adding ? (
        <PlaceForm
          onDone={() => {
            setAdding(false);
            qc.invalidateQueries({ queryKey: ["shop", "warehouses"] });
          }}
        />
      ) : null}

      {place ? <PlaceDetail place={place} onSaved={refresh} /> : null}

      {/* Keyed on the place, so switching where you're looking starts its
          own search and its own page rather than carrying the last one's. */}
      {chosen ? (
        <StockCard key={chosen} warehouseId={chosen} onSaved={refresh} />
      ) : null}

      <MovesCard />
    </Page>
  );
}

/**
 * Every change, with the reason — on the shared list machinery.
 *
 * An audit feed, so its filters are a reason and a date range rather than a
 * search box: "what came in last week" and "every breakage in March" are the
 * questions a count that looks wrong actually raises, and neither of them is
 * a word anybody can type. It used to draw the newest two hundred rows and
 * offer no way to ask anything of them at all.
 */
function MovesCard() {
  const state = useListState({ sort: "createdAt", order: "desc" });
  const { rows, total, paginated, isLoading, error } =
    listUi.useListQuery<Move>("shop/stock-moves", state);

  /*
   * The day and the change are the explanation; everything else is context
   * somebody may already have. A shop that never writes notes reads an empty
   * last column on every row.
   */
  const columns = useColumns("shop-stock-moves", [
    { field: "createdAt", label: "When", fixed: true },
    { field: "productName", label: "Product" },
    { field: "delta", label: "Change", fixed: true },
    { field: "reason", label: "Why" },
    { field: "note", label: "Note" },
  ]);

  return (
    <Card className="p-0">
      <div className="p-(--pad-panel) pb-0">
        <SectionHeading>What has moved</SectionHeading>
        <p className="text-sm" style={muted}>
          Every change, with the reason. A count that looks wrong can be
          explained rather than argued about.
        </p>
      </div>

      <Toolbar className="p-(--pad-panel) pb-0">
        <Select
          value={state.filters.reason ?? ""}
          className="w-44"
          aria-label="Filter by reason"
          onChange={(e) =>
            state.setFilter({ reason: e.target.value || undefined })
          }
        >
          <option value="">Every reason</option>
          {ALL_REASONS.map(([value, label]) => (
            <option key={value} value={value}>
              {label}
            </option>
          ))}
        </Select>
        <Input
          type="date"
          value={state.filters.from ?? ""}
          aria-label="From this day"
          onChange={(e) =>
            state.setFilter({ from: e.target.value || undefined })
          }
        />
        <Input
          type="date"
          value={state.filters.to ?? ""}
          aria-label="Up to this day"
          onChange={(e) => state.setFilter({ to: e.target.value || undefined })}
        />
        <ColumnsMenu state={columns} />
        <span className="text-sm" style={muted}>
          {total} {total === 1 ? "change" : "changes"}
        </span>
      </Toolbar>

      <div className="p-(--pad-panel)">
        {isLoading ? (
          <Loading />
        ) : error ? (
          <ErrorNote error={error} />
        ) : rows.length === 0 ? (
          <Empty
            title={
              state.hasFilters
                ? "Nothing in that slice"
                : "Nothing has moved yet"
            }
          >
            {state.hasFilters
              ? "Try a wider range, or every reason."
              : "Counts, deliveries and parcels going out all appear here."}
          </Empty>
        ) : (
          <>
            <Table
              headers={[
                "When",
                ...(columns.shown("productName") ? ["Product"] : []),
                "Change",
                ...(columns.shown("reason") ? ["Why"] : []),
                ...(columns.shown("note") ? ["Note"] : []),
              ]}
            >
              {rows.map((move) => (
                <Row key={move.id}>
                  <td className="py-2">{formatDate(move.createdAt)}</td>
                  {columns.shown("productName") ? (
                    <td className="py-2">
                      {move.productName}
                      {move.sku ? (
                        <span className="ml-1 text-xs" style={muted}>
                          {move.sku}
                        </span>
                      ) : null}
                    </td>
                  ) : null}
                  <td
                    className="py-2"
                    style={{
                      color:
                        move.delta < 0
                          ? "var(--text-danger)"
                          : "var(--text-success)",
                    }}
                  >
                    {move.delta > 0 ? `+${move.delta}` : move.delta}
                  </td>
                  {columns.shown("reason") ? (
                    <td className="py-2">{reasonLabel(move.reason)}</td>
                  ) : null}
                  {columns.shown("note") ? (
                    <td className="py-2" style={muted}>
                      {move.note ?? move.reference ?? ""}
                    </td>
                  ) : null}
                </Row>
              ))}
            </Table>
            {paginated ? <Pagination state={state} total={total} /> : null}
          </>
        )}
      </div>
    </Card>
  );
}

/**
 * What is counted at one place — searched, sorted and paged where the data
 * is, the same machinery Products and Orders already stand on.
 *
 * It used to be every line at the place, every time: a location with a few
 * hundred SKUs sent all of them down, with no way to find one or to see them
 * in a useful order.
 */
function StockCard({
  warehouseId,
  onSaved,
}: {
  warehouseId: string;
  onSaved: () => void;
}) {
  // Matches the endpoint's own default when no sort is sent at all — by
  // product name, ascending.
  const state = useListState({ sort: "productName", order: "asc" });
  const {
    rows: stock,
    total,
    paginated,
    isLoading,
    error,
  } = listUi.useListQuery<StockLine>(
    `shop/warehouses/${warehouseId}/stock`,
    state,
  );

  /*
   * The product and the count are fixed — the count is the box this screen
   * exists to type into. SKU, Claimed and Free come off for a shop that does
   * not use SKUs or does not hold stock against orders, where all three say
   * the same thing on every row.
   */
  const columns = useColumns("shop-stock", [
    { field: "productName", label: "Product", fixed: true },
    { field: "sku", label: "SKU" },
    { field: "quantity", label: "On the shelf", fixed: true },
    { field: "allocated", label: "Claimed by orders" },
    { field: "available", label: "Free to sell" },
  ]);

  return (
    <Card className="p-0">
      <div className="p-(--pad-panel) pb-0">
        <SectionHeading>What is here</SectionHeading>
        <p className="text-sm" style={muted}>
          On the shelf, what orders have claimed, and what is left to sell. The
          goods stay counted until somebody packs them.
        </p>
      </div>

      <Toolbar className="p-(--pad-panel) pb-0">
        <Input
          value={state.q}
          className="w-56"
          placeholder="Search by product or SKU"
          aria-label="Search stock"
          onChange={(e) => state.setQ(e.target.value)}
        />
        <SortMenu
          state={state}
          fields={[
            { field: "productName", label: "By product", order: "asc" },
            { field: "sku", label: "SKU", order: "asc" },
            { field: "quantity", label: "On the shelf", order: "desc" },
            { field: "available", label: "Free to sell", order: "desc" },
          ]}
        />
        <ColumnsMenu state={columns} />
        <span className="text-sm" style={muted}>
          {total} {total === 1 ? "line" : "lines"}
        </span>
      </Toolbar>

      {isLoading ? (
        <Loading />
      ) : error ? (
        <ErrorNote error={error} />
      ) : stock.length === 0 ? (
        <Empty title={state.q ? "Nothing matches" : "Nothing counted here yet"}>
          {state.q
            ? "Try part of a product's name, or its SKU."
            : "Set a count against a product and it appears here. A product nobody has counted is sold without limit, which is right for made-to-order and wrong for a shelf."}
        </Empty>
      ) : (
        <div className="p-(--pad-panel)">
          <Table
            headers={[
              "Product",
              ...(columns.shown("sku") ? ["SKU"] : []),
              "On the shelf",
              ...(columns.shown("allocated") ? ["Claimed by orders"] : []),
              ...(columns.shown("available") ? ["Free to sell"] : []),
              "",
            ]}
          >
            {stock.map((line) => (
              <StockRow
                key={line.stockId}
                line={line}
                warehouseId={warehouseId}
                columns={columns}
                onSaved={onSaved}
              />
            ))}
          </Table>
          {paginated ? <Pagination state={state} total={total} /> : null}
        </div>
      )}
    </Card>
  );
}

/** One line, counted. */
function StockRow({
  line,
  warehouseId,
  columns,
  onSaved,
}: {
  line: StockLine;
  warehouseId: string;
  /** Passed in rather than asked for again: one answer per list, not per row. */
  columns: ReturnType<typeof useColumns>;
  onSaved: () => void;
}) {
  /*
   * Null until somebody types, so the box follows the list as it refreshes.
   * It used to be seeded once, so after a sale it still read the old count, a
   * Save appeared beside a box nobody had touched, and pressing it put the
   * sold goods back on the shelf. The save also sends the count it was typed
   * over, and the server refuses it if the shelf has moved since; once that
   * refusal has been shown and the list refreshed, saving again is deliberate
   * and is checked against the fresh count instead.
   */
  const [typed, setTyped] = useState<string | null>(null);
  const [typedOver, setTypedOver] = useState<number | null>(null);
  const count = typed ?? String(line.quantity);
  const [reason, setReason] = useState("correction");
  const [note, setNote] = useState("");

  const save = useMutation({
    mutationFn: () =>
      api(`/api/shop/warehouses/${warehouseId}/stock`, {
        method: "PUT",
        body: JSON.stringify({
          variantId: line.variantId,
          quantity: Number(count),
          expectedQuantity: typedOver ?? line.quantity,
          reason,
          note: note.trim() || undefined,
        }),
      }),
    onSuccess: () => {
      setNote("");
      setTyped(null);
      setTypedOver(null);
      onSaved();
    },
    onError: () => {
      setTypedOver(null);
      onSaved();
    },
  });

  const changed = typed !== null && Number(count) !== line.quantity;
  const sane = /^\d+$/.test(count.trim());

  return (
    <Row>
      <td className="py-2">
        {line.productName}
        {line.variantName ? (
          <span className="ml-1 text-xs" style={muted}>
            {line.variantName}
          </span>
        ) : null}
      </td>
      {columns.shown("sku") ? (
        <td className="py-2" style={muted}>
          {line.sku ?? ""}
        </td>
      ) : null}
      <td className="py-2">
        {/* The count is the save's whole input, and the save asks
            `shop:["update"]`; with it dimmed the reason and note never show. */}
        <Input
          className="w-20"
          needs={{ shop: ["update"] }}
          inputMode="numeric"
          aria-label={`Count of ${line.productName}`}
          value={count}
          onChange={(e) => {
            if (typed === null) setTypedOver(line.quantity);
            setTyped(e.target.value);
          }}
        />
      </td>
      {/*
        Claimed is shown and never editable. It is the sum of what orders hold,
        and typing over it would make the orders and the shelf disagree.
      */}
      {columns.shown("allocated") ? (
        <td className="py-2" style={muted}>
          {line.allocated}
        </td>
      ) : null}
      {/*
        The number that decides whether anything can actually be sold, so it
        says why when it is nought.

        "On the shelf 4, claimed 4, free 0" is three true numbers that read as
        "there are four spare" — and then the till refuses the sale and the two
        screens look like they disagree. They never did; the shelf is holding
        four candles that belong to somebody who has already paid for them.
      */}
      {columns.shown("available") ? (
        <td className="py-2">
          {line.quantity - line.allocated}
          {line.quantity - line.allocated === 0 && line.allocated > 0 ? (
            <div className="text-xs" style={muted}>
              all on orders not yet sent
            </div>
          ) : null}
        </td>
      ) : null}
      <td className="py-2">
        {changed ? (
          <Toolbar>
            {/* Both named. A placeholder is not a label, and these two sat in
                the row with nothing at all saying what they were for. */}
            <Select
              aria-label={`Why the count of ${line.productName} changed`}
              value={reason}
              onChange={(e) => setReason(e.target.value)}
            >
              {REASONS.map(([value, label]) => (
                <option key={value} value={value}>
                  {label}
                </option>
              ))}
            </Select>
            <Input
              className="w-40"
              aria-label={`Note about ${line.productName}`}
              placeholder="Note (optional)"
              value={note}
              onChange={(e) => setNote(e.target.value)}
            />
            <Button
              needs={{ shop: ["update"] }}
              onClick={() => save.mutate()}
              disabled={!sane || save.isPending}
            >
              Save
            </Button>
          </Toolbar>
        ) : null}
        {save.error ? <ErrorNote error={save.error} /> : null}
      </td>
    </Row>
  );
}

/** What a place is, beyond its name. */
function PlaceDetail({
  place,
  onSaved,
}: {
  place: Warehouse;
  onSaved: () => void;
}) {
  const qc = useQueryClient();
  const [draft, setDraft] = useState(place);
  /*
   * A place with no country of its own stands where the business does, and
   * the till reads it that way. Labelled from that, so a Canadian business
   * is asked for a province and a postal code, not a state and a ZIP code.
   */
  const business = useQuery({
    queryKey: ["meta", "business-country"],
    queryFn: () => api<{ countryCode?: string }>("/api/_meta"),
    staleTime: 10 * 60 * 1000,
  });
  const labels = addressLabels(draft.country || business.data?.countryCode);

  const save = useMutation({
    mutationFn: () =>
      api(`/api/shop/warehouses/${place.id}`, {
        method: "PATCH",
        body: JSON.stringify(draft),
      }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["shop", "warehouses"] });
      onSaved();
    },
  });

  // A different place was chosen: start again from that one.
  if (draft.id !== place.id) setDraft(place);

  const dirty = JSON.stringify(draft) !== JSON.stringify(place);

  return (
    <Card>
      <SectionHeading>{place.name}</SectionHeading>
      {/* Saved on `shop:["update"]`; a reader sees where a place is and
          what it does, with nothing to type over. */}
      <Writable
        needs={{ shop: ["update"] }}
        className="flex flex-col gap-(--gap-stack)"
      >
        <div className="grid gap-(--gap-toolbar) sm:grid-cols-2">
          <Field label="Name">
            <Input
              value={draft.name}
              onChange={(e) => setDraft({ ...draft, name: e.target.value })}
            />
          </Field>
          <Field label="Email" hint="Where questions about this place go.">
            <Input
              value={draft.email ?? ""}
              onChange={(e) => setDraft({ ...draft, email: e.target.value })}
            />
          </Field>
          <Field label="Address">
            <Input
              value={draft.addressLine1 ?? ""}
              onChange={(e) =>
                setDraft({ ...draft, addressLine1: e.target.value })
              }
            />
          </Field>
          {/* Unit numbers, a floor, a loading bay — the line a courier needs and
            the one a single address box has nowhere to put. */}
          <Field label="Address line 2" hint="Optional.">
            <Input
              value={draft.addressLine2 ?? ""}
              onChange={(e) =>
                setDraft({ ...draft, addressLine2: e.target.value })
              }
            />
          </Field>
          {/* Labelled the way the country this place stands in labels them, and
            American until somebody picks another. The same mapping the
            storefront's own address form reads. */}
          <Field label={labels.city}>
            <Input
              value={draft.city ?? ""}
              onChange={(e) => setDraft({ ...draft, city: e.target.value })}
            />
          </Field>
          <RegionField
            country={draft.country ?? ""}
            value={draft.region ?? ""}
            onChange={(region) => setDraft({ ...draft, region })}
            label={labels.region}
            hint="Decides the tax on a sale made here. Left empty, your business's own from Settings is used."
          />
          <Field label={labels.postal}>
            <Input
              value={draft.postcode ?? ""}
              onChange={(e) => setDraft({ ...draft, postcode: e.target.value })}
            />
          </Field>
          {/*
            Where this warehouse stands decides the tax on a counter sale, the
            label the receipt prints it under, and — since the till reads the
            same place — how the screen writes the total. It was two letters
            typed by hand, so `UK` was a silent no-op.
          */}
          <Field label="Country">
            <CountrySelect
              value={draft.country ?? ""}
              onChange={(country) => setDraft({ ...draft, country })}
            />
          </Field>
        </div>

        <div className="flex flex-col gap-(--gap-toolbar) text-sm">
          <label className="flex items-center gap-(--gap-tight)">
            <input
              type="checkbox"
              checked={draft.sellable}
              onChange={(e) =>
                setDraft({ ...draft, sellable: e.target.checked })
              }
            />
            Its stock is for sale
          </label>
          <p className="text-xs" style={muted}>
            Off for somewhere holding goods that are not yours to sell — in for
            repair, or a supplier's consignment. Nothing here is offered to a
            shopper.
          </p>
          <label className="flex items-center gap-(--gap-tight)">
            <input
              type="checkbox"
              checked={draft.collection}
              onChange={(e) =>
                setDraft({ ...draft, collection: e.target.checked })
              }
            />
            People can collect from here
          </label>
        </div>

        <Toolbar>
          <Button
            needs={{ shop: ["update"] }}
            onClick={() => save.mutate()}
            disabled={!dirty || save.isPending}
          >
            {save.isPending ? "Saving…" : "Save"}
          </Button>
          {save.error ? <ErrorNote error={save.error} /> : null}
        </Toolbar>
      </Writable>
    </Card>
  );
}

/** Somewhere new to keep things. */
function PlaceForm({ onDone }: { onDone: () => void }) {
  const [name, setName] = useState("");
  const add = useMutation({
    mutationFn: () =>
      api("/api/shop/warehouses", {
        method: "POST",
        body: JSON.stringify({ name }),
      }),
    onSuccess: onDone,
  });

  return (
    <Card>
      <SectionHeading>Add a place</SectionHeading>
      <Toolbar>
        <Field label="Name" hint="The workshop, the stall, the lock-up.">
          <Input
            className="w-64"
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
        </Field>
        <Button
          needs={{ shop: ["create"] }}
          onClick={() => add.mutate()}
          disabled={!name.trim() || add.isPending}
        >
          Add
        </Button>
        <Button variant="secondary" onClick={onDone}>
          Cancel
        </Button>
      </Toolbar>
      {add.error ? <ErrorNote error={add.error} /> : null}
    </Card>
  );
}
