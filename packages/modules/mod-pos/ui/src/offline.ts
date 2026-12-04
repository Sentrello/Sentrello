/**
 * Selling through a dropped connection.
 *
 * **A food truck loses signal. A café's broadband goes down mid-service.
 * Neither stops trading.** A till that refuses to take money because a server
 * is unreachable is a till that gets replaced by a tin.
 *
 * The rule: a terminal can always take an order and always take cash. What it
 * cannot do is anything needing an authority it does not hold — a card
 * authorisation, a stock figure from another terminal, a price changed a minute
 * ago somewhere else.
 *
 * Three pieces, all here and all pure, so they can be tested without a browser:
 *
 * - **The menu is kept.** Every catalogue read that succeeds is written down,
 *   and a read that fails is answered from what was written.
 * - **Changes are queued as operations, not as rows.** "Add a flat white to
 *   ticket 7", never "here is what ticket 7 looks like now" — so a queue
 *   draining after an outage merges with whatever else happened instead of
 *   overwriting it.
 * - **Every operation carries a name the terminal chose.** The server already
 *   answers a name it has seen rather than repeating the work, so a queue sent
 *   twice takes the money once. That was built first, deliberately: it is the
 *   half that cannot be added afterwards.
 *
 * Totals worked out here are **advisory**. The server recomputes when the queue
 * drains and its answer is the one that counts — which is not a compromise but
 * the only honest arrangement, since prices can change on another terminal
 * while this one is dark.
 */

/** Somewhere to keep things between page loads. IndexedDB in a browser. */
export interface Store {
  get<T>(key: string): Promise<T | null>;
  set(key: string, value: unknown): Promise<void>;
}

/** A store for tests and for a browser that has no IndexedDB. */
export function memoryStore(): Store {
  const held = new Map<string, string>();
  return {
    async get<T>(key: string) {
      const found = held.get(key);
      return found === undefined ? null : (JSON.parse(found) as T);
    },
    async set(key: string, value: unknown) {
      held.set(key, JSON.stringify(value));
    },
  };
}

export interface QueuedOperation {
  /** The terminal's own name for this change, so a replay is not a repeat. */
  operationId: string;
  path: string;
  /**
   * Carried rather than assumed.
   *
   * Everything queued today is a POST, and a queue that hard-coded that would
   * have to be found and changed the first time a till voids a line while it is
   * dark. It also keeps the verb next to the path in the source, which is what
   * the reachability check reads to tell a screen's requests from its comments.
   */
  method: "POST" | "PATCH" | "DELETE";
  body: Record<string, unknown>;
  /**
   * Which local ticket this belongs to, so a failure can be reported against
   * the sale it was part of rather than as a number in a log.
   */
  localTicketId: string;
  at: number;
}

export interface LocalLine {
  variantId: string;
  productId: string;
  name: string;
  quantity: number;
  unitPriceCents: number;
  modifiers: { modifierId: string; name: string; priceCents: number }[];
  /** "no onions" — free text, no price, and it makes the line its own line. */
  note?: string | null;
}

export interface LocalTicket {
  /** Minted here, prefixed by the terminal, so two dark tills cannot collide. */
  id: string;
  number: string;
  lines: LocalLine[];
  /** Set when cash was taken offline, so the shift's figures still add up. */
  paidCents: number | null;
}

const CATALOGUE = "catalogue";
const QUEUE = "queue";
const TICKETS = "tickets";

/** What was on the menu last time anybody could see it. */
export async function rememberCatalogue(
  store: Store,
  what: Record<string, unknown>,
): Promise<void> {
  const held = (await store.get<Record<string, unknown>>(CATALOGUE)) ?? {};
  await store.set(CATALOGUE, { ...held, ...what });
}

export async function recallCatalogue<T>(
  store: Store,
  key: string,
): Promise<T | null> {
  const held = await store.get<Record<string, T>>(CATALOGUE);
  return held?.[key] ?? null;
}

export async function enqueue(
  store: Store,
  operation: QueuedOperation,
): Promise<void> {
  const queue = (await store.get<QueuedOperation[]>(QUEUE)) ?? [];
  queue.push(operation);
  await store.set(QUEUE, queue);
}

export async function pending(store: Store): Promise<QueuedOperation[]> {
  return (await store.get<QueuedOperation[]>(QUEUE)) ?? [];
}

