import { isIP } from "node:net";
import {
  activeOrganizationId,
  requirePermission,
  requireSession,
} from "@sentrello/auth/hono";
import { and, db, eq } from "@sentrello/db";
import {
  asChoice,
  asFlag,
  asWholeNumber,
  RequestFieldError,
} from "@sentrello/db/request-values";
import { asText } from "@sentrello/db/text-columns";
import type { EmailAdapter } from "@sentrello/email";
import type { ModuleContext, RouteContext } from "@sentrello/module-sdk";
import { mayRelayTo, secrets } from "@sentrello/module-sdk";
import { idFrom } from "./lists";
import { smtpServers } from "./schema";

/**
 * The mail servers campaigns go out through.
 *
 * Separate from the platform's mail on purpose. Bulk marketing and
 * transactional mail want different senders: a campaign that draws complaints
 * must not be able to take the reputation that carries password resets and
 * invoices down with it, and the two are usually bought from different
 * providers anyway.
 *
 * Nothing here is configured in a file on a server. Credentials are pasted in,
 * the connection is tested, and the business can change them without shell
 * access — the same rule every other third-party connection in the platform
 * follows.
 */

/** What a caller may send, and what is refused. */
const AUTH = new Set(["none", "plain", "login", "cram"]);
const TLS = new Set(["off", "starttls", "tls"]);

/** A whole number kept in range; absent is the default, anything else refused. */
const clamp = (
  value: unknown,
  fallback: number,
  low: number,
  high: number,
  field: string,
) => Math.max(low, Math.min(high, asWholeNumber(value, field, fallback)));

/** Addresses or domains, lowercased and de-duplicated. */
function routes(value: unknown): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) {
    throw new RequestFieldError(
      "fromAddresses",
      "fromAddresses has to be a list of addresses or domains",
    );
  }
  const out: string[] = [];
  for (const raw of value.slice(0, 50)) {
    const one = asText(raw, "fromAddresses").trim().toLowerCase();
    if (one && !out.includes(one)) out.push(one);
  }
  return out;
}

/** Header names and values, both trimmed, neither empty. */
function headers(value: unknown): Record<string, string> {
  if (value === undefined || value === null) return {};
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new RequestFieldError(
      "customHeaders",
      "customHeaders has to be an object of header names and values",
    );
  }
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>).slice(
    0,
    20,
  )) {
    const name = k.trim();
    const val = asText(v, "customHeaders").trim();
    if (name && val) out[name] = val;
  }
  return out;
}

/**
 * Refuses a host no mail server can be at, naming the field.
 *
 * Private and loopback are fine, since a relay on the office network or this
 * machine is common; link-local is where a cloud host's credentials are.
 */
async function refuseUnrelayable(host: string): Promise<string> {
  const verdict = await mayRelayTo(host);
  if (!verdict.ok) {
    throw new RequestFieldError(
      "host",
      `host ${host} can't be used: ${verdict.why}`,
    );
  }
  return verdict.address;
}

/**
 * A server as the screen may see it.
 *
 * The password never leaves in full — only whether one is set, and the last
 * few characters, which is enough for somebody to recognise which key they
 * pasted without it being readable over the shoulder or in a log.
 */
export function forDisplay(row: typeof smtpServers.$inferSelect) {
  const { password, ...rest } = row;
  return {
    ...rest,
    hasPassword: Boolean(password),
    passwordHint:
      password && secrets.isSealed(password)
        ? secrets.hint(secrets.open(password))
        : null,
  };
}

/**
 * Which server carries a given from-address.
 *
 * A server that names addresses or domains carries only those; a server that
 * names none will carry anything. Where several match, they take turns — which
 * is what a business with two providers is buying.
 *
 * Returns null when nothing is configured, and the caller falls back to the
 * platform's mail so an instance that has not thought about this still sends.
 */
export async function serverFor(
  organizationId: string,
  fromEmail: string | null,
  attempt = 0,
): Promise<typeof smtpServers.$inferSelect | null> {
  const all = await db
    .select()
    .from(smtpServers)
    .where(
      and(
        eq(smtpServers.organizationId, organizationId),
        eq(smtpServers.enabled, true),
      ),
    );
  if (all.length === 0) return null;

  const address = (fromEmail ?? "").trim().toLowerCase();
  const domain = address.split("@").pop() ?? "";

  const named = all.filter(
    (s) =>
      s.fromAddresses.includes(address) ||
      (domain !== "" && s.fromAddresses.includes(domain)),
  );
  // A server that names nothing is the general one; a server that names this
  // address is more specific and wins.
  const pool =
    named.length > 0 ? named : all.filter((s) => s.fromAddresses.length === 0);
  if (pool.length === 0) return null;

  // Round robin, so two servers named for the same address share the load
  // rather than one carrying all of it.
  return pool[attempt % pool.length] ?? null;
}

