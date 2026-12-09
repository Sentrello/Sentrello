import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useId, useState } from "react";
import { everyProduct } from "./every-product";
import { api, money, ui } from "./runtime";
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
  Warning,
  Writable,
  muted,
} = ui;

/**
 * The catalogue, from the shopkeeper's side.
 *
 * The shape: a product page with its variants on it, a product type that
 * decides what is known about a product, and attributes defined once for the
 * whole business. What is left out is the density — a dashboard built for a
 * catalogue of fifty thousand asks a business of six to fill in eleven fields
 * before it can sell a mug.
 */

export interface AttributeValue {
  id: string;
  name: string;
  swatch: string | null;
  position: number;
}

export interface Attribute {
  id: string;
  name: string;
  slug: string;
  inputType: string;
  unit: string | null;
  filterable: boolean;
  values: AttributeValue[];
}

export interface ProductType {
  id: string;
  name: string;
  slug: string;
  kind: string;
  hasVariants: boolean;
  attributes: {
    attributeId: string;
    scope: string;
    required: boolean;
    position: number;
  }[];
}

const LIST_TYPES = new Set(["dropdown", "multiselect", "swatch"]);

/**
 * One more choice, typed where the choices are listed.
 *
 * Its own state, so typing does not re-render the list around it, and a form
 * so Enter works — adding "Purple" should not need somebody to find a button.
 */
function AddValue({
  attribute,
  onAdd,
  pending,
}: {
  /** Named so the box says which attribute it adds to, not just "Add one". */
  attribute: string;
  onAdd: (name: string) => void;
  pending: boolean;
}) {
  const [value, setValue] = useState("");

  return (
    <form
      className="flex items-center gap-(--gap-tight)"
      onSubmit={(e) => {
        e.preventDefault();
        if (!value.trim()) return;
        onAdd(value.trim());
        setValue("");
      }}
    >
      <Input
        className="w-24 text-xs"
        aria-label={`Add a choice to ${attribute}`}
        placeholder="Add one"
        value={value}
        onChange={(e) => setValue(e.target.value)}
      />
      <button
        type="submit"
        className="link-muted text-xs"
        disabled={pending || !value.trim()}
      >
        Add
      </button>
    </form>
  );
}

export function useAttributes() {
  return useQuery({
    queryKey: ["shop", "attributes"],
    queryFn: () => api<{ attributes: Attribute[] }>("/api/shop/attributes"),
  });
}

export function useProductTypes() {
  return useQuery({
    queryKey: ["shop", "product-types"],
    queryFn: () =>
      api<{ productTypes: ProductType[] }>("/api/shop/product-types"),
  });
}

/**
 * What a business sells, and what it knows about each kind of thing.
 *
 * Two lists on one screen because they are useless apart: an attribute nothing
 * carries is a word in a drawer, and a type with no attributes is a label.
 */
export function TypesAndAttributes() {
  const qc = useQueryClient();
  const attributes = useAttributes();
  const types = useProductTypes();

  const refresh = () => {
    qc.invalidateQueries({ queryKey: ["shop", "attributes"] });
    qc.invalidateQueries({ queryKey: ["shop", "product-types"] });
  };

  if (attributes.isLoading || types.isLoading) return <Loading />;
  if (attributes.error) return <ErrorNote error={attributes.error} />;

  return (
    <Page>
      <Attributes
        attributes={attributes.data?.attributes ?? []}
        onDone={refresh}
      />
      <ProductTypes
        types={types.data?.productTypes ?? []}
        attributes={attributes.data?.attributes ?? []}
        onDone={refresh}
      />
    </Page>
  );
}

function Attributes({
  attributes,
  onDone,
}: {
  attributes: Attribute[];
  onDone: () => void;
}) {
  const [name, setName] = useState("");
  const [inputType, setInputType] = useState("dropdown");
  const [values, setValues] = useState("");

  const create = useMutation({
    mutationFn: () =>
      api("/api/shop/attributes", {
        method: "POST",
        body: JSON.stringify({
          name,
          inputType,
          values: values
            .split(",")
            .map((v) => v.trim())
            .filter(Boolean),
        }),
      }),
    onSuccess: () => {
      setName("");
      setValues("");
      onDone();
    },
  });

  const remove = useMutation({
    mutationFn: (id: string) =>
      api(`/api/shop/attributes/${id}`, { method: "DELETE" }),
    onSuccess: onDone,
  });

  /**
   * A choice added to an attribute that already exists.
   *
   * The route has been here since attributes were, with nothing calling it —
   * so a shop that had defined Colour as red, green and blue and later started
   * stocking purple had one way to add it: delete the attribute and build it
   * again, which takes every product using it along with it.
   */
  const addValue = useMutation({
    mutationFn: (input: { attributeId: string; name: string }) =>
      api(`/api/shop/attributes/${input.attributeId}/values`, {
        method: "POST",
        body: JSON.stringify({ name: input.name }),
      }),
    onSuccess: onDone,
  });

  return (
    <Card className="flex flex-col gap-(--gap-stack)">
      <SectionHeading>Attributes</SectionHeading>
      <p className="text-sm" style={muted}>
        The words this shop uses: Color, Size, Material, Author. Defined once,
        so two products mean the same thing by them.
      </p>

      {/* Every write below asks `shop:["update"]`; a reader sees the list and
          the boxes for adding to it dimmed, with the reason said once. */}
      <Writable
        needs={{ shop: ["update"] }}
        className="flex flex-col gap-(--gap-stack)"
      >
        {attributes.length === 0 ? (
          <p className="text-sm" style={muted}>
            None yet.
          </p>
        ) : (
          <ul className="flex flex-col gap-(--gap-tight)">
            {attributes.map((attribute) => (
              <li
                key={attribute.id}
                className="flex flex-wrap items-center gap-(--gap-toolbar) text-sm"
              >
                <span className="font-medium">{attribute.name}</span>
                <span style={muted}>{attribute.inputType}</span>
                {attribute.values.length > 0 ? (
                  <span style={muted}>
                    {attribute.values.map((v) => v.name).join(", ")}
                  </span>
                ) : null}
                {LIST_TYPES.has(attribute.inputType) ? (
                  <AddValue
                    attribute={attribute.name}
                    onAdd={(name) =>
                      addValue.mutate({ attributeId: attribute.id, name })
                    }
                    pending={addValue.isPending}
                  />
                ) : null}
                {/* Not asked: the server refuses while any product is
                  described by it, so what goes is a name and its values. */}
                {/* Named by what it removes: a page of attributes is a page of
                  controls saying "Remove" with nothing to tell them apart. */}
                <MenuItem
                  className="link-danger ml-auto text-xs w-auto p-0"
                  needs={{ shop: ["update"] }}
                  aria-label={`Remove the ${attribute.name} attribute`}
                  onClick={() => remove.mutate(attribute.id)}
                >
                  Remove
                </MenuItem>
              </li>
            ))}
          </ul>
        )}

        <div className="grid gap-(--gap-toolbar) sm:grid-cols-3">
          <Field label="Name">
            <Input
              value={name}
              placeholder="Color"
              onChange={(e) => setName(e.target.value)}
            />
          </Field>
          <Field label="Kind">
            <Select
              value={inputType}
              onChange={(e) => setInputType(e.target.value)}
            >
              <option value="dropdown">Choose one</option>
              <option value="multiselect">Choose several</option>
              <option value="swatch">Swatch</option>
              <option value="text">Text</option>
              <option value="numeric">Number</option>
              <option value="boolean">Yes or no</option>
              <option value="date">Date</option>
            </Select>
          </Field>
          {LIST_TYPES.has(inputType) ? (
            <Field label="Choices" hint="Separated by commas.">
              <Input
                value={values}
                placeholder="Blue, Red, Green"
                onChange={(e) => setValues(e.target.value)}
              />
            </Field>
          ) : null}
        </div>

        <Toolbar>
          <Button
            needs={{ shop: ["update"] }}
            onClick={() => create.mutate()}
            disabled={!name.trim() || create.isPending}
          >
            Add attribute
          </Button>
        </Toolbar>
      </Writable>
      {create.error ? <ErrorNote error={create.error} /> : null}
      {remove.error ? <ErrorNote error={remove.error} /> : null}
      {/* A duplicate value is the refusal somebody meets here, and without
          this the new choice just never appeared in the list. */}
      {addValue.error ? <ErrorNote error={addValue.error} /> : null}
    </Card>
  );
}

