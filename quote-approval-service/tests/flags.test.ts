import { describe, expect, it } from "vitest";
import { loadRules } from "../src/config.ts";
import { reviewDraft } from "../src/flags.ts";
import type { StockResult } from "../src/stockClient.ts";
import { draft, refData } from "./helpers.ts";

const NOW = new Date("2026-10-12T09:30:00-05:00");
const limits = loadRules().review;
const hoursAgo = (h: number) => new Date(NOW.getTime() - h * 3_600_000);
const found = (warehouses: Record<string, number> = { DAL: 100 }, asOf = hoursAgo(1)): StockResult =>
  ({ kind: "found", warehouses, asOf });
const review = (stock: StockResult, lines: Parameters<typeof draft>[1] = [{}], data = refData()) =>
  reviewDraft(draft(5, lines), data, new Map([["P1", stock]]), NOW, limits);

describe("review flags", () => {
  it("has none for a clean draft", () => {
    expect(review(found())).toEqual({ flags: [], notes: [] });
  });

  it("flags confidence below 0.85, not at 0.85", () => {
    expect(review(found(), [{ extraction_confidence: 0.85 }]).flags).toEqual([]);
    expect(review(found(), [{ extraction_confidence: 0.84 }]).flags).toEqual([
      { line: 1, reason: "extraction confidence 0.84", blocksRouting: true },
    ]);
    expect(review(found(), [{ extraction_confidence: undefined as any }]).flags).toHaveLength(1);
  });

  it("flags a stock reading older than 24 hours, not at 24 hours", () => {
    expect(review(found({ DAL: 100 }, hoursAgo(24))).flags).toEqual([]);
    expect(review(found({ DAL: 100 }, hoursAgo(24.5))).flags).toEqual([
      { line: 1, reason: "stock reading is 24.5 hours old", blocksRouting: true },
    ]);
  });

  it("flags an export older than 36 hours, not at 36 hours", () => {
    const exported = (h: number) => ({ ...refData(), exportedAt: hoursAgo(h) });
    expect(review(found(), [{}], exported(36)).flags).toEqual([]);
    expect(review(found(), [{}], exported(37)).flags).toEqual([
      { line: null, reason: "reporting database export is 37.0 hours old", blocksRouting: true },
    ]);
    expect(review(found(), [{}], { ...refData(), exportedAt: null }).flags).toHaveLength(1);
  });

  it.each<[string, StockResult]>([
    ["out of stock in all warehouses", found({ DAL: 0, PHX: 0 })],
    ["part P1 not found in the stock API", { kind: "not_found" }],
    ["stock reading is missing or malformed", { kind: "unreadable" }],
    ["stock reading is dated in the future", found({ DAL: 100 }, hoursAgo(-1))],
  ])("blocks routing: %s", (reason, stock) => {
    expect(review(stock).flags).toEqual([{ line: 1, reason, blocksRouting: true }]);
  });

  it("flags the whole quote once when stock is unavailable", () => {
    expect(review({ kind: "unavailable" }, [{}, {}]).flags).toEqual([
      { line: null, reason: "stock unavailable", blocksRouting: true },
    ]);
  });

  it("flags a shortage without blocking, adding up lines for the same part", () => {
    const { flags } = review(found({ DAL: 10 }), [{ quantity: 6 }, { quantity: 6 }]);
    expect(flags.map((f) => [f.line, f.blocksRouting])).toEqual([[1, false], [2, false]]);
    expect(flags[0]?.reason).toContain("only 10 in stock");
  });

  it("adds a note, not a flag, when stock is split between warehouses", () => {
    const { flags, notes } = review(found({ DAL: 5, PHX: 5 }), [{ quantity: 8 }]);
    expect(flags).toEqual([]);
    expect(notes).toHaveLength(1);
  });

  it("flags a discontinued part and names its replacement", () => {
    const data = refData({ product: { status: "discontinued", replacedBy: "P2" } });
    expect(review(found(), [{}], data).flags[0]?.reason).toBe("part P1 is discontinued; replaced by P2");
  });

  it("flags a draft without a valid creation time", () => {
    const input = { ...draft(5), created_at: "yesterday" };
    const { flags } = reviewDraft(input, refData(), new Map([["P1", found()]]), NOW, limits);
    expect(flags[0]?.reason).toContain("created_at");
  });
});
