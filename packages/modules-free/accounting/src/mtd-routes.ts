import { clientAddress } from "@sentrello/auth";
import {
  activeOrganizationId,
  requirePermission,
  requireSession,
} from "@sentrello/auth/hono";
import { db, eq, schema } from "@sentrello/db";
import { baseCurrency } from "@sentrello/db/currency";
import { dayIn } from "@sentrello/db/day";
import { asFlag, asTextOrNothing } from "@sentrello/db/request-values";
import { record as recordSecurityEvent } from "@sentrello/db/security-events";
import { asText } from "@sentrello/db/text-columns";
import { timezoneFor } from "@sentrello/db/timezone";
import type { ModuleContext, RouteContext } from "@sentrello/module-sdk";
import { secrets } from "@sentrello/module-sdk";
import {
  authoriseUrl,
  exchangeCode,
  obligations,
  refreshTokens,
  submitReturn,
} from "./mtd";
import type { ClientContext } from "./mtd-headers";
import { periodFrom } from "./reports";
import { forHmrc, type VatReturn } from "./vat-return";
import { vatBoxesFor } from "./vat-scheme";

/**
 * Filing a VAT return to HMRC, from the business's own instance.
 *
 * **Where the credentials come from, and why it is not the repository.** HMRC
 * registers the *software*, not each business — so the client id and secret are
 * ours and every instance uses the same pair. This repository is public, so
 * they arrive as environment variables and the feature is simply absent until
 * they are set. A secret committed to a public repository is a secret, once.
 *
 * A business that would rather use its own HMRC application can set these to
 * its own values, which is also the answer for anybody uneasy about a shared
 * vendor credential.
 */
function config() {
  const clientId = process.env.HMRC_CLIENT_ID;
  const clientSecret = process.env.HMRC_CLIENT_SECRET;
  if (!clientId || !clientSecret) return null;
  return {
    clientId,
    clientSecret,
    // The sandbox unless told otherwise. Filing a real return by accident is
    // the worse mistake of the two, so the safe end is the default.
    sandbox: process.env.HMRC_LIVE !== "true",
  };
}

/**
 * What the browser measured, off the request body.
 *
 * Passed as an argument rather than stashed on the request context: the context
 * is typed to what the platform puts there, and widening it so one module can
 * hide a value in it would make every module's contract vaguer.
 */
function clientContext(raw: unknown): ClientContext {
  const body = (raw ?? {}) as Record<string, unknown>;
  // Text or a 400 naming it: `{}` was sent on to the tax authority as a
  // header left off, with nothing said to the caller.
  const str = (key: string) =>
    asTextOrNothing(body[key], `client.${key}`) ?? undefined;
  return {
    deviceId: str("deviceId"),
    screens: str("screens"),
    windowSize: str("windowSize"),
    timezone: str("timezone"),
    userAgent: str("userAgent"),
  };
}