/**
 * Send what is waiting, oldest first, stopping at the first one that will not
 * go.
 *
 * **In order and one at a time**, which is slower than firing them together and
 * the only thing that works: a line cannot be added to a ticket that has not
 * been opened yet, and a tender cannot be taken on a ticket with nothing on it.
 *
 * **Stopping is the important part.** If the third operation fails because the
 * connection went again, the fourth must not be sent — it would arrive at a
 * ticket that was never finished. What did go is dropped from the queue; what
 * did not stays, in order, for the next attempt.
 *
 * A refusal is not a failure. The server saying "that is closed" or "there are
 * none free to sell" is an answer, and retrying it forever would block every
 * sale behind it until somebody cleared the browser's storage. Those are
 * dropped and reported; only a connection that is still down keeps its place.
 */
export async function drain(
  store: Store,
  send: (
    operation: QueuedOperation,
  ) => Promise<{ ok: true } | { refused: string } | { unreachable: true }>,
): Promise<{
  sent: number;
  refused: { operation: QueuedOperation; why: string }[];
}> {
  const queue = await pending(store);
  const refused: { operation: QueuedOperation; why: string }[] = [];
  let sent = 0;

  for (const operation of queue) {
    const answer = await send(operation);
    if ("unreachable" in answer) break;
    sent++;
    if ("refused" in answer) {
      refused.push({ operation, why: answer.refused });
    }
  }

  await store.set(QUEUE, queue.slice(sent));
  return { sent, refused };
}

/** Tickets this terminal is holding, whether or not the server knows yet. */
export async function heldTickets(store: Store): Promise<LocalTicket[]> {
  return (await store.get<LocalTicket[]>(TICKETS)) ?? [];
}

export async function holdTicket(
  store: Store,
  ticket: LocalTicket,
): Promise<void> {
  const held = await heldTickets(store);
  const at = held.findIndex((t) => t.id === ticket.id);
  if (at >= 0) held[at] = ticket;
  else held.push(ticket);
  await store.set(TICKETS, held);
}

export async function letGo(store: Store, id: string): Promise<void> {
  const held = await heldTickets(store);
  await store.set(
    TICKETS,
    held.filter((t) => t.id !== id),
  );
}

/**
 * What a line costs, worked out here because nothing else can be asked.
 *
 * The same arithmetic the server does — the catalogue price plus what the
 * choices add, times how many — and deliberately no more than that. Tax and
 * delivery are not attempted: they depend on where a customer is and what the
 * business has configured, and a number invented from a stale copy of either
 * would be worse than no number. A counter sale has no delivery and its tax is
 * settled when the queue drains.
 */
export function lineTotal(line: LocalLine): number {
  const perOne =
    line.unitPriceCents +
    line.modifiers.reduce((sum, m) => sum + m.priceCents, 0);
  return perOne * line.quantity;
}

export function ticketTotal(ticket: LocalTicket): number {
  return ticket.lines.reduce((sum, line) => sum + lineTotal(line), 0);
}

/**
 * Put a line on a local ticket, adding to what is there rather than replacing
 * it — two taps on a coffee are two coffees — and keeping two of the same drink
 * made differently apart, for the same reason the server does: they are made
 * differently, priced differently, and handed to different people.
 */
export function ringUp(ticket: LocalTicket, line: LocalLine): LocalTicket {
  const key = (l: LocalLine) =>
    // The note is part of what makes a line its own line, the same as the
    // choices are: two of the same burger, one of them without onions, are two
    // lines here exactly as they are on the server.
    `${l.variantId}:${l.modifiers
      .map((m) => m.modifierId)
      .sort()
      .join(",")}:${l.note ?? ""}`;
  const lines = ticket.lines.map((l) => ({ ...l }));
  const standing = lines.find((l) => key(l) === key(line));
  if (standing) standing.quantity += line.quantity;
  else lines.push(line);
  return { ...ticket, lines };
}

/**
 * A ticket number this terminal can mint on its own.
 *
 * Prefixed with the terminal's name, because the alternative is two tills that
 * both went dark at nine o'clock both calling their next sale number four. The
 * server mints its own when the queue drains; this one is what the counter says
 * out loud and what a printed receipt carries, so it has to be unique from the
 * moment it exists rather than from the moment it is reconciled.
 *
 * The day is the till's own, not UTC. This read `toISOString()` while the
 * server read its own local date, so on any host away from UTC the two halves
 * of one numbering scheme named different days — and after seven in the evening
 * in Denver the receipt in somebody's hand was dated tomorrow. A till sits in
 * the shop, so its local date is the shop's date, which is the one the server
 * now works out from the business's timezone.
 */
export function mintNumber(
  terminal: string,
  at: number,
  count: number,
): string {
  const when = new Date(at);
  const day = `${String(when.getFullYear()).slice(2)}${String(
    when.getMonth() + 1,
  ).padStart(2, "0")}${String(when.getDate()).padStart(2, "0")}`;
  return `${terminal}-${day}-${count}`;
}