function ProductTypes({
  types,
  attributes,
  onDone,
}: {
  types: ProductType[];
  attributes: Attribute[];
  onDone: () => void;
}) {
  const [name, setName] = useState("");
  const [hasVariants, setHasVariants] = useState(true);
  const [editing, setEditing] = useState<string | null>(null);

  const create = useMutation({
    mutationFn: () =>
      api("/api/shop/product-types", {
        method: "POST",
        body: JSON.stringify({ name, hasVariants }),
      }),
    onSuccess: () => {
      setName("");
      onDone();
    },
  });

  const remove = useMutation({
    mutationFn: (id: string) =>
      api(`/api/shop/product-types/${id}`, { method: "DELETE" }),
    onSuccess: onDone,
  });

  const assign = useMutation({
    mutationFn: (args: {
      id: string;
      attributes: { attributeId: string; scope: string }[];
    }) =>
      api(`/api/shop/product-types/${args.id}/attributes`, {
        method: "PUT",
        body: JSON.stringify({ attributes: args.attributes }),
      }),
    onSuccess: onDone,
  });

  const nameOf = (id: string) =>
    attributes.find((a) => a.id === id)?.name ?? "—";

  return (
    <Card className="flex flex-col gap-(--gap-stack)">
      <SectionHeading>Product types</SectionHeading>
      <p className="text-sm" style={muted}>
        What kind of thing this is — a shirt, a print, a workshop — and
        therefore which attributes it carries. Mark one for variants and it
        becomes what you sell: three colors and four sizes is twelve.
      </p>

      {/* As above: a type is created, assigned and removed on
          `shop:["update"]`, and opening "Attributes" opens nothing but an
          editor, so it is dimmed with the rest. */}
      <Writable
        needs={{ shop: ["update"] }}
        className="flex flex-col gap-(--gap-stack)"
      >
        {types.length === 0 ? (
          <p className="text-sm" style={muted}>
            None yet.
          </p>
        ) : (
          <ul className="flex flex-col gap-(--gap-toolbar)">
            {types.map((type) => (
              <li key={type.id}>
                <div className="flex flex-wrap items-center gap-(--gap-toolbar) text-sm">
                  <span className="font-medium">{type.name}</span>
                  <span style={muted}>
                    {type.hasVariants ? "has variants" : "one of a kind"}
                  </span>
                  <span style={muted}>
                    {type.attributes.length === 0
                      ? "no attributes"
                      : type.attributes
                          .map(
                            (a) =>
                              `${nameOf(a.attributeId)}${a.scope === "variant" ? " (variants)" : ""}`,
                          )
                          .join(", ")}
                  </span>
                  <span className="ml-auto flex gap-(--gap-toolbar)">
                    <button
                      type="button"
                      className="link-muted text-xs"
                      aria-expanded={editing === type.id}
                      onClick={() =>
                        setEditing(editing === type.id ? null : type.id)
                      }
                    >
                      {editing === type.id ? "Close" : "Attributes"}
                    </button>
                    {/* Not asked: the server refuses while any product is of
                      this type, so nothing is left claiming it. */}
                    <MenuItem
                      className="link-danger text-xs w-auto p-0"
                      needs={{ shop: ["update"] }}
                      aria-label={`Remove the ${type.name} type`}
                      onClick={() => remove.mutate(type.id)}
                    >
                      Remove
                    </MenuItem>
                  </span>
                </div>

                {editing === type.id ? (
                  <TypeAttributes
                    type={type}
                    attributes={attributes}
                    onSave={(rows) =>
                      assign.mutate({ id: type.id, attributes: rows })
                    }
                    saving={assign.isPending}
                  />
                ) : null}
              </li>
            ))}
          </ul>
        )}

        <div className="grid gap-(--gap-toolbar) sm:grid-cols-3">
          <Field label="Name">
            <Input
              value={name}
              placeholder="Shirt"
              onChange={(e) => setName(e.target.value)}
            />
          </Field>
          <Field label="Sold as">
            <Select
              value={hasVariants ? "variants" : "single"}
              onChange={(e) => setHasVariants(e.target.value === "variants")}
            >
              <option value="variants">Several variants</option>
              <option value="single">One thing</option>
            </Select>
          </Field>
        </div>
        <Toolbar>
          <Button
            needs={{ shop: ["update"] }}
            onClick={() => create.mutate()}
            disabled={!name.trim() || create.isPending}
          >
            Add type
          </Button>
        </Toolbar>
      </Writable>
      {create.error ? <ErrorNote error={create.error} /> : null}
      {remove.error ? <ErrorNote error={remove.error} /> : null}
      {assign.error ? <ErrorNote error={assign.error} /> : null}
    </Card>
  );
}

function TypeAttributes({
  type,
  attributes,
  onSave,
  saving,
}: {
  type: ProductType;
  attributes: Attribute[];
  onSave: (rows: { attributeId: string; scope: string }[]) => void;
  saving: boolean;
}) {
  const [rows, setRows] = useState<Record<string, string>>(() =>
    Object.fromEntries(type.attributes.map((a) => [a.attributeId, a.scope])),
  );

  const set = (id: string, scope: string) =>
    setRows((current) => {
      const next = { ...current };
      if (scope === "none") delete next[id];
      else next[id] = scope;
      return next;
    });

  return (
    <div className="mt-(--gap-toolbar) flex flex-col gap-(--gap-tight) border-line border-l pl-(--gap-toolbar)">
      {attributes.map((attribute) => (
        <div
          key={attribute.id}
          className="flex items-center gap-(--gap-toolbar) text-sm"
        >
          <span className="w-40 truncate">{attribute.name}</span>
          <Select
            className="w-52"
            aria-label={`How ${attribute.name} is used`}
            value={rows[attribute.id] ?? "none"}
            onChange={(e) => set(attribute.id, e.target.value)}
          >
            <option value="none">Not on this type</option>
            <option value="product">A fact about the product</option>
            {LIST_TYPES.has(attribute.inputType) ? (
              <option value="variant">Builds the variants</option>
            ) : null}
          </Select>
        </div>
      ))}
      <Toolbar>
        <Button
          onClick={() =>
            onSave(
              Object.entries(rows).map(([attributeId, scope]) => ({
                attributeId,
                scope,
              })),
            )
          }
          disabled={saving}
        >
          Save attributes
        </Button>
      </Toolbar>
    </div>
  );
}

interface DetailVariant {
  id: string;
  name: string | null;
  sku: string | null;
  /** What a scanner reads off the packet. Not the SKU — see the schema. */
  barcode?: string | null;
  priceCents: number;
  /** What one costs the business. Null means nobody has said. */
  costCents?: number | null;
  /**
   * What may be sold here, from the per-location rows.
   *
   * Not `stockQty`, which nothing has written since stock moved into rows per
   * location on 2026-09-05: this cell read it anyway, so a variant created after
   * that migration showed nought. Null means nobody has counted, which is a
   * different answer from none.
   */
  stock: number | null;
  trackStock: boolean;
  /** Keep selling when the shelf is empty, because more is coming. */
  allowBackorder?: boolean;
  active: boolean;
  preorder?: boolean;
  preorderEndsAt?: string | null;
  preorderLimit?: number | null;
  preorderSold?: number;
  preorderNote?: string | null;
  /** What it costs in currencies other than the shop's own. */
  prices?: { currency: string; priceCents: number }[];
}

