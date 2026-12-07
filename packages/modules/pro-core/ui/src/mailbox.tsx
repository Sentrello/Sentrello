import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { api, openedRecord, registerScreen, ui } from "./runtime";

const {
  Button,
  Card,
  ConfirmButton,
  Empty,
  ErrorNote,
  Field,
  Input,
  Loading,
  Page,
  PageSubtitle,
  Row,
  SecretInput,
  SectionHeading,
  Select,
  StatusBadge,
  Table,
  Tabs,
  Toolbar,
  Warning,
  formatDate,
  muted,
} = ui;

/**
 * Mailbox and calendar: the screen where a person connects their own work
 * mail, decides what colleagues may read of it, and sees what a customer has
 * actually been saying.
 *
 * Three things this screen has to make impossible to get wrong, because each
 * of them is somebody's private correspondence:
 *
 * - **which mailbox** is about to be read — named, from the provider, before
 *   anything is switched on;
 * - **who can read what** — stated on the connection and again on every line
 *   somebody else's mailbox produced;
 * - **that it has stopped** — a broken connection is the loudest thing here,
 *   because a CRM quietly not syncing looks exactly like one with nothing to
 *   sync.
 */

interface Connection {
  id: string;
  provider: string;
  address: string | null;
  label: string | null;
  visibility: string;
  enabled: boolean;
  status: string;
  lastError: string | null;
  lastErrorAt: string | null;
  lastSyncedAt: string | null;
}

interface MailApp {
  id: string;
  provider: string;
  mode: string;
  clientId: string | null;
  tenant: string | null;
  secretHint: string | null;
  enabled: boolean;
}

interface Entry {
  id: string;
  kind: string;
  at: string;
  endsAt: string | null;
  direction: string | null;
  address: string | null;
  subject: string | null;
  withheld: boolean;
  mine: boolean;
  by: string | null;
  openUrl: string | null;
}

const PROVIDERS = [
  { id: "microsoft", label: "Microsoft 365" },
  { id: "google", label: "Google Workspace" },
];

const nameOf = (id: string) => PROVIDERS.find((p) => p.id === id)?.label ?? id;

/** One person's own mailboxes. Nobody else's appear here, by design. */
/**
 * Connecting, changing or removing a mailbox stores a mail credential, and so
 * does saving an application: the server gates both on settings as well.
 * Test and sync only use what is stored.
 */
const CONNECT = { crm: ["update"], settings: ["update"] };
const MANAGE_APPS = { crm: ["manage"], settings: ["update"] };

