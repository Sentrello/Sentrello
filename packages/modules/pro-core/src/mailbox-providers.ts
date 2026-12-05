/**
 * The two mailbox providers a micro-business in our markets actually has.
 *
 * Microsoft 365 and Google Workspace, and nothing else. Between them they are
 * very nearly the whole of the small-business market in the US, Canada, the UK
 * and the EU, and both give us the two things that make this feature safe to
 * ship: OAuth, so the business's own administrator can revoke us in one click
 * and we never hold a password, and a scope that returns *headers without
 * bodies*. Generic IMAP has neither — it wants a password, it has no way to ask
 * for less than everything, and supporting it would mean holding credentials
 * that open somebody's entire mail archive.
 *
 * Deliberately `fetch` rather than either vendor's SDK. Two providers and six
 * endpoints do not justify two large dependencies in a bundle customers
 * download, and both APIs are plain JSON over HTTPS.
 */

/**
 * Where the providers live, overridable in one place so a test can point every
 * call at a stand-in on localhost — and for no other reason, unset everywhere
 * real. The same escape hatch `payments.ts` carries, for the same reason: the
 * alternative is that the only way to exercise this file is a live mailbox, so
 * the path somebody's correspondence actually takes gets tested by hand or not
 * at all.
 *
 * Read per call rather than once at import, because the module is loaded long
 * before any test runs. The paths below are the real ones either way, so what
 * a test exercises is the parsing a real provider's answer goes through.
 */
const at = (host: string, path: string): string => {
  const base = process.env.SENTRELLO_MAILBOX_API_BASE;
  return base ? `${base}${path}` : `${host}${path}`;
};

/** A provider application registered by the business, opened for use. */
export interface AppCredentials {
  clientId: string;
  clientSecret: string;
  tenant: string | null;
}

export interface Tokens {
  accessToken: string;
  /** Absent on a refresh, where the old one stays valid. */
  refreshToken: string | null;
  expiresAt: Date;
}

export interface Identity {
  address: string;
  label: string | null;
}

export interface RawMessage {
  externalId: string;
  threadId: string | null;
  from: string | null;
  to: string[];
  subject: string;
  occurredAt: Date;
}

export interface RawMeeting {
  externalId: string;
  title: string;
  startsAt: Date;
  endsAt: Date | null;
  /** Everybody invited, the organiser included. */
  addresses: string[];
}

export interface MailProvider {
  id: string;
  label: string;
  authorizeUrl(app: AppCredentials, redirectUri: string, state: string): string;
  exchange(
    app: AppCredentials,
    code: string,
    redirectUri: string,
  ): Promise<Tokens>;
  refresh(app: AppCredentials, refreshToken: string): Promise<Tokens>;
  identify(accessToken: string): Promise<Identity>;
  messagesSince(accessToken: string, since: Date): Promise<RawMessage[]>;
  meetingsBetween(
    accessToken: string,
    since: Date,
    until: Date,
  ): Promise<RawMeeting[]>;
  /** Where to read the thing itself, which is never copied here. */
  open(entry: { externalId: string; threadId: string | null }): string;
}

/**
 * The provider has stopped answering for this connection and a person has to
 * do something about it.
 *
 * Separated from an ordinary failure because the remedy is different: a
 * revoked consent or a changed password needs somebody to reconnect, and no
 * amount of retrying will fix it. The message is written to be read by the
 * owner of the mailbox, not by us.
 */
export class MailboxAuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MailboxAuthError";
  }
}

/** Every call out, with the one distinction that matters made once. */
async function ask(
  url: string,
  init: RequestInit,
  provider: string,
): Promise<unknown> {
  const res = await fetch(url, {
    ...init,
    signal: AbortSignal.timeout(20_000),
  });
  const text = await res.text();
  if (res.status === 401 || res.status === 403) {
    throw new MailboxAuthError(
      `${provider} has stopped accepting our access to this mailbox. Reconnect it to start syncing again.`,
    );
  }
  if (!res.ok) {
    /*
     * An OAuth server says a refresh token is dead with a 400 and
     * `invalid_grant`, not a 401 — which is exactly the case this feature must
     * never treat as a passing outage.
     */
    if (res.status === 400 && text.includes("invalid_grant")) {
      throw new MailboxAuthError(
        `${provider} has revoked our access to this mailbox — the password may have changed, or an administrator withdrew consent. Reconnect it to start syncing again.`,
      );
    }
    throw new Error(
      `${provider} answered ${res.status}: ${text.slice(0, 300)}`,
    );
  }
  return text ? JSON.parse(text) : {};
}

