import type { Rules } from "./config.ts";
import { FULL_BP, type Totals } from "./pricing.ts";

export type ApprovalLevel = "specialist" | "regional_manager" | "vp_sales";

/**
 * Which LEVEL of approval a quote needs. It knows nothing about people:
 * who that is today is decided in approverResolver.ts.
 *
 * The highest matching level wins, so a large quote with a discount over 25%
 * goes to the VP only.
 */
export function requiredLevel(totals: Totals, limits: Rules["approval"]): ApprovalLevel {
  if (discountIsOver(totals, limits.managerMaxDiscountPct)) return "vp_sales";
  if (discountIsOver(totals, limits.specialistMaxDiscountPct)) return "regional_manager";
  if (totals.netTotalCents >= Math.round(limits.managerMinNetTotalUsd * 100)) return "regional_manager";
  return "specialist";
}

/**
 * "1 - net / list > limit", rearranged to "net < list x (1 - limit)" so both
 * sides are whole numbers. With decimals, exactly 15% can come out as 15.000000000000002%.
 */
function discountIsOver(totals: Totals, limitPct: number): boolean {
  return totals.netTotalExact < totals.listTotalCents * (FULL_BP - Math.round(limitPct * 100));
}