function Connections() {
  const client = useQueryClient();
  const [said, setSaid] = useState<string | null>(null);

  const mine = useQuery({
    queryKey: ["mailbox-connections"],
    queryFn: () =>
      api<{ connections: Connection[]; available: string[] }>(
        "/api/mailbox/connections",
      ),
  });

  const refresh = () => {
    void client.invalidateQueries({ queryKey: ["mailbox-connections"] });
  };

  const connect = useMutation({
    mutationFn: (provider: string) =>
      api<{ authorizeUrl: string }>(`/api/mailbox/connect/${provider}`, {
        method: "POST",
        body: JSON.stringify({}),
      }),
    onSuccess: (result) => {
      // Off to the provider's own consent screen, which is the only place a
      // password is ever typed. We never see one.
      globalThis.location?.assign(result.authorizeUrl);
    },
  });

  const check = useMutation({
    mutationFn: (id: string) =>
      api<{
        ok: boolean;
        address: string | null;
        stored: number;
        skipped: number;
        error?: string;
      }>(`/api/mailbox/connections/${id}/test`, {
        method: "POST",
        body: JSON.stringify({}),
      }),
    onSuccess: (result) => {
      setSaid(
        result.ok
          ? `${result.address}: ${result.stored} message${result.stored === 1 ? "" : "s"} and meetings match a customer, ${result.skipped} matched nobody and would not be stored.`
          : (result.error ?? "that connection could not be read"),
      );
      refresh();
    },
  });

  const change = useMutation({
    mutationFn: (input: {
      id: string;
      enabled?: boolean;
      visibility?: string;
    }) =>
      api(`/api/mailbox/connections/${input.id}`, {
        method: "PATCH",
        body: JSON.stringify({
          enabled: input.enabled,
          visibility: input.visibility,
        }),
      }),
    onSuccess: refresh,
  });

  const syncNow = useMutation({
    mutationFn: (id: string) =>
      api<{ stored: number; skipped: number }>(
        `/api/mailbox/connections/${id}/sync`,
        { method: "POST", body: JSON.stringify({}) },
      ),
    onSuccess: (result) => {
      setSaid(`${result.stored} filed, ${result.skipped} matched nobody.`);
      refresh();
    },
  });

  const disconnect = useMutation({
    mutationFn: (id: string) =>
      api(`/api/mailbox/connections/${id}`, { method: "DELETE" }),
    onSuccess: refresh,
  });

  if (mine.isLoading) return <Loading />;
  if (mine.error) return <ErrorNote error={mine.error} />;

  const connections = mine.data?.connections ?? [];
  const available = mine.data?.available ?? [];

  return (
    <Card className="flex flex-col gap-(--gap-stack)">
      <SectionHeading hint="Your mail and calendar, read into the records of the people you write to. Only you can connect or disconnect your own.">
        Your mailboxes
      </SectionHeading>

      {said ? <p style={muted}>{said}</p> : null}

      {/*
        What the buttons below say when they fail, said here.

        This is the screen where silence is worst. Test it, Start syncing,
        Sync now and Disconnect all act on somebody's private correspondence,
        and every one of them looks identical whether it worked or not — the
        button stops being busy and the row is unchanged. Somebody who cannot
        tell will press it again, and the one who pressed Disconnect will walk
        away believing their mail is no longer being read.

        One place rather than one per row: these mutations are shared across
        the rows, and it is where testing and syncing already report what
        happened.
      */}
      {check.error || change.error || syncNow.error || disconnect.error ? (
        <ErrorNote
          error={
            check.error ?? change.error ?? syncNow.error ?? disconnect.error
          }
        />
      ) : null}

      {connections.length === 0 ? (
        <Empty title="No mailbox is connected yet">
          Connect one and the people you email stop being a list of names.
          Nothing is read until you have seen which address it is and switched
          it on.
        </Empty>
      ) : null}

      {connections.map((row) => (
        <div key={row.id} className="flex flex-col gap-(--gap-toolbar)">
          <SectionHeading
            level={3}
            trailing={
              <div className="flex items-center gap-(--gap-tight)">
                <StatusBadge status={row.status} />
                <StatusBadge status={row.enabled ? "syncing" : "off"} />
              </div>
            }
          >
            {row.address ?? nameOf(row.provider)}
          </SectionHeading>

          {row.status === "broken" && row.lastError ? (
            /*
             * The loudest thing on the screen, and the reason this feature is
             * safe to leave running. A mailbox that has stopped syncing says
             * so, in words, next to the button that fixes it.
             *
             * In the provider's own words, which is why this is a paragraph
             * and not an `ErrorNote`: that component reads its sentence off an
             * error object's `serverMessage`, and a hand-made `Error` carries
             * none. Microsoft explaining that consent was withdrawn came out
             * as "Something went wrong. Try again."
             */
            <Warning>{row.lastError}</Warning>
          ) : null}

          <p style={muted}>
            {row.lastSyncedAt
              ? `Last read ${formatDate(row.lastSyncedAt)}.`
              : "Not read yet."}{" "}
            {nameOf(row.provider)}
          </p>

          <Field
            label="What colleagues can see"
            hint="Everyone who can read the CRM sees that you exchanged mail with a customer and when. Subject lines are yours to share or keep."
          >
            <Select
              needs={CONNECT}
              value={row.visibility}
              onChange={(e) =>
                change.mutate({
                  id: row.id,
                  visibility: e.currentTarget.value,
                })
              }
            >
              <option value="metadata">
                That we spoke, and when — not the subject
              </option>
              <option value="subject">That we spoke, and the subject</option>
            </Select>
          </Field>

          <Toolbar>
            <Button
              variant="secondary"
              needs={{ crm: ["update"] }}
              disabled={check.isPending}
              onClick={() => check.mutate(row.id)}
            >
              Test it
            </Button>
            <Button
              needs={CONNECT}
              disabled={change.isPending || !row.address}
              onClick={() =>
                change.mutate({ id: row.id, enabled: !row.enabled })
              }
            >
              {row.enabled ? "Stop syncing" : "Start syncing"}
            </Button>
            <Button
              variant="secondary"
              needs={{ crm: ["update"] }}
              disabled={!row.enabled || syncNow.isPending}
              onClick={() => syncNow.mutate(row.id)}
            >
              Sync now
            </Button>
            <ConfirmButton
              variant="danger"
              needs={CONNECT}
              title="Disconnect this mailbox?"
              message="Everything it put on your customers' records is removed as well. Nothing of your mail is kept."
              confirmLabel="Disconnect"
              danger
              onConfirm={() => disconnect.mutate(row.id)}
            >
              Disconnect
            </ConfirmButton>
          </Toolbar>
        </div>
      ))}

      <Toolbar>
        {available.map((provider) => (
          <Button
            key={provider}
            variant="secondary"
            needs={CONNECT}
            disabled={connect.isPending}
            onClick={() => connect.mutate(provider)}
          >
            Connect {nameOf(provider)}
          </Button>
        ))}
        {available.length === 0 ? (
          <p style={muted}>
            Nobody has registered a Microsoft 365 or Google Workspace
            application for this business yet — see Set-up.
          </p>
        ) : null}
      </Toolbar>
      {/*
        This one never gets as far as the provider. Connecting ends in a jump
        to Microsoft's or Google's consent screen, so a failure is a page that
        stubbornly does not leave — and the reason is almost always something
        an administrator can fix in Set-up.
      */}
      {connect.error ? <ErrorNote error={connect.error} /> : null}
    </Card>
  );
}

