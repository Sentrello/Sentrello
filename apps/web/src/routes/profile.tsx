import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { api } from "../lib/api";
import { authClient, useSession } from "../lib/auth";
import { QrCode } from "../lib/qr";
import { useTheme } from "../lib/theme";
import {
  Button,
  Card,
  ErrorNote,
  Field,
  formatDate,
  Input,
  Loading,
  muted,
  Page,
  SectionHeading,
  Select,
  Toolbar,
  Warning,
} from "../lib/ui";

/**
 * Your own account, as opposed to the business's settings.
 *
 * Two screens rather than one section of Settings, because the questions are
 * different: Settings is what the business is called and how it invoices, this
 * is how the application behaves for you and who is signed in as you. Someone
 * with no permission to change the former still has to be able to change the
 * latter.
 */

export interface Profile {
  user: { name: string; email: string };
  preferences: {
    timezone: string;
    dateFormat: "ISO" | "DMY" | "MDY";
    currency: string;
    landingPage: string;
    workingHours: { start: string; end: string; days: number[] };
  };
  sessions: {
    id: string;
    current: boolean;
    signedInAt: string;
    lastSeenAt: string;
    ipAddress: string | null;
    userAgent: string | null;
  }[];
}

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

/**
 * "Chrome on macOS" out of a user-agent string.
 *
 * Deliberately rough. The question this answers is "is that laptop me?", and a
 * browser and an operating system is enough to answer it — a full parser would
 * be a dependency, and the string is a lie often enough that precision here
 * would be false confidence.
 */
function device(userAgent: string | null): string {
  if (!userAgent) return "Unknown device";
  const browser = /Edg\//.test(userAgent)
    ? "Edge"
    : /OPR\//.test(userAgent)
      ? "Opera"
      : /Chrome\//.test(userAgent)
        ? "Chrome"
        : /Safari\//.test(userAgent)
          ? "Safari"
          : /Firefox\//.test(userAgent)
            ? "Firefox"
            : "Browser";
  const os = /iPhone|iPad/.test(userAgent)
    ? "iOS"
    : /Android/.test(userAgent)
      ? "Android"
      : /Mac OS X/.test(userAgent)
        ? "macOS"
        : /Windows/.test(userAgent)
          ? "Windows"
          : /Linux/.test(userAgent)
            ? "Linux"
            : "";
  return os ? `${browser} on ${os}` : browser;
}

export function ProfileScreen() {
  const qc = useQueryClient();
  const { data, isLoading, error } = useQuery({
    queryKey: ["profile"],
    queryFn: () => api<Profile>("/api/profile"),
  });

  if (isLoading) return <Loading />;
  if (error) return <ErrorNote error={error} />;
  if (!data) return null;

  return (
    <Page width="prose">
      <Details profile={data} onSaved={() => qc.invalidateQueries()} />
      <ChangeEmail email={data.user.email} />
      <Password />
      <TwoFactor />
      <Sessions
        sessions={data.sessions}
        onRevoked={() => qc.invalidateQueries({ queryKey: ["profile"] })}
      />
    </Page>
  );
}

