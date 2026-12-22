import type { Rules } from "./config.ts";

export type StockResult =
  | { kind: "found"; warehouses: Record<string, number>; asOf: Date }
  | { kind: "not_found" }
  /** The API answered, but the data for this part is missing or malformed. */
  | { kind: "unreadable" }
  /** No usable answer from the API, either after all attempts or because a retry would not help. */
  | { kind: "unavailable" };

export type StockLookup = (partNumbers: string[]) => Promise<Map<string, StockResult>>;

/** The final result of one lookup, after any retries. For monitoring. */
export interface StockCall {
  attempts: number;
  /** Includes the waits between attempts. */
  durationMs: number;
  /** The last problem, such as "http_503" or "timeout". Null when the lookup worked. */
  error: string | null;
}

const MAX_PARTS_PER_CALL = 50; // limit in stock_api.md

/** Often temporary. stock_api.md only documents 503; the others usually come from a busy server or a proxy. */
const RETRYABLE_STATUSES = [429, 500, 502, 503, 504];

type Sleep = (ms: number) => Promise<void>;
const realSleep: Sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Read-only client for the stock API. It never throws: a failed lookup becomes
 * "unavailable", so the quote is flagged and processing continues.
 *
 * It uses the multi-part endpoint, so a quote normally needs one call instead
 * of one per line.
 */
export function createStockClient(
  baseUrl: string,
  settings: Rules["stock"],
  onCall: (call: StockCall) => void = () => {},
  sleep: Sleep = realSleep,
): StockLookup {
  return async (partNumbers) => {
    const unique = [...new Set(partNumbers)];
    const results = new Map<string, StockResult>();
    for (let i = 0; i < unique.length; i += MAX_PARTS_PER_CALL) {
      const chunk = unique.slice(i, i + MAX_PARTS_PER_CALL);
      const query = chunk.map(encodeURIComponent).join(",");
      const startedAt = performance.now();
      const { body, attempts, error } = await getWithRetry(`${baseUrl}/v1/stock?part_numbers=${query}`, settings, sleep);
      onCall({ attempts, durationMs: performance.now() - startedAt, error });
      for (const part of chunk) {
        results.set(part, body === null ? { kind: "unavailable" } : readPart(body, part));
      }
    }
    return results;
  };
}

/** `body` is null when there is no usable answer, and `error` says why. */
async function getWithRetry(
  url: string,
  settings: Rules["stock"],
  sleep: Sleep,
): Promise<{ body: any; attempts: number; error: string | null }> {
  for (let attempt = 1; ; attempt++) {
    let retryAfterMs = 0;
    let problem: string;
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(settings.timeoutMs) });
      if (response.ok) return { body: await response.json(), attempts: attempt, error: null };
      problem = `http_${response.status}`;
      // Anything else, such as a 404 or 400, would give the same answer again.
      if (!RETRYABLE_STATUSES.includes(response.status)) return { body: null, attempts: attempt, error: problem };
      retryAfterMs = await readRetryAfterMs(response);
    } catch (error) {
      // A malformed body will not improve on retry. Timeouts and dropped connections might.
      if (error instanceof SyntaxError) return { body: null, attempts: attempt, error: "bad_json" };
      problem = (error as Error)?.name === "TimeoutError" ? "timeout" : "connection";
    }
    if (attempt >= settings.maxAttempts) return { body: null, attempts: attempt, error: problem };
    const backoffMs = settings.backoffBaseMs * 2 ** (attempt - 1);
    await sleep(Math.min(Math.max(backoffMs, retryAfterMs), settings.maxBackoffMs));
  }
}

async function readRetryAfterMs(response: Response): Promise<number> {
  const body: any = await response.json().catch(() => null);
  const seconds = body?.retry_after_seconds;
  return typeof seconds === "number" && seconds > 0 ? seconds * 1000 : 0;
}

function readPart(body: any, partNumber: string): StockResult {
  if (Array.isArray(body?.not_found) && body.not_found.includes(partNumber)) return { kind: "not_found" };
  const item = Array.isArray(body?.items)
    ? body.items.find((i: any) => i?.part_number === partNumber)
    : undefined;
  const asOf = new Date(item?.as_of ?? NaN);
  const quantities = Object.values(item?.warehouses ?? {});
  const readable =
    !Number.isNaN(asOf.getTime()) &&
    quantities.length > 0 &&
    quantities.every((q) => typeof q === "number" && Number.isFinite(q) && q >= 0);
  return readable ? { kind: "found", warehouses: item.warehouses, asOf } : { kind: "unreadable" };
}
