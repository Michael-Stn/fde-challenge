import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { loadRules } from "../src/config.ts";
import { loadReferenceData } from "../src/referenceData.ts";
import { toRoutingResult } from "../src/routingResult.ts";
import type { StockResult } from "../src/stockClient.ts";
import { Store } from "../src/store.ts";
import { Workflow } from "../src/workflow.ts";
import { DATA_PACK, sampleDrafts } from "./helpers.ts";

it("gives the expected result for all 10 sample drafts", async () => {
  const fixture = JSON.parse(readFileSync(`${DATA_PACK}/stock_fixture.json`, "utf8"));
  const data = loadReferenceData(`${DATA_PACK}/reporting_db`);
  const workflow = new Workflow({
    store: new Store(":memory:"),
    rules: loadRules(),
    clock: () => new Date("2026-10-12T09:30:00-05:00"),
    data: () => data,
    stock: async (parts) => new Map(parts.map((p): [string, StockResult] => {
      const item = fixture[p];
      return [p, item
        ? { kind: "found", warehouses: item.warehouses, asOf: new Date(item.as_of) }
        : { kind: "not_found" }];
    })),
  });

  const results = [];
  for (const draft of sampleDrafts()) results.push(toRoutingResult(await workflow.submit(draft)));

  const row = (
    draft_id: string, status: string, net_total: number, effective_discount_pct: number, approver_id: string | null,
    flags: [number, string][] = [], duplicate_of: string | null = null,
  ) => ({
    draft_id, status, net_total, effective_discount_pct, approver_id,
    specialist_review_flags: flags.map(([line, reason]) => ({ line, reason })),
    duplicate_of,
  });
  expect(results).toEqual([
    row("DQ-24101", "specialist_only", 435.23, 8, null),
    row("DQ-24102", "approver_required", 132.46, 18, "U01"),
    row("DQ-24103", "approver_required", 728.8, 26.22, "U05", [[3, "part RL120374 not found in the stock API"]]),
    row("DQ-24104", "approver_required", 2191, 30, "U05", [[1, "stock reading is 49.5 hours old"]]),
    row("DQ-24105", "specialist_only", 471.2, 5, null, [[3, "extraction confidence 0.62"]]),
    row("DQ-24106", "approver_required", 47652, 5, "U04"),
    row("DQ-24107", "approver_required", 456.54, 15.38, "U01", [[1, "contract price expired on 2025-12-31; list price used"]]),
    row("DQ-24108", "specialist_only", 1517.4, 10, null, [[1, "out of stock in all warehouses"]]),
    row("DQ-24109", "approver_required", 1409.86, 18.36, "U04", [
      [3, "extraction confidence 0.79"],
      [6, "stock reading is 49.5 hours old"],
    ]),
    row("DQ-24110", "duplicate", 132.46, 18, null, [], "DQ-24102"),
  ]);
});
