import { hoursBetween, type Clock } from "./clock.ts";
import type { Log } from "./logger.ts";
import { STATUSES, type Store } from "./store.ts";

/** Can be within the 36-hour policy limit and still mean that last night's refresh did not run. */
export const NIGHTLY_HOURS = 24;
/** Two missed runs of the 15-minute refresh. */
const MAX_REFRESH_AGE_MINUTES = 30;

const HOUR = 3600;
const WAIT_BUCKETS = [0.25, 0.5, 1, 2, 4, 6, 8, 24, 72].map((h) => h * HOUR);
const HTTP_BUCKETS = [0.01, 0.05, 0.1, 0.5, 1, 5];

export interface RefreshState {
  /** When the export was produced. Null when its metadata could not be read. */
  exportedAt: Date | null;
  /** False when the latest attempt failed and the previous export is still in use. */
  lastLoadOk: boolean;
  /** Real time, not APP_NOW, because this checks that the process is still working. */
  completedAt: Date | null;
}

export interface MonitorDeps {
  store: Store;
  clock: Clock;
  refreshState: () => RefreshState;
  log: Log;
}

type Labels = Record<string, string>;

/** Builds GET /health and GET /metrics. It only reads quotes, and never changes them. */
export class Monitor {
  readonly log: Log;
  readonly #deps: MonitorDeps;
  /** Since the server started. Everything else comes from the database and survives a restart. */
  readonly #requests = new Map<string, { labels: Labels; count: number }>();
  readonly #latency = new Map<string, { labels: Labels; histogram: Histogram }>();

  constructor(deps: MonitorDeps) {
    this.#deps = deps;
    this.log = deps.log;
  }

  recordRequest(method: string, route: string, status: number, seconds: number): void {
    const labels = { method, route, status: String(status) };
    const key = JSON.stringify(labels);
    const entry = this.#requests.get(key) ?? { labels, count: 0 };
    entry.count++;
    this.#requests.set(key, entry);

    const routeKey = `${method} ${route}`;
    const latency = this.#latency.get(routeKey) ?? { labels: { method, route }, histogram: new Histogram(HTTP_BUCKETS) };
    latency.histogram.observe(seconds);
    this.#latency.set(routeKey, latency);
  }

  /**
   * "down" only when the database cannot be read. Old data is "degraded": the service
   * still works and flags those quotes, and a restart would not fix it.
   */
  health() {
    const { store, clock, refreshState, log } = this.#deps;
    let database = true;
    try {
      store.ping();
    } catch (error) {
      database = false;
      log("error", "database_check_failed", { message: (error as Error).message });
    }
    const { exportedAt, lastLoadOk, completedAt } = refreshState();
    const exportAge = exportedAt && hoursBetween(exportedAt, clock());
    const refreshAge = completedAt && hoursBetween(completedAt, new Date()) * 60;
    const exportOk = lastLoadOk && exportAge !== null && exportAge <= NIGHTLY_HOURS;
    const refreshOk = refreshAge !== null && refreshAge <= MAX_REFRESH_AGE_MINUTES;
    return {
      status: !database ? "down" : exportOk && refreshOk ? "ok" : "degraded",
      checks: {
        database: { ok: database },
        export: { ok: exportOk, age_hours: exportAge && Math.round(exportAge * 10) / 10, last_load_ok: lastLoadOk },
        refresh: { ok: refreshOk, minutes_since_last: refreshAge && Math.round(refreshAge) },
      },
    };
  }

