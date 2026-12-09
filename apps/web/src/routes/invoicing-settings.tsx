import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type ReactNode, useState } from "react";
import { api, may } from "../lib/api";
import { Icon } from "../lib/icons";
import { type Figure, problem, read, shown } from "../lib/money";
import {
  Button,
  Card,
  ConfirmButton,
  ErrorNote,
  Field,
  formatDate,
  formatMoney,
  Input,
  Loading,
  MenuItem,
  muted,
  Page,
  REFUSED,
  Row,
  SecretInput,
  SectionHeading,
  Select,
  Table,
  Textarea,
  Toolbar,
  Warning,
  Writable,
} from "../lib/ui";

/**
 * A box as the whole number it is stored as. Zero only while it cannot be
 * read, and the button beside it is shut for as long: these read a float
 * with the commas taken out, so a rate of "9,975" was 9975 percent.
 */
function figure(typed: string, as: Figure): number {
  const got = read(typed, as);
  return "value" in got ? got.value : 0;
}

/**
 * The two lists a business fills in once and then picks from.
 *
 * **Tax rates**, named. A rate typed into a line is a rate somebody will
 * mistype, and a tax summary built from mistyped rates is not a summary of
 * anything. Naming them is also what gives the EN 16931 category somewhere to
 * live, which is what an e-invoice will need to state.
 *
 * **What you sell**, so a line is picked rather than retyped. Not the Shop's
 * products: that is a module for selling to the public, with variants and
 * stock. This is a list of things to put on an invoice.
 *
 * Neither is ever deleted, only retired — documents copy the rate they were
 * issued at, so removing a row would not change any document but would break
 * the tax summary that groups by it.
 */

interface TaxDefinition {
  id: string;
  name: string;
  /** Millionths — null on rows saved before the finer unit. */
  ratePpm: number | null;
  /** Basis points; the exact figure when `ratePpm` is null. */
  rateBp: number;
  categoryCode: string;
  description: string | null;
  isDefault: boolean;
  active: boolean;
  jurisdiction?: string | null;
}

interface BillableItem {
  id: string;
  name: string;
  description: string | null;
  sku: string | null;
  unitPriceCents: number;
  unit: string;
  kind: string;
  taxDefinitionId: string | null;
  active: boolean;
}

interface Category {
  code: string;
  label: string;
}

/** 99,750 millionths → "9.975%", in integer arithmetic throughout. */
function asPercent(tax: { ratePpm: number | null; rateBp: number }): string {
  const ppm = tax.ratePpm ?? tax.rateBp * 100;
  const whole = Math.floor(ppm / 10_000);
  const frac = String(ppm % 10_000)
    .padStart(4, "0")
    .replace(/0+$/, "");
  return frac ? `${whole}.${frac}%` : `${whole}%`;
}

export function InvoicingSettings() {
  const qc = useQueryClient();
  const taxes = useQuery({
    queryKey: ["invoicing-taxes"],
    queryFn: () =>
      api<{ taxes: TaxDefinition[]; categories: Category[] }>(
        "/api/invoicing/taxes",
      ),
  });
  const items = useQuery({
    queryKey: ["invoicing-items"],
    queryFn: () => api<{ items: BillableItem[] }>("/api/invoicing/items"),
  });

  const [showRetired, setShowRetired] = useState(false);

  if (taxes.isLoading || items.isLoading) return <Loading />;
  if (taxes.error) return <ErrorNote error={taxes.error} />;

  const visible = <T extends { active: boolean }>(rows: T[]) =>
    showRetired ? rows : rows.filter((r) => r.active);

  return (
    <Page width="prose">
      <label
        className="flex items-center gap-(--gap-tight) text-sm"
        style={muted}
      >
        <input
          type="checkbox"
          checked={showRetired}
          onChange={(e) => setShowRetired(e.target.checked)}
        />
        Show retired ones
      </label>

      {/*
        A reader sees this screen and may not change it.
        
        That is deliberate — knowing which rate an invoice was charged at is
        part of reading the invoice — and it was only half built: every save
        asked `invoicing:["update"]` and not one box did, so a role holding
        read alone was shown forty-one live fields above a row of dead
        buttons, and nothing said why until the press. One fieldset says it
        once and HTML disables the rest, including whatever is added here
        next.
        
        Peppol is outside it, because testing the connection is a read and a
        reader may do it; its own form carries the same wrapper inside.
      */}
      <Writable needs={{ invoicing: ["update"] }}>
        <div className="flex flex-col gap-(--gap-stack)">
          <TaxRates
            taxes={visible(taxes.data?.taxes ?? [])}
            categories={taxes.data?.categories ?? []}
            onDone={() =>
              qc.invalidateQueries({ queryKey: ["invoicing-taxes"] })
            }
          />

          <Catalogue
            items={visible(items.data?.items ?? [])}
            taxes={(taxes.data?.taxes ?? []).filter((t) => t.active)}
            onDone={() =>
              qc.invalidateQueries({ queryKey: ["invoicing-items"] })
            }
          />

          <Letterhead />

          <BillingRules />
        </div>
      </Writable>

      <PeppolDelivery />
    </Page>
  );
}

/**
 * The access point this business sends through, which is its own account.
 *
 * Peppol delivery is a commercial relationship with per-document pricing,
 * and Sentrello holds no account with anybody: the business signs up, pastes
 * its key here, and its invoices go out under its own name and its own bill.
 * Nothing shipped carries a credential.
 *
 * Authorise, store, test, sandbox, then live — the shape every third-party
 * connection in this product follows.
 */
/** One settled fact and its label, for a connection that is already made. */
function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <p className="flex flex-wrap gap-x-2 text-sm">
      <span style={muted}>{label}</span>
      <span className="min-w-0">{children}</span>
    </p>
  );
}

/**
 * Connecting an access point stores its key and sends invoices out through
 * it: an administrator's call, and the server refuses anyone else.
 */
const CONNECTS = { invoicing: ["update"], settings: ["update"] };

