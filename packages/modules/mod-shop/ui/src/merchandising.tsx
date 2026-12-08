import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { api, listUi, money, ui } from "./runtime";
import { useShopMoney } from "./shop-money";

const {
  Button,
  Card,
  ConfirmButton,
  Empty,
  ErrorNote,
  Field,
  Input,
  Loading,
  MenuItem,
  Page,
  Row,
  SectionHeading,
  Select,
  Table,
  Toolbar,
  Writable,
  formatDate,
  formatMoney,
  muted,
} = ui;
const { useListState, Pagination, SortMenu, useColumns, ColumnsMenu } = listUi;

/**
 * The parts of a shop that are not the products themselves.
 *
 * Categories and collections decide how a storefront is browsed, discounts
 * decide what a code is worth, and customers are who has bought. All three
 * existed as endpoints with nothing to press: a feature nobody can reach is a
 * feature that is not there.
 */

interface Category {
  id: string;
  kind: string;
  name: string;
  slug: string;
  description: string | null;
  parentId: string | null;
  position: number;
}

interface Discount {
  id: string;
  code: string;
  kind: string;
  value: number;
  /** What it applies to. Null is the whole shop. */
  collectionId: string | null;
  minSubtotalCents: number;
  startsAt: string | null;
  endsAt: string | null;
  maxRedemptions: number | null;
  redemptions: number;
  active: boolean;
}

interface Customer {
  email: string;
  name: string | null;
  contactId: string | null;
  contactName: string | null;
  orders: number;
  spentCents: number;
  currency: string;
  firstOrderAt: string;
  lastOrderAt: string;
  /** Whether they have an account here, and when they last used it. */
  hasAccount: boolean;
  lastSignInAt: string | null;
}

