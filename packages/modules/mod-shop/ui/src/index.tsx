import "./index.css";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import {
  ProductDetail,
  TypesAndAttributes,
  useProductTypes,
} from "./catalogue";
import { ShopDashboard } from "./dashboard";
import { Inventory } from "./inventory";
import { Categories, Customers, Discounts } from "./merchandising";
import {
  api,
  listUi,
  money,
  openedRecord,
  registerScreen,
  ui,
} from "./runtime";
import { useShopMoney } from "./shop-money";
import { ShopSettings } from "./shop-settings";
import { TimedPrices } from "./timed-prices";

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
  StatusBadge,
  Table,
  Tabs,
  Toolbar,
  Writable,
  formatDate,
  formatMoney,
  muted,
} = ui;
const {
  useListState,
  Pagination,
  SortMenu,
  useColumns,
  ColumnsMenu,
  useArrivingFilters,
} = listUi;

import { RegionField } from "./region-field";

/**
 * The shop, from the business's side.
 *
 * Four things a shopkeeper does: put things up for sale, watch orders come in,
 * decide what delivery and tax cost, and connect the processor that takes the
 * money. Everything else — the storefront, the basket, the receipt — happens
 * where the customer is.
 */

interface Variant {
  id: string;
  name: string | null;
  sku: string | null;
  priceCents: number;
  /**
   * What may be sold, summed across every place that holds it.
   *
   * `stockQty` on the variant is a column nothing has written since stock moved
   * into rows per location on 2026-09-05 — and these two screens went on reading
   * it, so every variant created after that migration showed a stock of nought
   * however much of it was on the shelf. Its own comment said nothing read it,
   * which is how it survived a release.
   *
   * Null is "nobody has counted", which reads as not tracked rather than as none
   * left. The list route already sends both of these.
   */
  stock: number | null;
  onHand: number | null;
  trackStock: boolean;
  active: boolean;
}

interface Product {
  id: string;
  name: string;
  slug: string;
  description: string | null;
  status: string;
  kind: string;
  productTypeId: string | null;
  categoryId: string | null;
  taxClassId: string | null;
  weightGrams: number | null;
  externalCheckoutUrl: string | null;
  seoTitle: string | null;
  seoDescription: string | null;
  collectionIds: string[];
  variants: Variant[];
  media: { id: string; alt: string | null }[];
}

interface Order {
  id: string;
  number: string;
  status: string;
  fulfillmentStatus: string;
  email: string | null;
  customerName: string | null;
  currency: string;
  totalCents: number;
  placedAt: string;
  testMode: boolean;
  /** Rung up on a till that was rehearsing: never a sale, posts nothing. */
  rehearsal: boolean;
}

interface PaymentAccount {
  id: string;
  provider: string;
  mode: string;
  publicKey: string | null;
  secretHint: string | null;
  hasWebhookSecret: boolean;
  enabled: boolean;
  lastTestOk: boolean | null;
  lastTestMessage: string | null;
  accountLabel: string | null;
}

/**
 * The catalogue, in the shape shop admins expect.
 *
 * A toolbar that searches and filters, a picture on every row, tick boxes and
 * one bar of actions for whatever is ticked. It was a table with two buttons
 * on every row and no way to find anything, which is a spreadsheet of products
 * rather than a catalogue: a shopkeeper with four hundred listings publishes
 * eleven of them at once and needs to find those eleven first.
 */
