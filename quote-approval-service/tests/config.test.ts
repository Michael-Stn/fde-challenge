import { describe, expect, it } from "vitest";
import { loadRules, parseRules } from "../src/config.ts";

describe("rules config", () => {
  it("matches the thresholds in approval_rules.md", () => {
    const rules = loadRules();
    expect(rules.approval).toEqual({
      specialistMaxDiscountPct: 15,
      managerMaxDiscountPct: 25,
      managerMinNetTotalUsd: 25000,
    });
    expect(rules.review).toEqual({
      minExtractionConfidence: 0.85,
      maxStockAgeHours: 24,
      maxExportAgeHours: 36,
    });
    expect(rules.duplicates.windowHours).toBe(24);
  });

  it("rejects a missing or non-numeric threshold", () => {
    const rules = structuredClone(loadRules()) as any;
    rules.approval.managerMaxDiscountPct = "25";
    expect(() => parseRules(rules)).toThrow("approval.managerMaxDiscountPct");
  });

  it("rejects discount limits in the wrong order", () => {
    const rules = structuredClone(loadRules());
    rules.approval.specialistMaxDiscountPct = 30;
    expect(() => parseRules(rules)).toThrow("must be below");
  });
});