interface Picture {
  id: string;
  alt: string | null;
}

/** A category, a collection or a tax class — all three are a name and an id. */
interface Named {
  id: string;
  name: string;
}

interface DetailProduct {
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
  collectionIds?: string[];
  media?: Picture[];
  variants: DetailVariant[];
  /** What it says for its type's product attributes. */
  attributes?: {
    attributeId: string;
    attributeName: string;
    valueId: string | null;
    value: string;
  }[];
}

/**
 * One product, with what it is and what it sells as.
 *
 * The variants are on the product page, not behind it, because a shirt in
 * twelve combinations is one thing to look after and twelve rows to price.
 */
/** Everything about a product that is not one of its variants. */
interface Details {
  name: string;
  slug: string;
  description: string;
  status: string;
  categoryId: string;
  taxClassId: string;
  weightGrams: string;
  externalCheckoutUrl: string;
  seoTitle: string;
  seoDescription: string;
}

const detailsOf = (p: DetailProduct): Details => ({
  name: p.name,
  slug: p.slug,
  description: p.description ?? "",
  status: p.status,
  categoryId: p.categoryId ?? "",
  taxClassId: p.taxClassId ?? "",
  weightGrams: p.weightGrams == null ? "" : String(p.weightGrams),
  externalCheckoutUrl: p.externalCheckoutUrl ?? "",
  seoTitle: p.seoTitle ?? "",
  seoDescription: p.seoDescription ?? "",
});

/**
 * The pictures, which until now could only be put there through the API.
 *
 * Multipart rather than JSON, so `fetch` directly: the shared helper sets a
 * JSON content type, and a multipart body needs the browser to write the
 * boundary itself.
 */
function Pictures({
  productId,
  media,
  onDone,
}: {
  productId: string;
  media: Picture[];
  onDone: () => void;
}) {
  const [failed, setFailed] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const upload = async (file: File) => {
    setBusy(true);
    setFailed(null);
    const form = new FormData();
    form.append("image", file);
    const res = await fetch(`/api/shop/products/${productId}/media`, {
      method: "POST",
      body: form,
    });
    setBusy(false);
    if (!res.ok) {
      const body = (await res.json().catch(() => null)) as {
        error?: string;
      } | null;
      setFailed(body?.error ?? "that picture could not be used");
      return;
    }
    onDone();
  };

  const remove = useMutation({
    mutationFn: (id: string) =>
      api(`/api/shop/media/${id}`, { method: "DELETE" }),
    onSuccess: onDone,
  });

  /** Reordering is the whole list, so the first one is the one on the tile. */
  const reorder = useMutation({
    mutationFn: (ids: string[]) =>
      api(`/api/shop/products/${productId}/media/order`, {
        method: "PUT",
        body: JSON.stringify({ ids }),
      }),
    onSuccess: onDone,
  });

  const move = (id: string, by: number) => {
    const ids = media.map((m) => m.id);
    const at = ids.indexOf(id);
    const to = at + by;
    if (at < 0 || to < 0 || to >= ids.length) return;
    [ids[at], ids[to]] = [ids[to] as string, ids[at] as string];
    reorder.mutate(ids);
  };

  return (
    <Card className="flex flex-col gap-(--gap-stack)">
      <SectionHeading>Pictures</SectionHeading>
      <p className="text-sm" style={muted}>
        The first one is what a shopper sees in the list. Up to twelve; each is
        converted and resized on the way in, so a photograph straight off a
        phone is fine.
      </p>

      {media.length > 0 ? (
        <div className="flex flex-wrap gap-(--gap-toolbar)">
          {media.map((picture, i) => (
            <div key={picture.id} className="w-28">
              <img
                src={`/api/shop/media/${picture.id}`}
                alt={picture.alt ?? ""}
                className="h-28 w-28 rounded border border-line object-cover"
              />
              <div className="mt-(--gap-tight) flex items-center justify-between text-xs">
                <span style={muted}>
                  {i === 0 ? "On the tile" : `#${i + 1}`}
                </span>
                <span className="flex gap-(--gap-tight)">
                  <button
                    type="button"
                    aria-label="Move earlier"
                    disabled={i === 0}
                    className="disabled:opacity-30"
                    onClick={() => move(picture.id, -1)}
                  >
                    ←
                  </button>
                  <button
                    type="button"
                    aria-label="Move later"
                    disabled={i === media.length - 1}
                    className="disabled:opacity-30"
                    onClick={() => move(picture.id, 1)}
                  >
                    →
                  </button>
                  {/*
                    Asked, and it sits between two arrows — the press next to
                    "move it left" should not be the one that deletes the file
                    off the disk, which is what this does.
                  */}
                  <ConfirmButton
                    needs={{ shop: ["update"] }}
                    danger
                    label="Remove this picture"
                    title="Remove this picture?"
                    message="The file itself is deleted, not just its place on the product — putting it back means having the original to upload again."
                    confirmLabel="Remove it"
                    onConfirm={() => remove.mutate(picture.id)}
                  >
                    ×
                  </ConfirmButton>
                </span>
              </div>
            </div>
          ))}
        </div>
      ) : null}

      <input
        type="file"
        accept="image/*"
        disabled={busy || media.length >= 12}
        className="min-w-0 max-w-full text-sm"
        aria-label="Add a picture"
        onChange={(e) => {
          const file = e.target.files?.[0];
          // Cleared so choosing the same file twice still counts as a change.
          e.target.value = "";
          if (file) void upload(file);
        }}
      />
      {busy ? (
        <p className="text-sm" style={muted}>
          Uploading…
        </p>
      ) : null}
      {/* `--text-danger` is the red for *words*, and has no utility class of
          its own — `text-danger` would resolve to the fill colour instead. */}
      {failed ? (
        <div role="alert">
          <Warning>{failed}</Warning>
        </div>
      ) : null}
      {remove.error ? <ErrorNote error={remove.error} /> : null}
      {reorder.error ? <ErrorNote error={reorder.error} /> : null}
    </Card>
  );
}

/** Categories, collections and tax classes, for the selects below. */
function useOrganising() {
  const groups = useQuery({
    queryKey: ["shop", "categories"],
    queryFn: () =>
      api<{ categories: Named[]; collections: Named[] }>(
        "/api/shop/categories",
      ),
  });
  const tax = useQuery({
    queryKey: ["shop", "tax"],
    queryFn: () => api<{ classes: Named[] }>("/api/shop/tax"),
  });
  return { groups, tax };
}

/**
 * One product, with what it is and what it sells as.
 *
 * The variants are on the product page, not behind it, because a shirt in
 * twelve combinations is one thing to look after and twelve rows to price.
 *
 * Everything above the variants was added 2026-09-05. The database has always
 * held a description, pictures, a category, a tax class, a weight and the two
 * search fields; nothing on any screen could set them, which is the same as
 * not having them. Two of those are worse than blanks — a product in no
 * category cannot be browsed to, and one with no tax class quietly takes the
 * standard rate, which is a wrong number on an invoice rather than a missing
 * one.
 */