/** The address out of "Dave Nunn <dave@example.com>", lowercased. */
export function addressOf(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const angled = value.match(/<([^>]+)>/);
  const raw = (angled?.[1] ?? value).trim().toLowerCase();
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(raw) ? raw : null;
}

/** Every address in a header that may hold several. */
export function addressesOf(value: unknown): string[] {
  if (typeof value !== "string") return [];
  return value
    .split(",")
    .map((part) => addressOf(part))
    .filter((a): a is string => a !== null);
}

const form = (values: Record<string, string>): RequestInit => ({
  method: "POST",
  headers: { "content-type": "application/x-www-form-urlencoded" },
  body: new URLSearchParams(values),
});

function tokensFrom(payload: unknown): Tokens {
  const body = payload as {
    access_token?: string;
    refresh_token?: string;
    expires_in?: number;
  };
  if (!body.access_token) throw new Error("the provider returned no token");
  return {
    accessToken: body.access_token,
    refreshToken: body.refresh_token ?? null,
    // A minute short, so a token that expires mid-sync is refreshed before it
    // is used rather than half way through.
    expiresAt: new Date(Date.now() + ((body.expires_in ?? 3600) - 60) * 1000),
  };
}

// --- Microsoft 365 -----------------------------------------------------

const GRAPH = "https://graph.microsoft.com";
const MS_LOGIN = "https://login.microsoftonline.com";

/**
 * `Mail.Read` and `Calendars.Read`, and nothing that writes.
 *
 * This feature reads. It does not send, it does not book, it does not file
 * anything into somebody's folders — so it asks for no permission that could,
 * and an administrator reviewing the consent screen can see that in one line.
 */
const MS_SCOPES =
  "offline_access openid email User.Read Mail.Read Calendars.Read";

export const microsoft: MailProvider = {
  id: "microsoft",
  label: "Microsoft 365",

  authorizeUrl(app, redirectUri, state) {
    const query = new URLSearchParams({
      client_id: app.clientId,
      response_type: "code",
      redirect_uri: redirectUri,
      response_mode: "query",
      scope: MS_SCOPES,
      state,
    });
    return `${at(MS_LOGIN, `/${app.tenant ?? "common"}/oauth2/v2.0/authorize`)}?${query}`;
  },

  async exchange(app, code, redirectUri) {
    return tokensFrom(
      await ask(
        at(MS_LOGIN, `/${app.tenant ?? "common"}/oauth2/v2.0/token`),
        form({
          client_id: app.clientId,
          client_secret: app.clientSecret,
          code,
          redirect_uri: redirectUri,
          grant_type: "authorization_code",
          scope: MS_SCOPES,
        }),
        "Microsoft 365",
      ),
    );
  },

  async refresh(app, refreshToken) {
    return tokensFrom(
      await ask(
        at(MS_LOGIN, `/${app.tenant ?? "common"}/oauth2/v2.0/token`),
        form({
          client_id: app.clientId,
          client_secret: app.clientSecret,
          refresh_token: refreshToken,
          grant_type: "refresh_token",
          scope: MS_SCOPES,
        }),
        "Microsoft 365",
      ),
    );
  },

  async identify(accessToken) {
    const me = (await ask(
      at(GRAPH, "/v1.0/me?$select=mail,userPrincipalName,displayName"),
      { headers: { authorization: `Bearer ${accessToken}` } },
      "Microsoft 365",
    )) as { mail?: string; userPrincipalName?: string; displayName?: string };
    const address = addressOf(me.mail ?? me.userPrincipalName);
    if (!address)
      throw new Error("Microsoft 365 named no address for this account");
    return { address, label: me.displayName ?? null };
  },

  async messagesSince(accessToken, since) {
    /*
     * Headers only. `$select` is what keeps a body out of the response in the
     * first place — the storage decision is enforced at the wire, not by
     * remembering not to write a column.
     */
    const query = new URLSearchParams({
      $select: "id,conversationId,subject,receivedDateTime,from,toRecipients",
      $filter: `receivedDateTime ge ${since.toISOString()}`,
      $top: "100",
      $orderby: "receivedDateTime desc",
    });
    const page = (await ask(
      at(GRAPH, `/v1.0/me/messages?${query}`),
      { headers: { authorization: `Bearer ${accessToken}` } },
      "Microsoft 365",
    )) as {
      value?: {
        id?: string;
        conversationId?: string;
        subject?: string;
        receivedDateTime?: string;
        from?: { emailAddress?: { address?: string } };
        toRecipients?: { emailAddress?: { address?: string } }[];
      }[];
    };

    return (page.value ?? []).flatMap((m) => {
      if (!m.id || !m.receivedDateTime) return [];
      return [
        {
          externalId: m.id,
          threadId: m.conversationId ?? null,
          from: addressOf(m.from?.emailAddress?.address),
          to: (m.toRecipients ?? []).flatMap(
            (r) => addressOf(r.emailAddress?.address) ?? [],
          ),
          subject: (m.subject ?? "").slice(0, 300),
          occurredAt: new Date(m.receivedDateTime),
        },
      ];
    });
  },

  async meetingsBetween(accessToken, since, until) {
    const query = new URLSearchParams({
      startDateTime: since.toISOString(),
      endDateTime: until.toISOString(),
      $select: "id,subject,start,end,attendees,organizer",
      $top: "100",
    });
    const page = (await ask(
      at(GRAPH, `/v1.0/me/calendarView?${query}`),
      { headers: { authorization: `Bearer ${accessToken}` } },
      "Microsoft 365",
    )) as {
      value?: {
        id?: string;
        subject?: string;
        start?: { dateTime?: string };
        end?: { dateTime?: string };
        organizer?: { emailAddress?: { address?: string } };
        attendees?: { emailAddress?: { address?: string } }[];
      }[];
    };

    return (page.value ?? []).flatMap((e) => {
      if (!e.id || !e.start?.dateTime) return [];
      return [
        {
          externalId: e.id,
          title: (e.subject ?? "").slice(0, 300),
          startsAt: new Date(e.start.dateTime),
          endsAt: e.end?.dateTime ? new Date(e.end.dateTime) : null,
          // `flatMap` for the organiser too, never a spread. Spreading a
          // string spreads its characters, so the one address on a meeting
          // the customer called came out as "m", "a", "r", … and matched
          // nobody — a whole half of the calendar discarded in silence.
          addresses: [
            e.organizer?.emailAddress?.address,
            ...(e.attendees ?? []).map((a) => a.emailAddress?.address),
          ].flatMap((a) => addressOf(a) ?? []),
        },
      ];
    });
  },

  open(entry) {
    return `https://outlook.office.com/mail/deeplink/read/${encodeURIComponent(entry.externalId)}`;
  },
};

