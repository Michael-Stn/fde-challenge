import { contractKey, type ContractPrice, type ReferenceData } from "./referenceData.ts";
import type { Draft, DraftLine, Flag } from "./types.ts";

export interface PricedLine {
  line: number;
  partNumber: string;
  quantity: number;
  listPriceCents: number | null;
  /** Price before the proposed discount. Null when it cannot be determined. */
  unitPriceCents: number | null;
  priceSource: "contract" | "list" | null;
}

export interface Totals {
  listTotalCents: number;
  /** Rounded to the cent: the amount on the quote. */
  netTotalCents: number;
  /**
   * The same total before rounding, in 1/10,000 of a cent (a whole number).
   * Discount limits use this one: on a small quote, rounding to the cent could
   * push a discount of exactly 15% just over the limit.
   */
  netTotalExact: number;
}

export interface PricedQuote {
  lines: PricedLine[];
  /** Null if any part of the price is unknown. A partial total could pick the wrong approver. */
  totals: Totals | null;
  flags: Flag[];
}

/** 100% in basis points. One basis point is 0.01%. */
export const FULL_BP = 10_000;

export function priceQuote(draft: Draft, data: ReferenceData, today: string): PricedQuote {
  const flags: Flag[] = [];
  const block = (line: number | null, reason: string) => flags.push({ line, reason, blocksRouting: true });

  const customerKnown = data.customers.has(draft.customer_id);
  if (!customerKnown) block(null, `customer ${draft.customer_id} not found in the reporting database`);

  const discountBp = toBasisPoints(draft.proposed_discount_pct);
  if (discountBp === null) block(null, `proposed discount "${draft.proposed_discount_pct}" is not valid`);

  if (draft.lines.length === 0) block(null, "draft has no lines");

  const lines = draft.lines.map((line) => priceLine(line, draft.customer_id, data, today, flags));

  let listTotalCents = 0;
  let baseTotalCents = 0;
  let complete = customerKnown && discountBp !== null && lines.length > 0;
  for (const line of lines) {
    if (line.listPriceCents === null || line.unitPriceCents === null) {
      complete = false;
      continue;
    }
    listTotalCents += line.listPriceCents * line.quantity;
    baseTotalCents += line.unitPriceCents * line.quantity;
  }
  if (!complete) return { lines, totals: null, flags };

  const netTotalExact = baseTotalCents * (FULL_BP - discountBp!);
  return {
    lines,
    totals: { listTotalCents, netTotalCents: Math.round(netTotalExact / FULL_BP), netTotalExact },
    flags,
  };
}

/** For display only. Approval limits are compared in approvalLevel.ts without rounding. */
export function effectiveDiscountPct(totals: Totals): number {
  return (1 - totals.netTotalExact / (totals.listTotalCents * FULL_BP)) * 100;
}

function priceLine(line: DraftLine, customerId: string, data: ReferenceData, today: string, flags: Flag[]): PricedLine {
  const product = data.products.get(line.part_number);
  const listPriceCents = product?.listPriceCents ?? null;
  const result = (unitPriceCents: number | null, priceSource: PricedLine["priceSource"]): PricedLine => ({
    line: line.line,
    partNumber: line.part_number,
    quantity: line.quantity,
    listPriceCents,
    unitPriceCents,
    priceSource,
  });
  const unpriced = (reason: string) => {
    flags.push({ line: line.line, reason, blocksRouting: true });
    return result(null, null);
  };

  if (!product) return unpriced(`part ${line.part_number} not found in the reporting database`);
  if (listPriceCents === null) return unpriced(`no valid list price for ${line.part_number}`);
  if (!Number.isInteger(line.quantity) || line.quantity <= 0) {
    return unpriced(`quantity "${line.quantity}" is not valid`);
  }
  // The price is per product unit. Charging it per box or per each would be a guess.
  if (line.unit !== product.unit) {
    return unpriced(`unit ${line.unit} does not match the product unit ${product.unit}`);
  }

  const contracts = data.contractPrices.get(contractKey(customerId, line.part_number)) ?? [];
  if (contracts.some((c) => c.priceCents === null || c.validFrom === null || c.validTo === null)) {
    return unpriced(`contract price for ${line.part_number} has unreadable data`);
  }
  const valid = contracts.filter((c) => c.validFrom! <= today && today <= c.validTo!);
  if (valid.length > 1) return unpriced(`several contract prices are valid today for ${line.part_number}`);
  if (valid.length === 1) return result(valid[0]!.priceCents, "contract");

  const expired = latestExpired(contracts, today);
  if (expired) {
    // Rule 4 asks for a flag, but it is not one of the "before routing" cases (rules 8 to 10).
    flags.push({
      line: line.line,
      reason: `contract price expired on ${expired.validTo}; list price used`,
      blocksRouting: false,
    });
  }
  return result(listPriceCents, "list");
}

function latestExpired(contracts: ContractPrice[], today: string): ContractPrice | undefined {
  return contracts
    .filter((c) => c.validTo! < today)
    .sort((a, b) => b.validTo!.localeCompare(a.validTo!))[0];
}

/** Accepts 0 to 100 with up to 2 decimals. Anything else is null, never rounded or clamped. */
function toBasisPoints(pct: unknown): number | null {
  if (typeof pct !== "number" || !(pct >= 0 && pct <= 100)) return null;
  const bp = Math.round(pct * 100);
  return Math.abs(pct * 100 - bp) < 1e-6 ? bp : null;
}
