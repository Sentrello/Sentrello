import { isIP } from "node:net";
import {
  activeOrganizationId,
  requirePermission,
  requireSession,
} from "@sentrello/auth/hono";
import { and, db, eq, inArray, sql } from "@sentrello/db";
import { configuredBaseUrl } from "@sentrello/db/base-url";
import {
  asFlag,
  asWholeNumber,
  refuseUnwritable,
} from "@sentrello/db/request-values";
import { asText } from "@sentrello/db/text-columns";
import type { ModuleContext, RouteContext } from "@sentrello/module-sdk";
import {
  isOffLimits,
  isPrivateAddress,
  resolveAll,
} from "@sentrello/module-sdk";
import { enqueue, newPollToken, type Queued } from "./cloudprnt";
import { escpos } from "./escpos";
import { type Printer, printers, printJobs, terminals } from "./schema";

/**
 * Getting bytes to a printer, and deciding which printer.
 *
 * `escpos.ts` makes the bytes and knows nothing else; this part owns the
 * socket, the records and the rule about which addresses may be dialled.
 *
 * **A printer must be on a local network.** This is the exact opposite of the
 * rule for a webhook, and for the same reason underneath: the question is
 * always "could somebody with a login make this server attack something it can
 * reach that they cannot?" A webhook may only leave the building, because
 * inside is where the database and the metadata service live. A printer may
 * only stay in it, because a printer is a box on the counter — and a public
 * address here would mean a manager's screen could point this server at any
 * host on the internet and write arbitrary bytes into it.
 *
 * So: private, or loopback for somebody bridging a USB printer on the same
 * machine. Never link-local, which is where a cloud host hands out
 * credentials to whatever asks. Never a public address. Judged on what the
 * name resolves to, not on how it is written, and judged again on every send
 * rather than once when it was typed. Every address it resolves to is judged,
 * not the first: a name with a private record and a public one is refused,
 * because which of them the socket connects to is not ours to choose.
 */

/** 2.5 seconds, because a printer either answers at once or is not there. */
const DEADLINE_MS = 2_500;

export interface Sent {
  ok: true;
}
export interface Dialable {
  ok: true;
  /** The address that was judged, which is the one to connect to. */
  address: string;
}
export interface NotSent {
  ok: false;
  why: string;
}

/** Whether this server may open a socket to that host, and why not when not. */
export async function mayPrintTo(
  host: string,
  opts: {
    /** Every address a name resolves to; a test's stand-in for DNS. */
    resolve?: (host: string) => Promise<string[]>;
  } = {},
): Promise<Dialable | NotSent> {
  const bare = host.trim().replace(/^\[|\]$/g, "");
  if (!bare) return { ok: false, why: "that printer has no address" };

  const addresses = isIP(bare)
    ? [bare]
    : await (opts.resolve ?? resolveAll)(bare).catch(() => []);
  if (addresses.length === 0) {
    return { ok: false, why: `nothing on this network answers to ${bare}` };
  }
  for (const address of addresses) {
    const why = refusal(address);
    if (why) return { ok: false, why };
  }
  return { ok: true, address: addresses[0] as string };
}

/** Why a printer may not be at this one address, or nothing when it may. */
function refusal(address: string): string | null {
  if (isOffLimits(address)) {
    return "that address belongs to the host this server runs on, or to nothing, not to a printer";
  }
  if (!isPrivateAddress(address)) {
    return "a printer has to be on this network — that address is out on the internet";
  }
  return null;
}

/**
 * Write to a printer and say what happened.
 *
 * Never throws, because every caller is in the middle of something that
 * matters more than paper: a sale is finished when the money is taken, and a
 * printer with no paper in it does not undo a sale. The result is recorded on
 * the printer's row so a manager can see it later, and handed back so a till
 * can say "that did not print" while the customer is still standing there.
 *
 * The deadline is the part that is easy to leave out and expensive to leave
 * out. A printer that is switched off refuses in milliseconds; a printer whose
 * address now belongs to something else accepts the connection and says
 * nothing, and a handler waiting on that holds a database connection until the
 * pool is empty and every screen in the product stops.
 */
