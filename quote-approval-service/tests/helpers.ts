import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { ContractPrice, Product, ReferenceData } from "../src/referenceData.ts";
import { contractKey } from "../src/referenceData.ts";
import type { Draft, DraftLine } from "../src/types.ts";

export const DATA_PACK = fileURLToPath(new URL("../../data-pack_platform", import.meta.url));
export const TODAY = "2026-10-12";

export const sampleDrafts = (): Draft[] =>
  JSON.parse(readFileSync(`${DATA_PACK}/draft_quotes.json`, "utf8")).drafts;

export function draft(discountPct: number, lines: Partial<DraftLine>[] = [{}]): Draft {
  return {
    draft_id: "DQ-1",
    rfq_id: "RFQ-1",
    customer_id: "C1",
    created_at: "2026-10-12T09:00:00-05:00",
    prepared_by: "S01",
    proposed_discount_pct: discountPct,
    lines: lines.map((l, i) => ({
      line: i + 1,
      part_number: "P1",
      description: "Part",
      quantity: 1,
      unit: "EA",
      extraction_confidence: 0.97,
      ...l,
    })),
  };
}

/** One customer (C1) and one part (P1), so each test shows only the values that matter. */
export function refData(
  options: { listPriceCents?: number | null; contracts?: ContractPrice[]; product?: Partial<Product> } = {},
): ReferenceData {
  return {
    exportedAt: new Date("2026-10-12T02:00:00-05:00"),
    products: new Map([["P1", {
      partNumber: "P1",
      description: "Part",
      unit: "EA",
      listPriceCents: options.listPriceCents === undefined ? 10_000 : options.listPriceCents,
      status: "active",
      replacedBy: null,
      ...options.product,
    }]]),
    customers: new Map([["C1", { customerId: "C1", name: "Customer", region: "West" }]]),
    contractPrices: new Map(options.contracts ? [[contractKey("C1", "P1"), options.contracts]] : []),
    approvers: new Map(),
  };
}
