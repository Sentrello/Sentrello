import {
  activeOrganizationId,
  requirePermission,
  requireSession,
} from "@sentrello/auth/hono";
import { and, asc, db, eq, inArray } from "@sentrello/db";
import { asText } from "@sentrello/db/text-columns";
import type { ModuleContext, RouteContext } from "@sentrello/module-sdk";
import {
  allowLongRequest,
  csvDownload,
  parseCsv,
  toCsv,
} from "@sentrello/module-sdk";
import type { ModuleOnly } from "./helpers";
import { subscribe, upsertSubscriber } from "./lists";
import { tellTheOffice } from "./notices";
import { lists, subscribers, subscriptions } from "./schema";

/**
 * Getting a list in, and getting it out again.
 *
 * Every business arriving at this module arrives with a spreadsheet, and every
 * business must be able to leave with one. The second half is not a courtesy:
 * a mailing list a customer cannot export is a customer who cannot leave, and
 * that is not how this product is sold.
 */

/**
 * Which column is the address, the name, and everything else.
 *
 * Case and spacing vary — "Email", "e-mail", "EMAIL ADDRESS" — and a business
 * that has to rename its columns before importing will edit the spreadsheet
 * wrongly instead.
 */
export function mapColumns(headers: string[]): {
  email: number;
  name: number;
  status: number;
  lists: number;
  attribs: { index: number; key: string }[];
} {
  const norm = headers.map((h) =>
    h
      .trim()
      .toLowerCase()
      .replace(/[\s_-]/g, ""),
  );
  // In order of preference, not of the file's columns: with "Name, Address,
  // Email" the first match was Address, and every row was skipped for having
  // no @ in it.
  const find = (...names: string[]) => {
    for (const name of names) {
      const at = norm.indexOf(name);
      if (at >= 0) return at;
    }
    return -1;
  };

  const email = find("email", "emailaddress", "mail", "address");
  const name = find("name", "fullname", "firstname", "contact");
  // Our own export's columns, read for what they are rather than kept as
  // attributes: they carry who asked to stop.
  const status = find("status");
  const lists = find("lists");

  const attribs = headers
    .map((header, index) => ({ index, key: header.trim() }))
    .filter(
      ({ index, key }) => key && ![email, name, status, lists].includes(index),
    );

  return { email, name, status, lists, attribs };
}

const MAX_IMPORT_ROWS = 10_000;

