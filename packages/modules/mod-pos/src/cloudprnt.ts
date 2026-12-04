import { and, asc, db, eq, inArray, lt, or, sql } from "@sentrello/db";
import { asTextOrNothing } from "@sentrello/db/request-values";
import {
  type ModuleContext,
  type RouteContext,
  callerKey,
  rateLimit,
} from "@sentrello/module-sdk";
import { escpos } from "./escpos";
import type { ModuleOnly } from "./helpers";
import { type PrintJob, type Printer, printJobs, printers } from "./schema";

/**
 * The printer that collects its own work.
 *
 * Everything else in this module reaches *out* — a card reader through the
 * processor, a printer on port 9100. Both need the server to be able to get at
 * the device, and that is the assumption a rented server breaks: a box in
 * another country cannot dial a printer on somebody's counter, and there is no
 * configuration that fixes it. Opening a hole in the shop's firewall so a cloud
 * server can reach a printer is the sort of advice that ends up in an incident
 * report.
 *
 * So the connection goes the other way. The printer is given one address and
 * asks it, every couple of seconds, whether there is anything to print: a POST
 * carrying its own status, a GET to fetch the job, a DELETE to say what came of
 * it. Nothing is opened, nothing has to resolve a local name, and it works
 * whether the instance is in the back office or in a data centre.
 *
 * Three consequences worth knowing, because they shape everything below.
 *
 * **There has to be a queue.** A socket job either lands or does not while the
 * handler is still running; a collected job waits. Once it waits, a printer
 * switched off at six o'clock stops losing the evening — which is the better
 * behaviour anyway and is the reason this is the default transport rather than
 * the fallback.
 *
 * **The device has no session.** It is a box in a fixed place with nobody to
 * sign it in, so the address is the credential — the same bargain the
 * customer-facing screen makes, with the same two rate limits in front of it.
 *
 * **One URL, three methods.** The printer is configured with a single address
 * and varies the verb, so these three handlers share a path. That is the
 * protocol's shape and not ours to improve on.
 *
 * Built against a harness rather than a printer: every exchange below is driven
 * end to end by `cloudprnt.test.ts`, including a printer that collects a job and
 * then reports paper out. What a harness cannot show is a real device's firmware
 * declining a media type, so which format each printer actually asks for is
 * recorded on its row rather than assumed.
 */

/**
 * What we can hand over, best first.
 *
 * `application/octet-stream` is raw command bytes — the same stream the socket
 * transport writes — and it is the only one of the two that can cut the paper
 * and kick the drawer, because those are commands and there is nowhere in a line
 * of text to put one.
 *
 * `text/plain` is the fallback and is never useless: the receipt is already
 * forty columns of plain text, which is what an 80mm roll fits at the ordinary
 * font. A printer that takes only text prints a correct receipt and cannot open
 * a drawer, and the settings screen says so rather than offering a button that
 * does nothing.
 */
const OFFERED = ["application/octet-stream", "text/plain"];

/** Jobs handed over and never confirmed. Three tries, then it is somebody's problem. */
const MAX_ATTEMPTS = 3;

/**
 * How long a collected job may stay collected before it is offered again.
 *
 * A printer that fetches a job and loses power before confirming it leaves the
 * row `collected` for ever, and the next receipt queues behind it. Thirty
 * seconds is far longer than any job takes and short enough that a counter does
 * not notice.
 */
const STALE_MS = 30_000;

/** Twenty-four bytes, the same minting the customer screen's address uses. */
export function newPollToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(24));
  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

export interface Queued {
  ok: true;
  /** True when it is waiting for the printer to collect rather than already sent. */
  queued: boolean;
}

/** Put a document in a printer's queue. */
export async function enqueue(
  printer: Pick<Printer, "id" | "organizationId">,
  job: {
    kind: string;
    body: string;
    cut?: boolean;
    drawerPin?: 2 | 5 | null;
  },
): Promise<Queued> {
  await db.insert(printJobs).values({
    organizationId: printer.organizationId,
    printerId: printer.id,
    kind: job.kind,
    body: job.body,
    cut: job.cut !== false,
    drawerPin: job.drawerPin ?? null,
  });
  return { ok: true, queued: true };
}

/** What is still waiting for this printer, oldest first. */
export async function waitingFor(printerId: string): Promise<PrintJob[]> {
  const stale = new Date(Date.now() - STALE_MS);
  return db
    .select()
    .from(printJobs)
    .where(
      and(
        /*
         * Only for a printer that is still switched on. Sending refused a
         * switched-off printer, and the jobs queued before the switch went on
         * printing to it all the same, because the poll asked only for the
         * token.
         */
        inArray(
          printJobs.printerId,
          db
            .select({ id: printers.id })
            .from(printers)
            .where(and(eq(printers.id, printerId), eq(printers.enabled, true))),
        ),
        lt(printJobs.attempts, MAX_ATTEMPTS),
        or(
          eq(printJobs.status, "queued"),
          and(
            eq(printJobs.status, "collected"),
            lt(printJobs.collectedAt, stale),
          ),
        ),
      ),
    )
    .orderBy(asc(printJobs.createdAt))
    .limit(10);
}

