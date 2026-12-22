import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApi } from "../src/api.ts";
import { loadRules } from "../src/config.ts";
import { Monitor } from "../src/monitoring.ts";
import { loadReferenceData } from "../src/referenceData.ts";
import { Store, type Quote } from "../src/store.ts";
import { sendToCustomer } from "../src/stubs.ts";
import { Workflow } from "../src/workflow.ts";
import { DATA_PACK, sampleDrafts } from "./helpers.ts";

let now: Date;
let server: Server;
let store: Store;
let refreshedAt: Date;
let exportLoaded: boolean;
let exportedAt: Date;
let logs: { level: string; event: string; [field: string]: unknown }[];

beforeEach(async () => {
  now = new Date("2026-10-12T09:30:00-05:00");
  const data = loadReferenceData(`${DATA_PACK}/reporting_db`);
  store = new Store(":memory:");
  refreshedAt = new Date();
  exportLoaded = true;
  exportedAt = new Date("2026-10-12T02:00:00-05:00");
  logs = [];
  const workflow = new Workflow({
    store,
    rules: loadRules(),
    clock: () => now,
    data: () => data,
    stock: async (parts) =>
      new Map(parts.map((p) => [p, { kind: "found" as const, warehouses: { DAL: 1000 }, asOf: now }])),
  });
  for (const draft of sampleDrafts()) await workflow.submit(draft);
  const monitor = new Monitor({
    store,
    clock: () => now,
    refreshState: () => ({ exportedAt, lastLoadOk: exportLoaded, completedAt: refreshedAt }),
    log: (level, event, fields) => void logs.push({ level, event, ...fields }),
  });
  server = createApi(workflow, () => now, monitor).listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
});
afterEach(() => void server.close());