function PeppolDelivery() {
  const qc = useQueryClient();
  const connection = useQuery({
    queryKey: ["peppol-connection"],
    queryFn: () =>
      api<{
        connection: {
          provider: string;
          legalEntityId: string;
          sandbox: boolean;
          keyHint: string;
          checkedAt: string | null;
          lastError: string | null;
        } | null;
        providers: { id: string; label: string }[];
      }>("/api/einvoice/connection"),
  });

  const current = connection.data?.connection ?? null;
  const providers = connection.data?.providers ?? [];

  const [editing, setEditing] = useState(false);
  const [provider, setProvider] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [legalEntityId, setLegalEntityId] = useState("");
  const [sandbox, setSandbox] = useState(true);
  const [said, setSaid] = useState("");

  const start = () => {
    setProvider(current?.provider ?? providers[0]?.id ?? "storecove");
    setLegalEntityId(current?.legalEntityId ?? "");
    setSandbox(current?.sandbox ?? true);
    setApiKey("");
    setSaid("");
    setEditing(true);
  };

  const save = useMutation({
    mutationFn: () =>
      api<{ name: string }>("/api/einvoice/connection", {
        method: "PUT",
        body: JSON.stringify({ provider, apiKey, legalEntityId, sandbox }),
      }),
    onSuccess: (answer) => {
      setEditing(false);
      setApiKey("");
      setSaid(
        answer.name
          ? `Connected as ${answer.name}.`
          : "Connected. The access point did not give a name back.",
      );
      qc.invalidateQueries({ queryKey: ["peppol-connection"] });
    },
  });

  const test = useMutation({
    mutationFn: () =>
      api<{ ok: boolean; name?: string }>("/api/einvoice/connection/test", {
        method: "POST",
      }),
    onSuccess: (answer) => {
      setSaid(
        answer.name ? `Answered as ${answer.name}.` : "The key still works.",
      );
      qc.invalidateQueries({ queryKey: ["peppol-connection"] });
    },
  });

  const disconnect = useMutation({
    mutationFn: () => api("/api/einvoice/connection", { method: "DELETE" }),
    onSuccess: () => {
      setSaid("");
      qc.invalidateQueries({ queryKey: ["peppol-connection"] });
    },
  });

  return (
    <Card>
      <SectionHeading>Sending over Peppol</SectionHeading>
      <p className="mb-3 text-sm" style={muted}>
        Much of the EU will only accept a structured invoice, and a structured
        invoice is delivered over a network you join through an access point.
        The account is yours — you sign up with them, they bill you, and your
        invoices go out in your name. We never hold a key.
      </p>

      {connection.isLoading ? <Loading /> : null}

      {!editing && current ? (
        <>
          <Fact label="Access point">
            {providers.find((p) => p.id === current.provider)?.label ??
              current.provider}
          </Fact>
          <Fact label="Sending as">{current.legalEntityId}</Fact>
          <Fact label="Key">…{current.keyHint}</Fact>
          <Fact label="Mode">
            {current.sandbox
              ? "Sandbox — nothing reaches a real customer"
              : "Live"}
          </Fact>
          {current.lastError ? (
            <Warning role="alert">{current.lastError}</Warning>
          ) : current.checkedAt ? (
            <p className="text-sm" style={muted}>
              Last answered {formatDate(current.checkedAt)}.
            </p>
          ) : null}
          {said ? (
            <p className="text-sm" style={muted}>
              {said}
            </p>
          ) : null}
          <Toolbar>
            <Button
              variant="secondary"
              needs={{ invoicing: ["read"] }}
              disabled={test.isPending}
              onClick={() => test.mutate()}
            >
              {test.isPending ? "Asking…" : "Test the connection"}
            </Button>
            <Button variant="secondary" onClick={start}>
              Change the key
            </Button>
            <ConfirmButton
              title="Disconnect the access point?"
              message="Invoices stop going out over Peppol until another is connected. The record of what has already been delivered is kept."
              confirmLabel="Disconnect"
              danger
              needs={CONNECTS}
              onConfirm={() => disconnect.mutate()}
            >
              Disconnect
            </ConfirmButton>
          </Toolbar>
          {test.error ? <ErrorNote error={test.error} /> : null}
          {disconnect.error ? <ErrorNote error={disconnect.error} /> : null}
        </>
      ) : null}

      {!editing && !current && !connection.isLoading ? (
        <Toolbar>
          <Button needs={CONNECTS} onClick={start}>
            Connect an access point
          </Button>
        </Toolbar>
      ) : null}

      {editing ? (
        // The same rule as the rest of the screen; the test above stays live
        // because asking whether the connection works is a read.
        <Writable needs={CONNECTS}>
          <Toolbar>
            <Field label="Access point">
              <Select
                value={provider}
                aria-label="Access point"
                onChange={(e) => setProvider(e.target.value)}
              >
                {providers.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.label}
                  </option>
                ))}
              </Select>
            </Field>
            <Field
              label="Legal entity id"
              hint="From their dashboard: the business you send as."
            >
              <Input
                value={legalEntityId}
                aria-label="Legal entity id"
                onChange={(e) => setLegalEntityId(e.target.value)}
              />
            </Field>
            <Field
              label="API key"
              hint="Stored sealed. It is never shown again."
            >
              {/*
                `SecretInput`, not a masked `Input`. A browser that sees
                `type="password"` concludes it has found a credential worth
                keeping, saves the access point's key into a password vault,
                and then autofills it into the next password box it meets —
                which is the sign-in screen. That happened here once with a
                Stripe key.
              */}
              <SecretInput
                value={apiKey}
                aria-label="API key"
                onChange={(e) => setApiKey(e.target.value)}
              />
            </Field>
          </Toolbar>
          <label className="flex items-center gap-(--gap-tight) text-sm">
            <input
              type="checkbox"
              checked={sandbox}
              onChange={(e) => setSandbox(e.target.checked)}
            />
            This is a sandbox key
          </label>
          <p className="mt-1 mb-3 text-xs" style={muted}>
            A sandbox key cannot reach the real network, which is how you try
            the whole path without a customer receiving anything. Clear this
            only when you have pasted the live key.
          </p>
          <Toolbar>
            <Button
              needs={CONNECTS}
              disabled={!apiKey || !legalEntityId || save.isPending}
              onClick={() => save.mutate()}
            >
              {save.isPending ? "Checking…" : "Connect"}
            </Button>
            <Button variant="secondary" onClick={() => setEditing(false)}>
              Cancel
            </Button>
          </Toolbar>
          {/* Their words: a refused key names which half is wrong. */}
          {save.error ? <ErrorNote error={save.error} /> : null}
        </Writable>
      ) : null}
    </Card>
  );
}