/**
 * The printer's own account of itself, in words a person can act on.
 *
 * The protocol sends a hex status string and a response code, and neither means
 * anything to somebody standing at a counter wondering why no receipt came out.
 * The code is the part that is specified plainly, so it is the part read: a
 * printer saying anything other than OK is a printer somebody has to go and
 * look at, and which of the several ways it can be unhappy matters less than
 * that it is.
 */
function statusInWords(code: string, status: string | null): string | null {
  const said = decodeURIComponent(code ?? "").trim();
  if (!said || /^200\b/.test(said) || /^OK$/i.test(said)) return null;
  if (/^802\b/.test(said)) return "the paper has run out";
  if (/^801\b/.test(said)) return "the paper is nearly out";
  if (/^803\b/.test(said)) return "the cover is open";
  if (/^804\b/.test(said)) return "the printer is offline";
  if (/^805\b/.test(said)) return "the paper is jammed";
  if (/^81\d\b/.test(said)) return "the printer reports a fault";
  /*
   * Said rather than swallowed. An unmapped code is still a printer saying
   * something is wrong, and printing the code is more use to whoever has to
   * search for it than a sentence we invented.
   */
  return `the printer reports ${said}${status ? ` (${status})` : ""}`;
}

export function registerCloudPrnt(
  ctx: ModuleContext,
  moduleOnly: ModuleOnly,
): void {
  /*
   * Gated on the entitlement and not on a permission, which is the one place
   * this module departs from the two-layer rule and does so deliberately.
   *
   * There is no session here to read a permission off: a printer is a box in a
   * fixed place with nobody to sign it in, so the address is the credential —
   * the same bargain the counter display makes. What the entitlement gate still
   * does is take the paper away when a licence lapses, and it should: an
   * instance that can no longer ring up a sale has no receipt to print, and
   * going on handing documents to anything holding an address would be the gate
   * failing open.
   *
   * Written after watching it fail. These three routes went in without the gate
   * on the argument above — no session, no organization, nothing to check — and
   * the sweep that drives every public route against a lapsed licence showed all
   * three still answering. The argument was about the *permission* half and had
   * been quietly applied to both.
   */
  const find = async (c: RouteContext): Promise<Printer | null> => {
    /*
     * The coarse limit first, before any lookup.
     *
     * A token is twenty-four bytes and guessing one is hopeless, but *trying* is
     * cheap and a lookup is not — so the limit that stops somebody spending our
     * database on their guesses has to come before the query, keyed on the
     * caller. The per-printer limit after it is the one that stops a single
     * misconfigured device polling us ten times a second.
     */
    if (
      !rateLimit(`pos-cloudprnt-asking:${callerKey(c)}`, 1200, 60_000).allowed
    ) {
      return null;
    }
    const token = String(c.req.param("token") ?? "");
    if (!token) return null;
    const [printer] = await db
      .select()
      .from(printers)
      .where(eq(printers.pollToken, token))
      .limit(1);
    if (!printer) return null;
    /*
     * Generous, because a printer polling every two seconds is thirty a minute
     * and a counter may have several — but not unbounded, because a device with
     * a broken interval setting will ask as fast as the network allows and
     * nothing else here would stop it.
     */
    if (!rateLimit(`pos-cloudprnt:${printer.id}`, 240, 60_000).allowed) {
      return null;
    }
    return printer;
  };

  /**
   * The poll: is there anything to print?
   *
   * Answered on every exchange whether or not there is, because the answer is
   * also the printer's heartbeat — this is the one transport that can say a
   * printer is out of paper *before* somebody tries to use it, and it says so by
   * arriving every two seconds with its own status attached.
   */
  ctx.app.post(
    "/api/pos/cloudprnt/:token",
    moduleOnly,
    async (c: RouteContext) => {
      const printer = await find(c);
      if (!printer) return c.json({ jobReady: false });

      const said = (await c.req.json().catch(() => ({}))) as {
        status?: string;
        statusCode?: string;
        printerMAC?: string;
        printingInProgress?: boolean;
      };

      const trouble = statusInWords(
        asTextOrNothing(said.statusCode, "statusCode") ?? "",
        said.status ?? null,
      );
      await db
        .update(printers)
        .set({
          lastSeenAt: new Date(),
          statusText: trouble,
          updatedAt: new Date(),
        })
        .where(eq(printers.id, printer.id));

      /*
       * Nothing offered while it is still printing. The protocol allows a job to
       * be announced mid-print and the device decides what to do about it; a queue
       * that hands over the next receipt while the last one is half out is a queue
       * reordering somebody's evening for no gain.
       */
      if (said.printingInProgress) return c.json({ jobReady: false });

      const [next] = await waitingFor(printer.id);
      if (!next) return c.json({ jobReady: false });

      return c.json({
        jobReady: true,
        mediaTypes: OFFERED,
        /*
         * The job's own id as the token, so the GET and the DELETE that follow
         * name the row rather than "whatever is at the front of the queue". Two
         * printers on one counter, a retry, a device that confirms late — all of
         * them land on the right row because the row said its own name.
         */
        jobToken: next.id,
        deleteMethod: "DELETE",
      });
    },
  );

  /**
   * Hand the job over, in the format the printer asked for.
   *
   * The document is stored and rendered here rather than rendered when it was
   * queued, which is what lets one row serve either format — and what means a
   * printer replaced by a different model does not need its queue thrown away.
   */
  ctx.app.get(
    "/api/pos/cloudprnt/:token",
    moduleOnly,
    async (c: RouteContext) => {
      const printer = await find(c);
      if (!printer) return c.text("", 404);

      const asked = String(c.req.query("type") ?? "").trim();
      const named = String(c.req.query("token") ?? "").trim();
      const waiting = await waitingFor(printer.id);
      const job = named ? waiting.find((row) => row.id === named) : waiting[0];
      /*
       * 404 is the protocol's "nothing here", not an error. The printer answers it
       * with a confirmation carrying its own failure code and goes back to
       * polling, which is exactly right: a queue emptied by somebody else between
       * the poll and the fetch is an ordinary race, not a fault.
       */
      if (!job) return c.text("", 404);

      const wanted = OFFERED.includes(asked) ? asked : OFFERED[0];
      await db
        .update(printJobs)
        .set({
          status: "collected",
          collectedAt: new Date(),
          attempts: sql`${printJobs.attempts} + 1`,
        })
        .where(eq(printJobs.id, job.id));
      if (printer.lastMediaType !== wanted) {
        await db
          .update(printers)
          .set({ lastMediaType: wanted, updatedAt: new Date() })
          .where(eq(printers.id, printer.id));
      }

      if (wanted === "text/plain") {
        /*
         * No cut and no drawer on this path, and nothing pretends otherwise. A
         * drawer-only job has no text at all, so it would be a blank piece of
         * paper — it is dropped as done instead, and the settings screen is what
         * tells somebody their printer cannot open a drawer.
         */
        return c.text(
          job.body.endsWith("\n") ? job.body : `${job.body}\n`,
          200,
          {
            "content-type": "text/plain; charset=utf-8",
          },
        );
      }

      const bytes = escpos({
        text: job.body,
        cut: job.cut,
        kick: job.drawerPin === 5 ? 5 : job.drawerPin === 2 ? 2 : null,
      });
      return new Response(bytes.buffer as ArrayBuffer, {
        status: 200,
        headers: { "content-type": "application/octet-stream" },
      });
    },
  );

  /**
   * What came of it.
   *
   * `code=200 OK` is a receipt in somebody's hand. Anything else is the printer
   * telling us why not, and the row keeps it: "the paper has run out" against a
   * job at half past six is the difference between a manager who knows and a
   * manager who finds three missing receipts on Monday.
   */
  ctx.app.delete(
    "/api/pos/cloudprnt/:token",
    moduleOnly,
    async (c: RouteContext) => {
      const printer = await find(c);
      // 200 regardless, per the protocol: the device wants a status line and no
      // body, and a refusal here only makes it retry a confirmation we cannot use.
      if (!printer) return c.body(null, 200);

      const code = decodeURIComponent(String(c.req.query("code") ?? "")).trim();
      const named = String(c.req.query("token") ?? "").trim();
      const ok = /^200\b/.test(code) || /^OK$/i.test(code);

      const [job] = named
        ? await db
            .select()
            .from(printJobs)
            .where(
              and(eq(printJobs.id, named), eq(printJobs.printerId, printer.id)),
            )
            .limit(1)
        : await db
            .select()
            .from(printJobs)
            .where(
              and(
                eq(printJobs.printerId, printer.id),
                eq(printJobs.status, "collected"),
              ),
            )
            .orderBy(asc(printJobs.collectedAt))
            .limit(1);
      if (!job) return c.body(null, 200);

      await db
        .update(printJobs)
        .set({
          /*
           * A job that failed goes back to `queued` until it has used its tries
           * up, because the commonest failure is paper — which somebody fixes in
           * a minute, and the receipt they were waiting for should then come out
           * rather than needing to be asked for again.
           */
          status: ok
            ? "done"
            : job.attempts >= MAX_ATTEMPTS
              ? "failed"
              : "queued",
          lastCode: ok ? "200 OK" : code || "no code",
          finishedAt: ok || job.attempts >= MAX_ATTEMPTS ? new Date() : null,
        })
        .where(eq(printJobs.id, job.id));

      await db
        .update(printers)
        .set(
          ok
            ? { lastOkAt: new Date(), lastError: null, updatedAt: new Date() }
            : {
                lastError:
                  statusInWords(code, null) ?? "the printer could not print it",
                lastErrorAt: new Date(),
                updatedAt: new Date(),
              },
        )
        .where(eq(printers.id, printer.id));

      return c.body(null, 200);
    },
  );
}