export function ProductDetail({
  product,
  onDone,
}: {
  product: DetailProduct;
  onDone: () => void;
}) {
  const qc = useQueryClient();
  const attributes = useAttributes();
  const types = useProductTypes();
  const { groups, tax } = useOrganising();
  const [draft, setDraft] = useState<Details>(detailsOf(product));
  const weightError = useId();
  /*
   * What it says for each of its type's product attributes, keyed by attribute.
   *
   * A list attribute holds a value id; a typed one holds text. One map either
   * way, because the route takes one shape and the difference is which control
   * drew it.
   */
  const [said, setSaid] = useState<Record<string, string>>(
    Object.fromEntries(
      (product.attributes ?? []).map((row) => [
        row.attributeId,
        row.valueId ?? row.value,
      ]),
    ),
  );
  const [collections, setCollections] = useState<string[]>(
    product.collectionIds ?? [],
  );
  const refresh = () => qc.invalidateQueries({ queryKey: ["shop/products"] });

  const type = (types.data?.productTypes ?? []).find(
    (t) => t.id === product.productTypeId,
  );
  const byId = (id: string) =>
    (attributes.data?.attributes ?? []).find((a) => a.id === id);

  const variantAttributes = (type?.attributes ?? [])
    .filter((a) => a.scope === "variant")
    .map((a) => byId(a.attributeId))
    .filter((a): a is Attribute => Boolean(a));

  /*
   * And the other half of the split, which had no screen at all.
   *
   * A variant attribute is what a thing comes in; a product attribute is a fact
   * about it — an author, a wattage, a material. The route stored those and
   * validated them from the day product types arrived, and nothing ever sent
   * one: the editor filtered the type's attributes to `variant` and dropped the
   * rest on the floor, while the new-product form promised that a kind of thing
   * "decides its attributes".
   */
  const productAttributes = (type?.attributes ?? [])
    .filter((a) => a.scope === "product")
    .sort((a, b) => a.position - b.position)
    .map((a) => ({ required: a.required, attribute: byId(a.attributeId) }))
    .filter((a): a is { required: boolean; attribute: Attribute } =>
      Boolean(a.attribute),
    );

  const setType = useMutation({
    mutationFn: (productTypeId: string | null) =>
      api(`/api/shop/products/${product.id}`, {
        method: "PATCH",
        body: JSON.stringify({ productTypeId }),
      }),
    onSuccess: refresh,
  });

  /**
   * Saved as one document rather than a field at a time.
   *
   * Somebody writing a description, a weight and a search title is doing one
   * job, and a screen that saves each box as it loses focus turns a typo into
   * something already published.
   */
  const save = useMutation({
    mutationFn: () =>
      api(`/api/shop/products/${product.id}`, {
        method: "PATCH",
        body: JSON.stringify({
          ...draft,
          categoryId: draft.categoryId || null,
          taxClassId: draft.taxClassId || null,
          externalCheckoutUrl: draft.externalCheckoutUrl || null,
          // Grams, as a number, or nothing at all — never the string "".
          weightGrams: grams(draft.weightGrams),
          /*
           * Sent as a whole list, like the collections are.
           *
           * The route deletes and rewrites, so a partial list would erase
           * whatever it left out — and sending only the boxes somebody touched
           * is how a product loses the attribute nobody edited this time.
           * Blanks are included and dropped server-side, which is what clears
           * one.
           */
          attributes: productAttributes.map(({ attribute }) => ({
            attributeId: attribute.id,
            ...(LIST_TYPES.has(attribute.inputType)
              ? { valueId: said[attribute.id] ?? null }
              : { value: said[attribute.id] ?? "" }),
          })),
        }),
      }),
    onSuccess: refresh,
  });

  const saveCollections = useMutation({
    mutationFn: (collectionIds: string[]) =>
      api(`/api/shop/products/${product.id}/collections`, {
        method: "PUT",
        body: JSON.stringify({ collectionIds }),
      }),
    onSuccess: refresh,
  });

  if (attributes.isLoading || types.isLoading) return <Loading />;

  /*
   * What a product said when this screen opened, so Save knows it has work.
   *
   * Keyed and compared the same way the draft is: an attribute somebody picked
   * is a change, and a Save button that stays greyed out while the screen looks
   * edited is the bug this comparison exists to avoid.
   */
  const saidWhenOpened = Object.fromEntries(
    (product.attributes ?? []).map((row) => [
      row.attributeId,
      row.valueId ?? row.value,
    ]),
  );
  const attributesChanged = productAttributes.some(
    ({ attribute }) =>
      (said[attribute.id] ?? "") !== (saidWhenOpened[attribute.id] ?? ""),
  );
  const dirty =
    JSON.stringify(draft) !== JSON.stringify(detailsOf(product)) ||
    attributesChanged;
  // Whole grams, read as figures: "1e3" and "0x10" passed for numbers here.
  const weightWrong =
    money.problem(draft.weightGrams, "quantity", 0) !== undefined ||
    (grams(draft.weightGrams) ?? 0) < 0;

  return (
    <Page>
      <Card className="flex flex-col gap-(--gap-stack)">
        {/* The screen's own title line: the product, what it is called on the
            storefront, and the way back — `trailing` rather than a hand-built
            `justify-between` row. */}
        <SectionHeading
          hint={`/${product.slug} · ${product.status}`}
          trailing={
            <button type="button" className="link text-sm" onClick={onDone}>
              Back to products
            </button>
          }
        >
          {product.name}
        </SectionHeading>

        <div className="flex flex-col gap-(--gap-toolbar)">
          <div className="grid gap-(--gap-toolbar) sm:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
            <Field label="Name">
              <Input
                value={draft.name}
                onChange={(e) => setDraft({ ...draft, name: e.target.value })}
              />
            </Field>
            <Field
              label="Status"
              hint="A draft is invisible to the storefront."
            >
              <Select
                value={draft.status}
                onChange={(e) => setDraft({ ...draft, status: e.target.value })}
              >
                <option value="draft">Draft</option>
                <option value="published">Published</option>
              </Select>
            </Field>
          </div>

          <Field
            label="Description"
            hint="What a shopper reads on the product page."
          >
            <textarea
              className="w-full rounded border border-line px-2 py-1.5 text-sm"
              rows={5}
              value={draft.description}
              onChange={(e) =>
                setDraft({ ...draft, description: e.target.value })
              }
            />
          </Field>

          <Field
            label="Web address"
            hint="The end of the product's own link. Changing it breaks any link already shared."
          >
            <Input
              value={draft.slug}
              onChange={(e) => setDraft({ ...draft, slug: e.target.value })}
            />
          </Field>
        </div>
      </Card>

      <Pictures
        productId={product.id}
        media={product.media ?? []}
        onDone={refresh}
      />

      <Card className="flex flex-col gap-(--gap-stack)">
        <SectionHeading>Where it belongs</SectionHeading>
        <div className="grid gap-(--gap-toolbar) sm:grid-cols-2">
          <Field
            label="Kind of thing"
            hint="Decides what is known about it, and what it varies by."
          >
            <Select
              needs={{ shop: ["update"] }}
              value={product.productTypeId ?? ""}
              onChange={(e) => setType.mutate(e.target.value || null)}
            >
              <option value="">Not set</option>
              {(types.data?.productTypes ?? []).map((t) => (
                <option key={t.id} value={t.id}>
                  {t.name}
                </option>
              ))}
            </Select>
          </Field>

          <Field
            label="Category"
            hint="One each. A product in none cannot be browsed to."
          >
            <Select
              value={draft.categoryId}
              onChange={(e) =>
                setDraft({ ...draft, categoryId: e.target.value })
              }
            >
              <option value="">Not set</option>
              {(groups.data?.categories ?? []).map((cat) => (
                <option key={cat.id} value={cat.id}>
                  {cat.name}
                </option>
              ))}
            </Select>
          </Field>
        </div>

        {(groups.data?.collections ?? []).length > 0 ? (
          <Field
            label="Collections"
            hint="As many as you like — a summer range, a sale, a shelf on the front page."
          >
            <div className="flex flex-wrap gap-(--gap-toolbar)">
              {(groups.data?.collections ?? []).map((c) => (
                <label
                  key={c.id}
                  className="flex items-center gap-(--gap-tight) text-sm"
                >
                  <input
                    type="checkbox"
                    checked={collections.includes(c.id)}
                    onChange={() => {
                      const next = collections.includes(c.id)
                        ? collections.filter((id) => id !== c.id)
                        : [...collections, c.id];
                      setCollections(next);
                      saveCollections.mutate(next);
                    }}
                  />
                  {c.name}
                </label>
              ))}
            </div>
          </Field>
        ) : null}
        {setType.error ? <ErrorNote error={setType.error} /> : null}
        {saveCollections.error ? (
          <ErrorNote error={saveCollections.error} />
        ) : null}
      </Card>

      <Card className="flex flex-col gap-(--gap-stack)">
        <SectionHeading>Postage and tax</SectionHeading>
        <div className="grid gap-(--gap-toolbar) sm:grid-cols-2">
          <Field
            label="Weight in grams"
            hint="Only needed where a delivery rate is priced by weight."
          >
            <Input
              figure="quantity"
              figureDecimals={0}
              aria-invalid={weightWrong || undefined}
              aria-describedby={weightWrong ? weightError : undefined}
              value={draft.weightGrams}
              onChange={(e) =>
                setDraft({ ...draft, weightGrams: e.target.value })
              }
            />
          </Field>
          <Field
            label="Tax class"
            hint="Left unset, it is taxed at the standard rate wherever it sells."
          >
            <Select
              value={draft.taxClassId}
              onChange={(e) =>
                setDraft({ ...draft, taxClassId: e.target.value })
              }
            >
              <option value="">Standard</option>
              {(tax.data?.classes ?? []).map((cls) => (
                <option key={cls.id} value={cls.id}>
                  {cls.name}
                </option>
              ))}
            </Select>
          </Field>
        </div>
      </Card>

      <Card className="flex flex-col gap-(--gap-stack)">
        <SectionHeading>Found and shared</SectionHeading>
        <div className="flex flex-col gap-(--gap-toolbar)">
          <Field
            label="Search title"
            hint="What a search engine shows. The product's name is used when this is empty."
          >
            <Input
              value={draft.seoTitle}
              onChange={(e) => setDraft({ ...draft, seoTitle: e.target.value })}
            />
          </Field>
          <Field label="Search description">
            <textarea
              className="w-full rounded border border-line px-2 py-1.5 text-sm"
              rows={2}
              value={draft.seoDescription}
              onChange={(e) =>
                setDraft({ ...draft, seoDescription: e.target.value })
              }
            />
          </Field>
          <Field
            label="Bought somewhere else"
            hint="A link to where this is actually sold. Set it and the cart refuses the product — a thing bought elsewhere must not also be buyable here."
          >
            <Input
              placeholder="https://"
              value={draft.externalCheckoutUrl}
              onChange={(e) =>
                setDraft({ ...draft, externalCheckoutUrl: e.target.value })
              }
            />
          </Field>
        </div>
      </Card>

      {/*
        The facts about the thing, as its kind defines them.

        Separate from the variants on purpose: an author is a fact about the
        book, a size is a different thing on the shelf. Only shown where the
        type has any, because an empty panel headed "Details" tells a shopkeeper
        they have missed something.
      */}
      {productAttributes.length > 0 ? (
        <Card className="flex flex-col gap-(--gap-stack) p-(--pad-panel)">
          <SectionHeading>What it is</SectionHeading>
          <p className="text-sm" style={muted}>
            Set once for {type?.name ?? "this kind of thing"}, filled in per
            product. These show on the product's own page.
          </p>
          <div className="grid gap-(--gap-toolbar) sm:grid-cols-2">
            {productAttributes.map(({ attribute, required }) => (
              <Field
                key={attribute.id}
                label={attribute.name}
                hint={required ? "Expected" : undefined}
              >
                {LIST_TYPES.has(attribute.inputType) ? (
                  <Select
                    value={said[attribute.id] ?? ""}
                    onChange={(e) =>
                      setSaid({ ...said, [attribute.id]: e.target.value })
                    }
                  >
                    <option value="">Not said</option>
                    {attribute.values.map((value) => (
                      <option key={value.id} value={value.id}>
                        {value.name}
                      </option>
                    ))}
                  </Select>
                ) : (
                  <Input
                    value={said[attribute.id] ?? ""}
                    onChange={(e) =>
                      setSaid({ ...said, [attribute.id]: e.target.value })
                    }
                  />
                )}
              </Field>
            ))}
          </div>
        </Card>
      ) : null}

      <Toolbar className="justify-end">
        {weightWrong ? (
          <div id={weightError} role="alert">
            <Warning>A weight is a number of grams.</Warning>
          </div>
        ) : null}
        {save.error ? <ErrorNote error={save.error} /> : null}
        <Button
          needs={{ shop: ["update"] }}
          onClick={() => save.mutate()}
          disabled={!dirty || weightWrong || save.isPending}
        >
          {save.isPending ? "Saving…" : "Save"}
        </Button>
      </Toolbar>

      {variantAttributes.length > 0 ? (
        <VariantBuilder
          productId={product.id}
          attributes={variantAttributes}
          onDone={refresh}
        />
      ) : null}

      <Variants variants={product.variants} onDone={refresh} />
    </Page>
  );
}