function Details({
  profile,
  onSaved,
}: {
  profile: Profile;
  onSaved: () => void;
}) {
  const [name, setName] = useState(profile.user.name);
  const [prefs, setPrefs] = useState(profile.preferences);
  const [theme, setTheme] = useTheme();

  const save = useMutation({
    mutationFn: () =>
      api<{ preferences: Profile["preferences"] }>("/api/profile", {
        method: "PATCH",
        body: JSON.stringify({ name, preferences: prefs }),
      }),
    // Everything, not just the profile: dates and money on every open screen
    // are formatted from these, and a currency that changes on the next reload
    // rather than on save looks like the save did not work.
    onSuccess: () => onSaved(),
  });

  const set = <K extends keyof Profile["preferences"]>(
    key: K,
    value: Profile["preferences"][K],
  ) => setPrefs((p) => ({ ...p, [key]: value }));

  const toggleDay = (day: number) =>
    set("workingHours", {
      ...prefs.workingHours,
      days: prefs.workingHours.days.includes(day)
        ? prefs.workingHours.days.filter((d) => d !== day)
        : [...prefs.workingHours.days, day].sort((a, b) => a - b),
    });

  return (
    <Card className="flex flex-col gap-(--gap-stack)">
      <div>
        <SectionHeading>You</SectionHeading>
        <div className="grid gap-(--gap-toolbar) sm:grid-cols-2">
          <Field label="Name">
            <Input value={name} onChange={(e) => setName(e.target.value)} />
          </Field>
          <Field label="Email" hint="Change this below.">
            <Input value={profile.user.email} readOnly />
          </Field>
        </div>
      </div>

      <div>
        <SectionHeading>How the application behaves</SectionHeading>
        {/*
          Two across, not four.

          This card is on a prose-width page, so four columns are about 140
          pixels each — and "Month first (Aug 9, 2026)" is 164. The label is
          the useful part of that option: it shows you the format rather
          than naming it, and a person picking one should be able to read
          the example.
        */}
        <div className="grid gap-(--gap-toolbar) sm:grid-cols-2">
          <Field label="Timezone" hint="Blank follows this computer.">
            <Input
              value={prefs.timezone}
              placeholder={
                Intl.DateTimeFormat().resolvedOptions().timeZone ?? "UTC"
              }
              onChange={(e) => set("timezone", e.target.value)}
            />
          </Field>
          <Field label="Date format">
            <Select
              value={prefs.dateFormat}
              onChange={(e) =>
                set(
                  "dateFormat",
                  e.target.value as Profile["preferences"]["dateFormat"],
                )
              }
            >
              <option value="MDY">Month first (Aug 9, 2026)</option>
              <option value="DMY">Day first (9 Aug 2026)</option>
              <option value="ISO">Year first (2026-08-09)</option>
            </Select>
          </Field>
          <Field
            label="Currency"
            hint="How money is shown to you. Leave it empty to read your business's own figures in the currency its books are kept in."
          >
            <Input
              value={prefs.currency}
              maxLength={3}
              placeholder="Your business's own"
              onChange={(e) => set("currency", e.target.value.toUpperCase())}
            />
          </Field>
          <Field label="Open on" hint="Which screen signing in lands on.">
            <Input
              value={prefs.landingPage}
              placeholder="dashboard"
              onChange={(e) => set("landingPage", e.target.value)}
            />
          </Field>
        </div>
      </div>

      <div>
        <SectionHeading>Working hours</SectionHeading>
        <Toolbar>
          <Field label="From">
            <Input
              type="time"
              value={prefs.workingHours.start}
              onChange={(e) =>
                set("workingHours", {
                  ...prefs.workingHours,
                  start: e.target.value,
                })
              }
            />
          </Field>
          <Field label="To">
            <Input
              type="time"
              value={prefs.workingHours.end}
              onChange={(e) =>
                set("workingHours", {
                  ...prefs.workingHours,
                  end: e.target.value,
                })
              }
            />
          </Field>
          <div className="flex flex-wrap gap-(--gap-toolbar) pb-1 text-sm">
            {DAYS.map((label, day) => (
              <label
                key={label}
                className="flex items-center gap-(--gap-tight)"
              >
                <input
                  type="checkbox"
                  checked={prefs.workingHours.days.includes(day)}
                  onChange={() => toggleDay(day)}
                />
                {label}
              </label>
            ))}
          </div>
        </Toolbar>
      </div>

      <div>
        <SectionHeading>Appearance</SectionHeading>
        <Toolbar className="text-sm">
          {(["light", "dark", "system"] as const).map((t) => (
            <Button
              key={t}
              variant={theme === t ? "primary" : "secondary"}
              onClick={() => setTheme(t)}
              aria-pressed={theme === t}
              className="capitalize"
            >
              {t}
            </Button>
          ))}
        </Toolbar>
        {/* Kept on this machine rather than on the account: it has to be
            applied before the page paints, and a value that needs a request
            first means a white flash on every load for anybody using dark. */}
        <p className="mt-(--gap-tight) text-xs" style={muted}>
          Appearance is remembered on this device.
        </p>
      </div>

      <div>
        <Button onClick={() => save.mutate()} disabled={save.isPending}>
          {save.isPending ? "Saving…" : "Save"}
        </Button>
      </div>
      {save.error ? <ErrorNote error={save.error} /> : null}
    </Card>
  );
}