function TaxRates({
  taxes,
  categories,
  onDone,
}: {
  taxes: TaxDefinition[];
  categories: Category[];
  onDone: () => void;
}) {
  const [name, setName] = useState("");
  const [percent, setPercent] = useState("");
  const [categoryCode, setCategoryCode] = useState("S");
  // "US-TX", "US-TX-Austin" — which authority the rate is collected for.
  const [jurisdiction, setJurisdiction] = useState("");

  const add = useMutation({
    mutationFn: () =>
      api("/api/invoicing/taxes", {
        method: "POST",
        body: JSON.stringify({
          name: name.trim(),
          // Typed as a percentage, stored as millionths: 9.975 → 99750.
          ratePpm: figure(percent, "share"),
          categoryCode,
          ...(jurisdiction.trim() ? { jurisdiction: jurisdiction.trim() } : {}),
        }),
      }),
    onSuccess: () => {
      setName("");
      setPercent("");
      setJurisdiction("");
      onDone();
    },
  });

  const change = useMutation({
    mutationFn: ({
      id,
      patch,
    }: {
      id: string;
      patch: Record<string, unknown>;
    }) =>
      api(`/api/invoicing/taxes/${id}`, {
        method: "PATCH",
        body: JSON.stringify(patch),
      }),
    onSuccess: onDone,
  });

  const retire = useMutation({
    mutationFn: (id: string) =>
      api(`/api/invoicing/taxes/${id}`, { method: "DELETE" }),
    onSuccess: onDone,
  });

  return (
    <Card>
      <SectionHeading>Tax rates</SectionHeading>
      <p className="mb-3 text-sm" style={muted}>
        What you actually charge, named. Lines pick from these rather than
        carrying a number somebody typed.
      </p>

      {taxes.length > 0 ? (
        <Table
          headers={["Name", "Rate", "Category", "Jurisdiction", "Default", ""]}
        >
          {taxes.map((tax) => (
            <Row key={tax.id}>
              <td className="py-2">
                {tax.name}
                {!tax.active ? (
                  <span className="ml-2 text-xs" style={muted}>
                    retired
                  </span>
                ) : null}
              </td>
              <td className="whitespace-nowrap">{asPercent(tax)}</td>
              <td style={muted}>
                {categories.find((c) => c.code === tax.categoryCode)?.label ??
                  tax.categoryCode}
              </td>
              <td>
                <JurisdictionBox
                  key={tax.jurisdiction ?? ""}
                  tax={tax}
                  onSave={(jurisdiction) =>
                    change.mutate({ id: tax.id, patch: { jurisdiction } })
                  }
                />
              </td>
              <td>
                {tax.isDefault ? (
                  <span className="flex items-center gap-2">
                    <span style={{ color: "var(--text-success)" }}>
                      <Icon name="tick" size={15} />
                    </span>
                    {/* A default could be moved to another rate and never
                        taken off, so a business that stopped wanting one had
                        to retire the rate to stop new lines starting on it. */}
                    <MenuItem
                      needs={{ invoicing: ["update"] }}
                      className="text-xs link-muted"
                      aria-label={`Stop using ${tax.name} as the default rate`}
                      onClick={() =>
                        change.mutate({
                          id: tax.id,
                          patch: { isDefault: false },
                        })
                      }
                    >
                      Clear the default
                    </MenuItem>
                  </span>
                ) : tax.active ? (
                  <MenuItem
                    needs={{ invoicing: ["update"] }}
                    className="text-xs link-muted"
                    onClick={() =>
                      change.mutate({ id: tax.id, patch: { isDefault: true } })
                    }
                  >
                    Make it the default
                  </MenuItem>
                ) : null}
              </td>
              <td className="text-right">
                {tax.active ? (
                  <MenuItem
                    needs={{ invoicing: ["update"] }}
                    className="text-sm link-muted"
                    // Retired, not deleted: documents copy the rate they were
                    // issued at, and the tax summary groups by this row.
                    title="Takes it out of the line editor; documents keep it"
                    // Named by rate, because four tax rates is four controls
                    // saying "Retire" with nothing to tell them apart.
                    aria-label={`Retire the ${tax.name} rate`}
                    onClick={() => retire.mutate(tax.id)}
                  >
                    Retire
                  </MenuItem>
                ) : (
                  <MenuItem
                    needs={{ invoicing: ["update"] }}
                    className="text-sm link-muted"
                    aria-label={`Bring back the ${tax.name} rate`}
                    onClick={() =>
                      change.mutate({ id: tax.id, patch: { active: true } })
                    }
                  >
                    Bring back
                  </MenuItem>
                )}
              </td>
            </Row>
          ))}
        </Table>
      ) : (
        <p className="text-sm" style={muted}>
          None yet. Add the ones you charge.
        </p>
      )}

      <Toolbar className="mt-3">
        <Field label="Name">
          <Input
            value={name}
            // Three cards on this screen have a field called Name. The
            // heading says which for anybody looking.
            aria-label="Name of the tax rate"
            placeholder="VAT 20%"
            className="w-44"
            onChange={(e) => setName(e.target.value)}
          />
        </Field>
        <Field label="Rate">
          <Input
            value={percent}
            figure="share"
            placeholder="20"
            className="w-24"
            onChange={(e) => setPercent(e.target.value)}
          />
        </Field>
        <Field label="Category">
          <Select
            value={categoryCode}
            className="w-56"
            onChange={(e) => setCategoryCode(e.target.value)}
          >
            {categories.map((category) => (
              <option key={category.code} value={category.code}>
                {category.label}
              </option>
            ))}
          </Select>
        </Field>
        <Field
          label="Jurisdiction"
          // It said "US sales tax only… leave it blank elsewhere", and a
          // Canadian rate with no jurisdiction is never offered for any
          // province: the invoice form matches CA-QC, not the name.
          hint="Who collects it. US sales tax: US-TX, or US-TX-Austin for a city's share. Canada: CA for GST, and the province for its own tax, such as CA-QC for QST or CA-ON for HST. Leave it blank elsewhere."
        >
          <Input
            value={jurisdiction}
            placeholder="US-TX"
            className="w-36"
            onChange={(e) => setJurisdiction(e.target.value)}
          />
        </Field>
        <Button
          needs={{ invoicing: ["update"] }}
          aria-label="Add it: the tax rate"
          onClick={() => add.mutate()}
          disabled={
            add.isPending ||
            !name.trim() ||
            // A blank box was a rate of 0%, saved. A rate of nought is typed.
            !percent.trim() ||
            problem(percent, "share") !== undefined
          }
          aria-describedby={
            name.trim() && !percent.trim() ? "tax-rate-blank" : undefined
          }
        >
          Add it
        </Button>
        {name.trim() && !percent.trim() ? (
          <span id="tax-rate-blank" className="text-sm" style={muted}>
            Enter the rate. Type 0 for a rate of nought.
          </span>
        ) : null}
      </Toolbar>
      {add.error ? <ErrorNote error={add.error} /> : null}
      {change.error ? <ErrorNote error={change.error} /> : null}
      {retire.error ? <ErrorNote error={retire.error} /> : null}
    </Card>
  );
}

/**
 * Where a rate is owed, on the row, where it can be put right.
 *
 * The jurisdiction could be typed when a rate was added and never seen or
 * changed again. A "TVQ 9,975 %" added with the box left blank collected tax
 * that no return could place, and the only way to say "CA-QC" afterwards was
 * to retire the rate and add another, leaving what it had collected behind.
 * Saved on leaving the box, and only when it changed.
 */
function JurisdictionBox({
  tax,
  onSave,
}: {
  tax: TaxDefinition;
  onSave: (jurisdiction: string) => void;
}) {
  const stored = tax.jurisdiction ?? "";
  const [value, setValue] = useState(stored);
  if (!tax.active) return <span style={muted}>{stored}</span>;
  return (
    // Inside the screen's own fieldset, so a read-only role sees it disabled.
    <Input
      value={value}
      className="w-28"
      placeholder="None"
      aria-label={`Jurisdiction of the ${tax.name} rate`}
      onChange={(e) => setValue(e.target.value)}
      onBlur={() => {
        const next = value.trim().toUpperCase();
        if (next !== stored) onSave(next);
      }}
    />
  );
}