function Products() {
  const qc = useQueryClient();
  const shopMoney = useShopMoney();
  const [adding, setAdding] = useState(false);
  // Opened straight onto the product, when somebody arrived by searching for it.
  const [openId, setOpenId] = useState<string | null>(openedRecord() ?? null);
  const [picked, setPicked] = useState<string[]>([]);

  // Matches the server's own default when no sort is sent at all — this
  // screen used to omit the parameter outright at its starting state, and an
  // alphabetical list is also the more useful one to land on when the reason
  // you're here is to find a particular product.
  const state = useListState({ sort: "name", order: "asc" });
  /*
   * A shop selling downloads has no stock to look at and a shop with one price
   * per product has no use for a thumbnail the size of a stamp. The name and the
   * box that chooses a row stay: a list with nothing to identify a row by and no
   * way to act on it is not a list.
   */
  const columns = useColumns("shop-products", [
    { field: "chosen", label: "Chosen", fixed: true },
    { field: "picture", label: "Picture" },
    { field: "name", label: "Product", fixed: true },
    { field: "price", label: "Price" },
    { field: "stock", label: "Stock" },
    { field: "status", label: "Status" },
  ]);
  const {
    rows: products,
    total,
    paginated,
    isLoading,
    error,
  } = listUi.useListQuery<Product>("shop/products", state);

  // The lists the filters are built from. Cheap, cached, and shared with the
  // product screen, which asks for the same two.
  const groups = useQuery({
    queryKey: ["shop", "categories"],
    queryFn: () =>
      api<{ categories: { id: string; name: string }[] }>(
        "/api/shop/categories",
      ),
  });
  const types = useProductTypes();

  const refresh = () => {
    setPicked([]);
    qc.invalidateQueries({ queryKey: ["shop/products"] });
  };

  const publish = useMutation({
    mutationFn: async ({ ids, status }: { ids: string[]; status: string }) => {
      /*
       * Where it got to, when it does not get all the way.
       *
       * A loop of writes that throws on the first failure leaves the ones
       * before it done and the ones after it untouched, and the screen
       * reported only the failure — so somebody who selected forty had no
       * way to know which of the two lists they were now looking at.
       */
      let done = 0;
      for (const id of ids) {
        try {
          await api(`/api/shop/products/${id}`, {
            method: "PATCH",
            body: JSON.stringify({ status }),
          });
          done += 1;
        } catch (err) {
          // A plain Error is drawn as "Something went wrong", which hid the
          // count; ErrorNote prints what is on `serverMessage`. Never `message`:
          // on a bare 500 that is the request's log line.
          const said = `${done} of ${ids.length} changed, then: ${(err as { serverMessage?: string }).serverMessage ?? "the next one failed"}`;
          throw Object.assign(new Error(said), { serverMessage: said });
        }
      }
    },
    onSuccess: refresh,
  });

  const remove = useMutation({
    mutationFn: async (ids: string[]) => {
      let done = 0;
      for (const id of ids) {
        try {
          await api(`/api/shop/products/${id}`, { method: "DELETE" });
          done += 1;
        } catch (err) {
          // A plain Error is drawn as "Something went wrong", which hid the
          // count; ErrorNote prints what is on `serverMessage`. Never `message`:
          // on a bare 500 that is the request's log line.
          const said = `${done} of ${ids.length} deleted, then: ${(err as { serverMessage?: string }).serverMessage ?? "the next one failed"}`;
          throw Object.assign(new Error(said), { serverMessage: said });
        }
      }
    },
    onSuccess: refresh,
  });

  if (isLoading) return <Loading />;
  if (error) return <ErrorNote error={error} />;

  // One product, with its variants on the page rather than behind it.
  const open = products.find((p) => p.id === openId);
  if (open) {
    return <ProductDetail product={open} onDone={() => setOpenId(null)} />;
  }

  const allOn = products.length > 0 && picked.length === products.length;

  /*
   * Built once, because two things need to agree about it: the heading row and
   * the spanned cell underneath. Written inline, they could not — and did not.
   */
  const headers = [
    "",
    ...(columns.shown("picture") ? [""] : []),
    "Product",
    ...(columns.shown("price") ? [{ label: "Price", money: true }] : []),
    ...(columns.shown("stock") ? ["Stock"] : []),
    ...(columns.shown("status") ? ["Status"] : []),
  ];

  return (
    <Page>
      <PageActions>
        {/*
          Gated, like the route it opens. `POST /api/shop/products` asks for
          `shop:["create"]` and this asked for nothing, so a role holding
          `shop:["read"]` — somebody who checks stock and does not add to the
          catalogue — was offered the form and refused at the save. Found by
          walking the Shop as exactly that role, which nothing had done before:
          every walk this product has had of them signed in as the owner.
        */}
        <Button
          needs={{ shop: ["create"] }}
          onClick={() => setAdding((v) => !v)}
        >
          {adding ? "Cancel" : "New product"}
        </Button>
      </PageActions>

      <Toolbar>
        <Input
          value={state.q}
          className="w-56"
          placeholder="Search products"
          aria-label="Search products"
          onChange={(e) => state.setQ(e.target.value)}
        />
        <Select
          value={state.filters.status ?? ""}
          className="w-36"
          aria-label="Filter by status"
          onChange={(e) =>
            state.setFilter({ status: e.target.value || undefined })
          }
        >
          <option value="">Any status</option>
          <option value="published">Published</option>
          <option value="draft">Draft</option>
        </Select>
        {/*
          Searching by name finds something somebody can already name. These
          answer the question a shopkeeper actually has — everything in Chairs
          that is still a draft — which no amount of typing will.
        */}
        <Select
          value={state.filters.categoryId ?? ""}
          className="w-40"
          aria-label="Filter by category"
          onChange={(e) =>
            state.setFilter({ categoryId: e.target.value || undefined })
          }
        >
          <option value="">Any category</option>
          {(groups.data?.categories ?? []).map((cat) => (
            <option key={cat.id} value={cat.id}>
              {cat.name}
            </option>
          ))}
        </Select>
        <Select
          value={state.filters.typeId ?? ""}
          className="w-40"
          aria-label="Filter by kind of thing"
          onChange={(e) =>
            state.setFilter({ typeId: e.target.value || undefined })
          }
        >
          <option value="">Any kind of thing</option>
          {(types.data?.productTypes ?? []).map((t) => (
            <option key={t.id} value={t.id}>
              {t.name}
            </option>
          ))}
        </Select>
        <SortMenu
          state={state}
          fields={[
            { field: "name", label: "By name", order: "asc" },
            { field: "price", label: "Price", order: "asc" },
            { field: "updated", label: "Recently changed", order: "desc" },
            { field: "created", label: "Newest", order: "desc" },
          ]}
        />
        <Select
          value={state.filters.kind ?? ""}
          className="w-32"
          aria-label="Filter by what it is"
          onChange={(e) =>
            state.setFilter({ kind: e.target.value || undefined })
          }
        >
          <option value="">Anything</option>
          <option value="physical">Physical</option>
          <option value="digital">Digital</option>
          <option value="service">Service</option>
        </Select>
        <ColumnsMenu state={columns} />
        <span className="text-sm" style={muted}>
          {total} {total === 1 ? "product" : "products"}
        </span>
      </Toolbar>

      {/* What can be done to what is ticked. Publishing eleven listings is
          eleven presses without it. */}
      {picked.length > 0 ? (
        <Card className="flex flex-wrap items-center gap-(--gap-toolbar) py-2">
          <span className="font-medium text-sm">{picked.length} chosen</span>
          <Button
            needs={{ shop: ["update"] }}
            variant="secondary"
            disabled={publish.isPending}
            onClick={() => publish.mutate({ ids: picked, status: "published" })}
          >
            Publish
          </Button>
          <Button
            needs={{ shop: ["update"] }}
            variant="secondary"
            disabled={publish.isPending}
            onClick={() => publish.mutate({ ids: picked, status: "draft" })}
          >
            Unpublish
          </Button>
          {/* Not asked: ticking the boxes is the step, and the count is
              right there. The server refuses any product still holding
              stock. */}
          <Button
            needs={{ shop: ["delete"] }}
            variant="secondary"
            disabled={remove.isPending}
            onClick={() => remove.mutate(picked)}
          >
            Delete
          </Button>
          <button
            type="button"
            className="ml-auto text-sm"
            style={muted}
            onClick={() => setPicked([])}
          >
            Clear
          </button>
        </Card>
      ) : null}

      {adding ? (
        <NewProduct
          onDone={() => {
            setAdding(false);
            refresh();
          }}
        />
      ) : null}

      {products.length === 0 ? (
        <Empty
          title={
            state.q || state.hasFilters
              ? "Nothing matches"
              : "Nothing for sale yet"
          }
        >
          {state.q || state.hasFilters
            ? "Try part of a product's name, or a different filter."
            : "A product needs a name and a price. It stays a draft until you publish it, so nobody can buy a half-written listing."}
        </Empty>
      ) : (
        <>
          <Table headers={headers}>
            {/* The rest of the row, spanned. It was `colSpan={5}`, which was
                the right number on the day every column was shown and one too
                many from the first time anybody turned one off — a cell wider
                than its table, which a browser pads by inventing a column. */}
            <Row>
              <td className="py-2">
                <input
                  type="checkbox"
                  aria-label="Choose every product on this page"
                  checked={allOn}
                  onChange={() =>
                    setPicked(allOn ? [] : products.map((p) => p.id))
                  }
                />
              </td>
              <td colSpan={headers.length - 1} />
            </Row>
            {products.map((p) => {
              const first = p.variants[0];
              const stock = p.variants.reduce(
                (sum, v) => sum + (v.trackStock ? (v.stock ?? 0) : 0),
                0,
              );
              const picture = p.media[0];
              return (
                <Row key={p.id}>
                  <td className="py-2">
                    <input
                      type="checkbox"
                      aria-label={`Choose ${p.name}`}
                      checked={picked.includes(p.id)}
                      onChange={() =>
                        setPicked((current) =>
                          current.includes(p.id)
                            ? current.filter((x) => x !== p.id)
                            : [...current, p.id],
                        )
                      }
                    />
                  </td>
                  {/* A shop is looked at, not read. A thumbnail on every row is
                      the fastest way to find the listing somebody means — and
                      the first thing to turn off in a shop whose products all
                      look alike. */}
                  {columns.shown("picture") ? (
                    <td className="py-2">
                      {picture ? (
                        <img
                          src={`/api/shop/media/${picture.id}`}
                          alt=""
                          className="size-10 rounded object-cover"
                        />
                      ) : (
                        <span
                          aria-hidden
                          className="block size-10 rounded"
                          style={{ background: "var(--border)" }}
                        />
                      )}
                    </td>
                  ) : null}
                  <td className="py-2 font-medium">
                    <button
                      type="button"
                      className="link"
                      onClick={() => setOpenId(p.id)}
                    >
                      {p.name}
                    </button>
                    <div className="text-xs" style={muted}>
                      /{p.slug}
                      {p.variants.length > 1
                        ? ` · ${p.variants.length} variants`
                        : ""}
                    </div>
                  </td>
                  {columns.shown("price") ? (
                    <td className="money" style={muted}>
                      {first ? shopMoney(first.priceCents) : "—"}
                    </td>
                  ) : null}
                  {columns.shown("stock") ? (
                    <td style={muted}>
                      {p.variants.some((v) => v.trackStock) ? stock : "—"}
                    </td>
                  ) : null}
                  {columns.shown("status") ? (
                    <td>
                      <StatusBadge status={p.status} />
                    </td>
                  ) : null}
                </Row>
              );
            })}
          </Table>

          {paginated ? <Pagination state={state} total={total} /> : null}
        </>
      )}
      {publish.error ? <ErrorNote error={publish.error} /> : null}
      {remove.error ? <ErrorNote error={remove.error} /> : null}
    </Page>
  );
}

function NewProduct({ onDone }: { onDone: () => void }) {
  const [name, setName] = useState("");
  const [price, setPrice] = useState("");
  const [cost, setCost] = useState("");
  const [kind, setKind] = useState("physical");
  const [stock, setStock] = useState("");
  const [productTypeId, setProductTypeId] = useState("");
  const types = useProductTypes();

  const create = useMutation({
    mutationFn: () =>
      api("/api/shop/products", {
        method: "POST",
        body: JSON.stringify({
          name,
          // Typed as "19.99" and stored as 1999: money is integer cents
          // everywhere, and the conversion happens once, here.
          priceCents: money.toCents(price),
          // Sent with the count, so the count arrives valued.
          costCents: cost.trim() ? money.toCents(cost) : undefined,
          kind,
          productTypeId: productTypeId || undefined,
          stockQty: stock ? Number(stock) : undefined,
        }),
      }),
    onSuccess: onDone,
  });

  return (
    <Card className="flex flex-col gap-(--gap-stack) p-(--pad-panel)">
      <div className="grid gap-(--gap-toolbar) sm:grid-cols-2">
        <Field label="Name">
          <Input value={name} onChange={(e) => setName(e.target.value)} />
        </Field>
        <Field label="Price">
          <Input
            figure="price"
            value={price}
            placeholder="19.99"
            onChange={(e) => setPrice(e.target.value)}
          />
        </Field>
        <Field
          label="Cost"
          hint="Optional. What one costs you, for your margin and stock value."
        >
          <Input
            figure="price"
            value={cost}
            placeholder="8.50"
            onChange={(e) => setCost(e.target.value)}
          />
        </Field>
        <Field label="Kind">
          <Select value={kind} onChange={(e) => setKind(e.target.value)}>
            <option value="physical">Physical</option>
            <option value="digital">Digital</option>
            <option value="service">Service</option>
          </Select>
        </Field>
        {/* What kind of thing it is, so the variants and the fields it
            carries are decided once rather than per product. */}
        {(types.data?.productTypes ?? []).length > 0 ? (
          <Field label="Kind of thing" hint="Optional. Decides its attributes.">
            <Select
              value={productTypeId}
              onChange={(e) => setProductTypeId(e.target.value)}
            >
              <option value="">Not set</option>
              {(types.data?.productTypes ?? []).map((t) => (
                <option key={t.id} value={t.id}>
                  {t.name}
                </option>
              ))}
            </Select>
          </Field>
        ) : null}

        <Field
          label="In stock"
          hint="Leave blank for something that does not run out."
        >
          <Input
            type="number"
            value={stock}
            onChange={(e) => setStock(e.target.value)}
          />
        </Field>
      </div>
      {create.error ? <ErrorNote error={create.error} /> : null}
      <Toolbar>
        <Button
          needs={{ shop: ["create"] }}
          onClick={() => create.mutate()}
          disabled={
            create.isPending ||
            !name.trim() ||
            !price.trim() ||
            (money.problem(price, "price") ?? money.problem(cost, "price")) !==
              undefined
          }
        >
          {create.isPending ? "Saving…" : "Create as draft"}
        </Button>
      </Toolbar>
    </Card>
  );
}