export function registerSmtp(ctx: ModuleContext) {
  ctx.app.get(
    "/api/newsletter/smtp",
    requireSession(),
    requirePermission({ newsletter: ["update"] }),
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const rows = await db
        .select()
        .from(smtpServers)
        .where(eq(smtpServers.organizationId, orgId))
        .orderBy(smtpServers.createdAt);
      return c.json({
        servers: rows.map(forDisplay),
        // Without a key nothing can be sealed, and storing a mail password in
        // the clear is not an acceptable fallback — the screen says so rather
        // than saving something it should not.
        canStoreSecrets: secrets.secretsAvailable(),
      });
    },
  );

  ctx.app.post(
    "/api/newsletter/smtp",
    requireSession(),
    // A mail server's password is a credential: changing one asks settings:
    // update as well.
    requirePermission({ newsletter: ["update"], settings: ["update"] }),
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const body = (await c.req.json().catch(() => ({}))) as Record<
        string,
        unknown
      >;

      const host = asText(body.host, "host").trim();
      if (!host) return c.json({ error: "a mail server needs a host" }, 400);
      await refuseUnrelayable(host);
      if (body.password && !secrets.secretsAvailable()) {
        return c.json(
          { error: "this instance cannot store secrets safely yet" },
          409,
        );
      }

      const [made] = await db
        .insert(smtpServers)
        .values({
          organizationId: orgId,
          enabled: asFlag(body.enabled, "enabled", true),
          name: asText(body.name, "name").trim() || null,
          host,
          port: clamp(body.port, 587, 1, 65_535, "port"),
          authProtocol: asChoice(
            body.authProtocol,
            "authProtocol",
            [...AUTH],
            "plain",
          ),
          username: asText(body.username, "username").trim() || null,
          password: body.password
            ? secrets.seal(asText(body.password, "password"))
            : null,
          heloHost: asText(body.heloHost, "heloHost").trim() || null,
          tls: asChoice(body.tls, "tls", [...TLS], "starttls"),
          skipTlsVerify: asFlag(body.skipTlsVerify, "skipTlsVerify", false),
          maxConnections: clamp(
            body.maxConnections,
            10,
            1,
            100,
            "maxConnections",
          ),
          idleTimeoutSeconds: clamp(
            body.idleTimeoutSeconds,
            15,
            1,
            600,
            "idleTimeoutSeconds",
          ),
          waitTimeoutSeconds: clamp(
            body.waitTimeoutSeconds,
            5,
            1,
            600,
            "waitTimeoutSeconds",
          ),
          retries: clamp(body.retries, 2, 0, 10, "retries"),
          retryDelaySeconds: clamp(
            body.retryDelaySeconds,
            5,
            0,
            600,
            "retryDelaySeconds",
          ),
          fromAddresses: routes(body.fromAddresses),
          customHeaders: headers(body.customHeaders),
        })
        .returning();
      if (!made) return c.json({ error: "could not save" }, 500);
      return c.json({ server: forDisplay(made) }, 201);
    },
  );

  ctx.app.patch(
    "/api/newsletter/smtp/:id",
    requireSession(),
    requirePermission({ newsletter: ["update"], settings: ["update"] }),
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const id = idFrom(c);
      if (!id) return c.json({ error: "not found" }, 404);
      const body = (await c.req.json().catch(() => ({}))) as Record<
        string,
        unknown
      >;

      const patch: Record<string, unknown> = { updatedAt: new Date() };
      if (body.enabled !== undefined)
        patch.enabled = asFlag(body.enabled, "enabled", false);
      if (body.name !== undefined) {
        patch.name = asText(body.name, "name").trim() || null;
      }
      if (body.host !== undefined) {
        const host = asText(body.host, "host").trim();
        if (!host) return c.json({ error: "a mail server needs a host" }, 400);
        await refuseUnrelayable(host);
        patch.host = host;
      }
      if (body.port !== undefined)
        patch.port = clamp(body.port, 587, 1, 65_535, "port");
      if (body.authProtocol !== undefined) {
        patch.authProtocol = asChoice(body.authProtocol, "authProtocol", [
          ...AUTH,
        ]);
      }
      if (body.username !== undefined) {
        patch.username = asText(body.username, "username").trim() || null;
      }
      /**
       * An absent password leaves the stored one alone.
       *
       * The screen never receives the password, so it cannot send it back —
       * and a form that saved an empty field over a working credential would
       * break sending every time somebody edited the port.
       */
      if (
        body.password !== undefined &&
        asText(body.password, "password") !== ""
      ) {
        if (!secrets.secretsAvailable()) {
          return c.json(
            { error: "this instance cannot store secrets safely yet" },
            409,
          );
        }
        patch.password = secrets.seal(asText(body.password, "password"));
      }
      if (body.heloHost !== undefined) {
        patch.heloHost = asText(body.heloHost, "heloHost").trim() || null;
      }
      if (body.tls !== undefined)
        patch.tls = asChoice(body.tls, "tls", [...TLS]);
      if (body.skipTlsVerify !== undefined) {
        patch.skipTlsVerify = asFlag(
          body.skipTlsVerify,
          "skipTlsVerify",
          false,
        );
      }
      for (const [key, low, high, fallback] of [
        ["maxConnections", 1, 100, 10],
        ["idleTimeoutSeconds", 1, 600, 15],
        ["waitTimeoutSeconds", 1, 600, 5],
        ["retries", 0, 10, 2],
        ["retryDelaySeconds", 0, 600, 5],
      ] as const) {
        if (body[key] !== undefined) {
          patch[key] = clamp(body[key], fallback, low, high, key);
        }
      }
      if (body.fromAddresses !== undefined) {
        patch.fromAddresses = routes(body.fromAddresses);
      }
      if (body.customHeaders !== undefined) {
        patch.customHeaders = headers(body.customHeaders);
      }

      const [row] = await db
        .update(smtpServers)
        .set(patch)
        .where(
          and(eq(smtpServers.id, id), eq(smtpServers.organizationId, orgId)),
        )
        .returning();
      if (!row) return c.json({ error: "not found" }, 404);
      return c.json({ server: forDisplay(row) });
    },
  );

  ctx.app.delete(
    "/api/newsletter/smtp/:id",
    requireSession(),
    requirePermission({ newsletter: ["update"], settings: ["update"] }),
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const id = idFrom(c);
      if (!id) return c.json({ error: "not found" }, 404);
      const [row] = await db
        .delete(smtpServers)
        .where(
          and(eq(smtpServers.id, id), eq(smtpServers.organizationId, orgId)),
        )
        .returning();
      if (!row) return c.json({ error: "not found" }, 404);
      return c.json({ ok: true });
    },
  );

  /**
   * Proving the settings work before a campaign depends on them.
   *
   * The whole reason a connection is configured on a screen rather than in a
   * file: somebody can find out they typed the password wrong now, rather
   * than when eleven thousand messages fail to go.
   */
  ctx.app.post(
    "/api/newsletter/smtp/:id/test",
    requireSession(),
    requirePermission({ newsletter: ["update"] }),
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const id = idFrom(c);
      if (!id) return c.json({ error: "not found" }, 404);

      const [server] = await db
        .select()
        .from(smtpServers)
        .where(
          and(eq(smtpServers.id, id), eq(smtpServers.organizationId, orgId)),
        )
        .limit(1);
      if (!server) return c.json({ error: "not found" }, 404);
      // Judged again here, not only when saved: a name's answer can change.
      const address = await refuseUnrelayable(server.host);

      try {
        const mail = (await import("@sentrello/email")) as {
          verifySmtp?: (config: unknown) => Promise<void>;
        };
        if (!mail.verifySmtp) {
          return c.json(
            {
              error:
                "this instance's core is older than this feature; update it and try again",
            },
            409,
          );
        }
        await mail.verifySmtp(transportFor(server, address));
        return c.json({ ok: true });
      } catch (err) {
        // The provider's own words. "authentication failed" and "connection
        // refused" send somebody to two different places, and a single
        // "could not connect" sends them to neither.
        return c.json(
          {
            error:
              err instanceof Error ? err.message : "the server did not answer",
          },
          400,
        );
      }
    },
  );
}