export function Categories() {
  const qc = useQueryClient();
  const [name, setName] = useState("");
  const [kind, setKind] = useState("category");

  const list = useQuery({
    queryKey: ["shop", "categories"],
    queryFn: () =>
      api<{ categories: Category[]; collections: Category[] }>(
        "/api/shop/categories",
      ),
  });

  const refresh = () =>
    qc.invalidateQueries({ queryKey: ["shop", "categories"] });

  const create = useMutation({
    mutationFn: () =>
      api("/api/shop/categories", {
        method: "POST",
        body: JSON.stringify({ name, kind }),
      }),
    onSuccess: () => {
      setName("");
      refresh();
    },
  });

  const remove = useMutation({
    mutationFn: (id: string) =>
      api(`/api/shop/categories/${id}`, { method: "DELETE" }),
    onSuccess: refresh,
  });

  /**
   * Renaming one, which used to mean deleting it and starting again.
   *
   * A category or a collection carries its products and its place in the menu,
   * so replacing one to fix a spelling loses both. The route has always taken
   * a new name and nothing ever sent one.
   *
   * The slug is deliberately left alone: it is in the links customers have
   * already saved and the pages search engines have already indexed, and
   * renaming a menu entry should not quietly break either.
   */
  const rename = useMutation({
    mutationFn: (input: { id: string; name: string }) =>
      api(`/api/shop/categories/${input.id}`, {
        method: "PATCH",
        body: JSON.stringify({ name: input.name }),
      }),
    onSuccess: refresh,
  });

  if (list.isLoading) return <Loading />;
  if (list.error) return <ErrorNote error={list.error} />;

  // The route answers the two kinds under two keys. Reading only
  // `categories` left every collection under "None yet." on this screen.
  const rows = [
    ...(list.data?.categories ?? []),
    ...(list.data?.collections ?? []),
  ];
  const categories = rows.filter((r) => r.kind === "category");
  const collections = rows.filter((r) => r.kind === "collection");

  return (
    <Page width="prose">
      <Card>
        <SectionHeading>Categories and collections</SectionHeading>
        <p className="mb-(--gap-toolbar) text-sm" style={muted}>
          A category is where a product lives — one each. A collection is a set
          somebody curated: "Summer", "Under £20", and a product can be in
          several.
        </p>

        <div className="grid gap-(--gap-stack) sm:grid-cols-2">
          <div>
            <SectionHeading level={3}>Categories</SectionHeading>
            {categories.length === 0 ? (
              <p className="text-sm" style={muted}>
                None yet.
              </p>
            ) : (
              <ul className="flex flex-col gap-(--gap-tight) text-sm">
                {categories.map((row) => (
                  <li
                    key={row.id}
                    className="flex items-center gap-(--gap-toolbar)"
                  >
                    <Input
                      className="max-w-48"
                      needs={{ shop: ["update"] }}
                      defaultValue={row.name}
                      aria-label={`Rename ${row.name}`}
                      onBlur={(e) => {
                        const name = e.currentTarget.value.trim();
                        if (name && name !== row.name) {
                          rename.mutate({ id: row.id, name });
                        }
                      }}
                    />
                    <span style={muted}>/{row.slug}</span>
                    {/*
                      Asked, because what goes is invisible from here. The
                      products survive — but which of them were filed under
                      this does not, and putting a category back does not put
                      them back in it.
                    */}
                    <ConfirmButton
                      needs={{ shop: ["delete"] }}
                      danger
                      className="ml-auto text-xs"
                      label={`Remove the ${row.name} category`}
                      title={`Remove the ${row.name} category?`}
                      message="Everything filed under it becomes uncategorised, and nothing records what was in it — a category made again starts empty, and each product has to be filed back by hand. Anything nested under it moves up to the top level."
                      confirmLabel="Remove it"
                      onConfirm={() => remove.mutate(row.id)}
                    >
                      Remove
                    </ConfirmButton>
                  </li>
                ))}
              </ul>
            )}
          </div>

          <div>
            <SectionHeading level={3}>Collections</SectionHeading>
            {collections.length === 0 ? (
              <p className="text-sm" style={muted}>
                None yet.
              </p>
            ) : (
              <ul className="flex flex-col gap-(--gap-tight) text-sm">
                {collections.map((row) => (
                  <li
                    key={row.id}
                    className="flex items-center gap-(--gap-toolbar)"
                  >
                    <Input
                      className="max-w-48"
                      needs={{ shop: ["update"] }}
                      defaultValue={row.name}
                      aria-label={`Rename ${row.name}`}
                      onBlur={(e) => {
                        const name = e.currentTarget.value.trim();
                        if (name && name !== row.name) {
                          rename.mutate({ id: row.id, name });
                        }
                      }}
                    />
                    <span style={muted}>/{row.slug}</span>
                    {/*
                      The same question as a category's, for the same reason:
                      a collection is curation, and curation is the part that
                      is not written down anywhere else.
                    */}
                    <ConfirmButton
                      needs={{ shop: ["delete"] }}
                      danger
                      className="ml-auto text-xs"
                      label={`Remove the ${row.name} collection`}
                      title={`Remove the ${row.name} collection?`}
                      message="The products stay in the shop, but which ones were in this collection is not recorded anywhere else — a collection made again starts empty. Any sale aimed at it quietly stops applying to anything."
                      confirmLabel="Remove it"
                      onConfirm={() => remove.mutate(row.id)}
                    >
                      Remove
                    </ConfirmButton>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>

        {/* The rows above carry their own `needs`; this is the adding form,
            which the server takes on `shop:["create"]`. */}
        <Writable needs={{ shop: ["create"] }} className="mt-(--gap-stack)">
          <div className="grid gap-(--gap-toolbar) sm:grid-cols-3">
            <Field label="Name">
              <Input value={name} onChange={(e) => setName(e.target.value)} />
            </Field>
            <Field label="Which">
              <Select value={kind} onChange={(e) => setKind(e.target.value)}>
                <option value="category">Category</option>
                <option value="collection">Collection</option>
              </Select>
            </Field>
          </div>
          <Toolbar className="mt-(--gap-toolbar)">
            <Button
              needs={{ shop: ["create"] }}
              onClick={() => create.mutate()}
              disabled={!name.trim() || create.isPending}
            >
              Add
            </Button>
          </Toolbar>
        </Writable>
        {create.error ? <ErrorNote error={create.error} /> : null}
        {remove.error ? <ErrorNote error={remove.error} /> : null}
        {/* The box closes on its own, so a refused rename left the old name on
            screen with nothing to say it had been kept. */}
        {rename.error ? <ErrorNote error={rename.error} /> : null}
      </Card>
    </Page>
  );
}

export function Discounts() {
  const qc = useQueryClient();
  const shopMoney = useShopMoney();
  const [code, setCode] = useState("");
  const [kind, setKind] = useState("percent");
  const [value, setValue] = useState("");
  const [minSubtotal, setMinSubtotal] = useState("");
  const [endsAt, setEndsAt] = useState("");
  const [maxRedemptions, setMaxRedemptions] = useState("");
  const [collectionId, setCollectionId] = useState("");

  const list = useQuery({
    queryKey: ["shop", "discounts"],
    queryFn: () => api<{ discounts: Discount[] }>("/api/shop/discounts"),
  });
  // What a discount can be narrowed to. Categories are where a product lives;
  // a collection is a set somebody assembled, which is what a sale is for.
  const groups = useQuery({
    queryKey: ["shop", "categories"],
    queryFn: () =>
      api<{ collections: { id: string; name: string }[] }>(
        "/api/shop/categories",
      ),
  });
  const refresh = () =>
    qc.invalidateQueries({ queryKey: ["shop", "discounts"] });

  // Why the two figures cannot be saved as typed, if they cannot. A
  // percentage is kept to two decimals here because it is stored in basis
  // points.
  const figure = kind === "percent" ? "percent" : "money";
  const unreadable =
    (kind === "shipping" ? undefined : money.problem(value, figure, 2)) ??
    money.problem(minSubtotal);

  const create = useMutation({
    mutationFn: (asSale?: boolean) => {
      if (unreadable) {
        throw Object.assign(new Error(unreadable), {
          serverMessage: unreadable,
        });
      }
      // Basis points for a percentage, cents for an amount: the same rule
      // as every other rate and amount in the platform. Read as figures, so
      // 12.5 is 1250 without passing through a float.
      const typed =
        kind === "shipping" || !value.trim()
          ? { value: 0 }
          : money.read(value, figure, 2);
      const stored = "value" in typed ? typed.value : 0;
      /*
       * Said here, in the form's words. A sale started with the box empty
       * went to the server and came back "value must be basis points (1000
       * is 10%)": the stored unit, to somebody who had typed nothing.
       */
      const said =
        kind === "shipping" || stored > 0
          ? kind === "percent" && stored > 10_000
            ? "A percentage can't be more than 100."
            : null
          : kind === "percent"
            ? "Enter a percentage."
            : "Enter an amount.";
      if (said) throw Object.assign(new Error(said), { serverMessage: said });
      return api("/api/shop/discounts", {
        method: "POST",
        body: JSON.stringify({
          // Null is the whole difference between the two: a sale applies to
          // whoever turns up, a code has to be known.
          code: asSale ? null : code,
          kind,
          value: stored,
          minSubtotalCents: minSubtotal.trim() ? money.toCents(minSubtotal) : 0,
          collectionId: collectionId || undefined,
          endsAt: endsAt ? new Date(endsAt).toISOString() : undefined,
          maxRedemptions: maxRedemptions ? Number(maxRedemptions) : undefined,
        }),
      });
    },
    onSuccess: () => {
      setCode("");
      setValue("");
      setCollectionId("");
      refresh();
    },
  });

  const remove = useMutation({
    mutationFn: (id: string) =>
      api(`/api/shop/discounts/${id}`, { method: "DELETE" }),
    onSuccess: refresh,
  });

  /**
   * Switching one off, and setting when it ends.
   *
   * Remove was the only thing this screen could do to a discount, and removing
   * one takes its redemptions with it — so "the January sale is over" and "the
   * January sale never happened" were the same button. The route has always
   * taken `active` and an end date, and nothing sent either.
   */
  const change = useMutation({
    mutationFn: (input: {
      id: string;
      active?: boolean;
      endsAt?: string | null;
    }) =>
      api(`/api/shop/discounts/${input.id}`, {
        method: "PATCH",
        body: JSON.stringify({
          ...(input.active === undefined ? {} : { active: input.active }),
          ...(input.endsAt === undefined ? {} : { endsAt: input.endsAt }),
        }),
      }),
    onSuccess: refresh,
  });

  if (list.isLoading) return <Loading />;
  if (list.error) return <ErrorNote error={list.error} />;
  const discounts = list.data?.discounts ?? [];

  const appliesTo = (discount: Discount) =>
    discount.collectionId
      ? (groups.data?.collections.find((c) => c.id === discount.collectionId)
          ?.name ?? "a collection that has gone")
      : "Everything";

  const worth = (discount: Discount) =>
    discount.kind === "percent"
      ? `${(discount.value / 100).toFixed(discount.value % 100 === 0 ? 0 : 2)}%`
      : discount.kind === "shipping"
        ? "Free delivery"
        : shopMoney(discount.value);

  const sales = discounts.filter((d) => !d.code);
  const codes = discounts.filter((d) => d.code);

  return (
    <Page>
      {/*
        Two jobs, and they were one table. A sale applies to whoever turns up;
        a code has to be known before it is worth anything. Reading them
        together made it impossible to answer "what is on offer right now",
        which is the question a shopkeeper has.
      */}
      <Card className="p-0">
        <div className="p-(--pad-panel) pb-0">
          <SectionHeading>Sales</SectionHeading>
          <p className="mt-1 text-sm" style={muted}>
            Applied without anybody typing anything. One applies at a time — the
            best one for that cart — and a code can still be used on top, coming
            off what is left.
          </p>
        </div>
        {sales.length === 0 ? (
          <Empty title="No sale running">
            A sale is a percentage, an amount or free delivery, on for a while.
          </Empty>
        ) : (
          <div className="p-(--pad-panel)">
            <Table headers={["Worth", "On", "Minimum", "Used", "Ends", ""]}>
              {sales.map((discount) => (
                <Row key={discount.id}>
                  <td className="py-2 font-medium">
                    {worth(discount)}
                    {discount.active ? null : (
                      <span className="ml-2 text-xs" style={muted}>
                        off
                      </span>
                    )}
                  </td>
                  <td style={muted}>{appliesTo(discount)}</td>
                  <td style={muted}>
                    {discount.minSubtotalCents
                      ? shopMoney(discount.minSubtotalCents)
                      : "—"}
                  </td>
                  <td style={muted}>{discount.redemptions}</td>
                  <td>
                    {/* Blank clears it: a sale with no end runs until stopped. */}
                    <Input
                      type="date"
                      className="text-xs"
                      needs={{ shop: ["update"] }}
                      defaultValue={discount.endsAt?.slice(0, 10) ?? ""}
                      aria-label={`When the ${worth(discount)} sale ends`}
                      onBlur={(e) => {
                        const value = e.currentTarget.value;
                        if (value !== (discount.endsAt?.slice(0, 10) ?? "")) {
                          change.mutate({
                            id: discount.id,
                            endsAt: value || null,
                          });
                        }
                      }}
                    />
                  </td>
                  <td className="text-right">
                    <MenuItem
                      className="mr-3 inline-block w-auto px-0 py-1.5 text-xs"
                      needs={{ shop: ["update"] }}
                      style={muted}
                      // A sale has no code, so it is named by what it is
                      // worth; this read "Switch off null" aloud.
                      aria-label={`${discount.active ? "Switch off" : "Switch on"} the ${worth(discount)} sale`}
                      onClick={() =>
                        change.mutate({
                          id: discount.id,
                          active: !discount.active,
                        })
                      }
                    >
                      {discount.active ? "Switch off" : "Switch on"}
                    </MenuItem>
                    {/* Not asked: the server refuses a sale any order has
                        used, so what one press can take is an offer nobody
                        has had — and its terms are the row it sits on. */}
                    {/* Named by offer: a page of sales is a page of controls
                        saying "Remove" with nothing to say which. */}
                    <MenuItem
                      className="text-xs w-auto p-0"
                      needs={{ shop: ["delete"] }}
                      style={{ color: "var(--text-danger)" }}
                      aria-label={`Remove the ${worth(discount)} sale`}
                      onClick={() => remove.mutate(discount.id)}
                    >
                      Remove
                    </MenuItem>
                  </td>
                </Row>
              ))}
            </Table>
          </div>
        )}
      </Card>

      {codes.length === 0 ? (
        <Empty title="No codes yet">
          A code is what a customer types at the cart. It can be a percentage,
          an amount off, or free delivery.
        </Empty>
      ) : (
        <Card className="p-0">
          <Table
            headers={["Code", "Worth", "On", "Minimum", "Used", "Ends", ""]}
          >
            {codes.map((discount) => (
              <Row key={discount.id}>
                <td className="py-2 font-medium">
                  {discount.code}
                  {discount.active ? null : (
                    <span className="ml-2 text-xs" style={muted}>
                      off
                    </span>
                  )}
                </td>
                <td>{worth(discount)}</td>
                <td style={muted}>{appliesTo(discount)}</td>
                <td style={muted}>
                  {discount.minSubtotalCents
                    ? shopMoney(discount.minSubtotalCents)
                    : "—"}
                </td>
                <td style={muted}>
                  {discount.redemptions}
                  {discount.maxRedemptions
                    ? ` of ${discount.maxRedemptions}`
                    : ""}
                </td>
                <td>
                  <Input
                    type="date"
                    className="text-xs"
                    needs={{ shop: ["update"] }}
                    defaultValue={discount.endsAt?.slice(0, 10) ?? ""}
                    aria-label={`When ${discount.code} ends`}
                    onBlur={(e) => {
                      const value = e.currentTarget.value;
                      if (value !== (discount.endsAt?.slice(0, 10) ?? "")) {
                        change.mutate({
                          id: discount.id,
                          endsAt: value || null,
                        });
                      }
                    }}
                  />
                </td>
                <td className="text-right">
                  {/*
                    This row has always been able to say a code is "off" and
                    offered no way to make one so, or to put it back.
                  */}
                  <MenuItem
                    className="mr-3 inline-block w-auto px-0 py-1.5 text-xs"
                    needs={{ shop: ["update"] }}
                    style={muted}
                    aria-label={`${discount.active ? "Switch off" : "Switch on"} ${discount.code}`}
                    onClick={() =>
                      change.mutate({
                        id: discount.id,
                        active: !discount.active,
                      })
                    }
                  >
                    {discount.active ? "Switch off" : "Switch on"}
                  </MenuItem>
                  {/* Unlike a sale, a code is handed out before it is used —
                      so "nobody has redeemed it" is not the same as "nobody
                      has it". */}
                  <ConfirmButton
                    needs={{ shop: ["delete"] }}
                    danger
                    className="text-xs"
                    title={`Remove ${discount.code}?`}
                    message="Nobody has redeemed it yet, but anyone given it already — in an email, on a card in the box, on a flyer — is told at checkout that there is no such code. Switching it off stops it working too, and leaves it here to turn back on."
                    confirmLabel="Remove it"
                    label={`Remove the code ${discount.code}`}
                    onConfirm={() => remove.mutate(discount.id)}
                  >
                    Remove
                  </ConfirmButton>
                </td>
              </Row>
            ))}
          </Table>
        </Card>
      )}

      <Card>
        <SectionHeading>New code</SectionHeading>
        {/* Both buttons below post a new discount, on `shop:["create"]`. */}
        <Writable needs={{ shop: ["create"] }}>
          <div className="grid gap-(--gap-toolbar) sm:grid-cols-3">
            <Field
              label="Code"
              hint="Typed off an email, so it is upper-cased."
            >
              <Input
                value={code}
                placeholder="SPRING24"
                onChange={(e) => setCode(e.target.value)}
              />
            </Field>
            <Field label="What it does">
              <Select value={kind} onChange={(e) => setKind(e.target.value)}>
                <option value="percent">Percentage off</option>
                <option value="fixed">Amount off</option>
                <option value="shipping">Free delivery</option>
              </Select>
            </Field>
            {kind !== "shipping" ? (
              <Field label={kind === "percent" ? "Percent" : "Amount"}>
                <Input
                  figure={figure}
                  figureDecimals={2}
                  value={value}
                  placeholder={kind === "percent" ? "10" : "5.00"}
                  onChange={(e) => setValue(e.target.value)}
                />
              </Field>
            ) : null}
            <Field label="Spend at least" hint="Optional.">
              <Input
                figure="money"
                value={minSubtotal}
                placeholder="25.00"
                onChange={(e) => setMinSubtotal(e.target.value)}
              />
            </Field>
            <Field
              label="What it applies to"
              hint="The cart has to contain something from it."
            >
              <Select
                value={collectionId}
                onChange={(e) => setCollectionId(e.target.value)}
              >
                <option value="">Anything in the shop</option>
                {(groups.data?.collections ?? []).map((collection) => (
                  <option key={collection.id} value={collection.id}>
                    {collection.name}
                  </option>
                ))}
              </Select>
            </Field>
            <Field label="Ends" hint="Optional.">
              <Input
                type="date"
                value={endsAt}
                onChange={(e) => setEndsAt(e.target.value)}
              />
            </Field>
            <Field label="Times it can be used" hint="Optional.">
              <Input
                type="number"
                value={maxRedemptions}
                onChange={(e) => setMaxRedemptions(e.target.value)}
              />
            </Field>
          </div>
          <Toolbar className="mt-(--gap-toolbar)">
            <Button
              needs={{ shop: ["create"] }}
              onClick={() => create.mutate(false)}
              disabled={
                !code.trim() || create.isPending || unreadable !== undefined
              }
            >
              Add code
            </Button>
            {/*
            The same form makes both, because they are the same arithmetic and
            the same window — only the way they are reached differs. Naming the
            two buttons is clearer than a switch somebody has to notice.
          */}
            <Button
              needs={{ shop: ["create"] }}
              variant="secondary"
              onClick={() => create.mutate(true)}
              disabled={create.isPending || unreadable !== undefined}
            >
              Start a sale instead
            </Button>
          </Toolbar>
        </Writable>
        {create.error ? <ErrorNote error={create.error} /> : null}
        {remove.error ? <ErrorNote error={remove.error} /> : null}
        {/* Switching a discount off is the one somebody has to be sure of: a
            failure here leaves a sale running that the screen says is over. */}
        {change.error ? <ErrorNote error={change.error} /> : null}
      </Card>
    </Page>
  );
}

export function Customers() {
  const [openEmail, setOpenEmail] = useState<string | null>(null);
  // Matches what `/api/shop/customers` has always done with no parameters at
  // all: biggest spender first. Spend is also the only field on offer —
  // everything else about a customer here is read off the same aggregation,
  // and this is the one the screen has always led with.
  const state = useListState({ sort: "spentCents", order: "desc" });
  const {
    rows: customers,
    total,
    paginated,
    isLoading,
    error,
  } = listUi.useListQuery<Customer>("shop/customers", state);

  /*
   * Who they are and what they have spent stay: the name is the way in, and
   * spend is what this list is ordered by. First and Last are two dates that
   * answer the same question for a shop whose customers buy once.
   */
  const columns = useColumns("shop-customers", [
    { field: "customer", label: "Customer", fixed: true },
    { field: "orders", label: "Orders" },
    { field: "spentCents", label: "Spent", fixed: true },
    { field: "firstOrderAt", label: "First" },
    { field: "lastOrderAt", label: "Last" },
  ]);

  if (openEmail) {
    return (
      <CustomerDetail email={openEmail} onClose={() => setOpenEmail(null)} />
    );
  }

  return (
    <Page>
      <Card className="p-0">
        <Toolbar className="p-(--pad-panel) pb-0">
          <Input
            value={state.q}
            className="w-56"
            placeholder="Search by name or email"
            aria-label="Search customers"
            onChange={(e) => state.setQ(e.target.value)}
          />
          <SortMenu
            state={state}
            fields={[{ field: "spentCents", label: "Spent", order: "desc" }]}
          />
          <ColumnsMenu state={columns} />
          <span className="text-sm" style={muted}>
            {total} {total === 1 ? "customer" : "customers"}
          </span>
        </Toolbar>

        {isLoading ? (
          <Loading />
        ) : error ? (
          <ErrorNote error={error} />
        ) : customers.length === 0 ? (
          <Empty title={state.q ? "Nobody matches" : "Nobody has bought yet"}>
            {state.q ? (
              "Try part of a name, or an email address."
            ) : (
              <>
                Customers are worked out from orders — the shop does not keep a
                second list of people. Whoever buys appears here and on their
                CRM record.
              </>
            )}
          </Empty>
        ) : (
          <div className="p-(--pad-panel)">
            <Table
              headers={[
                "Customer",
                ...(columns.shown("orders") ? ["Orders"] : []),
                { label: "Spent", money: true },
                ...(columns.shown("firstOrderAt") ? ["First"] : []),
                ...(columns.shown("lastOrderAt") ? ["Last"] : []),
              ]}
            >
              {customers.map((customer) => (
                <Row key={customer.email}>
                  <td className="py-2">
                    <button
                      type="button"
                      className="text-left font-medium underline"
                      onClick={() => setOpenEmail(customer.email)}
                    >
                      {customer.contactName ?? customer.name ?? customer.email}
                    </button>
                    <div className="text-xs" style={muted}>
                      {customer.email}
                      {/*
                        An account holder is a different customer from a guest
                        who typed their address at the checkout: one has a
                        password to reset and an order history of their own.
                        `last_sign_in_at` was written at every sign-in and read
                        by nothing, so this screen could not tell them apart.
                      */}
                      {customer.hasAccount ? (
                        <>
                          {" · "}
                          {customer.lastSignInAt
                            ? `signed in ${formatDate(customer.lastSignInAt)}`
                            : "has an account, never used"}
                        </>
                      ) : null}
                    </div>
                  </td>
                  {columns.shown("orders") ? (
                    <td style={muted}>{customer.orders}</td>
                  ) : null}
                  <td className="money">
                    {formatMoney(customer.spentCents, customer.currency)}
                  </td>
                  {columns.shown("firstOrderAt") ? (
                    <td style={muted}>{formatDate(customer.firstOrderAt)}</td>
                  ) : null}
                  {columns.shown("lastOrderAt") ? (
                    <td style={muted}>{formatDate(customer.lastOrderAt)}</td>
                  ) : null}
                </Row>
              ))}
            </Table>
            {paginated ? <Pagination state={state} total={total} /> : null}
          </div>
        )}
      </Card>
    </Page>
  );
}

interface CustomerOrder {
  id: string;
  number: string;
  status: string;
  fulfillmentStatus: string;
  currency: string;
  totalCents: number;
  paidCents: number;
  refundedCents: number;
  placedAt: string;
  shippingAddress: Record<string, string> | null;
}

/**
 * One customer, and everything they have bought.
 *
 * Keyed by email, because a customer here is not a row — it is every order
 * that shares an address. Somebody who bought twice under two spellings of
 * their name is one person on this screen and would be two in a table that
 * stored them.
 */
function CustomerDetail({
  email,
  onClose,
}: {
  email: string;
  onClose: () => void;
}) {
  const detail = useQuery({
    queryKey: ["shop", "customers", email],
    queryFn: () =>
      api<{ customer: Customer; orders: CustomerOrder[] }>(
        `/api/shop/customers/${encodeURIComponent(email)}`,
      ),
  });

  if (detail.isLoading) return <Loading />;
  if (detail.error) return <ErrorNote error={detail.error} />;
  const data = detail.data;
  if (!data) return null;
  const { customer, orders } = data;

  const last = orders[0]?.shippingAddress ?? null;

  return (
    <Page>
      <Card>
        {/* The name, the address under it and the way back on one row — the
            heading's own `trailing`, not a hand-built justify-between. */}
        <SectionHeading
          hint={customer.email}
          trailing={
            <Button variant="secondary" onClick={onClose}>
              Back to customers
            </Button>
          }
        >
          {customer.contactName ?? customer.name ?? customer.email}
        </SectionHeading>

        <div className="grid gap-(--gap-toolbar) text-sm sm:grid-cols-4">
          <div>
            <p style={muted}>Orders</p>
            <p>{customer.orders}</p>
          </div>
          <div>
            <p style={muted}>Spent</p>
            <p>{formatMoney(customer.spentCents, customer.currency)}</p>
          </div>
          <div>
            <p style={muted}>First bought</p>
            <p>{formatDate(customer.firstOrderAt)}</p>
          </div>
          <div>
            <p style={muted}>Last bought</p>
            <p>{formatDate(customer.lastOrderAt)}</p>
          </div>
        </div>

        {last ? (
          <p className="mt-(--gap-toolbar) text-sm" style={muted}>
            Last sent to{" "}
            {[last.line1, last.city, last.region, last.postalCode, last.country]
              .filter(Boolean)
              .join(", ")}
          </p>
        ) : null}
      </Card>

      <Card className="p-0">
        <div className="p-(--pad-panel) pb-0">
          <SectionHeading>What they have bought</SectionHeading>
        </div>
        <div className="p-(--pad-panel)">
          <Table
            headers={[
              "Order",
              "When",
              "Status",
              { label: "Total", money: true },
              { label: "Refunded", money: true },
            ]}
          >
            {orders.map((order) => (
              <Row key={order.id}>
                <td className="py-2">{order.number}</td>
                <td className="py-2" style={muted}>
                  {formatDate(order.placedAt)}
                </td>
                <td className="py-2">
                  {order.status}
                  <span className="ml-1 text-xs" style={muted}>
                    {order.fulfillmentStatus}
                  </span>
                </td>
                <td className="money py-2">
                  {formatMoney(order.totalCents, order.currency)}
                </td>
                <td className="money py-2" style={muted}>
                  {order.refundedCents
                    ? formatMoney(order.refundedCents, order.currency)
                    : ""}
                </td>
              </Row>
            ))}
          </Table>
        </div>
      </Card>
    </Page>
  );
}
