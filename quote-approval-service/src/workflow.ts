import { requiredLevel } from "./approvalLevel.ts";
import { isOutOfOffice, resolveApprover, type Resolution } from "./approverResolver.ts";
import { businessDate, type Clock } from "./clock.ts";
import type { Rules } from "./config.ts";
import { findDuplicate } from "./duplicates.ts";
import { reviewDraft } from "./flags.ts";
import { effectiveDiscountPct, priceQuote, type PricedQuote, type Totals } from "./pricing.ts";
import type { Approver, ReferenceData } from "./referenceData.ts";
import type { StockLookup } from "./stockClient.ts";
import type { AuditEntry, Quote, Status, Store } from "./store.ts";
import type { Draft, Flag } from "./types.ts";

export type ErrorKind = "invalid" | "forbidden" | "not_found" | "conflict";

export class WorkflowError extends Error {
  readonly kind: ErrorKind;
  constructor(kind: ErrorKind, message: string) {
    super(message);
    this.kind = kind;
  }
}

export interface WorkflowDeps {
  store: Store;
  rules: Rules;
  clock: Clock;
  stock: StockLookup;
  /** A function, so a new nightly export can be picked up without a restart. */
  data: () => ReferenceData;
}

export interface Decision {
  draftId: string;
  userId: string;
  /** The version the person was looking at. An old one is refused. */
  version: number;
  note?: string;
}

/**
 * Path of a quote:
 *
 *   no approver needed:       pending_final -> approved
 *   approver needed:          pending_manager -> pending_final -> approved
 *   approver and bad data:    pending_data_check -> pending_manager -> pending_final -> approved
 *
 * After that, a specialist enters the quote in SAP by hand and marks it here:
 *
 *   approved -> uploaded
 *
 * Any pending status can also end in "rejected". The only way to "approved" is a
 * specialist's decision in pending_final.
 *
 * Every approval is checked twice before it counts:
 *   1. The version must be the one the person reviewed.
 *   2. The quote is priced again. If the totals or the level differ from what was
 *      reviewed, nothing is approved and the quote is routed again as a new version.
 */
export class Workflow {
  readonly #deps: WorkflowDeps;

  constructor(deps: WorkflowDeps) {
    this.#deps = deps;
  }

  /** Prices, checks and routes a draft. Sending the same draft again returns the existing quote. */
  async submit(input: unknown): Promise<Quote> {
    const { store, rules, clock, stock } = this.#deps;
    const draft = checkShape(input);
    const existing = this.#existing(draft);
    if (existing) return existing;

    const stockResults = await stock(draft.lines.map((l) => l.part_number));

    return store.transaction(() => {
      // Checked again: the same draft may have arrived while we waited for stock.
      const meanwhile = this.#existing(draft);
      if (meanwhile) return meanwhile;

      const now = clock();
      const quote = this.#evaluate(draft, now, stockResults);
      const duplicate = findDuplicate(draft, store.receivedForRfq(draft.rfq_id), rules.duplicates.windowHours);
      if (duplicate) {
        quote.status = "duplicate";
        quote.duplicateOf = duplicate.originalId;
        quote.assignedApproverId = null;
        quote.notes.push(...duplicate.notes);
      }
      store.insert(quote, {
        at: now.toISOString(),
        actor: "system",
        action: duplicate ? "marked_duplicate" : "routed",
        statusBefore: null,
        note: duplicate ? `duplicate of ${duplicate.originalId}` : null,
        changes: quote.assignedApproverId
          ? { assignedApproverId: { before: null, after: quote.assignedApproverId } }
          : null,
      });
      return quote;
    });
  }

