import { expect, test } from "bun:test";
import { TAX_PRESETS } from "./taxes";

/*
 * Every rate shipped carries a category the European e-invoice standard
 * knows, and one the rate screens have a name for. The UK's reduced rate
 * carried "AA", which is neither: the screens printed the bare code.
 */
test("every preset rate has a category the e-invoice standard accepts", () => {
  const known = new Set(["S", "Z", "E", "AE", "G", "O"]);
  for (const [regime, presets] of Object.entries(TAX_PRESETS)) {
    for (const preset of presets) {
      expect([regime, preset.name, known.has(preset.categoryCode)]).toEqual([
        regime,
        preset.name,
        true,
      ]);
    }
  }
});
