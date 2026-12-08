import { formatMoney, muted } from "./ui";

/**
 * What closes a filing screen's sum for a business that files in two places.
 *
 * The Canadian screen leaves a New York rate out and the US one leaves GST
 * out, which is right, and neither said so: $14.98 on one, $21.98 on the
 * other, $26.98 in the tax accounts, and somebody adding a screen up found
 * it short. Each now names the other's tax by amount, and a rate with no
 * jurisdiction, which both list, says it is one amount.
 */

export type OtherScreen = { screen: "us" | "ca" | "other"; cents: number };

const WHERE: Record<OtherScreen["screen"], string> = {
  us: "is under your US rates. It is on the US sales tax screen",
  ca: "is under your Canadian rates. It is on the Canadian tax screen",
  other: "is under rates that are neither. It is on those rates' own return",
};

export const SCREEN_NAME = { us: "US sales tax", ca: "Canadian tax" } as const;

/** The other screens' tax, one line each, and what it all comes to. */
export function TaxOnOtherScreens({
  otherScreens,
  accountsCents,
  currency,
}: {
  otherScreens: OtherScreen[] | undefined;
  accountsCents: number | undefined;
  currency?: string;
}) {
  if (!otherScreens?.length) return null;
  return (
    <p className="text-sm" style={muted} data-other-screens>
      {otherScreens.map((o) => (
        <span key={o.screen} className="block">
          <strong>{formatMoney(o.cents, currency)}</strong> of sales tax in this
          period {WHERE[o.screen]}, and in no figure here.
        </span>
      ))}
      {accountsCents === undefined ? null : (
        <span className="block">
          That and every figure on this screen together are the{" "}
          {formatMoney(accountsCents, currency)} that went onto your sales tax
          accounts in the period.
        </span>
      )}
    </p>
  );
}

/** Said under a list of rates with no jurisdiction that both screens show. */
export function AlsoListed({ rates }: { rates: { alsoOn?: "us" | "ca" }[] }) {
  const on = rates.find((r) => r.alsoOn)?.alsoOn;
  if (!on) return null;
  const all = rates.every((r) => r.alsoOn);
  return (
    <span className="mt-2 block" data-also-listed>
      {rates.length === 1
        ? "This is"
        : all
          ? "These are"
          : "Those with no regime are"}{" "}
      also listed on the {SCREEN_NAME[on]} screen. It is one amount, not two:
      file it once, where it belongs.
    </span>
  );
}

/**
 * Said under the shared account's figure when the other screen shows it too.
 *
 * Tax no rate can claim is on both filing screens, because either could be
 * where it belongs. It read as two debts: the same $22.00 against no named
 * tax here and against no state there. What a rate does claim is no longer
 * part of this: it is on that rate's screen alone.
 */
export function SharedAlso({
  also,
  currency,
}: {
  also: { screen: OtherScreen["screen"]; cents: number } | undefined;
  currency?: string;
}) {
  if (!also || also.screen === "other") return null;
  return (
    <span className="mt-2 block" data-shared-also>
      {formatMoney(also.cents, currency)} of this is also shown on the{" "}
      {SCREEN_NAME[also.screen]} screen, because no rate says which country it
      belongs to. It is one amount, not two: file it once, where it belongs.
    </span>
  );
}