/**
 * Orders, with tabs across the top.
 *
 * The two questions a shop asks are "what have I not sent yet" and "where is
 * the order this person is ringing about", and neither had an answer: the list
 * was the most recent two hundred, unsearchable, so an order from March could
 * not be reached at all.
 */
const ORDER_TABS: { id: string; label: string }[] = [
  { id: "", label: "All" },
  { id: "awaiting", label: "To send" },
  { id: "paid", label: "Paid" },
  { id: "fulfilled", label: "Sent" },
  { id: "pending", label: "Unpaid" },
  { id: "refunded", label: "Refunded" },
  { id: "cancelled", label: "Canceled" },
];

function Orders() {
  /*
   * Opened straight onto the order, when somebody arrived by searching for it.
   *
   * A result naming S-1042 taking you to a list of every order and leaving you
   * to find it again is most of the work search exists to remove.
   */
  const [open, setOpen] = useState<string | null>(openedRecord() ?? null);

  const state = useListState({ sort: "placedAt", order: "desc" });
  /*
   * Which of these a shop wants in front of it differs by what it sells.
   *
   * A shop that posts everything lives on Sent; one selling downloads never
   * looks at it. The order number and the way out of the row are fixed, because
   * a list with no identifier and no way into a record is not a list.
   */
  // A month somebody pressed on the shop's dashboard. The filters show in the
  // toolbar and clear with the rest, the same as any other.
  useArrivingFilters(state);
  const columns = useColumns("shop-orders", [
    { field: "number", label: "Order", fixed: true },
    { field: "customer", label: "Customer" },
    { field: "total", label: "Total" },
    { field: "status", label: "Status" },
    { field: "fulfillment", label: "Sent" },
    { field: "placed", label: "Placed" },
  ]);
  const {
    rows: orders,
    total,
    paginated,
    isLoading,
    error,
    response,
  } = listUi.useListQuery<Order>("shop/orders", state);

  // The figures across the top are money, in cents — read straight off the
  // same response the rows came from, untouched.
  const totals = response?.totals as
    | { paidCount: number; paidCents: number; awaiting: number }
    | undefined;

  if (isLoading) return <Loading />;
  if (error) return <ErrorNote error={error} />;
  const activeStatus = state.filters.status ?? "";

  return (
    <Page>
      {/* The whole shop's figures, not this page's. */}
      <div className="text-sm" style={muted}>
        {totals?.paidCount ?? 0} paid ·{" "}
        {formatMoney(totals?.paidCents ?? Number.NaN)}
        {totals?.awaiting ? ` · ${totals.awaiting} waiting to be sent` : ""}
      </div>

      <Tabs
        tabs={ORDER_TABS.map((tab) => ({
          id: tab.id,
          label: tab.label,
          badge:
            tab.id === "awaiting" ? totals?.awaiting || undefined : undefined,
        }))}
        active={activeStatus}
        onChange={(id) => state.setFilter({ status: id || undefined })}
      />

      <Toolbar>
        <Input
          value={state.q}
          className="w-64"
          placeholder="Search by number, name or email"
          aria-label="Search orders"
          onChange={(e) => state.setQ(e.target.value)}
        />
        <SortMenu
          state={state}
          fields={[
            { field: "placedAt", label: "Date placed", order: "desc" },
            { field: "number", label: "Order number", order: "asc" },
            { field: "customerName", label: "Customer", order: "asc" },
            { field: "totalCents", label: "Total", order: "desc" },
            { field: "status", label: "Status", order: "asc" },
          ]}
        />
        <ColumnsMenu state={columns} />
        <span className="text-sm" style={muted}>
          {total} {total === 1 ? "order" : "orders"}
        </span>
      </Toolbar>

      {open ? <OrderDetail id={open} onClose={() => setOpen(null)} /> : null}

      {orders.length === 0 ? (
        <Empty
          title={
            state.q || state.hasFilters ? "Nothing matches" : "No orders yet"
          }
        >
          {state.q || state.hasFilters
            ? "Try a different search, or another tab."
            : "Orders appear here the moment somebody pays. Nothing is marked paid until the payment processor says so."}
        </Empty>
      ) : (
        <>
          <Table
            headers={[
              "Order",
              ...(columns.shown("customer") ? ["Customer"] : []),
              ...(columns.shown("total")
                ? [{ label: "Total", money: true }]
                : []),
              ...(columns.shown("status") ? ["Status"] : []),
              ...(columns.shown("fulfillment") ? ["Sent"] : []),
              ...(columns.shown("placed") ? ["Placed"] : []),
              "",
            ]}
          >
            {orders.map((o) => (
              <Row key={o.id}>
                <td className="py-2 font-medium">
                  {o.number}
                  {/*
                    Two different words for two different things. "sandbox" is a
                    payment taken on a processor's test keys — a real sale in
                    this business's own books. "practice" was never a sale: the
                    till was rehearsing and nothing was posted.
                  */}
                  {o.rehearsal ? (
                    <span className="ml-2 text-xs" style={muted}>
                      practice
                    </span>
                  ) : o.testMode ? (
                    <span className="ml-2 text-xs" style={muted}>
                      sandbox
                    </span>
                  ) : null}
                </td>
                {columns.shown("customer") ? (
                  <td style={muted}>{o.customerName ?? o.email ?? "—"}</td>
                ) : null}
                {columns.shown("total") ? (
                  <td className="money" style={muted}>
                    {formatMoney(o.totalCents, o.currency)}
                  </td>
                ) : null}
                {columns.shown("status") ? (
                  <td>
                    <StatusBadge status={o.status} />
                  </td>
                ) : null}
                {/* Paid and sent are different questions, and a shop that
                    cannot see the second is a shop that posts twice. */}
                {columns.shown("fulfillment") ? (
                  <td style={muted}>{o.fulfillmentStatus}</td>
                ) : null}
                {columns.shown("placed") ? (
                  <td style={muted}>{formatDate(o.placedAt)}</td>
                ) : null}
                <td className="text-right">
                  {/* Named by order, because twenty-five rows of "Open" is one
                      name twenty-five times to anybody who cannot see the row. */}
                  <Button
                    variant="secondary"
                    aria-label={`Open order ${o.number}`}
                    onClick={() => setOpen(o.id)}
                  >
                    Open
                  </Button>
                </td>
              </Row>
            ))}
          </Table>

          {paginated ? <Pagination state={state} total={total} /> : null}
        </>
      )}
    </Page>
  );
}

interface OrderDetailData {
  order: Order & {
    shippingAddress: Record<string, string> | null;
    billingAddress: Record<string, string> | null;
    subtotalCents: number;
    shippingCents: number;
    discountCents: number;
    discountCode: string | null;
    taxCents: number;
    paidCents: number;
    refundedCents: number;
    feeCents: number | null;
    shippingName: string | null;
    provider: string | null;
    providerReference: string | null;
    note: string | null;
  };
  lines: {
    id: string;
    name: string;
    sku: string | null;
    quantity: number;
    unitPriceCents: number;
    taxCents: number;
    fulfilledQty: number;
  }[];
  fulfillments: {
    id: string;
    carrier: string | null;
    trackingNumber: string | null;
    trackingUrl: string | null;
    lines: { lineId: string; quantity: number }[] | null;
    createdAt: string;
  }[];
  events: {
    id: string;
    type: string;
    body: string | null;
    createdAt: string;
  }[];
  /** Whether the line prices already contain the tax. */
  pricesIncludeTax: boolean;
}