/**
 * The application itself, registered once for the business.
 *
 * Client id and secret pasted in, a sandbox tenant first if there is one, then
 * the flip to live — the same shape as connecting a card processor, and for
 * the same reason: nobody edits a file on a server to connect an integration.
 */
function Applications() {
  const client = useQueryClient();
  const apps = useQuery({
    queryKey: ["mailbox-apps"],
    queryFn: () =>
      api<{
        apps: MailApp[];
        canStoreSecrets: boolean;
        redirectUris: Record<string, string>;
      }>("/api/mailbox/apps"),
  });

  const [draft, setDraft] = useState<Record<string, string>>({});
  const set = (key: string, value: string) =>
    setDraft((was) => ({ ...was, [key]: value }));

  const save = useMutation({
    mutationFn: (input: {
      provider: string;
      mode: string;
      clientId: string;
      clientSecret: string;
      tenant: string;
      enabled: boolean;
    }) =>
      api(`/api/mailbox/apps/${input.provider}/${input.mode}`, {
        method: "PUT",
        body: JSON.stringify({
          clientId: input.clientId,
          clientSecret: input.clientSecret,
          tenant: input.tenant,
          enabled: input.enabled,
        }),
      }),
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: ["mailbox-apps"] });
      void client.invalidateQueries({ queryKey: ["mailbox-connections"] });
    },
  });

  if (apps.isLoading) return <Loading />;
  if (apps.error) {
    return (
      <Empty title="Only somebody who manages the CRM can register a mailbox application">
        You can still connect your own mailbox once one is registered.
      </Empty>
    );
  }

  const rows = apps.data?.apps ?? [];

  return (
    <Card className="flex flex-col gap-(--gap-stack)">
      <SectionHeading hint="Registered once for the business. Each person then connects their own mailbox against it.">
        Set-up
      </SectionHeading>

      {/* Same reason as the broken-mailbox line above: the sentence has to be
          the sentence, not what `ErrorNote` makes of an `Error` it cannot read
          a `serverMessage` off. Somebody about to paste a client secret needs
          to know it has nowhere to go. */}
      {apps.data?.canStoreSecrets === false ? (
        <Warning>
          This instance has no secret configured, so credentials cannot be
          stored.
        </Warning>
      ) : null}

      {PROVIDERS.map((provider) => (
        <div key={provider.id} className="flex flex-col gap-(--gap-toolbar)">
          <SectionHeading level={3}>{provider.label}</SectionHeading>
          <p style={muted}>
            Redirect address to register with {provider.label}:{" "}
            {apps.data?.redirectUris?.[provider.id] ?? ""}
          </p>

          {["test", "live"].map((mode) => {
            const row = rows.find(
              (a) => a.provider === provider.id && a.mode === mode,
            );
            const key = `${provider.id}:${mode}`;
            return (
              <div
                key={key}
                className="grid gap-(--gap-toolbar) sm:grid-cols-2"
              >
                <Field
                  label={`${mode === "test" ? "Sandbox" : "Live"} client id`}
                >
                  <Input
                    value={draft[`${key}:id`] ?? row?.clientId ?? ""}
                    onChange={(e) => set(`${key}:id`, e.currentTarget.value)}
                  />
                </Field>
                <Field
                  label="Client secret"
                  hint={
                    row?.secretHint
                      ? `Stored, ending ${row.secretHint}. Leave blank to keep it.`
                      : undefined
                  }
                >
                  <SecretInput
                    value={draft[`${key}:secret`] ?? ""}
                    onChange={(e) =>
                      set(`${key}:secret`, e.currentTarget.value)
                    }
                  />
                </Field>
                {provider.id === "microsoft" ? (
                  <Field
                    label="Directory"
                    hint="Your tenant id, or `common` for any work account."
                  >
                    <Input
                      value={draft[`${key}:tenant`] ?? row?.tenant ?? ""}
                      onChange={(e) =>
                        set(`${key}:tenant`, e.currentTarget.value)
                      }
                    />
                  </Field>
                ) : null}
                <Toolbar>
                  <StatusBadge status={row?.enabled ? "in use" : "off"} />
                  <Button
                    variant="secondary"
                    disabled={save.isPending}
                    needs={MANAGE_APPS}
                    onClick={() =>
                      save.mutate({
                        provider: provider.id,
                        mode,
                        clientId: draft[`${key}:id`] ?? row?.clientId ?? "",
                        clientSecret: draft[`${key}:secret`] ?? "",
                        tenant: draft[`${key}:tenant`] ?? row?.tenant ?? "",
                        enabled: false,
                      })
                    }
                  >
                    Save
                  </Button>
                  <Button
                    disabled={save.isPending}
                    needs={MANAGE_APPS}
                    onClick={() =>
                      save.mutate({
                        provider: provider.id,
                        mode,
                        clientId: draft[`${key}:id`] ?? row?.clientId ?? "",
                        clientSecret: draft[`${key}:secret`] ?? "",
                        tenant: draft[`${key}:tenant`] ?? row?.tenant ?? "",
                        enabled: true,
                      })
                    }
                  >
                    Use this one
                  </Button>
                </Toolbar>
              </div>
            );
          })}
        </div>
      ))}
      {/*
        A refused Save left nothing on the screen and the typed secret still
        in the box, which reads as saved. The next person to connect a mailbox
        then gets a consent screen that fails against credentials the business
        believes it registered.
      */}
      {save.error ? <ErrorNote error={save.error} /> : null}
    </Card>
  );
}