export function registerImport(ctx: ModuleContext, moduleOnly: ModuleOnly) {
  /**
   * A spreadsheet in.
   *
   * Rows with no address are skipped rather than failing the import: a file
   * exported from anywhere has a blank line at the end, and refusing the whole
   * thing over it is how somebody gives up and pastes addresses by hand.
   */
  ctx.app.post(
    "/api/newsletter/import",
    requireSession(),
    requirePermission({ newsletter: ["create"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const body = (await c.req.json().catch(() => ({}))) as Record<
        string,
        unknown
      >;
      /*
       * A spreadsheet of subscribers, one row at a time, with somebody watching.
       * Bun closes a connection that has gone quiet after ten seconds and a
       * handler that has not written a byte counts as quiet — so the first thing
       * any business does with this module was cut off with no answer.
       */
      allowLongRequest(c, 255);
      const text = asText(body.csv, "csv");
      if (!text.trim()) return c.json({ error: "nothing to import" }, 400);

      const listIds = Array.isArray(body.listIds)
        ? body.listIds.filter((id): id is string => typeof id === "string")
        : [];
      const chosen = listIds.length
        ? await db
            .select({ id: lists.id, optin: lists.optin, name: lists.name })
            .from(lists)
            .where(
              and(eq(lists.organizationId, orgId), inArray(lists.id, listIds)),
            )
        : [];

      const rows = parseCsv(text);
      /*
       * A ceiling, said up front. Each row is a few queries inside a window
       * of a little over four minutes, and a list past this ran out of time
       * part way through, with the first half in and nobody told where it
       * stopped. The contacts import refuses at five thousand for the same
       * reason; a mailing list is lighter per row.
       */
      if (rows.length - 1 > MAX_IMPORT_ROWS) {
        return c.json(
          {
            error: `That file has ${rows.length - 1} rows; import up to ${MAX_IMPORT_ROWS} at a time. Split it and import each part.`,
          },
          413,
        );
      }
      const headers = rows[0] ?? [];
      const columns = mapColumns(headers);
      if (columns.email < 0) {
        return c.json(
          { error: "no column in that file looks like an email address" },
          400,
        );
      }

      /*
       * Where everybody already stands on the chosen lists, read once. A
       * re-import of a list the business already has was two lookups per
       * person per list just to find `subscribe` would change nothing: an
       * import never moves a confirmed or unsubscribed row.
       */
      const settled = new Set(
        chosen.length
          ? (
              await db
                .select({
                  subscriberId: subscriptions.subscriberId,
                  listId: subscriptions.listId,
                })
                .from(subscriptions)
                .where(
                  and(
                    eq(subscriptions.organizationId, orgId),
                    inArray(
                      subscriptions.listId,
                      chosen.map((l) => l.id),
                    ),
                    inArray(subscriptions.status, [
                      "confirmed",
                      "unsubscribed",
                    ]),
                  ),
                )
            ).map((s) => `${s.subscriberId}:${s.listId}`)
          : [],
      );

      let added = 0;
      let skipped = 0;
      for (const row of rows.slice(1)) {
        const email = (row[columns.email] ?? "").trim();
        if (!email.includes("@")) {
          skipped += 1;
          continue;
        }

        const attribs: Record<string, unknown> = {};
        for (const { index, key } of columns.attribs) {
          const value = (row[index] ?? "").trim();
          if (value) attribs[key] = value;
        }

        /*
         * Who asked to stop, carried across.
         *
         * Our own export writes each person's status and, per list,
         * "Offers (unsubscribed)". Read as attributes, a business moving its
         * list to a new instance re-subscribed everybody who had unsubscribed
         * or been blocklisted, which is the one mistake this module exists not
         * to make. A blocklisted row joins nothing; a list it left, it is not
         * put back on.
         */
        const status =
          columns.status >= 0
            ? (row[columns.status] ?? "").trim().toLowerCase()
            : "";
        const left = new Set(
          (columns.lists >= 0 ? (row[columns.lists] ?? "") : "")
            .split(";")
            .map((part) =>
              /^(.*)\((unsubscribed|blocklisted)\)\s*$/i.exec(part.trim()),
            )
            .filter((m): m is RegExpExecArray => m !== null)
            .map((m) => (m[1] ?? "").trim().toLowerCase()),
        );

        /*
         * One refused row does not stop the rest. A domain the business has
         * barred threw, part way through the file, with the earlier rows
         * already in and nobody told how many.
         */
        let person: Awaited<ReturnType<typeof upsertSubscriber>>;
        try {
          person = await upsertSubscriber(
            orgId,
            {
              email,
              name: columns.name >= 0 ? (row[columns.name] ?? null) : null,
              attribs,
            },
            "business",
          );
        } catch (err) {
          if (!(err instanceof RangeError)) throw err;
          skipped += 1;
          continue;
        }
        if (status === "blocklisted") {
          await db
            .update(subscribers)
            .set({ status: "blocklisted", updatedAt: new Date() })
            .where(
              and(
                eq(subscribers.organizationId, orgId),
                eq(subscribers.id, person.id),
              ),
            );
          added += 1;
          continue;
        }
        for (const list of chosen) {
          if (left.has(list.name.trim().toLowerCase())) continue;
          if (settled.has(`${person.id}:${list.id}`)) continue;
          /**
           * An import is the business speaking, not the person.
           *
           * Somebody who unsubscribed and is then bulk-imported stays
           * unsubscribed — that is how a business ends up mailing people who
           * asked it to stop, and it is the mistake this flag exists to
           * prevent.
           */
          await subscribe(orgId, person.id, list.id, {
            optin: list.optin,
            byRequest: false,
            // The record has to say this came from somewhere else. An imported
            // row that reads like a form submission is a claim the business
            // cannot back up, and it is the one an auditor will pull.
            source: "import",
          });
        }
        added += 1;
      }

      /*
       * And tell whoever asked to be told.
       *
       * The settings screen offers "Tell these addresses" with the hint "told
       * when an import finishes, a campaign lands, or sending fails", and until
       * now nothing sent any of the three. Awaited rather than fired and
       * forgotten: the handler has already done the slow part, and a notice that
       * races the response is a notice that silently does not go.
       */
      await tellTheOffice(
        orgId,
        `${added} subscriber${added === 1 ? "" : "s"} imported`,
        `An import has finished: ${added} added, ${skipped} skipped.`,
      );

      return c.json({ added, skipped });
    },
  );

  /**
   * And out again.
   *
   * The filtered list, so what is exported is what is on screen — and every
   * attribute, because a list without them is not the list they gave us.
   */
  ctx.app.get(
    "/api/newsletter/export.csv",
    requireSession(),
    requirePermission({ newsletter: ["read"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const listId = c.req.query("listId") ?? "";

      const onList = listId
        ? inArray(
            subscribers.id,
            db
              .select({ id: subscriptions.subscriberId })
              .from(subscriptions)
              .where(eq(subscriptions.listId, listId)),
          )
        : undefined;

      const rows = await db
        .select()
        .from(subscribers)
        .where(and(eq(subscribers.organizationId, orgId), onList))
        .orderBy(asc(subscribers.email));

      // Same filter as the subscriber query, joined rather than passed as an
      // id list: postgres.js refuses more than 65,534 bind parameters.
      const memberships = rows.length
        ? await db
            .select({
              subscriberId: subscriptions.subscriberId,
              status: subscriptions.status,
              name: lists.name,
            })
            .from(subscriptions)
            .innerJoin(lists, eq(lists.id, subscriptions.listId))
            .innerJoin(
              subscribers,
              eq(subscribers.id, subscriptions.subscriberId),
            )
            .where(and(eq(subscribers.organizationId, orgId), onList))
        : [];
      const listsOf = new Map<string, string[]>();
      for (const m of memberships) {
        const names = listsOf.get(m.subscriberId) ?? [];
        names.push(`${m.name} (${m.status})`);
        listsOf.set(m.subscriberId, names);
      }

      // Every attribute anybody has, as its own column: a spreadsheet with a
      // JSON blob in one cell is not something a business can use.
      const keys = [
        ...new Set(rows.flatMap((r) => Object.keys(r.attribs))),
      ].sort();

      const csv = toCsv(
        ["email", "name", "status", "lists", ...keys],
        rows.map((person) => [
          person.email,
          person.name ?? "",
          person.status,
          (listsOf.get(person.id) ?? []).join("; "),
          ...keys.map((key) => {
            const value = person.attribs[key];
            if (value === undefined || value === null) return "";
            // An attribute set through the API can be an object or a list;
            // String() wrote it as "[object Object]".
            return typeof value === "object"
              ? JSON.stringify(value)
              : String(value);
          }),
        ]),
      );

      return c.body(csv, 200, csvDownload("subscribers.csv"));
    },
  );
}