const address = (a: Record<string, string> | null) =>
  a
    ? [a.name, a.line1, a.line2, a.city, a.region, a.postalCode, a.country]
        .filter(Boolean)
        .join(", ")
    : null;

/**
 * One order, and everything somebody answering the phone about it needs.
 *
 * The question this screen exists for is "where is my order", and answering it
 * used to mean reading three tables by hand. So: what was bought and how much
 * of it has gone, what was paid and what came back, where it is going, and the
 * whole history underneath — including notes staff leave each other, which is
 * how the answer survives the person who knew it going home.
 */
function OrderDetail({ id, onClose }: { id: string; onClose: () => void }) {
  const qc = useQueryClient();
  const [carrier, setCarrier] = useState("");
  const [tracking, setTracking] = useState("");
  const [trackingUrl, setTrackingUrl] = useState("");
  const [sending, setSending] = useState<Record<string, string>>({});
  const [refundAmount, setRefundAmount] = useState("");
  const [note, setNote] = useState("");

  const detail = useQuery({
    queryKey: ["shop", "orders", id],
    queryFn: () => api<OrderDetailData>(`/api/shop/orders/${id}`),
  });

  const refresh = () => {
    qc.invalidateQueries({ queryKey: ["shop/orders"] });
    qc.invalidateQueries({ queryKey: ["shop", "orders", id] });
  };

  const fulfil = useMutation({
    mutationFn: (lines?: { lineId: string; quantity: number }[]) =>
      api(`/api/shop/orders/${id}/fulfillments`, {
        method: "POST",
        body: JSON.stringify({
          carrier,
          trackingNumber: tracking,
          trackingUrl,
          ...(lines ? { lines } : {}),
        }),
      }),
    onSuccess: () => {
      setSending({});
      refresh();
    },
  });

  const refund = useMutation({
    mutationFn: (amountCents?: number) =>
      api(`/api/shop/orders/${id}/refund`, {
        method: "POST",
        // No amount is the whole of it, and only no amount: a zero used to
        // read as "all of it" here, which is what a part refund nobody could
        // read arrived as.
        body: JSON.stringify(amountCents === undefined ? {} : { amountCents }),
      }),
    onSuccess: () => {
      setRefundAmount("");
      refresh();
    },
  });

  const cancel = useMutation({
    mutationFn: () => api(`/api/shop/orders/${id}/cancel`, { method: "POST" }),
    onSuccess: refresh,
  });

  const addNote = useMutation({
    mutationFn: () =>
      api(`/api/shop/orders/${id}/notes`, {
        method: "POST",
        body: JSON.stringify({ body: note }),
      }),
    onSuccess: () => {
      setNote("");
      refresh();
    },
  });

  if (detail.isLoading) return <Loading />;
  if (detail.error) return <ErrorNote error={detail.error} />;
  const data = detail.data;
  if (!data) return null;
  const { order } = data;

  const outstanding = order.paidCents - order.refundedCents;
  const left = data.lines.map((l) => ({
    ...l,
    left: l.quantity - l.fulfilledQty,
  }));
  const anythingLeft = left.some((l) => l.left > 0);
  const money_ = (cents: number) => formatMoney(cents, order.currency);

  /*
   * A summary that adds up to what was charged.
   *
   * It used to read the stored subtotal and shipping straight off the order,
   * and those are not rows on a receipt: in a shop quoting gross the subtotal
   * is net of tax while the lines above it are not, and a free-delivery code
   * counts in the discount while the shipping figure has already had it taken
   * off. Either way Goods − Discount + Delivery + Tax missed the Total.
   *
   * So the goods are the lines as they are printed, and delivery is whatever
   * is left over once the goods, the discount and any tax added on top are
   * accounted for — which is the rate's own price in both kinds of shop.
   */
  const goodsCents = data.lines.reduce(
    (sum, l) => sum + l.quantity * l.unitPriceCents,
    0,
  );
  const deliveryCents =
    order.totalCents -
    (goodsCents - order.discountCents) -
    (data.pricesIncludeTax ? 0 : order.taxCents);

  return (
    <div className="flex flex-col gap-(--gap-stack)">
      <Card>
        {/* The number, the date and the Close on one row — the heading's own
            `trailing`, rather than a hand-built justify-between beside it. */}
        <SectionHeading
          hint={`${formatDate(order.placedAt)}${order.rehearsal ? " · practice, never a sale" : order.testMode ? " · test" : ""}`}
          trailing={
            <span className="flex flex-wrap items-center gap-(--gap-toolbar)">
              <StatusBadge status={order.status} />
              <StatusBadge status={order.fulfillmentStatus} />
              <Button variant="secondary" onClick={onClose}>
                Close
              </Button>
            </span>
          }
        >
          {order.number}
        </SectionHeading>

        <div className="grid gap-(--gap-stack) text-sm sm:grid-cols-3">
          <div>
            <SectionHeading level={3}>Who</SectionHeading>
            <p style={muted}>{order.customerName ?? "—"}</p>
            <p style={muted}>{order.email ?? "—"}</p>
          </div>
          <div>
            <SectionHeading level={3}>Going to</SectionHeading>
            <p style={muted}>{address(order.shippingAddress) ?? "—"}</p>
          </div>
          <div>
            <SectionHeading level={3}>Billed to</SectionHeading>
            <p style={muted}>
              {address(order.billingAddress) ??
                address(order.shippingAddress) ??
                "—"}
            </p>
          </div>
        </div>
      </Card>

      <Card className="p-0">
        <div className="p-(--pad-panel) pb-0">
          <SectionHeading>What was bought</SectionHeading>
        </div>
        <div className="p-(--pad-panel)">
          <Table
            headers={[
              "Line",
              "Sent",
              { label: "Each", money: true },
              { label: "Amount", money: true },
            ]}
          >
            {left.map((l) => (
              <Row key={l.id}>
                <td className="py-2">
                  {l.name}
                  {l.sku ? (
                    <span className="ml-1 text-xs" style={muted}>
                      {l.sku}
                    </span>
                  ) : null}
                  <span className="ml-1" style={muted}>
                    × {l.quantity}
                  </span>
                </td>
                <td className="py-2" style={muted}>
                  {l.fulfilledQty}/{l.quantity}
                </td>
                <td className="money py-2">{money_(l.unitPriceCents)}</td>
                <td className="money py-2">
                  {money_(l.quantity * l.unitPriceCents)}
                </td>
              </Row>
            ))}
          </Table>

          <div
            className="mt-(--gap-toolbar) flex flex-col gap-(--gap-tight) text-sm"
            style={muted}
          >
            <div>Goods {money_(goodsCents)}</div>
            {order.discountCents ? (
              <div>
                Discount{order.discountCode ? ` (${order.discountCode})` : ""} −
                {money_(order.discountCents)}
              </div>
            ) : null}
            {deliveryCents ? (
              <div>
                {order.shippingName ?? "Delivery"} {money_(deliveryCents)}
              </div>
            ) : null}
            {order.taxCents ? (
              <div>
                {data.pricesIncludeTax ? "Includes tax" : "Tax"}{" "}
                {money_(order.taxCents)}
              </div>
            ) : null}
            <div className="font-medium" style={{ color: "var(--text)" }}>
              Total {money_(order.totalCents)}
            </div>
          </div>
        </div>
      </Card>

      <Card>
        <SectionHeading>Money</SectionHeading>
        <div className="grid gap-(--gap-toolbar) text-sm sm:grid-cols-4">
          <div>
            <p style={muted}>Paid</p>
            <p>{money_(order.paidCents)}</p>
          </div>
          <div>
            <p style={muted}>Refunded</p>
            <p>{order.refundedCents ? money_(order.refundedCents) : "—"}</p>
          </div>
          <div>
            {/*
              The processor's cut, shown because a business reconciling its
              bank statement is looking for the number that explains the gap.
            */}
            <p style={muted}>Processor's fee</p>
            <p>{order.feeCents ? money_(order.feeCents) : "—"}</p>
          </div>
          <div>
            <p style={muted}>Through</p>
            <p>{order.provider ?? "—"}</p>
          </div>
        </div>
        {order.providerReference ? (
          <p className="mt-2 text-xs" style={muted}>
            {order.providerReference}
          </p>
        ) : null}

        {/* A sale no processor took — rung up at the till — is refunded at
            the till. Offering the button here only led to a refusal. */}
        {outstanding > 0 && !order.provider ? (
          <p className="mt-(--gap-toolbar) text-sm" style={muted}>
            Taken at the till, so it is refunded from the till.
          </p>
        ) : null}
        {outstanding > 0 && order.provider ? (
          <Toolbar className="mt-(--gap-toolbar)">
            <Field
              label="Refund"
              hint={`Leave empty to refund all ${money_(outstanding)}.`}
            >
              <Input
                className="w-32"
                figure="money"
                placeholder="0.00"
                value={refundAmount}
                onChange={(e) => setRefundAmount(e.target.value)}
              />
            </Field>
            {/*
             * `ConfirmButton`, not `window.confirm`.
             *
             * This is money leaving the business, and it was asked for in a
             * browser dialog: unstyled, unthemed, drawn by the operating
             * system, and identical to the box a website uses to ask whether
             * you really want to leave the page. People dismiss those without
             * reading them — that is the habit the box has taught them.
             *
             * The kit's own confirm is the same question inside the product,
             * in the product's voice, with the amount in it and a button that
             * says what it does rather than "OK".
             */}
            <ConfirmButton
              needs={{ shop: ["update"] }}
              variant="secondary"
              // A part that cannot be read, or reads as nothing, is not a
              // refund of the whole: the box is corrected or emptied first.
              disabled={
                refund.isPending ||
                money.problem(refundAmount) !== undefined ||
                (refundAmount.trim() !== "" && money.toCents(refundAmount) <= 0)
              }
              title="Refund this order?"
              message={
                refundAmount.trim()
                  ? `${money_(money.toCents(refundAmount))} goes back to the buyer. A refund cannot be taken back.`
                  : `The whole ${money_(outstanding)} goes back to the buyer. A refund cannot be taken back.`
              }
              confirmLabel="Refund it"
              danger
              onConfirm={() => {
                if (!refundAmount.trim()) return refund.mutate(undefined);
                // Asked again here, so no way into this sends a part it
                // could not read.
                const part = money.read(refundAmount);
                if ("value" in part && part.value > 0) {
                  refund.mutate(part.value);
                }
              }}
            >
              {refund.isPending ? "Refunding…" : "Refund"}
            </ConfirmButton>
            {refund.error ? <ErrorNote error={refund.error} /> : null}
          </Toolbar>
        ) : null}

        {order.status === "pending" ? (
          <Toolbar className="mt-(--gap-toolbar)">
            <ConfirmButton
              needs={{ shop: ["update"] }}
              variant="secondary"
              disabled={cancel.isPending}
              title="Cancel this order?"
              message="Anything it is holding goes back on the shelf, and the buyer is not charged."
              confirmLabel="Cancel it"
              danger
              onConfirm={() => cancel.mutate()}
            >
              Cancel the order
            </ConfirmButton>
            {cancel.error ? <ErrorNote error={cancel.error} /> : null}
          </Toolbar>
        ) : null}
      </Card>

      {order.status !== "pending" && anythingLeft ? (
        <Card>
          <SectionHeading>Send it</SectionHeading>
          <p className="mb-(--gap-toolbar) text-sm" style={muted}>
            Some or all of it. Leave the quantities alone to send everything
            that is left; the stock only comes off the shelf when a line is
            finished.
          </p>
          <Table headers={["Line", "Left to send", "Sending"]}>
            {left
              .filter((l) => l.left > 0)
              .map((l) => (
                <Row key={l.id}>
                  <td className="py-2">{l.name}</td>
                  <td className="py-2" style={muted}>
                    {l.left}
                  </td>
                  <td className="py-2">
                    <Input
                      className="w-20"
                      inputMode="numeric"
                      value={sending[l.id] ?? String(l.left)}
                      onChange={(e) =>
                        setSending({ ...sending, [l.id]: e.target.value })
                      }
                    />
                  </td>
                </Row>
              ))}
          </Table>

          <div className="mt-(--gap-toolbar) grid gap-(--gap-toolbar) sm:grid-cols-3">
            <Field label="Carrier">
              <Input
                value={carrier}
                onChange={(e) => setCarrier(e.target.value)}
              />
            </Field>
            <Field label="Tracking number">
              <Input
                value={tracking}
                onChange={(e) => setTracking(e.target.value)}
              />
            </Field>
            <Field label="Tracking link">
              <Input
                value={trackingUrl}
                onChange={(e) => setTrackingUrl(e.target.value)}
              />
            </Field>
          </div>

          <Toolbar className="mt-(--gap-toolbar)">
            <Button
              needs={{ shop: ["update"] }}
              onClick={() =>
                fulfil.mutate(
                  left
                    .filter((l) => l.left > 0)
                    .map((l) => ({
                      lineId: l.id,
                      quantity: Number(sending[l.id] ?? l.left),
                    }))
                    .filter((l) => l.quantity > 0),
                )
              }
              disabled={fulfil.isPending}
            >
              {fulfil.isPending ? "Sending…" : "Mark sent"}
            </Button>
            {fulfil.error ? <ErrorNote error={fulfil.error} /> : null}
          </Toolbar>
        </Card>
      ) : null}

      {data.fulfillments.length > 0 ? (
        <Card>
          <SectionHeading>Parcels</SectionHeading>
          <div className="flex flex-col gap-(--gap-toolbar) text-sm">
            {data.fulfillments.map((f) => (
              <div key={f.id}>
                <span style={muted}>{formatDate(f.createdAt)}</span>{" "}
                {f.carrier ?? "Sent"}
                {f.trackingNumber ? ` · ${f.trackingNumber}` : ""}
                {f.trackingUrl ? (
                  <a
                    className="ml-2 underline"
                    href={f.trackingUrl}
                    target="_blank"
                    rel="noreferrer noopener"
                  >
                    Track
                  </a>
                ) : null}
              </div>
            ))}
          </div>
        </Card>
      ) : null}

      <Card>
        <SectionHeading>History</SectionHeading>
        <p className="mb-(--gap-toolbar) text-sm" style={muted}>
          Everything that has happened to this order, and anything staff have
          written down about it.
        </p>
        <Toolbar className="mb-(--gap-toolbar)">
          <Field label="Add a note">
            <Input
              className="w-80"
              placeholder="Rang about delivery, said Thursday is fine"
              value={note}
              onChange={(e) => setNote(e.target.value)}
            />
          </Field>
          <Button
            needs={{ shop: ["update"] }}
            onClick={() => addNote.mutate()}
            disabled={!note.trim() || addNote.isPending}
          >
            Add
          </Button>
          {addNote.error ? <ErrorNote error={addNote.error} /> : null}
        </Toolbar>
        <div className="flex flex-col gap-(--gap-tight) text-sm">
          {data.events.map((e) => (
            <div key={e.id}>
              <span style={muted}>{formatDate(e.createdAt)}</span>{" "}
              {e.body ?? e.type}
            </div>
          ))}
        </div>
      </Card>
    </div>
  );
}