/**
 * A sender for one of these servers, or nothing.
 *
 * Imported when it is needed rather than at the top of the file, and the
 * failure to find it is caught. A module bundle runs against whatever Core the
 * host happens to be on, and a static import of an export a slightly older
 * Core does not have takes the entire module down at load — every screen, not
 * just this feature. That is exactly what happened on the demo the first time
 * this shipped.
 *
 * So an older host loses the module's own mail servers and keeps its
 * newsletter; the caller falls back to the platform's mail, which is what an
 * instance with none of these configured uses anyway.
 */
export async function ownAdapter(
  server: typeof smtpServers.$inferSelect | null,
): Promise<EmailAdapter | null> {
  if (!server) return null;
  // Judged on every send, because DNS can answer differently from the day
  // the host was saved. Refused falls back like a missing adapter does.
  const verdict = await mayRelayTo(server.host);
  if (!verdict.ok) {
    console.warn(
      `[newsletter] not sending through ${server.host}, falling back to the platform's mail: ${verdict.why}`,
    );
    return null;
  }
  try {
    const mail = (await import("@sentrello/email")) as {
      smtpAdapter?: (config: unknown) => EmailAdapter;
    };
    if (!mail.smtpAdapter) return null;
    return mail.smtpAdapter(transportFor(server, verdict.address));
  } catch (err) {
    console.warn(
      `[newsletter] falling back to the platform's mail: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
    return null;
  }
}

/**
 * The stored row as the mail client wants it, password opened at the last moment.
 *
 * Pointed at the address `mayRelayTo` judged rather than the name, so the
 * mail client's own lookup cannot land somewhere else; the name stays the one
 * the certificate is checked against.
 */
export function transportFor(
  server: typeof smtpServers.$inferSelect,
  address: string,
) {
  const servername = isIP(server.host) ? undefined : server.host;
  return {
    host: address,
    port: server.port,
    secure: server.tls === "tls",
    requireTLS: server.tls === "starttls",
    ignoreTLS: server.tls === "off",
    name: server.heloHost ?? undefined,
    auth:
      server.authProtocol !== "none" && server.username
        ? {
            user: server.username,
            pass:
              server.password && secrets.isSealed(server.password)
                ? secrets.open(server.password)
                : (server.password ?? ""),
          }
        : undefined,
    pool: true,
    maxConnections: server.maxConnections,
    // nodemailer counts these in milliseconds; the screen asks in seconds,
    // because nobody thinks about a mail timeout in thousandths.
    connectionTimeout: server.waitTimeoutSeconds * 1000,
    socketTimeout: server.idleTimeoutSeconds * 1000,
    tls: {
      ...(servername ? { servername } : {}),
      ...(server.skipTlsVerify ? { rejectUnauthorized: false } : {}),
    },
  };
}

/**
 * The mail this organisation's bulk sending would actually leave by.
 *
 * One of the module's own servers if any is configured for the from-address,
 * otherwise the platform's — the same order `sendCampaignBatch` sends in, and
 * the reason this is a function rather than two checks. `null` means there is
 * no way to send at all.
 *
 * Both callers asked the platform alone before this existed: a business that
 * had connected its own sending server here — which is the arrangement this
 * module's settings are built around — was told the instance had no email
 * provider and could neither test a campaign nor start one. And the test send
 * went out through the platform's mail whatever the campaign would use, so it
 * proved the wrong server.
 */
export async function bulkMail(
  organizationId: string,
  fromEmail: string | null,
): Promise<{
  mail: EmailAdapter;
  server: typeof smtpServers.$inferSelect | null;
} | null> {
  const server = await serverFor(organizationId, fromEmail);
  const own = await ownAdapter(server);
  if (own) return { mail: own, server };
  const { emailAdapter, mailConfigured } = await import("@sentrello/email");
  return mailConfigured() ? { mail: emailAdapter(), server: null } : null;
}

/**
 * The mail a one-to-one message should leave by: the platform's first, one of
 * this module's own servers only as a fallback.
 *
 * The reverse order of `bulkMail`, and deliberately. The module's own servers
 * exist so marketing cannot damage the reputation that carries receipts and
 * password resets, so routing a confirmation through the marketing server by
 * default would undo the separation they were bought for — but a business
 * whose *only* server is one of these still has to be able to confirm a
 * subscription, and asking the platform alone meant it silently could not.
 */
export async function transactionalMail(
  organizationId: string,
  fromEmail: string | null,
): Promise<EmailAdapter | null> {
  const { emailAdapter, mailConfigured } = await import("@sentrello/email");
  if (mailConfigured()) return emailAdapter();
  return ownAdapter(await serverFor(organizationId, fromEmail));
}