  approve(decision: Decision): Quote {
    return this.#decide(decision, "approved", (quote, isSpecialist) => {
      if (quote.totals === null) {
        throw new WorkflowError("invalid", "the price could not be determined; reject this quote and request a corrected draft");
      }
      if (isSpecialist && quote.flags.length > 0 && !quote.flagsCleared) {
        if (!decision.note?.trim()) throw new WorkflowError("invalid", "this quote has flags; a note is required to approve it");
        quote.flagsCleared = true;
      }
      if (quote.status === "pending_manager") quote.approvedTotals = quote.totals;
      quote.status = NEXT_STATUS[quote.status]!;
    });
  }

  reject(decision: Decision): Quote {
    return this.#decide(decision, "rejected", (quote) => {
      if (!decision.note?.trim()) throw new WorkflowError("invalid", "a note with the reason is required to reject");
      quote.status = "rejected";
    });
  }

  /**
   * Records that a specialist has entered an approved quote in SAP. This only changes the
   * status here: the service has no connection to SAP. The numbers are not checked again,
   * because the approved ones are the ones to upload.
   */
  markUploaded(decision: Decision): Quote {
    return this.#decide(decision, "marked_uploaded", (quote) => {
      quote.status = "uploaded";
    });
  }

  /**
   * Moves waiting quotes away from approvers who are out today, or finds someone for
   * quotes that had nobody. Without this, an approver's absence would leave quotes stuck.
   */
  reassignAbsent(): Quote[] {
    const { store, clock } = this.#deps;
    return store.transaction(() => {
      const now = clock();
      const moved: Quote[] = [];
      for (const quote of store.list()) {
        if (quote.status !== "pending_manager" || !this.#needsNewApprover(quote, now)) continue;
        const before = quote.assignedApproverId;
        const { approverId, note } = this.#resolve(quote, now);
        if (approverId === before) continue;
        const next = { ...quote, assignedApproverId: approverId, version: quote.version + 1 };
        store.update(next, quote.version, {
          at: now.toISOString(),
          actor: "system",
          action: "reassigned",
          statusBefore: quote.status,
          note,
          changes: { assignedApproverId: { before, after: approverId } },
        });
        moved.push(next);
      }
      return moved;
    });
  }

  requireUser(userId: string): Approver {
    const user = this.#deps.data().approvers.get(userId);
    if (!user) throw new WorkflowError("forbidden", "unknown user");
    return user;
  }

  get(draftId: string): Quote {
    const quote = this.#deps.store.get(draftId);
    if (!quote) throw new WorkflowError("not_found", `quote ${draftId} not found`);
    return quote;
  }

  list(): Quote[] {
    return this.#deps.store.list();
  }

  history(draftId: string): AuditEntry[] {
    this.get(draftId);
    return this.#deps.store.audit(draftId);
  }

  #decide(decision: Decision, action: string, apply: (quote: Quote, isSpecialist: boolean) => void): Quote {
    const { store, clock } = this.#deps;
    const outcome = store.transaction((): Quote | WorkflowError => {
      const user = this.requireUser(decision.userId);
      const current = this.get(decision.draftId);
      // Before the permission check, so a double click gets "already changed" and not "not allowed".
      if (current.version !== decision.version) {
        throw new WorkflowError("conflict", `quote is at version ${current.version}, not ${decision.version}; reload it and try again`);
      }
      if (action === "marked_uploaded") {
        if (current.status !== "approved") {
          throw new WorkflowError("conflict", `only approved quotes can be marked as uploaded; this one is ${current.status}`);
        }
      } else if (!(current.status in NEXT_STATUS)) {
        throw new WorkflowError("conflict", `quote is already ${current.status}`);
      }
      const isSpecialist = user.role === "quote_specialist";
      const allowed = current.status === "pending_manager"
        ? current.assignedApproverId === user.approverId
        : isSpecialist;
      if (!allowed) {
        throw new WorkflowError("forbidden", `${user.approverId} cannot act on this quote while it is ${current.status}`);
      }

      const now = clock();
      if (action === "approved") {
        const changed = this.#revalidate(current, user.approverId, now);
        // Returned, not thrown: a throw would roll back the new version just saved.
        if (changed) return changed;
      }

      const next: Quote = { ...current, version: current.version + 1, waitingSince: now.toISOString() };
      apply(next, isSpecialist);

      // The absence data may have changed while the quote waited for the data check.
      if (next.status === "pending_manager") next.assignedApproverId = this.#resolve(next, now).approverId;

      const saved = store.update(next, current.version, {
        at: now.toISOString(),
        actor: user.approverId,
        action,
        statusBefore: current.status,
        note: decision.note?.trim() || null,
        changes: next.assignedApproverId === current.assignedApproverId
          ? null
          : { assignedApproverId: { before: current.assignedApproverId, after: next.assignedApproverId } },
      });
      if (!saved) throw new WorkflowError("conflict", "quote was changed by someone else; reload it and try again");
      return next;
    });
    if (outcome instanceof WorkflowError) throw outcome;
    return outcome;
  }

  /**
   * Prices the quote again, right before an approval counts. The numbers can change
   * after a review if the draft is edited, a contract expires, a new export arrives or
   * a threshold changes. If they did, this saves the new numbers as a new version, sends
   * the quote back through routing and returns the error to report. Null means no change.
   */
  #revalidate(current: Quote, userId: string, now: Date): WorkflowError | null {
    const { store, rules, data } = this.#deps;
    const priced = priceQuote(current.draft, data(), businessDate(now, rules.timezone));
    const level = priced.totals && requiredLevel(priced.totals, rules.approval);

    const managerApproved = current.status === "pending_final" && current.requiredLevel !== "specialist";
    if (
      sameTotals(priced.totals, current.totals) &&
      level === current.requiredLevel &&
      (!managerApproved || sameTotals(priced.totals, current.approvedTotals))
    ) return null;

    const next = this.#route({ ...current, version: current.version + 1, approvedTotals: null }, priced, now);
    if (next.status !== current.status) next.waitingSince = now.toISOString();
    const before = summary(current.totals);
    const after = summary(next.totals);
    const saved = store.update(next, current.version, {
      at: now.toISOString(),
      actor: "system",
      action: "repriced",
      statusBefore: current.status,
      note: `change found when ${userId} tried to approve`,
      changes: {
        totals: { before: current.totals, after: next.totals },
        requiredLevel: { before: current.requiredLevel, after: next.requiredLevel },
        assignedApproverId: { before: current.assignedApproverId, after: next.assignedApproverId },
        // What the manager or VP had approved, when that approval no longer counts.
        approvedTotals: { before: current.approvedTotals, after: null },
      },
    });
    if (!saved) return new WorkflowError("conflict", "quote was changed by someone else; reload it and try again");
    return new WorkflowError(
      "conflict",
      `not approved: the quote no longer matches what was reviewed (was ${before}, now ${after}). ` +
        `It is now version ${next.version}, ${next.status}; review it again`,
    );
  }

  #evaluate(draft: Draft, now: Date, stock: Awaited<ReturnType<StockLookup>>): Quote {
    const { rules, data } = this.#deps;
    const reference = data();
    const priced = priceQuote(draft, reference, businessDate(now, rules.timezone));
    const review = reviewDraft(draft, reference, stock, now, rules.review);
    return this.#route({
      draftId: draft.draft_id,
      version: 1,
      status: "pending_data_check",
      draft,
      lines: [],
      totals: null,
      requiredLevel: null,
      assignedApproverId: null,
      approvedTotals: null,
      flags: [],
      dataFlags: review.flags,
      flagsCleared: false,
      notes: review.notes,
      duplicateOf: null,
      receivedAt: now.toISOString(),
      waitingSince: now.toISOString(),
    }, priced, now);
  }

  /** Sets the level, person, flags and first status from a set of prices. Used on arrival and after a change. */
  #route(base: Quote, priced: PricedQuote, now: Date): Quote {
    const flags = [...priced.flags, ...base.dataFlags];
    const isKnown = (flag: Flag) => base.flags.some((f) => f.line === flag.line && f.reason === flag.reason);
    const quote: Quote = {
      ...base,
      status: "pending_data_check",
      lines: priced.lines,
      totals: priced.totals,
      requiredLevel: priced.totals && requiredLevel(priced.totals, this.#deps.rules.approval),
      assignedApproverId: null,
      flags,
      // Data the specialist already confirmed does not need a second check, but a new pricing problem does.
      flagsCleared: base.flagsCleared && priced.flags.every(isKnown),
      notes: [...base.notes],
    };

    const blocked = !quote.flagsCleared && flags.some((f) => f.blocksRouting);
    if (quote.requiredLevel === "specialist") {
      // The final sign-off is already a specialist's, so a separate data check would add nothing.
      quote.status = "pending_final";
    } else if (quote.requiredLevel !== null) {
      if (!blocked) quote.status = "pending_manager";
      const { approverId, note } = this.#resolve(quote, now);
      quote.assignedApproverId = approverId;
      if (approverId === null) flags.push({ line: null, reason: note!, blocksRouting: false });
      else if (note && !quote.notes.includes(note)) quote.notes.push(note);
    }
    return quote;
  }

  #resolve(quote: Quote, now: Date): Resolution {
    const { rules, data } = this.#deps;
    const level = quote.requiredLevel;
    if (level === null || level === "specialist") return { approverId: null, note: null };
    const region = data().customers.get(quote.draft.customer_id)?.region ?? "";
    return resolveApprover(level, region, data().approvers, businessDate(now, rules.timezone));
  }

  #needsNewApprover(quote: Quote, now: Date): boolean {
    const assigned = quote.assignedApproverId && this.#deps.data().approvers.get(quote.assignedApproverId);
    return !assigned || isOutOfOffice(assigned, businessDate(now, this.#deps.rules.timezone));
  }

  #existing(draft: Draft): Quote | null {
    const quote = this.#deps.store.get(draft.draft_id);
    if (quote && JSON.stringify(quote.draft) !== JSON.stringify(draft)) {
      throw new WorkflowError("conflict", `${draft.draft_id} was already received with different content`);
    }
    return quote;
  }
}