/** A group of countries and the currency a buyer in them is priced in. */
interface Region {
  id: string;
  name: string;
  currency: string;
  countries: string[];
  isDefault: boolean;
}

interface Zone {
  id: string;
  name: string;
  countries: string[];
  rates: {
    id: string;
    name: string;
    kind: string;
    priceCents: number;
    /** When the option is offered. Absent means unbounded. */
    minOrderCents: number | null;
    maxOrderCents: number | null;
    minWeightGrams: number | null;
    maxWeightGrams: number | null;
    /** What a shopper is told at checkout. */
    minDeliveryDays: number | null;
    maxDeliveryDays: number | null;
    pickupAddress: string | null;
  }[];
}

function Selling() {
  const qc = useQueryClient();
  const [zoneName, setZoneName] = useState("");
  const [countries, setCountries] = useState("");
  /** Asked twice: the rates go with the zone, and neither comes back. */
  const [confirming, setConfirming] = useState<string | null>(null);
  const [regionName, setRegionName] = useState("");
  const [regionCurrency, setRegionCurrency] = useState("");
  const [regionCountries, setRegionCountries] = useState("");

  const shipping = useQuery({
    queryKey: ["shop", "shipping"],
    queryFn: () => api<{ zones: Zone[] }>("/api/shop/shipping"),
  });

  /*
   * Where the shop sells, and in what money.
   *
   * This screen is where the onboarding step "Say where you deliver to" has
   * always pointed, and it had no control for it — nothing anywhere could make a
   * region, so every buyer was priced in the shop's own currency and a variant's
   * other currencies could never be reached.
   */
  const regions = useQuery({
    queryKey: ["shop", "regions"],
    queryFn: () => api<{ regions: Region[] }>("/api/shop/regions"),
  });

  const afterRegions = () =>
    qc.invalidateQueries({ queryKey: ["shop", "regions"] });

  const addRegion = useMutation({
    mutationFn: () =>
      api("/api/shop/regions", {
        method: "POST",
        body: JSON.stringify({
          name: regionName,
          currency: regionCurrency,
          countries: regionCountries
            .split(",")
            .map((c) => c.trim())
            .filter(Boolean),
        }),
      }),
    onSuccess: () => {
      setRegionName("");
      setRegionCurrency("");
      setRegionCountries("");
      afterRegions();
    },
  });

  const makeDefaultRegion = useMutation({
    mutationFn: (id: string) =>
      api(`/api/shop/regions/${id}`, {
        method: "PATCH",
        body: JSON.stringify({ isDefault: true }),
      }),
    onSuccess: afterRegions,
  });

  const removeRegion = useMutation({
    mutationFn: (id: string) =>
      api(`/api/shop/regions/${id}`, { method: "DELETE" }),
    onSuccess: afterRegions,
  });

  const removeZone = useMutation({
    mutationFn: (id: string) =>
      api(`/api/shop/shipping/zones/${id}`, { method: "DELETE" }),
    onSuccess: () => {
      setConfirming(null);
      qc.invalidateQueries({ queryKey: ["shop", "shipping"] });
    },
  });

  const addZone = useMutation({
    mutationFn: () =>
      api("/api/shop/shipping/zones", {
        method: "POST",
        body: JSON.stringify({
          name: zoneName,
          countries: countries
            .split(",")
            .map((c) => c.trim())
            .filter(Boolean),
        }),
      }),
    onSuccess: () => {
      setZoneName("");
      setCountries("");
      qc.invalidateQueries({ queryKey: ["shop", "shipping"] });
    },
  });

  if (shipping.isLoading) return <Loading />;
  if (shipping.error) return <ErrorNote error={shipping.error} />;

  return (
    <Page>
      <Card>
        <SectionHeading>Where you sell, and in what money</SectionHeading>
        <p className="text-sm" style={muted}>
          A region groups countries and sets the currency a buyer in them is
          priced in. With none, everybody is priced in the shop's own currency,
          which suits most shops.
        </p>
        {/* The boxes only feed "Add region", which posts on
            `shop:["create"]`; the rows below carry their own `needs`. */}
        <Writable needs={{ shop: ["create"] }} className="mt-(--gap-stack)">
          <div className="grid gap-(--gap-toolbar) sm:grid-cols-4">
            <Field label="Region name">
              <Input
                value={regionName}
                placeholder="The euro states"
                onChange={(e) => setRegionName(e.target.value)}
              />
            </Field>
            <Field label="Currency" hint="Three letters, such as EUR.">
              <Input
                value={regionCurrency}
                placeholder="EUR"
                onChange={(e) => setRegionCurrency(e.target.value)}
              />
            </Field>
            <Field label="Countries" hint="Two-letter codes, comma separated.">
              <Input
                value={regionCountries}
                placeholder="DE, FR, NL"
                onChange={(e) => setRegionCountries(e.target.value)}
              />
            </Field>
            <div className="flex items-end">
              <Button
                needs={{ shop: ["create"] }}
                onClick={() => addRegion.mutate()}
                disabled={
                  addRegion.isPending ||
                  !regionName.trim() ||
                  !regionCurrency.trim()
                }
              >
                Add region
              </Button>
            </div>
          </div>
        </Writable>
        {addRegion.error ? <ErrorNote error={addRegion.error} /> : null}
        {(regions.data?.regions ?? []).length > 0 ? (
          <Table headers={["Region", "Currency", "Countries", ""]}>
            {(regions.data?.regions ?? []).map((region) => (
              <Row key={region.id}>
                <td className="py-2 font-medium">
                  {region.name}
                  {region.isDefault ? (
                    <span className="ml-2 text-xs" style={muted}>
                      default
                    </span>
                  ) : null}
                </td>
                <td className="py-2">{region.currency}</td>
                <td className="py-2" style={muted}>
                  {region.countries.length > 0
                    ? region.countries.join(", ")
                    : "everywhere else"}
                </td>
                <td className="py-2">
                  <div className="flex items-center justify-end gap-(--gap-toolbar)">
                    {region.isDefault ? null : (
                      <Button
                        needs={{ shop: ["update"] }}
                        variant="secondary"
                        onClick={() => makeDefaultRegion.mutate(region.id)}
                        disabled={makeDefaultRegion.isPending}
                      >
                        Make default
                      </Button>
                    )}
                    <ConfirmButton
                      needs={{ shop: ["delete"] }}
                      variant="danger"
                      title={`Delete ${region.name}?`}
                      message="Prices in this currency stop being offered to buyers in its countries. Nothing already ordered changes."
                      onConfirm={() => removeRegion.mutate(region.id)}
                      disabled={removeRegion.isPending}
                    >
                      Delete
                    </ConfirmButton>
                  </div>
                </td>
              </Row>
            ))}
          </Table>
        ) : null}
        {makeDefaultRegion.error ? (
          <ErrorNote error={makeDefaultRegion.error} />
        ) : null}
        {removeRegion.error ? <ErrorNote error={removeRegion.error} /> : null}
      </Card>

      <Card>
        <SectionHeading>Delivery zones</SectionHeading>
        {/* As above: a new zone is a post on `shop:["create"]`. */}
        <Writable needs={{ shop: ["create"] }}>
          <div className="grid gap-(--gap-toolbar) sm:grid-cols-3">
            <Field label="Delivery zone">
              <Input
                value={zoneName}
                placeholder="United Kingdom"
                onChange={(e) => setZoneName(e.target.value)}
              />
            </Field>
            <Field label="Countries" hint="Two-letter codes, comma separated.">
              <Input
                value={countries}
                placeholder="GB, IE"
                onChange={(e) => setCountries(e.target.value)}
              />
            </Field>
            <div className="flex items-end">
              <Button
                needs={{ shop: ["create"] }}
                onClick={() => addZone.mutate()}
                disabled={addZone.isPending || !zoneName.trim()}
              >
                Add zone
              </Button>
            </div>
          </div>
        </Writable>
        {addZone.error ? <ErrorNote error={addZone.error} /> : null}
      </Card>

      {(shipping.data?.zones ?? []).length === 0 ? (
        <Empty title="Nowhere to deliver to yet">
          A zone is a group of countries that share delivery prices. Until there
          is one, a cart has no delivery option and cannot be paid for.
        </Empty>
      ) : (
        (shipping.data?.zones ?? []).map((zone) => (
          <Card key={zone.id}>
            <SectionHeading
              trailing={
                <div className="flex items-center gap-(--gap-toolbar)">
                  <span className="text-xs" style={muted}>
                    {zone.countries.length > 0
                      ? zone.countries.join(", ")
                      : "everywhere else"}
                  </span>
                  {confirming === zone.id ? (
                    <>
                      <Button
                        needs={{ shop: ["delete"] }}
                        variant="danger"
                        onClick={() => removeZone.mutate(zone.id)}
                        disabled={removeZone.isPending}
                      >
                        Delete, with its rates
                      </Button>
                      <Button
                        variant="secondary"
                        onClick={() => setConfirming(null)}
                      >
                        Keep
                      </Button>
                    </>
                  ) : (
                    // Gated like the press it opens, so a reader is not asked
                    // to confirm a delete the server will refuse.
                    <Button
                      needs={{ shop: ["delete"] }}
                      variant="secondary"
                      onClick={() => setConfirming(zone.id)}
                    >
                      Delete
                    </Button>
                  )}
                </div>
              }
            >
              {zone.name}
            </SectionHeading>
            <Rates zone={zone} />
          </Card>
        ))
      )}
      {removeZone.error ? <ErrorNote error={removeZone.error} /> : null}

      <div className="border-line border-t pt-(--gap-stack)">
        <SectionHeading>Tax</SectionHeading>
        <TaxClasses />
      </div>
    </Page>
  );
}