function Catalogue({
  items,
  taxes,
  onDone,
}: {
  items: BillableItem[];
  taxes: TaxDefinition[];
  onDone: () => void;
}) {
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [sku, setSku] = useState("");
  const [price, setPrice] = useState("");
  const [unit, setUnit] = useState("");
  const [kind, setKind] = useState("service");
  const [taxDefinitionId, setTaxDefinitionId] = useState("");

  /** The units this business sells by. Same query the invoice form uses. */
  const billing = useQuery({
    queryKey: ["invoicing-billing"],
    queryFn: () =>
      api<{ settings: { units: string[] } }>("/api/invoicing/settings"),
  });
  const units = billing.data?.settings.units ?? [];

  const add = useMutation({
    mutationFn: () =>
      api("/api/invoicing/items", {
        method: "POST",
        body: JSON.stringify({
          name: name.trim(),
          description: description.trim() || null,
          sku: sku.trim() || null,
          kind,
          unitPriceCents: figure(price, "price"),
          unit: unit.trim() || units[0] || "piece",
          taxDefinitionId: taxDefinitionId || null,
        }),
      }),
    onSuccess: () => {
      setName("");
      setDescription("");
      setSku("");
      setPrice("");
      onDone();
    },
  });

  const retire = useMutation({
    mutationFn: (id: string) =>
      api(`/api/invoicing/items/${id}`, { method: "DELETE" }),
    onSuccess: onDone,
  });

  const restore = useMutation({
    mutationFn: (id: string) =>
      api(`/api/invoicing/items/${id}`, {
        method: "PATCH",
        body: JSON.stringify({ active: true }),
      }),
    onSuccess: onDone,
  });

  return (
    <Card>
      <SectionHeading>What you sell</SectionHeading>
      <p className="mb-3 text-sm" style={muted}>
        So a line is picked rather than retyped. Everything stays editable on
        the invoice itself.
      </p>

      {items.length > 0 ? (
        <Table
          headers={[
            "Name",
            "Code",
            "Unit",
            { label: "Price", money: true },
            "Tax",
            "",
          ]}
        >
          {items.map((item) => (
            <Row key={item.id}>
              <td className="py-2">
                {item.name}
                {!item.active ? (
                  <span className="ml-2 text-xs" style={muted}>
                    retired
                  </span>
                ) : null}
                {/* What it is, said once. A catalogue of thirty is scanned,
                    and a description under the name is how somebody tells two
                    similar surveys apart. */}
                {item.description ? (
                  <span className="block text-xs" style={muted}>
                    {item.description}
                  </span>
                ) : null}
              </td>
              <td style={muted}>{item.sku ?? "—"}</td>
              <td style={muted}>{item.unit}</td>
              <td className="money">{formatMoney(item.unitPriceCents)}</td>
              <td style={muted}>
                {taxes.find((t) => t.id === item.taxDefinitionId)?.name ?? "—"}
              </td>
              <td className="text-right">
                {item.active ? (
                  <MenuItem
                    needs={{ invoicing: ["update"] }}
                    className="text-sm link-muted"
                    aria-label={`Retire ${item.name}`}
                    onClick={() => retire.mutate(item.id)}
                  >
                    Retire
                  </MenuItem>
                ) : (
                  <MenuItem
                    needs={{ invoicing: ["update"] }}
                    className="text-sm link-muted"
                    aria-label={`Bring back ${item.name}`}
                    onClick={() => restore.mutate(item.id)}
                  >
                    Bring back
                  </MenuItem>
                )}
              </td>
            </Row>
          ))}
        </Table>
      ) : (
        <p className="text-sm" style={muted}>
          Nothing yet. Add what you bill for most often.
        </p>
      )}

      <Toolbar className="mt-3">
        <Field label="Name">
          <Input
            value={name}
            aria-label="Name of the item"
            placeholder="Site survey"
            className="w-52"
            onChange={(e) => setName(e.target.value)}
          />
        </Field>
        <Field label="Price">
          <Input
            value={price}
            figure="price"
            placeholder="120.00"
            className="w-28"
            onChange={(e) => setPrice(e.target.value)}
          />
        </Field>
        <Field label="Per">
          <Select
            value={unit || units[0] || "piece"}
            className="w-28"
            onChange={(e) => setUnit(e.target.value)}
          >
            {(units.length > 0 ? units : ["piece"]).map((option) => (
              <option key={option} value={option}>
                {option}
              </option>
            ))}
          </Select>
        </Field>
        <Field label="Code" hint="Your own reference, if you use one.">
          <Input
            value={sku}
            className="w-28"
            placeholder="SUR-01"
            onChange={(e) => setSku(e.target.value)}
          />
        </Field>
        <Field label="Kind">
          <Select
            value={kind}
            className="w-32"
            onChange={(e) => setKind(e.target.value)}
          >
            <option value="service">Service</option>
            <option value="product">Product</option>
          </Select>
        </Field>
        <Field label="Tax">
          <Select
            value={taxDefinitionId}
            className="w-44"
            onChange={(e) => setTaxDefinitionId(e.target.value)}
          >
            <option value="">No tax</option>
            {taxes.map((tax) => (
              <option key={tax.id} value={tax.id}>
                {tax.name}
              </option>
            ))}
          </Select>
        </Field>
        <Button
          needs={{ invoicing: ["update"] }}
          aria-label="Add it: the item"
          onClick={() => add.mutate()}
          disabled={
            add.isPending ||
            !name.trim() ||
            problem(price, "price") !== undefined
          }
        >
          Add it
        </Button>
      </Toolbar>
      <div className="mt-2">
        <Field
          label="Description"
          hint="Filled into the line when it is picked."
        >
          <Input
            value={description}
            placeholder="Measured survey and a written report"
            onChange={(e) => setDescription(e.target.value)}
          />
        </Field>
      </div>
      {add.error ? <ErrorNote error={add.error} /> : null}
      {retire.error ? <ErrorNote error={retire.error} /> : null}
      {restore.error ? <ErrorNote error={restore.error} /> : null}
    </Card>
  );
}

interface ReminderRule {
  id: string;
  name: string;
  daysOffset: number;
  subject: string;
  body: string;
  active: boolean;
}

interface BillingSettings {
  defaultDueDays: number;
  defaultPaymentTerms: string | null;
  /** What the invoice form offers, and what each one means in days. */
  paymentTermOptions: { label: string; days: number }[];
  /** What a line is sold by. */
  units: string[];
  lateFeeType: string | null;
  lateFeeValue: number;
  lateFeeGraceDays: number;
  /** What happens when a payment recorded against an invoice is more than it asks for. */
  overpaymentPolicy: string;
  /** Whether the prices typed onto a document already contain the tax. */
  pricesIncludeTax: boolean;
}

/** "-3" reads as "3 days before it is due", which is what somebody means. */
function whenItFires(daysOffset: number): string {
  if (daysOffset === 0) return "on the due date";
  const days = Math.abs(daysOffset);
  return daysOffset < 0
    ? `${days} day${days === 1 ? "" : "s"} before it is due`
    : `${days} day${days === 1 ? "" : "s"} after it is due`;
}

/**
 * When this business chases, and what being late costs.
 *
 * Both off by default. A reminder nobody wrote and a fee nobody agreed to are
 * the two ways an invoicing product embarrasses the business using it.
 */