  /** Prometheus text format. */
  metrics(): string {
    const { store, clock, refreshState } = this.#deps;
    const out = new Output();
    const now = clock().getTime();
    const age = (at: string) => Math.max(0, (now - Date.parse(at)) / 1000);

    const groups = store.quoteGroups();
    out.metric("quotes", "gauge", "Quotes by current status.");
    for (const status of STATUSES) {
      const count = groups.filter((g) => g.status === status).reduce((sum, g) => sum + g.count, 0);
      out.sample("quotes", { status }, count);
    }

    // "none" means that a manager or VP is needed and nobody is available.
    const waiting = groups
      .filter((g) => g.status.startsWith("pending_") || g.status === "approved")
      .map((g) => ({ ...g, labels: {
        status: g.status,
        waiting_for: g.status === "pending_manager" ? g.approverId ?? "none" : "specialists",
      } }));
    // Quotes in a specialist status can still carry the manager's ID, so groups are merged by label.
    const queues = new Map<string, { labels: Labels; count: number; oldest: number }>();
    for (const g of waiting) {
      const key = JSON.stringify(g.labels);
      const queue = queues.get(key) ?? { labels: g.labels, count: 0, oldest: 0 };
      queue.count += g.count;
      queue.oldest = Math.max(queue.oldest, age(g.oldestSince));
      queues.set(key, queue);
    }
    out.metric("quotes_waiting", "gauge", "Quotes waiting for a person now.");
    for (const q of queues.values()) out.sample("quotes_waiting", q.labels, q.count);
    out.metric("oldest_wait_seconds", "gauge", "Longest current wait, in clock time.");
    for (const q of queues.values()) out.sample("oldest_wait_seconds", q.labels, q.oldest);

    out.metric("quotes_flagged", "gauge", "Quotes that have at least one review flag.");
    out.sample("quotes_flagged", {}, store.flaggedCount());

    out.metric("actions_total", "counter", "Entries in the audit log, by action.");
    for (const { action, count } of store.actionCounts()) out.sample("actions_total", { action }, count);

    out.metric("wait_seconds", "histogram", "Finished waits, by the status the quote waited in, in clock time.");
    for (const [status, histogram] of finishedWaits(store)) out.histogram("wait_seconds", { status }, histogram);

    const calls = store.stockCallStats();
    out.metric("stock_calls_total", "counter", "Stock lookups by final result, after any retries.");
    for (const c of calls) out.sample("stock_calls_total", { result: c.error ?? "ok" }, c.calls);
    out.metric("stock_retries_total", "counter", "Extra attempts made by stock lookups.");
    out.sample("stock_retries_total", {}, calls.reduce((sum, c) => sum + c.attempts - c.calls, 0));
    out.metric("stock_call_duration_seconds", "summary", "Time per stock lookup, including retries and backoff.");
    out.sample("stock_call_duration_seconds_sum", {}, calls.reduce((sum, c) => sum + c.durationMs, 0) / 1000);
    out.sample("stock_call_duration_seconds_count", {}, calls.reduce((sum, c) => sum + c.calls, 0));

    const { exportedAt, lastLoadOk, completedAt } = refreshState();
    out.metric("export_last_load_ok", "gauge", "1 if the latest attempt to load the export worked.");
    out.sample("export_last_load_ok", {}, lastLoadOk ? 1 : 0);
    if (exportedAt) {
      out.metric("export_age_seconds", "gauge", "Age of the reporting export in use.");
      out.sample("export_age_seconds", {}, (now - exportedAt.getTime()) / 1000);
    }
    if (completedAt) {
      out.metric("last_refresh_timestamp_seconds", "gauge", "When the background refresh last finished.");
      out.sample("last_refresh_timestamp_seconds", {}, completedAt.getTime() / 1000);
    }

    out.metric("http_requests_total", "counter", "API requests since the server started.");
    for (const { labels, count } of this.#requests.values()) out.sample("http_requests_total", labels, count);
    out.metric("http_request_duration_seconds", "histogram", "API response time.");
    for (const { labels, histogram } of this.#latency.values()) {
      out.histogram("http_request_duration_seconds", labels, histogram);
    }
    return out.toString();
  }
}

/**
 * Rebuilds each finished wait from the audit log. An entry that keeps the same status,
 * such as a reassignment, does not restart the wait. A quote that returns to a status
 * counts as a new wait.
 */
function finishedWaits(store: Store): Map<string, Histogram> {
  const current = new Map<string, { status: string; since: number }>();
  const waits = new Map<string, Histogram>();
  for (const { draftId, at, statusAfter } of store.statusChanges()) {
    const time = Date.parse(at);
    const previous = current.get(draftId);
    if (previous?.status === statusAfter) continue;
    if (previous) {
      const histogram = waits.get(previous.status) ?? new Histogram(WAIT_BUCKETS);
      histogram.observe(Math.max(0, (time - previous.since) / 1000));
      waits.set(previous.status, histogram);
    }
    current.set(draftId, { status: statusAfter, since: time });
  }
  return waits;
}

class Histogram {
  readonly limits: number[];
  /** Each count includes the smaller buckets, as Prometheus expects. */
  readonly counts: number[];
  sum = 0;
  count = 0;

  constructor(limits: number[]) {
    this.limits = limits;
    this.counts = limits.map(() => 0);
  }

  observe(value: number): void {
    this.sum += value;
    this.count++;
    this.limits.forEach((limit, i) => {
      if (value <= limit) this.counts[i]!++;
    });
  }
}

const PREFIX = "quote_approval_";

class Output {
  readonly #lines: string[] = [];

  metric(name: string, type: "gauge" | "counter" | "histogram" | "summary", help: string): void {
    this.#lines.push(`# HELP ${PREFIX}${name} ${help}`, `# TYPE ${PREFIX}${name} ${type}`);
  }

  sample(name: string, labels: Labels, value: number): void {
    const text = Object.entries(labels).map(([k, v]) => `${k}="${escapeLabel(v)}"`).join(",");
    this.#lines.push(`${PREFIX}${name}${text && `{${text}}`} ${value}`);
  }

  histogram(name: string, labels: Labels, { limits, counts, sum, count }: Histogram): void {
    limits.forEach((limit, i) => this.sample(`${name}_bucket`, { ...labels, le: String(limit) }, counts[i]!));
    this.sample(`${name}_bucket`, { ...labels, le: "+Inf" }, count);
    this.sample(`${name}_sum`, labels, sum);
    this.sample(`${name}_count`, labels, count);
  }

  toString(): string {
    return this.#lines.join("\n") + "\n";
  }
}

function escapeLabel(value: string): string {
  return value.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("\n", "\\n");
}