/**
 * Changing the address you sign in with, kept apart from `Details` above.
 *
 * `Details`'s save is one PATCH for a handful of harmless fields; this one is
 * a security-sensitive request with its own refusals (no mail configured, a
 * rate limit) and its own two-step confirmation that happens over email, not
 * on this screen — so its own card, own state, own button.
 */
function ChangeEmail({ email }: { email: string }) {
  const [newEmail, setNewEmail] = useState("");
  const [message, setMessage] = useState<string | null>(null);

  const request = useMutation({
    mutationFn: () =>
      api<{ requested: boolean; message: string }>("/api/profile/email", {
        method: "POST",
        body: JSON.stringify({ newEmail }),
      }),
    onSuccess: (data) => {
      setMessage(data.message);
      setNewEmail("");
    },
  });

  return (
    <Card>
      <SectionHeading>Sign-in email</SectionHeading>
      <p className="text-sm" style={muted}>
        You sign in with <strong>{email}</strong>.
      </p>
      <Toolbar className="mt-(--gap-toolbar)">
        <Field label="New email">
          <Input
            type="email"
            autoComplete="email"
            value={newEmail}
            onChange={(e) => {
              setMessage(null);
              setNewEmail(e.target.value);
            }}
          />
        </Field>
        <Button
          onClick={() => request.mutate()}
          disabled={request.isPending || !newEmail}
        >
          {request.isPending ? "Sending…" : "Change email"}
        </Button>
      </Toolbar>
      {message ? (
        <p className="mt-(--gap-toolbar) text-sm" style={muted}>
          {message}
        </p>
      ) : null}
      {request.error ? <ErrorNote error={request.error} /> : null}
    </Card>
  );
}

function Password() {
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [done, setDone] = useState(false);

  const change = useMutation({
    mutationFn: () =>
      api("/api/profile/password", {
        method: "POST",
        body: JSON.stringify({ currentPassword: current, newPassword: next }),
      }),
    onSuccess: () => {
      setCurrent("");
      setNext("");
      setDone(true);
    },
  });

  return (
    <Card>
      <SectionHeading>Password</SectionHeading>
      <div className="grid gap-(--gap-toolbar) sm:grid-cols-2">
        <Field label="Current password">
          <Input
            type="password"
            autoComplete="current-password"
            value={current}
            onChange={(e) => {
              setDone(false);
              setCurrent(e.target.value);
            }}
          />
        </Field>
        <Field label="New password">
          <Input
            type="password"
            autoComplete="new-password"
            value={next}
            onChange={(e) => {
              setDone(false);
              setNext(e.target.value);
            }}
          />
        </Field>
      </div>
      <Toolbar className="mt-(--gap-toolbar)">
        <Button
          onClick={() => change.mutate()}
          disabled={change.isPending || !current || !next}
        >
          {change.isPending ? "Changing…" : "Change password"}
        </Button>
        {done ? (
          <span className="text-sm" style={muted}>
            Changed. Your other devices stay signed in.
          </span>
        ) : null}
      </Toolbar>
      {change.error ? <ErrorNote error={change.error} /> : null}
    </Card>
  );
}

