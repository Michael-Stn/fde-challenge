import { DatabaseSync } from "node:sqlite";
import type { ApprovalLevel } from "./approvalLevel.ts";
import type { ReceivedDraft } from "./duplicates.ts";
import type { PricedLine, Totals } from "./pricing.ts";
import type { StockCall } from "./stockClient.ts";
import type { Draft, Flag } from "./types.ts";

export const STATUSES = [
  /** Blocking flags: a specialist checks the data before the manager or VP sees it. */
  "pending_data_check",
  "pending_manager",
  /** The specialist's final sign-off. Every approved quote passes through here. */
  "pending_final",
  /** Signed off, and waiting for a specialist to enter it in SAP. */
  "approved",
  /** A specialist confirmed that they entered it in SAP. This service never writes there. */
  "uploaded",
  "rejected",
  "duplicate",
] as const;

export type Status = (typeof STATUSES)[number];

export interface Quote {
  draftId: string;
  version: number;
  status: Status;
  draft: Draft;
  lines: PricedLine[];
  totals: Totals | null;
  /** Null when the price is unknown, so the level cannot be decided. */
  requiredLevel: ApprovalLevel | null;
  /** The manager or VP (or backup). Null when none is needed or nobody is available. */
  assignedApproverId: string | null;
  /** The totals the manager or VP approved. The final sign-off must match them. */
  approvedTotals: Totals | null;
  flags: Flag[];
  /** The part of `flags` that came from data checks. Kept so pricing flags can be replaced after a price check. */
  dataFlags: Flag[];
  /** True once a specialist has approved past the flags with a note. */
  flagsCleared: boolean;
  notes: string[];
  duplicateOf: string | null;
  receivedAt: string;
  /** When the quote entered its current status, to measure how long it has been waiting. */
  waitingSince: string;
}

export interface AuditEntry {
  id: number;
  at: string;
  /** A user ID, or "system" for automatic steps. */
  actor: string;
  action: string;
  draftId: string;
  version: number;
  statusBefore: Status | null;
  statusAfter: Status;
  note: string | null;
  /** Before and after values of any other field that changed. */
  changes: Record<string, { before: unknown; after: unknown }> | null;
}

export type NewAuditEntry = Omit<AuditEntry, "id" | "draftId" | "version" | "statusAfter">;

/**
 * This is the service's own database. The reporting export and SAP are never written.
 * Every write saves the quote and its audit entry in one transaction, so neither can
 * exist without the other. Triggers make the audit log append-only.
 */
const SCHEMA = `
CREATE TABLE IF NOT EXISTS quotes (
  draft_id TEXT PRIMARY KEY,
  rfq_id   TEXT NOT NULL,
  version  INTEGER NOT NULL,
  status   TEXT NOT NULL,
  body     TEXT NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS quotes_rfq ON quotes (rfq_id);

CREATE TABLE IF NOT EXISTS audit_log (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  at            TEXT NOT NULL,
  actor         TEXT NOT NULL,
  action        TEXT NOT NULL,
  draft_id      TEXT NOT NULL REFERENCES quotes (draft_id),
  version       INTEGER NOT NULL,
  status_before TEXT,
  status_after  TEXT NOT NULL,
  note          TEXT,
  changes       TEXT
) STRICT;
CREATE TRIGGER IF NOT EXISTS audit_no_update BEFORE UPDATE ON audit_log
  BEGIN SELECT RAISE(ABORT, 'audit log is append-only'); END;
CREATE TRIGGER IF NOT EXISTS audit_no_delete BEFORE DELETE ON audit_log
  BEGIN SELECT RAISE(ABORT, 'audit log is append-only'); END;

-- Saved, not only counted in memory: "npm run process" makes these calls and then exits.
CREATE TABLE IF NOT EXISTS stock_calls (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  at          TEXT NOT NULL,
  attempts    INTEGER NOT NULL,
  duration_ms INTEGER NOT NULL,
  error       TEXT
) STRICT;
`;

export class Store {
  readonly db: DatabaseSync;

  constructor(path: string) {
    this.db = new DatabaseSync(path, { timeout: 5000 }); // wait if another process is writing
    this.db.exec(SCHEMA);
  }

  close(): void {
    this.db.close();
  }