function BillingRules() {
  const qc = useQueryClient();
  const { data, isLoading, error } = useQuery({
    queryKey: ["invoicing-billing"],
    queryFn: () =>
      api<{ settings: BillingSettings; rules: ReminderRule[] }>(
        "/api/invoicing/settings",
      ),
  });

  /**
   * The fee type, held here until there is a value to go with it.
   *
   * Saving on the select alone sent "charge a percentage, of nothing", which
   * the server refuses outright — correctly, since a fee of zero is not a fee
   * — so choosing a type appeared to do nothing at all and late fees could
   * never be switched on. Now the fields appear at once and nothing is stored
   * until an amount is entered.
   */
  const [pendingType, setPendingType] = useState<string | null>(null);
  // Why the late fee as typed was not saved. The box saves as it is left,
  // so there is no button to shut: it is not sent, and says why.
  const [lateFeeUnread, setLateFeeUnread] = useState<string>();
  const [name, setName] = useState("");
  const [offset, setOffset] = useState("14");
  const [subject, setSubject] = useState("Invoice {{number}} is overdue");
  const [body, setBody] = useState(
    "{{amount}} is still outstanding on invoice {{number}}, which was due on {{due}}. You can see and pay it here: {{link}}",
  );

  const refresh = () =>
    qc.invalidateQueries({ queryKey: ["invoicing-billing"] });

  const addRule = useMutation({
    mutationFn: () =>
      api("/api/invoicing/reminders", {
        method: "POST",
        body: JSON.stringify({
          name: name.trim(),
          daysOffset: Number.parseInt(offset, 10) || 0,
          subject: subject.trim(),
          body: body.trim(),
          active: true,
        }),
      }),
    onSuccess: () => {
      setName("");
      refresh();
    },
  });

  const toggleRule = useMutation({
    mutationFn: ({ id, active }: { id: string; active: boolean }) =>
      api(`/api/invoicing/reminders/${id}`, {
        method: "PATCH",
        body: JSON.stringify({ active }),
      }),
    onSuccess: refresh,
  });

  const removeRule = useMutation({
    mutationFn: (id: string) =>
      api(`/api/invoicing/reminders/${id}`, { method: "DELETE" }),
    onSuccess: refresh,
  });

  /*
   * Only what changed. This sent every field the screen had loaded with the
   * one that moved, so a second change made before the first save came back
   * carried the first field's old value and quietly undid it. The server keeps
   * whatever a save leaves out.
   */
  const saveSettings = useMutation({
    mutationFn: (patch: Partial<BillingSettings>) =>
      api("/api/invoicing/settings", {
        method: "PUT",
        body: JSON.stringify(patch),
      }),
    onSuccess: refresh,
  });

  // Same as the tax regimes in Settings: waiting is fine, vanishing is not.
  if (error) return <ErrorNote error={error} />;
  if (isLoading || !data) return null;
  const settings = data.settings;

  return (
    <>
      <Card>
        <SectionHeading>Chasing</SectionHeading>
        <p className="mb-3 text-sm" style={muted}>
          When to write, and what to say. Nothing is sent until you switch a
          reminder on. With none of these, an overdue invoice is chased once a
          week in the product&rsquo;s own words.
        </p>

        {data.rules.length > 0 ? (
          <Table headers={["Name", "When", "Subject", "On", ""]}>
            {data.rules.map((rule) => (
              <Row key={rule.id}>
                <td className="py-2">{rule.name}</td>
                <td className="whitespace-nowrap" style={muted}>
                  {whenItFires(rule.daysOffset)}
                </td>
                <td className="max-w-64 truncate" style={muted}>
                  {rule.subject}
                </td>
                <td>
                  {/* The change is the write, and there is no kit primitive
                      to hang `needs` on: a checkbox is not an `Input`, which
                      draws a text box. So it asks the same question the kit
                      asks, in the same words. */}
                  <input
                    type="checkbox"
                    checked={rule.active}
                    aria-label={`Send ${rule.name}`}
                    disabled={!may("invoicing", "update")}
                    title={may("invoicing", "update") ? undefined : REFUSED}
                    onChange={(e) =>
                      toggleRule.mutate({
                        id: rule.id,
                        active: e.target.checked,
                      })
                    }
                  />
                </td>
                <td className="text-right">
                  <ConfirmButton
                    // `label`, the prop ConfirmButton names its button with:
                    // `aria-label` was dropped, and every row said "Remove".
                    label={`Remove the ${rule.name} reminder`}
                    title={`Remove ${rule.name}?`}
                    message="Nothing goes out under it again, and its wording goes with it. Invoices it was chasing fall to whatever other reminders are switched on — or, with none left, to the once-a-week default."
                    confirmLabel="Remove it"
                    danger
                    className="text-sm link-muted"
                    needs={{ invoicing: ["update"] }}
                    onConfirm={() => removeRule.mutate(rule.id)}
                  >
                    Remove
                  </ConfirmButton>
                </td>
              </Row>
            ))}
          </Table>
        ) : (
          <p className="text-sm" style={muted}>
            None yet.
          </p>
        )}

        <div className="mt-3 flex flex-col gap-(--gap-toolbar)">
          <Toolbar>
            <Field label="Name">
              <Input
                value={name}
                aria-label="Name of the reminder"
                placeholder="Fourteen days late"
                className="w-52"
                onChange={(e) => setName(e.target.value)}
              />
            </Field>
            <Field
              label="Days from the due date"
              hint="Negative sends it before."
            >
              <Input
                value={offset}
                inputMode="numeric"
                className="w-32"
                onChange={(e) => setOffset(e.target.value)}
              />
            </Field>
            <Field label="Subject">
              <Input
                value={subject}
                className="w-72"
                onChange={(e) => setSubject(e.target.value)}
              />
            </Field>
          </Toolbar>
          <Textarea
            value={body}
            rows={3}
            aria-label="What the reminder says"
            onChange={(e) => setBody(e.target.value)}
          />
          <p className="text-xs" style={muted}>
            {
              "{{number}}, {{amount}}, {{due}}, {{days}}, {{business}} and {{link}} are filled in."
            }
          </p>
          {/*
            Said rather than left to be discovered: a chase that names a
            figure and no way to settle it is the one message in the product
            whose whole purpose goes unserved. `{{link}}` is the customer's
            own page — the same address the invoice and the receipt carry.
          */}
          <p className="mb-2 text-xs" style={muted}>
            {"{{link}}"} is their own page, where they can pay it. A reminder
            without one asks somebody to write back before they can settle up.
          </p>
          <Button
            needs={{ invoicing: ["update"] }}
            onClick={() => addRule.mutate()}
            disabled={addRule.isPending || !name.trim()}
          >
            Add a reminder
          </Button>
        </div>
        {addRule.error ? <ErrorNote error={addRule.error} /> : null}
        {toggleRule.error ? <ErrorNote error={toggleRule.error} /> : null}
        {removeRule.error ? <ErrorNote error={removeRule.error} /> : null}
      </Card>

      <Card>
        <SectionHeading>Late fees</SectionHeading>
        <p className="mb-3 text-sm" style={muted}>
          Off unless you turn it on. Charged once, and only after the grace
          period &mdash; a fee added the morning after is a fee charged for a
          payment already in the post.
        </p>

        <Toolbar>
          <Field label="Charge">
            <Select
              value={pendingType ?? settings.lateFeeType ?? ""}
              className="w-44"
              onChange={(e) => {
                const chosen = e.target.value || null;
                setPendingType(chosen);
                // Turning it off is unambiguous, so that saves at once.
                if (!chosen) {
                  saveSettings.mutate({ lateFeeType: null, lateFeeValue: 0 });
                }
              }}
            >
              <option value="">Nothing</option>
              <option value="percent">A percentage</option>
              <option value="amount">A fixed amount</option>
            </Select>
          </Field>

          {(pendingType ?? settings.lateFeeType) ? (
            <>
              <Field
                label={
                  (pendingType ?? settings.lateFeeType) === "percent"
                    ? "%"
                    : "Amount"
                }
                hint={
                  pendingType && !settings.lateFeeType
                    ? "Nothing is charged until you set this."
                    : undefined
                }
              >
                <Input
                  needs={{ invoicing: ["update"] }}
                  defaultValue={
                    settings.lateFeeValue
                      ? shown(
                          settings.lateFeeValue,
                          (pendingType ?? settings.lateFeeType) === "percent"
                            ? "percent"
                            : "money",
                          2,
                        )
                      : ""
                  }
                  inputMode="decimal"
                  className="w-24"
                  aria-label="Late fee"
                  aria-invalid={lateFeeUnread ? true : undefined}
                  aria-describedby={
                    lateFeeUnread ? "late-fee-unread" : undefined
                  }
                  onBlur={(e) => {
                    // A percentage or an amount, both kept in hundredths.
                    const got = read(
                      e.target.value || "0",
                      (pendingType ?? settings.lateFeeType) === "percent"
                        ? "percent"
                        : "money",
                      2,
                    );
                    setLateFeeUnread("reason" in got ? got.reason : undefined);
                    if ("reason" in got) return;
                    saveSettings.mutate({
                      lateFeeType: pendingType ?? settings.lateFeeType,
                      lateFeeValue: got.value,
                    });
                  }}
                />
                {lateFeeUnread ? (
                  <span
                    id="late-fee-unread"
                    role="alert"
                    className="mt-1 block text-xs"
                    style={{ color: "var(--text-danger)" }}
                  >
                    {lateFeeUnread}
                  </span>
                ) : null}
              </Field>
              <Field label="After how many days">
                <Input
                  needs={{ invoicing: ["update"] }}
                  defaultValue={String(settings.lateFeeGraceDays)}
                  inputMode="numeric"
                  className="w-28"
                  aria-label="Grace period"
                  onBlur={(e) =>
                    saveSettings.mutate({
                      lateFeeType: pendingType ?? settings.lateFeeType,
                      lateFeeGraceDays:
                        Number.parseInt(e.target.value, 10) || 0,
                    })
                  }
                />
              </Field>
            </>
          ) : null}

          {/*
            How long a customer has, and the field this panel had been
            missing: the column was here from the start, the route validated
            it to 0–365, and no screen offered it. Beside the terms line
            because the two are halves of one sentence — "30 days net" is
            what the customer reads, and this is what the invoice does.
          */}
          <Field label="Days to pay" hint="Used when nobody types a due date">
            <Input
              type="number"
              min="0"
              max="365"
              needs={{ invoicing: ["update"] }}
              defaultValue={settings.defaultDueDays}
              className="w-24"
              aria-label="Days to pay"
              onBlur={(e) =>
                saveSettings.mutate({
                  defaultDueDays: Number.parseInt(e.target.value, 10) || 0,
                })
              }
            />
          </Field>

          <Field label="Default payment terms">
            <Input
              needs={{ invoicing: ["update"] }}
              defaultValue={settings.defaultPaymentTerms ?? ""}
              placeholder="30 days net"
              className="w-52"
              aria-label="Default payment terms"
              onBlur={(e) =>
                saveSettings.mutate({ defaultPaymentTerms: e.target.value })
              }
            />
          </Field>
        </Toolbar>

        {/*
          What happens when somebody pays more than an invoice asks for. Two
          real behaviours, not one right answer — a business decides for
          itself, and the payment form refuses or credits accordingly.
        */}
        <div className="mt-5">
          <Field
            label="If a payment is more than what's owed"
            hint="Receivable never goes negative either way."
          >
            <Select
              needs={{ invoicing: ["update"] }}
              value={settings.overpaymentPolicy}
              className="w-64"
              onChange={(e) =>
                saveSettings.mutate({ overpaymentPolicy: e.target.value })
              }
            >
              <option value="refuse">Refuse the excess</option>
              <option value="credit">Hold it as credit on their account</option>
            </Select>
          </Field>
        </div>

        {/*
          Gross or net. A UK or EU business publishes a price with the VAT
          already inside it; a US one publishes a price and the sales tax
          appears at the till. Documents already raised keep the answer they
          were raised under, so switching never restates anything sent.
        */}
        <div className="mt-5">
          <Field
            label="How you quote prices"
            hint="Invoices and quotes already raised keep the way they were quoted."
          >
            <Select
              needs={{ invoicing: ["update"] }}
              value={settings.pricesIncludeTax ? "inclusive" : "exclusive"}
              className="w-64"
              aria-label="How you quote prices"
              onChange={(e) =>
                saveSettings.mutate({
                  pricesIncludeTax: e.target.value === "inclusive",
                })
              }
            >
              <option value="exclusive">Tax is added to the price</option>
              <option value="inclusive">Prices include tax</option>
            </Select>
          </Field>
        </div>

        {/* The terms the form offers, and what each one means. Picking one on
            an invoice fills the due date in, which is the whole reason these
            are a list and not a sentence somebody types. */}
        <div className="mt-5">
          <SectionHeading level={3}>Terms you offer</SectionHeading>
          <p className="mb-2 text-sm" style={muted}>
            Each one names a number of days. Choosing it on an invoice sets the
            due date.
          </p>
        </div>
        <div className="flex flex-col gap-(--gap-toolbar)">
          {settings.paymentTermOptions.map((term, i) => (
            <Toolbar key={term.label}>
              <Input
                needs={{ invoicing: ["update"] }}
                defaultValue={term.label}
                className="w-52"
                aria-label={`Term ${i + 1} name`}
                onBlur={(e) => {
                  const next = [...settings.paymentTermOptions];
                  next[i] = { ...term, label: e.target.value.trim() };
                  if (next[i]?.label) {
                    saveSettings.mutate({ paymentTermOptions: next });
                  }
                }}
              />
              <Input
                defaultValue={String(term.days)}
                inputMode="numeric"
                className="w-20"
                aria-label={`Term ${i + 1} days`}
                onBlur={(e) => {
                  const next = [...settings.paymentTermOptions];
                  next[i] = {
                    ...term,
                    days: Number.parseInt(e.target.value, 10) || 0,
                  };
                  saveSettings.mutate({ paymentTermOptions: next });
                }}
              />
              <span className="text-sm" style={muted}>
                days
              </span>
              <Button
                variant="secondary"
                aria-label={`Remove the ${term.label || "unnamed"} payment term`}
                needs={{ invoicing: ["update"] }}
                onClick={() =>
                  saveSettings.mutate({
                    paymentTermOptions: settings.paymentTermOptions.filter(
                      (_, at) => at !== i,
                    ),
                  })
                }
              >
                Remove
              </Button>
            </Toolbar>
          ))}
          <Button
            variant="secondary"
            needs={{ invoicing: ["update"] }}
            onClick={() =>
              saveSettings.mutate({
                paymentTermOptions: [
                  ...settings.paymentTermOptions,
                  { label: "New terms", days: 30 },
                ],
              })
            }
          >
            Add terms
          </Button>
        </div>

        {/* And what a line is sold by. Typed free-hand these become "hour",
            "hours", "hr" and "Hrs" on four invoices from one business. */}
        <div className="mt-5">
          <SectionHeading level={3}>Units</SectionHeading>
          <p className="mb-2 text-sm" style={muted}>
            What a line is sold by. Comma separated.
          </p>
        </div>
        <Input
          needs={{ invoicing: ["update"] }}
          defaultValue={settings.units.join(", ")}
          aria-label="Units"
          onBlur={(e) =>
            saveSettings.mutate({
              units: e.target.value
                .split(",")
                .map((unit) => unit.trim())
                .filter(Boolean),
            })
          }
        />
        {saveSettings.error ? <ErrorNote error={saveSettings.error} /> : null}
      </Card>
    </>
  );
}