// --- Google Workspace --------------------------------------------------

const GMAIL = "https://gmail.googleapis.com";
const GCAL = "https://www.googleapis.com";
const GOOGLE_AUTH = "https://accounts.google.com";
const GOOGLE_TOKEN = "https://oauth2.googleapis.com";

/**
 * `gmail.metadata`, which is the strongest thing on this page.
 *
 * Google has a scope that returns headers and *cannot* return a body — not
 * "we choose not to ask for it", but an access token that would be refused if
 * it tried. The decision not to store anybody's correspondence is enforced by
 * the provider, and an administrator can read that off the consent screen
 * without taking our word for anything.
 */
const GOOGLE_SCOPES = [
  "https://www.googleapis.com/auth/gmail.metadata",
  "https://www.googleapis.com/auth/calendar.readonly",
  "https://www.googleapis.com/auth/userinfo.email",
].join(" ");

/** `YYYY/MM/DD`, which is the only date form Gmail's search understands. */
function gmailDay(when: Date): string {
  return `${when.getUTCFullYear()}/${when.getUTCMonth() + 1}/${when.getUTCDate()}`;
}

const headerOf = (
  headers: { name?: string; value?: string }[] | undefined,
  name: string,
): string | undefined =>
  headers?.find((h) => h.name?.toLowerCase() === name.toLowerCase())?.value;