  transaction<T>(work: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = work();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      if (this.db.isTransaction) this.db.exec("ROLLBACK");
      throw error;
    }
  }

  get(draftId: string): Quote | null {
    const row = this.db.prepare("SELECT version, status, body FROM quotes WHERE draft_id = ?").get(draftId);
    return row ? toQuote(row) : null;
  }

  /** In the order received. */
  list(): Quote[] {
    return this.db.prepare("SELECT version, status, body FROM quotes ORDER BY rowid").all().map(toQuote);
  }

  /** Earlier drafts for the same RFQ, for duplicate detection. */
  receivedForRfq(rfqId: string): ReceivedDraft[] {
    const quotes = this.db
      .prepare("SELECT version, status, body FROM quotes WHERE rfq_id = ? ORDER BY rowid")
      .all(rfqId)
      .map(toQuote);
    const statusOf = new Map(quotes.map((q) => [q.draftId, q.status]));
    return quotes.map((q) => ({
      draft: q.draft,
      duplicateOf: q.duplicateOf,
      rejected: statusOf.get(q.duplicateOf ?? q.draftId) === "rejected",
    }));
  }

  /** Call inside transaction(). */
  insert(quote: Quote, audit: NewAuditEntry): void {
    this.db
      .prepare("INSERT INTO quotes (draft_id, rfq_id, version, status, body) VALUES (?, ?, ?, ?, ?)")
      .run(quote.draftId, quote.draft.rfq_id, quote.version, quote.status, toBody(quote));
    this.#insertAudit(quote, audit);
  }

  /**
   * Saves only if the stored version is still `expectedVersion`. Returns false when
   * someone else changed the quote first. Call inside transaction().
   */
  update(quote: Quote, expectedVersion: number, audit: NewAuditEntry): boolean {
    const { changes } = this.db
      .prepare("UPDATE quotes SET version = ?, status = ?, body = ? WHERE draft_id = ? AND version = ?")
      .run(quote.version, quote.status, toBody(quote), quote.draftId, expectedVersion);
    if (changes !== 1) return false;
    this.#insertAudit(quote, audit);
    return true;
  }

  audit(draftId: string): AuditEntry[] {
    return this.db
      .prepare("SELECT * FROM audit_log WHERE draft_id = ? ORDER BY id")
      .all(draftId)
      .map((r) => ({
        id: r.id as number,
        at: r.at as string,
        actor: r.actor as string,
        action: r.action as string,
        draftId: r.draft_id as string,
        version: r.version as number,
        statusBefore: r.status_before as Status | null,
        statusAfter: r.status_after as Status,
        note: r.note as string | null,
        changes: r.changes ? JSON.parse(r.changes as string) : null,
      }));
  }

  // For monitoring only.

  /** Throws when the database cannot be read. */
  ping(): void {
    this.db.prepare("SELECT 1 FROM quotes LIMIT 1").get();
  }

  recordStockCall(at: Date, call: StockCall): void {
    this.db
      .prepare("INSERT INTO stock_calls (at, attempts, duration_ms, error) VALUES (?, ?, ?, ?)")
      .run(at.toISOString(), call.attempts, Math.round(call.durationMs), call.error);
  }

  stockCallStats() {
    return this.db
      .prepare(`SELECT error, COUNT(*) AS calls, SUM(attempts) AS attempts, SUM(duration_ms) AS durationMs
                FROM stock_calls GROUP BY error ORDER BY error`)
      .all() as { error: string | null; calls: number; attempts: number; durationMs: number }[];
  }

  quoteGroups() {
    return this.db
      .prepare(`SELECT status, json_extract(body, '$.assignedApproverId') AS approverId, COUNT(*) AS count,
                       MIN(json_extract(body, '$.waitingSince')) AS oldestSince
                FROM quotes GROUP BY 1, 2 ORDER BY 1, 2`)
      .all() as { status: Status; approverId: string | null; count: number; oldestSince: string }[];
  }

  flaggedCount(): number {
    return this.db
      .prepare("SELECT COUNT(*) AS count FROM quotes WHERE json_array_length(body, '$.flags') > 0")
      .get()!.count as number;
  }

  actionCounts() {
    return this.db
      .prepare("SELECT action, COUNT(*) AS count FROM audit_log GROUP BY action ORDER BY action")
      .all() as { action: string; count: number }[];
  }

  /** The whole audit log in order, for measuring how long quotes stayed in each status. */
  statusChanges() {
    return this.db
      .prepare("SELECT draft_id AS draftId, at, status_after AS statusAfter FROM audit_log ORDER BY id")
      .all() as { draftId: string; at: string; statusAfter: Status }[];
  }

  #insertAudit(quote: Quote, entry: NewAuditEntry): void {
    this.db
      .prepare(`INSERT INTO audit_log (at, actor, action, draft_id, version, status_before, status_after, note, changes)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(
        entry.at, entry.actor, entry.action, quote.draftId, quote.version, entry.statusBefore, quote.status,
        entry.note, entry.changes ? JSON.stringify(entry.changes) : null,
      );
  }
}

/** version and status have their own columns, so they are left out of the JSON body. */
function toBody({ version: _version, status: _status, ...rest }: Quote): string {
  return JSON.stringify(rest);
}

function toQuote(row: Record<string, unknown>): Quote {
  const body = JSON.parse(row.body as string);
  return {
    ...body,
    // Quotes saved before these fields existed. Without approvedTotals, the manager is asked again.
    dataFlags: body.dataFlags ?? body.flags,
    approvedTotals: body.approvedTotals ?? null,
    version: row.version as number,
    status: row.status as Status,
  };
}