interface TaxClass {
  id: string;
  name: string;
  isDefault: boolean;
  rates: {
    id: string;
    country: string;
    region: string | null;
    /** @deprecated Basis points; `ratePpm` is the exact rate when set. */
    rateBp: number;
    /** Millionths: 99,750 is 9.975%. Null on rows older than the unit. */
    ratePpm: number | null;
    /** What this rate will charge, when that is probably not what was meant. */
    warning?: string;
  }[];
}

/**
 * A rate in millionths as a percentage, in integers throughout: 99,750 →
 * "9.975", 87,500 stays "8.75". At least two decimal places, up to four, so a
 * fine rate is shown exactly rather than rounded back to the error the unit
 * exists to remove.
 */
function percentFromPpm(ppm: number): string {
  const whole = Math.floor(ppm / 10_000);
  const frac4 = String(ppm % 10_000).padStart(4, "0");
  const trimmed = frac4.replace(/0+$/, "");
  return `${whole}.${trimmed.length < 2 ? frac4.slice(0, 2) : trimmed}`;
}

/**
 * What the shop charges, and where.
 *
 * Every route behind this existed — classes, rates, and removing a rate — and
 * nothing called any of them. A shop could pick a tax class on a product,
 * because that picker reads the same list, and could not create one: so it
 * charged whatever was seeded, in whatever countries were seeded, for ever.
 *
 * Rates are per country and optionally per region, because the markets this is
 * sold into need it: the US taxes by state and often by city, and Canada has
 * PST and Quebec's QST sitting beside GST/HST.
 */