/**
 * The business's own letterhead.
 *
 * A logo, a colour and its own wording — not an HTML editor. The document a
 * customer opens is served from this application's own origin, so markup typed
 * here would run with whatever session opened it; see templates.ts on the
 * server. What is actually wanted from a template is branding, and branding
 * fits in fields.
 */
interface DocumentTemplate {
  id: string;
  name: string;
  accentColor: string | null;
  headerNote: string | null;
  footerNote: string | null;
  paperSize: string;
  /** classic | modern | compact — one of the three we ship. */
  layout: string;
  logoPath: string | null;
  isDefault: boolean;
  updatedAt?: string;
}

/**
 * The three to start from.
 *
 * A business that has never thought about a letterhead should be able to have
 * one in a press, and see the difference before it presses. Templates are a
 * layout name and a colour, not HTML, because the page a customer opens is
 * same-origin with this application and markup typed into a settings box would
 * run in it.
 */
const SAMPLES: {
  id: string;
  name: string;
  layout: string;
  accentColor: string;
  headerNote: string;
  footerNote: string;
  says: string;
}[] = [
  {
    id: "classic",
    name: "Classic",
    layout: "classic",
    accentColor: "#1f3a5f",
    headerNote: "",
    footerNote: "Thank you for your business.",
    says: "Rules, a plain head, totals to the right. What most invoices look like, and nobody has ever queried one for looking like this.",
  },
  {
    id: "modern",
    name: "Modern",
    layout: "modern",
    accentColor: "#0f766e",
    headerNote: "",
    footerNote: "Thank you — please quote the invoice number when you pay.",
    says: "A band of color across the top, the number large, no rules. For a business whose work is what it looks like.",
  },
  {
    id: "compact",
    name: "Compact",
    layout: "compact",
    accentColor: "#334155",
    headerNote: "",
    footerNote: "",
    says: "Set tighter, so a month of visits is one page rather than three. Nothing is left off — it is just smaller.",
  },
];

