import { beforeEach, describe, expect, it } from "vitest";
import { loadRules } from "../src/config.ts";
import { loadReferenceData, type ReferenceData } from "../src/referenceData.ts";
import type { StockResult } from "../src/stockClient.ts";
import { Store } from "../src/store.ts";
import { Workflow, WorkflowError, type ErrorKind } from "../src/workflow.ts";
import { DATA_PACK, sampleDrafts } from "./helpers.ts";

let now: Date;
let data: ReferenceData;
let store: Store;
let workflow: Workflow;
let stockCalls: number;

beforeEach(() => {
  now = new Date("2026-10-12T09:30:00-05:00");
  data = loadReferenceData(`${DATA_PACK}/reporting_db`);
  store = new Store(":memory:");
  stockCalls = 0;
  workflow = new Workflow({
    store,
    rules: loadRules(),
    clock: () => now,
    data: () => data,
    stock: async (parts) => {
      stockCalls++;
      const plenty: StockResult = { kind: "found", warehouses: { DAL: 1000 }, asOf: now };
      return new Map(parts.map((p) => [p, plenty]));
    },
  });
});

const sample = (id: string) => sampleDrafts().find((d) => d.draft_id === id)!;
const act = (draftId: string, userId: string, version: number, note?: string) => ({ draftId, userId, version, note });

function expectError(kind: ErrorKind, action: () => unknown) {
  let caught: unknown;
  try { action(); } catch (error) { caught = error; }
  expect(caught).toBeInstanceOf(WorkflowError);
  expect((caught as WorkflowError).kind).toBe(kind);
}

describe("paths", () => {
  it("specialist only: one approval", async () => {
    expect(await workflow.submit(sample("DQ-24101"))).toMatchObject({ status: "pending_final", assignedApproverId: null });
    expect(workflow.approve(act("DQ-24101", "S02", 1)).status).toBe("approved");
  });

  it("manager first, then the specialist", async () => {
    expect(await workflow.submit(sample("DQ-24102"))).toMatchObject({ status: "pending_manager", assignedApproverId: "U01" });
    expect(workflow.approve(act("DQ-24102", "U01", 1)).status).toBe("pending_final");
    expect(workflow.approve(act("DQ-24102", "S01", 2)).status).toBe("approved");
  });

  it("blocking flags: data check, then manager, then specialist", async () => {
    const quote = await workflow.submit(sample("DQ-24109")); // extraction confidence 0.79
    expect(quote).toMatchObject({ status: "pending_data_check", assignedApproverId: "U04" });
    expectError("forbidden", () => workflow.approve(act("DQ-24109", "U04", 1)));
    expect(workflow.approve(act("DQ-24109", "S03", 1, "part confirmed by phone")).status).toBe("pending_manager");
    expect(workflow.approve(act("DQ-24109", "U04", 2)).status).toBe("pending_final");
    expect(workflow.approve(act("DQ-24109", "S03", 3)).status).toBe("approved");
  });

  it("lets a specialist approve a quote they prepared", async () => {
    await workflow.submit(sample("DQ-24101"));
    expect(sample("DQ-24101").prepared_by).toBe("S01");
    expect(workflow.approve(act("DQ-24101", "S01", 1)).status).toBe("approved");
  });

  it("stops at a rejection", async () => {
    await workflow.submit(sample("DQ-24102"));
    expect(workflow.reject(act("DQ-24102", "U01", 1, "too low")).status).toBe("rejected");
    expectError("conflict", () => workflow.approve(act("DQ-24102", "S01", 2)));
  });
});

describe("notes", () => {
  it("are required to approve past a flag, including a flag that does not block", async () => {
    await workflow.submit(sample("DQ-24105")); // extraction confidence 0.62, specialist only
    expectError("invalid", () => workflow.approve(act("DQ-24105", "S01", 1)));
    expectError("invalid", () => workflow.approve(act("DQ-24105", "S01", 1, "  ")));
    expect(workflow.approve(act("DQ-24105", "S01", 1, "checked")).status).toBe("approved");

    await workflow.submit(sample("DQ-24107")); // expired contract price
    workflow.approve(act("DQ-24107", "U01", 1));
    expectError("invalid", () => workflow.approve(act("DQ-24107", "S01", 2)));
  });

  it("are required to reject", async () => {
    await workflow.submit(sample("DQ-24101"));
    expectError("invalid", () => workflow.reject(act("DQ-24101", "S01", 1)));
  });
});