/** Ticking three colours and four sizes, and getting twelve things to sell. */
function VariantBuilder({
  productId,
  attributes,
  onDone,
}: {
  productId: string;
  attributes: Attribute[];
  onDone: () => void;
}) {
  const [picked, setPicked] = useState<Record<string, string[]>>({});
  const [price, setPrice] = useState("");

  const toggle = (attributeId: string, valueId: string) =>
    setPicked((current) => {
      const chosen = current[attributeId] ?? [];
      return {
        ...current,
        [attributeId]: chosen.includes(valueId)
          ? chosen.filter((v) => v !== valueId)
          : [...chosen, valueId],
      };
    });

  const rows = Object.entries(picked)
    .map(([attributeId, valueIds]) => ({ attributeId, valueIds }))
    .filter((row) => row.valueIds.length > 0);

  const total = rows.reduce(
    (n, row) => n * row.valueIds.length,
    rows.length ? 1 : 0,
  );

  const build = useMutation({
    mutationFn: () =>
      api(`/api/shop/products/${productId}/generate-variants`, {
        method: "POST",
        body: JSON.stringify({
          attributes: rows,
          priceCents: price.trim() ? money.toCents(price) : undefined,
        }),
      }),
    onSuccess: onDone,
  });

  return (
    <Card className="flex flex-col gap-(--gap-stack)">
      <SectionHeading>Build the variants</SectionHeading>
      <p className="text-sm" style={muted}>
        Tick what this product comes in. Anything already priced keeps its
        price, its stock and its SKU.
      </p>

      <div className="flex flex-col gap-(--gap-toolbar)">
        {attributes.map((attribute) => (
          <div key={attribute.id}>
            <p className="text-xs" style={muted}>
              {attribute.name}
            </p>
            <div className="mt-(--gap-tight) flex flex-wrap gap-(--gap-toolbar)">
              {attribute.values.map((value) => {
                const on = (picked[attribute.id] ?? []).includes(value.id);
                return (
                  <label
                    key={value.id}
                    className="flex items-center gap-(--gap-tight) rounded border px-2 py-1 text-sm"
                    /* The ticked border is the brand, which is not a line
                       colour — so this one stays a style rather than a
                       `border-line` class. */
                    style={{
                      borderColor: on
                        ? "var(--color-brand-500)"
                        : "var(--border)",
                    }}
                  >
                    <input
                      type="checkbox"
                      checked={on}
                      onChange={() => toggle(attribute.id, value.id)}
                    />
                    {value.swatch ? (
                      <span
                        aria-hidden
                        className="inline-block h-3 w-3 rounded-full"
                        style={{ background: value.swatch }}
                      />
                    ) : null}
                    {value.name}
                  </label>
                );
              })}
            </div>
          </div>
        ))}
      </div>

      <div className="grid gap-(--gap-toolbar) sm:grid-cols-2">
        <Field label="Price for new ones" hint="Existing variants keep theirs.">
          <Input
            figure="price"
            value={price}
            placeholder="24.00"
            onChange={(e) => setPrice(e.target.value)}
          />
        </Field>
      </div>

      <Toolbar>
        <Button
          needs={{ shop: ["update"] }}
          onClick={() => build.mutate()}
          disabled={
            total === 0 ||
            build.isPending ||
            money.problem(price, "price") !== undefined
          }
        >
          {build.isPending ? "Building…" : "Build variants"}
        </Button>
        <span className="text-sm" style={muted}>
          {total === 0
            ? "Nothing ticked yet."
            : `${total} thing${total === 1 ? "" : "s"} to sell`}
        </span>
      </Toolbar>
      {build.error ? <ErrorNote error={build.error} /> : null}
    </Card>
  );
}