export const google: MailProvider = {
  id: "google",
  label: "Google Workspace",

  authorizeUrl(app, redirectUri, state) {
    const query = new URLSearchParams({
      client_id: app.clientId,
      response_type: "code",
      redirect_uri: redirectUri,
      scope: GOOGLE_SCOPES,
      // Without both of these Google hands back no refresh token the second
      // time somebody connects, and the connection dies an hour later with
      // nothing anywhere explaining why.
      access_type: "offline",
      prompt: "consent",
      state,
    });
    return `${at(GOOGLE_AUTH, "/o/oauth2/v2/auth")}?${query}`;
  },

  async exchange(app, code, redirectUri) {
    return tokensFrom(
      await ask(
        at(GOOGLE_TOKEN, "/token"),
        form({
          client_id: app.clientId,
          client_secret: app.clientSecret,
          code,
          redirect_uri: redirectUri,
          grant_type: "authorization_code",
        }),
        "Google Workspace",
      ),
    );
  },

  async refresh(app, refreshToken) {
    return tokensFrom(
      await ask(
        at(GOOGLE_TOKEN, "/token"),
        form({
          client_id: app.clientId,
          client_secret: app.clientSecret,
          refresh_token: refreshToken,
          grant_type: "refresh_token",
        }),
        "Google Workspace",
      ),
    );
  },

  async identify(accessToken) {
    const me = (await ask(
      at(GMAIL, "/gmail/v1/users/me/profile"),
      { headers: { authorization: `Bearer ${accessToken}` } },
      "Google Workspace",
    )) as { emailAddress?: string };
    const address = addressOf(me.emailAddress);
    if (!address) throw new Error("Google named no address for this account");
    return { address, label: null };
  },

  async messagesSince(accessToken, since) {
    const auth = { headers: { authorization: `Bearer ${accessToken}` } };
    const list = (await ask(
      at(
        GMAIL,
        `/gmail/v1/users/me/messages?${new URLSearchParams({
          q: `after:${gmailDay(since)}`,
          maxResults: "100",
        })}`,
      ),
      auth,
      "Google Workspace",
    )) as { messages?: { id?: string }[] };

    const out: RawMessage[] = [];
    for (const stub of list.messages ?? []) {
      if (!stub.id) continue;
      /*
       * `format=metadata` with the headers named. Gmail will not return a body
       * under this scope in any case; saying so on the request as well means
       * the intent is legible in a packet capture and in this file.
       */
      const full = (await ask(
        at(
          GMAIL,
          `/gmail/v1/users/me/messages/${encodeURIComponent(stub.id)}?${new URLSearchParams(
            { format: "metadata" },
          )}&metadataHeaders=From&metadataHeaders=To&metadataHeaders=Subject&metadataHeaders=Date`,
        ),
        auth,
        "Google Workspace",
      )) as {
        id?: string;
        threadId?: string;
        internalDate?: string;
        payload?: { headers?: { name?: string; value?: string }[] };
      };

      const headers = full.payload?.headers;
      out.push({
        externalId: full.id ?? stub.id,
        threadId: full.threadId ?? null,
        from: addressOf(headerOf(headers, "From")),
        to: addressesOf(headerOf(headers, "To")),
        subject: (headerOf(headers, "Subject") ?? "").slice(0, 300),
        occurredAt: full.internalDate
          ? new Date(Number(full.internalDate))
          : new Date(headerOf(headers, "Date") ?? Date.now()),
      });
    }
    return out;
  },

  async meetingsBetween(accessToken, since, until) {
    const query = new URLSearchParams({
      timeMin: since.toISOString(),
      timeMax: until.toISOString(),
      singleEvents: "true",
      maxResults: "100",
    });
    const page = (await ask(
      at(GCAL, `/calendar/v3/calendars/primary/events?${query}`),
      { headers: { authorization: `Bearer ${accessToken}` } },
      "Google Workspace",
    )) as {
      items?: {
        id?: string;
        summary?: string;
        start?: { dateTime?: string; date?: string };
        end?: { dateTime?: string; date?: string };
        organizer?: { email?: string };
        attendees?: { email?: string }[];
      }[];
    };

    return (page.items ?? []).flatMap((e) => {
      const starts = e.start?.dateTime ?? e.start?.date;
      if (!e.id || !starts) return [];
      const ends = e.end?.dateTime ?? e.end?.date;
      return [
        {
          externalId: e.id,
          title: (e.summary ?? "").slice(0, 300),
          startsAt: new Date(starts),
          endsAt: ends ? new Date(ends) : null,
          // As above: the organiser goes through the same `flatMap`, because
          // spreading the string it returns spreads its letters.
          addresses: [
            e.organizer?.email,
            ...(e.attendees ?? []).map((a) => a.email),
          ].flatMap((a) => addressOf(a) ?? []),
        },
      ];
    });
  },

  open(entry) {
    return `https://mail.google.com/mail/u/0/#all/${encodeURIComponent(entry.threadId ?? entry.externalId)}`;
  },
};

export const PROVIDERS: Record<string, MailProvider> = {
  microsoft,
  google,
};

export function providerFor(id: string): MailProvider | null {
  return (Object.hasOwn(PROVIDERS, id) ? PROVIDERS[id] : undefined) ?? null;
}
