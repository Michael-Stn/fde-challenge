import express, { type ErrorRequestHandler, type Express, type Request } from "express";
import type { Clock } from "./clock.ts";
import type { Monitor } from "./monitoring.ts";
import { effectiveDiscountPct } from "./pricing.ts";
import { STATUSES, type Quote } from "./store.ts";
import { editQuote, sendToCustomer } from "./stubs.ts";
import { WorkflowError, type Decision, type ErrorKind, type Workflow } from "./workflow.ts";

const HTTP_STATUS: Record<ErrorKind, number> = { invalid: 400, forbidden: 403, not_found: 404, conflict: 409 };

/**
 * X-User-Id says who is calling, but does not prove it. In production this header must
 * be set by a gateway with real sign-in, never accepted directly from a client.
 */
export function createApi(workflow: Workflow, clock: Clock, monitor: Monitor): Express {
  const api = express();
  api.disable("x-powered-by");

  // No user header here, because monitoring tools call these. They hold IDs and counts, no customer data.
  api.get("/health", (_req, res) => {
    const health = monitor.health();
    res.status(health.status === "down" ? 503 : 200).json(health);
  });
  api.get("/metrics", (_req, res) => {
    res.type("text/plain; version=0.0.4").send(monitor.metrics());
  });

  api.use((req, res, next) => {
    const startedAt = performance.now();
    res.once("finish", () => {
      const seconds = (performance.now() - startedAt) / 1000;
      // The pattern, such as /quotes/:id, so each quote does not become its own metric.
      const route = req.route?.path ?? "unmatched";
      monitor.recordRequest(req.method, route, res.statusCode, seconds);
      monitor.log("info", "request", {
        method: req.method,
        route,
        status: res.statusCode,
        duration_ms: Math.round(seconds * 1000),
        user_id: res.locals.userId,
        quote_id: res.locals.quoteId,
      });
    });
    next();
  });
  api.use(express.json());

  api.use((req, res, next) => {
    const userId = req.get("X-User-Id");
    if (!userId) {
      res.status(401).json({ error: "X-User-Id header is required" });
      return;
    }
    // Only known IDs reach the log.
    res.locals.userId = workflow.requireUser(userId).approverId;
    next();
  });
  api.param("id", (_req, res, next, id) => {
    res.locals.quoteId = id;
    next();
  });

  /** Optional filters: ?status=pending_manager and ?assigned_to=U01. Longest wait first. */
  api.get("/quotes", (req, res) => {
    const { status, assigned_to: assignedTo } = req.query;
    if (status !== undefined && !STATUSES.includes(status as any)) {
      throw new WorkflowError("invalid", `status must be one of: ${STATUSES.join(", ")}`);
    }
    const quotes = workflow
      .list()
      .filter((q) => status === undefined || q.status === status)
      // Only while it is waiting for them, so this is a real to-do list.
      .filter((q) => assignedTo === undefined ||
        (q.status === "pending_manager" && q.assignedApproverId === assignedTo))
      .sort((a, b) => a.waitingSince.localeCompare(b.waitingSince));
    res.json({ quotes: quotes.map((q) => view(q, clock())) });
  });

  api.get("/quotes/:id", (req, res) => {
    const quote = workflow.get(req.params.id);
    res.json({ ...view(quote, clock()), audit: workflow.history(quote.draftId) });
  });

  api.post("/quotes/:id/approve", (req, res) => {
    const quote = workflow.approve(readDecision(req));
    const email = quote.status === "approved" ? sendToCustomer(quote) : undefined;
    res.json({ ...view(quote, clock()), customer_email: email });
  });

  api.post("/quotes/:id/reject", (req, res) => {
    res.json(view(workflow.reject(readDecision(req)), clock()));
  });

  /** The list to work through is GET /quotes?status=approved. The note can hold the SAP number. */
  api.post("/quotes/:id/mark-uploaded", (req, res) => {
    res.json(view(workflow.markUploaded(readDecision(req)), clock()));
  });

  // STUB, see stubs.ts
  api.patch("/quotes/:id", (_req, res) => {
    res.status(501).json(editQuote());
  });

  api.use((_req, res) => {
    res.status(404).json({ error: "unknown route" });
  });
  api.use(errorHandler(monitor));
  return api;
}

function readDecision(req: Request<{ id: string }>): Decision {
  const { version, note } = req.body ?? {};
  if (!Number.isInteger(version)) {
    throw new WorkflowError("invalid", "version is required: send the version of the quote you reviewed");
  }
  if (note !== undefined && typeof note !== "string") throw new WorkflowError("invalid", "note must be text");
  return { draftId: req.params.id, userId: req.get("X-User-Id")!, version, note };
}

function view(quote: Quote, now: Date) {
  // An approved quote is still waiting, for someone to enter it in SAP.
  const waiting = quote.status.startsWith("pending_") || quote.status === "approved";
  return {
    draft_id: quote.draftId,
    rfq_id: quote.draft.rfq_id,
    customer_id: quote.draft.customer_id,
    prepared_by: quote.draft.prepared_by,
    status: quote.status,
    version: quote.version,
    waiting_minutes: waiting ? Math.floor((now.getTime() - Date.parse(quote.waitingSince)) / 60_000) : null,
    required_level: quote.requiredLevel,
    assigned_approver_id: quote.assignedApproverId,
    proposed_discount_pct: quote.draft.proposed_discount_pct,
    effective_discount_pct: quote.totals && Math.round(effectiveDiscountPct(quote.totals) * 100) / 100,
    list_total: quote.totals && quote.totals.listTotalCents / 100,
    net_total: quote.totals && quote.totals.netTotalCents / 100,
    flags: quote.flags.map(({ line, reason, blocksRouting }) => ({ line, reason, blocks_routing: blocksRouting })),
    notes: quote.notes,
    duplicate_of: quote.duplicateOf,
    lines: quote.lines.map((l, i) => ({
      line: l.line,
      part_number: l.partNumber,
      description: quote.draft.lines[i]?.description,
      quantity: l.quantity,
      unit: quote.draft.lines[i]?.unit,
      list_price: l.listPriceCents && l.listPriceCents / 100,
      unit_price: l.unitPriceCents && l.unitPriceCents / 100,
      price_source: l.priceSource,
    })),
  };
}

const errorHandler = (monitor: Monitor): ErrorRequestHandler => (error, _req, res, _next) => {
  if (error instanceof WorkflowError) {
    res.status(HTTP_STATUS[error.kind]).json({ error: error.message });
  } else if (error?.status >= 400 && error?.status < 500) {
    // Raised by express.json(), for example when the body is not valid JSON.
    res.status(error.status).json({ error: "request body could not be read" });
  } else {
    // Details go to the server log only.
    monitor.log("error", "request_failed", {
      quote_id: res.locals.quoteId,
      message: error?.message,
      stack: error?.stack,
    });
    res.status(500).json({ error: "internal error" });
  }
};
