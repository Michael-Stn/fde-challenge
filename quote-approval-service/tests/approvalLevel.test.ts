import { describe, expect, it } from "vitest";
import { requiredLevel } from "../src/approvalLevel.ts";
import { loadRules } from "../src/config.ts";
import { priceQuote } from "../src/pricing.ts";
import { draft, refData, TODAY } from "./helpers.ts";

const limits = loadRules().approval;
const levelFor = (discountPct: number, listPriceCents = 10_000, quantity = 1) =>
  requiredLevel(priceQuote(draft(discountPct, [{ quantity }]), refData({ listPriceCents }), TODAY).totals!, limits);

describe("discount limits", () => {
  it.each([
    [0, "specialist"],
    [15, "specialist"],
    [15.01, "regional_manager"],
    [20, "regional_manager"],
    [25, "regional_manager"],
    [25.01, "vp_sales"],
    [40, "vp_sales"],
  ])("%d%% needs %s", (pct, level) => {
    expect(levelFor(pct)).toBe(level);
  });

  it("exactly 15% and 25% stay in the lower level at any price", () => {
    // Covers totals where floating point or rounding to the cent would tip over the limit.
    for (let cents = 1; cents <= 5_000; cents++) {
      expect(levelFor(15, cents, 3)).toBe("specialist");
      expect(levelFor(25, cents, 3)).toBe("regional_manager");
    }
  });
});

describe("net total limit", () => {
  it.each([
    [2_499_999, "specialist"],
    [2_500_000, "regional_manager"],
    [2_500_001, "regional_manager"],
  ])("%d cents needs %s", (cents, level) => {
    expect(levelFor(0, cents)).toBe(level);
  });

  it("uses the net total, not the list total", () => {
    expect(levelFor(10, 2_600_000)).toBe("specialist"); // $26,000 list, $23,400 net
  });

  it("a discount over 25% goes to the VP even on a large quote", () => {
    expect(levelFor(30, 5_000_000)).toBe("vp_sales");
  });
});

it("follows the configured limits, not fixed numbers", () => {
  const totals = priceQuote(draft(12), refData(), TODAY).totals!;
  expect(requiredLevel(totals, { ...limits, specialistMaxDiscountPct: 10 })).toBe("regional_manager");
});