function Sessions({
  sessions,
  onRevoked,
}: {
  sessions: Profile["sessions"];
  onRevoked: () => void;
}) {
  const revoke = useMutation({
    mutationFn: (id: string) =>
      api(`/api/profile/sessions/${id}`, { method: "DELETE" }),
    onSuccess: onRevoked,
  });

  return (
    <Card>
      <SectionHeading>Where you are signed in</SectionHeading>
      <ul className="flex flex-col gap-(--gap-toolbar)">
        {sessions.map((s) => (
          <li
            key={s.id}
            className="flex flex-wrap items-baseline justify-between gap-(--gap-toolbar) border-t pt-(--gap-toolbar) text-sm border-line"
          >
            <div>
              <div>
                {device(s.userAgent)}
                {s.current ? (
                  <span className="ml-2 text-xs" style={muted}>
                    this device
                  </span>
                ) : null}
              </div>
              <div className="text-xs" style={muted}>
                {s.ipAddress ? `${s.ipAddress} · ` : ""}last used{" "}
                {formatDate(s.lastSeenAt)}
              </div>
            </div>
            {s.current ? null : (
              // Nothing asked first: this costs that device a sign-in, and
              // never the account or anything in it.
              <button
                type="button"
                className="text-xs link-danger"
                onClick={() => revoke.mutate(s.id)}
              >
                Sign this one out
              </button>
            )}
          </li>
        ))}
      </ul>
      {revoke.error ? <ErrorNote error={revoke.error} /> : null}
    </Card>
  );
}

/**
 * Two-factor authentication.
 *
 * Turning it on hands back a secret and ten backup codes, and nothing is
 * actually enabled until a code from the app has been checked. That order
 * matters: enabling first and verifying later is how somebody scans a code
 * into an app they then delete and loses their own books.
 *
 * The code is shown as a QR to scan and as a secret to type. Both, because a
 * phone camera is how nearly everybody does this, and somebody setting up an
 * authenticator on the same machine they are reading this on has no camera to
 * point at their own screen.
 */
/**
 * `onEnabled` lets a screen that exists only to get this done move on once it
 * is: the shell a required factor shut out needs a fresh start to open.
 */