describe("who can act", () => {
  it.each([
    ["another manager", "U03"],
    ["the VP, who is not assigned", "U05"],
    ["a specialist, before the manager", "S01"],
    ["an unknown user", "X99"],
  ])("refuses %s while a manager decision is pending", async (_name, userId) => {
    await workflow.submit(sample("DQ-24102"));
    expectError("forbidden", () => workflow.approve(act("DQ-24102", userId, 1)));
    expectError("forbidden", () => workflow.reject(act("DQ-24102", userId, 1, "no")));
    expect(workflow.get("DQ-24102")).toMatchObject({ status: "pending_manager", version: 1 });
    expect(workflow.history("DQ-24102")).toHaveLength(1);
  });

  it("does not let a manager give the final sign-off", async () => {
    await workflow.submit(sample("DQ-24102"));
    workflow.approve(act("DQ-24102", "U01", 1));
    expectError("forbidden", () => workflow.approve(act("DQ-24102", "U01", 2)));
  });
});

describe("versions", () => {
  it("refuses a double approval", async () => {
    await workflow.submit(sample("DQ-24102"));
    workflow.approve(act("DQ-24102", "U01", 1));
    expectError("conflict", () => workflow.approve(act("DQ-24102", "U01", 1)));
    expect(workflow.history("DQ-24102")).toHaveLength(2);
  });

  it("refuses an approval after someone else rejected", async () => {
    await workflow.submit(sample("DQ-24101"));
    workflow.reject(act("DQ-24101", "S01", 1, "wrong customer"));
    expectError("conflict", () => workflow.approve(act("DQ-24101", "S02", 1)));
    expect(workflow.get("DQ-24101").status).toBe("rejected");
  });

  it("the database itself refuses a write with an old version", async () => {
    const quote = await workflow.submit(sample("DQ-24101"));
    const entry = { at: "t", actor: "S01", action: "approved", statusBefore: quote.status, note: null, changes: null };
    expect(store.update({ ...quote, version: 2 }, 1, entry)).toBe(true);
    expect(store.update({ ...quote, version: 2 }, 1, entry)).toBe(false);
    expect(store.audit("DQ-24101")).toHaveLength(2);
  });
});

describe("duplicates", () => {
  it("creates no second approval request", async () => {
    await workflow.submit(sample("DQ-24102"));
    const copy = await workflow.submit(sample("DQ-24110"));
    expect(copy).toMatchObject({ status: "duplicate", duplicateOf: "DQ-24102", assignedApproverId: null });
    expectError("conflict", () => workflow.approve(act("DQ-24110", "S01", 1)));
  });

  it("returns the same quote when a draft is sent twice", async () => {
    const first = await workflow.submit(sample("DQ-24102"));
    expect(await workflow.submit(sample("DQ-24102"))).toEqual(first);
    expect(stockCalls).toBe(1);
    expect(workflow.history("DQ-24102")).toHaveLength(1);
  });

  it("handles the same draft and its copy arriving at the same moment", async () => {
    const results = await Promise.all(["DQ-24102", "DQ-24102", "DQ-24110"].map((id) => workflow.submit(sample(id))));
    expect(results.map((q) => q.status)).toEqual(["pending_manager", "pending_manager", "duplicate"]);
    expect(workflow.list()).toHaveLength(2);
  });

  it("refuses a known draft ID with different content", async () => {
    await workflow.submit(sample("DQ-24102"));
    await expect(workflow.submit({ ...sample("DQ-24102"), proposed_discount_pct: 5 })).rejects.toMatchObject({ kind: "conflict" });
  });

  it("accepts a corrected discount after a rejection, and the original stays rejected", async () => {
    await workflow.submit(sample("DQ-24102"));
    workflow.reject(act("DQ-24102", "U01", 1, "too much discount"));
    const corrected = await workflow.submit({ ...sample("DQ-24110"), proposed_discount_pct: 10 });
    expect(corrected).toMatchObject({ status: "pending_final", duplicateOf: null });
    expect(workflow.get("DQ-24102").status).toBe("rejected");
  });
});

