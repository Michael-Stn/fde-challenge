import { beforeEach, describe, expect, it } from "vitest";
import { loadRules, type Rules } from "../src/config.ts";
import { priceQuote } from "../src/pricing.ts";
import { loadReferenceData, type ReferenceData } from "../src/referenceData.ts";
import { Store } from "../src/store.ts";
import { Workflow, WorkflowError } from "../src/workflow.ts";
import { DATA_PACK, sampleDrafts, TODAY } from "./helpers.ts";

let now: Date;
let data: ReferenceData;
let rules: Rules;
let store: Store;
let workflow: Workflow;

beforeEach(() => {
  now = new Date("2026-10-12T09:30:00-05:00");
  data = loadReferenceData(`${DATA_PACK}/reporting_db`);
  rules = loadRules();
  store = new Store(":memory:");
  workflow = new Workflow({
    store,
    rules,
    clock: () => now,
    data: () => data,
    stock: async (parts) =>
      new Map(parts.map((p) => [p, { kind: "found" as const, warehouses: { DAL: 1000 }, asOf: now }])),
  });
});

const submit = (id: string) => workflow.submit(sampleDrafts().find((d) => d.draft_id === id)!);
const approve = (draftId: string, userId: string, version: number, note?: string) =>
  workflow.approve({ draftId, userId, version, note });

function refusal(action: () => unknown): string {
  try {
    action();
  } catch (error) {
    expect(error).toBeInstanceOf(WorkflowError);
    expect((error as WorkflowError).kind).toBe("conflict");
    return (error as Error).message;
  }
  throw new Error("expected the approval to be refused");
}

/**
 * Editing is a stub, so this imitates one: it changes the discount and the version but does not
 * restart the approvals. `reprice` says whether the edit also updated the stored totals.
 */
function editDiscount(id: string, pct: number, reprice: boolean) {
  const quote = workflow.get(id);
  const draft = { ...quote.draft, proposed_discount_pct: pct };
  const totals = reprice ? priceQuote(draft, data, TODAY).totals : quote.totals;
  store.transaction(() => store.update({ ...quote, draft, totals, version: quote.version + 1 }, quote.version, {
    at: now.toISOString(), actor: "S02", action: "edited", statusBefore: quote.status, note: null, changes: null,
  }));
}

describe("a quote edited during the specialist's review", () => {
  beforeEach(async () => {
    await submit("DQ-24102"); // 18%
    approve("DQ-24102", "U01", 1); // version 2, pending_final
  });

  it("refuses the version the specialist was looking at", () => {
    editDiscount("DQ-24102", 24, true);
    expect(refusal(() => approve("DQ-24102", "S01", 2))).toContain("version 3, not 2");
  });

  it.each([true, false])("refuses the new version too, if the manager approved other numbers (totals updated: %s)", (reprice) => {
    editDiscount("DQ-24102", 24, reprice);
    refusal(() => approve("DQ-24102", "S01", 3));
    expect(workflow.get("DQ-24102")).toMatchObject({ status: "pending_manager", version: 4, assignedApproverId: "U01" });

    approve("DQ-24102", "U01", 4);
    expect(approve("DQ-24102", "S01", 5).status).toBe("approved");
  });

  it("goes to the VP if the new discount needs it", () => {
    editDiscount("DQ-24102", 30, false);
    expect(refusal(() => approve("DQ-24102", "S01", 3))).toContain("was $132.46 at 18.00% discount, now $113.08 at 30.00% discount");
    expect(workflow.get("DQ-24102")).toMatchObject({ status: "pending_manager", requiredLevel: "vp_sales", assignedApproverId: "U05" });
  });

  it("still needs a new review when the edit lowers the discount", () => {
    editDiscount("DQ-24102", 10, false);
    refusal(() => approve("DQ-24102", "S01", 3));
    expect(workflow.get("DQ-24102")).toMatchObject({ status: "pending_final", requiredLevel: "specialist", assignedApproverId: null });
    expect(approve("DQ-24102", "S01", 4).status).toBe("approved");
  });
});

describe("numbers that change without an edit", () => {
  it("a list price changed in a new export", async () => {
    await submit("DQ-24101");
    data.products.set("RL104165", { ...data.products.get("RL104165")!, listPriceCents: 1_000 });
    refusal(() => approve("DQ-24101", "S01", 1));
    expect(workflow.get("DQ-24101")).toMatchObject({ status: "pending_final", version: 2 });
    expect(approve("DQ-24101", "S01", 2).status).toBe("approved");
  });

  it("a contract expired while the quote was waiting", async () => {
    await submit("DQ-24109");
    approve("DQ-24109", "S01", 1, "part confirmed");
    now = new Date("2027-01-04T09:00:00-06:00");
    refusal(() => approve("DQ-24109", "U04", 2));
    // There is a new flag, so the earlier note no longer covers everything.
    const quote = workflow.get("DQ-24109");
    expect(quote.flagsCleared).toBe(false);
    expect(quote.flags.some((f) => f.reason.includes("contract price expired on 2026-12-31"))).toBe(true);
  });

  it("a threshold changed", async () => {
    await submit("DQ-24101"); // 8%
    rules.approval.specialistMaxDiscountPct = 5;
    refusal(() => approve("DQ-24101", "S01", 1));
    expect(workflow.get("DQ-24101")).toMatchObject({ status: "pending_manager", assignedApproverId: "U01" });
  });

  it("does not repeat a data check that was already done", async () => {
    await submit("DQ-24109"); // extraction confidence 0.79
    approve("DQ-24109", "S01", 1, "part confirmed");
    data.products.set("RL134741", { ...data.products.get("RL134741")!, listPriceCents: 1_950 });
    refusal(() => approve("DQ-24109", "U04", 2));
    expect(workflow.get("DQ-24109")).toMatchObject({ status: "pending_manager", flagsCleared: true });
  });
});

it("records the change in the audit log with the values before and after", async () => {
  await submit("DQ-24102");
  approve("DQ-24102", "U01", 1);
  editDiscount("DQ-24102", 30, false);
  refusal(() => approve("DQ-24102", "S01", 3));
  expect(workflow.history("DQ-24102").at(-1)).toMatchObject({
    actor: "system",
    action: "repriced",
    note: "change found when S01 tried to approve",
    statusBefore: "pending_final",
    statusAfter: "pending_manager",
    changes: {
      totals: { before: { netTotalCents: 13_246 }, after: { netTotalCents: 11_308 } },
      requiredLevel: { before: "regional_manager", after: "vp_sales" },
      assignedApproverId: { before: "U01", after: "U05" },
    },
  });
});

it("a rejection is not held up by a price change", async () => {
  await submit("DQ-24101");
  data.products.set("RL104165", { ...data.products.get("RL104165")!, listPriceCents: 1_000 });
  expect(workflow.reject({ draftId: "DQ-24101", userId: "S01", version: 1, note: "no longer needed" }).status).toBe("rejected");
});