function Letterhead() {
  const qc = useQueryClient();
  const [editing, setEditing] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);

  const { data, isLoading } = useQuery({
    queryKey: ["invoicing-templates"],
    queryFn: () =>
      api<{ templates: DocumentTemplate[] }>("/api/invoicing/templates"),
  });
  const refresh = () =>
    qc.invalidateQueries({ queryKey: ["invoicing-templates"] });

  const makeDefault = useMutation({
    mutationFn: (id: string) =>
      api(`/api/invoicing/templates/${id}/default`, { method: "POST" }),
    onSuccess: refresh,
  });
  const remove = useMutation({
    mutationFn: (id: string) =>
      api(`/api/invoicing/templates/${id}`, { method: "DELETE" }),
    onSuccess: refresh,
  });

  /**
   * One press, and it is theirs to edit.
   *
   * The first one made is used by default, because a business that set up a
   * letterhead and then found documents still going out plain would have no
   * way of knowing there was a second step.
   */
  const addSample = useMutation({
    mutationFn: async (sample: (typeof SAMPLES)[number]) => {
      const made = await api<{ template: DocumentTemplate }>(
        "/api/invoicing/templates",
        {
          method: "POST",
          body: JSON.stringify({
            name: sample.name,
            layout: sample.layout,
            accentColor: sample.accentColor,
            headerNote: sample.headerNote || undefined,
            footerNote: sample.footerNote || undefined,
          }),
        },
      );
      if ((data?.templates ?? []).length === 0) {
        await api(`/api/invoicing/templates/${made.template.id}/default`, {
          method: "POST",
        });
      }
    },
    onSuccess: refresh,
  });

  const templates = data?.templates ?? [];

  return (
    <Card>
      <SectionHeading
        hint="What your invoices and quotes look like when a customer opens one."
        trailing={
          <Button
            variant="secondary"
            onClick={() => {
              setAdding((v) => !v);
              setEditing(null);
            }}
          >
            {adding ? "Cancel" : "New letterhead"}
          </Button>
        }
      >
        Letterhead
      </SectionHeading>

      {adding ? (
        <TemplateForm
          onDone={() => {
            setAdding(false);
            refresh();
          }}
        />
      ) : null}

      {/* Three to start from, with what each one is for. A business that has
          never thought about a letterhead gets one in a press, and can see
          the difference before it presses. */}
      <div className="mb-4 grid gap-(--gap-toolbar) sm:grid-cols-3">
        {SAMPLES.map((sample) => (
          <div
            key={sample.id}
            className="rounded-lg border border-line p-(--pad-panel)"
          >
            <SamplePreview sample={sample} />
            <p className="mt-2 font-medium text-sm">{sample.name}</p>
            <p className="mt-0.5 mb-(--gap-toolbar) text-xs" style={muted}>
              {sample.says}
            </p>
            <Button
              variant="secondary"
              // Contains the words on the button, or a voice asking for
              // "start from this" finds nothing — WCAG 2.5.3, and the
              // reason a name may add to the visible text but not replace
              // it.
              aria-label={`Start from this: ${sample.name}`}
              needs={{ invoicing: ["update"] }}
              onClick={() => addSample.mutate(sample)}
              disabled={addSample.isPending}
            >
              Start from this
            </Button>
          </div>
        ))}
      </div>
      {addSample.error ? <ErrorNote error={addSample.error} /> : null}

      {isLoading ? (
        <Loading />
      ) : templates.length === 0 ? (
        <p className="text-sm" style={muted}>
          Nothing set up, so documents go out plain. That works — this is for
          when you want your own logo on them.
        </p>
      ) : (
        <ul className="flex flex-col gap-(--gap-toolbar)">
          {templates.map((template) => (
            <li key={template.id}>
              <Toolbar className="text-sm">
                <span
                  aria-hidden
                  className="inline-block h-4 w-4 rounded"
                  style={{
                    background: template.accentColor ?? "var(--border)",
                    border: "1px solid var(--border)",
                  }}
                />
                <span className="font-medium">{template.name}</span>
                <span style={muted}>
                  {template.paperSize === "a4" ? "A4" : "Letter"}
                </span>
                {template.isDefault ? (
                  <span
                    className="rounded px-1.5 py-0.5 text-xs"
                    style={{
                      background: "var(--brand-on-white-text)",
                      color: "var(--color-neutral-50)",
                    }}
                  >
                    Used by default
                  </span>
                ) : (
                  <MenuItem
                    needs={{ invoicing: ["update"] }}
                    className="link-muted text-xs"
                    onClick={() => makeDefault.mutate(template.id)}
                  >
                    Use this one
                  </MenuItem>
                )}
                <span className="ml-auto flex gap-(--gap-toolbar)">
                  <button
                    type="button"
                    className="link-muted text-xs"
                    // One Edit and one Delete per letterhead. The name is
                    // in the row for anybody looking at it.
                    aria-label={`${
                      editing === template.id ? "Close" : "Edit"
                    } ${template.name}`}
                    onClick={() =>
                      setEditing(editing === template.id ? null : template.id)
                    }
                  >
                    {editing === template.id ? "Close" : "Edit"}
                  </button>
                  <ConfirmButton
                    label={`Delete ${template.name}`}
                    title={`Delete the ${template.name} template?`}
                    message="Its wording, its color and its logo go with it. Documents that were set to print on it fall back to the default template."
                    confirmLabel="Delete it"
                    danger
                    className="link-danger text-xs"
                    needs={{ invoicing: ["update"] }}
                    onConfirm={() => remove.mutate(template.id)}
                  >
                    Delete
                  </ConfirmButton>
                </span>
              </Toolbar>
              {editing === template.id ? (
                <TemplateForm
                  template={template}
                  onDone={() => {
                    setEditing(null);
                    refresh();
                  }}
                />
              ) : null}
            </li>
          ))}
        </ul>
      )}
      {makeDefault.error ? <ErrorNote error={makeDefault.error} /> : null}
      {remove.error ? <ErrorNote error={remove.error} /> : null}
    </Card>
  );
}

