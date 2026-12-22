import { describe, expect, it } from "vitest";
import { findDuplicate, type ReceivedDraft } from "../src/duplicates.ts";
import type { Draft } from "../src/types.ts";
import { draft, sampleDrafts } from "./helpers.ts";

const LINES = [{ part_number: "P1", quantity: 2 }, { part_number: "P2", quantity: 3 }];
const make = (id: string, changes: Partial<Draft> = {}): Draft => ({ ...draft(18, LINES), draft_id: id, ...changes });
const received = (d: Draft, duplicateOf: string | null = null, rejected = false): ReceivedDraft =>
  ({ draft: d, duplicateOf, rejected });
const original = make("DQ-1"); // created 2026-10-12 09:00 Central

describe("findDuplicate", () => {
  it("finds only DQ-24110 in the sample", () => {
    const seen: ReceivedDraft[] = [];
    const found: string[][] = [];
    for (const d of sampleDrafts()) {
      const match = findDuplicate(d, seen, 24);
      if (match) found.push([d.draft_id, match.originalId]);
      seen.push(received(d, match?.originalId ?? null));
    }
    expect(found).toEqual([["DQ-24110", "DQ-24102"]]);
  });

  it("ignores the order of the lines", () => {
    const copy = make("DQ-2", { lines: [...original.lines].reverse() });
    expect(findDuplicate(copy, [received(original)], 24)?.originalId).toBe("DQ-1");
  });

  it("counts exactly 24 hours, but not a second more", () => {
    const at = (created_at: string) => findDuplicate(make("DQ-2", { created_at }), [received(original)], 24);
    expect(at("2026-10-13T09:00:00-05:00")).not.toBeNull();
    expect(at("2026-10-13T09:00:01-05:00")).toBeNull();
  });

  it.each<[string, Partial<Draft>]>([
    ["another RFQ", { rfq_id: "RFQ-2" }],
    ["another quantity", { lines: draft(18, [{ part_number: "P1", quantity: 9 }, LINES[1]!]).lines }],
    ["another unit", { lines: draft(18, [{ ...LINES[0], unit: "BX" }, LINES[1]!]).lines }],
    ["a missing line", { lines: draft(18, [LINES[0]!]).lines }],
  ])("is not a duplicate with %s", (_name, changes) => {
    expect(findDuplicate(make("DQ-2", changes), [received(original)], 24)).toBeNull();
  });

  it("is still a duplicate when only the discount changed, with a note", () => {
    const match = findDuplicate(make("DQ-2", { proposed_discount_pct: 10 }), [received(original)], 24);
    expect(match?.originalId).toBe("DQ-1");
    expect(match?.notes).toEqual(["proposed discount differs from DQ-1: 18% there, 10% here"]);
  });

  it("points to the first draft when it matches another duplicate", () => {
    const second = received(make("DQ-2"), "DQ-1");
    expect(findDuplicate(make("DQ-3"), [second], 24)?.originalId).toBe("DQ-1");
  });

  it("after a rejection, only a changed discount makes it a new quote", () => {
    const rejected = [received(original, null, true)];
    expect(findDuplicate(make("DQ-2", { proposed_discount_pct: 10 }), rejected, 24)).toBeNull();
    expect(findDuplicate(make("DQ-2"), rejected, 24)?.originalId).toBe("DQ-1");
  });

  it("matches the open correction, not the rejected original", () => {
    const seen = [received(original, null, true), received(make("DQ-2", { proposed_discount_pct: 10 }))];
    expect(findDuplicate(make("DQ-3", { proposed_discount_pct: 10 }), seen, 24)?.originalId).toBe("DQ-2");
  });

  it("does not match a draft with itself", () => {
    expect(findDuplicate(original, [received(original)], 24)).toBeNull();
  });
});
