import { type FormEvent, useState } from "react";
import { api } from "../lib/api";
import { AuthShell } from "../lib/auth-shell";
import { ErrorNote, Warning } from "../lib/ui";

/**
 * A place that names a country, to that country's ISO code — the business's
 * own country field (Settings → Your business) takes codes like "US", "GB",
 * "CA". California and the EU are markets, not countries, so they never fill
 * it, and neither does a multiple selection.
 */
const COUNTRY_OF_PLACE: Record<string, { code: string; label: string }> = {
  us: { code: "US", label: "United States" },
  uk: { code: "GB", label: "United Kingdom" },
  ca: { code: "CA", label: "Canada" },
};

/**
 * The one business country these places name, or null when they don't name
 * one (no selection, a market like the EU or California, or more than one).
 */
export function countryFromPlaces(
  places: string[],
): { code: string; label: string } | null {
  const only = places.length === 1 ? places[0] : undefined;
  return only ? (COUNTRY_OF_PLACE[only] ?? null) : null;
}

/**
 * First run: claim the instance. Shown only while no organization exists, and
 * the endpoint behind it refuses once one does — this must never become a
 * second way in.
 */
export function Setup({
  onDone,
  tokenRequired,
  tokenMissing = false,
}: {
  onDone: () => void;
  tokenRequired: boolean;
  /**
   * The server has no setup token and is not somebody's own machine, so it
   * refuses every claim. Said before the form is filled in rather than after,
   * since nothing typed here can fix it.
   */
  tokenMissing?: boolean;
}) {
  const [name, setName] = useState("");
  const [organizationName, setOrganizationName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [setupToken, setSetupToken] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  /**
   * The account is made, and now we ask the two questions that decide what
   * compliance this business carries.
   *
   * A second step rather than a longer first one. Somebody claiming an instance
   * wants an account; asked about data protection in the same breath they will
   * pick anything to get past it. And it has to be after the account exists,
   * because the answer is stored against the business.
   */
  const [placed, setPlaced] = useState(false);
  const [places, setPlaces] = useState<string[]>([]);
  const [sectors, setSectors] = useState<string[]>([]);
  const [offered, setOffered] = useState<
    { id: string; label: string; when: string; suggested: boolean }[]
  >([]);
  const [picked, setPicked] = useState<string[]>([]);
  const [saveError, setSaveError] = useState<unknown>(null);

  const tick = (
    list: string[],
    set: (v: string[]) => void,
    value: string,
    on: boolean,
  ) => set(on ? [...list, value] : list.filter((x) => x !== value));

  async function suggest() {
    setBusy(true);
    try {
      const res = await api<{
        suggested: { id: string; label: string; when: string }[];
        notSuggested: { id: string; label: string; when: string }[];
      }>("/api/compliance/suggest", {
        method: "POST",
        body: JSON.stringify({ places, sectors }),
      });
      setOffered([
        ...res.suggested.map((r) => ({ ...r, suggested: true })),
        ...res.notSuggested.map((r) => ({ ...r, suggested: false })),
      ]);
      // Suggested ones start ticked; the business unticks what does not apply.
      setPicked(res.suggested.map((r) => r.id));
      setPlaced(true);
    } catch {
      // Not being able to suggest must not block finishing setup. The screen
      // in Settings offers the same choices, and an instance nobody can finish
      // installing is a worse outcome than a business that picks later.
      onDone();
    } finally {
      setBusy(false);
    }
  }

  /*
   * A refusal is shown, not swallowed. Ticking HIPAA here is always refused,
   * because it needs a second factor the new owner cannot have yet, and the
   * screen used to finish anyway with every choice dropped and nothing said.
   * Skipping is still offered, so setup is never stuck on this step.
   */
  async function saveRegimes() {
    setBusy(true);
    setSaveError(null);
    try {
      await api("/api/compliance", {
        method: "PUT",
        body: JSON.stringify({ regimes: picked }),
      });
      /*
       * The setup questions asked where the business is; when the answer names
       * exactly one country, fill the business's own country so Settings does
       * not say "Not said" right after somebody just told us (issue #133).
       * The business was created moments ago, so its country is still unset —
       * there is nothing to overwrite. A partial settings body is how the
       * settings screen itself saves; a field left out is left alone.
       */
      const country = countryFromPlaces(picked);
      if (country) {
        await api("/api/settings", {
          method: "PUT",
          body: JSON.stringify({ countryCode: country.code }),
        });
      }
      onDone();
    } catch (err) {
      setSaveError(err);
    } finally {
      setBusy(false);
    }
  }

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    if (password.length < 12) {
      setError("Use at least 12 characters.");
      return;
    }
    setBusy(true);
    try {
      await api("/api/bootstrap", {
        method: "POST",
        body: JSON.stringify({
          name,
          email,
          password,
          organizationName,
          setupToken,
          /*
           * Where this business is, from the browser filling the form in.
           *
           * Not asked as a question, because the answer is already on the
           * screen doing the asking — and an unset timezone is not neutral.
           * What day it is decides whether an invoice is late and which month a
           * figure lands in, so an instance that has never been told falls back
           * to UTC, which is wrong for three of our four markets. Settings can
           * change it; nobody should have to.
           */
          timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        }),
      });
      await suggest();
    } catch {
      setError(
        tokenRequired
          ? "Setup failed. Check the setup token from the server's .env file."
          : "Could not complete setup. It may already have been done.",
      );
    } finally {
      setBusy(false);
    }
  }

  if (placed) {
    const country = countryFromPlaces(picked);
    return (
      <AuthShell title="What applies to you" width="md">
        <div>
          <p className="text-sm" style={{ color: "var(--text-muted)" }}>
            Compliance works like modules here — switch on what applies to your
            business. We have ticked what your answers suggest. Change any of it
            now or later; none of it is a one-way door.
          </p>
        </div>

        {offered.map((r) => (
          <label key={r.id} className="flex items-start gap-2 text-sm">
            <input
              type="checkbox"
              className="mt-1"
              checked={picked.includes(r.id)}
              onChange={(e) =>
                tick(picked, setPicked, r.id, e.currentTarget.checked)
              }
            />
            <span>
              {r.label}
              {r.suggested ? null : (
                <span
                  className="ml-1 text-xs"
                  style={{ color: "var(--text-muted)" }}
                >
                  (not suggested)
                </span>
              )}
              <span className="block" style={{ color: "var(--text-muted)" }}>
                {r.when}
              </span>
            </span>
          </label>
        ))}

        {country ? (
          <p className="text-sm" style={{ color: "var(--text-muted)" }}>
            Your business country will be set to {country.label}. You can change
            it in Settings.
          </p>
        ) : (
          <p className="text-sm" style={{ color: "var(--text-muted)" }}>
            We can't tell your business country from these answers — add it in
            Settings.
          </p>
        )}

        <button
          type="button"
          disabled={busy}
          onClick={saveRegimes}
          className="w-full rounded px-3 py-2 text-sm font-medium"
          style={{
            /*
                `--accent` was nothing — the token does not exist in this app,
                so this was white text on no background at all. The same
                pairing as every other primary button on this screen.
              */
            background: "var(--brand-on-white-text)",
            color: "var(--color-neutral-50)",
          }}
        >
          {busy ? "Saving…" : "Finish"}
        </button>
        {saveError ? (
          <>
            <ErrorNote error={saveError} />
            <button
              type="button"
              className="link-muted text-sm"
              disabled={busy}
              onClick={onDone}
            >
              Skip, and choose these in Settings later
            </button>
          </>
        ) : null}
      </AuthShell>
    );
  }

  return (
    <AuthShell title="Set up Sentrello">
      <form onSubmit={onSubmit} className="flex flex-col gap-(--gap-stack)">
        <div>
          <p className="text-sm" style={{ color: "var(--text-muted)" }}>
            Create the owner account for this instance. Do this now — until it
            is done, anyone who can reach this page could claim it.
          </p>
        </div>

        <Field
          label="Your name"
          value={name}
          onChange={setName}
          autoComplete="name"
        />
        <Field
          label="Business name"
          value={organizationName}
          onChange={setOrganizationName}
          required={false}
          autoComplete="organization"
        />

        {/*
          Two questions, both answerable without looking anything up. They
          decide what compliance this business carries, and getting them wrong
          costs nothing — everything here can be changed afterwards.
        */}
        <fieldset>
          <legend className="text-sm font-medium">Where do you operate?</legend>
          {[
            ["us", "United States"],
            ["us-ca", "California"],
            ["eu", "European Union"],
            ["uk", "United Kingdom"],
            ["ca", "Canada"],
          ].map(([id, label]) => (
            <label key={id} className="flex items-center gap-2 text-sm">
              <input
                type="checkbox"
                checked={places.includes(id as string)}
                onChange={(e) =>
                  tick(places, setPlaces, id as string, e.currentTarget.checked)
                }
              />
              {label}
            </label>
          ))}
        </fieldset>

        <fieldset>
          <legend className="text-sm font-medium">
            Does any of this describe you?
          </legend>
          {[
            ["health", "We handle health or patient information"],
            ["government", "We sell to government or public bodies"],
            ["enterprise", "Large customers send us security questionnaires"],
          ].map(([id, label]) => (
            <label key={id} className="flex items-start gap-2 text-sm">
              <input
                type="checkbox"
                className="mt-1"
                checked={sectors.includes(id as string)}
                onChange={(e) =>
                  tick(
                    sectors,
                    setSectors,
                    id as string,
                    e.currentTarget.checked,
                  )
                }
              />
              {label}
            </label>
          ))}
        </fieldset>
        <Field
          label="Email"
          type="email"
          value={email}
          onChange={setEmail}
          autoComplete="username"
        />
        <Field
          label="Password"
          type="password"
          value={password}
          onChange={setPassword}
          autoComplete="new-password"
          hint="At least 12 characters."
        />

        {tokenRequired ? (
          <Field
            label="Setup token"
            value={setupToken}
            onChange={setSetupToken}
            hint="SENTRELLO_SETUP_TOKEN from this server's .env file."
          />
        ) : null}

        {tokenMissing ? (
          <Warning>
            This server has no setup token, so it cannot be claimed yet. Set
            SENTRELLO_SETUP_TOKEN in its environment to a long random value,
            restart it, and enter that value here.
          </Warning>
        ) : null}

        {error ? <Warning>{error}</Warning> : null}

        <button
          type="submit"
          disabled={busy || tokenMissing}
          className="w-full rounded px-3 py-2 text-sm font-medium"
          style={{
            background: "var(--brand-on-white-text)",
            color: "var(--color-neutral-50)",
            opacity: busy ? 0.6 : 1,
          }}
        >
          {busy ? "Setting up…" : "Create owner account"}
        </button>
      </form>
    </AuthShell>
  );
}

function Field({
  label,
  value,
  onChange,
  type = "text",
  required = true,
  autoComplete,
  hint,
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  type?: string;
  required?: boolean;
  autoComplete?: string;
  hint?: string;
}) {
  return (
    <label className="block flex flex-col gap-(--gap-tight) text-sm">
      <span>{label}</span>
      <input
        type={type}
        required={required}
        autoComplete={autoComplete}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        className="w-full rounded border px-2 py-1 border-line"
      />
      {hint ? (
        <span className="text-xs" style={{ color: "var(--text-muted)" }}>
          {hint}
        </span>
      ) : null}
    </label>
  );
}
