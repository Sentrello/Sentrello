import "./index.css";
import {
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { everyPage } from "./every-page";
import { browserStore } from "./idb";
import {
  drain,
  enqueue,
  holdTicket,
  type LocalTicket,
  letGo,
  mintNumber,
  pending,
  recallCatalogue,
  rememberCatalogue,
  ringUp,
  ticketTotal,
} from "./offline";
import { openingPicks } from "./opening-picks";
import { printsInTheBrowser } from "./receipt-outcome";
import { Room, RoomEditor, TERMINAL_KEY, terminalName } from "./room";
import { api, may, registerScreen, money as typed, ui } from "./runtime";
import { servingGate } from "./serving-question";
import { typedNumber } from "./typed-number";

const {
  Button,
  Card,
  ConfirmButton,
  Dialog,
  Empty,
  ErrorNote,
  Field,
  Input,
  Loading,
  MenuItem,
  Page,
  REFUSED,
  Row,
  SectionHeading,
  Select,
  Table,
  Toolbar,
  Warning,
  muted,
} = ui;

/*
 * The host's own tokens, read as CSS variables rather than bundled.
 *
 * A module that picked its own colours would look like a panel bolted onto
 * somebody else's product — and would stop matching the day the instance
 * changed theme, which it can.
 */
/**
 * Where this terminal keeps what it cannot send yet.
 *
 * One store for the screen, opened once: two would be two queues, and a sale
 * rung on one and paid on the other would go out in the wrong order.
 */
const store = browserStore();

/**
 * Whether the server answered at all.
 *
 * The host's `api` throws with a status when the server refused — "that ticket
 * is closed", "there are none free to sell" — and those are answers, to be
 * shown to whoever is standing there. Anything without a status is the network,
 * and the network is what this module works through rather than reports.
 */
function isRefusal(error: unknown): boolean {
  return typeof (error as { status?: unknown } | null)?.status === "number";
}

const raised: React.CSSProperties = {
  background: "var(--surface-raised)",
  borderColor: "var(--border)",
};
const chosen: React.CSSProperties = {
  background: "var(--color-brand-50)",
  borderColor: "var(--color-brand-500)",
};

/**
 * The POS.
 *
 * Designed for somebody standing up with a queue in front of them, which is a
 * different thing from every other screen in this product. Three rules follow
 * from it and explain most of what is here:
 *
 * **Big targets.** A finger is not a mouse and nobody is aiming. Products are
 * tiles, not table rows, and the tender buttons are the largest things on the
 * screen.
 *
 * **One decision at a time.** Choosing milk happens in front of everything
 * else, because a half-answered question that lets you carry on is a question
 * that reaches the kitchen unanswered.
 *
 * **The total never moves.** It sits in the same place whatever else is
 * happening, because it is the only number the customer asks about and the only
 * one that must never be hunted for.
 */

interface Variant {
  id: string;
  /** "Large", or "Medium / Blue" — null when a product has only the one. */
  name?: string | null;
  priceCents: number;
  /**
   * What it rings up at here: the price set for the till's currency, or one
   * that is on for the hour, where there is either. Worked out by the server
   * with the resolver the ticket uses, so the tile and the ticket agree.
   */
  tillPriceCents?: number;
  available?: boolean;
}

/** The price a tile shows, which is the price the ticket will charge. */
const rings = (variant: Variant | undefined): number =>
  variant?.tillPriceCents ?? variant?.priceCents ?? 0;

interface Product {
  id: string;
  name: string;
  variants: Variant[];
  /*
   * Sold somewhere else on purpose — a subscription, or anything with its own
   * checkout. Shop's basket refuses these, so a till that offered them would
   * be offering a button that cannot work.
   */
  externalCheckoutUrl?: string | null;
  kind?: string;
}

interface Modifier {
  id: string;
  name: string;
  priceCents: number;
  /**
   * How "extra" and "light" are the same choice at different strengths: 200
   * is twice the price and twice the word on the kitchen ticket, 50 is half.
   *
   * The server has always sent it and the till never sent it back, so every
   * pick was priced at 100 — an Extra shot set to 200 rang at single price,
   * while the published page said the till prices a double at double. Found
   * 2026-09-28.
   */
  multiplierPct?: number;
  /**
   * Ticked before anybody taps, for the thing most people want.
   *
   * The server has always sent it and the till never read it, so a modifier a
   * business had marked as the default started unticked at the counter — the
   * admin form's "Ticked by default" checkbox decided nothing. The same shape as
   * `multiplierPct` above it, and found the same way.
   */
  preselected?: boolean;
}

interface Group {
  id: string;
  name: string;
  prompt: string | null;
  minChoices: number;
  maxChoices: number | null;
  modifiers: Modifier[];
  /** Which products this is asked about. Absent on the questions screen's own
   * reads, which do not care. */
  productIds?: string[];
}

interface Line {
  id: string;
  name: string;
  quantity: number;
  unitPriceCents: number;
  modifiers?: { name: string; priceCents: number }[];
  /**
   * What somebody typed about this line — "no ice", "table 4".
   *
   * Sent on every line the ticket route returns and rendered below, but never
   * declared here, so the screen read a field its own type said did not exist.
   * Nothing caught it because this package was in neither of the root
   * `tsconfig.json` references: the POS was the one module `tsc -b` never
   * opened.
   */
  note?: string | null;
  /**
   * How many of this line the kitchen already has.
   *
   * A quantity and not a flag, because a counter type consolidates: four
   * coffees rung as two then two are one line of four, and "already sent" after
   * the first two leaves two customers waiting for drinks nobody is making.
   */
  firedQuantity?: number;
}

interface TicketView {
  ticket: {
    id: string;
    number: string;
    status: string;
    /** Which way of serving it was rung under, so the till knows whether a
     * kitchen is listening. The ticket's own answer, not the one selected for
     * the next sale. */
    orderType?: string;
  };
  /** Who the sale is for, where the way of selling needs a customer. */
  customer?: { id: string; name: string } | null;
  lines: Line[];
  totals: { totalCents: number; serviceChargeCents?: number } | null;
  /** What the owner's percentages come to on this bill, worked out server-side. */
  tipSuggestions?: { bp: number; cents: number }[];
  /** How many are eating, when somebody counted. Null on a counter sale. */
  guests?: number | null;
  /** The wording that was disclosed, when a charge is on this bill. */
  serviceChargeNote?: string | null;
}

/**
 * What the shop prices in.
 *
 * It was the string "USD", which put a dollar sign in front of every figure on
 * a counter in Manchester. The shop already knows the answer and the till asks
 * it once, on load; a module-level value rather than a context because `money`
 * is called from thirty places that have no other reason to be components.
 */
let tillCurrency = "USD";

/*
 * And how this counter writes a number, which is not the cashier's browser.
 *
 * `undefined` asked the machine, so a German till with an English-language
 * browser showed `€12.79` where Germany reads `12,79 €` — and printed the
 * receipt the other way, because that side already knew the country. The
 * server resolves it from the same place the receipt does.
 */
let tillLocale = "en-US";

/**
 * Minutes as somebody says them out loud: "7h 20m", or "40m".
 *
 * Not decimal hours. A timesheet read at a counter is read by a person, and
 * 7.33 is a number they then have to convert before it means anything.
 */
const hoursAndMinutes = (minutes: number) => {
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return h > 0 ? `${h}h ${m}m` : `${m}m`;
};

const money = (cents: number) =>
  new Intl.NumberFormat(tillLocale, {
    style: "currency",
    currency: tillCurrency,
  }).format((cents ?? 0) / 100);

/**
 * A percentage from a box, as the whole number it is stored as: no decimals
 * for a whole percent, two for basis points.
 *
 * Read by the host's strict reader, named `typed` here because `money` in
 * this file is the formatter above. Zero for what cannot be read is a floor
 * and not an answer: every button that sends one of these asks
 * `typed.problem` first and stays disabled while there is one.
 */
const percentFrom = (text: string, decimals: 0 | 2): number => {
  const got = typed.read(text, "percent", decimals);
  return "value" in got ? got.value : 0;
};

interface TillSettings {
  settings: {
    staffDiscountMaxPct: number;
    staffDiscountMaxCents: number | null;
    /** `inline` or `first`; null until somebody says, and read as inline. */
    servingPrompt: string | null;
    splitAllowed: boolean;
    voidMadeNeedsManager: boolean;
    /** The phrases a counter taps instead of typing. */
    notePresets: string[] | null;
    /** Null is no limit. */
    splitMaxWays: number | null;

    /** Whether every sale is a rehearsal that reaches nothing. */
    sandbox: boolean;

    /** Whether the till asks for a tip, and what it suggests. */
    tipsEnabled: boolean;
    /** `subtotal` or `total` — what a suggested percentage is taken on. */
    tipBase: string;
    /** Basis points, in the order to show them. 1800 is 18%. */
    tipPresetsBp: number[];
    /** How a tip is shared out. The parts have to be the whole. */
    tipShares: { to: string; bp: number }[];

    /** A mandatory charge, which is not a tip. */
    serviceChargeEnabled: boolean;
    serviceChargeBp: number;
    /** Only parties this size or larger. Null is every bill. */
    serviceChargeMinGuests: number | null;
    /** What the menu says. Without it no charge is applied at all. */
    serviceChargeNote: string | null;
    serviceChargeTaxable: boolean;
  };
  currency: string;
  /** How this counter writes money, resolved from the country it stands in. */
  locale: string;
  /** Whether this person may go past the counter's own ceiling. */
  mayApprove: boolean;
  /**
   * The smallest coin a cash total may land on here, resolved.
   *
   * Zero is no rounding. The server answers with what this market does when the
   * business has not said, so the till does not need to know which countries
   * dropped their pennies.
   */
  cashRoundingCents: number;
  /**
   * Why a sale at this counter cannot be taxed yet, or null.
   *
   * Optional, because a server older than the field does not send it.
   */
  placeProblem?: string | null;
}

function useTillSettings() {
  return useQuery({
    queryKey: ["pos", "settings"],
    queryFn: async () => {
      const answer = await api<TillSettings>("/api/pos/settings");
      tillCurrency = answer.currency;
      tillLocale = answer.locale || "en-US";
      return answer;
    },
    // The shop's currency and the business's ceilings do not change during a
    // shift, and asking again on every focus is a request per coffee.
    staleTime: 10 * 60 * 1000,
  });
}

interface Issued {
  receipt: {
    number: string;
    kind: string;
    copyNumber: number;
    reprint: boolean;
  };
  document: { url: string | null; warnings: string[] };
  text: string;
  /** The address as a picture, so nobody types it off the screen. */
  qrSvg: string | null;
  /**
   * What the server did with it, which this screen did not use to ask.
   *
   * All four of these were computed on every receipt and read by nothing. The
   * route's own comment says a printer with no paper in it "is something the
   * screen says rather than an error" — and the screen said nothing, so a
   * counter pressed Print, the printer refused it, and the customer left with
   * a receipt nobody had.
   */
  /** The printer that took it, or null where none is set up. */
  printedOn: string | null;
  /** Why it would not print. Null when it did, or when nothing tried. */
  printError: string | null;
  /** A polling printer has it and will collect: on its way, not in your hand. */
  printQueued: boolean;
  /** Where it was emailed, for the one channel that leaves no paper. */
  sentTo: string | null;
}

/**
 * Print it.
 *
 * A new window with the receipt in it and the browser's own print dialogue,
 * which reaches whatever printer the terminal already has — a thermal roll, a
 * sheet of A4, a PDF. Driving an ESC/POS printer over its own connection is
 * hardware work and belongs with the card reader; the document is the product
 * and this is the shortest honest way to get it onto paper today.
 */
function printOut(text: string) {
  const window_ = window.open("", "_blank", "width=420,height=640");
  if (!window_) return;
  window_.document.write(
    `<pre style="font:13px/1.45 ui-monospace,Menlo,Consolas,monospace">${text
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")}</pre>`,
  );
  window_.document.close();
  window_.focus();
  window_.print();
}

/**
 * The receipt, three ways out.
 *
 * Paper, an email, or a code the customer photographs — the same document each
 * time, and each one written down. A second copy says on its face that it is a
 * second copy: two identical pieces of paper are two claims that money changed
 * hands, and the second is the one that ends up on an expense claim.
 */
function ReceiptPanel({
  ticketId,
  kind = "sale",
}: {
  ticketId: string;
  kind?: "sale" | "refund";
}) {
  const [emailing, setEmailing] = useState(false);
  const [to, setTo] = useState("");

  const issue = useMutation({
    mutationFn: (opts: { channel: string; email?: string }) =>
      api<Issued>(`/api/pos/tickets/${ticketId}/receipt`, {
        method: "POST",
        /*
         * Which till is asking, so the printer paired to it is the one used.
         *
         * Every other call from this screen sends it. This one did not, so
         * `receiptPrinterFor` was always asked about a terminal it had never
         * heard of — and its fallback is "the only receipt printer, if there is
         * exactly one". A business that paired a printer to each counter had
         * that pairing ignored, and one with two receipt printers got neither.
         */
        body: JSON.stringify({ kind, terminalId: terminalName(), ...opts }),
      }),
    onSuccess: (answer, opts) => {
      if (opts.channel !== "print") return;
      /*
       * The browser's own dialogue, only where nothing else printed it.
       *
       * It used to run on every print, including the ones a configured printer
       * had already taken — so a counter with a receipt printer got the paper
       * *and* a print dialogue, and two identical receipts are two claims that
       * money changed hands. A failure still falls through to it deliberately:
       * the customer is standing there, and a dialogue they can use beats a
       * sentence about a printer they cannot fix.
       */
      if (printsInTheBrowser(answer)) printOut(answer.text);
    },
  });

  return (
    <div className="mt-2">
      <div className="grid grid-cols-3 gap-(--gap-toolbar)">
        <Button
          variant="secondary"
          className="py-3"
          disabled={issue.isPending}
          onClick={() => issue.mutate({ channel: "print" })}
        >
          Print
        </Button>
        <Button
          variant="secondary"
          className="py-3"
          disabled={issue.isPending}
          aria-expanded={emailing}
          onClick={() => setEmailing(!emailing)}
        >
          Email
        </Button>
        <Button
          variant="secondary"
          className="py-3"
          disabled={issue.isPending}
          onClick={() => issue.mutate({ channel: "screen" })}
        >
          Show code
        </Button>
      </div>

      {emailing ? (
        <div className="mt-2">
          <Input
            type="email"
            inputMode="email"
            value={to}
            aria-label="Email the receipt to"
            placeholder="them@example.com"
            onChange={(e) => setTo(e.target.value)}
          />
          <Button
            className="mt-2 w-full py-3"
            disabled={!to.includes("@") || issue.isPending}
            onClick={() => issue.mutate({ channel: "email", email: to })}
          >
            Send it
          </Button>
        </div>
      ) : null}

      {issue.error ? <ErrorNote error={issue.error} /> : null}

      {issue.data ? (
        <div className="mt-2 text-sm">
          <p style={muted}>
            {issue.data.receipt.number}
            {issue.data.receipt.reprint
              ? ` — reprint, copy ${issue.data.receipt.copyNumber}`
              : ""}
          </p>
          {/*
            What happened to it, in the words somebody at a counter needs.

            Said here rather than logged: the person who can put paper in the
            printer is the one standing in front of this.
          */}
          {issue.data.printError ? (
            <Warning>
              It did not print: {issue.data.printError}. Your browser's print
              dialogue is open instead.
            </Warning>
          ) : issue.data.printQueued ? (
            <p style={muted}>
              On its way to {issue.data.printedOn} — that printer collects its
              own work, so give it a moment.
            </p>
          ) : issue.data.printedOn ? (
            <p style={muted}>Printed on {issue.data.printedOn}.</p>
          ) : null}
          {issue.data.sentTo ? (
            <p style={muted}>Emailed to {issue.data.sentTo}.</p>
          ) : null}
          {issue.data.document.url ? (
            <p className="break-all font-medium">{issue.data.document.url}</p>
          ) : null}
          {/*
            Shown as well as written out, not instead: a phone camera reads the
            code, and somebody whose camera will not focus can still read the
            address. Thirty-two characters typed at a counter with a queue
            behind them is not a digital receipt.

            The SVG is the server's own, and there is no user text in it — it
            is an encoder's output for an address this instance minted.
          */}
          {issue.data.qrSvg ? (
            <div
              className="mt-2 w-40"
              role="img"
              aria-label="Scan for your receipt"
              // biome-ignore lint/security/noDangerouslySetInnerHtml: an SVG the server encoded from an address it minted
              dangerouslySetInnerHTML={{ __html: issue.data.qrSvg }}
            />
          ) : null}
          {/*
            What this market wants on a receipt and this business has not set.
            On the till rather than in a log, because the person who can fix it
            is the one standing here — a receipt quietly missing a VAT number is
            not a valid VAT invoice however good it looks.
          */}
          {issue.data.document.warnings.map((warning) => (
            <p key={warning} style={muted}>
              {warning}
            </p>
          ))}
        </div>
      ) : null}
    </div>
  );
}

/**
 * Money back, after the sale — the whole of it, or one line.
 *
 * ~~The whole sale, because that is the only amount this till will refund: a
 * partial refund of a discounted, part-comped counter sale is arithmetic with
 * several defensible answers, and quietly picking one is worse than saying
 * so.~~ The arithmetic has one answer now. Each line's share of what was
 * actually handed over is apportioned by line value, cumulatively, by the Shop
 * — which is the only side that knows the sale's total, and on a discounted
 * counter sale the goods and the money are two different figures.
 *
 * So "one of the three coffees came back" is a button rather than a sum
 * somebody does in their head while a customer watches.
 *
 * The line list carries one thing no other part of the product knows: whether
 * the kitchen was ever told to make it. That is what decides whether the goods
 * go back on the shelf, and the screen says which way it went rather than
 * leaving somebody to guess.
 */
interface Refundable {
  lineId: string;
  name: string;
  quantity: number;
  wholeLineCents: number;
  perUnitCents: number;
  madeAlready: boolean;
}

function RefundSale({ ticketId }: { ticketId: string }) {
  const [asking, setAsking] = useState(false);
  const [reason, setReason] = useState("");
  /** Unticked: the till decides from what the kitchen was told. */
  const [shelf, setShelf] = useState(false);

  const refundable = useQuery({
    queryKey: ["pos", "refundable", ticketId],
    enabled: asking,
    queryFn: () =>
      api<{
        lines: Refundable[];
        refundedCents: number;
        remainingCents: number;
      }>(`/api/pos/tickets/${ticketId}/refundable`),
  });

  const send = useMutation({
    /*
     * The line is an argument, never read back out of state.
     *
     * The same rule the tender has, for the same reason: `setState` does not
     * apply until the next render, so a line read from state inside the request
     * is the *previous* line — and this file already carries two bugs of that
     * shape with the comments to prove it.
     */
    mutationFn: (which?: {
      lineId: string;
      quantity: number;
      restock?: boolean;
    }) =>
      api<{
        refundedCents: number;
        remainingCents: number;
        line?: { name: string; quantity: number };
        restocked: boolean;
      }>(`/api/pos/tickets/${ticketId}/refund`, {
        method: "POST",
        body: JSON.stringify({ reason: reason.trim(), ...(which ?? {}) }),
      }),
    onSuccess: () => {
      refundable.refetch();
    },
  });

  if (send.data) {
    return (
      <div className="mt-2">
        <p className="text-sm" style={muted}>
          {money(send.data.refundedCents)} refunded
          {send.data.line
            ? ` — ${send.data.line.quantity} × ${send.data.line.name}`
            : ""}
          .
          {/*
            Said, because it is the half somebody has to act on: a line that
            went back on the shelf needs putting there, and one that did not
            needs nothing. Silence here is how a mug ends up sold twice.
          */}
          {send.data.line
            ? send.data.restocked
              ? " Back on the shelf."
              : " Not put back — the kitchen had already made it."
            : ""}
        </p>
        {send.data.remainingCents > 0 ? (
          <p className="text-sm" style={muted}>
            {money(send.data.remainingCents)} of this sale is still refundable.
          </p>
        ) : null}
        {/*
          And its own document, which names the sale it reverses. A refund slip
          that says money left the till without saying which sale it came out of
          is the one a business cannot defend.
        */}
        <ReceiptPanel ticketId={ticketId} kind="refund" />
      </div>
    );
  }

  if (!asking) {
    return (
      <button
        type="button"
        className="mt-2 text-sm underline"
        style={muted}
        onClick={() => setAsking(true)}
      >
        Refund this sale
      </button>
    );
  }

  return (
    <div className="mt-2">
      <Field label="Why" hint="It goes on the shift report with your name.">
        <Input
          value={reason}
          placeholder="Wrong order"
          onChange={(e) => setReason(e.target.value)}
        />
      </Field>
      {send.error ? <ErrorNote error={send.error} /> : null}
      {refundable.error ? <ErrorNote error={refundable.error} /> : null}

      {/*
        One line at a time, above the whole-sale button.

        Above because it is the common case — a customer brings one thing back,
        not an order — and because the whole-sale button is the one that cannot
        be undone by pressing it again.
      */}
      {refundable.data?.lines.length ? (
        <div className="mt-3 flex flex-col gap-(--gap-toolbar)">
          {refundable.data.lines.map((line) => (
            <Button
              key={line.lineId}
              variant="secondary"
              needs={{ pos: ["refund"] }}
              className="w-full py-3 text-left"
              disabled={!reason.trim() || send.isPending}
              onClick={() =>
                send.mutate({
                  lineId: line.lineId,
                  quantity: 1,
                  // Only where somebody has actually ticked it. Sending the
                  // box's resting state on every refund would overrule the
                  // kitchen by default, which is the opposite of the point.
                  ...(shelf ? { restock: true } : {}),
                })
              }
            >
              {money(line.perUnitCents)} — one {line.name}
              {line.quantity > 1 ? ` (of ${line.quantity})` : ""}
              {line.madeAlready ? (
                <span className="ml-1 text-sm" style={muted}>
                  · made, so it will not go back on the shelf
                </span>
              ) : null}
            </Button>
          ))}
        </div>
      ) : null}

      <Button
        needs={{ pos: ["refund"] }}
        className="mt-2 w-full py-3"
        disabled={!reason.trim() || send.isPending}
        onClick={() => send.mutate(undefined)}
      >
        {send.isPending
          ? "Refunding…"
          : refundable.data && refundable.data.refundedCents > 0
            ? `Refund the rest (${money(refundable.data.remainingCents)})`
            : "Refund the whole sale"}
      </Button>
    </div>
  );
}

/**
 * Correcting a sale, with a reason and a name against it.
 *
 * One panel for three things because they look alike on a screen and are not
 * alike at all, and the panel is where that difference gets said: a void never
 * happened, a discount is money the business chose not to take, and a comp is
 * something it bought for somebody. Each posts somewhere different, and each is
 * a row that outlives whatever it undid.
 *
 * The reason is required here rather than at the server's refusal, because
 * somebody standing at a counter should be told what is wanted before they
 * press the button, not after.
 */
function Correct({
  ticketId,
  line,
  mayApprove,
  limit,
  onClose,
}: {
  ticketId: string;
  /** The line being corrected, or null for the whole sale. */
  line: { id: string; name: string; amountCents: number } | null;
  mayApprove: boolean;
  /**
   * The counter's own ceiling, as a percentage, or null where the settings have
   * not arrived.
   *
   * Null rather than a number this screen invented. It said "Over 10%" — the
   * server's default, written out a second time here — so a counter at a
   * business that had set five was told eight was theirs to give, tried it, and
   * was refused by a screen that had just said otherwise.
   */
  limit: string | null;
  onClose: () => void;
}) {
  const client = useQueryClient();
  /*
   * Opens on the first thing this person may actually do.
   *
   * It opened on Void for everybody, so a counter shift — who may take money
   * off a sale and may not void one — met a panel already set to the one
   * action they would be refused for, with a confirm button to press.
   */
  const [kind, setKind] = useState<"void" | "discount" | "comp">(
    may("pos", "void") ? "void" : may("pos", "sell") ? "discount" : "comp",
  );
  const [reason, setReason] = useState("");
  const [percent, setPercent] = useState("");

  const send = useMutation({
    mutationFn: () =>
      api(`/api/pos/tickets/${ticketId}/${kind}`, {
        method: "POST",
        body: JSON.stringify({
          ...(line ? { lineId: line.id } : {}),
          ...(kind === "discount" ? { percent: percentFrom(percent, 0) } : {}),
          reason: reason.trim(),
        }),
      }),
    onSuccess: () => {
      client.invalidateQueries({ queryKey: ["pos", "ticket"] });
      client.invalidateQueries({ queryKey: ["pos", "open"] });
      onClose();
    },
  });

  /*
   * The host's dialog, not a hand-built overlay: the browser's modal traps
   * focus, closes on Escape and hands focus back to the line it came from.
   * The old overlay did none of that, and Escape fell through to the till,
   * which put the sale away underneath it.
   */
  return (
    <Dialog title={line ? line.name : "The whole sale"} open onClose={onClose}>
      {/*
          One permission each, because these are three different judgements.
          
          The panel offered all three to anybody who could open it, and the
          routes behind them do not agree: a void asks `pos:["void"]`, a comp
          asks `pos:["refund"]` — the money leaves and lands in the books as an
          expense — and taking something off asks only `pos:["sell"]`, because
          a counter shift deciding a coffee is on the house up to the limit the
          business set is the point of having a limit.
          
          So a cashier was shown Void and Comp and refused on pressing confirm.
          The entry control stays ungated on purpose: the one thing in here a
          cashier may do is the commonest of the three.
        */}
      <div className="mt-3 grid grid-cols-3 gap-(--gap-toolbar)">
        {(
          [
            ["void", "Void", "void"],
            ["discount", "Off", "sell"],
            ["comp", "Comp", "refund"],
          ] as const
        ).map(([option, label, action]) => (
          <Button
            key={option}
            needs={{ pos: [action] }}
            variant={kind === option ? "primary" : "secondary"}
            aria-pressed={kind === option}
            className="py-3 capitalize"
            onClick={() => setKind(option)}
          >
            {label}
          </Button>
        ))}
      </div>

      <p className="mt-2 text-sm" style={muted}>
        {kind === "void"
          ? "Cancels it before anybody pays. Nothing reaches the books."
          : kind === "discount"
            ? `Money off. ${mayApprove ? "You may go past the counter's limit." : limit ? `Over ${limit} a manager has to do it.` : "Past the counter's limit a manager has to do it."}`
            : "Given away. It lands in the books as an expense, not a lost sale."}
      </p>

      {kind === "discount" ? (
        <Field label="Percent off" hint="Of what is being discounted.">
          <Input
            figure="share"
            figureDecimals={0}
            value={percent}
            placeholder="10"
            reason={
              percent.trim() && percentFrom(percent, 0) === 0
                ? "Percent off is 1 to 100."
                : undefined
            }
            onChange={(e) => setPercent(e.target.value)}
          />
        </Field>
      ) : null}

      <Field label="Why" hint="It goes on the shift report with your name.">
        <Input
          value={reason}
          placeholder="Rang it up twice"
          onChange={(e) => setReason(e.target.value)}
        />
      </Field>

      {send.error ? <ErrorNote error={send.error} /> : null}

      <div className="mt-3 grid grid-cols-2 gap-(--gap-toolbar)">
        <Button variant="secondary" className="py-3" onClick={onClose}>
          Cancel
        </Button>
        <Button
          needs={
            kind === "void"
              ? { pos: ["void"] }
              : kind === "comp"
                ? { pos: ["refund"] }
                : { pos: ["sell"] }
          }
          className="py-3"
          disabled={
            !reason.trim() ||
            send.isPending ||
            (kind === "discount" &&
              // Blank and nought too: the server takes 1 to 100, and said
              // so only after the press.
              (typed.problem(percent, "share", 0) !== undefined ||
                percentFrom(percent, 0) < 1))
          }
          onClick={() => send.mutate()}
        >
          {send.isPending ? "Doing it…" : "Confirm"}
        </Button>
      </div>
    </Dialog>
  );
}

/**
 * The question a forced group asks, over the whole till.
 *
 * Deliberately not a panel beside the products: on a busy counter anything
 * that can be ignored is ignored, and this is the one thing that cannot be —
 * an unanswered group is an order the kitchen has to stop and query.
 */
function ChooseModifiers({
  product,
  groups,
  presets,
  onDone,
  onCancel,
}: {
  product: Product;
  groups: Group[];
  /** The phrases this business taps instead of typing. */
  presets: string[];
  onDone: (choice: {
    picked: string[];
    variantId: string;
    note: string;
  }) => void;
  onCancel: () => void;
}) {
  const [picked, setPicked] = useState<string[]>(() => openingPicks(groups));
  /*
   * A size is a variant, not a choice off a modifier group.
   *
   * A large coffee has its own price and comes off its own shelf; oat milk has
   * neither. Shop already prices, taxes and counts a variant, so choosing one
   * here puts the size through the same arithmetic as every other sale in the
   * business — a surcharge would have put it through a different one.
   */
  const [variantId, setVariantId] = useState(product.variants[0]?.id ?? "");
  const [note, setNote] = useState("");

  const toggle = (group: Group, id: string) => {
    setPicked((was) => {
      if (was.includes(id)) return was.filter((m) => m !== id);
      const inGroup = group.modifiers
        .map((m) => m.id)
        .filter((m) => was.includes(m));
      // A group that takes one swaps rather than refusing: tapping a second
      // choice plainly means "that one instead".
      if (group.maxChoices === 1) {
        return [...was.filter((m) => !inGroup.includes(m)), id];
      }
      if (group.maxChoices !== null && inGroup.length >= group.maxChoices) {
        return was;
      }
      return [...was, id];
    });
  };

  const unanswered = groups.filter(
    (g) =>
      g.modifiers.filter((m) => picked.includes(m.id)).length < g.minChoices,
  );

  /*
   * A panel over the till, not a page, and the host's dialog rather than a
   * hand-built overlay, so focus is trapped inside it, Escape backs out, and
   * focus returns to the product that was tapped. The product's name is the
   * dialog's title.
   */
  return (
    <Dialog title={product.name} open size="lg" onClose={onCancel}>
      <div className="flex flex-col">
        {groups.map((group) => (
          <div key={group.id} className="mt-5">
            <p className="text-lg font-medium">
              {group.prompt ?? group.name}
              {group.minChoices > 0 ? (
                <span style={muted}>
                  {" "}
                  · choose {group.minChoices === 1 ? "one" : group.minChoices}
                </span>
              ) : null}
            </p>
            <div className="mt-2 grid grid-cols-2 gap-(--gap-toolbar) sm:grid-cols-3">
              {group.modifiers.map((modifier) => {
                const on = picked.includes(modifier.id);
                return (
                  <button
                    key={modifier.id}
                    type="button"
                    onClick={() => toggle(group, modifier.id)}
                    aria-pressed={on}
                    className="rounded border p-4 text-left text-base"
                    style={on ? chosen : raised}
                  >
                    {modifier.name}
                    {modifier.priceCents !== 0 ? (
                      <span style={muted}> {money(modifier.priceCents)}</span>
                    ) : null}
                  </button>
                );
              })}
            </div>
          </div>
        ))}

        {product.variants.length > 1 ? (
          <div className="mt-5">
            <p className="text-lg font-medium">
              Size<span style={muted}> · choose one</span>
            </p>
            <div className="mt-2 grid grid-cols-2 gap-(--gap-toolbar) sm:grid-cols-3">
              {product.variants.map((variant) => (
                <button
                  key={variant.id}
                  type="button"
                  onClick={() => setVariantId(variant.id)}
                  aria-pressed={variantId === variant.id}
                  className="rounded border p-4 text-left text-base"
                  style={variantId === variant.id ? chosen : raised}
                >
                  {variant.name ?? product.name}
                  <span style={muted}> {money(rings(variant))}</span>
                </button>
              ))}
            </div>
          </div>
        ) : null}

        <div className="mt-5">
          <p className="text-lg font-medium">
            Note
            <span style={muted}> · goes to the kitchen and on the receipt</span>
          </p>
          {/*
            The things people say, as buttons.

            Typing "no onions" on a tablet with a customer watching is four
            seconds and a typo; the kitchen then reads "no onins". A business
            writes its own list on the Questions screen, and what lands on the
            line is still the same free text — these only save the typing, so
            nothing downstream has to know a preset existed.

            Appended rather than replacing, because a note is routinely two
            things at once: "no onions, extra hot". Tapping the same one again
            takes it back off, which is what a counter expects of a button that
            looks pressed.
          */}
          {presets.length > 0 ? (
            <div className="mt-2 flex flex-wrap gap-(--gap-toolbar)">
              {presets.map((phrase) => {
                const parts = note
                  .split(",")
                  .map((p) => p.trim())
                  .filter(Boolean);
                const on = parts.includes(phrase);
                return (
                  <Button
                    key={phrase}
                    variant={on ? "primary" : "secondary"}
                    aria-pressed={on}
                    className="py-3 text-base"
                    onClick={() =>
                      setNote(
                        (on
                          ? parts.filter((p) => p !== phrase)
                          : [...parts, phrase]
                        )
                          .join(", ")
                          .slice(0, 140),
                      )
                    }
                  >
                    {phrase}
                  </Button>
                );
              })}
            </div>
          ) : null}
          <Input
            value={note}
            onChange={(e) => setNote(e.target.value.slice(0, 140))}
            aria-label="Note"
            placeholder="no onions"
            className="mt-2 px-4 py-4 text-base"
          />
        </div>

        <div className="mt-auto flex gap-(--gap-toolbar) pt-6">
          <Button
            variant="secondary"
            onClick={onCancel}
            className="flex-1 py-4"
          >
            Back
          </Button>
          <Button
            onClick={() => onDone({ picked, variantId, note })}
            disabled={unanswered.length > 0}
            className="flex-[2] py-4 text-lg"
          >
            {unanswered.length > 0
              ? // Named rather than a disabled button with no explanation: on a
                // counter, "why can I not press this" costs the queue.
                `Choose ${unanswered[0]?.name.toLowerCase()}`
              : "Add"}
          </Button>
        </div>
      </div>
    </Dialog>
  );
}

/**
 * Who a sale is for, where the way of selling needs to know.
 *
 * Found by name, phone or email among the business's own contacts, or made on
 * the spot: a first-time caller is the ordinary case for a delivery, and
 * sending whoever is on the phone off to the CRM is a call on hold. The till
 * refuses the money until somebody is named, and this is where they are.
 */
function CustomerPicker({
  ticketId,
  customer,
  onChange,
}: {
  ticketId: string;
  customer: { id: string; name: string } | null;
  onChange: () => void;
}) {
  const [q, setQ] = useState("");
  const [phone, setPhone] = useState("");
  const found = useQuery({
    queryKey: ["pos", "customers", q],
    enabled: q.trim().length >= 2 && !customer,
    queryFn: () =>
      api<{ customers: { id: string; name: string; phone: string | null }[] }>(
        `/api/pos/customers?q=${encodeURIComponent(q.trim())}`,
      ),
  });
  const attach = useMutation({
    mutationFn: (contactId: string | null) =>
      api(`/api/pos/tickets/${ticketId}/customer`, {
        method: "PUT",
        body: JSON.stringify({ contactId }),
      }),
    onSuccess: () => {
      setQ("");
      setPhone("");
      onChange();
    },
  });
  const make = useMutation({
    mutationFn: () =>
      api<{ customer: { id: string } }>("/api/pos/customers", {
        method: "POST",
        body: JSON.stringify({ name: q.trim(), phone: phone.trim() }),
      }),
    onSuccess: (made) => attach.mutate(made.customer.id),
  });

  if (customer) {
    return (
      <p className="mt-2 text-sm">
        For {customer.name}{" "}
        <Button
          variant="secondary"
          needs={{ pos: ["sell"] }}
          disabled={attach.isPending}
          onClick={() => attach.mutate(null)}
        >
          Change
        </Button>
      </p>
    );
  }
  return (
    <div className="mt-2">
      <Field label="Customer" hint="Needed before the money is taken.">
        <Input
          value={q}
          placeholder="name, phone or email"
          onChange={(e) => setQ(e.target.value)}
        />
      </Field>
      <div className="mt-1 flex flex-wrap gap-(--gap-toolbar)">
        {(found.data?.customers ?? []).map((one) => (
          <Button
            key={one.id}
            variant="secondary"
            needs={{ pos: ["sell"] }}
            disabled={attach.isPending}
            onClick={() => attach.mutate(one.id)}
          >
            {one.name}
            {one.phone ? <span style={muted}> · {one.phone}</span> : null}
          </Button>
        ))}
      </div>
      {q.trim().length >= 2 ? (
        <div className="mt-2 flex flex-wrap gap-(--gap-toolbar)">
          <Input
            value={phone}
            placeholder="phone (optional)"
            aria-label="Phone for a new customer"
            onChange={(e) => setPhone(e.target.value)}
          />
          <Button
            variant="secondary"
            needs={{ pos: ["sell"] }}
            disabled={make.isPending || attach.isPending}
            onClick={() => make.mutate()}
          >
            New: {q.trim()}
          </Button>
        </div>
      ) : null}
      {found.error ? <ErrorNote error={found.error} /> : null}
      {make.error ? <ErrorNote error={make.error} /> : null}
      {attach.error ? <ErrorNote error={attach.error} /> : null}
    </div>
  );
}

function Pos() {
  const client = useQueryClient();
  const [ticketId, setTicketId] = useState<string | null>(null);
  /**
   * How this sale is being served, and how many sat down.
   *
   * Held on the screen rather than fetched per sale: the answer is the same for
   * every ticket until somebody changes it, and a counter asking the server
   * what its buttons are between one coffee and the next is a request per
   * customer.
   */
  const [serving, setServing] = useState<ServingType | null>(null);
  /**
   * Whether the question has been answered for the sale on the till.
   *
   * Only the `first` flow reads it. `serving` cannot stand in: it holds the
   * answer and keeps it between sales deliberately, so "nobody has said yet"
   * and "the same as last time" are the same value — which would ask the
   * question once a shift rather than once a sale.
   */
  const [answered, setAnswered] = useState(false);
  const [guests, setGuests] = useState("");
  /**
   * Which table the next sale goes on, where the way of selling asks.
   *
   * Held until the sale opens and then sent with it, in the same request, so
   * a sale rung through an outage arrives already seated.
   */
  const [table, setTable] = useState<{ id: string; name: string } | null>(null);
  /**
   * What the card machine printed, where there is a machine beside the till.
   *
   * Optional every time and never in the way: the sale completes whether or
   * not anybody keys it in. What it buys is the end of the day — the acquirer
   * sends a batch report and this is what matches a line of it to a sale.
   */
  const maySell = may("pos", "sell");
  const [unevenShares, setUnevenShares] = useState("");
  const [shareNames, setShareNames] = useState("");
  const [cardSlip, setCardSlip] = useState({
    reference: "",
    brand: "",
    lastFour: "",
    authCode: "",
  });

  /**
   * What the machine took on top of the bill, in whole currency as typed.
   *
   * Keyed off the slip rather than asked on screen, because that is how it
   * actually happens: the customer taps a number on the card terminal and the
   * till is told afterwards. The suggestions below are there so a counter can
   * say "eighteen per cent is four twenty" without doing it in their head in
   * front of somebody.
   */
  const [tipText, setTipText] = useState("");

  /**
   * The slip, or nothing — never an object of empty strings.
   *
   * Sent only when card money actually moved and somebody actually typed
   * something. A blank record against a cash sale would claim a card payment
   * that did not happen, and the payment reference is what the whole table is
   * keyed on.
   */
  /**
   * The attempt in flight on the reader, polled while it is waiting.
   *
   * `refetchInterval` rather than a loop: the query library stops asking the
   * moment the answer stops being `waiting`, and stops asking at all when the
   * screen is not on. A till left on the tender panel overnight is not a till
   * holding a connection open.
   */
  const collection = useQuery({
    queryKey: ["pos", "collect", ticketId],
    enabled: Boolean(ticketId),
    queryFn: () =>
      api<{ collection: Attempt | null; reader?: boolean }>(
        `/api/pos/tickets/${ticketId}/collect`,
      ),
    refetchInterval: (query) =>
      query.state.data?.collection?.status === "waiting" ? 1500 : false,
  });
  const onReader = collection.data?.collection ?? null;

  const askReader = useMutation({
    mutationFn: () =>
      api(`/api/pos/tickets/${ticketId}/collect`, { method: "POST" }),
    onSuccess: () => {
      client.invalidateQueries({ queryKey: ["pos", "collect", ticketId] });
    },
  });
  const stopReader = useMutation({
    mutationFn: () =>
      api(`/api/pos/tickets/${ticketId}/collect`, { method: "DELETE" }),
    onSuccess: () => {
      client.invalidateQueries({ queryKey: ["pos", "collect", ticketId] });
    },
  });

  /**
   * The shares this bill is split into, if it is.
   *
   * Empty for every ordinary sale, which is almost all of them — so the till
   * looks exactly as it did unless somebody asks to split one.
   */
  const shares = useQuery({
    queryKey: ["pos", "parts", ticketId],
    enabled: Boolean(ticketId),
    queryFn: () =>
      api<{ parts: Share[] }>(`/api/pos/tickets/${ticketId}/parts`),
  });
  const parts = shares.data?.parts ?? [];
  const unpaid = parts.filter((part) => part.status !== "settled");

  const splitInto = useMutation({
    mutationFn: (how: {
      ways?: number;
      weights?: number[];
      labels?: string[];
    }) =>
      api(`/api/pos/tickets/${ticketId}/split`, {
        method: "POST",
        body: JSON.stringify(how),
      }),
    onSuccess: () => {
      client.invalidateQueries({ queryKey: ["pos", "parts", ticketId] });
    },
  });
  const joinUp = useMutation({
    mutationFn: () =>
      api(`/api/pos/tickets/${ticketId}/split`, { method: "DELETE" }),
    onSuccess: () => {
      client.invalidateQueries({ queryKey: ["pos", "parts", ticketId] });
    },
  });

  const slipToSend = (how: "cash" | "card") => {
    if (how !== "card" && !cardPart) return undefined;
    const reference = cardSlip.reference.trim();
    if (!reference) return undefined;
    // A tip under nought never gets here: `unreadTender` shuts the button.
    const tipCents = tipText.trim() ? typed.toCents(tipText) : undefined;
    return {
      reference,
      brand: cardSlip.brand.trim() || undefined,
      lastFour: cardSlip.lastFour.trim() || undefined,
      authCode: cardSlip.authCode.trim() || undefined,
      // Zero is a real answer and not the same as "no tip was recorded": a
      // customer who declined is a customer who was asked. It is still sent as
      // undefined, because `recordTip` writes no row for nothing and a row of
      // nothing would be a liability of nothing.
      ...(Number.isInteger(tipCents) && (tipCents ?? 0) > 0
        ? { tipCents }
        : {}),
    };
  };
  const [choosing, setChoosing] = useState<{
    ticketId: string;
    product: Product;
    groups: Group[];
  } | null>(null);
  /** The line being corrected, or `whole` for the sale. Null is nothing open. */
  const [correcting, setCorrecting] = useState<
    { id: string; name: string; amountCents: number } | "whole" | null
  >(null);
  const [tendered, setTendered] = useState("");
  const [joining, setJoining] = useState(false);

  /**
   * The other bills this one could be joined to.
   *
   * Asked only while the list is open: it changes every time anybody opens or
   * pays a bill anywhere in the building, and a till polling for it between
   * customers is a request per coffee for something nobody is looking at.
   */
  const mergeable = useQuery({
    queryKey: ["pos", "mergeable", ticketId],
    enabled: joining && ticketId !== null,
    queryFn: () =>
      api<{
        tickets: {
          id: string;
          number: string;
          label: string | null;
          guests: number | null;
          terminalId: string | null;
        }[];
      }>(`/api/pos/tickets/${ticketId}/mergeable`),
  });

  const join = useMutation({
    mutationFn: (from: string) =>
      api<{ merged: { from: string; lines: number } }>(
        `/api/pos/tickets/${ticketId}/merge`,
        { method: "POST", body: JSON.stringify({ from }) },
      ),
    onSuccess: () => {
      setJoining(false);
      // The bill, the room and the pass are all about to read differently.
      client.invalidateQueries({ queryKey: ["pos"] });
    },
  });
  /**
   * How much of this sale is going on the card machine.
   *
   * Blank is none of it. The card takes whatever is typed here exactly, and
   * whatever is left is settled in coins — which is the rule that keeps cash
   * and card both correct on one basket where the smallest coin has gone.
   */
  const [cardPart, setCardPart] = useState("");
  /**
   * Cash, or the card machine beside the till.
   *
   * `card` does not mean Sentrello takes a card — it means the terminal already
   * did, and this is the till being told the sale is settled. That is why there
   * is no amount to enter and no change to hand back.
   */
  const [method, setMethod] = useState<"cash" | "card">("cash");
  /**
   * Why the boxes this tender would read cannot be read, or nothing.
   *
   * Asked by every button that takes the money, with the method that button
   * is about to send, because the mutation cannot refuse on its own: anything
   * it throws that is not the server's refusal is queued as a sale made
   * offline. "10,5O" in the cash box was sent as null and rung as the exact
   * amount, and a tip of "4,20" was a tip of nothing.
   */
  const unreadTender = (how: "cash" | "card") =>
    typed.anyProblem(...(how === "cash" ? [tendered, cardPart] : [])) ??
    // A tip of "-5" read as minus five, was left out of the request, and the
    // sale went through with the button open and nothing said.
    (how === "card" || cardPart ? typed.problem(tipText, "price") : undefined);
  /**
   * The name this sale's payment goes out under, minted once and kept.
   *
   * A ref rather than state, and that is the whole point. It was state, passed
   * into the mutation as an argument — and the argument was dropped at the call
   * site, so every tender went out with no name at all and the replay
   * protection on the one request that most needs it was gone. TypeScript does
   * not catch a missing mutation argument, so nothing said a word.
   *
   * A ref is written and read in the same tick, so there is nothing to pass and
   * nothing to forget. The second press of a slow-feeling button is the same
   * operation and is answered rather than charged again.
   */
  /**
   * The operation id this payment is retried under, per share.
   *
   * Keyed, and that is the whole point. A ticket paid in one go has one
   * payment and one id, retried as often as a bad connection needs. A bill
   * split ten ways has ten payments, and one id across all of them would make
   * the second share a replay of the first — the server's `once` wrapper would
   * hand back the first share's answer and nobody's money would move. The key
   * is the share, or `whole` where there is no share.
   */
  const tenderOp = useRef<Record<string, string>>({});

  /** Whether the server answered last time we asked it anything. */
  const [reachable, setReachable] = useState(true);
  /**
   * The sale in front of somebody when the server cannot be reached.
   *
   * Held here and on the terminal, priced from the menu we kept. The figures
   * are advisory: the server recomputes when the queue drains, and its answer
   * is the one that reaches the books.
   */
  const [local, setLocal] = useState<LocalTicket | null>(null);
  const [waiting, setWaiting] = useState(0);
  /** What the counter is told after paying offline, in place of an order number. */
  const [queuedSale, setQueuedSale] = useState<string | null>(null);
  /** Whatever stopped the last tap, in the words somebody can act on. */
  const [problem, setProblem] = useState<string | null>(null);
  /**
   * Whether the sale is showing on a small screen.
   *
   * Only below the two-column breakpoint does this mean anything: above it the
   * sale is a column that is always there and this is ignored, which is why
   * there is no media query here and no second copy of the panel.
   *
   * Closed is the resting state, because the menu is what somebody taps a
   * hundred times a day and the sale is what they look at twice per customer —
   * the total, which is on the bar either way, and the change, which opens this
   * by itself.
   */
  const [showing, setShowing] = useState(false);

  /**
   * Keep it until the connection comes back.
   *
   * Returns whether it went. A refusal is re-thrown: the server saying no is an
   * answer and belongs in front of whoever is standing there, not in a queue
   * that will ask again tomorrow.
   */
  const keepForLater = async (operation: {
    path: string;
    /*
     * Named at the call site rather than assumed here, so the verb sits beside
     * the path in the source. That is not only tidiness: the reachability check
     * reads a screen's requests out of its source, and a path with no verb
     * beside it is read as a GET — which then looks like a request to a route
     * that does not exist.
     */
    method: "POST" | "PATCH" | "DELETE";
    body: Record<string, unknown>;
    localTicketId: string;
  }) => {
    await enqueue(store, {
      ...operation,
      operationId: String(operation.body.operationId ?? crypto.randomUUID()),
      at: Date.now(),
    });
    setReachable(false);
    setWaiting((await pending(store)).length);
  };

  /**
   * Send what is waiting, when there is something to send and somebody to send
   * it to.
   *
   * Tried on every render where the count is not nought rather than on a timer:
   * a till is touched constantly while it is being used, and a timer that fires
   * in a closed drawer at three in the morning is a worse way to find out the
   * connection came back.
   */
  const catchUp = async () => {
    if (waiting === 0) return;
    const done = await drain(store, async (operation) => {
      try {
        await api(operation.path, {
          method: operation.method,
          body: JSON.stringify(operation.body),
        });
        return { ok: true } as const;
      } catch (error) {
        if (isRefusal(error)) {
          const said = (error as { serverMessage?: string }).serverMessage;
          return { refused: said ?? "the server would not take it" } as const;
        }
        return { unreachable: true } as const;
      }
    });
    setWaiting((await pending(store)).length);
    if (done.refused.length > 0) {
      /*
       * Named rather than swallowed. A sale that went through the counter and
       * was then refused by the server is money somebody has taken and the
       * books do not know about, and the only person who can sort it out is the
       * one who is told.
       */
      setProblem(
        `A sale sent after the outage was refused: ${done.refused[0]?.why}. Check it under Shop → Orders.`,
      );
    }
    if (done.sent > 0) {
      setReachable(true);
      client.invalidateQueries({ queryKey: ["pos"] });
    }
  };

  /*
   * The menu, and a copy of it kept for when nothing answers.
   *
   * A till showing an empty screen because the broadband went is a till that
   * stops the queue. What was on the menu a minute ago is very nearly right,
   * and prices are settled by the server when the queue drains.
   */
  const products = useQuery({
    queryKey: ["pos", "products"],
    // Same reason as the mutations: a paused read never reaches the copy this
    // terminal kept, and a till with no menu is a till nobody can use.
    networkMode: "always",
    queryFn: async () => {
      try {
        /*
         * The till's whole menu, and only what is for sale.
         *
         * `status=published` because a draft is not something a counter can
         * sell: tapping one was refused by the server, so nothing was ever
         * mis-sold, but it sat on the menu looking like a product until
         * somebody tried. The published page says anything unpublished does
         * not appear, and now it does not.
         *
         * Paged until there are no more rather than asking for a hundred and
         * stopping. A hundred was the endpoint's ceiling, so a business with
         * more than a hundred products had a till that quietly could not sell
         * the rest of them — which on a menu sorted by name means everything
         * after about the letter M. Found 2026-09-28.
         */
        const products = await everyPage(
          async (page) =>
            (
              await api<{ products: Product[] }>(
                `/api/shop/products?status=published&priced=till&perPage=100&page=${page}`,
              )
            ).products,
        );
        const got = { products };
        await rememberCatalogue(store, { products: got.products });
        setReachable(true);
        return got;
      } catch (error) {
        if (isRefusal(error)) throw error;
        const kept = await recallCatalogue<Product[]>(store, "products");
        if (!kept) throw error;
        setReachable(false);
        return { products: kept };
      }
    },
  });

  /** Every question the till can ask, kept for when nothing answers. */
  const questions = useQuery({
    queryKey: ["pos", "questions"],
    networkMode: "always",
    queryFn: async () => {
      try {
        const got = await api<{ groups: Group[] }>("/api/pos/modifier-groups");
        await rememberCatalogue(store, { groups: got.groups });
        setReachable(true);
        return got;
      } catch (error) {
        if (isRefusal(error)) throw error;
        const kept = await recallCatalogue<Group[]>(store, "groups");
        if (!kept) throw error;
        setReachable(false);
        return { groups: kept };
      }
    },
  });

  const ticket = useQuery({
    queryKey: ["pos", "ticket", ticketId],
    queryFn: () => api<TicketView>(`/api/pos/tickets/${ticketId}`),
    enabled: Boolean(ticketId),
  });

  /*
   * Sales somebody started and stepped away from.
   *
   * A counter needs this more than a restaurant does, oddly: one person is
   * paying while another asks a question, and the till has to hold the first
   * without losing it. Without somewhere to see them, a parked sale is a row
   * nobody can reach again.
   */
  const open = useQuery({
    queryKey: ["pos", "open"],
    queryFn: () =>
      api<{
        tickets: {
          id: string;
          number: string;
          lines: number;
          /** Paid for, and still out: a delivery, or a tab still sitting. */
          awaitingClose?: boolean;
        }[];
      }>("/api/pos/tickets"),
  });

  const drawer = useQuery({
    queryKey: ["pos", "drawer"],
    queryFn: () =>
      // `expectedCents` is null to anybody who is going to be asked to count
      // it. See the drawer panel below.
      api<{ drawer: { id: string } | null; expectedCents: number | null }>(
        "/api/pos/drawers/current",
      ),
  });

  const till = useTillSettings();

  /**
   * Open a ticket the terminal has already named.
   *
   * The name is minted here rather than by the server, so the same call works
   * whether or not anything answers: online it opens a ticket, offline it goes
   * in the queue and opens the same ticket when the connection comes back.
   * Sending it twice is answered with the ticket, not a refusal.
   */
  /*
   * Cached hard. These are a manager's settings and they do not change during
   * a shift — and this runs on a till that has to keep selling with nothing
   * answering, so a list it has already seen is worth more than a fresh one.
   */
  const servingTypes = useQuery({
    queryKey: ["pos", "order-types"],
    queryFn: () => api<{ orderTypes: ServingType[] }>("/api/pos/order-types"),
    staleTime: 10 * 60 * 1000,
  });
  const sellableTypes = (servingTypes.data?.orderTypes ?? []).filter(
    (row) => row.active,
  );
  /** What the next sale is rung under, chosen or the usual one. */
  const servingNow =
    serving ?? sellableTypes.find((row) => row.isDefault) ?? sellableTypes[0];
  /** Only where the type asks: a counter's answer is always one person. */
  const wantsGuests = servingNow?.showsGuestCount === true;
  /**
   * Whether this till asks at all.
   *
   * One way of selling is no question, whichever flow the business picked —
   * and a shop that has never been to the Serving screen has exactly one.
   */
  const asksServing = sellableTypes.length > 1;

  /**
   * Clearing the ticket is starting the next sale.
   *
   * Which, where the till asks how something is served before the menu opens,
   * is a new question — so the two belong together rather than being a rule
   * remembered at each of the three places a sale ends.
   */
  const endSale = () => {
    setTicketId(null);
    setAnswered(false);
    setTable(null);
  };

  /** Ending a sale that was paid and stayed: a delivery back, a tab gone. */
  const endPaid = useMutation({
    mutationFn: (id: string) =>
      api(`/api/pos/tickets/${id}/end`, { method: "POST", body: "{}" }),
    onSuccess: () => client.invalidateQueries({ queryKey: ["pos", "open"] }),
  });

  const openTicket = useMutation({
    /*
     * Run it even when the browser says there is no network.
     *
     * The query library pauses anything that changes something while
     * `navigator.onLine` is false, and waits for the connection to come back.
     * That is the right default for a form somebody can submit again later, and
     * exactly wrong here: a paused mutation never settles, so nothing fails,
     * nothing is caught, and nothing goes in the queue. The till would look like
     * it was thinking and then do nothing at all.
     *
     * Letting it run and fail is what puts the sale on the terminal.
     */
    networkMode: "always" as const,
    mutationFn: (input: {
      id: string;
      orderType?: string;
      guests?: number;
      tableIds?: string[];
    }) =>
      api<{ ticket: { id: string } }>("/api/pos/tickets", {
        method: "POST",
        body: JSON.stringify({
          id: input.id,
          orderType: input.orderType,
          guests: input.guests,
          tableIds: input.tableIds,
          // Which till opened it. Every terminal used to call itself T1, so
          // two of them minted the same names for different sales.
          terminalId: terminalName(),
          operationId: input.id,
        }),
      }),
    onSuccess: (made) => {
      setTicketId(made.ticket.id);
      setReachable(true);
      client.invalidateQueries({ queryKey: ["pos", "open"] });
    },
  });

  const addLine = useMutation({
    /*
     * Run it even when the browser says there is no network.
     *
     * The query library pauses anything that changes something while
     * `navigator.onLine` is false, and waits for the connection to come back.
     * That is the right default for a form somebody can submit again later, and
     * exactly wrong here: a paused mutation never settles, so nothing fails,
     * nothing is caught, and nothing goes in the queue. The till would look like
     * it was thinking and then do nothing at all.
     *
     * Letting it run and fail is what puts the sale on the terminal.
     */
    networkMode: "always" as const,
    /*
     * The ticket is passed in, never read back out of state.
     *
     * `setTicketId` does not take effect until the next render, so a mutation
     * that opened a ticket and then read `ticketId` in the same tick saw the
     * old value — and posted to a path with the *word* null where the ticket's
     * id belongs, which Postgres answered by refusing it as a uuid and the till
     * reported as "something went wrong".
     *
     * It appeared to work before only because an unrelated `await` sat between
     * the two and gave React time to re-render. That is not a guarantee; it is
     * a coincidence that held until the order of two lines changed.
     */
    mutationFn: (input: {
      ticketId: string;
      product: Product;
      variantId: string;
      modifiers: string[];
      /** Each pick's own strength, so the server prices it as it was set. */
      strengths?: Record<string, number>;
      /** "no onions": free text, no price, straight to the kitchen. */
      note?: string;
      /** Carried so a line rung offline can still be read by a person. */
      modifierNames?: Record<string, string>;
      modifierPrices?: Record<string, number>;
    }) =>
      api(`/api/pos/tickets/${input.ticketId}/lines`, {
        method: "POST",
        body: JSON.stringify({
          productId: input.product.id,
          variantId: input.variantId,
          quantity: 1,
          modifiers: input.modifiers.map((id) => ({
            modifierId: id,
            multiplierPct: input.strengths?.[id] ?? 100,
          })),
          note: input.note ?? "",
          /*
           * A fresh name per tap, on purpose. Two taps on a coffee is two
           * coffees — somebody buying a round genuinely means it — so unlike a
           * tender there is nothing here to protect against repeating.
           */
          operationId: crypto.randomUUID(),
        }),
      }),
    onSuccess: (_data, input) => {
      setChoosing(null);
      // Keyed on the ticket the line actually went onto, for the same reason:
      // state may not have caught up yet.
      setTicketId(input.ticketId);
      setReachable(true);
      client.invalidateQueries({ queryKey: ["pos", "ticket", input.ticketId] });
      client.invalidateQueries({ queryKey: ["pos", "open"] });
    },
    /*
     * Nothing answered, so the line goes on the ticket here and the change goes
     * in the queue. The customer is standing there either way.
     */
    onError: async (error, input) => {
      if (isRefusal(error)) return;
      setChoosing(null);
      const variant = input.product.variants.find(
        (v) => v.id === input.variantId,
      );
      const line = {
        variantId: input.variantId,
        productId: input.product.id,
        name: input.product.name,
        quantity: 1,
        unitPriceCents: rings(variant),
        modifiers: input.modifiers.map((id) => ({
          modifierId: id,
          name: input.modifierNames?.[id] ?? "",
          priceCents: input.modifierPrices?.[id] ?? 0,
        })),
        note: input.note || null,
      };
      const held: LocalTicket = ringUp(
        local ?? {
          id: input.ticketId,
          number: mintNumber(terminalName(), Date.now(), 1),
          lines: [],
          paidCents: null,
        },
        line,
      );
      setLocal(held);
      await holdTicket(store, held);
      await keepForLater({
        path: `/api/pos/tickets/${input.ticketId}/lines`,
        method: "POST",
        body: {
          productId: input.product.id,
          variantId: input.variantId,
          quantity: 1,
          modifiers: input.modifiers.map((id) => ({ modifierId: id })),
          note: input.note ?? "",
          operationId: crypto.randomUUID(),
        },
        localTicketId: input.ticketId,
      });
    },
  });

  const tender = useMutation({
    /*
     * Run it even when the browser says there is no network.
     *
     * The query library pauses anything that changes something while
     * `navigator.onLine` is false, and waits for the connection to come back.
     * That is the right default for a form somebody can submit again later, and
     * exactly wrong here: a paused mutation never settles, so nothing fails,
     * nothing is caught, and nothing goes in the queue. The till would look like
     * it was thinking and then do nothing at all.
     *
     * Letting it run and fail is what puts the sale on the terminal.
     */
    networkMode: "always" as const,
    /*
     * How it was paid is an argument, never read back out of state.
     *
     * The bar at the foot of a small screen offers cash and card as two
     * buttons, so the press that chooses the method is the press that takes
     * the money — and `setMethod` does not take effect until the next render.
     * Read from state here, every card sale rung from the bar would have gone
     * out as cash: the drawer short by the day's card takings, and somebody
     * counting notes looking for money that was never there.
     *
     * This file already carries two bugs of exactly that shape, both written
     * down where they happened. Passing it is what makes a third impossible.
     */
    mutationFn: ({
      how,
      partId,
    }: {
      how: "cash" | "card";
      partId?: string;
    }) => {
      const key = partId ?? "whole";
      tenderOp.current[key] ??= crypto.randomUUID();
      return api<{
        order: { number: string };
        changeCents: number;
        roundingCents: number;
        cashCents: number;
        cardCents: number;
      }>(`/api/pos/tickets/${ticketId}/tender`, {
        method: "POST",
        body: JSON.stringify({
          method: how,
          // Meaningless on a card: a terminal takes the exact amount.
          tenderedCents:
            how === "cash" && tendered ? typed.toCents(tendered) : undefined,
          cardCents:
            how === "cash" && cardPart ? typed.toCents(cardPart) : undefined,
          card: slipToSend(how),
          partId,
          operationId: tenderOp.current[key],
        }),
      });
    },
    onSuccess: () => {
      setTendered("");
      setCardPart("");
      setReachable(true);
      /*
       * The sale shows itself the moment it is paid.
       *
       * On a small screen the ticket is a sheet somebody has to open, and the
       * one time it must not be behind a tap is this one: the change to hand
       * back, the rounding to explain, and the receipt to offer all arrive
       * together and all have to be acted on before the next customer.
       */
      setShowing(true);
      client.invalidateQueries({ queryKey: ["pos", "drawer"] });
      // A paid ticket is closed, so it leaves the held list.
      client.invalidateQueries({ queryKey: ["pos", "open"] });
    },
    /**
     * Money already taken, with nothing answering.
     *
     * This is the whole reason for the queue. The note is in the drawer and the
     * customer has gone; refusing to record it because a server is unreachable
     * would lose the shop the sale it already made.
     *
     * A card on the terminal queues for the same reason and it is the same
     * reason: the machine authorised it, in front of the customer, without
     * asking us. What would be wrong is a till that authorised a card **itself**
     * while offline — handing goods over against a payment that may be declined
     * an hour later — and that is not what this is.
     */
    onError: async (error, { how, partId }) => {
      if (isRefusal(error)) return;
      const id = local?.id ?? ticketId;
      if (!id) return;
      const key = partId ?? "whole";
      await keepForLater({
        path: `/api/pos/tickets/${id}/tender`,
        method: "POST",
        body: {
          // The same arguments the send used, so a sale that queues is queued
          // as the tender it actually was — including which share it paid, or
          // the queue would drain the whole bill off one person.
          method: how,
          partId,
          tenderedCents:
            how === "cash" && tendered ? typed.toCents(tendered) : undefined,
          cardCents:
            how === "cash" && cardPart ? typed.toCents(cardPart) : undefined,
          // Queued with the sale, so a slip typed in during an outage is not
          // the thing that gets lost when the connection comes back.
          card: slipToSend(how),
          // The share's own id, so a drained queue is ten payments and not one
          // replayed ten times.
          operationId: tenderOp.current[key] ?? crypto.randomUUID(),
        },
        localTicketId: id,
      });
      setQueuedSale(local?.number ?? "This sale");
      // Paid with nothing answering is still paid, and the panel saying so is
      // the only confirmation there is. Same reason as the success path.
      setShowing(true);
      setTendered("");
      setCardPart("");
      tenderOp.current = {};
      await letGo(store, id);
      setLocal(null);
      endSale();
    },
  });

  /*
   * Sending what is waiting, when the browser says there is a connection again.
   *
   * The browser's own `online` event rather than a timer, because the browser
   * knows and a timer only guesses — and a timer firing in a closed drawer at
   * three in the morning is a worse way to find out.
   *
   * It is only a hint: `online` means a network interface came back, not that
   * this instance is answering. The queue finding out for itself is what
   * actually settles it, which is why `drain` stops at the first thing that
   * will not go rather than trusting this.
   */
  /*
   * What this terminal was still holding when it was last closed.
   *
   * Without this a queue survived the reload and then sat there: nothing read
   * it back, so nothing knew there was anything to send, and it would only go
   * out the next time something else failed. A till reopened the next morning
   * would have had yesterday's last sale still on it.
   */
  useEffect(() => {
    void pending(store).then((held) => setWaiting(held.length));
  }, []);

  useEffect(() => {
    const wake = () => setReachable(true);
    window.addEventListener("online", wake);
    return () => window.removeEventListener("online", wake);
  }, []);

  /*
   * Escape puts the sale away.
   *
   * Not for the phone — it is for the counter tablet with a keyboard wedge or
   * a barcode scanner plugged into it, where the only way out of a panel that
   * covers the menu would otherwise be finding a small target with a thumb.
   */
  useEffect(() => {
    const key = (event: KeyboardEvent) => {
      // A dialog over the till answers its own Escape; this one would put
      // the sale away underneath it at the same time.
      if (event.key !== "Escape") return;
      if ((event.target as Element | null)?.closest?.("dialog")) return;
      setShowing(false);
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, []);

  /*
   * Keyed on the two things that decide it: something to send, and somewhere to
   * send it. `catchUp` is rebuilt every render and is deliberately not a
   * dependency — it would restart the drain on every keystroke in the cash box.
   *
   * The ref is what makes that safe. Two drains at once would send the same
   * operation twice; the server would answer the second rather than repeat it,
   * but the queue would be trimmed twice and the second trim would eat an
   * operation that had not gone.
   */
  const draining = useRef(false);
  // biome-ignore lint/correctness/useExhaustiveDependencies: see above.
  useEffect(() => {
    if (waiting === 0 || !reachable || draining.current) return;
    draining.current = true;
    void catchUp().finally(() => {
      draining.current = false;
    });
  }, [waiting, reachable]);

  /** Why this product cannot be rung up, if it cannot. */
  /**
   * A scanner, which is a keyboard that types very fast and presses Enter.
   *
   * That is the whole of it: every counter scanner sold is a USB HID device in
   * keyboard-wedge mode, so there is nothing to drive, install or pair. What
   * has to be got right is telling a scan from somebody typing — a burst of
   * digits ending in Enter, with no field focused — and then putting the
   * product through the same `tap` a finger would, so sizes and questions are
   * still asked. A scan that rang the first variant silently would send a large
   * out at a small's price, which is the bug this module already has a comment
   * about.
   *
   * No React state per keystroke. A ref, because a scanner fires a dozen
   * characters in under a tenth of a second and re-rendering the whole menu
   * twelve times to assemble a string is how a till feels slow on the one
   * device it is for.
   */
  const scanned = useRef<{ chars: string; at: number }>({ chars: "", at: 0 });
  const [scanMiss, setScanMiss] = useState<string | null>(null);

  const lookUp = useMutation({
    networkMode: "always" as const,
    mutationFn: (code: string) =>
      api<{
        code: string;
        found: {
          productId: string;
          variantId: string;
          name: string;
          priceCents: number;
        } | null;
      }>(`/api/pos/scan?code=${encodeURIComponent(code)}`),
    onSuccess: async (answer) => {
      if (!answer.found) {
        setScanMiss(answer.code);
        return;
      }
      setScanMiss(null);
      /*
       * Through the menu's own product, not the scan's answer.
       *
       * The scan says which product; everything after that — its questions, its
       * variants, whether it can be sold at all — is what the menu already
       * knows, and routing a scan down a second path would be a second place
       * those answers could differ. A code for something not on this till's
       * menu reads as a miss, which is the honest answer: it is not for sale
       * here.
       */
      const product = (products.data?.products ?? []).find(
        (p) => p.id === answer.found?.productId,
      );
      if (!product) {
        setScanMiss(answer.code);
        return;
      }
      await tap(product);
    },
    onError: () => setScanMiss("that"),
  });

  useEffect(() => {
    const key = (event: KeyboardEvent) => {
      // Somebody is typing into something. A scanner aimed at a field is a
      // person filling that field in, which is the barcode column in the
      // catalogue and not a sale.
      const target = event.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.isContentEditable)
      ) {
        return;
      }

      const now = Date.now();
      // A gap means a new code. Eighty milliseconds is slower than any scanner
      // and faster than any hand — a person typing resets the buffer on every
      // character, which is what stops a keyboard ringing things up.
      if (now - scanned.current.at > 80) scanned.current.chars = "";
      scanned.current.at = now;

      if (event.key === "Enter") {
        const code = scanned.current.chars;
        scanned.current.chars = "";
        // Four is short for a barcode and long enough that two stray keys
        // before an Enter cannot reach the server.
        if (code.length >= 4) lookUp.mutate(code);
        return;
      }
      // One printable character. Shift, Tab and the function keys are not part
      // of a code, and a scanner sends none of them.
      if (event.key.length === 1) scanned.current.chars += event.key;
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  });

  const cannotSell = (product: Product): string | null => {
    if (product.externalCheckoutUrl) {
      return "sold through its own checkout, not the till";
    }
    if (!product.variants[0]) return "nothing to sell — it has no variant";
    return null;
  };

  /** Start choosing, or ring it straight through if nothing is asked. */
  const tap = async (product: Product) => {
    /*
     * Said out loud rather than doing nothing.
     *
     * A tile that silently ignores a tap is the worst thing on a till: the
     * person presses it again, then harder, then decides the product is
     * broken. Both reasons a product cannot be rung are now named on the tile
     * itself and repeated here if somebody taps anyway.
     */
    const refuse = cannotSell(product);
    if (refuse) {
      setProblem(`${product.name}: ${refuse}`);
      return;
    }
    setProblem(null);

    const variant = product.variants[0];
    if (!variant) return;

    /*
     * Everything is checked before a ticket exists.
     *
     * Opening one first meant every refused tap left an empty ticket behind,
     * and those pile up in the held strip as T1-2, T1-3, T1-4 — sales that were
     * never made, which somebody then has to work out how to get rid of. A
     * ticket is a sale; it should not exist until something is on it.
     */
    /*
     * What this product asks, out of the whole menu's worth of questions.
     *
     * One list for everything rather than a request per product, which is what
     * makes a dark terminal able to sell anything rather than only the things
     * it happened to have rung up already.
     */
    const groups = (questions.data?.groups ?? []).filter((g) =>
      g.productIds?.includes(product.id),
    );

    /*
     * A question nobody can answer.
     *
     * Somebody makes a question, attaches it, and adds the choices later. In
     * between, opening the chooser showed a heading with no buttons and a
     * disabled Add, which is a dead end with no explanation. Named instead, and
     * pointed at the screen that fixes it.
     */
    const empty = groups.find(
      (g) => g.minChoices > 0 && g.modifiers.length === 0,
    );
    if (empty) {
      setProblem(
        `"${empty.name}" has no choices yet, so this cannot be rung up. Add them under POS questions.`,
      );
      return;
    }

    /*
     * A sale that is already paid is finished, and the next tap starts another.
     *
     * The paid panel offers "Next sale", and a counter does not press it: the
     * queue is moving and the cashier taps the next customer's first item. That
     * used to post a line to the closed ticket, which the server refused — so
     * the till did nothing visible and wrote a 400 to a console nobody at a
     * counter is reading. Tapping a product *is* starting the next sale, so
     * this treats it as one.
     */
    if (tender.data || queuedSale) {
      tender.reset();
      setQueuedSale(null);
      // A new sale is a new name, or the server answers the next customer with
      // the last one's order.
      tenderOp.current = {};
      endSale();
      setLocal(null);
    }

    /*
     * The ticket is named here, whether or not anything answers.
     *
     * Online the server takes the name and opens it; offline the same call goes
     * in the queue and opens the same ticket when the connection comes back. It
     * is the one decision that lets both paths be the same sale rather than two
     * that have to be reconciled.
     */
    let id = tender.data || queuedSale ? null : (ticketId ?? local?.id ?? null);
    if (!id) {
      id = crypto.randomUUID();
      const body = {
        id,
        // The type this till is set to, and the count only where the type asks
        // for one. Sent by name on the queue as well as online, so a sale rung
        // through an outage is rung under the same thing it would have been.
        orderType: servingNow?.id,
        guests: wantsGuests ? Number(guests) : undefined,
        tableIds: table ? [table.id] : undefined,
        // Which till opened it. Without this every terminal called itself T1
        // and two of them minted the same names for different sales.
        terminalId: terminalName(),
        operationId: id,
      };
      try {
        await openTicket.mutateAsync({
          id,
          orderType: servingNow?.id,
          guests: wantsGuests ? Number(guests) : undefined,
          tableIds: table ? [table.id] : undefined,
        });
      } catch (error) {
        if (isRefusal(error)) throw error;
        await keepForLater({
          path: "/api/pos/tickets",
          method: "POST",
          body,
          localTicketId: id,
        });
        const held: LocalTicket = {
          id,
          number: mintNumber(
            terminalName(),
            Date.now(),
            (await pending(store)).length,
          ),
          lines: [],
          paidCents: null,
        };
        setLocal(held);
        await holdTicket(store, held);
      }
    }

    // Straight through only when there is nothing to ask. More than one
    // variant is a question — which size — and ringing the first one through
    // silently is how a large goes out at a small's price.
    if (groups.length === 0 && product.variants.length === 1) {
      addLine.mutate({
        ticketId: id,
        product,
        variantId: variant.id,
        modifiers: [],
      });
      return;
    }
    setChoosing({ ticketId: id, product, groups });
  };

  /**
   * Send what the kitchen has not got.
   *
   * No operation id and nothing optimistic. Firing is idempotent by
   * construction — the server sends the difference between what is on the line
   * and what has already gone — so a second press after a reply that never
   * arrived writes nothing, and a server that writes nothing is a better
   * guarantee than a name the terminal has to remember.
   */
  const sendToKitchen = useMutation({
    mutationFn: () =>
      api<{ chit: { quantity: number; name: string }[] }>(
        `/api/pos/tickets/${ticketId}/fire`,
        {
          method: "POST",
          body: JSON.stringify({ terminalId: terminalName() }),
        },
      ),
    onSuccess: () => {
      client.invalidateQueries({ queryKey: ["pos", "ticket", ticketId] });
    },
  });

  /*
   * One sale, from whichever of the two knows about it.
   *
   * The server's copy while it can be reached, the terminal's while it cannot.
   * The screen below does not care which, and that is deliberate: a separate
   * offline layout is a second screen to keep right, and the one somebody uses
   * in an outage is the one nobody has practised on.
   */
  const offline = local !== null;
  const total = offline
    ? ticketTotal(local)
    : (ticket.data?.totals?.totalCents ?? 0);
  /*
   * A service charge is never shown for a queued sale.
   *
   * The rate comes from the business's settings and the base from the server's
   * view of the basket, neither of which a terminal has while it is offline. A
   * figure invented locally would be a different number from the one the bill
   * is finally priced at, and the customer would have been shown the wrong one.
   */
  const serviceChargeCents = offline
    ? 0
    : (ticket.data?.totals?.serviceChargeCents ?? 0);

  /** A table that complains ends with somebody removing it. */
  const removeCharge = useMutation({
    mutationFn: () =>
      api(`/api/pos/tickets/${ticketId}/service-charge`, {
        method: "PUT",
        body: JSON.stringify({ on: false }),
      }),
    onSuccess: () => ticket.refetch(),
  });
  const lines: Line[] = offline
    ? local.lines.map((line, i) => ({
        id: `local-${i}`,
        name: line.name,
        quantity: line.quantity,
        unitPriceCents:
          line.unitPriceCents +
          line.modifiers.reduce((sum, m) => sum + m.priceCents, 0),
        modifiers: line.modifiers,
        note: line.note ?? null,
        // Nothing queued has reached a kitchen, by definition.
        firedQuantity: 0,
      }))
    : (ticket.data?.lines ?? []);

  /** What the bar says beside the total: three items, not three lines. */
  const items = lines.reduce((count, line) => count + line.quantity, 0);

  /*
   * What the kitchen has not been told about yet.
   *
   * Per line and summed, because a line of four with two sent has two
   * outstanding — the number a server needs is "two drinks to make", not
   * "something on this ticket is new".
   *
   * Offline it is zero and the button is not drawn: firing is telling somebody
   * in another room, and a terminal that cannot reach the server cannot do it.
   * Queuing it would be worse than refusing — the queue drains when the network
   * comes back, which at a counter is after the customer has left.
   */
  const servedBy = offline
    ? null
    : (sellableTypes.find(
        (row) => row.code === ticket.data?.ticket.orderType,
      ) ?? servingNow);
  /*
   * Money first sends nothing before the money is in: the tender sends it the
   * moment it is paid, and the server refuses a Send before then. So the
   * button is not drawn, rather than drawn to be refused.
   */
  const kitchenListens =
    servedBy?.firesToKitchen === true && servedBy?.prepaid !== true;
  /** Who the sale is for has to be known before the money is taken. */
  const needsCustomer = servedBy?.requiresCustomer === true && !offline;

  /** Whether the question stands between this sale and the menu. */
  const gate = servingGate({
    prompt: till.data?.settings.servingPrompt ?? null,
    waysOfSelling: sellableTypes.length,
    /*
     * Two requests, and neither answer can be guessed at.
     *
     * `isLoading` is a first fetch still in flight with nothing cached. One
     * that has failed is not loading, so an offline till falls through to the
     * usual way of selling rather than waiting for something that is not
     * coming.
     */
    stillAsking: till.isLoading || servingTypes.isLoading,
    answered,
    onTheTill: ticketId !== null,
    finished: Boolean(tender.data || queuedSale),
  });
  const askingNow = gate === "ask";

  /*
   * Ask which table, before the items.
   *
   * Only where there is a room to choose from — a business that ticked the box
   * and never drew a floor plan has nothing to be asked — and only for a sale
   * not yet started: a bill already open was seated when it was opened, or is
   * seated from the room.
   */
  const asksTable = servingNow?.showsTableSelection === true;
  const room = useQuery({
    queryKey: ["pos", "floors"],
    enabled: asksTable || servedBy?.showsTableSelection === true,
    queryFn: () =>
      api<{
        floors: {
          id: string;
          name: string;
          tables: {
            id: string;
            name: string;
            active: boolean;
            sale: { ticketId: string } | null;
          }[];
        }[];
      }>("/api/pos/floors"),
  });
  const roomTables = (room.data?.floors ?? []).flatMap((f) =>
    f.tables.filter((t) => t.active),
  );
  /*
   * And moving one: a party that changes tables, or a bill opened before the
   * room was drawn, which the server will not ring anything onto until it is
   * seated.
   */
  const moveTable = useMutation({
    mutationFn: (tableId: string) =>
      api(`/api/pos/tickets/${ticketId}/tables`, {
        method: "PUT",
        body: JSON.stringify({ tableIds: [tableId] }),
      }),
    onSuccess: () => {
      setProblem(null);
      client.invalidateQueries({ queryKey: ["pos", "floors"] });
    },
  });
  /** The tables the sale on the till is sitting at, by name. */
  const seatedAt = roomTables
    .filter((row) => ticketId !== null && row.sale?.ticketId === ticketId)
    .map((row) => row.name);
  const pickingTable =
    gate === "sell" &&
    asksTable &&
    roomTables.length > 0 &&
    table === null &&
    ticketId === null &&
    local === null &&
    !(tender.data || queuedSale);
  const toFire = kitchenListens
    ? lines.reduce(
        (count, line) =>
          count + Math.max(0, line.quantity - (line.firedQuantity ?? 0)),
        0,
      )
    : 0;

  if (products.isLoading) return <Loading />;
  if (products.error) return <ErrorNote error={products.error} />;

  return (
    /*
     * Two arrangements of one screen, and the small one is the one that
     * decided the design.
     *
     * **Below 64rem** — every phone, and a tablet held upright — the menu is
     * the page and the sale is a sheet anchored to the bottom edge, with a bar
     * across the foot that never leaves: the total, what is waiting to send,
     * and the button that takes the money. That bar is the whole point. Before
     * it, the sale sat *underneath* the menu in the flow, so the total and the
     * button that takes the money were a menu's height down the page — six
     * hundred pixels on a sixteen-item board, twelve hundred on a sandwich
     * shop's, and further every time somebody publishes a product. A till
     * where the amount to charge is off the bottom of the screen is not a till.
     *
     * **At 64rem and above** — a tablet on its side on a counter, and a
     * monitor — there is room for both at once, so the sale is a column beside
     * the menu, the bar is not drawn, and nothing has to be opened. That is
     * not a phone layout stretched: a counter tablet is a fixed device worked
     * with two hands, and hiding the ticket behind a tap there would cost a
     * press per customer for space that is already there.
     *
     * The markup is the same either way and lives in one place. Two layouts
     * means two ticket panels, and a defect in the one nobody develops on.
     */
    <Page className="till lg:min-h-0 lg:flex-1">
      {/*
        Rehearsal mode, said on the screen somebody is standing at.

        Not on the settings screen only: the person ringing a sale is not the
        person who turned it on, and a till that looks exactly like a working
        till while posting nothing is the one way this feature can hurt a
        business. It is the first thing on the page and it stays there.
      */}
      {till.data?.settings.sandbox ? (
        <Warning>
          Rehearsing — nothing rung up here reaches the books, the stock or the
          takings, and receipts print saying so.
        </Warning>
      ) : null}
      {/*
        The two columns are a block inside the page rather than the page
        itself. `Page` is a flex column, so a screen that put its own `grid`
        on the same element would be asking two display utilities to agree —
        and which one wins is decided by the order Tailwind emits them, not by
        the order they are written.
      */}
      {/*
        Asked before the menu, where the business asked to be asked first.

        One card and nothing else: a question with the till behind it is a
        question somebody answers by reaching past it, and the whole point of
        this flow is that the answer is known before anything is rung.

        The held tickets are here too, because this screen stands between a
        counter and a sale that is already open — and sending somebody to a
        question they have already answered, with no way back to the bill they
        meant to pick up, is how a flow like this gets switched off again.
      */}
      {gate === "wait" ? <Loading /> : null}
      {askingNow ? (
        <Card>
          <SectionHeading>How is this served?</SectionHeading>
          <div className="mt-3 grid grid-cols-2 gap-(--gap-stack) sm:grid-cols-3">
            {sellableTypes.map((row) => (
              <Button
                key={row.id}
                variant={row.isDefault ? "primary" : "secondary"}
                className="py-6 text-base"
                onClick={() => {
                  setServing(row);
                  setAnswered(true);
                }}
              >
                {row.name}
              </Button>
            ))}
          </div>
          {open.data?.tickets.filter(
            (held) => held.lines > 0 && !held.awaitingClose,
          ).length ? (
            <div className="mt-4">
              <span style={muted}>or pick up a bill already open</span>
              <div className="mt-2 flex flex-wrap gap-(--gap-toolbar)">
                {open.data.tickets
                  .filter((held) => held.lines > 0 && !held.awaitingClose)
                  .map((held) => (
                    <Button
                      key={held.id}
                      variant="secondary"
                      onClick={() => {
                        setTicketId(held.id);
                        // It was rung under something already, so there is
                        // nothing left to ask.
                        setAnswered(true);
                      }}
                    >
                      {held.number}
                    </Button>
                  ))}
              </div>
            </div>
          ) : null}
        </Card>
      ) : null}
      {pickingTable ? (
        <Card>
          <SectionHeading>Which table?</SectionHeading>
          <div className="mt-3 grid grid-cols-2 gap-(--gap-stack) sm:grid-cols-4">
            {roomTables.map((row) => (
              <Button
                key={row.id}
                // A taken table is still offered: a second bill on table six
                // is a party that asked to pay separately, and the room is
                // where the first one is found.
                variant={row.sale ? "secondary" : "primary"}
                className="py-6 text-base"
                onClick={() => setTable({ id: row.id, name: row.name })}
              >
                {row.name}
              </Button>
            ))}
          </div>
          {/* Not sitting down after all: the other ways, one tap each. */}
          {sellableTypes.some((row) => !row.showsTableSelection) ? (
            <div className="mt-4 flex flex-wrap gap-(--gap-toolbar)">
              <span style={muted}>or</span>
              {sellableTypes
                .filter((row) => !row.showsTableSelection)
                .map((row) => (
                  <Button
                    key={row.id}
                    variant="secondary"
                    onClick={() => setServing(row)}
                  >
                    {row.name}
                  </Button>
                ))}
            </div>
          ) : null}
        </Card>
      ) : null}
      {/*
        Hidden rather than unmounted while the question is up, or while the two
        requests behind it are still in flight.

        Unmounting takes the basket, the keypad's own state and every open
        query down with it, so a counter that answered the question would be
        looking at a till rebuilt from nothing — and `hidden` is
        `display: none`, which takes it out of the reading order as well as off
        the screen rather than leaving it reachable by a keyboard.
      */}
      <div
        /*
         * A space before the `${`, and it is load-bearing.
         *
         * Tailwind finds classes by scanning this file for candidates, and a
         * candidate ends where the run of characters ends. Written with the
         * interpolation touching the bracket, the scanner read
         * `lg:grid-cols-[2fr_minmax(0,1fr)]${...` as one token, failed to parse
         * it and emitted **no rule for it at all** — while the class name still
         * reached the browser in the markup, because that is built at runtime.
         *
         * So the till's two columns collapsed into one: the menu, and the sale
         * panel underneath it with `lg:sticky` holding it over the top. Every
         * product on the menu was behind it. The screen looked plausible in a
         * screenshot and no test could see it, because nothing about the source
         * is wrong — the missing thing is a rule that was never generated.
         */
        /*
         * The row is bounded as well as the columns.
         *
         * A grid with one implicit row sizes that row to its tallest item, so
         * a container 526px tall held a 1100px row and the sale column hung
         * out of the bottom of it — `align-items: stretch` stretches an item
         * to the row, and the row had already grown. `minmax(0,1fr)` is what
         * makes the row the container instead.
         */
        className={`grid gap-(--gap-stack) lg:min-h-0 lg:flex-1 lg:grid-cols-[2fr_minmax(0,1fr)] lg:grid-rows-[minmax(0,1fr)] ${gate === "sell" && !pickingTable ? "" : "hidden"}`}
      >
        {/* Room at the foot for the bar, which is lifted out of the flow and
            would otherwise cover the last row of the menu. On a counter the
            menu scrolls inside its own column instead, so the sale beside it
            never leaves the screen. */}
        <div className="pb-44 lg:min-h-0 lg:overflow-y-auto lg:pb-0">
          {/*
          No heading of its own. The shell prints one above every screen from
          the navigation, so a module that writes its own says "POS" twice in
          a column — and the second one is a line of a small screen's height
          spent on a word already on it.
        */}
          {/*
          Only on the wide layout, where there is no bar.

          Both things it says — what is waiting to send and whether a drawer is
          open — are on the bar at the foot of a small screen, and a line of a
          phone's height spent repeating them is a line not spent on the menu.
        */}
          <div className="mb-3 hidden items-center justify-between lg:flex">
            {/*
            Said out loud, because a till that is quietly queueing looks exactly
            like a till that is working — until somebody closes the tab.
          */}
            <span style={muted}>
              {waiting > 0
                ? `Offline · ${waiting} change${waiting === 1 ? "" : "s"} waiting to send`
                : ""}
            </span>
            <span style={muted}>
              {drawer.data?.drawer
                ? drawer.data.expectedCents === null
                  ? `Drawer open · ${terminalName()}`
                  : `Drawer open · ${money(drawer.data.expectedCents)} cash`
                : "No drawer open — sales still work"}
            </span>
          </div>

          {open.data?.tickets.length ? (
            <div className="mb-3 flex flex-wrap gap-(--gap-toolbar)">
              {open.data.tickets
                .filter((held) => held.lines > 0 || held.id === ticketId)
                .map((held) =>
                  held.awaitingClose ? (
                    /*
                     * Paid, and still out. Nothing can go on it, so it is not
                     * picked up — it is ended, when the driver is back or the
                     * table has gone.
                     */
                    <Button
                      key={held.id}
                      variant="secondary"
                      needs={{ pos: ["sell"] }}
                      disabled={endPaid.isPending}
                      onClick={() => endPaid.mutate(held.id)}
                    >
                      {held.number}
                      <span style={muted}> · paid — tap to end it</span>
                    </Button>
                  ) : (
                    <button
                      key={held.id}
                      type="button"
                      onClick={() => setTicketId(held.id)}
                      className="rounded border px-3 py-2 text-sm"
                      style={held.id === ticketId ? chosen : raised}
                    >
                      {held.number}
                      {held.id === ticketId ? (
                        // Otherwise the only thing that changes when you press it is
                        // a heading on the far side of the screen, and it reads as a
                        // button that does nothing.
                        <span style={muted}> · on the till</span>
                      ) : null}
                    </button>
                  ),
                )}
            </div>
          ) : null}
          {endPaid.error ? <ErrorNote error={endPaid.error} /> : null}

          {/*
          Stuck to the top of the menu rather than scrolling away with it.

          On a small screen the menu is several screens long, so a refusal
          written above it is a refusal somebody scrolled past two products
          ago — and the tap that caused it did nothing visible, which is the
          one thing a till must never do.
        */}
          {/*
          Before the first item, not at the tender. A counter that does not
          know its province quoted a Montreal customer GST alone and only
          refused once the cash was in hand.
        */}
          {till.data?.placeProblem ? (
            <div className="mb-3">
              <Warning>
                {till.data.placeProblem.charAt(0).toUpperCase() +
                  till.data.placeProblem.slice(1)}
                .
              </Warning>
            </div>
          ) : null}
          {problem || addLine.error || isRefusal(openTicket.error) ? (
            <div className="sticky top-0 z-30 mb-3 py-1" style={raised}>
              {/* The host's Warning takes no role here, so the wrapper is
                  the alert: the tap that caused it moved nothing else. */}
              {problem ? (
                <div role="alert">
                  <Warning>{problem}</Warning>
                </div>
              ) : null}
              {/* The add itself can fail — no stock, a closed ticket — and used
                to fail in silence. */}
              {addLine.error ? <ErrorNote error={addLine.error} /> : null}
              {/* Only a refusal. A tap that could not reach the server opened
                the ticket on the terminal instead and left this set, so showing
                every failure here would put an error over a sale that is fine.
                A refused open — the till closed, the ticket already finished —
                is the one nothing else reports: `tap` rethrows it into a
                promise nobody is holding, and the tile looks ignored. */}
              {isRefusal(openTicket.error) ? (
                <ErrorNote error={openTicket.error} />
              ) : null}
            </div>
          ) : null}

          {/*
          The one gutter that is not a toolbar's. These are the large targets
          the whole module is shaped around, and the gap between them is what
          stops a mis-tap ringing up the wrong thing — the same argument the
          line rows make for having a gap as well as a floor.
        */}
          {products.data?.products.length ? (
            <div className="grid grid-cols-2 gap-(--gap-stack) sm:grid-cols-3 lg:grid-cols-4">
              {products.data.products.map((product) => (
                <button
                  key={product.id}
                  type="button"
                  onClick={() => tap(product)}
                  // Tiles, not rows: a finger is not a mouse and nobody is aiming.
                  className="rounded border p-4 text-left"
                  // A dashed border, not opacity: dimming the whole tile pushed
                  // its text below readable contrast, and the tile already says
                  // in words why it cannot be sold.
                  style={
                    cannotSell(product)
                      ? { ...raised, borderStyle: "dashed" }
                      : raised
                  }
                >
                  <span className="block text-base font-medium">
                    {product.name}
                  </span>
                  <span style={muted}>
                    {cannotSell(product) ?? money(rings(product.variants[0]))}
                  </span>
                </button>
              ))}
            </div>
          ) : (
            <Empty title="Nothing to sell yet">
              Publish something in{" "}
              <a className="link" href="/shop-products">
                Shop &rarr; Products
              </a>{" "}
              and it appears here.
            </Empty>
          )}
        </div>

        <div
          id="the-sale"
          /*
          No spacing utility here, and no `display` one either beyond the two
          below. The rhythm belongs to the wrapper inside: this element's class
          list switches between `hidden`, `lg:block` and a fixed sheet, and a
          third display utility in that set lets `lg:block` quietly win on the
          wide layout. The wrapper is a plain flex column at every width and
          owns both the gap and the height.
        */
          /*
            No longer sticky on the wide layout, because there is nothing for
            it to stick to: the screen fills the height the shell gives it and
            each column scrolls inside itself, so this column never moves.
            Sticky was answering a page scroll that does not happen here.
          */
          className={`lg:min-h-0 ${
            showing
              ? "till-sheet fixed inset-x-0 bottom-0 z-40 max-h-[80vh] overflow-y-auto border-t p-3 pb-44 lg:static lg:max-h-none lg:overflow-visible lg:border-0 lg:p-0"
              : "hidden lg:block"
          }`}
        >
          {/*
            Bounded to the screen on a counter tablet, because the money must
            not be below the fold.

            A tablet on its side is 768px tall and this column had grown to
            1124px: the lines, then the service charge, then the total, then
            the tender keys, then the button that takes the money — which
            ended up 356px off the bottom of the screen with nothing to open
            and no bar drawn, because the bar belongs to the small layout. The
            first thing anybody would do is scroll a till to find the Cash
            button, every sale, for ever.

            **Inherited, not measured.** Two goes at this subtracted something
            from `100dvh` — first a constant, then the column's own distance
            from the top of the page, written to a custom property by an
            effect. Both were answering a question with the wrong frame of
            reference: the page does not scroll here at all. The shell is a
            `100dvh` column of header, screen and footer, the screen is the
            scroller, and `100dvh` is therefore the window rather than the
            room this screen has. Subtracting a *document* offset from it
            produced a card that was both too tall and right by accident on
            whichever machine the number came from — which is why the browser
            walk reported the same 851px before the measurement and after it.

            So nothing here measures anything. The screen takes the height the
            shell already hands down the flex chain, the two columns fill it,
            and each scrolls inside itself — the menu in its column, the lines
            in this card, with the drawer pinned under it and the button that
            takes the money pinned to the card's own foot.
          */}
          {/*
            A wrapper, because the element above cannot be a flex column.

            Its class list switches between `hidden`, `lg:block` and a fixed
            sheet, and a fourth display utility in that set lets `lg:block`
            win on the wide layout — the note on it says so. So the column's
            height arrives here instead: the card takes what is left and
            scrolls, and the drawer keeps its own height at the foot.
          */}
          <div className="flex flex-col gap-(--gap-stack) lg:h-full lg:min-h-0">
            <Card className="flex flex-col lg:min-h-0 lg:flex-1 lg:overflow-y-auto">
              <SectionHeading>
                {local?.number ?? ticket.data?.ticket.number ?? "New sale"}
              </SectionHeading>

              {/*
              How this sale is served.

              Shown only when there is more than one way to sell, so a counter
              that has never configured anything sees the screen it saw before.
              The row is here in both flows — `first` shows it over the keypad
              as well, and this stays as the thing that says what was chosen
              and lets it be changed until the first line opens the sale.

              Locked from then on: the way is sent with the ticket, and no
              route changes it on an open one.
            */}
              {asksServing ? (
                <div className="mt-2 flex flex-wrap gap-(--gap-toolbar)">
                  {sellableTypes.map((row) => (
                    /*
                     * The sale's own way once it is open, not the screen's.
                     *
                     * The way is sent when the ticket opens and nothing changes
                     * it afterwards, so a bill picked up from the list lit
                     * "Counter" over an eat-in sale, and pressing another way
                     * moved the highlight and changed nothing on the bill. Once
                     * there is a ticket the row says what it was rung under and
                     * holds still.
                     */
                    <Button
                      key={row.id}
                      variant={
                        row.id === (servedBy ?? servingNow)?.id
                          ? "primary"
                          : "secondary"
                      }
                      aria-pressed={row.id === (servedBy ?? servingNow)?.id}
                      disabled={Boolean(tender.data || queuedSale || ticketId)}
                      onClick={() => setServing(row)}
                    >
                      {row.name}
                    </Button>
                  ))}
                </div>
              ) : null}

              {table && !ticketId ? (
                <p className="mt-2 text-sm">
                  {table.name}{" "}
                  <button
                    type="button"
                    className="underline"
                    style={muted}
                    onClick={() => setTable(null)}
                  >
                    change
                  </button>
                </p>
              ) : null}

              {ticketId &&
              !tender.data &&
              servedBy?.showsTableSelection === true &&
              roomTables.length > 0 ? (
                <Field
                  label="Table"
                  hint={
                    /*
                     * Where it is now. The box only ever said "Move to…", so a
                     * bill picked up from the list gave no sign of which table
                     * it was on, and the one way to find out was the room.
                     */
                    seatedAt.length > 0
                      ? `At ${seatedAt.join(", ")}.`
                      : "Not at a table yet."
                  }
                >
                  <Select
                    needs={{ pos: ["sell"] }}
                    value=""
                    disabled={moveTable.isPending}
                    onChange={(e) =>
                      e.target.value && moveTable.mutate(e.target.value)
                    }
                  >
                    <option value="">Move to…</option>
                    {roomTables.map((row) => (
                      <option key={row.id} value={row.id}>
                        {row.name}
                      </option>
                    ))}
                  </Select>
                  {moveTable.error ? (
                    <ErrorNote error={moveTable.error} />
                  ) : null}
                </Field>
              ) : null}

              {needsCustomer && ticketId && !tender.data ? (
                <CustomerPicker
                  ticketId={ticketId}
                  customer={ticket.data?.customer ?? null}
                  onChange={() => ticket.refetch()}
                />
              ) : null}

              {wantsGuests ? (
                <Field label="How many">
                  <Input
                    inputMode="numeric"
                    value={guests}
                    placeholder="2"
                    disabled={Boolean(tender.data || queuedSale)}
                    onChange={(event) => setGuests(event.target.value)}
                  />
                </Field>
              ) : null}

              {/*
              Grows, and lets the card around it scroll.

              The card is the scroller on a counter, with `min-h-0` on it —
              a flex child will not shrink below its content without that, so
              `overflow-y-auto` alone does nothing and the column grows past
              the screen exactly as it did before.
            */}
              <div className="mt-3 flex flex-1 flex-col gap-(--gap-toolbar)">
                {/*
              Said in words, not in a `title`.

              The reason each line refuses to be corrected used to live in a
              tooltip, which is a thing you get by resting a mouse pointer on
              something. There is no pointer on a till: on every device this
              module is built for, that sentence could not be reached at all,
              so the row simply did nothing and did not say why.
            */}
                {offline && lines.length > 0 ? (
                  <p className="text-sm" style={muted}>
                    Corrections need the connection back — selling and taking
                    cash do not.
                  </p>
                ) : null}
                {/*
                A scan that matched nothing, said on the screen.

                The common case rather than an error: somebody at a counter
                scans a loyalty card, a delivery note, a book, the back of their
                hand. Twenty times a day. Silence makes the till look broken; a
                red banner makes it look broken and alarming. One muted line,
                gone on the next scan or a tap.
              */}
                {scanMiss ? (
                  <button
                    type="button"
                    className="py-2 text-left text-sm"
                    style={muted}
                    onClick={() => setScanMiss(null)}
                  >
                    Nothing on this till matches that barcode. Tap to dismiss.
                  </button>
                ) : null}
                {lines.length === 0 ? (
                  <p style={muted}>Nothing rung up.</p>
                ) : (
                  lines.map((line) => (
                    <div key={line.id} className="border-b py-1 text-sm">
                      {/*
                    The whole row is the button. Correcting a mistake is done in
                    front of a customer who is watching, and hunting for a small
                    icon at the end of a line is the part that takes the time.

                    Offline it does nothing, and says so rather than failing:
                    a void, a discount and a comp all need somebody's permission
                    checked and a row written where everybody can see it, and a
                    terminal on its own can do neither.
                  */}
                      {/*
                    The row is the target, and the target is a finger.

                    It was twenty pixels tall — under even the 24 that WCAG 2.2
                    asks at AA — with the next line's row stacked straight
                    against it, and pressing it is how a line gets voided,
                    discounted or given away. A mis-tap here is the only one on
                    this screen that costs money, so it is the one target that
                    gets a floor and a gap rather than the floor alone.
                  */}
                      <button
                        type="button"
                        className="flex w-full items-center justify-between gap-(--gap-toolbar) py-1 text-left text-base"
                        disabled={offline}
                        title={
                          offline
                            ? "Corrections need the connection back"
                            : "Void, discount or comp"
                        }
                        onClick={() =>
                          setCorrecting({
                            id: line.id,
                            name: line.name,
                            amountCents: line.unitPriceCents * line.quantity,
                          })
                        }
                      >
                        <span>
                          {line.quantity} × {line.name}
                          {/*
                        Which of them the kitchen has not got.

                        Only the shortfall, and only where there is one: a line
                        wholly sent says nothing, because a badge on every line
                        is a badge nobody reads. Said in words rather than a
                        colour — a pass is read at arm's length and a dot is not
                        a sentence.
                      */}
                          {kitchenListens &&
                          line.quantity > (line.firedQuantity ?? 0) ? (
                            <span className="ml-2 text-sm" style={muted}>
                              {line.quantity - (line.firedQuantity ?? 0)} to
                              send
                            </span>
                          ) : null}
                        </span>
                        <span>
                          {money(line.unitPriceCents * line.quantity)}
                        </span>
                      </button>
                      {line.modifiers?.map((m) => (
                        <div key={m.name} className="pl-4" style={muted}>
                          {m.name}
                          {m.priceCents !== 0 ? ` ${money(m.priceCents)}` : ""}
                        </div>
                      ))}
                      {line.note ? (
                        <div className="pl-4 font-medium">{line.note}</div>
                      ) : null}
                    </div>
                  ))
                )}
              </div>

              {/*
          A mandatory service charge, above the total and never hidden in it.
          
          With the wording the customer was shown, because in at least one of
          our markets the charge is lawful only once disclosed — and because a
          line somebody can read is the difference between a charge and a
          surprise. Removing it is a manager's job, which is why the control
          says which permission it needs.
        */}
              {serviceChargeCents > 0 ? (
                <div className="mt-3 border-t pt-2">
                  <div className="flex items-baseline justify-between">
                    <span className="text-base">Service charge</span>
                    <span className="text-base">
                      {money(serviceChargeCents)}
                    </span>
                  </div>
                  {ticket.data?.serviceChargeNote ? (
                    <p className="mt-1 text-sm" style={muted}>
                      {ticket.data.serviceChargeNote}
                    </p>
                  ) : null}
                  <Button
                    needs={{ pos: ["manage"] }}
                    className="mt-1"
                    onClick={() => removeCharge.mutate()}
                  >
                    Take the service charge off
                  </Button>
                  {removeCharge.error ? (
                    <ErrorNote error={removeCharge.error} />
                  ) : null}
                </div>
              ) : null}

              {/*
          The total, in the same place whatever else is happening. It is the
          only number a customer asks about.
        */}
              <div className="mt-4 flex items-baseline justify-between border-t pt-3">
                <span className="text-base">Total</span>
                <span className="text-3xl font-semibold">{money(total)}</span>
              </div>

              {lines.length > 0 && !offline ? (
                <button
                  type="button"
                  className="mt-1 w-full text-left text-base underline"
                  style={muted}
                  onClick={() => setCorrecting("whole")}
                >
                  Void, discount or comp the whole sale
                </button>
              ) : null}

              {/*
              Joining this bill to another one.

              A list, never a box to type a number into: a dining room has a
              dozen bills open and the person asking is holding two menus. The
              number they half-remember is how the wrong table gets somebody
              else's lunch.

              Offered whether or not anything is rung on this one — a table
              opened for a party that is moving off the bar is the ordinary case,
              and it has nothing on it yet by definition.
            */}
              {ticketId && !offline ? (
                <button
                  type="button"
                  className="mt-1 w-full text-left text-base underline"
                  style={muted}
                  onClick={() => setJoining(true)}
                >
                  Join another bill to this one
                </button>
              ) : null}

              {joining && ticketId ? (
                <Dialog
                  title="Which bill is moving here?"
                  open
                  onClose={() => setJoining(false)}
                >
                  <p className="text-sm" style={muted}>
                    Its items, notes and anything already with the kitchen come
                    across. The bill it came from closes, keeping its number so
                    somebody can still ask where it went.
                  </p>
                  {mergeable.error ? (
                    <ErrorNote error={mergeable.error} />
                  ) : null}
                  {mergeable.data && mergeable.data.tickets.length === 0 ? (
                    <p className="mt-2" style={muted}>
                      No other bill is open.
                    </p>
                  ) : null}
                  <div className="mt-2 flex flex-col gap-(--gap-toolbar)">
                    {(mergeable.data?.tickets ?? []).map((other) => (
                      <Button
                        key={other.id}
                        variant="secondary"
                        className="w-full py-3 text-left"
                        needs={{ pos: ["sell"] }}
                        disabled={join.isPending}
                        onClick={() => join.mutate(other.id)}
                      >
                        {other.label ?? other.number}
                        {other.guests ? ` · ${other.guests} covers` : ""}
                        {other.terminalId ? ` · ${other.terminalId}` : ""}
                      </Button>
                    ))}
                  </div>
                  {join.error ? <ErrorNote error={join.error} /> : null}
                </Dialog>
              ) : null}

              {/*
            Send, above the money and only where a kitchen is listening.

            Above, because at a table it happens first and several times:
            starters, then mains, then the bill. A button under the tender keys
            would be below the fold on a phone on exactly the sale that needs it
            most.

            It is not drawn at all once there is nothing outstanding, rather than
            drawn and disabled. A till is read in a second between customers, and
            a greyed-out control is a question — did I send it, or can I not? —
            where its absence is an answer. The count is on the button because
            that is what the server will shout back.
          */}
              {toFire > 0 ? (
                <Button
                  variant="secondary"
                  className="mt-3 w-full py-4 text-base"
                  needs={{ pos: ["sell"] }}
                  disabled={sendToKitchen.isPending}
                  onClick={() => sendToKitchen.mutate()}
                >
                  {sendToKitchen.isPending
                    ? "Sending…"
                    : `Send ${toFire} to the kitchen`}
                </Button>
              ) : null}
              {sendToKitchen.error ? (
                <ErrorNote error={sendToKitchen.error} />
              ) : null}

              {/*
            How it was paid, chosen before the amount, because it decides
            whether there is an amount to enter at all. Two buttons rather than
            a dropdown: a counter is one-handed and in a hurry.
          */}
              <div className="mt-3 grid grid-cols-2 gap-(--gap-toolbar)">
                <Button
                  variant={method === "cash" ? "primary" : "secondary"}
                  aria-pressed={method === "cash"}
                  className="py-4 text-base"
                  onClick={() => setMethod("cash")}
                >
                  Cash
                </Button>
                <Button
                  variant={method === "card" ? "primary" : "secondary"}
                  aria-pressed={method === "card"}
                  className="py-4 text-base"
                  onClick={() => {
                    setMethod("card");
                    setTendered("");
                  }}
                >
                  Card
                </Button>
              </div>

              {method === "cash" ? (
                <>
                  <Field
                    label="Cash given"
                    hint="Leave blank for the exact amount."
                  >
                    <Input
                      figure="money"
                      value={tendered}
                      placeholder="0.00"
                      onChange={(e) => setTendered(e.target.value)}
                    />
                  </Field>
                  {/*
                Part of it on the machine, the rest in coins.
                
                One field, because one field says both things somebody actually
                hears at a counter: "twenty on the card and the rest in cash"
                and "here's a ten, put the rest on the card" are the same
                instruction with the card's share named.
              */}
                  <Field
                    label="Part on the card"
                    hint="Leave blank to take it all in cash."
                  >
                    <Input
                      figure="money"
                      value={cardPart}
                      placeholder="0.00"
                      onChange={(e) => setCardPart(e.target.value)}
                    />
                  </Field>
                  {(till.data?.cashRoundingCents ?? 0) > 1 ? (
                    <p className="mt-1 text-sm" style={muted}>
                      Cash rounds to the nearest{" "}
                      {till.data?.cashRoundingCents ?? 5}
                      c. The card part and the tax do not.
                    </p>
                  ) : null}
                </>
              ) : (
                <p className="mt-3 text-sm" style={muted}>
                  Take it on the card machine, then press below. Nothing goes in
                  the drawer.
                </p>
              )}

              {/*
              What the machine printed.

              Optional, always, and the sale completes without a word of it —
              a till that stopped a queue over an authorisation code would be
              a till doing bookkeeping at somebody's expense. What it buys is
              the end of the day: the acquirer sends a batch report, and this
              is what matches one of its lines to this sale instead of leaving
              two lists and a guess.

              Shown only when card money is actually moving. On a pure cash
              sale there is nothing to reconcile and the fields would be four
              more things on a screen somebody is working at speed.
            */}
              {/*
              The reader this till drives.

              Shown only when there is one paired and card money is moving. A
              shop reading slips off a machine beside the till never sees any
              of this, which is most shops today and stays supported.
            */}
              {(method === "card" || cardPart) && onReader !== null ? (
                <div className="mt-3 flex flex-col gap-(--gap-toolbar)">
                  {onReader.status === "waiting" ? (
                    <>
                      <p className="text-sm">
                        Waiting for the card — {money(onReader.amountCents)} on
                        the reader.
                      </p>
                      {/*
                      Cancelling takes nothing back because nothing has been
                      taken. Said out loud, because a cashier standing in front
                      of a customer should not have to wonder.
                    */}
                      <Button
                        needs={{ pos: ["sell"] }}
                        variant="secondary"
                        disabled={stopReader.isPending}
                        onClick={() => stopReader.mutate()}
                      >
                        Stop waiting
                      </Button>
                    </>
                  ) : null}
                  {onReader.status === "paid" ? (
                    <p className="text-sm">
                      Taken on the reader: {money(onReader.amountCents)}.
                    </p>
                  ) : null}
                  {onReader.status === "failed" ? (
                    <Warning>
                      {onReader.message ?? "The card was not taken."}
                    </Warning>
                  ) : null}
                </div>
              ) : null}

              {(method === "card" || cardPart) &&
              onReader === null &&
              collection.data?.reader ? (
                <div className="mt-3">
                  <Button
                    needs={{ pos: ["sell"] }}
                    variant="secondary"
                    disabled={askReader.isPending}
                    onClick={() => askReader.mutate()}
                  >
                    Take it on the reader
                  </Button>
                  {/*
                  Every reason this can refuse is a sentence worth reading —
                  no reader paired, nothing on the sale, the processor not
                  connected. Swallowing them would leave a button that does
                  nothing and says nothing.
                */}
                  {askReader.error ? (
                    <ErrorNote error={askReader.error} />
                  ) : null}
                </div>
              ) : null}
              {stopReader.error ? <ErrorNote error={stopReader.error} /> : null}

              {/*
              Splitting the bill.

              Offered where the money is taken, because that is where somebody
              is standing when the table says "can we split this". Whole
              numbers of ways only on this screen — "I had the steak" is a
              weighting and wants the lines in front of you, which is its own
              screen and not this one.
            */}
              {parts.length === 0 ? (
                <div className="mt-3 flex flex-wrap gap-(--gap-toolbar)">
                  {[2, 3, 4, 5].map((ways) => (
                    <Button
                      key={ways}
                      needs={{ pos: ["sell"] }}
                      variant="secondary"
                      disabled={splitInto.isPending}
                      onClick={() => splitInto.mutate({ ways })}
                    >
                      Split {ways}
                    </Button>
                  ))}
                  {/* More than five is typed rather than offered: a row of
                    twenty buttons is a row nobody reads, and a table of twelve
                    is rarer than a table of three. */}
                  <Field label="Or">
                    <Input
                      inputMode="numeric"
                      placeholder="10"
                      disabled={splitInto.isPending || !maySell}
                      title={maySell ? undefined : REFUSED}
                      onBlur={(event) => {
                        const ways = Number(event.target.value);
                        if (Number.isInteger(ways) && ways > 1) {
                          splitInto.mutate({ ways });
                        }
                      }}
                    />
                  </Field>

                  {/*
                  Not evenly, and who is who.

                  "He had two rounds" is a weighting, and at a counter it is
                  said as a handful of numbers rather than by assigning lines —
                  2,1,1 is three people with the first paying double. Names are
                  optional and are what somebody says out loud to find a share
                  again: a screen listing "Share 3" twice is a screen nobody can
                  work from.
                */}
                  <details className="w-full">
                    <summary className="text-sm">Not evenly</summary>
                    <div className="mt-2 flex flex-col gap-(--gap-toolbar)">
                      <Field label="Shares each" hint="2,1,1">
                        <Input
                          value={unevenShares}
                          placeholder="2,1,1"
                          disabled={!maySell}
                          title={maySell ? undefined : REFUSED}
                          onChange={(event) =>
                            setUnevenShares(event.target.value)
                          }
                        />
                      </Field>
                      <Field label="Names" hint="Optional. Dave, Sue, Raj">
                        <Input
                          value={shareNames}
                          placeholder="Dave, Sue, Raj"
                          disabled={!maySell}
                          title={maySell ? undefined : REFUSED}
                          onChange={(event) =>
                            setShareNames(event.target.value)
                          }
                        />
                      </Field>
                      <Button
                        needs={{ pos: ["sell"] }}
                        variant="secondary"
                        disabled={splitInto.isPending || !unevenShares.trim()}
                        onClick={() =>
                          splitInto.mutate({
                            weights: unevenShares
                              .split(",")
                              .map((piece) => Number(piece.trim()))
                              .filter((n) => Number.isFinite(n) && n >= 0),
                            labels: shareNames
                              .split(",")
                              .map((piece) => piece.trim())
                              .filter(Boolean),
                          })
                        }
                      >
                        Split it that way
                      </Button>
                    </div>
                  </details>
                </div>
              ) : null}
              {splitInto.error ? <ErrorNote error={splitInto.error} /> : null}

              {parts.length > 0 ? (
                <div className="mt-3 flex flex-col gap-(--gap-toolbar)">
                  <p className="text-sm">
                    {unpaid.length} of {parts.length} still to pay
                  </p>
                  {parts.map((part) => (
                    <div
                      key={part.id}
                      className="flex items-center justify-between gap-(--gap-toolbar) text-sm"
                    >
                      <span>
                        {part.label ?? `Share ${part.position}`} ·{" "}
                        {money(part.amountCents)}
                        {part.status === "settled" ? (
                          <span style={muted}> · paid</span>
                        ) : null}
                      </span>
                      {part.status !== "settled" ? (
                        <Button
                          needs={{ pos: ["sell"] }}
                          variant={
                            part.id === unpaid[0]?.id ? "primary" : "secondary"
                          }
                          disabled={
                            tender.isPending ||
                            unreadTender(method) !== undefined
                          }
                          onClick={() =>
                            tender.mutate({ how: method, partId: part.id })
                          }
                        >
                          Take {money(part.amountCents)}
                        </Button>
                      ) : null}
                    </div>
                  ))}
                  {/*
                  Only while nobody has paid. Once money has moved, joining the
                  bill back up would move a figure somebody has already settled
                  against — the server refuses it and so does this.
                */}
                  {unpaid.length === parts.length ? (
                    <Button
                      needs={{ pos: ["sell"] }}
                      variant="secondary"
                      disabled={joinUp.isPending}
                      onClick={() => joinUp.mutate()}
                    >
                      Put it back together
                    </Button>
                  ) : null}
                  {joinUp.error ? <ErrorNote error={joinUp.error} /> : null}
                </div>
              ) : null}

              {method === "card" || cardPart ? (
                <details className="mt-3">
                  <summary className="text-sm">
                    From the slip (optional)
                  </summary>
                  <div className="mt-2 flex flex-col gap-(--gap-toolbar)">
                    <Field
                      label="Reference"
                      hint="What the batch report will call it."
                    >
                      <Input
                        value={cardSlip.reference}
                        placeholder="A1B2C3"
                        onChange={(e) =>
                          setCardSlip({
                            ...cardSlip,
                            reference: e.target.value,
                          })
                        }
                      />
                    </Field>
                    <Field label="Card">
                      <Input
                        value={cardSlip.brand}
                        placeholder="Visa"
                        onChange={(e) =>
                          setCardSlip({ ...cardSlip, brand: e.target.value })
                        }
                      />
                    </Field>
                    <Field label="Last four">
                      <Input
                        inputMode="numeric"
                        value={cardSlip.lastFour}
                        placeholder="4242"
                        onChange={(e) =>
                          setCardSlip({ ...cardSlip, lastFour: e.target.value })
                        }
                      />
                    </Field>
                    <Field label="Authorisation">
                      <Input
                        value={cardSlip.authCode}
                        placeholder="007412"
                        onChange={(e) =>
                          setCardSlip({ ...cardSlip, authCode: e.target.value })
                        }
                      />
                    </Field>

                    {/*
                    The tip the machine took, and what the suggestions come to.

                    Only when the business takes tips at all — a prompt on a
                    counter in Manchester reads as the shop asking for money, and
                    the owner has said whether this one does.

                    The figures are worked out here so a counter can say
                    "eighteen per cent is four twenty" instead of doing it in
                    their head with somebody waiting. Tapping one fills the box;
                    the box is the thing that is sent, so any amount works and so
                    does none.
                  */}
                    {till.data?.settings.tipsEnabled ? (
                      <Field
                        label="Tip"
                        hint={
                          till.data.settings.tipBase === "total"
                            ? "What the machine took on top, suggested on the whole bill."
                            : "What the machine took on top, suggested on the bill before tax."
                        }
                      >
                        <Input
                          figure="price"
                          value={tipText}
                          placeholder="0.00"
                          onChange={(e) => setTipText(e.target.value)}
                        />
                        {(ticket.data?.tipSuggestions ?? []).length > 0 ? (
                          <div className="mt-1 flex flex-wrap gap-1">
                            {(ticket.data?.tipSuggestions ?? []).map((s) => (
                              <Button
                                key={s.bp}
                                needs={{ pos: ["sell"] }}
                                onClick={() =>
                                  setTipText((s.cents / 100).toFixed(2))
                                }
                              >
                                {`${s.bp / 100}% · ${money(s.cents)}`}
                              </Button>
                            ))}
                          </div>
                        ) : null}
                      </Field>
                    ) : null}
                  </div>
                </details>
              ) : null}

              {/*
            The panel's own tender button, for the wide layout where there is
            no bar. On a small screen the bar at the foot carries it instead —
            two of the same button on one screen is two things to press for one
            outcome, and at a counter that is how a sale gets rung twice.
          */}
              {/*
              Pinned to the foot of the panel on a counter tablet.

              The column is taller than a 768px screen on its own — lines, the
              charge, the total, the keys, the slip — and this button was 356px
              below the bottom of the glass with no bar to fall back on, because
              the bar belongs to the small layout. Somebody would have scrolled
              a till to find Cash, on every sale, for ever.

              Sticky rather than shorter: everything above it is wanted, so the
              panel scrolls and the money stays put. `smoke.ts` measures exactly
              this, on exactly that viewport.
            */}
              <Button
                needs={{ pos: ["sell"] }}
                onClick={() => tender.mutate({ how: method })}
                disabled={
                  lines.length === 0 ||
                  tender.isPending ||
                  unreadTender(method) !== undefined
                }
                className="mt-3 hidden py-5 text-lg lg:sticky lg:bottom-0 lg:z-10 lg:block"
              >
                {tender.isPending
                  ? "Taking…"
                  : method === "cash"
                    ? `Cash ${money(total)}`
                    : `Card ${money(total)}`}
              </Button>

              {tender.error ? <ErrorNote error={tender.error} /> : null}

              {/*
            Paid, with nothing to confirm it but this.
            
            There is no order number yet — the server mints that when the queue
            drains — so the terminal's own name for the sale is what a receipt
            carries and what somebody quotes if a customer comes back.
          */}
              {queuedSale ? (
                <div className="mt-3 rounded p-3" style={chosen}>
                  <p className="text-base font-medium">
                    {queuedSale} paid — waiting to send
                  </p>
                  <p className="text-sm" style={muted}>
                    The money is taken and the sale is kept on this terminal. It
                    reaches the books when the connection comes back.
                  </p>
                  <Button
                    variant="secondary"
                    className="mt-2 w-full py-3"
                    onClick={() => setQueuedSale(null)}
                  >
                    Next sale
                  </Button>
                </div>
              ) : null}

              {tender.data ? (
                <div className="mt-3 rounded p-3" style={chosen}>
                  <p className="text-base font-medium">
                    {tender.data.order.number} paid
                  </p>
                  {/*
              Change is the largest thing on the screen once it exists. It is
              the one number somebody has to act on immediately, and getting it
              wrong at speed is how a drawer comes up short.
            */}
                  {tender.data.changeCents > 0 ? (
                    <p className="text-3xl font-semibold">
                      {money(tender.data.changeCents)} change
                    </p>
                  ) : null}
                  {/*
                Said out loud rather than absorbed quietly. A customer who is
                charged two cents less than the figure on the screen deserves
                to be told why, and a business reading its own drawer later
                deserves the same.
              */}
                  {tender.data.roundingCents !== 0 ? (
                    <p className="text-sm" style={muted}>
                      Rounded {tender.data.roundingCents > 0 ? "up" : "down"} by{" "}
                      {money(Math.abs(tender.data.roundingCents))} — no coin for
                      it.
                    </p>
                  ) : null}
                  {tender.data.cardCents > 0 && tender.data.cashCents > 0 ? (
                    <p className="text-sm" style={muted}>
                      {money(tender.data.cardCents)} on the card,{" "}
                      {money(tender.data.cashCents)} in cash.
                    </p>
                  ) : null}
                  {ticketId ? <ReceiptPanel ticketId={ticketId} /> : null}
                  {till.data?.mayApprove && ticketId ? (
                    <RefundSale ticketId={ticketId} />
                  ) : null}
                  <Button
                    variant="secondary"
                    className="mt-2 w-full py-3"
                    onClick={() => {
                      tender.reset();
                      setCardPart("");
                      // A new sale is a new name. Keeping the old one would have
                      // the server answer the next customer with this one's order.
                      tenderOp.current = {};
                      endSale();
                    }}
                  >
                    Next sale
                  </Button>
                </div>
              ) : null}
            </Card>
            <Drawer />
          </div>
        </div>
      </div>

      {/*
        The bar, which is the whole small-screen design in one element.

        Three things are on it and nothing else, because it is the only part of
        the till that is guaranteed to be in front of somebody: **the total**,
        which is the number the customer asks about; **the button that takes
        the money**, which is the action the till exists for; and **whether
        anything is waiting to send**, which is the difference between a till
        that is working and a till that is quietly queueing into a tab somebody
        is about to close.

        It is not drawn at all on a wide screen — there the sale is a column
        that is always visible, and a bar repeating its total would be a second
        place for the same number to be wrong.
      */}
      <div
        className="till-sheet fixed inset-x-0 bottom-0 z-50 border-t p-3 lg:hidden"
        style={{ paddingBottom: "max(0.75rem, env(safe-area-inset-bottom))" }}
      >
        {/*
          The sale in one line, and the way into the rest of it.

          Two rows rather than one because at 390 pixels a total, a state and
          two tender buttons on one line leaves each of them too narrow to
          read or to press — and the bar is the part of this screen that has
          to be legible from further away than any other.
        */}
        <button
          type="button"
          className="mb-2 flex w-full items-baseline justify-between gap-(--gap-toolbar) text-left"
          aria-expanded={showing}
          aria-controls="the-sale"
          onClick={() => setShowing((was) => !was)}
        >
          <span className="text-sm" style={muted}>
            {waiting > 0
              ? `Offline · ${waiting} waiting to send`
              : items === 0
                ? "Nothing rung up"
                : `${items} item${items === 1 ? "" : "s"} · ${showing ? "hide" : "show"} the sale`}
          </span>
          <span className="text-2xl font-semibold">{money(total)}</span>
        </button>
        <div className="grid grid-cols-2 gap-(--gap-toolbar)">
          {/*
          Both tenders, side by side, because both are one press.

          The method used to be chosen in the panel and the amount taken
          somewhere else, which on a small screen is two taps and a scroll for
          the commoner of the two. `setMethod` is called as well so the panel
          agrees about what happened, but it is the argument that decides the
          sale — see the mutation.
        */}
          {(["cash", "card"] as const).map((how) => (
            <Button
              needs={{ pos: ["sell"] }}
              key={how}
              variant={how === "cash" ? "primary" : "secondary"}
              onClick={() => {
                setMethod(how);
                tender.mutate({ how });
              }}
              disabled={
                lines.length === 0 ||
                tender.isPending ||
                unreadTender(how) !== undefined
              }
              className="px-4 py-4 text-base"
            >
              {tender.isPending
                ? "Taking…"
                : `${how === "cash" ? "Cash" : "Card"} ${money(total)}`}
            </Button>
          ))}
        </div>
      </div>

      {correcting && ticketId ? (
        <Correct
          ticketId={ticketId}
          line={correcting === "whole" ? null : correcting}
          mayApprove={till.data?.mayApprove ?? false}
          limit={
            till.data ? `${till.data.settings.staffDiscountMaxPct}%` : null
          }
          onClose={() => setCorrecting(null)}
        />
      ) : null}

      {choosing ? (
        <ChooseModifiers
          product={choosing.product}
          groups={choosing.groups}
          presets={till.data?.settings?.notePresets ?? []}
          onCancel={() => setChoosing(null)}
          onDone={({ picked, variantId, note }) => {
            /*
             * The names and prices of what was chosen, carried with the change.
             * Offline the line is drawn from this rather than from the server's
             * answer, and "Oat $0.50" under the coffee is what tells somebody
             * the right drink was rung.
             */
            const chosen = choosing.groups.flatMap((g) => g.modifiers);
            addLine.mutate({
              ticketId: choosing.ticketId,
              product: choosing.product,
              variantId,
              note,
              modifiers: picked,
              modifierNames: Object.fromEntries(
                chosen.map((m) => [m.id, m.name]),
              ),
              modifierPrices: Object.fromEntries(
                chosen.map((m) => [
                  m.id,
                  Math.round((m.priceCents * (m.multiplierPct ?? 100)) / 100),
                ]),
              ),
              strengths: Object.fromEntries(
                chosen.map((m) => [m.id, m.multiplierPct ?? 100]),
              ),
            });
          }}
        />
      ) : null}
    </Page>
  );
}

/**
 * The drawer: opening it, taking money out of it, and counting it at the end.
 *
 * On the same screen as the till rather than tucked into settings, because
 * these are things somebody does *during* a shift with a queue in front of
 * them — opening at eight, paying the window cleaner at eleven, counting out at
 * five. A screen they have to navigate away to find is a screen they use once
 * and then stop.
 */
/**
 * What closing a drawer answers: everything to a supervisor, and to somebody
 * counting their own only that it is closed and what they said was in it.
 */
interface Counted {
  blind: boolean;
  countedCents: number;
  expectedCents?: number;
  varianceCents?: number;
  closure?: { zNumber: number };
}

/**
 * The drawers open on other tills, for whoever supervises them.
 *
 * Closing somebody else's drawer is a supervisor's job — the end of a shift
 * where the person who worked it has gone home, or a count done in front of
 * them. The figures come with it, because explaining a difference is the
 * supervisor's conversation to have.
 */
function OtherDrawers({ mine }: { mine: string | null }) {
  const client = useQueryClient();
  const [counts, setCounts] = useState<Record<string, string>>({});
  const [done, setDone] = useState<Record<string, Counted>>({});
  const others = useQuery({
    queryKey: ["pos", "drawers", "open"],
    queryFn: () =>
      api<{
        drawers: { id: string; terminalId: string | null; openedAt: string }[];
      }>("/api/pos/drawers"),
  });
  const close = useMutation({
    mutationFn: (id: string) =>
      api<Counted>(`/api/pos/drawers/${id}/close`, {
        method: "POST",
        body: JSON.stringify({
          countedCents: typed.toCents(counts[id] ?? ""),
        }),
      }),
    onSuccess: (result, id) => {
      setDone((all) => ({ ...all, [id]: result }));
      client.invalidateQueries({ queryKey: ["pos", "drawers", "open"] });
    },
  });
  const rows = (others.data?.drawers ?? []).filter((d) => d.id !== mine);
  const closed = Object.entries(done);
  if (rows.length === 0 && closed.length === 0) return null;
  return (
    <Card>
      <SectionHeading>Drawers on other tills</SectionHeading>
      {others.error ? <ErrorNote error={others.error} /> : null}
      {rows.map((row) => (
        <div
          key={row.id}
          className="mt-2 flex items-end gap-(--gap-toolbar) text-sm"
        >
          <Field
            label={`${row.terminalId ?? "A till"} · open since ${new Date(row.openedAt).toLocaleTimeString()}`}
          >
            <Input
              figure="money"
              value={counts[row.id] ?? ""}
              placeholder="0.00"
              onChange={(e) =>
                setCounts((all) => ({ ...all, [row.id]: e.target.value }))
              }
            />
          </Field>
          <Button
            variant="secondary"
            needs={{ pos: ["sell"] }}
            disabled={
              close.isPending ||
              typed.problem(counts[row.id] ?? "") !== undefined
            }
            onClick={() => close.mutate(row.id)}
          >
            Count and close
          </Button>
        </div>
      ))}
      {closed.map(([id, result]) => (
        <p key={id} className="mt-2 text-sm">
          Z{result.closure?.zNumber}: expected{" "}
          {money(result.expectedCents ?? 0)}, counted{" "}
          {money(result.countedCents)} ·{" "}
          <strong>
            {(result.varianceCents ?? 0) === 0
              ? "counted exactly"
              : `${money(Math.abs(result.varianceCents ?? 0))} ${
                  (result.varianceCents ?? 0) > 0 ? "over" : "short"
                }`}
          </strong>
        </p>
      ))}
      {close.error ? <ErrorNote error={close.error} /> : null}
    </Card>
  );
}

function Drawer() {
  const client = useQueryClient();
  const [float, setFloat] = useState("");
  const [counted, setCounted] = useState("");
  const [terminal, setTerminal] = useState(terminalName);
  const [amount, setAmount] = useState("");
  const [note, setNote] = useState("");

  /**
   * Whether this person is clocked on.
   *
   * Its own read rather than part of the drawer's, because the two are
   * deliberately independent: being on a shift does not need a drawer and
   * having a drawer does not record hours. One query answering both would be
   * the conflation this feature exists to undo.
   */
  const onShift = useQuery({
    queryKey: ["pos", "shift"],
    queryFn: () =>
      api<{
        shift: {
          id: string;
          startedAt: string;
          terminalId: string | null;
        } | null;
        minutes: number;
      }>("/api/pos/shifts/current"),
  });

  /*
   * Your own night so far. The report route lets a server read their own
   * shift without a manager, and this is where they look for it.
   */
  const ownShiftId = onShift.data?.shift?.id ?? null;
  const ownNight = useQuery({
    queryKey: ["pos", "shift-report", ownShiftId],
    enabled: ownShiftId !== null,
    queryFn: () =>
      api<{
        figures: {
          bills: number;
          salesCents: number;
          tipsEarnedCents: number;
          tipsOwedCents: number;
        };
      }>(`/api/pos/shifts/${ownShiftId}/report`),
  });

  const punch = useMutation({
    mutationFn: (way: "in" | "out") =>
      api(`/api/pos/shifts/clock-${way}`, {
        method: "POST",
        // Which till, because a punch somebody can make from anywhere is a
        // punch that gets made from the car park.
        body: JSON.stringify({ terminalId: terminalName() }),
      }),
    onSuccess: () => {
      client.invalidateQueries({ queryKey: ["pos", "shift"] });
      client.invalidateQueries({ queryKey: ["pos", "timesheet"] });
    },
  });

  const current = useQuery({
    queryKey: ["pos", "drawer"],
    queryFn: () =>
      api<{
        drawer: { id: string; openingFloatCents?: number } | null;
        /** Null to whoever is going to be asked to count it. */
        expectedCents: number | null;
        blind: boolean;
        events: { kind: string; amountCents: number }[];
      }>("/api/pos/drawers/current"),
  });

  const refresh = () =>
    client.invalidateQueries({ queryKey: ["pos", "drawer"] });

  const open = useMutation({
    mutationFn: () =>
      api("/api/pos/drawers", {
        method: "POST",
        body: JSON.stringify({
          openingFloatCents: typed.toCents(float),
          // Which till this is. Two of them in a shop mint ticket numbers that
          // must not collide, and a variance has to belong to one of them.
          terminalId: terminalName(),
        }),
      }),
    onSuccess: () => {
      setFloat("");
      refresh();
    },
  });

  const movement = useMutation({
    mutationFn: (kind: "payout" | "drop") =>
      api("/api/pos/drawers/movement", {
        method: "POST",
        body: JSON.stringify({
          kind,
          amountCents: typed.toCents(amount),
          note,
        }),
      }),
    onSuccess: () => {
      setAmount("");
      setNote("");
      refresh();
    },
  });

  /**
   * The drawer, opened by hand.
   *
   * The reason goes in the same box as a payout's, because it is the same kind
   * of answer to the same question — and it is not required here: somebody
   * making change for a fiver who is argued with at that moment opens the
   * drawer with the key instead, which defeats the log entirely.
   */
  const noSale = useMutation({
    mutationFn: () =>
      api<{ opened: boolean | null; why: string | null }>(
        "/api/pos/drawers/no-sale",
        {
          method: "POST",
          body: JSON.stringify({ terminalId: terminalName(), note }),
        },
      ),
    onSuccess: () => {
      setNote("");
      refresh();
    },
  });

  /**
   * What the shift came to, kept after the drawer has gone.
   *
   * Closing it emptied the panel and said nothing: somebody counted, pressed
   * the button, and the figure they were counting against disappeared. Learning
   * the difference is the entire reason for counting, and the till knew it and
   * threw it away.
   */
  const [lastShift, setLastShift] = useState<Counted | null>(null);

  const close = useMutation({
    mutationFn: (drawerId: string) =>
      api<Counted>(`/api/pos/drawers/${drawerId}/close`, {
        method: "POST",
        body: JSON.stringify({
          // Blank means nothing in it, which is a real answer.
          countedCents: typed.toCents(counted),
        }),
      }),
    onSuccess: (done) => {
      setLastShift(done);
      setCounted("");
      refresh();
    },
  });

  if (current.isLoading) return <Loading />;
  /*
   * And a till that cannot reach the server says so.
   *
   * Everything below is behind this one query — punching in, the drawer, the
   * count — so a refused call left the whole screen on a spinner with nothing
   * on it to read. On a till, in front of a customer.
   */
  if (current.error) return <ErrorNote error={current.error} />;

  /**
   * On and off, above the drawer rather than inside it.
   *
   * The first thing a shift does is punch in at a till, and it has to be
   * possible without opening a drawer — which is the whole gap: a server
   * carrying plates all night never opens one, so the drawer could never be
   * the record of their hours. Drawn whether or not a drawer is open, for the
   * same reason.
   */
  const clockCard = (
    <Card>
      <SectionHeading>Your shift</SectionHeading>
      {onShift.error ? <ErrorNote error={onShift.error} /> : null}
      <div className="mt-2 flex items-center justify-between gap-(--gap-toolbar)">
        <span>
          {onShift.data?.shift ? (
            <>
              On since{" "}
              {new Date(onShift.data.shift.startedAt).toLocaleTimeString()}
              <span className="ml-2 text-sm" style={muted}>
                {hoursAndMinutes(onShift.data.minutes)}
              </span>
            </>
          ) : (
            <span style={muted}>Not clocked in.</span>
          )}
        </span>
        <Button
          variant={onShift.data?.shift ? "secondary" : "primary"}
          className="py-4 text-base"
          needs={{ pos: ["sell"] }}
          disabled={punch.isPending}
          onClick={() => punch.mutate(onShift.data?.shift ? "out" : "in")}
        >
          {onShift.data?.shift ? "Clock out" : "Clock in"}
        </Button>
      </div>
      {punch.error ? <ErrorNote error={punch.error} /> : null}
      {ownNight.data ? (
        <p className="mt-2 text-sm" style={muted}>
          {ownNight.data.figures.bills}{" "}
          {ownNight.data.figures.bills === 1 ? "bill" : "bills"},{" "}
          {money(ownNight.data.figures.salesCents)} sold, tips{" "}
          {money(ownNight.data.figures.tipsEarnedCents)} earned and{" "}
          {money(ownNight.data.figures.tipsOwedCents)} still owed to you.
        </p>
      ) : null}
    </Card>
  );

  /*
   * Asked of the same rule the server applies: the supervisor's permission,
   * or the manager's. See `seesTheCount`.
   */
  const supervises = may("pos", "supervise") || may("pos", "manage");
  const otherDrawers = supervises ? (
    <OtherDrawers mine={current.data?.drawer?.id ?? null} />
  ) : null;

  if (!current.data?.drawer) {
    return (
      <>
        {clockCard}
        {otherDrawers}
        <Card>
          <SectionHeading>Drawer</SectionHeading>

          {/*
          The answer to the question somebody just asked by counting.

          Shown until it is dismissed rather than for a few seconds: a shortfall
          is something to write down or go and look for, and a message that
          disappears while somebody is fetching a pen is a message that was
          never delivered.
        */}
          {lastShift ? (
            <div className="mb-3 rounded p-3" style={raised}>
              <p className="font-medium">
                That shift is closed
                {lastShift.closure ? ` — Z${lastShift.closure.zNumber}` : ""}
              </p>
              {/*
                Blind all the way out. Somebody who sells counts their own
                drawer and is told it is closed and what they said was in it —
                never what the till expected or how far out they were. That is
                a supervisor's conversation, and it is written down either way.
              */}
              {lastShift.blind ? (
                <p className="mt-1 text-sm">
                  You counted {money(lastShift.countedCents)}. A supervisor sees
                  how it compares.
                </p>
              ) : (
                <table className="mt-1 w-full text-sm">
                  <tbody>
                    <tr>
                      <td style={muted}>Should have been in it</td>
                      <td className="text-right">
                        {money(lastShift.expectedCents ?? 0)}
                      </td>
                    </tr>
                    <tr>
                      <td style={muted}>You counted</td>
                      <td className="text-right">
                        {money(lastShift.countedCents)}
                      </td>
                    </tr>
                    <tr>
                      <td className="pt-1 font-medium">
                        {(lastShift.varianceCents ?? 0) === 0
                          ? "It counts out"
                          : (lastShift.varianceCents ?? 0) < 0
                            ? "Short by"
                            : "Over by"}
                      </td>
                      <td className="pt-1 text-right text-lg font-semibold">
                        {money(Math.abs(lastShift.varianceCents ?? 0))}
                      </td>
                    </tr>
                  </tbody>
                </table>
              )}
              <Button
                variant="secondary"
                className="mt-2 w-full py-2"
                onClick={() => setLastShift(null)}
              >
                Done
              </Button>
            </div>
          ) : null}

          <p style={muted}>
            Open one to count cash at the end of the shift. Sales work either
            way.
          </p>
          {/*
          Which till this is, kept on the till.

          Every terminal called itself T1, so two of them minted the same names
          for different sales and a variance belonged to neither. Asked here
          because this is the screen somebody is on at eight in the morning.
        */}
          <Field
            label="This till"
            hint="Its name on every sale and every shift."
          >
            <Input
              value={terminal}
              placeholder="T1"
              onChange={(e) => {
                setTerminal(e.target.value);
                try {
                  window.localStorage.setItem(
                    TERMINAL_KEY,
                    e.target.value.trim() || "T1",
                  );
                } catch {
                  // A kiosk with storage locked down still sells; it just calls
                  // itself T1 every morning.
                }
              }}
            />
          </Field>
          <Field label="Float" hint="What is going in to make change with.">
            <Input
              figure="money"
              value={float}
              placeholder="0.00"
              onChange={(e) => setFloat(e.target.value)}
            />
          </Field>
          <Button
            needs={{ pos: ["sell"] }}
            className="mt-3 w-full py-3"
            onClick={() => open.mutate()}
            disabled={open.isPending || typed.problem(float) !== undefined}
          >
            Open drawer
          </Button>
          {open.error ? <ErrorNote error={open.error} /> : null}
        </Card>
      </>
    );
  }

  const expected = current.data.expectedCents;

  return (
    <>
      {clockCard}
      {otherDrawers}
      <Card>
        <SectionHeading
          trailing={
            expected === null ? (
              <span style={muted}>{terminal}</span>
            ) : (
              <span className="text-2xl font-semibold">{money(expected)}</span>
            )
          }
        >
          Drawer
        </SectionHeading>

        {/*
        The count is blind, and this is where that is true or not.

        This panel used to print "Should be in the drawer: £412.60" directly
        above the box where somebody types what they counted, which is the
        answer written on the question paper: a short drawer can be made to
        balance by anybody who can read. The figure belongs to whoever may
        manage the till — for them this is also the X read — and the person
        counting is told the difference once they have committed to a number.
      */}
        {expected === null ? (
          <p className="mt-2 text-sm" style={muted}>
            Count what is actually in the drawer and enter it below. The till
            keeps the comparison for whoever supervises the shift.
          </p>
        ) : (
          <table className="mt-2 w-full text-sm">
            <tbody>
              {[
                ["Float put in", "float"],
                ["Cash taken", "sale"],
                ["Refunded", "refund"],
                ["Paid out", "payout"],
                ["Dropped to the safe", "drop"],
              ].map(([label, kind]) => {
                const sum = (current.data?.events ?? [])
                  .filter((e) => e.kind === kind)
                  .reduce((n, e) => n + e.amountCents, 0);
                if (sum === 0 && kind !== "sale") return null;
                return (
                  <tr key={kind}>
                    <td style={muted}>{label}</td>
                    <td className="text-right">{money(sum)}</td>
                  </tr>
                );
              })}
              <tr>
                <td className="pt-1 font-medium">Should be in the drawer</td>
                <td className="pt-1 text-right font-medium">
                  {money(expected)}
                </td>
              </tr>
            </tbody>
          </table>
        )}

        {/* What this person paid out themselves, which they wrote a reason for
          and is theirs to see either way. */}
        {expected === null &&
        current.data.events.some((e) => e.kind !== "sale") ? (
          <table className="mt-2 w-full text-sm">
            <tbody>
              {current.data.events.map((e, i) => (
                <tr
                  // biome-ignore lint/suspicious/noArrayIndexKey: drawer events have no id
                  key={`${e.kind}-${i}`}
                >
                  <td style={muted}>
                    {e.kind === "payout" ? "Paid out" : "Dropped to the safe"}
                  </td>
                  <td className="text-right">{money(e.amountCents)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : null}

        {/*
        Cash only, said out loud. A card sale never reaches the drawer, and
        somebody reconciling a quiet afternoon needs to know that before they
        conclude the till is wrong.
      */}
        <p className="mt-1" style={muted}>
          Cash only — card sales go to the processor, not the drawer.
        </p>

        <Field label="Amount out" hint="A payout or a drop to the safe.">
          <Input
            figure="money"
            value={amount}
            placeholder="0.00"
            onChange={(e) => setAmount(e.target.value)}
          />
        </Field>
        {/*
        Required, and the till says so rather than refusing quietly. "Where did
        forty pounds go" is the question a variance produces, and a note written
        at the time is the only answer anybody will ever have.
      */}
        <Field
          label="What for"
          hint="Needed — a variance is unanswerable without it."
        >
          <Input
            value={note}
            placeholder="window cleaner"
            onChange={(e) => setNote(e.target.value)}
          />
        </Field>
        <Toolbar className="mt-2">
          <Button
            needs={{ pos: ["sell"] }}
            variant="secondary"
            className="flex-1 py-3"
            disabled={
              !note || movement.isPending || typed.problem(amount) !== undefined
            }
            onClick={() => movement.mutate("payout")}
          >
            Payout
          </Button>
          <Button
            needs={{ pos: ["sell"] }}
            variant="secondary"
            className="flex-1 py-3"
            disabled={
              !note || movement.isPending || typed.problem(amount) !== undefined
            }
            onClick={() => movement.mutate("drop")}
          >
            Drop
          </Button>
        </Toolbar>
        {movement.error ? <ErrorNote error={movement.error} /> : null}

        {/*
          No sale: the drawer opened for change, with nothing sold. Logged with
          who pressed it, which is the whole point — and it moves no money, so
          the shift still expects exactly what it did a moment ago.
        */}
        <Toolbar className="mt-2">
          <Button
            needs={{ pos: ["sell"] }}
            variant="secondary"
            className="flex-1 py-3"
            disabled={noSale.isPending}
            onClick={() => noSale.mutate()}
          >
            No sale — open the drawer
          </Button>
        </Toolbar>
        {noSale.data && noSale.data.opened === false ? (
          <Warning>
            {noSale.data.why
              ? `The drawer did not open: ${noSale.data.why}.`
              : "The drawer did not open."}{" "}
            Check the printer it is wired to under Point of sale → Serving →
            Printers.
          </Warning>
        ) : null}
        {noSale.error ? <ErrorNote error={noSale.error} /> : null}

        <div className="mt-5 border-t pt-3">
          <Field
            label="Counted"
            hint={
              expected === null
                ? "Type what you actually count in the drawer."
                : "Type what you actually count in the drawer. The till compares it with the figure above."
            }
          >
            <Input
              figure="money"
              value={counted}
              placeholder="0.00"
              onChange={(e) => setCounted(e.target.value)}
            />
          </Field>
          {/*
          Enabled whenever a drawer is open.
          
          It used to be disabled until something was typed, which meant a
          drawer with nothing in it — count of zero, a perfectly ordinary
          answer — could not be closed and the screen gave no reason. "It would
          not let me close it" is what that looks like from the outside.

          Disabled only while the box holds something that cannot be read as
          an amount, and the box says why underneath itself.
        */}
          <Button
            needs={{ pos: ["sell"] }}
            className="mt-2 w-full py-3"
            disabled={close.isPending || typed.problem(counted) !== undefined}
            onClick={() => close.mutate(current.data?.drawer?.id ?? "")}
          >
            {counted === ""
              ? "Count and close (enter 0 if empty)"
              : "Count and close"}
          </Button>
          {close.error ? <ErrorNote error={close.error} /> : null}
          {close.data && !close.data.blind ? (
            <p className="mt-2 text-base">
              Expected {money(close.data.expectedCents ?? 0)} ·{" "}
              {/*
              Said plainly, over or under. A till that softened this would teach
              everybody to ignore it, and then it is worth nothing on the night
              it is large.
            */}
              <strong>
                {(close.data.varianceCents ?? 0) === 0
                  ? "counted exactly"
                  : `${money(Math.abs(close.data.varianceCents ?? 0))} ${
                      (close.data.varianceCents ?? 0) > 0 ? "over" : "short"
                    }`}
              </strong>
            </p>
          ) : null}
        </div>
      </Card>
    </>
  );
}

/**
 * The menu behind the till: the questions a product asks when it is tapped.
 *
 * Its own screen rather than a corner of the till, because it is a different
 * job done at a different time — somebody sets up "Milk: whole or oat" once, in
 * a quiet moment, and then nobody touches it for months while the till is used
 * every day.
 */
function Choices() {
  const client = useQueryClient();
  const [name, setName] = useState("");
  const [prompt, setPrompt] = useState("");
  const [min, setMin] = useState("1");
  const [max, setMax] = useState("1");
  const [position, setPosition] = useState("0");

  const [choiceName, setChoiceName] = useState("");
  const [choicePrice, setChoicePrice] = useState("");
  const [strength, setStrength] = useState("100");
  const [preselected, setPreselected] = useState(false);
  const [into, setInto] = useState("");

  const [attachTo, setAttachTo] = useState("");
  const [attachGroup, setAttachGroup] = useState("");

  const groups = useQuery({
    queryKey: ["pos", "groups"],
    queryFn: () => api<{ groups: Group[] }>("/api/pos/modifier-groups"),
  });
  const products = useQuery({
    /*
     * Every product to attach a modifier group to, not the first page — it
     * asked once for a hundred, which is the endpoint's ceiling. Its own key:
     * it shared the till's, and the till's is published products only, so
     * whichever screen asked first filled the other's list.
     */
    queryKey: ["pos", "products", "every"],
    queryFn: async () => ({
      products: await everyPage(
        async (page) =>
          (
            await api<{ products: Product[] }>(
              `/api/shop/products?perPage=100&page=${page}`,
            )
          ).products,
      ),
    }),
  });
  const refresh = () =>
    client.invalidateQueries({ queryKey: ["pos", "groups"] });

  /*
   * A price for one way of selling: the takeaway coffee at one figure and the
   * same coffee drunk in at another. Set here because this is where the till
   * says things about a product; everything without one sells at the shop's
   * own price.
   */
  const [priceFor, setPriceFor] = useState("");
  const [priceVariant, setPriceVariant] = useState("");
  const [priceWay, setPriceWay] = useState("");
  const [wayPriceText, setWayPriceText] = useState("");
  const ways = useQuery({
    queryKey: ["pos", "order-types"],
    queryFn: () => api<{ orderTypes: ServingType[] }>("/api/pos/order-types"),
  });
  const wayPrices = useQuery({
    queryKey: ["pos", "way-prices"],
    queryFn: () =>
      api<{
        prices: {
          variantId: string;
          orderTypeId: string;
          priceCents: number;
        }[];
      }>("/api/pos/way-prices"),
  });
  const setWayPrice = useMutation({
    mutationFn: (input: {
      variantId: string;
      orderTypeId: string;
      /** Null takes the price off, and it sells at its usual one again. */
      priceCents: number | null;
    }) =>
      api("/api/pos/way-prices", {
        method: "PUT",
        body: JSON.stringify(input),
      }),
    onSuccess: () => {
      setWayPriceText("");
      client.invalidateQueries({ queryKey: ["pos", "way-prices"] });
    },
  });
  const pricedProduct = products.data?.products.find((p) => p.id === priceFor);
  const pricedVariant =
    pricedProduct?.variants.find((v) => v.id === priceVariant) ??
    (pricedProduct?.variants.length === 1
      ? pricedProduct.variants[0]
      : undefined);
  /** A variant id as somebody reads it: the product, and the size if any. */
  const variantName = (variantId: string) => {
    for (const product of products.data?.products ?? []) {
      const v = product.variants.find((one) => one.id === variantId);
      if (v) return v.name ? `${product.name} — ${v.name}` : product.name;
    }
    return "A product no longer for sale";
  };

  /**
   * The phrases a counter taps instead of typing, edited here.
   *
   * On this screen because this is where a business says what the till asks.
   * Not a question, though, and the difference is the line worth holding: a
   * question has a price and a minimum and restricts what the kitchen may do.
   * These are only words — "no onions" is not a choice off the menu, it costs
   * nothing, and what reaches the line is the same free text somebody could
   * have typed.
   */
  const till = useTillSettings();
  const [phrase, setPhrase] = useState("");
  const presets = till.data?.settings?.notePresets ?? [];

  const savePresets = useMutation({
    mutationFn: (list: string[]) =>
      api("/api/pos/settings", {
        method: "PATCH",
        body: JSON.stringify({ notePresets: list }),
      }),
    onSuccess: () => {
      setPhrase("");
      client.invalidateQueries({ queryKey: ["pos", "settings"] });
    },
  });

  const addGroup = useMutation({
    mutationFn: () =>
      api("/api/pos/modifier-groups", {
        method: "POST",
        body: JSON.stringify({
          name,
          prompt: prompt || undefined,
          minChoices: Number(min || "0"),
          // Blank means no ceiling — "any of these".
          maxChoices: max === "" ? undefined : typedNumber(max),
          position: Number(position || "0"),
        }),
      }),
    onSuccess: () => {
      setName("");
      setPrompt("");
      refresh();
    },
  });

  const addChoice = useMutation({
    mutationFn: () =>
      api(`/api/pos/modifier-groups/${into}/modifiers`, {
        method: "POST",
        body: JSON.stringify({
          name: choiceName,
          priceCents: typed.toCents(choicePrice),
          multiplierPct: strength.trim() ? percentFrom(strength, 0) : 100,
          preselected,
          position: Number(position || "0"),
        }),
      }),
    onSuccess: () => {
      setChoiceName("");
      setChoicePrice("");
      refresh();
    },
  });

  const removeGroup = useMutation({
    mutationFn: (id: string) =>
      api(`/api/pos/modifier-groups/${id}`, { method: "DELETE" }),
    onSuccess: refresh,
  });

  const removeChoice = useMutation({
    mutationFn: (id: string) =>
      api(`/api/pos/modifiers/${id}`, { method: "DELETE" }),
    onSuccess: refresh,
  });

  /**
   * Which question is being renamed, and what to.
   *
   * Two pieces of state rather than one, because the box has to start at the
   * name it is replacing and then stop tracking it — `window.prompt` gave
   * that for free and nothing else does.
   */
  const [renaming, setRenaming] = useState<{
    id: string;
    name: string;
  } | null>(null);
  const [newName, setNewName] = useState("");

  const rename = useMutation({
    mutationFn: (input: { id: string; name: string }) =>
      api(`/api/pos/modifier-groups/${input.id}`, {
        method: "PATCH",
        body: JSON.stringify({ name: input.name }),
      }),
    onSuccess: () => {
      setRenaming(null);
      refresh();
    },
  });

  /** Stop asking this question about this product, without deleting either. */
  const detach = useMutation({
    mutationFn: (input: { productId: string; groupId: string }) =>
      api(
        `/api/pos/products/${input.productId}/modifier-groups/${input.groupId}`,
        { method: "DELETE" },
      ),
    onSuccess: refresh,
  });

  const attach = useMutation({
    mutationFn: () =>
      api(`/api/pos/products/${attachTo}/modifier-groups`, {
        method: "POST",
        body: JSON.stringify({
          groupId: attachGroup,
          position: Number(position || "0"),
        }),
      }),
    onSuccess: refresh,
  });

  if (groups.isLoading) return <Loading />;
  if (groups.error) return <ErrorNote error={groups.error} />;

  return (
    <Page className="till">
      <div className="grid grid-cols-1 gap-(--gap-stack) lg:grid-cols-2">
        <Card>
          <SectionHeading>Questions</SectionHeading>
          {groups.data?.groups.length ? (
            <ul className="mt-2 flex flex-col gap-(--gap-toolbar) text-sm">
              {groups.data.groups.map((group) => (
                <li key={group.id}>
                  <div className="flex items-start justify-between gap-(--gap-toolbar)">
                    <div>
                      <strong>{group.name}</strong>
                      <span style={muted}>
                        {" "}
                        · choose {group.minChoices}
                        {group.maxChoices === null
                          ? "+"
                          : `–${group.maxChoices}`}
                      </span>
                    </div>
                    <div className="flex gap-(--gap-toolbar)">
                      <Button
                        variant="secondary"
                        onClick={() => {
                          setRenaming(group);
                          setNewName(group.name);
                        }}
                        disabled={rename.isPending}
                      >
                        Rename
                      </Button>
                      {/*
                        Asked, where it used to go the moment it was pressed.
                        A question is attached to products, and deleting one
                        takes its choices with it — which is not something to
                        discover from a till that has stopped mid-sale.
                      */}
                      <ConfirmButton
                        needs={{ pos: ["manage"] }}
                        variant="danger"
                        danger
                        title={`Delete "${group.name}"?`}
                        message="Its choices go with it, and any product asking this question stops asking it. Sales already rung up are unaffected."
                        confirmLabel="Delete it"
                        disabled={removeGroup.isPending}
                        onConfirm={() => removeGroup.mutate(group.id)}
                      >
                        Delete
                      </ConfirmButton>
                    </div>
                  </div>

                  {/*
                  The state somebody actually reaches: a question made and
                  attached, with the choices still to come. Left unsaid, the
                  till asks a question with no buttons and every sale of that
                  product stops with no explanation.
                */}
                  {group.modifiers.length === 0 ? (
                    <p style={{ color: "var(--text-warning)" }}>
                      No choices yet
                      {group.minChoices > 0
                        ? " — until you add some this blocks every sale of anything it is attached to."
                        : "."}
                    </p>
                  ) : (
                    <div className="mt-1 flex flex-wrap gap-(--gap-tight)">
                      {group.modifiers.map((m) => (
                        <span
                          key={m.id}
                          className="rounded border px-2 py-0.5"
                          style={raised}
                        >
                          {m.name}
                          {/* Not asked, where the question above it is. A
                              choice is a name and a price, back in a second;
                              the question is the thing that takes others with
                              it. */}
                          <MenuItem
                            className="ml-2 w-auto p-0"
                            needs={{ pos: ["manage"] }}
                            style={muted}
                            aria-label={`Remove ${m.name}`}
                            onClick={() => removeChoice.mutate(m.id)}
                          >
                            ×
                          </MenuItem>
                        </span>
                      ))}
                    </div>
                  )}
                </li>
              ))}
            </ul>
          ) : (
            <Empty title="No questions yet">
              A question is something the till asks when a product is tapped —
              which milk, how cooked, what size.
            </Empty>
          )}
          {/* A delete that was refused leaves the row exactly where it was,
            which reads as nothing having happened at all. */}
          {removeGroup.error ? <ErrorNote error={removeGroup.error} /> : null}
          {removeChoice.error ? <ErrorNote error={removeChoice.error} /> : null}
        </Card>

        <Card>
          <SectionHeading>Notes a counter can tap</SectionHeading>
          <p style={muted}>
            The things people say often enough to be worth a button. They go to
            the kitchen and onto the receipt exactly as written, and a counter
            can still type anything else.
          </p>
          {/*
            Not a question, and keeping that line is the point. A question has
            a price, a minimum and a maximum, and it restricts what the kitchen
            may be sent. These are words. A shop that put "no onions" in a
            question group ends up with a zero-priced choice somebody has to
            answer before a burger can be rung.
          */}
          {presets.length > 0 ? (
            <div className="mt-2 flex flex-wrap gap-(--gap-toolbar)">
              {presets.map((one) => (
                <Button
                  key={one}
                  variant="secondary"
                  needs={{ pos: ["manage"] }}
                  disabled={savePresets.isPending}
                  onClick={() =>
                    savePresets.mutate(presets.filter((p) => p !== one))
                  }
                >
                  {one} ×
                </Button>
              ))}
            </div>
          ) : (
            <p className="mt-2" style={muted}>
              None yet.
            </p>
          )}
          <Field label="Add one" hint="Up to twenty, and they keep this order.">
            <Input
              value={phrase}
              placeholder="allergy — nuts"
              needs={{ pos: ["manage"] }}
              onChange={(event) => setPhrase(event.target.value.slice(0, 40))}
              onKeyDown={(event) => {
                if (event.key !== "Enter" || !phrase.trim()) return;
                savePresets.mutate([...presets, phrase]);
              }}
            />
          </Field>
          <Button
            variant="secondary"
            needs={{ pos: ["manage"] }}
            disabled={!phrase.trim() || savePresets.isPending}
            onClick={() => savePresets.mutate([...presets, phrase])}
          >
            Add
          </Button>
          {savePresets.error ? <ErrorNote error={savePresets.error} /> : null}
        </Card>

        <Card>
          <SectionHeading>Add a question</SectionHeading>
          <Field label="Name">
            <Input value={name} onChange={(e) => setName(e.target.value)} />
          </Field>
          <Field
            label="Prompt"
            hint="What the till asks. Defaults to the name."
          >
            <Input value={prompt} onChange={(e) => setPrompt(e.target.value)} />
          </Field>
          <div className="grid grid-cols-3 gap-(--gap-toolbar)">
            <Field label="At least" hint="1 forces an answer.">
              <Input
                inputMode="numeric"
                value={min}
                onChange={(e) => setMin(e.target.value)}
              />
            </Field>
            <Field label="At most" hint="Blank for any.">
              <Input
                inputMode="numeric"
                value={max}
                onChange={(e) => setMax(e.target.value)}
              />
            </Field>
            <Field label="Order" hint="Where it appears.">
              <Input
                inputMode="numeric"
                value={position}
                onChange={(e) => setPosition(e.target.value)}
              />
            </Field>
          </div>
          <Button
            needs={{ pos: ["manage"] }}
            className="mt-2 w-full py-3"
            disabled={!name || addGroup.isPending}
            onClick={() => addGroup.mutate()}
          >
            Add question
          </Button>
          {addGroup.error ? <ErrorNote error={addGroup.error} /> : null}
        </Card>

        <Card>
          <SectionHeading>Add a choice</SectionHeading>
          <Field label="Question">
            <Select value={into} onChange={(e) => setInto(e.target.value)}>
              <option value="">Choose one</option>
              {groups.data?.groups.map((group) => (
                <option key={group.id} value={group.id}>
                  {group.name}
                </option>
              ))}
            </Select>
          </Field>
          <Field label="Name">
            <Input
              value={choiceName}
              onChange={(e) => setChoiceName(e.target.value)}
            />
          </Field>
          <div className="grid grid-cols-2 gap-(--gap-toolbar)">
            <Field label="Extra cost" hint="May be negative.">
              <Input
                figure="money"
                value={choicePrice}
                placeholder="0.00"
                onChange={(e) => setChoicePrice(e.target.value)}
              />
            </Field>
            {/*
            "Extra" and "light" are the same choice at a different strength:
            200 is twice the price and twice the word on the kitchen ticket.
          */}
            <Field label="Strength %" hint="200 for extra, 50 for light.">
              <Input
                figure="percent"
                figureDecimals={0}
                value={strength}
                onChange={(e) => setStrength(e.target.value)}
              />
            </Field>
          </div>
          <label className="mt-2 flex items-center gap-(--gap-toolbar) text-sm">
            <input
              type="checkbox"
              checked={preselected}
              onChange={(e) => setPreselected(e.target.checked)}
            />
            Ticked by default
          </label>
          <Button
            needs={{ pos: ["manage"] }}
            className="mt-2 w-full py-3"
            disabled={
              !into ||
              !choiceName ||
              addChoice.isPending ||
              typed.problem(choicePrice) !== undefined ||
              typed.problem(strength, "percent", 0) !== undefined
            }
            onClick={() => addChoice.mutate()}
          >
            Add choice
          </Button>
          {addChoice.error ? <ErrorNote error={addChoice.error} /> : null}
        </Card>

        <Card>
          <SectionHeading>A price for one way of selling</SectionHeading>
          <p style={muted}>
            The same thing at a different price eaten in, taken away or
            delivered. Typed the way your shop prices — with tax inside it if
            your prices include tax. Anything without one sells at its usual
            price.
          </p>
          {(wayPrices.data?.prices ?? []).length > 0 ? (
            <ul className="mt-2 flex flex-col gap-(--gap-tight) text-sm">
              {(wayPrices.data?.prices ?? []).map((row) => (
                <li
                  key={`${row.variantId}-${row.orderTypeId}`}
                  className="flex items-center justify-between gap-(--gap-toolbar)"
                >
                  <span>
                    {variantName(row.variantId)} ·{" "}
                    {ways.data?.orderTypes.find((t) => t.id === row.orderTypeId)
                      ?.name ?? "a way of selling"}{" "}
                    · {money(row.priceCents)}
                  </span>
                  <MenuItem
                    className="w-auto p-0"
                    needs={{ pos: ["manage"] }}
                    style={muted}
                    aria-label={`Remove the price for ${variantName(row.variantId)}`}
                    onClick={() =>
                      setWayPrice.mutate({
                        variantId: row.variantId,
                        orderTypeId: row.orderTypeId,
                        priceCents: null,
                      })
                    }
                  >
                    ×
                  </MenuItem>
                </li>
              ))}
            </ul>
          ) : null}
          <Field label="Product">
            <Select
              value={priceFor}
              onChange={(e) => {
                setPriceFor(e.target.value);
                setPriceVariant("");
              }}
            >
              <option value="">Choose one</option>
              {products.data?.products.map((product) => (
                <option key={product.id} value={product.id}>
                  {product.name}
                </option>
              ))}
            </Select>
          </Field>
          {pricedProduct && pricedProduct.variants.length > 1 ? (
            <Field label="Which one">
              <Select
                value={priceVariant}
                onChange={(e) => setPriceVariant(e.target.value)}
              >
                <option value="">Choose one</option>
                {pricedProduct.variants.map((v) => (
                  <option key={v.id} value={v.id}>
                    {v.name ?? "Standard"} · {money(v.priceCents)}
                  </option>
                ))}
              </Select>
            </Field>
          ) : null}
          <div className="grid grid-cols-2 gap-(--gap-toolbar)">
            <Field label="Way of selling">
              <Select
                value={priceWay}
                onChange={(e) => setPriceWay(e.target.value)}
              >
                <option value="">Choose one</option>
                {ways.data?.orderTypes
                  .filter((t) => t.active)
                  .map((t) => (
                    <option key={t.id} value={t.id}>
                      {t.name}
                    </option>
                  ))}
              </Select>
            </Field>
            <Field
              label="Price"
              hint={
                pricedVariant
                  ? `Usually ${money(pricedVariant.priceCents)}.`
                  : undefined
              }
            >
              <Input
                figure="money"
                value={wayPriceText}
                placeholder="0.00"
                onChange={(e) => setWayPriceText(e.target.value)}
              />
            </Field>
          </div>
          <Button
            needs={{ pos: ["manage"] }}
            className="mt-2 w-full py-3"
            disabled={
              !pricedVariant ||
              !priceWay ||
              wayPriceText.trim() === "" ||
              typed.problem(wayPriceText) !== undefined ||
              setWayPrice.isPending
            }
            onClick={() =>
              pricedVariant &&
              setWayPrice.mutate({
                variantId: pricedVariant.id,
                orderTypeId: priceWay,
                priceCents: typed.toCents(wayPriceText),
              })
            }
          >
            Set the price
          </Button>
          {setWayPrice.error ? <ErrorNote error={setWayPrice.error} /> : null}
        </Card>

        <Card>
          <SectionHeading>Ask it about a product</SectionHeading>
          <Field label="Product">
            <Select
              value={attachTo}
              onChange={(e) => setAttachTo(e.target.value)}
            >
              <option value="">Choose one</option>
              {products.data?.products.map((product) => (
                <option key={product.id} value={product.id}>
                  {product.name}
                </option>
              ))}
            </Select>
          </Field>
          <Field label="Question">
            <Select
              value={attachGroup}
              onChange={(e) => setAttachGroup(e.target.value)}
            >
              <option value="">Choose one</option>
              {groups.data?.groups.map((group) => (
                <option key={group.id} value={group.id}>
                  {group.name}
                </option>
              ))}
            </Select>
          </Field>
          <Toolbar className="mt-2">
            <Button
              needs={{ pos: ["manage"] }}
              className="flex-1 py-3"
              disabled={!attachTo || !attachGroup || attach.isPending}
              onClick={() => attach.mutate()}
            >
              Ask it
            </Button>
            {/*
            The other direction, which a business needs as often: stop asking
            without deleting a question other products still use.
          */}
            <Button
              needs={{ pos: ["manage"] }}
              variant="secondary"
              className="flex-1 py-3"
              disabled={!attachTo || !attachGroup || detach.isPending}
              onClick={() =>
                detach.mutate({ productId: attachTo, groupId: attachGroup })
              }
            >
              Stop asking
            </Button>
          </Toolbar>
          {attach.error ? <ErrorNote error={attach.error} /> : null}
          {detach.error ? <ErrorNote error={detach.error} /> : null}
        </Card>
      </div>
      <Dialog
        title="Rename this question"
        open={renaming !== null}
        onClose={() => setRenaming(null)}
      >
        <form
          className="flex flex-col gap-(--gap-stack)"
          onSubmit={(e) => {
            e.preventDefault();
            const name = newName.trim();
            if (renaming && name) rename.mutate({ id: renaming.id, name });
          }}
        >
          <Field label="Name">
            <Input
              value={newName}
              onChange={(e) => setNewName(e.target.value)}
              placeholder={renaming?.name}
            />
          </Field>
          {rename.error ? <ErrorNote error={rename.error} /> : null}
          <div className="flex justify-end gap-(--gap-toolbar)">
            <Button variant="secondary" onClick={() => setRenaming(null)}>
              Cancel
            </Button>
            {/* A form, so Enter saves — which the box it replaced also did. */}
            <Button
              needs={{ pos: ["manage"] }}
              type="submit"
              disabled={rename.isPending || !newName.trim()}
            >
              {rename.isPending ? "Saving…" : "Save"}
            </Button>
          </div>
        </form>
      </Dialog>
    </Page>
  );
}

/**
 * The shift reports: the X while it is running, the Z once it is counted.
 *
 * A manager's screen, and deliberately not on the till. What is here is the
 * part of a cash-handling product that makes the rest of it trustworthy —
 * what each person took, every void and discount and comp they made listed one
 * by one, and the variance with a name against it. A counter shift cannot open
 * this, because the whole point of the blind count is that the person counting
 * has not seen it.
 */
function Shifts() {
  const client = useQueryClient();
  const till = useTillSettings();
  const [reading, setReading] = useState<number | null>(null);
  const [x, setX] = useState<string | null>(null);
  const [shiftRead, setShiftRead] = useState<string | null>(null);
  const [staffPct, setStaffPct] = useState("");
  const [managerPct, setManagerPct] = useState("");
  // Who takes each pool, per pool: the one thing a pool payout needs that the
  // till cannot know.
  const [payPoolTo, setPayPoolTo] = useState<Record<string, string>>({});

  const open = useQuery({
    queryKey: ["pos", "drawers", "open"],
    queryFn: () =>
      api<{
        drawers: {
          id: string;
          terminalId: string | null;
          openedAt: string;
        }[];
      }>("/api/pos/drawers"),
  });

  /*
   * A hundred at a time, and "Show older" for the next hundred: the route
   * answered the newest hundred and nothing else, so a till closing nightly
   * lost last year's Z reports from this screen after three months.
   */
  const zs = useInfiniteQuery({
    queryKey: ["pos", "closures"],
    initialPageParam: null as number | null,
    getNextPageParam: (last: { before: number | null }) => last.before,
    queryFn: ({ pageParam }) =>
      api<{
        closures: {
          zNumber: number;
          terminalId: string | null;
          closedAt: string;
          expectedCents: number;
          countedCents: number;
          varianceCents: number;
          userName: string;
          closedByName: string;
        }[];
        before: number | null;
      }>(
        `/api/pos/closures${pageParam === null ? "" : `?before=${pageParam}`}`,
      ),
  });
  const zRows = zs.data?.pages.flatMap((page) => page.closures) ?? [];

  const z = useQuery({
    queryKey: ["pos", "closure", reading],
    enabled: reading !== null,
    queryFn: () => api<{ closure: Closure }>(`/api/pos/closures/${reading}`),
  });

  /**
   * Who is owed a tip, and handing it over.
   *
   * On this screen rather than the till's, because what it answers is a
   * manager's question at the end of a night — and because the money comes out
   * of the drawer this screen is already about. A server holding `pos:sell`
   * sees only their own, which the server decides from the session rather than
   * from anything this sends.
   */
  const tipsOwed = useQuery({
    queryKey: ["pos", "tips"],
    queryFn: () =>
      api<{
        owed: {
          userId: string;
          name: string;
          amountCents: number;
          count: number;
        }[];
        /** What the bar, the kitchen and the house are holding. */
        pools: { pool: string; amountCents: number; count: number }[];
        mine?: boolean;
      }>("/api/pos/tips"),
  });

  /**
   * One person's night: what they sold, who they served, what they are owed.
   *
   * Opened from the row rather than listed for everybody, because a floor of
   * eight servers is eight panels nobody reads. The figures are a payroll
   * document, so the button needs `pos:manage` — a server reads their own from
   * the till, where they are standing.
   */
  const night = useQuery({
    queryKey: ["pos", "shift-report", shiftRead],
    enabled: shiftRead !== null,
    queryFn: () =>
      api<{
        shift: {
          name: string;
          startedAt: string;
          onNow: boolean;
          closedOffBy: string | null;
          closedOffNote: string | null;
        };
        figures: {
          bills: number;
          salesCents: number;
          tableBills: number;
          covers: number;
          perCoverCents: number;
          voids: number;
          voidedCents: number;
          discounts: number;
          discountedCents: number;
          comps: number;
          compedCents: number;
          tipsEarnedCents: number;
          tipsOwedCents: number;
        };
      }>(`/api/pos/shifts/${shiftRead}/report`),
  });

  const timesheet = useQuery({
    queryKey: ["pos", "timesheet"],
    queryFn: () =>
      api<{
        days: number;
        people: {
          userId: string;
          name: string;
          minutes: number;
          shifts: number;
          shiftId: string | null;
          onNow: boolean;
          since: string | null;
          terminalId: string | null;
        }[];
      }>("/api/pos/shifts"),
  });

  const clockOut = useMutation({
    mutationFn: (userId: string) =>
      api("/api/pos/shifts/clock-out", {
        method: "POST",
        body: JSON.stringify({
          userId,
          note: "closed off from the shift list",
        }),
      }),
    onSuccess: () => {
      client.invalidateQueries({ queryKey: ["pos", "timesheet"] });
    },
  });

  const payTips = useMutation({
    mutationFn: ({ userId, pool }: { userId: string; pool?: string }) =>
      api<{ paidCents: number; count: number }>("/api/pos/tips/payout", {
        method: "POST",
        body: JSON.stringify(pool ? { userId, pool } : { userId }),
      }),
    onSuccess: () => {
      client.invalidateQueries({ queryKey: ["pos", "tips"] });
      // The drawer is lighter by it, so the expectation has moved too.
      client.invalidateQueries({ queryKey: ["pos", "drawer"] });
      client.invalidateQueries({ queryKey: ["pos", "cash-up"] });
    },
  });

  const xRead = useQuery({
    queryKey: ["pos", "x", x],
    enabled: x !== null,
    queryFn: () => api<{ cashUp: CashUp }>(`/api/pos/drawers/${x}/cash-up`),
  });

  /*
   * The day after, when somebody asks for a copy of Tuesday's coffee.
   *
   * A manager's read rather than the counter's: a list of receipts is a list of
   * takings. Reprinting from here is the same logged act it is on the till, and
   * the copy that comes out says it is a copy.
   */
  // Paged like the Z reports above, for the same reason: a café passes a
  // hundred receipts by lunchtime.
  const issued = useInfiniteQuery({
    queryKey: ["pos", "receipts"],
    initialPageParam: null as number | null,
    getNextPageParam: (last: { before: number | null }) => last.before,
    queryFn: ({ pageParam }) =>
      api<{
        receipts: {
          number: string;
          kind: string;
          ticketId: string;
          issuedAt: string;
          totalCents: number;
        }[];
        before: number | null;
      }>(
        `/api/pos/receipts${pageParam === null ? "" : `?before=${pageParam}`}`,
      ),
  });
  const receiptRows = issued.data?.pages.flatMap((page) => page.receipts) ?? [];

  const save = useMutation({
    mutationFn: () =>
      api("/api/pos/settings", {
        method: "PATCH",
        body: JSON.stringify({
          ...(staffPct.trim()
            ? { staffDiscountMaxPct: percentFrom(staffPct, 0) }
            : {}),
          ...(managerPct.trim()
            ? { managerDiscountMaxPct: percentFrom(managerPct, 0) }
            : {}),
        }),
      }),
    onSuccess: () => {
      setStaffPct("");
      setManagerPct("");
      client.invalidateQueries({ queryKey: ["pos", "settings"] });
    },
  });

  return (
    <Page className="till">
      <div className="grid grid-cols-1 gap-(--gap-stack) lg:grid-cols-2">
        <Card>
          <SectionHeading>Open now</SectionHeading>
          {/*
            The queue behind the till does not reach this screen.
            A sale rung with the network down waits in the terminal's own
            store and the counter is told so. These three lists are plain
            reads, and a read that failed drew exactly what an empty answer
            draws — so all three now say the failure first.

            This one is the dangerous one. "No drawer is open", told to
            somebody standing at an open drawer, is how a second drawer gets
            opened against the same shift and the count comes out wrong.
          */}
          {open.error ? (
            <ErrorNote error={open.error} />
          ) : open.data?.drawers.length ? (
            <div className="mt-2 flex flex-col gap-(--gap-toolbar)">
              {open.data.drawers.map((drawer) => (
                <Button
                  key={drawer.id}
                  variant={x === drawer.id ? "primary" : "secondary"}
                  aria-pressed={x === drawer.id}
                  className="w-full py-3 text-left"
                  onClick={() => setX(x === drawer.id ? null : drawer.id)}
                >
                  {drawer.terminalId ?? "Till"} · opened{" "}
                  {new Date(drawer.openedAt).toLocaleTimeString()}
                </Button>
              ))}
            </div>
          ) : (
            <p className="mt-2" style={muted}>
              No drawer is open.
            </p>
          )}
          {/* An X reads the shift without closing it, which is the whole
            difference between an X and a Z. */}
          {xRead.data ? <Summary figures={xRead.data.cashUp} /> : null}
        </Card>

        <Card>
          <SectionHeading>Who is on</SectionHeading>
          <p style={muted}>
            Hours punched at a till, which is a different question from who had
            the cash — somebody carrying plates all night never opens a drawer.
          </p>
          {timesheet.error ? <ErrorNote error={timesheet.error} /> : null}
          {timesheet.data?.people.length === 0 ? (
            <p className="mt-2" style={muted}>
              Nobody has clocked in this week.
            </p>
          ) : null}
          {timesheet.data?.people.length ? (
            <Table headers={["Who", "", ""]}>
              {timesheet.data.people.map((person) => (
                <Row key={person.userId}>
                  <td>
                    {person.name}
                    {person.onNow ? (
                      <span className="ml-2 text-sm font-medium">
                        on since{" "}
                        {person.since
                          ? new Date(person.since).toLocaleTimeString()
                          : ""}
                        {person.terminalId ? ` · ${person.terminalId}` : ""}
                      </span>
                    ) : null}
                  </td>
                  <td className="text-right" style={muted}>
                    {hoursAndMinutes(person.minutes)} over {person.shifts} shift
                    {person.shifts === 1 ? "" : "s"}
                  </td>
                  <td className="text-right">
                    {/*
                      A shift left running overnight is the commonest thing that
                      happens to a clock, and only a manager can close one off
                      for somebody — recorded as having been closed off, so a
                      timesheet can tell a correction from a day's work.
                    */}
                    {person.shiftId ? (
                      <Button
                        variant={
                          shiftRead === person.shiftId ? "primary" : "secondary"
                        }
                        aria-pressed={shiftRead === person.shiftId}
                        needs={{ pos: ["manage"] }}
                        onClick={() =>
                          setShiftRead(
                            shiftRead === person.shiftId
                              ? null
                              : person.shiftId,
                          )
                        }
                      >
                        {person.onNow ? "Tonight" : "Last shift"}
                      </Button>
                    ) : null}
                    {person.onNow ? (
                      <ConfirmButton
                        variant="secondary"
                        needs={{ pos: ["manage"] }}
                        title="Clock them out"
                        message={`End ${person.name}'s shift? It is recorded as closed off by you.`}
                        confirmLabel="Clock out"
                        onConfirm={() => clockOut.mutate(person.userId)}
                      >
                        Clock out
                      </ConfirmButton>
                    ) : null}
                  </td>
                </Row>
              ))}
            </Table>
          ) : null}
          {clockOut.error ? <ErrorNote error={clockOut.error} /> : null}

          {/*
            What one shift came to.

            Not the cash-up, and the wording says so: a cash-up balances a box,
            this says who served what. The two will not agree on a night where a
            manager tendered somebody else's tables, and both are right.
          */}
          {night.error ? <ErrorNote error={night.error} /> : null}
          {shiftRead && night.data ? (
            <div className="mt-3 border-t pt-3">
              <p className="font-medium">
                {night.data.shift.name} ·{" "}
                {new Date(night.data.shift.startedAt).toLocaleString()}
                {night.data.shift.onNow ? " · still on" : ""}
              </p>
              {/* Whose decision the end of this shift was. Nothing shown when
                  they clocked themselves out, which is the ordinary case — this
                  line only appears where the hours are somebody's judgement
                  rather than somebody's punch, and the hours below it are a
                  payroll figure. */}
              {night.data.shift.closedOffBy ? (
                <p className="mt-1 text-sm" style={muted}>
                  Clocked out by {night.data.shift.closedOffBy}, not by them
                  {night.data.shift.closedOffNote
                    ? ` — ${night.data.shift.closedOffNote}`
                    : ""}
                </p>
              ) : null}
              <table className="mt-2 w-full text-sm">
                <tbody>
                  {(
                    [
                      [
                        "Sold",
                        money(night.data.figures.salesCents),
                        `${night.data.figures.bills} bill${
                          night.data.figures.bills === 1 ? "" : "s"
                        }`,
                      ],
                      [
                        "Covers",
                        String(night.data.figures.covers),
                        night.data.figures.covers
                          ? `${money(
                              night.data.figures.perCoverCents,
                            )} a head over ${night.data.figures.tableBills} table${
                              night.data.figures.tableBills === 1 ? "" : "s"
                            }`
                          : "no tables",
                      ],
                      [
                        "Tips owed",
                        money(night.data.figures.tipsOwedCents),
                        `${money(night.data.figures.tipsEarnedCents)} earned`,
                      ],
                      [
                        "Voids",
                        money(night.data.figures.voidedCents),
                        `${night.data.figures.voids}`,
                      ],
                      [
                        "Discounts",
                        money(night.data.figures.discountedCents),
                        `${night.data.figures.discounts}`,
                      ],
                      [
                        "On the house",
                        money(night.data.figures.compedCents),
                        `${night.data.figures.comps}`,
                      ],
                    ] as [string, string, string][]
                  ).map(([label, value, note]) => (
                    <tr key={label}>
                      <td style={muted}>{label}</td>
                      <td className="text-right font-medium">{value}</td>
                      <td className="pl-2 text-right" style={muted}>
                        {note}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <p className="mt-2 text-sm" style={muted}>
                Sales and covers belong to whoever served the bill. Voids and
                discounts belong to whoever gave them, which on somebody else's
                table is not the server.
              </p>
            </div>
          ) : null}
        </Card>

        <Card>
          <SectionHeading>Tips to hand over</SectionHeading>
          <p style={muted}>
            A tip taken on a card is the business's to pass on, not to keep.
            Paying one out comes from the drawer open now, which leaves it short
            against its own card takings — that is right, and the count knows.
          </p>
          {tipsOwed.error ? <ErrorNote error={tipsOwed.error} /> : null}
          {tipsOwed.data && tipsOwed.data.owed.length === 0 ? (
            <p className="mt-2" style={muted}>
              Nothing is owed.
            </p>
          ) : null}
          {tipsOwed.data?.owed.length ? (
            <div className="mt-2 flex flex-col gap-(--gap-toolbar)">
              {tipsOwed.data.owed.map((person) => (
                <div
                  key={person.userId}
                  className="flex items-center justify-between gap-(--gap-toolbar)"
                >
                  <span>
                    {person.name}
                    <span className="ml-2 text-sm" style={muted}>
                      {person.count} sale{person.count === 1 ? "" : "s"}
                    </span>
                  </span>
                  <span className="flex items-center gap-(--gap-toolbar)">
                    <span className="font-semibold">
                      {money(person.amountCents)}
                    </span>
                    {/*
                      Not shown at all to somebody reading their own, because
                      there is nothing for them to press: paying a tip out is
                      `pos:manage`, and a button that always refuses is worse
                      than no button.
                    */}
                    {tipsOwed.data?.mine ? null : (
                      <ConfirmButton
                        variant="secondary"
                        needs={{ pos: ["manage"] }}
                        title="Tips paid out"
                        message={`Hand ${person.name} ${money(person.amountCents)} out of this drawer?`}
                        confirmLabel="Paid"
                        onConfirm={() =>
                          payTips.mutate({ userId: person.userId })
                        }
                      >
                        Paid
                      </ConfirmButton>
                    )}
                  </span>
                </div>
              ))}
            </div>
          ) : null}
          {/*
            And what the pools are holding, which nothing had ever shown.

            A pool share carries no person, because the till does not know who
            was on the bar — so the money sat in Tips Payable with no screen
            naming it and no route out of it. Dividing one is still somebody's
            decision: the business picks who receives it and the till records
            where it went.
          */}
          {tipsOwed.data?.pools?.length ? (
            <div className="mt-4 border-t pt-3">
              <p className="text-sm" style={muted}>
                Shared out, waiting for somebody to be handed it.
              </p>
              <div className="mt-2 flex flex-col gap-(--gap-toolbar)">
                {tipsOwed.data.pools.map((pool) => (
                  <div
                    key={pool.pool}
                    className="flex items-center justify-between gap-(--gap-toolbar)"
                  >
                    <span className="capitalize">
                      {pool.pool}
                      <span className="ml-2 text-sm" style={muted}>
                        {pool.count} share{pool.count === 1 ? "" : "s"}
                      </span>
                    </span>
                    <span className="flex items-center gap-(--gap-toolbar)">
                      <span className="font-semibold">
                        {money(pool.amountCents)}
                      </span>
                      <Select
                        aria-label={`Who takes the ${pool.pool} share`}
                        value={payPoolTo[pool.pool] ?? ""}
                        onChange={(e) =>
                          setPayPoolTo({
                            ...payPoolTo,
                            [pool.pool]: e.target.value,
                          })
                        }
                      >
                        <option value="">Paid to…</option>
                        {(timesheet.data?.people ?? []).map((person) => (
                          <option key={person.userId} value={person.userId}>
                            {person.name}
                          </option>
                        ))}
                      </Select>
                      <ConfirmButton
                        variant="secondary"
                        needs={{ pos: ["manage"] }}
                        disabled={!payPoolTo[pool.pool]}
                        title={`The ${pool.pool} share, paid out`}
                        message={`Hand ${money(pool.amountCents)} out of this drawer, and record it as the ${pool.pool} share?`}
                        confirmLabel="Paid"
                        onConfirm={() =>
                          payTips.mutate({
                            userId: payPoolTo[pool.pool] as string,
                            pool: pool.pool,
                          })
                        }
                      >
                        Paid
                      </ConfirmButton>
                    </span>
                  </div>
                ))}
              </div>
            </div>
          ) : null}
          {payTips.error ? <ErrorNote error={payTips.error} /> : null}
        </Card>

        <Card>
          <SectionHeading>What may be taken off</SectionHeading>
          <p style={muted}>
            Past the counter's own limit, somebody who may refund has to be the
            one giving it. An unlimited discount is a refund with no paperwork.
          </p>
          <Field
            label="A counter shift"
            hint={
              till.data
                ? `Now ${till.data.settings.staffDiscountMaxPct}% of a sale.`
                : undefined
            }
          >
            <Input
              figure="percent"
              figureDecimals={0}
              value={staffPct}
              placeholder={
                till.data ? String(till.data.settings.staffDiscountMaxPct) : ""
              }
              onChange={(e) => setStaffPct(e.target.value)}
            />
          </Field>
          <Field label="Somebody who may refund" hint="Percent of a sale.">
            <Input
              figure="percent"
              figureDecimals={0}
              value={managerPct}
              placeholder="100"
              onChange={(e) => setManagerPct(e.target.value)}
            />
          </Field>
          {save.error ? <ErrorNote error={save.error} /> : null}
          <Button
            needs={{ pos: ["manage"] }}
            className="mt-3 w-full py-3"
            disabled={
              (!staffPct.trim() && !managerPct.trim()) ||
              save.isPending ||
              typed.problem(staffPct, "percent", 0) !== undefined ||
              typed.problem(managerPct, "percent", 0) !== undefined
            }
            onClick={() => save.mutate()}
          >
            Save
          </Button>
        </Card>

        <Card className="lg:col-span-2">
          <SectionHeading>Counted shifts</SectionHeading>
          {/* "Nothing counted yet", about shifts that were counted, is the
              app telling a business its takings are missing. */}
          {zs.error ? (
            <ErrorNote error={zs.error} />
          ) : zRows.length ? (
            <Table
              headers={[
                "Shift",
                "Till",
                "Closed",
                // A drawer short by forty is a different conversation
                // depending on whether whoever worked it also counted it, and
                // that is the one thing the list never said.
                "Counted by",
                { label: "Counted", money: true },
                { label: "Variance", money: true },
              ]}
            >
              {zRows.map((row) => (
                <Row key={row.zNumber}>
                  <td>
                    <button
                      type="button"
                      className="underline"
                      onClick={() =>
                        setReading(reading === row.zNumber ? null : row.zNumber)
                      }
                    >
                      Z{row.zNumber}
                    </button>
                  </td>
                  <td style={muted}>{row.terminalId ?? "Till"}</td>
                  <td style={muted}>
                    {new Date(row.closedAt).toLocaleString()}
                  </td>
                  <td style={muted}>
                    {row.closedByName}
                    {row.closedByName === row.userName
                      ? ""
                      : ` (${row.userName}'s shift)`}
                  </td>
                  <td className="money">{money(row.countedCents)}</td>
                  <td className="money font-medium">
                    {row.varianceCents === 0
                      ? "counts out"
                      : `${row.varianceCents < 0 ? "short" : "over"} ${money(Math.abs(row.varianceCents))}`}
                  </td>
                </Row>
              ))}
            </Table>
          ) : (
            <Empty title="Nothing counted yet">
              A shift appears here when somebody counts the drawer and closes
              it.
            </Empty>
          )}
          <Older list={zs} />
          {z.data ? <Summary figures={z.data.closure} /> : null}
        </Card>

        <Card className="lg:col-span-2">
          <SectionHeading>Receipts</SectionHeading>
          {/* Same again: somebody asking for a copy of Tuesday's coffee is
              told none was ever issued. */}
          {issued.error ? (
            <ErrorNote error={issued.error} />
          ) : receiptRows.length ? (
            <Table
              headers={[
                "Receipt",
                "Kind",
                "Issued",
                { label: "Total", money: true },
                "",
              ]}
            >
              {receiptRows.map((row) => (
                <Row key={row.number}>
                  <td className="font-medium">{row.number}</td>
                  <td style={muted}>
                    {row.kind === "refund" ? "refund" : "sale"}
                  </td>
                  <td style={muted}>
                    {new Date(row.issuedAt).toLocaleString()}
                  </td>
                  <td className="money">{money(row.totalCents)}</td>
                  <td className="w-48">
                    <ReceiptPanel
                      ticketId={row.ticketId}
                      kind={row.kind === "refund" ? "refund" : "sale"}
                    />
                  </td>
                </Row>
              ))}
            </Table>
          ) : (
            <Empty title="No receipts yet">
              A receipt appears here the first time somebody asks for one.
            </Empty>
          )}
          <Older list={issued} />
        </Card>
      </div>
    </Page>
  );
}

/** The next hundred of a list read newest first, when there is one. */
function Older({
  list,
}: {
  list: {
    hasNextPage: boolean;
    isFetchingNextPage: boolean;
    fetchNextPage: () => unknown;
  };
}) {
  if (!list.hasNextPage) return null;
  return (
    <Button
      variant="secondary"
      className="mt-2"
      disabled={list.isFetchingNextPage}
      onClick={() => list.fetchNextPage()}
    >
      Show older
    </Button>
  );
}

interface StaffLine {
  userId: string;
  name: string;
  cashSalesCents: number;
  cardSalesCents: number;
  salesCount: number;
  voidCents: number;
  voidCount: number;
  /** How many of those voids were of food the kitchen had already made. */
  wasteCount?: number;
  /** Given on a card this shift, and what of it has been handed over. */
  tipsTakenCents?: number;
  tipsPaidCents?: number;
  discountCents: number;
  discountCount: number;
  compCents: number;
  compCount: number;
  refundCents: number;
  refundCount: number;
}

interface Correction {
  id: string;
  kind: string;
  amountCents: number;
  reason: string;
  performedBy: string;
  approvedBy: string | null;
  ticketNumber: string | null;
  at: string;
}

interface CashUp {
  openingFloatCents: number;
  cashSalesCents: number;
  cashRefundsCents: number;
  payoutsCents: number;
  dropsCents: number;
  cardSalesCents: number;
  expectedCents: number;
  staff: StaffLine[];
  corrections: Correction[];
}

interface Closure {
  zNumber: number;
  /** Whose shift it was, and who counted the drawer — not always the same. */
  userName: string;
  closedByName: string;
  expectedCents: number;
  countedCents: number;
  varianceCents: number;
  openingFloatCents: number;
  cashSalesCents: number;
  cashRefundsCents: number;
  payoutsCents: number;
  dropsCents: number;
  cardSalesCents: number;
  summary: { staff: StaffLine[]; corrections: Correction[] };
}

/**
 * A shift, read.
 *
 * The same shape whether it is an X taken at three o'clock or a Z read next
 * year, because they answer the same question and a business that had to learn
 * two layouts would read neither.
 */
function Summary({ figures }: { figures: CashUp | Closure }) {
  const staff =
    "summary" in figures ? figures.summary.staff : (figures.staff ?? []);
  const corrections =
    "summary" in figures
      ? figures.summary.corrections
      : (figures.corrections ?? []);
  const nameOf = (id: string) =>
    staff.find((s) => s.userId === id)?.name ?? "somebody";

  return (
    <div className="mt-3 border-t pt-3">
      <table className="w-full text-sm">
        <tbody>
          {[
            ["Float put in", figures.openingFloatCents],
            ["Cash taken", figures.cashSalesCents],
            ["Refunded in cash", -figures.cashRefundsCents],
            ["Paid out", -figures.payoutsCents],
            ["Dropped to the safe", -figures.dropsCents],
            ["On the card machine", figures.cardSalesCents],
            ["Expected in the drawer", figures.expectedCents],
          ].map(([label, amount]) => (
            <tr key={String(label)}>
              <td style={muted}>{label}</td>
              <td className="text-right">{money(Number(amount))}</td>
            </tr>
          ))}
          {"countedCents" in figures ? (
            <>
              <tr>
                <td style={muted}>Counted</td>
                <td className="text-right">{money(figures.countedCents)}</td>
              </tr>
              <tr>
                <td className="pt-1 font-medium">
                  {figures.varianceCents === 0
                    ? "It counts out"
                    : figures.varianceCents < 0
                      ? "Short by"
                      : "Over by"}
                </td>
                <td className="pt-1 text-right text-lg font-semibold">
                  {money(Math.abs(figures.varianceCents))}
                </td>
              </tr>
            </>
          ) : null}
        </tbody>
      </table>

      {/* Per person, which is what makes a shortfall somebody's rather than
          the shop's. */}
      <SectionHeading level={3}>Who took what</SectionHeading>
      {/*
        Three of the four columns say what they are in the cell — "3 sales",
        "£40.00 cash" — so only the first is given a heading. A row of labels
        repeating the words already under them is noise, and the words are
        what makes a figure readable when it is read out to somebody.
      */}
      <Table headers={["Who", "", "", ""]}>
        {staff.map((person) => (
          <Row key={person.userId}>
            <td>{person.name}</td>
            <td className="text-right" style={muted}>
              {person.salesCount} sale{person.salesCount === 1 ? "" : "s"}
            </td>
            <td className="text-right">{money(person.cashSalesCents)} cash</td>
            <td className="text-right" style={muted}>
              {person.voidCount} void
              {/*
                Said beside the count rather than as a figure of its own.

                "Four voids" and "four voids, two already made" are different
                conversations with somebody, and the second one is the only one
                worth having — a void before the kitchen heard about it cost the
                business nothing. Shown only when there is some, because a
                parenthesis reading "0 already made" on every line is noise on
                the one screen that has to be scannable.
              */}
              {person.wasteCount ? ` (${person.wasteCount} already made)` : ""}
              {" · "}
              {money(person.discountCents)} off · {money(person.compCents)}{" "}
              comped · {money(person.refundCents)} back
              {/*
                What is still owed them, on its own line and only when there is
                some.

                Money the business is holding for a person is not in the same
                category as the corrections beside it, and burying it at the end
                of that run of figures is how somebody goes home unpaid. A tip
                taken on a card arrives through the bank, so handing it over
                makes this box short against its own card takings — which is
                correct, and the reason the figure belongs on the screen where
                the box is counted.
              */}
              {(person.tipsTakenCents ?? 0) - (person.tipsPaidCents ?? 0) >
              0 ? (
                <div className="font-medium">
                  {money(
                    (person.tipsTakenCents ?? 0) - (person.tipsPaidCents ?? 0),
                  )}{" "}
                  in tips still owed
                </div>
              ) : null}
              {person.tipsPaidCents ? (
                <div style={muted}>
                  {money(person.tipsPaidCents)} in tips paid out
                </div>
              ) : null}
            </td>
          </Row>
        ))}
      </Table>

      {/*
        Every correction, one by one. A total nobody can itemise explains
        nothing, and the classic scam is a pattern of small voids rather than
        one large one.
      */}
      <SectionHeading level={3}>Every correction</SectionHeading>
      {corrections.length === 0 ? (
        <p style={muted}>None.</p>
      ) : (
        <Table
          headers={[
            "What",
            "Sale",
            { label: "Amount", money: true },
            "By",
            "Approved",
            "Why",
          ]}
        >
          {corrections.map((row) => (
            <Row key={row.id}>
              <td className="capitalize">{row.kind}</td>
              <td style={muted}>{row.ticketNumber ?? ""}</td>
              <td className="money">{money(row.amountCents)}</td>
              <td style={muted}>{nameOf(row.performedBy)}</td>
              <td style={muted}>
                {row.approvedBy ? `approved by ${nameOf(row.approvedBy)}` : ""}
              </td>
              <td>{row.reason}</td>
            </Row>
          ))}
        </Table>
      )}
    </div>
  );
}

/**
 * The till for somebody who may look and not sell.
 *
 * `pos: read` opened the till and drew nothing: the sale screen starts from the
 * catalogue, which a till-only reader holds no permission for, so it stopped at
 * an error with no words on it. What a supervisor or a kitchen screen wants is
 * what is open — which tables, who is serving, what is on each bill — and none
 * of the buttons that ring, take money or take anything back.
 */
function OpenTickets() {
  const [open, setOpen] = useState<string | null>(null);
  const list = useQuery({
    queryKey: ["pos", "tickets", "open"],
    queryFn: () =>
      api<{
        tickets: {
          id: string;
          number: string;
          label: string | null;
          orderType: string;
          guests: number | null;
          openedAt: string;
        }[];
      }>("/api/pos/tickets"),
    // A screen on the wall, so it keeps itself current.
    refetchInterval: 15_000,
  });
  const one = useQuery({
    queryKey: ["pos", "ticket", open],
    enabled: Boolean(open),
    queryFn: () =>
      api<{
        lines: {
          id: string;
          name: string;
          quantity: number;
          note: string | null;
        }[];
        totals: { totalCents: number } | null;
      }>(`/api/pos/tickets/${open}`),
  });

  if (list.isLoading) return <Loading />;
  if (list.error) return <ErrorNote error={list.error} />;
  const tickets = list.data?.tickets ?? [];

  return (
    <Page>
      <p className="text-sm" style={muted}>
        What is open right now. Ringing up, taking payment and voiding need
        somebody who may sell.
      </p>
      {tickets.length === 0 ? (
        <Empty title="Nothing open">
          Every sale is settled. A new one appears here the moment it is rung
          up.
        </Empty>
      ) : (
        <Table headers={["Ticket", "What", "Guests", "Opened", ""]}>
          {tickets.map((t) => (
            <Row key={t.id}>
              <td className="py-2 font-medium">{t.label ?? t.number}</td>
              <td style={muted}>{t.orderType}</td>
              <td style={muted}>{t.guests ?? "—"}</td>
              <td style={muted}>
                {new Date(t.openedAt).toLocaleTimeString([], {
                  hour: "2-digit",
                  minute: "2-digit",
                })}
              </td>
              <td className="text-right">
                <button
                  type="button"
                  className="link-muted text-xs"
                  aria-expanded={open === t.id}
                  aria-label={`What is on ${t.label ?? t.number}`}
                  onClick={() => setOpen(open === t.id ? null : t.id)}
                >
                  {open === t.id ? "Close" : "Show"}
                </button>
              </td>
            </Row>
          ))}
        </Table>
      )}
      {open ? (
        <Card className="mt-(--gap-stack) p-(--pad-panel)">
          {one.isLoading ? (
            <Loading />
          ) : one.error ? (
            <ErrorNote error={one.error} />
          ) : (one.data?.lines ?? []).length === 0 ? (
            <p style={muted}>Nothing on it yet.</p>
          ) : (
            <>
              <ul className="flex flex-col gap-(--gap-tight)">
                {(one.data?.lines ?? []).map((line) => (
                  <li key={line.id}>
                    {line.quantity} × {line.name}
                    {line.note ? (
                      <span style={muted}> — {line.note}</span>
                    ) : null}
                  </li>
                ))}
              </ul>
              {one.data?.totals ? (
                <p className="mt-2 font-medium">
                  {money(one.data.totals.totalCents)}
                </p>
              ) : null}
            </>
          )}
        </Card>
      ) : null}
    </Page>
  );
}

/** The sale screen for somebody who may sell; what is open for everybody else. */
function PosScreen() {
  if (may("pos", "sell")) return <Pos />;
  // The till's own target floor: a supervisor reads this on the same touch
  // screen a counter sells on.
  return (
    <div className="till">
      <OpenTickets />
    </div>
  );
}

registerScreen("pos", PosScreen);

/** The twelve flags, with the words a manager reads rather than the field names. */
const SERVING_FLAGS: Array<{ key: string; label: string; hint: string }> = [
  {
    key: "showsTableSelection",
    label: "Ask which table",
    hint: "and keep the sale against it",
  },
  {
    key: "showsGuestCount",
    label: "Ask how many",
    hint: "per-head figures, and firing by course",
  },
  {
    key: "firesToKitchen",
    label: "Send to the kitchen",
    hint: "rather than only onto a receipt",
  },
  {
    key: "prepaid",
    label: "Money first",
    hint: "paid before it is handed over",
  },
  {
    key: "closesOnPayment",
    label: "Paying ends it",
    hint: "off for a tab, and for a delivery still out",
  },
  {
    key: "requiresCustomer",
    label: "Needs a customer",
    hint: "a name, or an address",
  },
  { key: "isDelivery", label: "Goes out on a round", hint: "" },
  {
    key: "asksForHereOrToGo",
    label: "Ask here or to go",
    hint: "it changes the tax in some markets",
  },
  {
    key: "preAuthorises",
    label: "Hold a card",
    hint: "when the tab is opened",
  },
  { key: "isTab", label: "A named tab", hint: "somebody comes back to it" },
  {
    key: "allowsSeats",
    label: "Lines belong to seats",
    hint: "so a bill splits by who ate what",
  },
  {
    key: "consolidatesLines",
    label: "Group identical lines",
    hint: "right at a counter, wrong at a table",
  },
];

interface Share {
  id: string;
  position: number;
  label: string | null;
  amountCents: number;
  status: string;
}

interface Attempt {
  id: string;
  status: "waiting" | "paid" | "failed" | "cancelled";
  amountCents: number;
  message: string | null;
}

interface Reader {
  id: string;
  label: string;
  status: "online" | "offline";
  serialNumber?: string;
}

interface PairedTerminal {
  terminalId: string;
  label: string | null;
  cardReaderId: string | null;
  receiptPrinterId: string | null;
  /** Whether a customer-facing screen is paired to this till. */
  hasDisplay: boolean;
}

interface Roll {
  id: string;
  label: string;
  host: string;
  port: number;
  role: "receipt" | "kitchen";
  transport: "socket" | "cloudprnt";
  drawerPin: number | null;
  enabled: boolean;
  lastOkAt: string | null;
  lastError: string | null;
  lastErrorAt: string | null;
  /** A polling printer only: when it last asked for work. */
  lastSeenAt: string | null;
  /** And what it last said about itself — paper out, cover open. */
  statusText: string | null;
  /** Which format it asks for, which decides whether it can open a drawer. */
  lastMediaType: string | null;
  /** The address it is configured with, or null when this instance has no base. */
  pollUrl: string | null;
  /** How many jobs are waiting for it. */
  waiting: number;
}

interface ServingType {
  id: string;
  code: string;
  name: string;
  position: number;
  active: boolean;
  isDefault: boolean;
  [flag: string]: unknown;
}

/**
 * How this business serves a sale, and when the till asks.
 *
 * A manager's screen, not a counter's — `pos:manage`, the same as the menu.
 * Everything here is configuration: adding kerbside pickup is ticking boxes,
 * which is the whole reason the order type became a row.
 */
function Serving() {
  const client = useQueryClient();
  /*
   * Asked directly rather than hung on a prop.
   *
   * The kit's gated controls take `needs`; a checkbox and a radio have nowhere
   * to put one, so they ask and disable themselves. The nav already decided
   * whether this screen is visible at all — this is for the case where it is
   * visible and somebody's permissions changed under them.
   */
  const mayManage = may("pos", "manage");
  const [name, setName] = useState("");
  const [editing, setEditing] = useState<string | null>(null);
  const [displayUrl, setDisplayUrl] = useState<string | null>(null);
  const [roll, setRoll] = useState({
    label: "",
    host: "",
    port: "9100",
    role: "receipt",
    transport: "cloudprnt",
    pin: "0",
  });

  const types = useQuery({
    queryKey: ["pos", "order-types"],
    queryFn: () => api<{ orderTypes: ServingType[] }>("/api/pos/order-types"),
  });
  const settings = useTillSettings();
  const refresh = () => {
    client.invalidateQueries({ queryKey: ["pos", "order-types"] });
    client.invalidateQueries({ queryKey: ["pos", "settings"] });
  };

  const add = useMutation({
    mutationFn: (input: { name: string }) =>
      api("/api/pos/order-types", {
        method: "POST",
        body: JSON.stringify(input),
      }),
    onSuccess: () => {
      setName("");
      refresh();
    },
  });
  const change = useMutation({
    mutationFn: ({ id, ...patch }: { id: string } & Record<string, unknown>) =>
      api(`/api/pos/order-types/${id}`, {
        method: "PATCH",
        body: JSON.stringify(patch),
      }),
    onSuccess: refresh,
  });
  const splitRules = useMutation({
    mutationFn: (patch: Record<string, unknown>) =>
      api("/api/pos/settings", {
        method: "PATCH",
        body: JSON.stringify(patch),
      }),
    onSuccess: refresh,
  });
  const askWhen = useMutation({
    mutationFn: (servingPrompt: string) =>
      api("/api/pos/settings", {
        method: "PATCH",
        body: JSON.stringify({ servingPrompt }),
      }),
    onSuccess: refresh,
  });

  /*
   * The readers come from the processor on every visit rather than from a copy
   * here. What a reader is called, and whether it is reachable, is the
   * processor's to say — and a list stored on our side is a list that is wrong
   * the first time somebody renames one in their dashboard.
   */
  const readers = useQuery({
    queryKey: ["pos", "readers"],
    queryFn: () =>
      api<{ readers: Reader[]; connected: boolean }>("/api/pos/readers"),
  });
  const paired = useQuery({
    queryKey: ["pos", "terminals"],
    queryFn: () => api<{ terminals: PairedTerminal[] }>("/api/pos/terminals"),
  });
  const pair = useMutation({
    mutationFn: (input: { terminalId: string; cardReaderId: string | null }) =>
      api(`/api/pos/terminals/${encodeURIComponent(input.terminalId)}`, {
        method: "PUT",
        body: JSON.stringify({ cardReaderId: input.cardReaderId }),
      }),
    onSuccess: () => {
      client.invalidateQueries({ queryKey: ["pos", "terminals"] });
    },
  });

  /*
   * The printers, which are ours and so are listed from our own table.
   *
   * The opposite of the readers above: a card reader belongs to the processor
   * and is asked for every time, and a printer is a row here with an address on
   * it. What is *not* stored is whether it works — that is what the test press
   * and the last-error line are for.
   */
  const rolls = useQuery({
    queryKey: ["pos", "printers"],
    queryFn: () => api<{ printers: Roll[] }>("/api/pos/printers"),
  });
  const refreshRolls = () => {
    client.invalidateQueries({ queryKey: ["pos", "printers"] });
    client.invalidateQueries({ queryKey: ["pos", "terminals"] });
  };
  const addRoll = useMutation({
    mutationFn: (input: Record<string, unknown>) =>
      api("/api/pos/printers", { method: "POST", body: JSON.stringify(input) }),
    onSuccess: () => {
      setRoll({
        label: "",
        host: "",
        port: "9100",
        role: "receipt",
        transport: "cloudprnt",
        pin: "0",
      });
      refreshRolls();
    },
  });
  const testRoll = useMutation({
    mutationFn: (id: string) =>
      api(`/api/pos/printers/${id}/test`, { method: "POST", body: "{}" }),
    onSuccess: refreshRolls,
    onError: refreshRolls,
  });
  const changeRoll = useMutation({
    mutationFn: ({ id, ...patch }: { id: string } & Record<string, unknown>) =>
      api(`/api/pos/printers/${id}`, {
        method: "PATCH",
        body: JSON.stringify(patch),
      }),
    onSuccess: refreshRolls,
  });
  const forgetRoll = useMutation({
    mutationFn: (id: string) =>
      api(`/api/pos/printers/${id}`, { method: "DELETE" }),
    onSuccess: refreshRolls,
  });
  const pairRoll = useMutation({
    mutationFn: (input: {
      terminalId: string;
      receiptPrinterId: string | null;
    }) =>
      api(`/api/pos/terminals/${encodeURIComponent(input.terminalId)}`, {
        method: "PUT",
        body: JSON.stringify({ receiptPrinterId: input.receiptPrinterId }),
      }),
    onSuccess: refreshRolls,
  });

  const showDisplay = useMutation({
    mutationFn: (terminalId: string) =>
      api<{ url: string | null }>(
        `/api/pos/terminals/${encodeURIComponent(terminalId)}/display`,
        { method: "PUT", body: JSON.stringify({ paired: true }) },
      ),
    onSuccess: (answer) => {
      setDisplayUrl(answer.url);
      client.invalidateQueries({ queryKey: ["pos", "terminals"] });
    },
  });
  const unpairDisplay = useMutation({
    mutationFn: (terminalId: string) =>
      api(`/api/pos/terminals/${encodeURIComponent(terminalId)}/display`, {
        method: "PUT",
        body: JSON.stringify({ paired: false }),
      }),
    onSuccess: () => {
      setDisplayUrl(null);
      client.invalidateQueries({ queryKey: ["pos", "terminals"] });
    },
  });

  if (types.isLoading) return <Loading />;
  if (types.error) return <ErrorNote error={types.error} />;

  const rows = types.data?.orderTypes ?? [];
  const live = rows.filter((row) => row.active);
  const prompt = settings.data?.settings?.servingPrompt ?? "inline";

  return (
    <Page className="till">
      <div className="grid grid-cols-1 gap-(--gap-stack) lg:grid-cols-2">
        <Card>
          <SectionHeading>Ways you sell</SectionHeading>
          <ul className="mt-2 flex flex-col gap-(--gap-toolbar) text-sm">
            {rows.map((row) => (
              <li key={row.id}>
                <div className="flex items-start justify-between gap-(--gap-toolbar)">
                  <div>
                    <strong>{row.name}</strong>
                    {row.isDefault ? (
                      <span style={muted}> · the usual one</span>
                    ) : null}
                    {row.active ? null : <span style={muted}> · off</span>}
                    {/* The code is shown and never editable: it is what an
                        offline till held yesterday, and what every ticket
                        already rung refers to. */}
                    <div style={muted}>{row.code}</div>
                  </div>
                  <div className="flex gap-(--gap-toolbar)">
                    {/* Named by the way of serving it opens: five of them on
                        this screen all say "Change". */}
                    <Button
                      variant="secondary"
                      aria-label={`${editing === row.id ? "Done with" : "Change"} ${row.name}`}
                      onClick={() =>
                        setEditing(editing === row.id ? null : row.id)
                      }
                    >
                      {editing === row.id ? "Done" : "Change"}
                    </Button>
                  </div>
                </div>

                {editing === row.id ? (
                  <div className="mt-2 flex flex-col gap-(--gap-toolbar)">
                    <Field label="What the button says">
                      <Input
                        defaultValue={row.name}
                        disabled={!mayManage}
                        title={mayManage ? undefined : REFUSED}
                        onBlur={(event) =>
                          change.mutate({
                            id: row.id,
                            name: event.target.value,
                          })
                        }
                      />
                    </Field>

                    {SERVING_FLAGS.map((flag) => (
                      <label
                        key={flag.key}
                        className="flex items-start gap-(--gap-toolbar)"
                      >
                        <input
                          type="checkbox"
                          checked={row[flag.key] === true}
                          disabled={!mayManage}
                          title={mayManage ? undefined : REFUSED}
                          onChange={(event) =>
                            change.mutate({
                              id: row.id,
                              [flag.key]: event.target.checked,
                            })
                          }
                        />
                        <span>
                          {flag.label}
                          {flag.hint ? (
                            <span style={muted}> — {flag.hint}</span>
                          ) : null}
                        </span>
                      </label>
                    ))}

                    <div className="flex gap-(--gap-toolbar)">
                      <Button
                        needs={{ pos: ["manage"] }}
                        variant="secondary"
                        disabled={row.isDefault}
                        onClick={() =>
                          change.mutate({ id: row.id, isDefault: true })
                        }
                      >
                        Make it the usual one
                      </Button>
                      {/*
                        Off rather than gone, and the server refuses the last
                        one: a till with nothing to sell under cannot open a
                        ticket, and the screen that did it would look like it
                        had worked.
                      */}
                      <Button
                        needs={{ pos: ["manage"] }}
                        variant="secondary"
                        disabled={row.active && live.length === 1}
                        onClick={() =>
                          change.mutate({ id: row.id, active: !row.active })
                        }
                      >
                        {row.active ? "Switch it off" : "Switch it back on"}
                      </Button>
                    </div>
                    {row.active && live.length === 1 ? (
                      <p style={muted}>
                        Something has to be left to sell under.
                      </p>
                    ) : null}
                  </div>
                ) : null}
              </li>
            ))}
          </ul>

          <Toolbar>
            <Field label="Add another">
              <Input
                value={name}
                placeholder="Kerbside pickup"
                onChange={(event) => setName(event.target.value)}
              />
            </Field>
            <Button
              needs={{ pos: ["manage"] }}
              disabled={!name.trim() || add.isPending}
              onClick={() => add.mutate({ name: name.trim() })}
            >
              Add
            </Button>
          </Toolbar>
          {add.error ? <ErrorNote error={add.error} /> : null}
          {/* A refused change leaves every box exactly as it was, which from
              the other side of the screen is indistinguishable from a box that
              did not register the tap. */}
          {change.error ? <ErrorNote error={change.error} /> : null}
        </Card>

        <Card>
          <SectionHeading>When the till asks</SectionHeading>
          {/*
            Two flows, on James's instruction of 2 October 2026. A counter and
            a dining room want opposite things here, and the cost of serving
            both is that both get walked before every release.
          */}
          <div className="mt-2 flex flex-col gap-(--gap-toolbar) text-sm">
            <label className="flex items-start gap-(--gap-toolbar)">
              <input
                type="radio"
                name="serving-prompt"
                checked={prompt === "inline"}
                disabled={!mayManage}
                title={mayManage ? undefined : REFUSED}
                onChange={() => askWhen.mutate("inline")}
              />
              <span>
                <strong>On the first item</strong>
                <span style={muted}>
                  {" "}
                  — the keypad opens straight away and the row sits above the
                  basket. A shop with one way of selling never sees it.
                </span>
              </span>
            </label>
            <label className="flex items-start gap-(--gap-toolbar)">
              <input
                type="radio"
                name="serving-prompt"
                checked={prompt === "first"}
                disabled={!mayManage}
                title={mayManage ? undefined : REFUSED}
                onChange={() => askWhen.mutate("first")}
              />
              <span>
                <strong>Before the sale starts</strong>
                <span style={muted}>
                  {" "}
                  — asked first, then the keypad. One extra tap on every sale,
                  which a counter feels and a dining room does not.
                </span>
              </span>
            </label>
          </div>
          {askWhen.error ? <ErrorNote error={askWhen.error} /> : null}
          {live.length === 1 ? (
            <Warning>
              Only one way of selling is switched on, so the till will not ask
              either way.
            </Warning>
          ) : null}
        </Card>

        <Card>
          <SectionHeading>Splitting a bill</SectionHeading>
          {/*
            The owner's call, both of them. Some places split ten ways without
            blinking, some cap it because a bill split twenty ways is twenty
            card fees on one table, and some refuse outright.
          */}
          <label className="mt-2 flex items-start gap-(--gap-toolbar) text-sm">
            <input
              type="checkbox"
              checked={settings.data?.settings?.splitAllowed ?? true}
              disabled={!mayManage}
              title={mayManage ? undefined : REFUSED}
              onChange={(event) =>
                splitRules.mutate({ splitAllowed: event.target.checked })
              }
            />
            <span>Bills can be split</span>
          </label>
          <Field
            label="The most ways one bill may go"
            hint="Leave it blank for no limit."
          >
            {/*
              Keyed on the settings having arrived. The box keeps its own text
              and this screen draws before they have, so it opened empty and
              stayed empty — and leaving it then saved "no limit" over the cap
              the owner had set. A blur that changes nothing sends nothing.
            */}
            <Input
              key={settings.data ? "loaded" : "loading"}
              inputMode="numeric"
              defaultValue={settings.data?.settings?.splitMaxWays ?? ""}
              disabled={
                !settings.data ||
                !mayManage ||
                !(settings.data?.settings?.splitAllowed ?? true)
              }
              title={mayManage ? undefined : REFUSED}
              onBlur={(event) => {
                // Blank is no limit, which is a thing somebody chose rather
                // than a ceiling they have not reached yet.
                const splitMaxWays = event.target.value
                  ? typedNumber(event.target.value)
                  : null;
                if (
                  !settings.data ||
                  splitMaxWays ===
                    (settings.data.settings?.splitMaxWays ?? null)
                ) {
                  return;
                }
                splitRules.mutate({ splitMaxWays });
              }}
            />
          </Field>
          {splitRules.error ? <ErrorNote error={splitRules.error} /> : null}
        </Card>

        <Card>
          <SectionHeading>Voiding something already made</SectionHeading>
          {/*
            The oldest trick at a counter, and the one control that catches it.

            Taking off something nobody has started is a keystroke. Taking off
            something a chef is part way through is a plate of food off the
            business — ring it, let the kitchen make it, take the money, void it
            once the customer has gone. Asking for a manager on the second and
            not the first is the whole idea.

            Still the owner's call, because in a café where the owner is the
            only manager this means walking to the till for every sent-back
            coffee, and a control somebody turns off wholesale is worse than one
            they were allowed to size.
          */}
          <label className="mt-2 flex items-start gap-(--gap-toolbar) text-sm">
            <input
              type="checkbox"
              checked={settings.data?.settings?.voidMadeNeedsManager ?? true}
              disabled={!mayManage}
              title={mayManage ? undefined : REFUSED}
              onChange={(event) =>
                splitRules.mutate({
                  voidMadeNeedsManager: event.target.checked,
                })
              }
            />
            <span>
              A manager has to void anything the kitchen has already been told
              to make. Cancelling something unsent stays a counter's own.
            </span>
          </label>
        </Card>

        <Card>
          <SectionHeading>Card readers</SectionHeading>
          {/*
            Paired here rather than in the browser.

            A reader is a physical object standing beside one till, and keeping
            the pairing in the tablet's own storage means clearing site data
            detaches the card machine — the till forgets how to take a card and
            nothing on the screen says why.
          */}
          {readers.isLoading ? <Loading /> : null}
          {readers.data && !readers.data.connected ? (
            <Warning>
              No card processor is connected, so there are no readers to pair.
              Connect one in Settings → Connections. A till with none still
              takes cash and still records what a machine beside it printed.
            </Warning>
          ) : null}
          {readers.data?.connected && readers.data.readers.length === 0 ? (
            <p className="mt-2 text-sm" style={muted}>
              This account has no readers registered with the processor yet.
            </p>
          ) : null}

          {readers.data?.readers.length ? (
            <ul className="mt-2 flex flex-col gap-(--gap-toolbar) text-sm">
              {(paired.data?.terminals ?? []).map((terminal) => (
                <li key={terminal.terminalId}>
                  <Field label={terminal.label || terminal.terminalId}>
                    <Select
                      value={terminal.cardReaderId ?? ""}
                      disabled={!mayManage}
                      title={mayManage ? undefined : REFUSED}
                      onChange={(event) =>
                        pair.mutate({
                          terminalId: terminal.terminalId,
                          // Empty unpairs. The route tells null from absent on
                          // purpose, so renaming a till cannot detach its
                          // reader by accident.
                          cardReaderId: event.target.value || null,
                        })
                      }
                    >
                      <option value="">No reader</option>
                      {readers.data.readers.map((reader) => (
                        <option key={reader.id} value={reader.id}>
                          {reader.label}
                          {reader.status === "offline" ? " (offline)" : ""}
                        </option>
                      ))}
                    </Select>
                  </Field>
                </li>
              ))}
              {(paired.data?.terminals ?? []).length === 0 ? (
                <p style={muted}>
                  No till has opened a drawer yet. One appears here the first
                  morning somebody does, named as it names itself.
                </p>
              ) : null}
            </ul>
          ) : null}
          {pair.error ? <ErrorNote error={pair.error} /> : null}
        </Card>

        <Card>
          <SectionHeading>Printers</SectionHeading>
          <p className="mt-1 text-sm" style={muted}>
            A printer on this network, by address. The drawer plugs into the
            back of a receipt printer and opens when the printer is told to, so
            the drawer is a setting on the printer rather than a thing of its
            own.
          </p>
          {/*
            Said here rather than discovered by somebody with a printer and no
            printout. A browser cannot open a socket and a printer speaks no
            https, so the bytes go out from the server — which has to be able to
            reach the printer. On a self-hosted install it usually can.
          */}
          <p className="mt-1 text-sm" style={muted}>
            Two ways round. A printer that <strong>polls us</strong> asks for
            work over the internet every couple of seconds, so it works wherever
            this is installed and nothing has to be opened on your network. One
            we <strong>dial</strong> is a fraction faster and has to be on the
            same network as this server.
          </p>

          {rolls.isLoading ? <Loading /> : null}
          {rolls.data?.printers.length === 0 ? (
            <Empty title="Nothing is set up to print on yet" />
          ) : null}

          <ul className="mt-2 flex flex-col gap-(--gap-stack) text-sm">
            {(rolls.data?.printers ?? []).map((printer) => (
              <li key={printer.id} className="border-t pt-2 first:border-0">
                <div className="flex flex-wrap items-center justify-between gap-(--gap-toolbar)">
                  <span>
                    <strong>{printer.label}</strong>
                    <span style={muted}>
                      {" "}
                      ·{" "}
                      {printer.transport === "cloudprnt"
                        ? "polls us"
                        : `${printer.host}:${printer.port}`}{" "}
                      · {printer.role === "kitchen" ? "chits" : "receipts"}
                      {printer.drawerPin
                        ? ` · drawer on pin ${printer.drawerPin}`
                        : ""}
                      {printer.waiting ? ` · ${printer.waiting} waiting` : ""}
                      {printer.enabled ? "" : " · switched off"}
                    </span>
                  </span>
                  <span className="flex gap-(--gap-toolbar)">
                    <Button
                      variant="secondary"
                      needs={{ pos: ["manage"] }}
                      /* Visible word first, then which printer: a voice user
                         says what they can see, and twelve controls called
                         "Test" sound identical read aloud. */
                      aria-label={`Test ${printer.label}`}
                      onClick={() => testRoll.mutate(printer.id)}
                    >
                      Test
                    </Button>
                    <Button
                      variant="secondary"
                      needs={{ pos: ["manage"] }}
                      aria-label={`${printer.enabled ? "Switch off" : "Switch on"} ${printer.label}`}
                      onClick={() =>
                        changeRoll.mutate({
                          id: printer.id,
                          enabled: !printer.enabled,
                        })
                      }
                    >
                      {printer.enabled ? "Switch off" : "Switch on"}
                    </Button>
                    <ConfirmButton
                      variant="secondary"
                      needs={{ pos: ["manage"] }}
                      label={`Remove ${printer.label}`}
                      title="Remove this printer"
                      message="Anything paired to it stops printing. Nothing else changes."
                      confirmLabel="Remove"
                      onConfirm={() => forgetRoll.mutate(printer.id)}
                    >
                      Remove
                    </ConfirmButton>
                  </span>
                </div>
                {/*
                  What happened last time, which is the whole reason the columns
                  are on the row. A printer that quietly stops is the complaint
                  every counter has.
                */}
                {/*
                  What the printer says about itself, which only a polling one
                  can tell us — it arrives every couple of seconds whether or not
                  anything is being printed, so this is the one transport that
                  can say "the paper has run out" before somebody tries to use
                  it. First, because it is the thing to act on.
                */}
                {printer.statusText ? (
                  <p className="mt-1 text-sm" style={{ color: "var(--bad)" }}>
                    {printer.statusText}.
                  </p>
                ) : printer.lastError ? (
                  <p className="mt-1 text-sm" style={{ color: "var(--bad)" }}>
                    {printer.lastError}
                  </p>
                ) : printer.lastOkAt ? (
                  <p className="mt-1 text-sm" style={muted}>
                    Last printed{" "}
                    {new Date(printer.lastOkAt).toLocaleString(undefined, {
                      dateStyle: "medium",
                      timeStyle: "short",
                    })}
                    .
                  </p>
                ) : (
                  <p className="mt-1 text-sm" style={muted}>
                    Nothing has been sent to it yet. Press Test.
                  </p>
                )}

                {printer.transport === "cloudprnt" ? (
                  <div className="mt-2 border-t pt-2">
                    {/*
                      The address, shown in full and selectable, because it is
                      typed into the printer's own setup page. Not a link: it is
                      not a page anybody opens, and a link invites somebody to
                      click it and conclude the printer is broken.
                    */}
                    {printer.pollUrl ? (
                      <>
                        <p className="text-sm" style={muted}>
                          Put this address in the printer's own CloudPRNT
                          settings:
                        </p>
                        <code className="mt-1 block select-all break-all text-xs">
                          {printer.pollUrl}
                        </code>
                      </>
                    ) : (
                      <Warning>
                        This instance has not been told its own web address, so
                        there is no address to give the printer. It is{" "}
                        <code>SENTRELLO_BASE_URL</code> in the instance's
                        environment file, and it needs a restart to take.
                        Getting started → Install says where that file is.
                      </Warning>
                    )}
                    <p className="mt-1 text-sm" style={muted}>
                      {printer.lastSeenAt
                        ? `Last asked for work ${new Date(printer.lastSeenAt).toLocaleTimeString()}.`
                        : "It has never asked for work yet — until it does, nothing will print."}
                      {printer.lastMediaType === "text/plain"
                        ? " It takes plain text only, so it cannot open a cash drawer."
                        : ""}
                    </p>
                  </div>
                ) : null}
              </li>
            ))}
          </ul>

          {testRoll.error ? <ErrorNote error={testRoll.error} /> : null}
          {changeRoll.error ? <ErrorNote error={changeRoll.error} /> : null}
          {forgetRoll.error ? <ErrorNote error={forgetRoll.error} /> : null}

          <form
            className="mt-3 border-t pt-3 grid gap-(--gap-toolbar) sm:grid-cols-2"
            onSubmit={(event) => {
              event.preventDefault();
              addRoll.mutate({
                label: roll.label,
                host: roll.host,
                port: Number(roll.port),
                role: roll.role,
                transport: roll.transport,
                drawerPin: Number(roll.pin),
              });
            }}
          >
            <Field label="Name">
              <Input
                value={roll.label}
                placeholder="Front counter"
                onChange={(event) =>
                  setRoll({ ...roll, label: event.target.value })
                }
              />
            </Field>
            {/*
              Polling first, and the default, because it is the one that works
              everywhere. Dialling the printer is faster by one poll interval and
              needs the server on the printer's own network — true in a back
              office, false on a rented server, and a setting whose default
              fails for half of our installs is a support queue.
            */}
            <Field
              label="How it is reached"
              hint={
                roll.transport === "cloudprnt"
                  ? "The printer asks us for work. Works from any network."
                  : "We dial the printer. Needs it on the same network as this server."
              }
            >
              <Select
                value={roll.transport}
                onChange={(event) =>
                  setRoll({ ...roll, transport: event.target.value })
                }
              >
                <option value="cloudprnt">It polls us (recommended)</option>
                <option value="socket">We dial it</option>
              </Select>
            </Field>
            {roll.transport === "socket" ? (
              <>
                <Field label="Address">
                  <Input
                    value={roll.host}
                    placeholder="192.168.1.50"
                    onChange={(event) =>
                      setRoll({ ...roll, host: event.target.value })
                    }
                  />
                </Field>
                <Field label="Port">
                  <Input
                    value={roll.port}
                    inputMode="numeric"
                    onChange={(event) =>
                      setRoll({ ...roll, port: event.target.value })
                    }
                  />
                </Field>
              </>
            ) : null}
            <Field label="Prints">
              <Select
                value={roll.role}
                onChange={(event) =>
                  setRoll({ ...roll, role: event.target.value })
                }
              >
                <option value="receipt">Receipts</option>
                <option value="kitchen">Kitchen chits</option>
              </Select>
            </Field>
            <Field label="Cash drawer">
              <Select
                value={roll.pin}
                onChange={(event) =>
                  setRoll({ ...roll, pin: event.target.value })
                }
              >
                <option value="0">No drawer</option>
                <option value="2">Wired to pin 2</option>
                <option value="5">Wired to pin 5</option>
              </Select>
            </Field>
            <div className="flex items-end">
              <Button type="submit" needs={{ pos: ["manage"] }}>
                Add printer
              </Button>
            </div>
          </form>
          {addRoll.error ? <ErrorNote error={addRoll.error} /> : null}

          {/*
            Which till prints where. Only worth asking once there is more than
            one receipt printer: a shop with one needs no pairing and the server
            uses it, and a shop with two must not have a receipt guessed onto
            the wrong end of the counter.
          */}
          {(rolls.data?.printers ?? []).filter((x) => x.role === "receipt")
            .length > 1 ? (
            <ul className="mt-3 border-t pt-3 flex flex-col gap-(--gap-toolbar) text-sm">
              {(paired.data?.terminals ?? []).map((terminal) => (
                <li key={terminal.terminalId}>
                  <Field label={terminal.label || terminal.terminalId}>
                    <Select
                      value={terminal.receiptPrinterId ?? ""}
                      disabled={!mayManage}
                      title={mayManage ? undefined : REFUSED}
                      onChange={(event) =>
                        pairRoll.mutate({
                          terminalId: terminal.terminalId,
                          receiptPrinterId: event.target.value || null,
                        })
                      }
                    >
                      <option value="">No printer</option>
                      {(rolls.data?.printers ?? [])
                        .filter((x) => x.role === "receipt")
                        .map((printer) => (
                          <option key={printer.id} value={printer.id}>
                            {printer.label}
                          </option>
                        ))}
                    </Select>
                  </Field>
                </li>
              ))}
            </ul>
          ) : null}
          {pairRoll.error ? <ErrorNote error={pairRoll.error} /> : null}
        </Card>

        <Card>
          <SectionHeading>Customer screens</SectionHeading>
          <p className="mt-1 text-sm" style={muted}>
            A second screen facing the customer, showing the bill as it is rung
            up. Pairing gives an address to open on that device once — it reads
            this one till and can do nothing else: no tender, no tip, no line.
          </p>
          <ul className="mt-2 flex flex-col gap-(--gap-toolbar) text-sm">
            {(paired.data?.terminals ?? []).map((terminal) => (
              <li
                key={terminal.terminalId}
                className="flex items-center justify-between gap-(--gap-toolbar)"
              >
                <span>
                  {terminal.label || terminal.terminalId}
                  {terminal.hasDisplay ? (
                    <span style={muted}> · a screen is paired</span>
                  ) : null}
                </span>
                <span className="flex gap-(--gap-toolbar)">
                  <Button
                    variant="secondary"
                    needs={{ pos: ["manage"] }}
                    onClick={() => showDisplay.mutate(terminal.terminalId)}
                  >
                    {terminal.hasDisplay ? "New address" : "Pair a screen"}
                  </Button>
                  {terminal.hasDisplay ? (
                    <ConfirmButton
                      variant="secondary"
                      needs={{ pos: ["manage"] }}
                      title="Unpair the screen"
                      message="The address stops working immediately. Anything already showing it goes blank."
                      confirmLabel="Unpair"
                      onConfirm={() =>
                        unpairDisplay.mutate(terminal.terminalId)
                      }
                    >
                      Unpair
                    </ConfirmButton>
                  ) : null}
                </span>
              </li>
            ))}
          </ul>

          {/*
            The address, shown once and plainly.

            It is typed into a tablet with no keyboard worth using, so it is
            selectable text rather than a line of prose with a link in it — and
            it is not stored anywhere on this screen, because the next press of
            "New address" is what replaces it.
          */}
          {displayUrl ? (
            <div className="mt-3 border-t pt-3">
              <p className="text-sm" style={muted}>
                Open this on the customer's screen. Anybody with the address can
                watch that till's bill, so treat it like a key.
              </p>
              <Input
                value={displayUrl}
                aria-label="Customer screen address"
                readOnly
                onChange={() => undefined}
                className="mt-1"
              />
            </div>
          ) : null}
          {showDisplay.error ? <ErrorNote error={showDisplay.error} /> : null}
          {unpairDisplay.error ? (
            <ErrorNote error={unpairDisplay.error} />
          ) : null}
        </Card>
      </div>
    </Page>
  );
}

/**
 * The pass: what the kitchen has been told, in the order it was told.
 *
 * One screen, no stations. Routing an item to a hot line or a cold line is a
 * layer on top of this and one that cannot be designed without a kitchen to
 * stand in — so the till ships the part that is right in every kitchen, and the
 * part that depends on somebody's floor plan waits for somebody's floor plan.
 *
 * **It is read at arm's length.** A chef is two metres from a tablet with their
 * hands full, so the item is large, the detail is directly under it, and there
 * are two buttons per chit and nothing else. No filters, no sort, no search:
 * oldest first, always, because a list that reorders itself while somebody is
 * reading it is a list that loses a ticket.
 */
interface PassLine {
  id: string;
  lineId: string;
  quantity: number;
  name: string;
  note: string | null;
  startedAt: string | null;
  readyAt: string | null;
}

interface PassChit {
  ticketId: string;
  round: number;
  firedAt: string;
  /** Which till it came from, and who was on it — who to ask about it. */
  terminalId: string | null;
  firedByName: string | null;
  lines: PassLine[];
}

/** How long ago, in the only unit a kitchen cares about. */
function minutesSince(when: string): number {
  return Math.max(
    0,
    Math.round((Date.now() - new Date(when).getTime()) / 60000),
  );
}

function Pass() {
  const client = useQueryClient();
  /*
   * Polled, not pushed.
   *
   * A socket would be the obvious answer and is the wrong first one here: this
   * module is built to work on a box under a counter with no reverse proxy
   * tuned for long-lived connections, and a kitchen screen that silently stops
   * updating is worse than one that is eight seconds behind. Eight seconds is
   * well inside the time it takes to read a chit and pick up a pan.
   */
  const pass = useQuery({
    queryKey: ["pos", "pass"],
    queryFn: () =>
      api<{
        chits: PassChit[];
        tickets: { id: string; number: string; label: string | null }[];
      }>("/api/pos/pass"),
    refetchInterval: 8000,
  });

  const stage = useMutation({
    mutationFn: ({ fireId, to }: { fireId: string; to: string }) =>
      api(`/api/pos/pass/${fireId}/${to}`, { method: "POST" }),
    onSuccess: () => client.invalidateQueries({ queryKey: ["pos", "pass"] }),
  });

  const chits = pass.data?.chits ?? [];
  const heads = pass.data?.tickets ?? [];

  return (
    <Page className="till">
      <Toolbar>
        <SectionHeading>Pass</SectionHeading>
        <span style={muted}>
          {chits.length === 0
            ? "Nothing waiting"
            : `${chits.length} ${chits.length === 1 ? "chit" : "chits"}`}
        </span>
      </Toolbar>
      {pass.isLoading ? <Loading /> : null}
      {pass.error ? <ErrorNote error={pass.error} /> : null}
      {!pass.isLoading && chits.length === 0 ? (
        <Empty title="Nothing waiting">
          A sale appears here when somebody presses Send at the till, or pays
          for one at a counter.
        </Empty>
      ) : null}

      {/*
        A column per chit on a wide screen and one column on a phone. Not a
        table: what a chef picks up is a chit, and a row per item spread across
        four columns of metadata is the arrangement that makes somebody cook the
        wrong round.
      */}
      <div className="grid gap-(--gap-stack) md:grid-cols-2 xl:grid-cols-3">
        {chits.map((chit) => {
          const head = heads.find((t) => t.id === chit.ticketId);
          const cancelled = chit.lines.every((line) => line.quantity < 0);
          return (
            <Card key={`${chit.ticketId}-${chit.round}`}>
              <Toolbar>
                <SectionHeading>
                  {head?.label || head?.number || "Sale"}
                  {chit.round > 1 ? ` · round ${chit.round}` : ""}
                </SectionHeading>
                <span style={muted}>{minutesSince(chit.firedAt)} min</span>
              </Toolbar>
              {/*
                Who to ask, under the heading and small.

                A chef with a question about a chit needs a person and a till,
                and neither is the person the sale is against: at a table the
                server who rang the mains is often not the one who opened it.
              */}
              {chit.firedByName || chit.terminalId ? (
                <p className="text-sm" style={muted}>
                  {[chit.firedByName, chit.terminalId]
                    .filter(Boolean)
                    .join(" · ")}
                </p>
              ) : null}
              {cancelled ? <Warning>Cancelled — take this off.</Warning> : null}
              <ul className="mt-2 flex flex-col gap-(--gap-stack)">
                {chit.lines.map((line) => (
                  <li key={line.id}>
                    <div className="flex items-baseline justify-between gap-(--gap-toolbar)">
                      <span className="text-xl font-semibold">
                        {line.quantity < 0
                          ? `Cancel ${-line.quantity} × ${line.name}`
                          : `${line.quantity} × ${line.name}`}
                      </span>
                      {line.readyAt ? (
                        <span className="text-sm">Ready</span>
                      ) : line.startedAt ? (
                        <span className="text-sm" style={muted}>
                          On
                        </span>
                      ) : null}
                    </div>
                    {line.note ? (
                      <div className="text-base font-medium">{line.note}</div>
                    ) : null}
                    {/*
                      Two buttons, and the second only after the first.

                      A chef who has not started something cannot have plated
                      it, and offering both at once is how a screen gets cleared
                      by somebody tidying up. `pos:sell` rather than a
                      permission of its own — see the nav entry.
                    */}
                    {line.quantity > 0 ? (
                      <div className="mt-1 grid grid-cols-2 gap-(--gap-toolbar)">
                        <Button
                          variant={line.startedAt ? "secondary" : "primary"}
                          className="py-4 text-base"
                          needs={{ pos: ["sell"] }}
                          disabled={line.startedAt !== null}
                          onClick={() =>
                            stage.mutate({ fireId: line.id, to: "started" })
                          }
                        >
                          On
                        </Button>
                        <Button
                          variant={line.readyAt ? "secondary" : "primary"}
                          className="py-4 text-base"
                          needs={{ pos: ["sell"] }}
                          disabled={line.startedAt === null}
                          onClick={() =>
                            stage.mutate({
                              fireId: line.id,
                              to: line.readyAt ? "served" : "ready",
                            })
                          }
                        >
                          {line.readyAt ? "Away" : "Ready"}
                        </Button>
                      </div>
                    ) : null}
                  </li>
                ))}
              </ul>
              {stage.error ? <ErrorNote error={stage.error} /> : null}
            </Card>
          );
        })}
      </div>
    </Page>
  );
}

registerScreen("pos-choices", Choices);
registerScreen("pos-pass", Pass);
registerScreen("pos-serving", Serving);
registerScreen("pos-shifts", Shifts);
registerScreen("pos-room", Room);
registerScreen("pos-room-editor", RoomEditor);

/**
 * Tips, and the charge that is not a tip.
 *
 * One screen because an owner setting this up is deciding one thing — how the
 * money for service reaches people — and the two instruments for it are easy to
 * confuse. The page says which is which, in the words that matter:
 *
 * A **tip** is voluntary. The customer decides it, it belongs to the staff, and
 * the business is only holding it until somebody is handed it.
 *
 * A **service charge** is mandatory. The business sets it, keeps it, and it is
 * revenue — usually taxable revenue. In at least one of our markets it is
 * lawful only once it has been clearly disclosed in advance, which is why this
 * screen will not let one be switched on without the wording.
 *
 * Tipping starts off. It is woven into eating out in the United States and
 * barely exists in the United Kingdom, where a card machine asking for a tip on
 * a sandwich reads as the shop asking for money.
 */
function Gratuity() {
  const client = useQueryClient();
  const settings = useTillSettings();
  const now = settings.data?.settings;

  /*
   * Each box is null until somebody types in it, and null means "leave what is
   * stored alone". These were empty strings shown as `typed || stored`, which
   * could not tell an untouched box from a cleared one: saving the charge with
   * the party size untouched sent null and started charging every bill, and a
   * box somebody emptied snapped back to the stored value instead of clearing.
   */
  const [presets, setPresets] = useState<string | null>(null);
  const [charge, setCharge] = useState<string | null>(null);
  const [minGuests, setMinGuests] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [shares, setShares] = useState<{ to: string; bp: number }[] | null>(
    null,
  );
  /** Each share as typed, so a box that cannot be read can say so. */
  const [shareText, setShareText] = useState<Record<string, string>>({});

  const save = useMutation({
    mutationFn: (patch: Record<string, unknown>) =>
      api("/api/pos/settings", {
        method: "PATCH",
        body: JSON.stringify(patch),
      }),
    onSuccess: () => {
      client.invalidateQueries({ queryKey: ["pos", "settings"] });
    },
  });

  if (settings.isLoading) return <Loading />;
  if (settings.error) return <ErrorNote error={settings.error} />;
  if (!now) return <Loading />;

  const live = shares ?? now.tipShares;
  const sharesTotal = live.reduce((n, s) => n + s.bp, 0);
  const houseShare = live.find((s) => s.to === "house")?.bp ?? 0;

  /** "18%, 20%, 25%" out of basis points, and back again. */
  const asList = (bp: number[]) =>
    bp.map((n) => `${n / 100}`.replace(/\.0$/, "")).join(", ");
  const listed = (text: string) =>
    text
      .split(",")
      .map((part) => part.trim())
      .filter(Boolean);
  const fromList = (text: string) =>
    listed(text)
      .map((part) => percentFrom(part, 2))
      .filter((n) => n > 0);
  /*
   * The first suggestion that is not a percentage. They were filtered out in
   * silence, so "18, 2O, 25" saved two suggestions and said nothing.
   */
  const unreadPreset = listed(presets ?? "")
    .map(
      (part) =>
        // "-5, 10" saved one suggestion and said nothing, the same way: a
        // minus and a nought were both filtered out after they had been read.
        typed.problem(part, "share", 2) ??
        (percentFrom(part, 2) === 0
          ? "A suggested percentage is more than nought."
          : undefined),
    )
    .find((why) => why !== undefined);
  const unreadShare = Object.values(shareText)
    .map((text) => typed.problem(text, "share", 2))
    .find((why) => why !== undefined);

  const setShare = (to: string, percent: string) => {
    // What was typed is kept as typed: the box was printed back from the
    // stored figure on every key, which swallowed the point in "12.5".
    setShareText((all) => ({ ...all, [to]: percent }));
    const bp = percentFrom(percent, 2);
    const next = [...live.filter((s) => s.to !== to)];
    if (bp > 0) next.push({ to, bp });
    // A stable order, so the list does not reshuffle while somebody types.
    const places = ["server", "bar", "kitchen", "house"];
    next.sort((a, b) => places.indexOf(a.to) - places.indexOf(b.to));
    setShares(next);
  };

  return (
    <Page className="till">
      <div className="grid grid-cols-1 gap-(--gap-stack) lg:grid-cols-2">
        <Card>
          <SectionHeading>Tips</SectionHeading>
          <p className="mt-1 text-sm" style={muted}>
            Voluntary, decided by the customer, and the staff's money — the
            business holds it until somebody is handed it. Off unless you turn
            it on, because it means very different things in different
            countries.
          </p>

          <Toolbar>
            <Button
              needs={{ pos: ["manage"] }}
              aria-pressed={now.tipsEnabled}
              onClick={() => save.mutate({ tipsEnabled: !now.tipsEnabled })}
            >
              {now.tipsEnabled ? "Asking for tips ✓" : "Not asking for tips"}
            </Button>
          </Toolbar>

          {now.tipsEnabled ? (
            <>
              <Field label="Suggested percentages">
                <Input
                  value={presets ?? asList(now.tipPresetsBp)}
                  onChange={(e) => setPresets(e.target.value)}
                  placeholder="18, 20, 25"
                />
                {unreadPreset ? (
                  <span
                    role="alert"
                    className="mt-1 block text-xs"
                    style={{ color: "var(--text-danger)" }}
                  >
                    {unreadPreset}
                  </span>
                ) : null}
              </Field>
              <p className="mt-1 text-sm" style={muted}>
                Shown in this order. Leave it empty to ask without suggesting
                anything. A customer can always type their own amount, including
                nothing.
              </p>
              <Toolbar>
                <Button
                  needs={{ pos: ["manage"] }}
                  onClick={() =>
                    save.mutate({ tipPresetsBp: fromList(presets ?? "") })
                  }
                  disabled={presets === null || unreadPreset !== undefined}
                >
                  Save suggestions
                </Button>
              </Toolbar>

              <Field label="Suggest a percentage of">
                <Select
                  needs={{ pos: ["manage"] }}
                  value={now.tipBase}
                  onChange={(e) => save.mutate({ tipBase: e.target.value })}
                >
                  <option value="subtotal">The bill before tax</option>
                  <option value="total">The bill including tax</option>
                </Select>
              </Field>
              <p className="mt-1 text-sm" style={muted}>
                Practice differs and both are normal. On a $100 bill with 9% tax
                the gap at 20% is nearly two dollars, so the receipt says which
                was used.
              </p>
            </>
          ) : null}
        </Card>

        <Card>
          <SectionHeading>Who the tips go to</SectionHeading>
          <p className="mt-1 text-sm" style={muted}>
            Your arrangement, whatever it is — all of it to whoever served, or
            most to them with a share to the bar and the kitchen. It has to add
            up to 100%.
          </p>

          {(["server", "bar", "kitchen", "house"] as const).map((to) => (
            <Field
              key={to}
              label={
                to === "server"
                  ? "Whoever served (%)"
                  : to === "house"
                    ? "The business (%)"
                    : `The ${to} (%)`
              }
            >
              <Input
                figure="share"
                figureDecimals={2}
                value={
                  shareText[to] ??
                  `${(live.find((s) => s.to === to)?.bp ?? 0) / 100}`
                }
                onChange={(e) => setShare(to, e.target.value)}
              />
            </Field>
          ))}

          <p className="mt-2 text-sm" style={muted}>
            {sharesTotal === 10_000
              ? "Adds up to 100%."
              : `Adds up to ${sharesTotal / 100}% — it has to be exactly 100%.`}
          </p>

          {/*
            The one thing the product says about the law, and it says it here
            because this is the field somebody would otherwise set without
            knowing the question exists.

            A house share is unremarkable on a *service charge* — that money is
            the business's own revenue. On a voluntary tip it is a different
            matter, and the rules differ by country and by state. We are not
            going to pretend to know which applies to this business, and we are
            not going to quietly let it be set either.
          */}
          {houseShare > 0 ? (
            <Warning>
              You have given the business a share of the tips. Rules on an
              employer keeping any part of a voluntary tip differ by country and
              by state, and in some places this is not allowed — worth checking
              before you use it. A mandatory service charge is the business's
              own revenue and has no such question hanging over it.
            </Warning>
          ) : null}

          <Toolbar>
            <Button
              needs={{ pos: ["manage"] }}
              onClick={() => save.mutate({ tipShares: live })}
              disabled={sharesTotal !== 10_000 || unreadShare !== undefined}
            >
              Save shares
            </Button>
          </Toolbar>
        </Card>

        <Card>
          <SectionHeading>Service charge</SectionHeading>
          <p className="mt-1 text-sm" style={muted}>
            Mandatory, set by you, and your revenue rather than the staff's —
            usually taxable. Normally added to larger parties. It cannot be
            switched on until you have written what your menu says about it,
            because in some places a required charge is only allowed if
            customers were told in advance.
          </p>

          <Field label="What your menu says">
            <Input
              value={note ?? now.serviceChargeNote ?? ""}
              onChange={(e) => setNote(e.target.value)}
              placeholder="An 18% service charge is added to parties of six or more."
            />
          </Field>

          <Toolbar>
            <Field label="Charge (%)">
              <Input
                figure="share"
                figureDecimals={2}
                value={charge ?? `${now.serviceChargeBp / 100}`}
                onChange={(e) => setCharge(e.target.value)}
                placeholder="18"
              />
            </Field>
            <Field label="Parties of at least">
              <Input
                value={
                  minGuests ??
                  (now.serviceChargeMinGuests === null
                    ? ""
                    : `${now.serviceChargeMinGuests}`)
                }
                onChange={(e) => setMinGuests(e.target.value)}
                placeholder="6"
              />
            </Field>
          </Toolbar>
          <p className="mt-1 text-sm" style={muted}>
            Leave the party size empty to charge every bill. A bill where nobody
            entered a party size is never charged — that is a counter sale, and
            an automatic gratuity on a coffee is not what anybody disclosed.
          </p>

          <Toolbar>
            <Button
              needs={{ pos: ["manage"] }}
              disabled={typed.problem(charge ?? "", "share", 2) !== undefined}
              onClick={() =>
                save.mutate({
                  ...(charge?.trim()
                    ? { serviceChargeBp: percentFrom(charge, 2) }
                    : {}),
                  // An emptied box is sent as "" and stored as no wording.
                  ...(note !== null ? { serviceChargeNote: note.trim() } : {}),
                  ...(minGuests !== null
                    ? {
                        serviceChargeMinGuests: minGuests.trim()
                          ? typedNumber(minGuests, Math.round)
                          : null,
                      }
                    : {}),
                })
              }
            >
              Save charge
            </Button>
            <Button
              needs={{ pos: ["manage"] }}
              aria-pressed={now.serviceChargeEnabled}
              onClick={() =>
                save.mutate({
                  serviceChargeEnabled: !now.serviceChargeEnabled,
                })
              }
            >
              {now.serviceChargeEnabled ? "Charging ✓" : "Not charging"}
            </Button>
          </Toolbar>

          <Toolbar>
            <Button
              needs={{ pos: ["manage"] }}
              aria-pressed={now.serviceChargeTaxable}
              onClick={() =>
                save.mutate({
                  serviceChargeTaxable: !now.serviceChargeTaxable,
                })
              }
            >
              {now.serviceChargeTaxable ? "Taxed ✓" : "Not taxed"}
            </Button>
          </Toolbar>
          <p className="mt-1 text-sm" style={muted}>
            A service charge is usually taxed, because it is revenue rather than
            a gift — but which charges are taxable depends on where you are.
          </p>

          {save.error ? <ErrorNote error={save.error} /> : null}
        </Card>
      </div>
    </Page>
  );
}

registerScreen("pos-gratuity", Gratuity);

/**
 * Who is serving, on a till more than one person works.
 *
 * The device holds one platform session, for the business. The people on the
 * floor tap four digits or scan a badge between customers, and that is what
 * decides whose name goes on a ticket and whose tips those are.
 *
 * Deliberately small and deliberately on the till rather than behind a menu: it
 * is tapped at the start of a shift, on the way past, and after whoever was there
 * walks off with the card machine.
 */
function ServingAs() {
  const client = useQueryClient();
  const [code, setCode] = useState("");

  const who = useQuery({
    queryKey: ["pos", "serving-as"],
    queryFn: () =>
      api<{ servingAs: { userId: string; name: string | null } | null }>(
        `/api/pos/sign-in?terminalId=${encodeURIComponent(terminalName())}`,
      ),
  });

  const signIn = useMutation({
    mutationFn: () =>
      api("/api/pos/sign-in", {
        method: "POST",
        body: JSON.stringify({ code: code.trim(), terminalId: terminalName() }),
      }),
    onSuccess: () => {
      setCode("");
      client.invalidateQueries({ queryKey: ["pos", "serving-as"] });
      // A new person means new tickets belong to them, so anything already on
      // screen is read again rather than left saying the last person's name.
      client.invalidateQueries({ queryKey: ["pos"] });
    },
  });

  const serving = who.data?.servingAs;

  return (
    <Card>
      <SectionHeading>Serving</SectionHeading>
      {serving ? (
        <p className="text-base">
          {serving.name ?? "Signed in"}
          <span className="ml-2 text-sm" style={muted}>
            at {terminalName()}
          </span>
        </p>
      ) : (
        <p className="text-sm" style={muted}>
          Nobody has signed in at this till. Sales will be recorded against the
          account it is signed in as.
        </p>
      )}

      <Toolbar>
        <Field label="Code">
          <Input
            value={code}
            onChange={(e) => setCode(e.target.value)}
            inputMode="numeric"
            placeholder="••••"
            // A badge reader types the badge and presses enter, which is this.
            onKeyDown={(e) => {
              if (e.key === "Enter" && code.trim()) signIn.mutate();
            }}
          />
        </Field>
        <Button
          needs={{ pos: ["sell"] }}
          onClick={() => signIn.mutate()}
          disabled={!code.trim()}
        >
          Sign in
        </Button>
      </Toolbar>
      {signIn.error ? <ErrorNote error={signIn.error} /> : null}
    </Card>
  );
}

/**
 * Giving people a way to sign in, which is a manager's job.
 *
 * The list says whether somebody has a code, never what it is — putting every
 * code in the business into one response would put them into whatever logs and
 * caches sit between here and a browser. A manager who needs to remind somebody
 * sets a new one, which takes a moment and is the safer habit anyway.
 */
function StaffCodes() {
  const client = useQueryClient();
  const [codes, setCodes] = useState<Record<string, string>>({});
  /**
   * What a badge reader sends, captured by scanning one into the box.
   *
   * Kept apart from the code because the two are used differently: a badge is
   * scanned and cannot be read over somebody's shoulder, a code is typed and
   * can. A business may give somebody either or both.
   */
  const [badges, setBadges] = useState<Record<string, string>>({});

  const people = useQuery({
    queryKey: ["pos", "staff"],
    queryFn: () =>
      api<{ members: { userId: string; name: string | null }[] }>(
        "/api/pos/staff",
      ),
  });
  const existing = useQuery({
    queryKey: ["pos", "staff-codes"],
    queryFn: () =>
      api<{
        staffCodes: {
          userId: string;
          hasCode: boolean;
          hasBadge: boolean;
          active: boolean;
        }[];
      }>("/api/pos/staff-codes"),
  });

  const save = useMutation({
    mutationFn: ({
      userId,
      ...change
    }: {
      userId: string;
      code?: string | null;
      badge?: string | null;
    }) =>
      api(`/api/pos/staff-codes/${userId}`, {
        method: "PUT",
        body: JSON.stringify(change),
      }),
    onSuccess: () => {
      client.invalidateQueries({ queryKey: ["pos", "staff-codes"] });
    },
  });

  if (people.isLoading || existing.isLoading) return <Loading />;
  if (people.error) return <ErrorNote error={people.error} />;
  if (existing.error) return <ErrorNote error={existing.error} />;

  const has = (userId: string) =>
    existing.data?.staffCodes.find((c) => c.userId === userId);

  return (
    <Page className="till">
      <Card>
        <SectionHeading>Signing in at a till</SectionHeading>
        <p className="mt-1 text-sm" style={muted}>
          Four to eight digits each, so a sale can say who served it and a tip
          can reach the right person. It is not a password and opens nothing but
          the till — what somebody may do is still their role under Users.
        </p>

        <Table headers={["Who", "Code", "Badge", ""]}>
          {(people.data?.members ?? []).map((person) => (
            <Row key={person.userId}>
              <td className="py-2 font-medium">{person.name ?? "Somebody"}</td>
              <td>
                <Input
                  value={codes[person.userId] ?? ""}
                  aria-label={`Code for ${person.name ?? "Somebody"}`}
                  placeholder={has(person.userId)?.hasCode ? "Set" : "None"}
                  inputMode="numeric"
                  onChange={(e) =>
                    setCodes({ ...codes, [person.userId]: e.target.value })
                  }
                />
              </td>
              <td>
                <Input
                  value={badges[person.userId] ?? ""}
                  aria-label={`Badge for ${person.name ?? "Somebody"}`}
                  placeholder={
                    has(person.userId)?.hasBadge ? "Set" : "Scan one"
                  }
                  onChange={(e) =>
                    setBadges({ ...badges, [person.userId]: e.target.value })
                  }
                />
              </td>
              <td>
                <Button
                  needs={{ pos: ["manage"] }}
                  onClick={() => {
                    /*
                     * Only what was typed is sent. A blank box beside a typed
                     * one means "leave that alone", not "take it away"; both
                     * blank is the clear-both button, and says so.
                     */
                    const code = codes[person.userId]?.trim();
                    const badge = badges[person.userId]?.trim();
                    save.mutate(
                      code || badge
                        ? {
                            userId: person.userId,
                            ...(code ? { code } : {}),
                            ...(badge ? { badge } : {}),
                          }
                        : { userId: person.userId, code: null, badge: null },
                    );
                  }}
                >
                  {codes[person.userId]?.trim() || badges[person.userId]?.trim()
                    ? "Save"
                    : "Clear both"}
                </Button>
              </td>
            </Row>
          ))}
        </Table>
        {save.error ? <ErrorNote error={save.error} /> : null}
      </Card>
    </Page>
  );
}

registerScreen("pos-staff-codes", StaffCodes);

/**
 * Rehearsal mode, and throwing the practice away.
 *
 * The screen's job is to make two things impossible to get wrong: knowing which
 * mode the till is in, and leaving the mode by accident. So the state is the
 * loudest thing on it, and going live confirms with the sentence the server
 * sends back rather than a cheerful one written here.
 */
function Sandbox() {
  const client = useQueryClient();
  const state = useQuery({
    queryKey: ["pos", "sandbox"],
    queryFn: () =>
      api<{
        sandbox: boolean;
        held: {
          bills: number;
          openBills: number;
          takenCents: number;
          openDrawers: number;
        };
      }>("/api/pos/sandbox"),
  });

  const [said, setSaid] = useState<string | null>(null);

  const flip = useMutation({
    mutationFn: (on: boolean) =>
      api<{ note: string }>("/api/pos/sandbox", {
        method: "POST",
        body: JSON.stringify({ on }),
      }),
    onSuccess: (answer) => {
      setSaid(answer.note);
      // Everything the till shows is now about a different kind of sale.
      client.invalidateQueries({ queryKey: ["pos"] });
    },
  });

  const wipe = useMutation({
    mutationFn: () =>
      api<{ bills: number; orders: number; drawers: number }>(
        "/api/pos/sandbox",
        { method: "DELETE" },
      ),
    onSuccess: (gone) => {
      setSaid(
        `${gone.bills} rehearsal bill${gone.bills === 1 ? "" : "s"} and ${gone.orders} test order${gone.orders === 1 ? "" : "s"} thrown away.`,
      );
      client.invalidateQueries({ queryKey: ["pos"] });
    },
  });

  if (state.isLoading) return <Loading />;
  if (state.error) return <ErrorNote error={state.error} />;
  const on = state.data?.sandbox === true;
  const held = state.data?.held;

  return (
    <Page className="till">
      <Card>
        <SectionHeading>
          {on ? "The till is rehearsing" : "The till is live"}
        </SectionHeading>
        <p className="mt-1 text-sm" style={muted}>
          {on
            ? "Nothing rung up reaches the books, the stock or the takings. Receipts print saying so."
            : "Every sale takes real money, moves real stock and posts to the books."}
        </p>

        {/*
          The one thing a rehearsal cannot pretend to do, said before anybody
          asks: a card reader in test mode is the processor's own switch, in the
          module's own settings, and a live reader will take a real payment
          however this till is set.
        */}
        {on ? (
          <Warning>
            A card reader still charges whatever card is presented. Put the
            processor in test mode under its own settings before putting a real
            card near it.
          </Warning>
        ) : null}

        <div className="mt-3 flex flex-wrap gap-(--gap-toolbar)">
          {on ? (
            <ConfirmButton
              variant="primary"
              needs={{ pos: ["manage"] }}
              title="Go live"
              message="From the next sale on, the till takes real money, moves real stock and posts to the books. Bills already open stay rehearsals."
              confirmLabel="Go live"
              onConfirm={() => flip.mutate(false)}
            >
              Go live
            </ConfirmButton>
          ) : (
            <ConfirmButton
              variant="secondary"
              needs={{ pos: ["manage"] }}
              title="Start rehearsing"
              message="Sales rung from now on post nothing, take nothing off the shelf and appear in no figures. Anything already rung stays as it is."
              confirmLabel="Start rehearsing"
              onConfirm={() => flip.mutate(true)}
            >
              Start rehearsing
            </ConfirmButton>
          )}
        </div>
        {flip.error ? <ErrorNote error={flip.error} /> : null}
        {said ? <p className="mt-2 font-medium">{said}</p> : null}
      </Card>

      <Card className="mt-(--gap-stack)">
        <SectionHeading>What the practice left</SectionHeading>
        {held && held.bills === 0 ? (
          <p className="mt-2" style={muted}>
            Nothing has been rung up as a rehearsal.
          </p>
        ) : (
          <table className="mt-2 w-full text-sm">
            <tbody>
              <tr>
                <td style={muted}>Bills</td>
                <td className="text-right font-medium">{held?.bills ?? 0}</td>
              </tr>
              <tr>
                <td style={muted}>Still open</td>
                <td className="text-right font-medium">
                  {held?.openBills ?? 0}
                </td>
              </tr>
              <tr>
                <td style={muted}>Pretended to take</td>
                <td className="text-right font-medium">
                  {money(held?.takenCents ?? 0)}
                </td>
              </tr>
            </tbody>
          </table>
        )}
        <p className="mt-2 text-sm" style={muted}>
          Throwing it away deletes the practice bills, their orders and the
          drawers they were rung on. Real sales are untouched — and the Z
          numbers the practice used are not given back, so a gap in the readings
          stays a gap somebody can ask about.
        </p>
        <div className="mt-2">
          <ConfirmButton
            variant="secondary"
            needs={{ pos: ["manage"] }}
            title="Throw the practice away"
            message="Every rehearsal bill, its order and its drawer are deleted. This cannot be undone, and real sales are not touched."
            confirmLabel="Throw it away"
            disabled={on || (held?.bills ?? 0) === 0}
            onConfirm={() => wipe.mutate()}
          >
            Throw the practice away
          </ConfirmButton>
        </div>
        {on ? (
          <p className="mt-1 text-sm" style={muted}>
            Go live first — otherwise this deletes the bill on the screen.
          </p>
        ) : null}
        {wipe.error ? <ErrorNote error={wipe.error} /> : null}
      </Card>
    </Page>
  );
}

registerScreen("pos-sandbox", Sandbox);
