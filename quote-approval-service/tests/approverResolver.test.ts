import { describe, expect, it } from "vitest";
import { resolveApprover } from "../src/approverResolver.ts";
import { loadReferenceData, type Approver } from "../src/referenceData.ts";
import { DATA_PACK, TODAY } from "./helpers.ts";

const approvers = () => loadReferenceData(`${DATA_PACK}/reporting_db`).approvers;
const away = (map: Map<string, Approver>, id: string, from: string | null = TODAY, to: string | null = TODAY) =>
  map.set(id, { ...map.get(id)!, outOfOfficeFrom: from, outOfOfficeTo: to });

describe("resolveApprover", () => {
  it("finds the manager for the customer's region", () => {
    expect(resolveApprover("regional_manager", "West", approvers(), TODAY)).toEqual({ approverId: "U01", note: null });
    expect(resolveApprover("regional_manager", "East", approvers(), TODAY).approverId).toBe("U03");
  });

  it("finds the VP for any region", () => {
    expect(resolveApprover("vp_sales", "Central", approvers(), TODAY)).toEqual({ approverId: "U05", note: null });
  });

  it.each([
    ["day before", "2026-10-11", "U02"],
    ["first day", "2026-10-12", "U04"],
    ["last day", "2026-10-16", "U04"],
    ["day after", "2026-10-17", "U02"],
  ])("Central on the %s of the absence", (_name, today, expected) => {
    expect(resolveApprover("regional_manager", "Central", approvers(), today).approverId).toBe(expected);
  });

  it("follows the chain when the backup is also out", () => {
    const result = resolveApprover("regional_manager", "Central", away(approvers(), "U04"), TODAY);
    expect(result).toEqual({ approverId: "U05", note: "U02, U04 out of office; routed to backup U05" });
  });

  it("treats a missing end date as still out", () => {
    const map = away(approvers(), "U01", "2026-10-01", null);
    expect(resolveApprover("regional_manager", "West", map, TODAY).approverId).toBe("U04");
  });

  it("returns nobody when the VP is out and has no backup", () => {
    const result = resolveApprover("vp_sales", "West", away(approvers(), "U05"), TODAY);
    expect(result).toEqual({ approverId: null, note: "no available approver: U05 out of office" });
  });

  it("does not loop forever when backups point at each other", () => {
    const map = away(away(approvers(), "U01"), "U04");
    map.set("U04", { ...map.get("U04")!, backupApproverId: "U01" });
    expect(resolveApprover("regional_manager", "West", map, TODAY).approverId).toBeNull();
  });

  it("returns nobody for a region without a manager", () => {
    expect(resolveApprover("regional_manager", "North", approvers(), TODAY)).toEqual({
      approverId: null,
      note: "expected one regional manager for North, found 0",
    });
  });
});