/**
 * What it costs somewhere else.
 *
 * Set rather than converted: a shop selling into the US and the EU picks the
 * euro price, it does not want yesterday's exchange rate baked into a price
 * list. The storefront has honoured these since the module shipped and nothing
 * could write one, so a shop with two markets could only ever name one price.
 */
function OtherCurrencies({
  variant,
  onDone,
}: {
  variant: DetailVariant;
  onDone: () => void;
}) {
  const shopMoney = useShopMoney();
  const [currency, setCurrency] = useState("");
  const [price, setPrice] = useState("");
  /**
   * The "was £X" a shop strikes through, which the route has always accepted
   * and no screen ever set — so no shop running this could show a sale.
   *
   * Optional, and it should stay that way. A shop with no sale on has nothing
   * to put here, and a required field would invite somebody to invent a higher
   * former price, which is the thing consumer law is actually about.
   */
  const [wasPrice, setWasPrice] = useState("");

  const save = useMutation({
    mutationFn: (input: {
      currency: string;
      priceCents: number | null;
      compareAtCents?: number | null;
    }) =>
      api(`/api/shop/variants/${variant.id}/prices`, {
        method: "PUT",
        body: JSON.stringify(input),
      }),
    onSuccess: () => {
      setCurrency("");
      setPrice("");
      // Or the next currency is sent with this one's struck-through price.
      setWasPrice("");
      onDone();
    },
  });

  return (
    <div className="flex flex-col gap-(--gap-stack)">
      <SectionHeading level={3}>
        {variant.name ?? "The only one"} in other currencies
      </SectionHeading>
      {(variant.prices ?? []).length === 0 ? (
        <p className="text-sm" style={muted}>
          None, so it is sold at {shopMoney(variant.priceCents)} everywhere.
        </p>
      ) : (
        <ul className="flex flex-col gap-(--gap-tight) text-sm">
          {(variant.prices ?? []).map((row) => (
            <li
              key={row.currency}
              className="flex items-center gap-(--gap-toolbar)"
            >
              <span className="font-medium">{row.currency}</span>
              <span>{(row.priceCents / 100).toFixed(2)}</span>
              <MenuItem
                className="link-danger inline-block w-auto p-0 text-xs"
                needs={{ shop: ["update"] }}
                aria-label={`Remove the ${row.currency} price`}
                onClick={() =>
                  // Null removes it, and the variant's own price applies again.
                  save.mutate({ currency: row.currency, priceCents: null })
                }
              >
                Remove
              </MenuItem>
            </li>
          ))}
        </ul>
      )}

      <Toolbar>
        <Field label="Currency">
          <Input
            value={currency}
            placeholder="EUR"
            maxLength={3}
            onChange={(e) => setCurrency(e.target.value)}
          />
        </Field>
        <Field label="Price">
          <Input
            figure="price"
            value={price}
            onChange={(e) => setPrice(e.target.value)}
          />
        </Field>
        <Field
          label="Was"
          hint="Shown struck through. Leave empty if it is not on sale."
        >
          <Input
            figure="price"
            value={wasPrice}
            onChange={(e) => setWasPrice(e.target.value)}
          />
        </Field>
        <Button
          needs={{ shop: ["update"] }}
          onClick={() =>
            save.mutate({
              currency: currency.trim().toUpperCase(),
              priceCents: money.toCents(price || "0"),
              // Cleared when emptied, rather than left behind: a shop that ends
              // a sale must stop advertising a discount against a price nobody
              // is charging.
              compareAtCents: wasPrice.trim() ? money.toCents(wasPrice) : null,
            })
          }
          disabled={
            currency.trim().length !== 3 ||
            !price.trim() ||
            (money.problem(price, "price") ??
              money.problem(wasPrice, "price")) !== undefined ||
            save.isPending
          }
        >
          {save.isPending ? "Saving…" : "Set"}
        </Button>
      </Toolbar>
      {save.error ? <ErrorNote error={save.error} /> : null}
    </div>
  );
}

/** Whole grams typed into a box, or nothing for an empty or unreadable one. */
function grams(typed: string): number | null {
  const got = money.read(typed, "quantity", 0);
  return typed.trim() && "value" in got ? got.value : null;
}

/**
 * What one of a variant costs, saved as the box is left.
 *
 * It holds what is typed so it can say why a figure cannot be read: leaving
 * the box with "8,5o" in it saves nothing and says so, where it used to save
 * a cost of nothing at all.
 */
function CostBox({
  variant,
  onSave,
}: {
  variant: DetailVariant;
  onSave: (costCents: number | null) => void;
}) {
  const [typed, setTyped] = useState(
    variant.costCents == null ? "" : (variant.costCents / 100).toFixed(2),
  );
  return (
    <Input
      className="w-24 text-xs"
      figure="price"
      aria-label={`Cost of ${variant.name ?? "this product"}`}
      value={typed}
      placeholder="Not set"
      needs={{ shop: ["update"] }}
      onChange={(event) => setTyped(event.target.value)}
      onKeyDown={(event) => {
        if (event.key === "Enter") event.currentTarget.blur();
      }}
      onBlur={(event) => {
        // The box itself, not the state: a scanner or an autofill can leave
        // a value no change event announced.
        const left = event.currentTarget.value;
        setTyped(left);
        if (money.problem(left, "price") !== undefined) return;
        const costCents = left.trim() ? money.toCents(left) : null;
        if (costCents === (variant.costCents ?? null)) return;
        onSave(costCents);
      }}
    />
  );
}