function TaxClasses() {
  const qc = useQueryClient();
  const [name, setName] = useState("");

  const tax = useQuery({
    queryKey: ["shop", "tax"],
    queryFn: () => api<{ classes: TaxClass[] }>("/api/shop/tax"),
  });

  const refresh = () => {
    qc.invalidateQueries({ queryKey: ["shop", "tax"] });
    // The product editor offers these by name.
    qc.invalidateQueries({ queryKey: ["shop/products"] });
  };

  const addClass = useMutation({
    mutationFn: () =>
      api("/api/shop/tax/classes", {
        method: "POST",
        body: JSON.stringify({ name }),
      }),
    onSuccess: () => {
      setName("");
      refresh();
    },
  });

  if (tax.isLoading) return <Loading />;
  if (tax.error) return <ErrorNote error={tax.error} />;

  const classes = tax.data?.classes ?? [];

  return (
    <div className="flex flex-col gap-(--gap-stack)">
      <Card>
        {/* A new class is a post on `shop:["create"]`. */}
        <Writable needs={{ shop: ["create"] }}>
          <Toolbar>
            <Field
              label="Tax class"
              hint="What a group of products is taxed as — “Standard”, “Reduced”, “Zero”."
            >
              <Input
                value={name}
                placeholder="Standard"
                onChange={(e) => setName(e.target.value)}
              />
            </Field>
            <Button
              needs={{ shop: ["create"] }}
              onClick={() => addClass.mutate()}
              disabled={!name.trim() || addClass.isPending}
            >
              {addClass.isPending ? "Adding…" : "Add"}
            </Button>
          </Toolbar>
        </Writable>
        {addClass.error ? <ErrorNote error={addClass.error} /> : null}
      </Card>

      {classes.length === 0 ? (
        <Empty title="No tax classes yet">
          Until there is one, nothing sold is taxed. The first one you add
          becomes the default, so a product that names no class is still taxed
          the way you expect.
        </Empty>
      ) : (
        classes.map((cls) => (
          <Card key={cls.id}>
            <SectionHeading
              trailing={
                cls.isDefault ? (
                  <span className="text-xs" style={muted}>
                    Used when a product names none
                  </span>
                ) : null
              }
            >
              {cls.name}
            </SectionHeading>
            <TaxRates taxClass={cls} onChanged={refresh} />
          </Card>
        ))
      )}
    </div>
  );
}

/**
 * A typed percentage as millionths, read as figures and never as a float.
 * Refuses what it cannot read, so a rate nobody typed is never the one saved.
 */
function ppm(typed: string): number {
  const got = money.read(typed, "percent");
  if ("reason" in got) throw new Error(got.reason);
  return got.value;
}

function TaxRates({
  taxClass,
  onChanged,
}: {
  taxClass: TaxClass;
  onChanged: () => void;
}) {
  const [country, setCountry] = useState("");
  const [region, setRegion] = useState("");
  const [percent, setPercent] = useState("");

  const save = useMutation({
    mutationFn: () =>
      api("/api/shop/tax/rates", {
        method: "PUT",
        body: JSON.stringify({
          taxClassId: taxClass.id,
          country,
          region: region || null,
          // Typed as a percentage, sent as millionths: 8.875 → 88,750. A
          // rate that arrived as 0.08875 would tax somebody a fraction of
          // what is owed, so the conversion happens once, here — and in this
          // unit, because basis points cannot say 9.975%.
          ratePpm: ppm(percent),
        }),
      }),
    onSuccess: () => {
      setCountry("");
      setRegion("");
      setPercent("");
      onChanged();
    },
  });

  const remove = useMutation({
    mutationFn: (id: string) =>
      api(`/api/shop/tax/rates/${id}`, { method: "DELETE" }),
    onSuccess: onChanged,
  });

  return (
    <div className="flex flex-col gap-(--gap-toolbar)">
      {taxClass.rates.length === 0 ? (
        <p className="text-sm" style={muted}>
          No rates, so nothing in this class is taxed anywhere.
        </p>
      ) : (
        <Table headers={["Country", "Region", "Rate", ""]}>
          {taxClass.rates.map((rate) => (
            <Row key={rate.id}>
              <td className="px-3 py-2">{rate.country}</td>
              <td className="px-3 py-2">{rate.region ?? "everywhere"}</td>
              <td className="px-3 py-2">
                {percentFromPpm(rate.ratePpm ?? rate.rateBp * 100)}%
              </td>
              <td className="px-3 py-2 text-right">
                {/* Not asked: country, region and rate are all on the row,
                    and the form below takes them straight back.

                    Named by what it removes, because eight rates is eight
                    buttons saying "Remove" and the row is the only thing that
                    says which rate — which a screen reader does not get. */}
                <Button
                  needs={{ shop: ["delete"] }}
                  variant="secondary"
                  aria-label={`Remove the ${percentFromPpm(rate.ratePpm ?? rate.rateBp * 100)}% rate for ${rate.country}${rate.region ? ` (${rate.region})` : ""}`}
                  onClick={() => remove.mutate(rate.id)}
                  disabled={remove.isPending}
                >
                  Remove
                </Button>
              </td>
            </Row>
          ))}
        </Table>
      )}

      {/* A province's rate takes the place of the whole-of-Canada one unless
          the two are the recognised pair, and nothing here said so: Canada 5%
          beside Quebec 9.5% looked like two taxes and charged one. */}
      {taxClass.rates
        .filter((rate) => rate.warning)
        .map((rate) => (
          <p
            key={rate.id}
            role="status"
            className="text-sm"
            style={{ color: "var(--text-warning)" }}
          >
            {rate.warning}
          </p>
        ))}

      {/* Setting a rate is a put on `shop:["update"]`; the country and region
          pickers have no `needs` of their own, so the fieldset holds them. */}
      <Writable needs={{ shop: ["update"] }}>
        <div className="grid gap-(--gap-toolbar) sm:grid-cols-[minmax(0,12rem)_minmax(0,8rem)_minmax(0,7rem)_auto] sm:items-end">
          {/* A rate filed under a country nobody can spell applies to no sale. */}
          <Field label="Country">
            <CountrySelect value={country} onChange={setCountry} anywhere />
          </Field>
          <RegionField country={country} value={region} onChange={setRegion} />
          <Field label="Rate %">
            <Input
              figure="percent"
              value={percent}
              placeholder="8.75"
              onChange={(e) => setPercent(e.target.value)}
            />
          </Field>
          <Button
            needs={{ shop: ["update"] }}
            onClick={() => save.mutate()}
            disabled={
              country.trim().length !== 2 ||
              !percent.trim() ||
              money.problem(percent, "percent") !== undefined ||
              save.isPending
            }
          >
            {save.isPending ? "Saving…" : "Set rate"}
          </Button>
        </div>
      </Writable>
      {save.error ? <ErrorNote error={save.error} /> : null}
      {remove.error ? <ErrorNote error={remove.error} /> : null}
    </div>
  );
}

/** A whole number typed into a box, or nothing for an empty one. */
function whole(typed: string): number | undefined {
  if (!typed.trim()) return undefined;
  const got = money.read(typed, "quantity", 0);
  if ("reason" in got) throw new Error(got.reason);
  return got.value;
}

