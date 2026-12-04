/**
 * The banner for an installed module that is not running.
 *
 * `/healthz` has reported this for a while, and the updates screen explains
 * it — and `pro-core` still managed to be dark for weeks, twice, because
 * both places require somebody to go and look. The stakes are not cosmetic:
 * a missing accounting module is bills, banking and reconciliation gone, and
 * recurring invoices silently not raised. So the fault comes to the screen
 * instead, on every page, until it is fixed.
 *
 * The server decides who sees it: `/api/_meta` carries the names only for
 * somebody whose role can open the settings screen the banner points at.
 * An instance with nothing wrong sends an empty list, and this draws
 * nothing at all.
 */
export function ModuleFailures({ names }: { names: string[] }) {
  if (!names.length) return null;
  return (
    <div
      role="alert"
      className="mb-4 rounded-md border px-3 py-2 text-sm"
      style={{
        borderColor: "var(--text-danger)",
        color: "var(--text-danger)",
      }}
    >
      <strong>A module is not running:</strong> {names.join(", ")}. Everything
      it provides is unavailable — including work it does on its own, like
      sending recurring invoices.{" "}
      {/* Linked, not merely named: the screen with the reason on it is four
          clicks away and this banner already knows which one it is. */}
      <a className="link" href="/settings-updates">
        Settings → Updates
      </a>{" "}
      has the reason and the remedy.
    </div>
  );
}

/**
 * The banner for a disk that is nearly full.
 *
 * What a full disk looks like from inside the product is PostgreSQL refusing to
 * write: an invoice that cannot be raised, a payment that cannot be recorded, a
 * ledger that stops — and by then it has already happened. The business whose
 * disk it is has no IT department and is not reading logs, so the warning has to
 * arrive on the screen they are already looking at.
 *
 * Only ever shown to somebody who can act on it, and only past ninety per cent:
 * a warning that appears with a fortnight of room left is one people learn to
 * ignore before the day it matters.
 */
export function DiskWarning({ percentUsed }: { percentUsed?: number }) {
  if (percentUsed === undefined) return null;
  return (
    <div
      role="alert"
      className="mb-4 rounded-md border px-3 py-2 text-sm"
      style={{
        borderColor: "var(--text-danger)",
        color: "var(--text-danger)",
      }}
    >
      <strong>This server is {percentUsed}% full.</strong> When the disk fills,
      the database stops accepting writes — no invoices, no payments, nothing
      recorded.{" "}
      <a className="link" href="/settings-archive">
        Settings &rarr; Archive and storage
      </a>{" "}
      takes old records off the machine, and old backups are usually what is
      taking the room.
    </div>
  );
}

/**
 * A second business on an instance that is built for one.
 *
 * Every public page in the product refuses to answer when there are two: a
 * storefront, a booking page, a signup form all arrive with no session, and
 * there is nothing to tell the two businesses apart. That refusal is right, and
 * it was silent — the admin screens all worked, the instance reported healthy,
 * and a customer following the link to the shop got "not found".
 *
 * Usually an accident: a second organisation created through the auth API while
 * somebody was exploring. Which one to keep is not a decision software gets to
 * make, so this says what is switched off and leaves the choice alone.
 */
export function PublicPagesOff({ organizations }: { organizations?: number }) {
  if (!organizations || organizations < 2) return null;
  return (
    <div
      role="alert"
      className="mb-4 rounded-md border px-3 py-2 text-sm"
      style={{
        borderColor: "var(--text-danger)",
        color: "var(--text-danger)",
      }}
    >
      <strong>
        This instance holds {organizations} businesses, and it is built for one.
      </strong>{" "}
      Your public pages are switched off while that is true — a shop, a booking
      page and a signup form all arrive without a sign-in, and nothing can tell
      the two apart. A second one cannot be made from a browser any more, so
      this is one from before that — email{" "}
      <a className="link" href="mailto:support@sentrello.com">
        support@sentrello.com
      </a>{" "}
      and we will take the spare one out; removing a business is not something
      the product will do on its own, because the wrong choice is unrecoverable.
    </div>
  );
}