async function call(method: string, path: string, user: string | null, body?: unknown) {
  const response = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}${path}`, {
    method,
    headers: { "Content-Type": "application/json", ...(user ? { "X-User-Id": user } : {}) },
    body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
  });
  return { status: response.status, body: (await response.json()) as any };
}

describe("listing", () => {
  it("lists all quotes", async () => {
    const { status, body } = await call("GET", "/quotes", "S01");
    expect(status).toBe(200);
    expect(body.quotes).toHaveLength(10);
  });

  it("gives an approver their own queue, with the waiting time", async () => {
    now = new Date("2026-10-12T10:15:00-05:00");
    const { body } = await call("GET", "/quotes?assigned_to=U01", "U01");
    expect(body.quotes.map((q: any) => [q.draft_id, q.waiting_minutes])).toEqual([["DQ-24102", 45], ["DQ-24107", 45]]);

    await call("POST", "/quotes/DQ-24102/approve", "U01", { version: 1 });
    const after = await call("GET", "/quotes?assigned_to=U01", "U01");
    expect(after.body.quotes.map((q: any) => q.draft_id)).toEqual(["DQ-24107"]);
  });

  it("filters by status and refuses an unknown one", async () => {
    const { body } = await call("GET", "/quotes?status=duplicate", "S01");
    expect(body.quotes.map((q: any) => q.draft_id)).toEqual(["DQ-24110"]);
    expect((await call("GET", "/quotes?status=waiting", "S01")).status).toBe(400);
  });

  it("shows one quote with its audit log", async () => {
    const { body } = await call("GET", "/quotes/DQ-24107", "U01");
    expect(body).toMatchObject({ net_total: 456.54, effective_discount_pct: 15.38, audit: [{ actor: "system", action: "routed" }] });
    expect(body.lines[2]).toMatchObject({ list_price: 46, unit_price: 39.1, price_source: "contract" });
    expect((await call("GET", "/quotes/NOPE", "U01")).status).toBe(404);
  });
});

describe("decisions", () => {
  it("manager, then specialist, and the email stays a stub", async () => {
    const first = await call("POST", "/quotes/DQ-24102/approve", "U01", { version: 1 });
    expect(first).toMatchObject({ status: 200, body: { status: "pending_final", version: 2 } });
    expect(first.body.customer_email).toBeUndefined();
    const last = await call("POST", "/quotes/DQ-24102/approve", "S01", { version: 2 });
    expect(last.body).toMatchObject({ status: "approved", waiting_minutes: 0, customer_email: { sent: false } });
  });

  it("a double or old approval gets a 409", async () => {
    await call("POST", "/quotes/DQ-24102/approve", "U01", { version: 1 });
    expect((await call("POST", "/quotes/DQ-24102/approve", "U01", { version: 1 })).status).toBe(409);
  });

  it("two approvals at the same moment: one succeeds, one gets a 409", async () => {
    const both = await Promise.all(["S01", "S02"].map((u) => call("POST", "/quotes/DQ-24101/approve", u, { version: 1 })));
    expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
  });

  it("rejects with a reason", async () => {
    expect((await call("POST", "/quotes/DQ-24102/reject", "U01", { version: 1 })).status).toBe(400);
    const { body } = await call("POST", "/quotes/DQ-24102/reject", "U01", { version: 1, note: "too low" });
    expect(body.status).toBe("rejected");
  });
});

describe("entering approved quotes in SAP", () => {
  const approved = async () =>
    (await call("GET", "/quotes?status=approved", "S01")).body.quotes.map((q: any) => [q.draft_id, q.waiting_minutes]);

  it("lists approved quotes until a specialist marks them as uploaded", async () => {
    expect(await approved()).toEqual([]);
    await call("POST", "/quotes/DQ-24101/approve", "S01", { version: 1 });
    now = new Date("2026-10-12T10:00:00-05:00");
    expect(await approved()).toEqual([["DQ-24101", 30]]);

    const result = await call("POST", "/quotes/DQ-24101/mark-uploaded", "S02", { version: 2, note: "SAP 4500012345" });
    expect(result).toMatchObject({ status: 200, body: { status: "uploaded", version: 3, waiting_minutes: null } });
    expect(await approved()).toEqual([]);
    expect((await call("GET", "/quotes/DQ-24101", "S01")).body.audit.at(-1)).toMatchObject({
      actor: "S02", action: "marked_uploaded", statusBefore: "approved", statusAfter: "uploaded", note: "SAP 4500012345",
    });
  });

  it("refuses quotes that are not approved, and marking twice", async () => {
    expect((await call("POST", "/quotes/DQ-24101/mark-uploaded", "S01", { version: 1 })).status).toBe(409);
    await call("POST", "/quotes/DQ-24101/approve", "S01", { version: 1 });
    await call("POST", "/quotes/DQ-24101/mark-uploaded", "S01", { version: 2 });
    for (const version of [2, 3]) {
      expect((await call("POST", "/quotes/DQ-24101/mark-uploaded", "S01", { version })).status).toBe(409);
    }
  });

  it("is only for specialists, and an uploaded quote cannot be approved or rejected", async () => {
    await call("POST", "/quotes/DQ-24101/approve", "S01", { version: 1 });
    expect((await call("POST", "/quotes/DQ-24101/mark-uploaded", "U01", { version: 2 })).status).toBe(403);
    await call("POST", "/quotes/DQ-24101/mark-uploaded", "S01", { version: 2 });
    expect((await call("POST", "/quotes/DQ-24101/approve", "S01", { version: 3 })).status).toBe(409);
    expect((await call("POST", "/quotes/DQ-24101/reject", "S01", { version: 3, note: "x" })).status).toBe(409);
  });
});

describe("refused requests", () => {
  it.each<[string, number, string | null, unknown]>([
    ["no user", 401, null, { version: 1 }],
    ["an unknown user", 403, "X99", { version: 1 }],
    ["a manager who is not assigned", 403, "U03", { version: 1 }],
    ["no version", 400, "U01", {}],
    ["no body", 400, "U01", undefined],
    ["a version sent as text", 400, "U01", { version: "1" }],
    ["a note that is not text", 400, "U01", { version: 1, note: 5 }],
    ["a body that is not JSON", 400, "U01", "{oops"],
  ])("%s gets a %d", async (_name, status, user, body) => {
    const result = await call("POST", "/quotes/DQ-24102/approve", user, body);
    expect(result.status).toBe(status);
    expect(typeof result.body.error).toBe("string");
    expect((await call("GET", "/quotes/DQ-24102", "S01")).body.version).toBe(1);
  });

  it("does not list quotes without a user", async () => {
    expect((await call("GET", "/quotes", null)).status).toBe(401);
  });
});

describe("stubs", () => {
  it("editing answers 501 and changes nothing", async () => {
    expect((await call("PATCH", "/quotes/DQ-24102", "S01", { proposed_discount_pct: 1 })).status).toBe(501);
    expect((await call("GET", "/quotes/DQ-24102", "S01")).body).toMatchObject({ version: 1, proposed_discount_pct: 18 });
  });

  it("the email stub refuses a quote that is not approved", () => {
    expect(() => sendToCustomer({ draftId: "DQ-1", status: "pending_final" } as Quote)).toThrow("only approved quotes");
  });
});

describe("monitoring", () => {
  const metrics = async () => {
    const response = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/metrics`);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("version=0.0.4");
    return (await response.text()).split("\n");
  };

  it("reports health without a user", async () => {
    expect(await call("GET", "/health", null)).toMatchObject({ status: 200, body: { status: "ok" } });
  });

  it("is degraded when the export or the refresh is old, and down without a database", async () => {
    refreshedAt = new Date(Date.now() - 31 * 60_000);
    expect(await call("GET", "/health", null)).toMatchObject({
      status: 200, body: { status: "degraded", checks: { export: { ok: true }, refresh: { ok: false } } },
    });
    refreshedAt = new Date();
    exportLoaded = false;
    expect((await call("GET", "/health", null)).body.status).toBe("degraded");
    exportLoaded = true;
    exportedAt = new Date("2026-10-11T02:00:00-05:00"); // the sample export, 31.5 hours old
    expect((await call("GET", "/health", null)).body.checks.export.ok).toBe(false);
    store.close();
    expect(await call("GET", "/health", null)).toMatchObject({ status: 503, body: { status: "down" } });
  });

  it("measures the current wait, then the finished one", async () => {
    now = new Date("2026-10-12T14:30:00-05:00"); // 5 hours later
    const queue = '{status="pending_manager",waiting_for="U01"}';
    expect(await metrics()).toEqual(expect.arrayContaining([
      `quote_approval_quotes_waiting${queue} 2`,
      `quote_approval_oldest_wait_seconds${queue} 18000`,
    ]));

    await call("POST", "/quotes/DQ-24102/approve", "U01", { version: 1 });
    expect(await metrics()).toEqual(expect.arrayContaining([
      `quote_approval_quotes_waiting${queue} 1`,
      'quote_approval_wait_seconds_bucket{status="pending_manager",le="14400"} 0',
      'quote_approval_wait_seconds_bucket{status="pending_manager",le="21600"} 1',
      'quote_approval_wait_seconds_count{status="pending_manager"} 1',
      'quote_approval_actions_total{action="approved"} 1',
    ]));
  });

  it("does not restart a wait when the status stays the same", async () => {
    const quote = store.get("DQ-24102")!;
    store.transaction(() => store.update({ ...quote, version: 2, assignedApproverId: null }, 1, {
      at: "2026-10-12T17:30:00.000Z", actor: "system", action: "reassigned",
      statusBefore: quote.status, note: null, changes: null,
    }));
    const lines = await metrics();
    expect(lines).toContain('quote_approval_quotes_waiting{status="pending_manager",waiting_for="none"} 1');
    expect(lines.some((l) => l.startsWith("quote_approval_wait_seconds_count"))).toBe(false);
  });

  it("counts stock results and retries", async () => {
    store.recordStockCall(now, { attempts: 2, durationMs: 500, error: null });
    store.recordStockCall(now, { attempts: 4, durationMs: 1500, error: "http_503" });
    expect(await metrics()).toEqual(expect.arrayContaining([
      'quote_approval_stock_calls_total{result="ok"} 1',
      'quote_approval_stock_calls_total{result="http_503"} 1',
      "quote_approval_stock_retries_total 4",
      "quote_approval_stock_call_duration_seconds_sum 2",
    ]));
  });

  it("counts and logs requests by route, with IDs but no customer data", async () => {
    await call("POST", "/quotes/DQ-24102/approve", "U01", { version: 9, note: "private note" });
    await call("GET", "/quotes", "secret-value");
    expect(await metrics()).toEqual(expect.arrayContaining([
      'quote_approval_http_requests_total{method="POST",route="/quotes/:id/approve",status="409"} 1',
      'quote_approval_http_requests_total{method="GET",route="unmatched",status="403"} 1',
    ]));
    expect(logs[0]).toMatchObject({ event: "request", status: 409, user_id: "U01", quote_id: "DQ-24102" });
    expect(JSON.stringify(logs)).not.toMatch(/private note|secret-value/);
  });
});