export async function sendTo(
  printer: Pick<Printer, "id" | "host" | "port" | "enabled">,
  bytes: Uint8Array,
): Promise<Sent | NotSent> {
  if (!printer.enabled) {
    return { ok: false, why: "that printer is switched off" };
  }
  const allowed = await mayPrintTo(printer.host);
  if (!allowed.ok) {
    await remember(printer.id, allowed.why);
    return allowed;
  }

  // The judged address, not the name: a second lookup could answer otherwise.
  const result = await write(allowed.address, printer.port, bytes);
  await remember(printer.id, result.ok ? null : result.why);
  return result;
}

function write(
  hostname: string,
  port: number,
  bytes: Uint8Array,
): Promise<Sent | NotSent> {
  return new Promise((resolve) => {
    let settled = false;
    const done = (result: Sent | NotSent) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const timer = setTimeout(
      () => done({ ok: false, why: "that printer did not answer" }),
      DEADLINE_MS,
    );

    /*
     * Written in a loop against `drain`, because a socket takes what it has
     * room for and says how much that was. A chit fits in one write; a receipt
     * with twenty lines, a tax breakdown and a QR code's worth of address does
     * not always, and the half that did not go is the half with the total on
     * it. Silently truncated paper is the worst way for this to fail.
     */
    let at = 0;
    const pump = (socket: { write(data: Uint8Array): number }): boolean => {
      while (at < bytes.length) {
        const wrote = socket.write(bytes.subarray(at));
        if (wrote <= 0) return false;
        at += wrote;
      }
      return true;
    };

    Bun.connect({
      hostname,
      port,
      socket: {
        open(socket) {
          if (pump(socket)) {
            socket.flush();
            socket.end();
            done({ ok: true });
          } else socket.flush();
        },
        drain(socket) {
          if (pump(socket)) {
            socket.flush();
            socket.end();
            done({ ok: true });
          }
        },
        data() {},
        error(_socket, error) {
          done({ ok: false, why: whyFrom(error) });
        },
        connectError(_socket, error) {
          done({ ok: false, why: whyFrom(error) });
        },
        /*
         * `close` is not a failure, and finding that out cost an hour.
         *
         * Bun calls it *before* `open` on a connection that works perfectly —
         * the handler ran, the bytes arrived at a listener that counted them,
         * and this promise had already resolved "that printer closed the
         * connection". Every send reported a failure and every printer looked
         * broken. So a socket that closes with nothing written is caught by the
         * deadline instead, which is where a silent printer belongs anyway.
         */
      },
    }).catch((error: unknown) => done({ ok: false, why: whyFrom(error) }));
  });
}

/**
 * The reason, in words a person standing at a counter can act on.
 *
 * `ECONNREFUSED` means something is at that address and nothing is listening
 * on that port, which is nearly always a printer switched off at the plug.
 * `EHOSTUNREACH` and a timeout mean the address is wrong or the printer is on
 * a different network, which is what happens the week somebody replaces the
 * router. Both get said rather than translated into "an error occurred".
 */
function whyFrom(error: unknown): string {
  const code = (error as { code?: string } | null)?.code ?? "";
  if (code === "ECONNREFUSED") {
    return "something is at that address but nothing is listening — is the printer switched on?";
  }
  if (code === "EHOSTUNREACH" || code === "ENETUNREACH") {
    return "this server cannot reach that address at all";
  }
  if (code === "ETIMEDOUT") return "that printer did not answer";
  const said = error instanceof Error ? error.message : String(error ?? "");
  return said || "that printer could not be reached";
}

async function remember(id: string, why: string | null): Promise<void> {
  await db
    .update(printers)
    .set(
      why === null
        ? { lastOkAt: new Date(), lastError: null, updatedAt: new Date() }
        : { lastError: why, lastErrorAt: new Date(), updatedAt: new Date() },
    )
    .where(eq(printers.id, id));
}

