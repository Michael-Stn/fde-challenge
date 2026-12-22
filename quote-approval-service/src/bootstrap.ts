import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createClock, hoursBetween, type Clock } from "./clock.ts";
import { loadRules } from "./config.ts";
import { jsonLog } from "./logger.ts";
import { Monitor, NIGHTLY_HOURS, type RefreshState } from "./monitoring.ts";
import { loadReferenceData, type ReferenceData } from "./referenceData.ts";
import { createStockClient, type StockCall } from "./stockClient.ts";
import { Store } from "./store.ts";
import { Workflow } from "./workflow.ts";

export const SERVICE_DIR = fileURLToPath(new URL("..", import.meta.url));
// "||" and not "??" for settings: a blank line copied from .env.example means "use the default".
export const DATA_PACK_DIR = process.env.DATA_PACK_DIR || join(SERVICE_DIR, "../data-pack_platform");

export interface App {
  workflow: Workflow;
  store: Store;
  clock: Clock;
  monitor: Monitor;
  /** Loads the latest nightly export, then moves quotes away from absent approvers. */
  refresh: () => void;
}

/** Connects the parts using environment variables. None of them is a secret. */
export function createApp(stockApiUrl = "http://localhost:8080"): App {
  const clock = createClock(process.env.APP_NOW);
  const rules = loadRules();
  const dbPath = process.env.DB_PATH || join(SERVICE_DIR, "data/quotes.db");
  let reference = loadReferenceData(join(DATA_PACK_DIR, "reporting_db"));
  warnIfOld(reference, clock());

  mkdirSync(dirname(dbPath), { recursive: true });
  const store = new Store(dbPath);
  const recordCall = (call: StockCall) => {
    if (call.error) jsonLog("warn", "stock_unavailable", { ...call, durationMs: Math.round(call.durationMs) });
    try {
      store.recordStockCall(clock(), call);
    } catch (error) {
      // A lost measurement must not stop a quote.
      jsonLog("error", "stock_call_not_saved", { message: (error as Error).message });
    }
  };
  const workflow = new Workflow({
    store,
    rules,
    clock,
    data: () => reference,
    stock: createStockClient(stockApiUrl, rules.stock, recordCall),
  });

  let lastLoadOk = true;
  let completedAt: Date | null = null;
  const refresh = () => {
    try {
      reference = loadReferenceData(join(DATA_PACK_DIR, "reporting_db"));
      lastLoadOk = true;
    } catch (error) {
      // Keep the last good export. If it gets too old, rule 10 flags every new quote.
      lastLoadOk = false;
      jsonLog("error", "export_load_failed", { message: (error as Error).message });
    }
    for (const quote of workflow.reassignAbsent()) {
      // Null means that nobody is available, so the quote is stuck.
      const level = quote.assignedApproverId ? "info" : "warn";
      jsonLog(level, "quote_reassigned", { quote_id: quote.draftId, approver_id: quote.assignedApproverId });
    }
    completedAt = new Date();
  };
  const refreshState = (): RefreshState => ({ exportedAt: reference.exportedAt, lastLoadOk, completedAt });
  const monitor = new Monitor({ store, clock, refreshState, log: jsonLog });
  return { workflow, store, clock, monitor, refresh };
}

function warnIfOld(reference: ReferenceData, now: Date): void {
  const age = reference.exportedAt && hoursBetween(reference.exportedAt, now);
  if (age !== null && age > NIGHTLY_HOURS) {
    jsonLog("warn", "export_is_old", { age_hours: Math.round(age * 10) / 10 });
  }
}
