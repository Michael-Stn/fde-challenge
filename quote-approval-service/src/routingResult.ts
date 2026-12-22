import { effectiveDiscountPct } from "./pricing.ts";
import type { Quote } from "./store.ts";

/** One entry of outputs/routing_results.json, in the Deliverable 1 format. */
export interface RoutingResult {
  draft_id: string;
  status: "specialist_only" | "approver_required" | "duplicate";
  net_total: number | null;
  effective_discount_pct: number | null;
  approver_id: string | null;
  specialist_review_flags: { line: number | null; reason: string }[];
  duplicate_of: string | null;
}

/**
 * Describes how the quote was routed, not how far it has got: approving it later
 * does not change this result.
 */
export function toRoutingResult(quote: Quote): RoutingResult {
  return {
    draft_id: quote.draftId,
    status: routingStatus(quote),
    net_total: quote.totals && quote.totals.netTotalCents / 100,
    effective_discount_pct: quote.totals && Math.round(effectiveDiscountPct(quote.totals) * 100) / 100,
    approver_id: quote.assignedApproverId,
    specialist_review_flags: quote.flags.map(({ line, reason }) => ({ line, reason })),
    duplicate_of: quote.duplicateOf,
  };
}

function routingStatus(quote: Quote): RoutingResult["status"] {
  if (quote.duplicateOf !== null) return "duplicate";
  // With no price there is no level yet (null), and only the specialist can act on it.
  if (quote.requiredLevel === null || quote.requiredLevel === "specialist") return "specialist_only";
  return "approver_required";
}