/** What has gone on with these people — the mail and the meetings. */
function Conversations() {
  const [contactId, setContactId] = useState<string>(openedRecord() ?? "");

  const recent = useQuery({
    queryKey: ["mailbox-recent"],
    queryFn: () =>
      api<{ contacts: { id: string; name: string; at: string }[] }>(
        "/api/mailbox/recent",
      ),
  });

  const conversation = useQuery({
    queryKey: ["mailbox-contact", contactId],
    queryFn: () =>
      api<{ entries: Entry[] }>(`/api/mailbox/contacts/${contactId}`),
    enabled: Boolean(contactId),
  });

  if (recent.isLoading) return <Loading />;
  if (recent.error) return <ErrorNote error={recent.error} />;

  const contacts = recent.data?.contacts ?? [];
  if (contacts.length === 0) {
    return (
      <Empty title="Nothing has come in yet">
        Connect a mailbox and the mail you have already exchanged with your
        customers appears against their records, without anybody copying
        anything.
      </Empty>
    );
  }

  return (
    <Card className="flex flex-col gap-(--gap-stack)">
      <SectionHeading hint="Only the people already in your CRM. Mail that matches nobody is never stored.">
        Conversations
      </SectionHeading>

      <Field label="Who">
        <Select
          value={contactId}
          onChange={(e) => setContactId(e.currentTarget.value)}
        >
          <option value="">Choose a customer…</option>
          {/* Opened from a record further back than the recent people: the
              conversation below is theirs, and the box says so rather than
              reading "Choose a customer…" over it. */}
          {contactId && !contacts.some((person) => person.id === contactId) ? (
            <option value={contactId}>This customer</option>
          ) : null}
          {contacts.map((person) => (
            <option key={person.id} value={person.id}>
              {person.name}
            </option>
          ))}
        </Select>
      </Field>

      {conversation.isLoading && contactId ? <Loading /> : null}
      {conversation.data ? (
        <Table headers={["When", "What", "Whose"]}>
          {conversation.data.entries.map((entry) => (
            <Row key={entry.id}>
              <td>{formatDate(entry.at)}</td>
              <td>
                {entry.kind === "meeting"
                  ? "Meeting"
                  : entry.direction === "out"
                    ? "Sent"
                    : "Received"}
                {": "}
                {entry.withheld ? (
                  <span style={muted}>subject not shared</span>
                ) : (
                  (entry.subject ?? "(no subject)")
                )}
              </td>
              <td>
                {entry.mine ? (
                  entry.openUrl ? (
                    <a href={entry.openUrl} rel="noreferrer" target="_blank">
                      Open it
                    </a>
                  ) : (
                    "You"
                  )
                ) : (
                  (entry.by ?? "A colleague")
                )}
              </td>
            </Row>
          ))}
        </Table>
      ) : null}
      {/* `contactMailbox` reads the newest 200; at that many there may be
          more, and a list that stops without a word reads as everything. */}
      {(conversation.data?.entries.length ?? 0) >= 200 ? (
        <p className="text-sm" style={muted}>
          The newest 200. Anything older is still in the mailbox it came from.
        </p>
      ) : null}
    </Card>
  );
}

function Mailbox() {
  const [tab, setTab] = useState("conversations");
  const tabs = [
    { id: "conversations", label: "Conversations" },
    { id: "mailboxes", label: "Your mailboxes" },
    { id: "setup", label: "Set-up" },
  ];

  return (
    <Page>
      <PageSubtitle>
        Mail and meetings, read onto the records of the people they were with.
        Nothing of a message is stored but who, when and the subject line — the
        message itself stays in your mailbox.
      </PageSubtitle>
      <Tabs tabs={tabs} active={tab} onChange={setTab} />
      {tab === "conversations" ? <Conversations /> : null}
      {tab === "mailboxes" ? <Connections /> : null}
      {tab === "setup" ? <Applications /> : null}
    </Page>
  );
}

registerScreen("mailbox", Mailbox);
