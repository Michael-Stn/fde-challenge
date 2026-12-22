import { describe, expect, it } from "vitest";
import { effectiveDiscountPct, priceQuote } from "../src/pricing.ts";
import type { ContractPrice } from "../src/referenceData.ts";
import { draft, refData, TODAY } from "./helpers.ts";

const contract = (validFrom: string | null, validTo: string | null, priceCents: number | null = 9_000): ContractPrice =>
  ({ priceCents, validFrom, validTo });

describe("price source", () => {
  it("uses the list price when there is no contract", () => {
    const quote = priceQuote(draft(10), refData(), TODAY);
    expect(quote.lines[0]).toMatchObject({ unitPriceCents: 10_000, priceSource: "list" });
    expect(quote.totals?.netTotalCents).toBe(9_000);
    expect(quote.flags).toEqual([]);
  });

  it("applies the discount on top of the contract price and measures it against list", () => {
    const quote = priceQuote(draft(10), refData({ contracts: [contract("2026-01-01", "2026-12-31")] }), TODAY);
    expect(quote.lines[0]?.priceSource).toBe("contract");
    expect(quote.totals?.netTotalCents).toBe(8_100);
    expect(effectiveDiscountPct(quote.totals!)).toBeCloseTo(19, 10);
  });

  it.each([["first day", TODAY, "2026-12-31"], ["last day", "2026-01-01", TODAY]])(
    "contract is valid on its %s",
    (_name, from, to) => {
      const quote = priceQuote(draft(0), refData({ contracts: [contract(from, to)] }), TODAY);
      expect(quote.lines[0]?.priceSource).toBe("contract");
    },
  );

  it("uses the list price and flags the line when the contract has expired", () => {
    const quote = priceQuote(draft(0), refData({ contracts: [contract("2025-01-01", "2026-10-11")] }), TODAY);
    expect(quote.lines[0]).toMatchObject({ unitPriceCents: 10_000, priceSource: "list" });
    expect(quote.flags).toEqual([
      { line: 1, reason: "contract price expired on 2026-10-11; list price used", blocksRouting: false },
    ]);
  });

  it("uses the list price without a flag when the contract has not started", () => {
    const quote = priceQuote(draft(0), refData({ contracts: [contract("2026-10-13", "2027-10-12")] }), TODAY);
    expect(quote.lines[0]?.priceSource).toBe("list");
    expect(quote.flags).toEqual([]);
  });

  it("ignores an expired contract when a current one exists", () => {
    const contracts = [contract("2025-01-01", "2025-12-31", 8_000), contract("2026-01-01", "2026-12-31")];
    const quote = priceQuote(draft(0), refData({ contracts }), TODAY);
    expect(quote.lines[0]?.unitPriceCents).toBe(9_000);
    expect(quote.flags).toEqual([]);
  });
});

describe("bad data gives no total and a blocking flag", () => {
  it.each([
    ["unknown part", draft(0, [{ part_number: "NOPE" }]), refData(), "part NOPE not found"],
    ["missing list price", draft(0), refData({ listPriceCents: null }), "no valid list price"],
    ["zero quantity", draft(0, [{ quantity: 0 }]), refData(), 'quantity "0"'],
    ["fractional quantity", draft(0, [{ quantity: 1.5 }]), refData(), 'quantity "1.5"'],
    ["wrong unit", draft(0, [{ unit: "BX" }]), refData(), "unit BX does not match"],
    ["unknown customer", { ...draft(0), customer_id: "NOPE" }, refData(), "customer NOPE not found"],
    ["discount over 100%", draft(120), refData(), "proposed discount"],
    ["negative discount", draft(-5), refData(), "proposed discount"],
    ["no lines", draft(0, []), refData(), "no lines"],
    ["unreadable contract", draft(0), refData({ contracts: [contract("2026-01-01", null)] }), "unreadable"],
    ["overlapping contracts", draft(0), refData({
      contracts: [contract("2026-01-01", "2026-12-31"), contract("2026-06-01", "2026-12-31", 8_000)],
    }), "several contract prices"],
  ])("%s", (_name, input, data, reason) => {
    const quote = priceQuote(input, data, TODAY);
    expect(quote.totals).toBeNull();
    expect(quote.flags).toHaveLength(1);
    expect(quote.flags[0]).toMatchObject({ blocksRouting: true });
    expect(quote.flags[0]?.reason).toContain(reason);
  });

  it("does not return a partial total when only one line is bad", () => {
    const quote = priceQuote(draft(0, [{}, { part_number: "NOPE" }]), refData(), TODAY);
    expect(quote.totals).toBeNull();
    expect(quote.flags[0]?.line).toBe(2);
  });
});