/** The rows somebody actually prices, and the presale controls on each. */
function Variants({
  variants,
  onDone,
}: {
  variants: DetailVariant[];
  onDone: () => void;
}) {
  const shopMoney = useShopMoney();
  const [presale, setPresale] = useState<string | null>(null);
  const [recipeFor, setRecipeFor] = useState<string | null>(null);
  const [pricing, setPricing] = useState<string | null>(null);

  /**
   * The variant each open panel is actually about, or nothing.
   *
   * An id survives a variant being deleted; the variant does not. Looking it
   * up here, once, means the panels below take a variant rather than an id
   * and a cast — and an id with nothing behind it closes its panel instead of
   * opening one onto `undefined`.
   */
  const openPricing = variants.find((v) => v.id === pricing);
  const openPresale = variants.find((v) => v.id === presale);
  const openRecipe = variants.find((v) => v.id === recipeFor);

  const save = useMutation({
    mutationFn: (args: { id: string; body: Record<string, unknown> }) =>
      api(`/api/shop/variants/${args.id}`, {
        method: "PATCH",
        body: JSON.stringify(args.body),
      }),
    onSuccess: onDone,
  });

  /**
   * Removing a combination that should never have existed.
   *
   * Retiring is the right answer for anything that has sold — the note under
   * this table says so, and the server now refuses to delete one that has been
   * ordered, because an order line keeps the price and the name but a refund
   * still looks the variant up to put the stock back. What was missing was the
   * answer for a combination generated by mistake and never bought, which had
   * to stay on the screen for ever.
   */
  const remove = useMutation({
    mutationFn: (id: string) =>
      api(`/api/shop/variants/${id}`, { method: "DELETE" }),
    onSuccess: onDone,
  });

  const live = variants.filter((v) => v.active);
  const retired = variants.filter((v) => !v.active);

  if (variants.length === 0) {
    return (
      <Empty title="Nothing to sell yet">
        Build the variants above, or give this product a price.
      </Empty>
    );
  }

  return (
    <Card className="p-0">
      <Table
        headers={[
          "Variant",
          "SKU",
          "Barcode",
          "Price",
          "Cost",
          "Stock",
          "Presale",
          "",
        ]}
      >
        {live.map((variant) => (
          <Row key={variant.id}>
            <td className="py-2 font-medium">
              {variant.name ?? "The only one"}
            </td>
            <td style={muted}>{variant.sku ?? "—"}</td>
            {/*
              Typed, or scanned straight in.

              A field rather than a panel, because labelling a product is one
              movement: hold the scanner at the packet, press the trigger, and
              the code is in. A scanner is a keyboard that types fast and
              presses Enter, so Enter saves as well as blur — asking somebody
              to then find a button with their other hand is the whole cost of
              doing this well or badly.

              Not the SKU beside it. A SKU is the shop's own name for a thing;
              a barcode is the manufacturer's, the same in every shop in the
              country. A product usually has both and they are rarely equal.
            */}
            <td>
              <Input
                className="w-32 text-xs"
                aria-label={`Barcode of ${variant.name ?? "this product"}`}
                defaultValue={variant.barcode ?? ""}
                placeholder="Scan it"
                needs={{ shop: ["update"] }}
                onKeyDown={(event) => {
                  if (event.key === "Enter") event.currentTarget.blur();
                }}
                onBlur={(event) => {
                  const code = event.target.value.trim();
                  if (code === (variant.barcode ?? "")) return;
                  save.mutate({ id: variant.id, body: { barcode: code } });
                }}
              />
            </td>
            <td>{shopMoney(variant.priceCents)}</td>
            {/*
              What one costs the business, which is what a sale's cost of
              goods and the stock on the shelf are valued at. Nothing on any
              screen could set it, so every shop sold at a margin of a hundred
              per cent and valued its stock at nothing. Saved the way the
              barcode is, and the stock already counted is valued the moment
              a cost arrives.
            */}
            <td>
              <CostBox
                variant={variant}
                onSave={(costCents) =>
                  save.mutate({ id: variant.id, body: { costCents } })
                }
              />
            </td>
            <td style={muted}>
              {variant.preorder
                ? `${variant.preorderSold ?? 0} promised`
                : variant.trackStock
                  ? (variant.stock ?? "—")
                  : "—"}
              {variant.allowBackorder && !variant.preorder ? (
                <span className="ml-2 text-xs">on backorder</span>
              ) : null}
            </td>
            <td style={muted}>
              {variant.preorder ? (variant.preorderNote ?? "On presale") : "—"}
            </td>
            <td className="text-right">
              <div className="flex items-center justify-end gap-(--gap-toolbar)">
                <button
                  type="button"
                  className="link-muted text-xs"
                  aria-expanded={pricing === variant.id}
                  onClick={() =>
                    setPricing(pricing === variant.id ? null : variant.id)
                  }
                >
                  {pricing === variant.id
                    ? "Close"
                    : variant.prices && variant.prices.length > 0
                      ? `Prices (${variant.prices.length})`
                      : "Prices"}
                </button>
                <button
                  type="button"
                  className="link-muted text-xs"
                  aria-expanded={presale === variant.id}
                  onClick={() =>
                    setPresale(presale === variant.id ? null : variant.id)
                  }
                >
                  {presale === variant.id ? "Close" : "Availability"}
                </button>
                {/*
                  What this is made of, for the things that are made.

                  Behind a toggle rather than on the row, because most variants
                  are not assembled — a mug is a mug — and a column of empty
                  recipes on every catalogue would be a column nobody reads.
                */}
                <button
                  type="button"
                  className="link-muted text-xs"
                  aria-expanded={recipeFor === variant.id}
                  onClick={() =>
                    setRecipeFor(recipeFor === variant.id ? null : variant.id)
                  }
                >
                  {recipeFor === variant.id ? "Close" : "Made of"}
                </button>
                {/*
                  Refused where it must be: "this has been ordered — retire it
                  instead so past orders and their refunds still work", and a
                  product's last variant cannot go at all. Those two refusals
                  are why this is not asked as well: what is left to delete has
                  never been sold and is not the only way to buy the thing.
                */}
                <MenuItem
                  className="link-danger text-xs w-auto p-0"
                  needs={{ shop: ["update"] }}
                  disabled={remove.isPending}
                  onClick={() => remove.mutate(variant.id)}
                >
                  Delete
                </MenuItem>
              </div>
            </td>
          </Row>
        ))}
      </Table>

      {/*
       * The panel is open on a variant that may no longer exist.
       *
       * Both of these held an id and looked it up with `find`, then cast the
       * result — so when the variant was deleted while its panel was open, or
       * the list came back without it after a refetch, `find` returned
       * `undefined`, the cast said otherwise, and the panel read `.prices`
       * off nothing. A blank screen and a console error, from a delete that
       * worked.
       *
       * Resolved once and checked, rather than cast: an id with no variant
       * behind it draws nothing, which is what an open panel for a deleted
       * record should do.
       */}
      {openPricing ? (
        <div className="border-line border-t p-(--pad-panel)">
          <OtherCurrencies variant={openPricing} onDone={onDone} />
        </div>
      ) : null}

      {openPresale ? (
        <div className="border-line border-t p-(--pad-panel)">
          <Presale
            variant={openPresale}
            onSave={(body) => save.mutate({ id: openPresale.id, body })}
            saving={save.isPending}
          />
        </div>
      ) : null}

      {openRecipe ? (
        <div className="border-line border-t p-(--pad-panel)">
          <Recipe variant={openRecipe} />
        </div>
      ) : null}

      {retired.length > 0 ? (
        <p
          className="border-line border-t p-(--pad-panel) text-xs"
          style={muted}
        >
          {retired.length} retired combination
          {retired.length === 1 ? "" : "s"} kept so past orders still read
          correctly.
        </p>
      ) : null}
      {save.error ? <ErrorNote error={save.error} /> : null}
      {/* "retire it instead" is the half worth reading. */}
      {remove.error ? <ErrorNote error={remove.error} /> : null}
    </Card>
  );
}

/**
 * What a made thing is made of.
 *
 * A latte is not on a shelf; milk, beans and a cup are. This is where somebody
 * says so, and the whole list is saved at once because that is how a recipe is
 * edited — change the milk from 200 to 180 and add a cup, in one go.
 *
 * **Quantities are whole units of the component**, and the component is stocked
 * in whatever unit it is consumed in. A café using 200ml per latte stocks milk
 * in millilitres. Said on the screen rather than only in the schema, because it
 * is the one thing somebody has to decide before typing a number — and finding
 * out afterwards means recounting a store room.
 */
