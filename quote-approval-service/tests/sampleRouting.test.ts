import { expect, it } from "vitest";
import { requiredLevel } from "../src/approvalLevel.ts";
import { resolveApprover } from "../src/approverResolver.ts";
import { loadRules } from "../src/config.ts";
import { effectiveDiscountPct, priceQuote } from "../src/pricing.ts";
import { loadReferenceData } from "../src/referenceData.ts";
import { DATA_PACK, sampleDrafts, TODAY } from "./helpers.ts";

// Expected values were worked out separately, before this code existed.
// DQ-24110 is a duplicate and is covered with duplicate detection.
it.each([
  ["DQ-24101", 43_523, 8.0, null],
  ["DQ-24102", 13_246, 18.0, "U01"],
  ["DQ-24103", 72_880, 26.22, "U05"],
  ["DQ-24104", 219_100, 30.0, "U05"],
  ["DQ-24105", 47_120, 5.0, null],
  ["DQ-24106", 4_765_200, 5.0, "U04"],
  ["DQ-24107", 45_654, 15.38, "U01"],
  ["DQ-24108", 151_740, 10.0, null],
  ["DQ-24109", 140_986, 18.36, "U04"],
])("%s", (id, netCents, discountPct, approverId) => {
  const data = loadReferenceData(`${DATA_PACK}/reporting_db`);
  const input = sampleDrafts().find((d) => d.draft_id === id)!;
  const { totals } = priceQuote(input, data, TODAY);
  const level = requiredLevel(totals!, loadRules().approval);
  const region = data.customers.get(input.customer_id)!.region;

  expect(totals!.netTotalCents).toBe(netCents);
  expect(effectiveDiscountPct(totals!)).toBeCloseTo(discountPct, 2);
  expect(level === "specialist" ? null : resolveApprover(level, region, data.approvers, TODAY).approverId).toBe(approverId);
});
