import type { Quote } from "./store.ts";

/**
 * STUBS: out of scope on purpose, because the approval wait is the problem being solved.
 * Nothing in this file changes a quote or contacts a customer.
 */

/** STUB: customer email. A real version would go here, after the final sign-off. */
export function sendToCustomer(quote: Quote): { sent: false; reason: string } {
  // Keep this check in the real version: no quote leaves without a person's approval.
  if (quote.status !== "approved") {
    throw new Error(`${quote.draftId} is ${quote.status}; only approved quotes can be sent`);
  }
  return { sent: false, reason: "STUB: customer email is not implemented" };
}

/**
 * STUB: quote editing. A real version must save the edit as a new version, price and route
 * the quote again, restart its approvals, and record the old and new values in the audit
 * log (rule 12). If it missed a step, the check before each approval in workflow.ts would
 * still refuse numbers that nobody reviewed.
 */
export function editQuote(): { error: string } {
  return { error: "STUB: quote editing is not implemented; reject the quote and submit a corrected draft" };
}
