import { expect, test } from "bun:test";
import { areaCodesLabel } from "./area-label";

test("the travel area is named the way the business's country names it", () => {
  expect(areaCodesLabel("US").label).toBe("ZIP codes");
  expect(areaCodesLabel(null).label).toBe("ZIP codes");
  expect(areaCodesLabel("CA").label).toBe("Postal codes");
  expect(areaCodesLabel("GB").label).toBe("Postcodes");
  expect(areaCodesLabel("de").label).toBe("Postcodes");
});