/**
 * What the sample looks like, at a glance.
 *
 * Not the real document — a sketch of it. Somebody choosing between three
 * letterheads is choosing between shapes, and three identical grey boxes with
 * words under them is not a choice anybody can make.
 */
function SamplePreview({ sample }: { sample: (typeof SAMPLES)[number] }) {
  const bar = (width: string, dim = false) => (
    <span
      className="block rounded-full"
      style={{
        width,
        height: sample.layout === "compact" ? 3 : 4,
        marginTop: sample.layout === "compact" ? 3 : 5,
        background: dim ? "var(--border)" : sample.accentColor,
        opacity: dim ? 1 : 0.65,
      }}
    />
  );

  return (
    <div
      aria-hidden
      className="rounded border border-line p-2"
      style={{
        background: "var(--surface-raised)",
        height: "5.5rem",
      }}
    >
      {sample.layout === "modern" ? (
        <span
          className="block rounded-sm"
          style={{ height: 12, background: sample.accentColor }}
        />
      ) : (
        bar("38%")
      )}
      {bar("62%", true)}
      {bar("100%", true)}
      {bar("100%", true)}
      {sample.layout === "compact" ? bar("100%", true) : null}
      {sample.layout === "compact" ? bar("100%", true) : null}
      <span
        className="mt-1 ml-auto block rounded-full"
        style={{ width: "34%", height: 4, background: sample.accentColor }}
      />
    </div>
  );
}

function TemplateForm({
  template,
  onDone,
}: {
  template?: DocumentTemplate;
  onDone: () => void;
}) {
  const [name, setName] = useState(template?.name ?? "");
  const [accentColor, setAccent] = useState(template?.accentColor ?? "#1d4ed8");
  const [paperSize, setPaper] = useState(template?.paperSize ?? "letter");
  const [layout, setLayout] = useState(template?.layout ?? "classic");
  const [headerNote, setHeader] = useState(template?.headerNote ?? "");
  const [footerNote, setFooter] = useState(template?.footerNote ?? "");
  /*
   * The version this form opened, held rather than read from the prop: a list
   * refetched in the background would hand it a colleague's newer version and
   * the save would claim to have seen what it never showed.
   */
  const [seenUpdatedAt] = useState(template?.updatedAt ?? null);

  const save = useMutation({
    mutationFn: () =>
      api(
        template
          ? `/api/invoicing/templates/${template.id}`
          : "/api/invoicing/templates",
        {
          method: template ? "PATCH" : "POST",
          body: JSON.stringify({
            name,
            accentColor,
            paperSize,
            layout,
            headerNote,
            footerNote,
            // Refused, with a sentence saying so, if somebody else saved this
            // template since the form opened.
            ...(template && seenUpdatedAt
              ? { expectedUpdatedAt: seenUpdatedAt }
              : {}),
          }),
        },
      ),
    onSuccess: onDone,
  });

  const uploadLogo = useMutation({
    mutationFn: async (file: File) => {
      if (!template) return;
      const form = new FormData();
      form.append("image", file);
      // No content-type: FormData sets its own with the boundary.
      const res = await fetch(`/api/invoicing/templates/${template.id}/logo`, {
        method: "POST",
        body: form,
        credentials: "include",
      });
      if (!res.ok) {
        // The route's own reason, on the field ErrorNote prints. A plain
        // Error is drawn as "Something went wrong" and says nothing.
        const said =
          ((await res.json().catch(() => ({}))) as { error?: string }).error ??
          "That image could not be used.";
        throw Object.assign(new Error(said), { serverMessage: said });
      }
    },
    onSuccess: onDone,
  });

  return (
    <div className="mt-3 grid gap-(--gap-toolbar) sm:grid-cols-2 lg:grid-cols-3">
      <Field label="Name" hint="Only you see this.">
        <Input value={name} onChange={(e) => setName(e.target.value)} />
      </Field>

      <Field label="Color" hint="Headings and rules on the document.">
        <Toolbar>
          {/* The picker the form builder already uses: a swatch to choose
              with, beside the hex for anybody pasting one off a clipboard.
              The border had a width and no colour, so it drew in
              currentColor. */}
          <input
            type="color"
            value={accentColor}
            onChange={(e) => setAccent(e.target.value)}
            aria-label="Accent color"
            className="h-9 w-12 shrink-0 cursor-pointer rounded-sm border border-line bg-transparent p-1"
          />
          <Input
            value={accentColor}
            onChange={(e) => setAccent(e.target.value)}
            className="w-28"
          />
        </Toolbar>
      </Field>

      <Field label="Shape" hint="The same document, set three ways.">
        <Select value={layout} onChange={(e) => setLayout(e.target.value)}>
          <option value="classic">Classic</option>
          <option value="modern">Modern</option>
          <option value="compact">Compact</option>
        </Select>
      </Field>

      <Field label="Paper" hint="Letter in North America, A4 elsewhere.">
        <Select value={paperSize} onChange={(e) => setPaper(e.target.value)}>
          <option value="letter">Letter</option>
          <option value="a4">A4</option>
        </Select>
      </Field>

      <Field
        label="Above the lines"
        hint="A greeting, a reference, a job number."
      >
        <Input value={headerNote} onChange={(e) => setHeader(e.target.value)} />
      </Field>

      <Field label="Below the totals" hint="Bank details, terms, a thank you.">
        <Input value={footerNote} onChange={(e) => setFooter(e.target.value)} />
      </Field>

      {template ? (
        <Field
          label="Logo"
          hint="Drawn at the top. It is re-encoded before it is stored."
        >
          <Toolbar>
            {template.logoPath ? (
              <img
                src={`/share/template/${template.id}/logo`}
                alt=""
                className="h-8 rounded border border-line"
              />
            ) : null}
            {/* The logo on every invoice this business sends. A file input
                has no primitive to hang `needs` on, so it asks directly. */}
            <input
              type="file"
              accept="image/*"
              className="text-sm"
              disabled={!may("invoicing", "update")}
              title={may("invoicing", "update") ? undefined : REFUSED}
              onChange={(e) => {
                const file = e.target.files?.[0];
                if (file) uploadLogo.mutate(file);
              }}
            />
          </Toolbar>
        </Field>
      ) : null}

      <Toolbar>
        <Button
          needs={{ invoicing: ["update"] }}
          onClick={() => save.mutate()}
          disabled={!name || save.isPending}
        >
          Save
        </Button>
        <Button variant="secondary" onClick={onDone}>
          Cancel
        </Button>
      </Toolbar>

      {save.error ? <ErrorNote error={save.error} /> : null}
      {uploadLogo.error ? <ErrorNote error={uploadLogo.error} /> : null}
    </div>
  );
}