export function TwoFactor({ onEnabled }: { onEnabled?: () => void } = {}) {
  const session = useSession();
  const enabled = Boolean(
    (session.data?.user as { twoFactorEnabled?: boolean } | undefined)
      ?.twoFactorEnabled,
  );

  const security = useQuery({
    queryKey: ["me-security"],
    queryFn: () =>
      api<{
        roles: string[];
        twoFactorEnabled: boolean;
        twoFactorRequired: boolean;
        minPasswordLength: number;
      }>("/api/users/me/security"),
  });

  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  const [secret, setSecret] = useState<string | null>(null);
  const [uri, setUri] = useState<string | null>(null);
  const [backupCodes, setBackupCodes] = useState<string[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function start() {
    setBusy(true);
    setError(null);
    const { data, error } = await authClient.twoFactor.enable({ password });
    setBusy(false);
    setPassword("");
    // Only an authenticator-app answer carries the URI and backup codes; an
    // "otp" one (a code by email) has nothing for this screen to show.
    if (error || data?.method !== "totp") {
      setError(error?.message ?? "That did not work");
      return;
    }
    // The URI is what the QR encodes; the secret inside it is what somebody
    // types when they are setting the app up on this very machine.
    setUri(data.totpURI);
    setSecret(new URL(data.totpURI).searchParams.get("secret"));
    setBackupCodes(data.backupCodes);
  }

  async function confirm() {
    setBusy(true);
    setError(null);
    const { error } = await authClient.twoFactor.verifyTotp({
      code: code.trim(),
    });
    setBusy(false);
    setCode("");
    if (error) {
      setError(error.message ?? "That code was not accepted");
      return;
    }
    setSecret(null);
    setUri(null);
    session.refetch?.();
    onEnabled?.();
  }

  async function turnOff() {
    setBusy(true);
    setError(null);
    const { error } = await authClient.twoFactor.disable({ password });
    setBusy(false);
    setPassword("");
    if (error) {
      setError(error.message ?? "That did not work");
      return;
    }
    setBackupCodes(null);
    session.refetch?.();
  }

  return (
    <Card>
      <SectionHeading>Two-factor authentication</SectionHeading>

      {/*
        Whether this person has to have it, and has not got it.

        The route saying so existed since the module was written with nothing
        calling it, and the whole point of it — in its own words — is that
        somebody whose role requires a second factor is told plainly and sent
        to set one up, rather than refused at some later moment with an error
        about permissions.

        The refusal itself only started on 2026-09-28. Until then the setting
        saved, this line appeared, and nothing anywhere enforced it: the
        business believed it was covered and the person believed they were
        blocked. The wording now says what actually happens, which is that
        this page answers and nothing else does.
      */}
      {security.data?.twoFactorRequired && !enabled ? (
        <p
          className="mb-(--gap-toolbar) text-sm font-medium"
          style={{ color: "var(--text-warning)" }}
        >
          Your role requires this. Until you set it up, this page is the only
          one that will answer you.
        </p>
      ) : null}

      {enabled ? (
        <>
          <p className="text-sm" style={muted}>
            On. Signing in asks for a code from your authenticator app.
          </p>
          {/*
            Not offered when the business requires it. Turning it off worked,
            and then every screen answered 403 until it was set up again.
          */}
          {/*
            And not offered before the answer either. "On." comes from the
            session at once and the requirement from a request after it, so
            for that moment the button was drawn for somebody whose role
            requires the factor.
          */}
          {!security.data ? null : security.data.twoFactorRequired ? (
            <p className="text-sm" style={muted}>
              Your role requires it, so it stays on.
            </p>
          ) : (
            <Toolbar className="mt-(--gap-toolbar)">
              <Field label="Your password">
                <Input
                  type="password"
                  autoComplete="current-password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                />
              </Field>
              <Button
                variant="danger"
                onClick={turnOff}
                disabled={busy || !password}
              >
                Turn off
              </Button>
            </Toolbar>
          )}
        </>
      ) : secret ? (
        <>
          <p className="text-sm" style={muted}>
            Scan this with your authenticator app, then enter the code it shows.
            Nothing changes until that code is accepted.
          </p>
          <div className="mt-(--gap-toolbar) flex flex-wrap items-start gap-(--gap-stack)">
            {uri ? (
              // White on purpose, in both themes: a QR code is read by a
              // camera looking for dark modules on a light ground with a quiet
              // zone around them, so this is a specification rather than a
              // colour choice a token should be making.
              <div className="rounded p-2" style={{ background: "#ffffff" }}>
                <QrCode
                  value={uri}
                  label="Scan this with your authenticator app"
                />
              </div>
            ) : null}
            <div>
              <p className="text-xs" style={muted}>
                Or type this in — for setting up an app on this same machine,
                where there is no camera to point at the screen.
              </p>
              <p className="money mt-(--gap-tight) text-lg tracking-widest">
                {secret}
              </p>
            </div>
          </div>
          <Toolbar className="mt-(--gap-toolbar)">
            <Field label="Code from the app">
              <Input
                inputMode="numeric"
                value={code}
                onChange={(e) => setCode(e.target.value)}
              />
            </Field>
            <Button onClick={confirm} disabled={busy || !code.trim()}>
              Turn on
            </Button>
          </Toolbar>
        </>
      ) : (
        <>
          <p className="text-sm" style={muted}>
            Off. A password alone is one leaked reused password away from your
            books.
          </p>
          <Toolbar className="mt-(--gap-toolbar)">
            <Field label="Your password">
              <Input
                type="password"
                autoComplete="current-password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
              />
            </Field>
            <Button onClick={start} disabled={busy || !password}>
              Set up
            </Button>
          </Toolbar>
        </>
      )}

      {backupCodes ? (
        <div className="mt-(--gap-toolbar)">
          <SectionHeading level={3}>Backup codes</SectionHeading>
          <p className="text-xs" style={muted}>
            Shown once. Keep them somewhere that is not the phone with the app
            on it — they are the way back in when that phone is gone.
          </p>
          <ul className="money mt-(--gap-tight) grid grid-cols-2 gap-x-4 text-sm sm:grid-cols-5">
            {backupCodes.map((c) => (
              <li key={c}>{c}</li>
            ))}
          </ul>
        </div>
      ) : null}

      {error ? <Warning className="mt-(--gap-toolbar)">{error}</Warning> : null}
    </Card>
  );
}