/** What an approval leads to. A status that is not listed here cannot be approved or rejected. */
const NEXT_STATUS: Partial<Record<Status, Status>> = {
  pending_data_check: "pending_manager",
  pending_manager: "pending_final",
  pending_final: "approved",
};

/**
 * Only what is needed to store and identify a draft. Bad values inside a draft are
 * not refused here: they become flags, so a specialist sees them.
 */
function checkShape(input: any): Draft {
  for (const field of ["draft_id", "rfq_id", "customer_id"]) {
    if (typeof input?.[field] !== "string" || input[field].trim() === "") {
      throw new WorkflowError("invalid", `draft is missing ${field}`);
    }
  }
  const linesOk = Array.isArray(input.lines) &&
    input.lines.every((l: any) => Number.isInteger(l?.line) && typeof l.part_number === "string");
  if (!linesOk) throw new WorkflowError("invalid", "draft lines must each have a line number and a part_number");
  return input as Draft;
}

/** Compares the exact values, so even a one-cent change needs a new review. */
function sameTotals(a: Totals | null, b: Totals | null): boolean {
  if (a === null || b === null) return a === b;
  return a.listTotalCents === b.listTotalCents && a.netTotalExact === b.netTotalExact;
}

function summary(totals: Totals | null): string {
  if (totals === null) return "no price";
  return `$${(totals.netTotalCents / 100).toFixed(2)} at ${effectiveDiscountPct(totals).toFixed(2)}% discount`;
}