export function registerMtd(ctx: ModuleContext) {
  const connectionFor = async (orgId: string) => {
    const [row] = await db
      .select()
      .from(schema.mtdConnections)
      .where(eq(schema.mtdConnections.organizationId, orgId))
      .limit(1);
    return row ?? null;
  };

  /**
   * A usable access token, refreshing when it is stale.
   *
   * Refreshing is the normal path here, not the exception: tokens last four
   * hours and a business files four times a year, so every submission after the
   * first begins with one. The new refresh token is written back because HMRC
   * rotates it.
   */
  const usableToken = async (orgId: string) => {
    const cfg = config();
    const row = await connectionFor(orgId);
    if (!cfg || !row) return null;

    // A minute of margin: a token that expires mid-submission is a failed
    // filing, and the cost of refreshing early is nothing.
    if (new Date(row.expiresAt).getTime() - Date.now() > 60_000) {
      return { token: secrets.open(row.accessToken), row, cfg };
    }

    const fresh = await refreshTokens(cfg, secrets.open(row.refreshToken));
    const [updated] = await db
      .update(schema.mtdConnections)
      .set({
        accessToken: secrets.seal(fresh.accessToken),
        refreshToken: secrets.seal(fresh.refreshToken),
        expiresAt: new Date(fresh.expiresAt),
        updatedAt: new Date(),
      })
      .where(eq(schema.mtdConnections.organizationId, orgId))
      .returning();
    return { token: fresh.accessToken, row: updated ?? row, cfg };
  };

  ctx.app.get(
    "/api/accounting/mtd",
    requireSession(),
    requirePermission({ bookkeeping: ["read"] }),
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const cfg = config();
      const row = await connectionFor(orgId);
      return c.json({
        /*
         * Said plainly rather than hidden. An instance without the credentials
         * cannot file, and a business staring at a button that does nothing is
         * worse off than one told the feature is not configured here.
         */
        available: Boolean(cfg),
        connected: Boolean(row),
        vrn: row?.vrn ?? null,
        sandbox: row?.sandbox ?? cfg?.sandbox ?? true,
        connectedAt: row?.connectedAt ?? null,
      });
    },
  );

  /** Where to send somebody to authorise. */
  ctx.app.post(
    "/api/accounting/mtd/authorise",
    requireSession(),
    // Holding the tax authority's tokens is an administrator's call, so
    // connecting and disconnecting ask settings: update as well.
    requirePermission({ bookkeeping: ["update"], settings: ["update"] }),
    async (c: RouteContext) => {
      const cfg = config();
      if (!cfg) {
        return c.json(
          { error: "this instance has no HMRC credentials configured" },
          400,
        );
      }
      /*
       * Sent because the authorisation request asks for one, and checked by
       * nothing. With an out-of-band flow there is no redirect back here: HMRC
       * shows the code, the person pastes it into `/finish` under their own
       * session and permission, and the code is exchanged at once. That
       * session is what binds the code to this business, which is the job a
       * state does on a redirect.
       */
      const state = crypto.randomUUID();
      return c.json({ url: authoriseUrl(cfg, state), state });
    },
  );

  /**
   * The code they pasted, exchanged and stored.
   *
   * HMRC's codes last minutes, so this does the exchange immediately and says
   * which failure happened: an expired code means authorise again, a refused
   * one means the configuration is wrong, and from a screen they look the same.
   */
  ctx.app.post(
    "/api/accounting/mtd/finish",
    requireSession(),
    requirePermission({ bookkeeping: ["update"], settings: ["update"] }),
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const cfg = config();
      if (!cfg) return c.json({ error: "no HMRC credentials here" }, 400);

      const body = (await c.req.json().catch(() => ({}))) as Record<
        string,
        unknown
      >;
      const code = asText(body.code, "code").trim();
      const vrn = asText(body.vrn, "vrn").replace(/\s/g, "");
      if (!code) return c.json({ error: "paste the code from HMRC" }, 400);
      // Nine digits. A wrong VRN files against somebody else's registration,
      // and a submission cannot be withdrawn.
      if (!/^\d{9}$/.test(vrn)) {
        return c.json({ error: "a VAT number is nine digits" }, 400);
      }

      let tokens: Awaited<ReturnType<typeof exchangeCode>>;
      try {
        tokens = await exchangeCode(cfg, code);
      } catch (err) {
        return c.json({ error: (err as Error).message }, 400);
      }

      await db
        .insert(schema.mtdConnections)
        .values({
          organizationId: orgId,
          vrn,
          accessToken: secrets.seal(tokens.accessToken),
          refreshToken: secrets.seal(tokens.refreshToken),
          expiresAt: new Date(tokens.expiresAt),
          sandbox: cfg.sandbox,
        })
        .onConflictDoUpdate({
          target: schema.mtdConnections.organizationId,
          set: {
            vrn,
            accessToken: secrets.seal(tokens.accessToken),
            refreshToken: secrets.seal(tokens.refreshToken),
            expiresAt: new Date(tokens.expiresAt),
            sandbox: cfg.sandbox,
            updatedAt: new Date(),
          },
        });

      return c.json({ connected: true, vrn, sandbox: cfg.sandbox });
    },
  );

  /** What HMRC says is due. */
  ctx.app.post(
    "/api/accounting/mtd/obligations",
    requireSession(),
    requirePermission({ bookkeeping: ["read"] }),
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const body = (await c.req.json().catch(() => ({}))) as Record<
        string,
        unknown
      >;

      const ready = await usableToken(orgId);
      if (!ready) return c.json({ error: "not connected to HMRC" }, 400);

      // The business's year: the server's clock is a New Year's Eve early or
      // late, depending on which side of Greenwich it was rented.
      const year = dayIn(new Date(), await timezoneFor(orgId)).getUTCFullYear();
      try {
        const out = await obligations(
          ready.cfg,
          ready.token,
          ready.row.vrn,
          asText(body.from, "from", `${year - 2}-01-01`),
          asText(body.to, "to", `${year}-12-31`),
          clientContext(body.client),
          await serverContext(c, orgId),
        );
        return c.json(out);
      } catch (err) {
        return c.json({ error: (err as Error).message }, 502);
      }
    },
  );

  /**
   * Submitting, which cannot be undone.
   *
   * The figures are recomputed here from the ledger rather than taken from the
   * request. A browser that posted its own boxes would be a browser able to
   * file a return that does not match the books — and the declaration the
   * person is agreeing to is that the figures are true and complete.
   */
  ctx.app.post(
    "/api/accounting/mtd/submit",
    requireSession(),
    requirePermission({ bookkeeping: ["update"] }),
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const body = (await c.req.json().catch(() => ({}))) as Record<
        string,
        unknown
      >;

      const periodKey = asText(body.periodKey, "periodKey");
      if (!periodKey) return c.json({ error: "which period?" }, 400);
      if (!asFlag(body.finalised, "finalised", false)) {
        return c.json(
          { error: "the declaration has to be agreed to before filing" },
          400,
        );
      }

      /*
       * A return goes to HMRC in pounds, and the boxes are the ledger's own
       * figures: nothing converts them. Books kept in euros would have filed
       * 12,345 euros as 12,345 pounds, on a declaration nobody can withdraw.
       * Refused rather than converted, because the rate a return is converted
       * at is the business's to choose and to answer for. The return is still
       * worked out and shown, for copying across by hand.
       */
      const currency = await baseCurrency(orgId);
      if (currency !== "GBP") {
        return c.json(
          {
            error: `HMRC takes a VAT return in pounds, and these books are kept in ${currency}. The figures would be sent unconverted, so this return cannot be filed from here: convert them to pounds and enter them in HMRC's own service.`,
          },
          409,
        );
      }

      const ready = await usableToken(orgId);
      if (!ready) return c.json({ error: "not connected to HMRC" }, 400);

      /*
       * The dates come from the obligation HMRC gave us, not from the browser's
       * idea of the quarter. A return filed for the wrong dates is arithmetic
       * over the wrong rows, and it is the sort of mistake nobody notices until
       * the next quarter does not add up.
       *
       * The boxes are recomputed here under whatever scheme the business
       * elected — standard, flat rate, cash — by the same function the
       * preview screen reads. The browser supplies a period and nothing else.
       */
      let boxes: VatReturn;
      try {
        ({ boxes } = await vatBoxesFor(
          orgId,
          periodFrom(
            (name) =>
              name === "from"
                ? asText(body.from, "from")
                : name === "to"
                  ? asText(body.to, "to")
                  : undefined,
            await timezoneFor(orgId),
          ),
        ));
      } catch (err) {
        return c.json({ error: (err as Error).message }, 400);
      }

      try {
        const receipt = await submitReturn(
          ready.cfg,
          ready.token,
          ready.row.vrn,
          periodKey,
          forHmrc(boxes),
          true,
          clientContext(body.client),
          await serverContext(c, orgId),
        );

        /*
         * Recorded in the security log, because a VAT return is a declaration a
         * named person made and cannot withdraw. "Who filed this, and when" is
         * the question afterwards, and the receipt number is what HMRC will ask
         * for.
         */
        const session = c.get("session");
        await recordSecurityEvent({
          organizationId: orgId,
          actor: { id: session?.user?.id ?? "", name: session?.user?.name },
          action: "vat.filed",
          detail: {
            periodKey,
            vrn: ready.row.vrn,
            formBundleNumber: receipt.formBundleNumber,
            sandbox: ready.row.sandbox,
          },
        });

        return c.json({ receipt, boxes });
      } catch (err) {
        return c.json({ error: (err as Error).message }, 502);
      }
    },
  );

  /** Disconnecting, which forgets the tokens and nothing else. */
  ctx.app.delete(
    "/api/accounting/mtd",
    requireSession(),
    requirePermission({ bookkeeping: ["update"], settings: ["update"] }),
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      await db
        .delete(schema.mtdConnections)
        .where(eq(schema.mtdConnections.organizationId, orgId));
      return c.json({ connected: false });
    },
  );
}