function Rates({ zone }: { zone: Zone }) {
  const qc = useQueryClient();
  const shopMoney = useShopMoney();
  const [name, setName] = useState("");
  const [price, setPrice] = useState("");
  /**
   * When this option applies.
   *
   * The route has always accepted these and the form always sent `kind: flat`
   * with no bounds, so every option a shop created applied to every basket —
   * which makes "free over £50" and "heavy items cost more" impossible to
   * express, and those are most of what a shipping table is for.
   *
   * All four are optional and empty means unbounded, so a shop with one flat
   * rate fills in nothing and behaves exactly as before.
   */
  const [minSpend, setMinSpend] = useState("");
  const [maxSpend, setMaxSpend] = useState("");
  const [minWeight, setMinWeight] = useState("");
  const [maxWeight, setMaxWeight] = useState("");
  /**
   * How long it takes, and where to collect it if it is a pickup.
   *
   * Both accepted by the route since the module was written and sent by
   * nothing, so a shop could offer "Collection" without saying where, and no
   * delivery option could say when it would arrive — which is the question a
   * shopper actually has at checkout, and the reason a basket gets abandoned.
   */
  const [minDays, setMinDays] = useState("");
  const [maxDays, setMaxDays] = useState("");
  const [pickupAt, setPickupAt] = useState("");

  const add = useMutation({
    mutationFn: () =>
      api("/api/shop/shipping/rates", {
        method: "POST",
        body: JSON.stringify({
          zoneId: zone.id,
          name,
          /*
           * Still `flat` — the price is a fixed amount. `kind` describes how
           * the price is worked out, and the bounds below describe when the
           * option is offered at all; conflating them is how a shop ends up
           * with a weight-based rate it cannot put a price on.
           */
          kind: "flat",
          priceCents: money.toCents(price || "0"),
          minOrderCents: minSpend.trim() ? money.toCents(minSpend) : undefined,
          maxOrderCents: maxSpend.trim() ? money.toCents(maxSpend) : undefined,
          minWeightGrams: whole(minWeight),
          maxWeightGrams: whole(maxWeight),
          minDeliveryDays: whole(minDays),
          maxDeliveryDays: whole(maxDays),
          // Only meaningful on a collection option, and the route ignores it
          // otherwise — but sending it regardless would store an address
          // against a courier, which reads as a mistake to whoever finds it.
          pickupAddress: pickupAt.trim() || undefined,
        }),
      }),
    onSuccess: () => {
      setName("");
      setPrice("");
      setMinSpend("");
      setMaxSpend("");
      setMinWeight("");
      setMaxWeight("");
      setMinDays("");
      setMaxDays("");
      setPickupAt("");
      qc.invalidateQueries({ queryKey: ["shop", "shipping"] });
    },
  });

  const remove = useMutation({
    mutationFn: (id: string) =>
      api(`/api/shop/shipping/rates/${id}`, { method: "DELETE" }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["shop", "shipping"] }),
  });

  return (
    <div className="flex flex-col gap-(--gap-toolbar)">
      {zone.rates.map((rate) => (
        <div
          key={rate.id}
          className="flex items-center justify-between text-sm"
        >
          <span>
            {rate.name} <span style={muted}>{shopMoney(rate.priceCents)}</span>
            {/*
              When it applies, on the row. A shop with four overlapping rates
              needs to see the conditions to understand why a customer was
              offered one of them, and "why did they get free delivery" is the
              question a table without this cannot answer.
            */}
            {rate.minOrderCents || rate.maxOrderCents ? (
              <span style={muted}>
                {" "}
                · cart{" "}
                {rate.minOrderCents ? shopMoney(rate.minOrderCents) : "any"}
                {" to "}
                {rate.maxOrderCents ? shopMoney(rate.maxOrderCents) : "any"}
              </span>
            ) : null}
            {rate.minWeightGrams || rate.maxWeightGrams ? (
              <span style={muted}>
                {" "}
                · {rate.minWeightGrams ?? 0}g to {rate.maxWeightGrams ?? "any"}g
              </span>
            ) : null}
            {rate.minDeliveryDays || rate.maxDeliveryDays ? (
              <span style={muted}>
                {" "}
                · {rate.minDeliveryDays ?? "?"}–{rate.maxDeliveryDays ?? "?"}{" "}
                days
              </span>
            ) : null}
          </span>
          {/* Not asked: one rate, its conditions printed beside it. The
              zone above is the press that takes rates with it, and that one
              asks twice.

              Named by the rate it removes, for the same reason as the tax
              rates above. */}
          <Button
            needs={{ shop: ["delete"] }}
            variant="secondary"
            aria-label={`Remove the shipping rate ${rate.name}`}
            onClick={() => remove.mutate(rate.id)}
            disabled={remove.isPending}
          >
            Remove
          </Button>
        </div>
      ))}

      {/* A new option is a post on `shop:["create"]`. */}
      <Writable needs={{ shop: ["create"] }}>
        <div className="grid gap-(--gap-toolbar) sm:grid-cols-3">
          <Field label="Option">
            <Input
              value={name}
              placeholder="Standard post"
              onChange={(e) => setName(e.target.value)}
            />
          </Field>
          <Field label="Price">
            <Input
              figure="money"
              value={price}
              placeholder="4.95"
              onChange={(e) => setPrice(e.target.value)}
            />
          </Field>
          <Field
            label="Cart from"
            hint="Leave empty for any. Use with 'to' for free delivery over a figure."
          >
            <Input
              figure="money"
              value={minSpend}
              placeholder="50.00"
              onChange={(e) => setMinSpend(e.target.value)}
            />
          </Field>
          <Field label="Cart up to">
            <Input
              figure="money"
              value={maxSpend}
              placeholder="49.99"
              onChange={(e) => setMaxSpend(e.target.value)}
            />
          </Field>
          <Field label="Weight from (g)">
            <Input
              figure="quantity"
              figureDecimals={0}
              value={minWeight}
              placeholder="0"
              onChange={(e) => setMinWeight(e.target.value)}
            />
          </Field>
          <Field label="Weight up to (g)">
            <Input
              figure="quantity"
              figureDecimals={0}
              value={maxWeight}
              placeholder="2000"
              onChange={(e) => setMaxWeight(e.target.value)}
            />
          </Field>
          <Field
            label="Arrives in (days, from)"
            hint="Shown at checkout. The question a shopper actually has."
          >
            <Input
              figure="quantity"
              figureDecimals={0}
              value={minDays}
              placeholder="2"
              onChange={(e) => setMinDays(e.target.value)}
            />
          </Field>
          <Field label="Arrives in (days, to)">
            <Input
              figure="quantity"
              figureDecimals={0}
              value={maxDays}
              placeholder="4"
              onChange={(e) => setMaxDays(e.target.value)}
            />
          </Field>
          <Field
            label="Collect from"
            hint="Only for a collection option — the address the customer comes to."
          >
            <Input
              value={pickupAt}
              placeholder="12 Mill Lane, Kendal"
              onChange={(e) => setPickupAt(e.target.value)}
            />
          </Field>
          <div className="flex items-end">
            <Button
              needs={{ shop: ["create"] }}
              onClick={() => add.mutate()}
              disabled={
                add.isPending ||
                !name.trim() ||
                money.anyProblem(price, minSpend, maxSpend) !== undefined ||
                [minWeight, maxWeight, minDays, maxDays].some(
                  (typed) => money.problem(typed, "quantity", 0) !== undefined,
                )
              }
            >
              Add
            </Button>
          </div>
        </div>
      </Writable>
      {add.error ? <ErrorNote error={add.error} /> : null}
    </div>
  );
}

/**
 * Pages, not tabs.
 *
 * Eight screens behind one nav entry meant the module had nothing to put in
 * the sidebar's second level and its work was reachable only by knowing which
 * tab it was under. Opening Shop opens the products, which is what somebody
 * came for.
 */
// Opening the Shop opens its dashboard, the way the CRM does.
/*
 * No screen at `shop`, and that is not an omission.
 *
 * `/shop` belongs to the **public storefront**, which the server registers
 * before the application's catch-all so that a customer buying something is
 * never asked to sign in. So a screen registered here could not render even
 * when it was: with the storefront on, `/shop` serves the shop to a signed-in
 * admin; with it off — a business that built its own website, which is what
 * the demo does — the route answers 404 and the admin's own dashboard was
 * unreachable at the only address that named it.
 *
 * It was registered, to `ShopDashboard`, the same component as
 * `shop-dashboard` below. Nothing noticed because the sidebar links to the
 * child, and the shell's own fallback was being suppressed by the very
 * registration that could not work: `App.tsx` sends a section with no screen
 * of its own to its first child — the behaviour `crm` and `users-console`
 * rely on — and only when there is no screen. So Shop now gets it too, and
 * `/shop` typed into an admin's address bar lands on the Dashboard rather
 * than on a 404.
 *
 * Found 2026-10-02 by the browser walk, which navigates to every screen the
 * instance says it has. The instance said it had this one.
 */
registerScreen("shop-dashboard", ShopDashboard);
registerScreen("shop-products", Products);
registerScreen("shop-types", TypesAndAttributes);
registerScreen("shop-categories", Categories);
registerScreen("shop-discounts", Discounts);
registerScreen("shop-inventory", Inventory);
registerScreen("shop-orders", Orders);
registerScreen("shop-customers", Customers);
registerScreen("shop-selling", Selling);
registerScreen("shop-price-windows", TimedPrices);
registerScreen("shop-settings", ShopSettings);
