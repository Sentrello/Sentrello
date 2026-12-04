import { SUBDIVISIONS } from "../../src/subdivisions";
import { ui } from "./runtime";

const { Field, Input, Select } = ui;

/**
 * The state or province under a country, chosen where choosing is possible.
 *
 * A tax rate is looked up by country *and* subdivision, and on this side of
 * the product the subdivision was free text. Type "Colorado" into the rate
 * table and it was stored as written; the checkout looks up `CO`, matches no
 * row, falls through to a country-wide rate that does not exist, and charges
 * nothing. The shopper's own address had been a dropdown for exactly this
 * reason — the side that files the rate had not.
 *
 * Two countries have a list, because two tax below the country: the US by
 * state, Canada by province. Everywhere else the field is an address line and
 * never a lookup key, so it stays as somebody writes it and the label says
 * what it is for.
 */
export function RegionField({
  country,
  value,
  onChange,
  label = "State or province",
  hint,
}: {
  country: string;
  value: string;
  onChange: (region: string) => void;
  label?: string;
  hint?: string;
}) {
  const list = SUBDIVISIONS[(country ?? "").toUpperCase()];
  if (!list) {
    return (
      <Field
        label={label}
        hint={hint ?? "An address line here, not a tax key."}
      >
        <Input value={value} onChange={(e) => onChange(e.target.value)} />
      </Field>
    );
  }
  // A row filed before there was a list keeps what it has rather than
  // silently becoming the first state in the country.
  const stray =
    value && !list.some((s) => s.code === value) ? (
      <option value={value}>{value}</option>
    ) : null;

  return (
    <Field label={label} hint={hint ?? "Decides the rate a sale is taxed at."}>
      <Select value={value} onChange={(e) => onChange(e.target.value)}>
        <option value="">The whole country</option>
        {stray}
        {list.map((s) => (
          <option key={s.code} value={s.code}>
            {s.name}
          </option>
        ))}
      </Select>
    </Field>
  );
}