function Recipe({ variant }: { variant: DetailVariant }) {
  const client = useQueryClient();
  const [adding, setAdding] = useState("");
  const [howMany, setHowMany] = useState("1");

  const recipe = useQuery({
    queryKey: ["shop", "recipe", variant.id],
    queryFn: () =>
      api<{
        recipe: {
          componentVariantId: string;
          quantity: number;
          name: string;
        }[];
      }>(`/api/shop/variants/${variant.id}/recipe`),
  });

  /*
   * Everything this business sells, as the list to choose from.
   *
   * A component is a variant like any other — bought, counted, costed, and
   * sellable over the counter if somebody wants a bag of beans. A separate
   * ingredient list would be a second catalogue to keep in step.
   */
  const choices = useQuery({
    queryKey: ["shop", "variants", "all"],
    queryFn: () =>
      everyProduct((path) =>
        api<{
          products: {
            name: string;
            variants: { id: string; name: string | null }[];
          }[];
        }>(path),
      ),
  });

  const put = useMutation({
    mutationFn: (lines: { componentVariantId: string; quantity: number }[]) =>
      api(`/api/shop/variants/${variant.id}/recipe`, {
        method: "PUT",
        body: JSON.stringify({ recipe: lines }),
      }),
    onSuccess: () => {
      setAdding("");
      setHowMany("1");
      client.invalidateQueries({ queryKey: ["shop", "recipe", variant.id] });
    },
  });

  const lines = recipe.data?.recipe ?? [];
  const asLines = () =>
    lines.map((line) => ({
      componentVariantId: line.componentVariantId,
      quantity: line.quantity,
    }));

  const sellable = (choices.data?.products ?? []).flatMap((product) =>
    product.variants
      // Not itself, and not one already in it: adding that again is
      // refused, since a second line for one component is a changed amount.
      .filter(
        (one) =>
          one.id !== variant.id &&
          !lines.some((line) => line.componentVariantId === one.id),
      )
      .map((one) => ({
        id: one.id,
        label: one.name ? `${product.name} — ${one.name}` : product.name,
      })),
  );

  return (
    <div className="flex flex-col gap-(--gap-stack)">
      <SectionHeading level={3}>
        {variant.name ?? "The only one"} is made of
      </SectionHeading>
      <p className="text-sm" style={muted}>
        Selling one takes these off the shelf instead of taking one of itself.
        Count in the unit you keep the component in — 200 of milk means 200 of
        whatever milk is stocked as, so stock it in millilitres if that is how
        you use it.
      </p>

      {recipe.error ? <ErrorNote error={recipe.error} /> : null}
      {lines.length === 0 ? (
        <p className="text-sm" style={muted}>
          Nothing yet — this is sold as itself.
        </p>
      ) : (
        <Table headers={["Component", "How many", ""]}>
          {lines.map((line) => (
            <Row key={line.componentVariantId}>
              <td className="py-2">{line.name}</td>
              <td>
                <Input
                  className="w-24"
                  inputMode="numeric"
                  aria-label={`How many ${line.name}`}
                  defaultValue={String(line.quantity)}
                  needs={{ shop: ["update"] }}
                  onBlur={(event) => {
                    // As typed, not truncated: a half or a negative is
                    // refused by name rather than quietly becoming another
                    // amount, or none.
                    const quantity = Number(event.target.value);
                    if (!quantity || quantity === line.quantity) return;
                    put.mutate(
                      asLines().map((one) =>
                        one.componentVariantId === line.componentVariantId
                          ? { ...one, quantity }
                          : one,
                      ),
                    );
                  }}
                />
              </td>
              <td className="text-right">
                <MenuItem
                  className="link-danger text-xs w-auto p-0"
                  needs={{ shop: ["update"] }}
                  disabled={put.isPending}
                  onClick={() =>
                    put.mutate(
                      asLines().filter(
                        (one) =>
                          one.componentVariantId !== line.componentVariantId,
                      ),
                    )
                  }
                  aria-label={`Remove ${line.name} from this bundle`}
                >
                  Remove
                </MenuItem>
              </td>
            </Row>
          ))}
        </Table>
      )}

      <Field label="Add a component">
        <Select
          value={adding}
          needs={{ shop: ["update"] }}
          onChange={(event) => setAdding(event.target.value)}
        >
          <option value="">Choose one…</option>
          {sellable.map((one) => (
            <option key={one.id} value={one.id}>
              {one.label}
            </option>
          ))}
        </Select>
      </Field>
      <Field label="How many of it" hint="Whole units of the component.">
        <Input
          inputMode="numeric"
          value={howMany}
          needs={{ shop: ["update"] }}
          onChange={(event) => setHowMany(event.target.value)}
        />
      </Field>
      <Button
        variant="secondary"
        needs={{ shop: ["update"] }}
        disabled={!adding || !Number(howMany) || put.isPending}
        onClick={() =>
          put.mutate([
            ...asLines(),
            {
              componentVariantId: adding,
              quantity: Number(howMany),
            },
          ])
        }
      >
        Add
      </Button>
      {/* "that would make a recipe that contains itself" is the one worth
          reading, and it arrives here. */}
      {put.error ? <ErrorNote error={put.error} /> : null}
    </div>
  );
}

function Presale({
  variant,
  onSave,
  saving,
}: {
  variant: DetailVariant;
  onSave: (body: Record<string, unknown>) => void;
  saving: boolean;
}) {
  const [on, setOn] = useState(Boolean(variant.preorder));
  const [ends, setEnds] = useState(
    variant.preorderEndsAt ? variant.preorderEndsAt.slice(0, 10) : "",
  );
  const [limit, setLimit] = useState(
    variant.preorderLimit === null || variant.preorderLimit === undefined
      ? ""
      : String(variant.preorderLimit),
  );
  const [note, setNote] = useState(variant.preorderNote ?? "");
  const [backorder, setBackorder] = useState(Boolean(variant.allowBackorder));

  return (
    <div className="flex flex-col gap-(--gap-stack)">
      <SectionHeading level={3}>
        Selling what you have not got — {variant.name ?? "the only one"}
      </SectionHeading>
      <p className="text-sm" style={muted}>
        Two different answers. A <strong>presale</strong> is for something that
        does not exist yet: the shop counts what has been promised and stops at
        the number you can make, and the buyer sees the date rather than the
        count. A <strong>backorder</strong> is for something you normally stock
        and have run out of — the order is taken, the count goes below zero so
        the shortfall is visible, and you make it up.
      </p>

      <div className="grid gap-(--gap-toolbar) sm:grid-cols-4">
        <Field label="On presale">
          <Select
            value={on ? "yes" : "no"}
            onChange={(e) => setOn(e.target.value === "yes")}
          >
            <option value="no">No</option>
            <option value="yes">Yes</option>
          </Select>
        </Field>
        <Field label="Until" hint="After this it sells from stock.">
          <Input
            type="date"
            value={ends}
            onChange={(e) => setEnds(e.target.value)}
          />
        </Field>
        <Field label="How many" hint="Blank is as many as are asked for.">
          <Input
            type="number"
            value={limit}
            onChange={(e) => setLimit(e.target.value)}
          />
        </Field>
        <Field label="What the buyer is told">
          <Input
            value={note}
            placeholder="Ships from 14 March"
            onChange={(e) => setNote(e.target.value)}
          />
        </Field>
      </div>

      <div className="grid gap-(--gap-toolbar) sm:grid-cols-2">
        <Field
          label="Sell it when there is none left"
          hint={
            variant.trackStock
              ? "The count goes below zero rather than the order being refused, so the shortfall shows."
              : "This one is not stock-tracked, so it already sells whatever the shelf says."
          }
        >
          <Select
            value={backorder ? "yes" : "no"}
            disabled={!variant.trackStock}
            onChange={(e) => setBackorder(e.target.value === "yes")}
          >
            <option value="no">No — refuse the order</option>
            <option value="yes">Yes — take it on backorder</option>
          </Select>
        </Field>
      </div>

      <Toolbar>
        <Button
          disabled={saving}
          onClick={() =>
            onSave({
              preorder: on,
              preorderEndsAt: ends ? new Date(ends).toISOString() : null,
              preorderLimit: limit === "" ? null : Number(limit),
              preorderNote: note,
              allowBackorder: backorder,
            })
          }
        >
          {saving ? "Saving…" : "Save"}
        </Button>
        {variant.preorder ? (
          <span className="text-sm" style={muted}>
            {variant.preorderSold ?? 0} promised so far
          </span>
        ) : null}
      </Toolbar>
    </div>
  );
}