/**
 * Print something, whichever way this printer is reached.
 *
 * The one door every caller goes through, so that "which transport" is a
 * property of the printer rather than a question each of the four places that
 * prints something has to answer. A socket printer takes the bytes now; a
 * polling printer gets a row in its queue and collects it within a poll.
 *
 * Never throws, for both of them, and for the same reason: every caller is in
 * the middle of something that matters more than paper.
 */
export async function deliver(
  printer: Printer,
  job: { kind: string; body: string; cut?: boolean; drawerPin?: 2 | 5 | null },
): Promise<Sent | NotSent | Queued> {
  if (!printer.enabled) {
    return { ok: false, why: "that printer is switched off" };
  }
  if (printer.transport === "cloudprnt") {
    /*
     * Said rather than queued. A drawer-only job is a pulse and nothing else, so
     * on a printer that only takes plain text there is nothing to send — and a
     * row that can never print is worse than a refusal, because it sits in the
     * queue looking like a receipt somebody is waiting for.
     */
    if (job.drawerPin && !job.body && printer.lastMediaType === "text/plain") {
      return {
        ok: false,
        why: "that printer takes plain text only, so it cannot open a drawer",
      };
    }
    return enqueue(printer, job);
  }
  return sendTo(
    printer,
    escpos({
      text: job.body,
      cut: job.cut,
      kick: job.drawerPin ?? null,
    }),
  );
}

/** Every printer in a given role, in the order a manager arranged them. */
export async function printersFor(
  organizationId: string,
  role: "receipt" | "kitchen",
): Promise<Printer[]> {
  return db
    .select()
    .from(printers)
    .where(
      and(
        eq(printers.organizationId, organizationId),
        eq(printers.role, role),
        eq(printers.enabled, true),
      ),
    )
    .orderBy(printers.label);
}

/**
 * The printer this till prints a receipt on.
 *
 * A till with one chosen uses it. A till with none falls back to the only
 * receipt printer the business has, because a one-counter shop should not have
 * to pair anything — and does not fall back when there are two, since guessing
 * which end of the counter a customer is standing at is worse than saying
 * nothing printed.
 */
export async function receiptPrinterFor(
  organizationId: string,
  terminalId: string | null,
): Promise<Printer | null> {
  if (terminalId) {
    const [paired] = await db
      .select({ printer: printers })
      .from(terminals)
      .innerJoin(printers, eq(printers.id, terminals.receiptPrinterId))
      .where(
        and(
          eq(terminals.organizationId, organizationId),
          eq(terminals.terminalId, terminalId),
        ),
      )
      .limit(1);
    if (paired?.printer?.enabled) return paired.printer;
    if (paired) return null;
  }
  const all = await printersFor(organizationId, "receipt");
  return all.length === 1 ? (all[0] ?? null) : null;
}

const ROLES = ["receipt", "kitchen"];
const TRANSPORTS = ["socket", "cloudprnt"];

function readPrinter(body: Record<string, unknown>) {
  const label = asText(body.label, "label").trim();
  const host = asText(body.host, "host").trim();
  const port = asWholeNumber(body.port, "port", 9100);
  const role = asText(body.role, "role", "receipt");
  const transport = asText(body.transport, "transport", "socket");
  const pin =
    body.drawerPin === null
      ? null
      : asWholeNumber(body.drawerPin, "drawerPin", 0);
  if (!label) return { error: "what is this printer called?" } as const;
  if (!TRANSPORTS.includes(transport)) {
    return { error: "a printer is reached directly or by polling" } as const;
  }
  /*
   * A polling printer has no address of ours to store, and asking for one would
   * be asking somebody to type something that is never read. It is the printer
   * that holds an address — ours — which is minted below and shown once.
   */
  if (transport === "socket") {
    if (!host) return { error: "what address is it on?" } as const;
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      return { error: "that is not a port" } as const;
    }
  }
  if (!ROLES.includes(role)) {
    return { error: "a printer prints receipts or chits" } as const;
  }
  if (pin !== null && pin !== 0 && pin !== 2 && pin !== 5) {
    return { error: "a drawer is wired to pin 2 or pin 5" } as const;
  }
  return {
    label,
    host: transport === "cloudprnt" ? "" : host,
    port: transport === "cloudprnt" ? 0 : port,
    role,
    transport,
    drawerPin: pin === 0 ? null : pin,
  } as const;
}

