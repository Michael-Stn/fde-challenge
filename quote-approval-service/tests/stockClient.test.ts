import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { createStockClient, type StockCall } from "../src/stockClient.ts";

type Reply = (res: ServerResponse) => void;

const json = (status: number, body: unknown): Reply => (res) => {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
};
const hang: Reply = () => {};
const drop: Reply = (res) => res.destroy();
const down = json(503, { error: "service_unavailable", retry_after_seconds: 2 });
const item = (part: string) => ({ part_number: part, warehouses: { DAL: 5, PHX: 0 }, as_of: "2026-10-12T08:00:00-05:00" });
const ok = json(200, { items: [item("A")], not_found: [] });

let server: Server | undefined;
afterEach(() => {
  server?.closeAllConnections();
  server?.close();
});

/** A real HTTP server that gives one scripted reply per request and repeats the last one. */
async function start(...replies: Reply[]) {
  const urls: string[] = [];
  const waits: number[] = [];
  const calls: StockCall[] = [];
  server = createServer((req, res) => {
    urls.push(req.url!);
    replies[Math.min(urls.length, replies.length) - 1]!(res);
  });
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
  const lookup = createStockClient(
    `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    { timeoutMs: 100, maxAttempts: 4, backoffBaseMs: 250, maxBackoffMs: 5000 },
    (call) => void calls.push(call),
    async (ms) => void waits.push(ms),
  );
  return { lookup, urls, waits, calls };
}

describe("stock client", () => {
  it.each([
    ["success after a retry", [down, ok], 2, null],
    ["retries used up", [down], 4, "http_503"],
    ["an error that is not retried", [json(404, {})], 1, "http_404"],
    ["timeouts", [hang], 4, "timeout"],
    ["dropped connections", [drop], 4, "connection"],
    ["a broken body", [(res: ServerResponse) => void res.end("{")], 1, "bad_json"],
  ])("reports %s for monitoring", async (_name, replies, attempts, error) => {
    const { lookup, calls } = await start(...replies);
    await lookup(["A"]);
    expect(calls).toEqual([{ attempts, error, durationMs: expect.any(Number) }]);
  });

  it("reads found and not found parts in one call", async () => {
    const { lookup, urls } = await start(json(200, { items: [item("A")], not_found: ["B"] }));
    const result = await lookup(["A", "B", "A"]);
    expect(result.get("A")).toEqual({
      kind: "found",
      warehouses: { DAL: 5, PHX: 0 },
      asOf: new Date("2026-10-12T13:00:00Z"),
    });
    expect(result.get("B")).toEqual({ kind: "not_found" }); // and it is not asked for again
    expect(urls).toEqual(["/v1/stock?part_numbers=A,B"]);
  });

  it("retries a 503, waiting as long as the API asks", async () => {
    const { lookup, urls, waits } = await start(down, ok);
    expect((await lookup(["A"])).get("A")?.kind).toBe("found");
    expect(urls).toHaveLength(2);
    expect(waits).toEqual([2000]);
  });

  it("doubles the wait when the API gives no hint", async () => {
    const { lookup, waits } = await start(json(503, {}));
    await lookup(["A"]);
    expect(waits).toEqual([250, 500, 1000]);
  });

  it("limits a very long retry hint", async () => {
    const { lookup, waits } = await start(json(503, { retry_after_seconds: 3600 }), ok);
    await lookup(["A"]);
    expect(waits).toEqual([5000]);
  });

  it("retries after a timeout", async () => {
    const { lookup, urls } = await start(hang, ok);
    expect((await lookup(["A"])).get("A")?.kind).toBe("found");
    expect(urls).toHaveLength(2);
  });

  it("retries after a dropped connection", async () => {
    const { lookup } = await start(drop, ok);
    expect((await lookup(["A"])).get("A")?.kind).toBe("found");
  });

  it("gives up after the last attempt without throwing", async () => {
    const { lookup, urls } = await start(down);
    expect((await lookup(["A"])).get("A")).toEqual({ kind: "unavailable" });
    expect(urls).toHaveLength(4);
  });

  it.each([429, 500, 502, 503, 504])("retries a %d, up to 4 attempts", async (status) => {
    const { lookup, urls, waits } = await start(json(status, { error: "x" }));
    expect((await lookup(["A"])).get("A")).toEqual({ kind: "unavailable" });
    expect(urls).toHaveLength(4);
    expect(waits).toEqual([250, 500, 1000]);
  });

  it.each([400, 401, 403, 404])("does not retry a %d", async (status) => {
    const { lookup, urls, waits } = await start(json(status, { error: "x" }));
    expect((await lookup(["A"])).get("A")).toEqual({ kind: "unavailable" });
    expect(urls).toHaveLength(1);
    expect(waits).toEqual([]);
  });

  it.each([
    ["part left out of the answer", { items: [], not_found: [] }],
    ["no reading time", { items: [{ ...item("A"), as_of: undefined }] }],
    ["negative quantity", { items: [{ ...item("A"), warehouses: { DAL: -1 } }] }],
    ["no warehouses", { items: [{ ...item("A"), warehouses: {} }] }],
  ])("marks as unreadable: %s", async (_name, body) => {
    const { lookup } = await start(json(200, body));
    expect((await lookup(["A"])).get("A")).toEqual({ kind: "unreadable" });
  });

  it("splits requests at the 50-part limit", async () => {
    const { lookup, urls } = await start(json(200, { items: [], not_found: [] }));
    await lookup(Array.from({ length: 51 }, (_, i) => `P${i}`));
    expect(urls.map((u) => u.split(",").length)).toEqual([50, 1]);
  });
});