describe("absent approvers", () => {
  const setAway = (id: string, from: string, to: string) =>
    data.approvers.set(id, { ...data.approvers.get(id)!, outOfOfficeFrom: from, outOfOfficeTo: to });

  it("moves a waiting quote when its approver is out the next day", async () => {
    await workflow.submit(sample("DQ-24102"));
    expect(workflow.reassignAbsent()).toEqual([]);
    setAway("U01", "2026-10-13", "2026-10-14");
    now = new Date("2026-10-13T09:00:00-05:00");
    expect(workflow.reassignAbsent()).toMatchObject([{ draftId: "DQ-24102", assignedApproverId: "U04", version: 2 }]);
    expect(workflow.history("DQ-24102")[1]).toMatchObject({
      actor: "system",
      action: "reassigned",
      changes: { assignedApproverId: { before: "U01", after: "U04" } },
    });
    // It has been waiting since it was routed. The move must not hide that.
    expect(workflow.get("DQ-24102").waitingSince).toBe("2026-10-12T14:30:00.000Z");
  });

  it("flags a quote when nobody is available, and assigns it later", async () => {
    setAway("U05", "2026-10-12", "2026-10-12");
    const quote = await workflow.submit(sample("DQ-24104"));
    expect(quote).toMatchObject({ status: "pending_manager", assignedApproverId: null });
    expect(quote.flags[0]?.reason).toContain("no available approver");
    now = new Date("2026-10-13T09:00:00-05:00");
    expect(workflow.reassignAbsent()[0]?.assignedApproverId).toBe("U05");
  });
});

describe("bad drafts", () => {
  it("cannot be approved without a price, only rejected", async () => {
    const draft = sample("DQ-24101");
    draft.lines[0]!.part_number = "NOPE";
    expect(await workflow.submit(draft)).toMatchObject({ status: "pending_data_check", totals: null, requiredLevel: null });
    expectError("invalid", () => workflow.approve(act("DQ-24101", "S01", 1, "looks fine")));
    expect(workflow.reject(act("DQ-24101", "S01", 1, "unknown part")).status).toBe("rejected");
  });

  it.each([[null], [{}], [{ draft_id: "D", rfq_id: "", customer_id: "C", lines: [] }],
    [{ draft_id: "D", rfq_id: "R", customer_id: "C" }], [{ draft_id: "D", rfq_id: "R", customer_id: "C", lines: [null] }]])(
    "refuses a draft that cannot be identified: %j",
    async (input) => {
      await expect(workflow.submit(input)).rejects.toMatchObject({ kind: "invalid" });
    },
  );
});

describe("audit log", () => {
  it("records who, what, when, and status before and after", async () => {
    await workflow.submit(sample("DQ-24102"));
    now = new Date("2026-10-12T10:00:00-05:00");
    workflow.approve(act("DQ-24102", "U01", 1, "ok for this customer"));
    expect(workflow.history("DQ-24102")).toMatchObject([
      { actor: "system", action: "routed", at: "2026-10-12T14:30:00.000Z", statusBefore: null, statusAfter: "pending_manager" },
      {
        actor: "U01", action: "approved", at: "2026-10-12T15:00:00.000Z", version: 2,
        statusBefore: "pending_manager", statusAfter: "pending_final", note: "ok for this customer",
      },
    ]);
  });

  it("cannot be changed or deleted", async () => {
    await workflow.submit(sample("DQ-24101"));
    expect(() => store.db.exec("UPDATE audit_log SET actor = 'someone'")).toThrow("append-only");
    expect(() => store.db.exec("DELETE FROM audit_log")).toThrow("append-only");
  });

  it("saves nothing if the audit entry cannot be written", async () => {
    await workflow.submit(sample("DQ-24101"));
    store.db.exec("CREATE TRIGGER fail BEFORE INSERT ON audit_log BEGIN SELECT RAISE(ABORT, 'disk full'); END");
    expect(() => workflow.approve(act("DQ-24101", "S01", 1))).toThrow("disk full");
    expect(workflow.get("DQ-24101")).toMatchObject({ status: "pending_final", version: 1 });
  });
});