export function registerPrinters(ctx: ModuleContext): void {
  /**
   * Every printer, with what happened last time anything was sent to one.
   *
   * `pos:manage`, like pairing a card reader: hardware is a manager's job, and
   * a counter shift never chooses a printer — the till already knows which one
   * it prints on.
   */
  ctx.app.get(
    "/api/pos/printers",
    requireSession(),
    requirePermission({ pos: ["manage"] }),
    async (c: RouteContext) => {
      const organizationId = activeOrganizationId(c.get("session"));
      if (!organizationId) return c.json({ error: "no organization" }, 400);
      const rows = await db
        .select()
        .from(printers)
        .where(eq(printers.organizationId, organizationId))
        .orderBy(printers.label);

      /*
       * The address a polling printer is configured with, built here rather than
       * stored: the base changes when a business moves domain, and a copy would
       * go on pointing at the old one with nothing saying why the paper stopped.
       *
       * Shown in full on this screen, because it has to be typed into the
       * printer's own setup page and `pos:manage` is what reaches here. What goes
       * out is the whole URL — a token on its own is a thing somebody has to
       * assemble, and an assembled address is a thing somebody gets wrong.
       */
      const base = configuredBaseUrl() ?? "";
      const waiting = await db
        .select({
          printerId: printJobs.printerId,
          queued: sql<number>`count(*)::int`,
        })
        .from(printJobs)
        .where(
          and(
            eq(printJobs.organizationId, organizationId),
            inArray(printJobs.status, ["queued", "collected"]),
          ),
        )
        .groupBy(printJobs.printerId);

      return c.json({
        printers: rows.map(({ pollToken, ...row }) => ({
          ...row,
          /*
           * Null without a base, never half an address.
           *
           * `SENTRELLO_BASE_URL` is the address the browser uses, and an
           * instance that has not been told it cannot say where a printer should
           * poll. A path on its own looks like an answer and is one a manager
           * would type in and then spend an evening on, so the screen asks for
           * the setting instead. Same bargain the customer screen's address
           * makes.
           */
          pollUrl:
            pollToken && base ? `${base}/api/pos/cloudprnt/${pollToken}` : null,
          pollPath: pollToken ? `/api/pos/cloudprnt/${pollToken}` : null,
          waiting: waiting.find((w) => w.printerId === row.id)?.queued ?? 0,
        })),
      });
    },
  );

  ctx.app.post(
    "/api/pos/printers",
    requireSession(),
    requirePermission({ pos: ["manage"] }),
    async (c: RouteContext) => {
      const organizationId = activeOrganizationId(c.get("session"));
      if (!organizationId) return c.json({ error: "no organization" }, 400);
      const body = (await c.req.json().catch(() => ({}))) as Record<
        string,
        unknown
      >;
      const read = readPrinter(body);
      if ("error" in read) return c.json({ error: read.error }, 400);

      /*
       * Judged before it is stored as well as before every send. A manager who
       * types a public address finds out now, with the cursor still in the
       * field, rather than from a printer that never prints.
       *
       * Only for a printer we dial. A polling printer's own location is its
       * business — it reaches us, so there is no address of its on our side to
       * judge, and the question that matters there is whether it can reach the
       * instance, which it answers by arriving.
       */
      if (read.transport === "socket") {
        const allowed = await mayPrintTo(read.host);
        if (!allowed.ok) return c.json({ error: allowed.why }, 400);
      }

      const [row] = await db
        .insert(printers)
        .values({
          organizationId,
          ...read,
          pollToken: read.transport === "cloudprnt" ? newPollToken() : null,
        })
        .onConflictDoNothing()
        .returning();
      if (!row) {
        return c.json({ error: "there is already one called that" }, 409);
      }
      return c.json({ printer: row }, 201);
    },
  );

  ctx.app.patch(
    "/api/pos/printers/:id",
    requireSession(),
    requirePermission({ pos: ["manage"] }),
    async (c: RouteContext) => {
      const organizationId = activeOrganizationId(c.get("session"));
      if (!organizationId) return c.json({ error: "no organization" }, 400);
      const body = (await c.req.json().catch(() => ({}))) as Record<
        string,
        unknown
      >;
      // What the printer says about itself, and the address minted for it:
      // sent here, each was answered 200 and kept as it was.
      const itsOwn = "is what the printer last reported, not something to set";
      refuseUnwritable(body, {
        statusText: itsOwn,
        lastMediaType: itsOwn,
        lastError: itsOwn,
        lastErrorAt: itsOwn,
        lastOkAt: itsOwn,
        lastSeenAt: itsOwn,
        waiting: "is the number of jobs queued for it, counted from the queue",
        pollToken: "is minted when the printer is set to poll",
        pollUrl: "is minted when the printer is set to poll",
        pollPath: "is minted when the printer is set to poll",
      });
      /*
       * Partial on purpose. The press that takes a printer out of service for a
       * week sends `{enabled: false}` and nothing else, and a handler that
       * demanded the label and the address with it would make a toggle into a
       * form — which is how a toggle quietly rewrites a field somebody else
       * changed in the meantime.
       */
      const patch: Record<string, unknown> = {};
      const id = c.req.param("id") ?? "";
      if (Object.keys(body).some((key) => key !== "enabled")) {
        /*
         * Onto what is stored, not onto the defaults.
         *
         * The edit was read as a whole new printer, so what it left out took
         * the create's defaults: a label and an address sent to a kitchen
         * printer made it a receipt printer on port 9100 with its drawer
         * unwired, and the 200 said only the label had changed.
         */
        const [stored] = await db
          .select()
          .from(printers)
          .where(
            and(
              eq(printers.organizationId, organizationId),
              eq(printers.id, id),
            ),
          )
          .limit(1);
        if (!stored) return c.json({ error: "no such printer" }, 404);
        const read = readPrinter({
          label: stored.label,
          host: stored.host,
          port: stored.port,
          role: stored.role,
          transport: stored.transport,
          drawerPin: stored.drawerPin,
          ...body,
        });
        if ("error" in read) return c.json({ error: read.error }, 400);
        if (read.transport === "socket") {
          const allowed = await mayPrintTo(read.host);
          if (!allowed.ok) return c.json({ error: allowed.why }, 400);
        }
        Object.assign(patch, read);
        /*
         * And the address a polling printer collects from, which the create
         * mints and the edit never did: a printer moved to polling answered
         * 200 with nowhere to poll, and one moved off it kept an address that
         * still handed out its jobs.
         */
        if (read.transport !== stored.transport) {
          patch.pollToken =
            read.transport === "cloudprnt" ? newPollToken() : null;
        }
      }
      if (body.enabled !== undefined)
        patch.enabled = asFlag(body.enabled, "enabled", false);
      if (Object.keys(patch).length === 0) {
        return c.json({ error: "nothing to change" }, 400);
      }

      const row = await db.transaction(async (tx) => {
        /*
         * Switched back on, it starts with an empty queue.
         *
         * Nothing joins the queue while a printer is off — sending refuses it
         * — so whatever is waiting when it comes back was queued before it
         * went off: last week's receipts and the chits for tables long since
         * paid, which printed in a heap the moment somebody switched it on.
         * Dropped in the same transaction as the switch, with the row locked,
         * so a poll cannot collect one in between. A printer that loses power
         * is not switched off here, and still prints what it missed.
         */
        if (patch.enabled === true) {
          const [was] = await tx
            .select({ enabled: printers.enabled })
            .from(printers)
            .where(
              and(
                eq(printers.organizationId, organizationId),
                eq(printers.id, id),
              ),
            )
            .for("update");
          if (was && !was.enabled) {
            await tx
              .update(printJobs)
              .set({
                status: "failed",
                lastCode: "dropped: queued before the printer was switched off",
                finishedAt: new Date(),
              })
              .where(
                and(
                  eq(printJobs.organizationId, organizationId),
                  eq(printJobs.printerId, id),
                  inArray(printJobs.status, ["queued", "collected"]),
                ),
              );
          }
        }
        const [updated] = await tx
          .update(printers)
          .set({
            ...patch,
            updatedAt: new Date(),
          })
          .where(
            and(
              eq(printers.organizationId, organizationId),
              eq(printers.id, id),
            ),
          )
          .returning();
        return updated;
      });
      if (!row) return c.json({ error: "no such printer" }, 404);
      return c.json({ printer: row });
    },
  );

  ctx.app.delete(
    "/api/pos/printers/:id",
    requireSession(),
    requirePermission({ pos: ["manage"] }),
    async (c: RouteContext) => {
      const organizationId = activeOrganizationId(c.get("session"));
      if (!organizationId) return c.json({ error: "no organization" }, 400);
      const [gone] = await db
        .delete(printers)
        .where(
          and(
            eq(printers.organizationId, organizationId),
            eq(printers.id, c.req.param("id") ?? ""),
          ),
        )
        .returning({ id: printers.id });
      if (!gone) return c.json({ error: "no such printer" }, 404);
      return c.json({ ok: true });
    },
  );

  /**
   * Print something on it now, which is the only way to know it works.
   *
   * Every integration in this product tests its own connection from its own
   * settings — authorise, test, then use — and a printer's version of that is a
   * piece of paper with today's date on it. It also kicks the drawer when one
   * is wired, because "did the drawer open?" is the other half of the question
   * and nobody wants to find out during a queue.
   */
  ctx.app.post(
    "/api/pos/printers/:id/test",
    requireSession(),
    requirePermission({ pos: ["manage"] }),
    async (c: RouteContext) => {
      const organizationId = activeOrganizationId(c.get("session"));
      if (!organizationId) return c.json({ error: "no organization" }, 400);
      const [printer] = await db
        .select()
        .from(printers)
        .where(
          and(
            eq(printers.organizationId, organizationId),
            eq(printers.id, c.req.param("id") ?? ""),
          ),
        )
        .limit(1);
      if (!printer) return c.json({ error: "no such printer" }, 404);

      const kick =
        printer.drawerPin === 5 ? 5 : printer.drawerPin === 2 ? 2 : null;
      const result = await deliver(printer, {
        kind: "test",
        drawerPin: kick,
        body: [
          "",
          "        Sentrello test print",
          "",
          `  ${printer.label}`,
          `  ${printer.host}:${printer.port}`,
          "",
          "  If you can read this, the till can",
          "  print on this printer.",
          kick ? "\n  The drawer should have opened." : "",
          "",
        ].join("\n"),
      });
      return result.ok
        ? c.json({ ok: true, queued: "queued" in result && result.queued })
        : c.json({ error: result.why }, 502);
    },
  );

  /*
   * There is no route here for "open the drawer".
   *
   * It was written and deleted the same hour. A drawer opened outside a sale is
   * the oldest way money leaves a counter, so the press has to be *logged* —
   * which makes it the drawer module's, where the shift and its events live, and
   * `POST /api/pos/drawers/no-sale` is where it ended up. A second door to the
   * same solenoid with no log behind it is the door somebody would have used.
   */
}