/**
 * What this server knows about the request.
 *
 * The caller's address comes from `clientAddress` — the same trusted-header
 * resolution the rate limiter and the session screen use, not a hand-read of
 * `x-forwarded-for`, which any caller can write for themselves. One answer to
 * "which header do we believe", and it is the operator's
 * `SENTRELLO_CLIENT_IP_HEADER`. The source port comes with the address when
 * this server holds the caller's socket itself; through a proxy it is
 * unknowable, and `proxied` carries that fact so the absence is documented
 * rather than silent.
 *
 * `SENTRELLO_PUBLIC_IP` is this server's own public address, for
 * `Gov-Vendor-Public-IP` and the forwarded chain. It cannot be discovered
 * from inside — behind NAT or a CDN every self-guess is somebody else's
 * address, and a wrong value here is a false statement to a tax authority —
 * so it is a setting, and a submission without it is refused with an error
 * naming it rather than sent incomplete.
 */
async function serverContext(c: RouteContext, orgId: string) {
  const session = c.get("session");
  const address = clientAddress(c);

  return {
    clientIp: address.ip,
    clientPort: address.port,
    proxied: address.proxied,
    vendorIp: process.env.SENTRELLO_PUBLIC_IP,
    userId: session?.user?.id ?? "",
    productVersion: process.env.SENTRELLO_RELEASE ?? "0.0.0",
    licenceId: process.env.SENTRELLO_INSTANCE_ID ?? orgId,
    /*
     * Reported only where a second factor was actually used. A business signing
     * in with a password alone has nothing to report, and HMRC would rather the
     * header were absent than untrue.
     */
    multiFactor: (session?.user as { twoFactorEnabled?: boolean } | undefined)
      ?.twoFactorEnabled
      ? {
          type: "TOTP",
          timestamp: new Date().toISOString(),
          reference: session?.session?.id ?? "",
        }
      : undefined,
  };
}
