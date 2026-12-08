import {
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { useState } from "react";
import { api, ui } from "./runtime";

const {
  Button,
  Card,
  ErrorNote,
  Field,
  Input,
  Loading,
  Page,
  SectionHeading,
  Select,
  Toolbar,
  Warning,
  Writable,
  muted,
} = ui;

/**
 * The shop's own settings, which could only be reached through the API.
 *
 * Nine of them, and two matter more than the rest: which sites may call the
 * storefront API, and whether the prices somebody typed already include tax.
 * The first is the shop's only defence against another website using its
 * catalogue and its basket; the second is the difference between a price and a
 * price plus twenty percent. Neither had anywhere to be set.
 */

interface Settings {
  name: string | null;
  currency: string;
  /** False while the shop is following the business's currency. */
  currencyChosen?: boolean;
  pricesIncludeTax: boolean;
  allowedOrigins: string[];
  hostedStorefront: boolean;
  orderPrefix: string;
  notifyEmail: string | null;
  postToLedger: boolean;
  costBasis: string;
  /** Set when the shop has its own logo rather than the business's. */
  logoPath: string | null;
}

export function ShopSettings() {
  const qc = useQueryClient();
  const [draft, setDraft] = useState<Settings | null>(null);

  const current = useQuery({
    queryKey: ["shop", "settings"],
    queryFn: () =>
      api<{ settings: Settings; logoUrl: string | null }>("/api/shop/settings"),
  });

  const save = useMutation({
    mutationFn: (next: Settings) =>
      api("/api/shop/settings", {
        method: "PATCH",
        body: JSON.stringify(next),
      }),
    onSuccess: () => {
      setDraft(null);
      qc.invalidateQueries({ queryKey: ["shop", "settings"] });
    },
  });

  if (current.isLoading) return <Loading />;
  if (current.error) return <ErrorNote error={current.error} />;
  const saved = current.data?.settings;
  if (!saved) return null;
  const settings = draft ?? saved;
  const set = (patch: Partial<Settings>) => setDraft({ ...settings, ...patch });

  const dirty = JSON.stringify(settings) !== JSON.stringify(saved);

  return (
    <Page width="prose">
      {/*
        A reader may look at this and not change it.
        
        Every save here asks `shop:["update"]` and not one box did, so a role
        holding `shop:["read"]` was handed the shop's name, its tax treatment,
        the websites allowed to call it and the delivery places — all typeable,
        none saveable, and nothing saying so until the press. The platform's
        `Writable` is a fieldset: one sentence above the form and the browser
        disables the rest, including whatever is added here later.
      */}
      <Writable needs={{ shop: ["update"] }}>
        <Card>
          <SectionHeading>The shop</SectionHeading>
          <div className="grid gap-(--gap-toolbar) sm:grid-cols-2">
            <Field label="Name" hint="What a buyer sees on the storefront.">
              <Input
                value={settings.name ?? ""}
                onChange={(e) => set({ name: e.target.value })}
              />
            </Field>
            {/* It said "Three letters, like USD or GBP." and nothing about
                where the figure in the box had come from: a shop nobody has
                given a currency trades in the business's, and changes with
                it. */}
            <Field
              label="Currency"
              hint={
                saved.currencyChosen
                  ? `This shop's own: ${saved.currency}, whatever your business trades in. Three letters, like USD or GBP.`
                  : `Follows your business's currency, ${saved.currency}, until you choose one here. Three letters, like USD or GBP.`
              }
            >
              <Input
                value={settings.currency}
                onChange={(e) =>
                  set({ currency: e.target.value.toUpperCase().slice(0, 3) })
                }
              />
            </Field>
            <Field
              label="Order numbers start with"
              hint="Up to six letters. S-1000, then S-1001."
            >
              <Input
                value={settings.orderPrefix}
                onChange={(e) =>
                  set({ orderPrefix: e.target.value.toUpperCase().slice(0, 6) })
                }
              />
            </Field>
            <Field
              label="Tell this address about orders"
              hint="Left empty, nobody is emailed when something sells."
            >
              <Input
                value={settings.notifyEmail ?? ""}
                onChange={(e) => set({ notifyEmail: e.target.value })}
              />
            </Field>
          </div>
          <ShopLogo
            logoUrl={current.data?.logoUrl ?? null}
            own={Boolean(saved.logoPath)}
          />
        </Card>

        <Card>
          <SectionHeading>Prices and tax</SectionHeading>
          <p className="mb-(--gap-stack) text-sm" style={muted}>
            The UK and the EU quote gross to consumers; the US quotes net and
            adds tax at the till. These are two different sums, and the wrong
            one is out by the tax rate rather than by a rounding error.
          </p>
          <Field label="What the prices you type mean">
            <Select
              value={settings.pricesIncludeTax ? "gross" : "net"}
              onChange={(e) =>
                set({ pricesIncludeTax: e.target.value === "gross" })
              }
            >
              <option value="net">Tax is added at the checkout</option>
              <option value="gross">Prices already include tax</option>
            </Select>
          </Field>
        </Card>

        <Card>
          <SectionHeading>Where it can be sold from</SectionHeading>
          <div className="flex flex-col gap-(--gap-stack)">
            <p className="text-sm" style={muted}>
              The storefront API answers only for sites listed here. Anything
              else gets a 404 — a refusal that named the shop would confirm it
              exists. One address per line, like https://example.com.
            </p>
            {/* There is no Textarea primitive to reach for, so this keeps the
              Input's own shape by hand — and its hairline is now the token
              rather than whatever the browser inherited. */}
            <textarea
              className="w-full rounded border border-line px-2 py-1.5 font-mono text-xs"
              rows={4}
              aria-label="Allowed websites"
              value={settings.allowedOrigins.join("\n")}
              onChange={(e) =>
                set({
                  allowedOrigins: e.target.value
                    .split("\n")
                    .map((line) => line.trim())
                    .filter(Boolean),
                })
              }
            />

            <div className="flex flex-col gap-(--gap-tight)">
              <label className="flex items-center gap-(--gap-tight) text-sm">
                <input
                  type="checkbox"
                  checked={settings.hostedStorefront}
                  onChange={(e) => set({ hostedStorefront: e.target.checked })}
                />
                Serve the shop's own pages on this instance
              </label>
              <p className="text-xs" style={muted}>
                A working shop for a business with no website. Turn it off once
                you have built your own, and the catalog is only reachable
                through the API.
              </p>
            </div>
          </div>
        </Card>

        <Card>
          <SectionHeading>The books</SectionHeading>
          <div className="flex flex-col gap-(--gap-stack)">
            <div className="flex flex-col gap-(--gap-tight)">
              <label className="flex items-center gap-(--gap-tight) text-sm">
                <input
                  type="checkbox"
                  checked={settings.postToLedger}
                  onChange={(e) => set({ postToLedger: e.target.checked })}
                />
                Post every paid order to the accounts
              </label>
              <p className="text-xs" style={muted}>
                Cash for what actually arrived, the processor's fee as its own
                expense, income and any tax. Off only if something else is
                keeping these books.
              </p>
            </div>

            <div className="flex flex-col gap-(--gap-tight)">
              <Field
                label="What stock is worth when you sell it"
                hint="Ask your accountant before changing this once you are trading."
              >
                <Select
                  value={settings.costBasis}
                  onChange={(e) => set({ costBasis: e.target.value })}
                >
                  <option value="fifo">First in, first out</option>
                  <option value="average">Weighted average</option>
                </Select>
              </Field>
              <p className="text-xs" style={muted}>
                When something sells, what it cost you moves out of stock and
                onto your profit and loss. <strong>First in, first out</strong>{" "}
                charges the price of the oldest ones you still have;{" "}
                <strong>weighted average</strong> charges every one the same —
                what all your stock is worth, over how many there are. Both are
                accepted in the US, the UK, the EU and Canada.
              </p>
            </div>
          </div>
        </Card>

        <Toolbar>
          <Button
            needs={{ shop: ["update"] }}
            onClick={() => save.mutate(settings)}
            disabled={!dirty || save.isPending}
          >
            {save.isPending ? "Saving…" : "Save"}
          </Button>
          {save.error ? <ErrorNote error={save.error} /> : null}
        </Toolbar>
      </Writable>

      <Privacy />
      <ChangeLog />
    </Page>
  );
}

/** One line of the change log, as the API returns it. */
interface Entry {
  id: string;
  at: string;
  userEmail: string | null;
  method: string;
  path: string;
  status: number;
  detail: Record<string, unknown> | null;
}

/**
 * Who changed what, in the shop.
 *
 * The middleware behind this has been writing a row on every change since the
 * log was added, and until today nothing had ever read one back — which is a
 * table costing a business disk and answering none of the questions it was
 * built for. "Who dropped this price to four pounds" and "who turned the live
 * payment connection off" are the first two questions in an incident, and they
 * now have somewhere to be asked.
 *
 * Collapsed until somebody opens it. It is the answer to a question that is
 * rarely asked and urgent when it is, which is a different thing from a
 * setting, and a hundred rows of HTTP paths above the save button would make
 * every other visit to this screen worse.
 *
 * Two years, said on the screen rather than left to be discovered by somebody
 * looking for a change from 2023.
 */
function ChangeLog() {
  const [open, setOpen] = useState(false);

  /*
   * A hundred at a time, following the route's own `before`. The screen read
   * the first hundred and ignored it, so a log "kept for two years" showed a
   * busy week of it.
   */
  const log = useInfiniteQuery({
    queryKey: ["shop", "audit-log"],
    initialPageParam: null as string | null,
    getNextPageParam: (last: { before: string | null }) => last.before,
    queryFn: ({ pageParam }) =>
      api<{ entries: Entry[]; before: string | null }>(
        `/api/shop/audit-log${
          pageParam === null ? "" : `?before=${encodeURIComponent(pageParam)}`
        }`,
      ),
    enabled: open,
  });
  const entries = log.data?.pages.flatMap((page) => page.entries) ?? [];

  return (
    <Card>
      <SectionHeading>Change log</SectionHeading>
      <p className="mb-(--gap-toolbar) text-sm" style={muted}>
        Every change made through the shop's own screens, with who made it. Kept
        for two years.
      </p>
      {open ? null : (
        <Button variant="secondary" onClick={() => setOpen(true)}>
          Show the log
        </Button>
      )}
      {open && log.isLoading ? <Loading /> : null}
      {log.error ? <ErrorNote error={log.error} /> : null}
      {open && log.data ? (
        entries.length === 0 ? (
          <p className="text-sm" style={muted}>
            Nothing has been changed yet.
          </p>
        ) : (
          <div className="max-h-96 overflow-auto">
            <table className="w-full text-left text-xs">
              <thead>
                <tr>
                  <th className="py-1 pr-3">When</th>
                  <th className="py-1 pr-3">Who</th>
                  <th className="py-1 pr-3">What</th>
                </tr>
              </thead>
              <tbody>
                {entries.map((entry) => (
                  <tr key={entry.id} className="align-top">
                    <td className="py-1 pr-3 whitespace-nowrap">
                      {new Date(entry.at).toLocaleString()}
                    </td>
                    {/* A job or a webhook did it, which is not nobody. */}
                    <td className="py-1 pr-3">
                      {entry.userEmail ?? "the shop"}
                    </td>
                    <td className="py-1 pr-3">
                      {entry.method} {entry.path}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            {log.hasNextPage ? (
              <Button
                variant="secondary"
                className="mt-2"
                disabled={log.isFetchingNextPage}
                onClick={() => log.fetchNextPage()}
              >
                Show older
              </Button>
            ) : null}
          </div>
        )
      ) : null}
    </Card>
  );
}

/** What the export returns about one address. */
interface Held {
  email: string;
  orders: unknown[];
  openBaskets: unknown[];
  crmContact: unknown;
}

/** Whether the shop holds anything at all about them. */
function nothingHeld(held: Held): boolean {
  return (
    held.orders.length === 0 &&
    held.openBaskets.length === 0 &&
    !held.crmContact
  );
}

/**
 * Answering the two requests a shop is obliged to answer.
 *
 * Both were built and neither had a screen, on a product sold into the UK and
 * the EU. A business asked for somebody's data, or asked to forget them, and
 * the only way to comply was a request nobody in that business could make.
 *
 * Erasing is deliberately not a delete: a business has to keep records of what
 * it sold, and does not have to keep who bought it. What identifies the person
 * goes, the money stays, and the order's own history says so.
 */
function Privacy() {
  const [email, setEmail] = useState("");
  const [held, setHeld] = useState<Held | null>(null);
  const [confirming, setConfirming] = useState(false);

  const find = useMutation({
    mutationFn: () =>
      api<Held>(
        `/api/shop/privacy/export?email=${encodeURIComponent(email.trim())}`,
      ),
    onSuccess: (data) => {
      setHeld(data);
      setConfirming(false);
    },
  });

  const erase = useMutation({
    mutationFn: () =>
      api<{ erased: number; basketsRemoved: number; kept: string }>(
        "/api/shop/privacy/erase",
        {
          method: "POST",
          body: JSON.stringify({ email: email.trim() }),
        },
      ),
    onSuccess: () => {
      setHeld(null);
      setConfirming(false);
    },
  });

  return (
    <Card>
      <SectionHeading>Somebody's data</SectionHeading>
      <p className="mb-(--gap-stack) text-xs" style={muted}>
        What this shop holds about one address, and forgetting them if they ask.
        Their orders stay — the amounts and the dates are records the business
        has to keep — but nothing that says who they were.
      </p>

      <Toolbar>
        <Field label="Email address">
          <Input
            type="email"
            value={email}
            placeholder="someone@example.com"
            onChange={(e) => {
              setEmail(e.target.value);
              // A result belongs to the address it was fetched for — the
              // erasure's report as much as the export's.
              setHeld(null);
              setConfirming(false);
              erase.reset();
            }}
          />
        </Field>
        {/*
          The box and this button stay live for a reader: the export asks only
          `shop:["read"]`, and answering "what do you hold about me" is reading.
          What dims them before an address is typed is the empty box, which a
          dimmed button never said — so it says so on hover.
        */}
        <Button
          onClick={() => find.mutate()}
          disabled={!email.trim() || find.isPending}
          title={email.trim() ? undefined : "Type their email address first."}
        >
          {find.isPending ? "Looking…" : "Show what we hold"}
        </Button>
        {confirming ? (
          <>
            <Button
              needs={{ shop: ["update"] }}
              variant="danger"
              onClick={() => erase.mutate()}
              disabled={erase.isPending}
            >
              {erase.isPending ? "Erasing…" : "Erase, and keep the orders"}
            </Button>
            <Button variant="secondary" onClick={() => setConfirming(false)}>
              Cancel
            </Button>
          </>
        ) : (
          // Gated like the erase it leads to, `shop:["update"]`, so a reader
          // is told why here rather than at the second press.
          <Button
            needs={{ shop: ["update"] }}
            variant="secondary"
            onClick={() => setConfirming(true)}
            disabled={!email.trim()}
            title={email.trim() ? undefined : "Type their email address first."}
          >
            Forget them
          </Button>
        )}
      </Toolbar>

      {find.error ? <ErrorNote error={find.error} /> : null}
      {erase.error ? <ErrorNote error={erase.error} /> : null}

      {/*
        What the erasure actually did, in its own numbers.

        The panel used to empty itself and say nothing, so an erasure that
        found twelve orders and one that found none looked the same — and the
        person who has to write back to the customer saw neither. This is a
        request somebody answers for, under a law with a deadline, and "it
        seemed to work" is not an answer.
      */}
      {erase.data ? (
        <p className="mt-(--gap-stack) text-sm">
          Forgotten.{" "}
          <span style={muted}>
            {erase.data.erased === 0 && erase.data.basketsRemoved === 0
              ? "There was nothing held about that address — check the spelling before you tell them it is done."
              : `${[
                  erase.data.erased > 0
                    ? `${erase.data.erased} ${erase.data.erased === 1 ? "order no longer says" : "orders no longer say"} who they were`
                    : "",
                  erase.data.basketsRemoved > 0
                    ? `${erase.data.basketsRemoved} unfinished ${erase.data.basketsRemoved === 1 ? "cart" : "carts"} gone entirely`
                    : "",
                ]
                  .filter(Boolean)
                  .join(", ")}. Kept: ${erase.data.kept}.`}
          </span>
        </p>
      ) : null}

      {held ? (
        nothingHeld(held) ? (
          /*
            Said plainly, rather than as an empty record.
            
            "This is what would be sent to them" over a document containing no
            orders and no contact reads, on a compliance screen, as though a
            request has been answered. It has not: there was nothing to answer
            it with, and those are different facts.
          */
          <p className="mt-(--gap-stack) text-sm" style={muted}>
            Nothing is held about that address — no orders, no cart, and nobody
            in Contacts. Check the spelling before you tell them so.
          </p>
        ) : (
          <>
            <p
              className="mt-(--gap-stack) mb-(--gap-tight) text-xs"
              style={muted}
            >
              This is what would be sent to them, exactly as it is held.
            </p>
            {/* The whole record rather than a summary: what is handed over has
                to be what is held, and a tidied version is a different claim. */}
            <pre className="max-h-80 overflow-auto rounded border border-line p-2 text-xs">
              {JSON.stringify(held, null, 2)}
            </pre>
          </>
        )
      ) : null}
    </Card>
  );
}

/**
 * The mark beside the shop's name on the storefront.
 *
 * The business's own by default — the logo on its invoice template, which its
 * customers already know from their bills — and a shop that sells under a
 * different name can carry its own instead. Saved the moment a file is
 * chosen, like a product photograph, rather than with the form: a picture is
 * not a field anybody expects to have to save twice.
 */
function ShopLogo({ logoUrl, own }: { logoUrl: string | null; own: boolean }) {
  const qc = useQueryClient();
  const [failed, setFailed] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const refresh = () =>
    qc.invalidateQueries({ queryKey: ["shop", "settings"] });

  const upload = async (file: File) => {
    setBusy(true);
    setFailed(null);
    const form = new FormData();
    form.append("image", file);
    const res = await fetch("/api/shop/settings/logo", {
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
    refresh();
  };

  const reset = useMutation({
    mutationFn: () => api("/api/shop/settings/logo", { method: "DELETE" }),
    onSuccess: refresh,
  });

  return (
    <div className="mt-(--gap-stack) flex flex-col gap-(--gap-tight)">
      <p className="font-medium text-sm">Logo</p>
      <div className="flex flex-wrap items-center gap-(--gap-toolbar)">
        {logoUrl ? (
          <img
            src={logoUrl}
            alt="The storefront's logo"
            className="h-12 max-w-40 rounded border border-line object-contain"
          />
        ) : null}
        <span className="text-xs" style={muted}>
          {own
            ? "This shop's own logo."
            : logoUrl
              ? "Your business logo, from your default invoice template."
              : "No logo yet. Add one here, or to your default invoice template."}
        </span>
      </div>
      <div className="flex flex-wrap items-center gap-(--gap-toolbar)">
        <input
          type="file"
          accept="image/*"
          disabled={busy}
          className="min-w-0 max-w-full text-sm"
          aria-label="Upload a logo for the shop"
          onChange={(e) => {
            const file = e.target.files?.[0];
            e.target.value = "";
            if (file) void upload(file);
          }}
        />
        {own ? (
          <Button
            variant="secondary"
            needs={{ shop: ["update"] }}
            disabled={reset.isPending}
            onClick={() => reset.mutate()}
          >
            Use the business logo
          </Button>
        ) : null}
      </div>
      {busy ? (
        <p className="text-sm" style={muted}>
          Uploading…
        </p>
      ) : null}
      {failed ? (
        <div role="alert">
          <Warning>{failed}</Warning>
        </div>
      ) : null}
      {reset.error ? <ErrorNote error={reset.error} /> : null}
    </div>
  );
}
