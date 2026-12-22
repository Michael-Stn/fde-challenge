import type { Draft } from "./types.ts";

export interface ReceivedDraft {
  draft: Draft;
  /** Set when that draft was itself a duplicate. */
  duplicateOf: string | null;
  /** True when the original quote was rejected. */
  rejected: boolean;
}

export interface DuplicateMatch {
  /** Always the first draft, the one that owns the approval request. */
  originalId: string;
  notes: string[];
}

/**
 * Rule 11: same rfq_id and same lines as a draft received in the last 24 hours.
 *
 * One agreed exception to the written policy: after a rejection, a draft with a
 * different discount is a new quote. Editing is out of scope, so a new draft is
 * the only way to correct a rejected quote.
 */
export function findDuplicate(draft: Draft, received: ReceivedDraft[], windowHours: number): DuplicateMatch | null {
  const fingerprint = lineFingerprint(draft);
  const createdAt = Date.parse(draft.created_at);

  const match = received.find(({ draft: other, rejected }) =>
    other.draft_id !== draft.draft_id &&
    other.rfq_id === draft.rfq_id &&
    // Absolute difference, because retried drafts can arrive out of order.
    Math.abs(createdAt - Date.parse(other.created_at)) <= windowHours * 3_600_000 &&
    lineFingerprint(other) === fingerprint &&
    !(rejected && other.proposed_discount_pct !== draft.proposed_discount_pct));
  if (!match) return null;

  // Still a duplicate under rule 11, but a changed value should not disappear silently.
  const notes: string[] = [];
  const other = match.draft;
  if (other.proposed_discount_pct !== draft.proposed_discount_pct) {
    notes.push(`proposed discount differs from ${other.draft_id}: ${other.proposed_discount_pct}% there, ${draft.proposed_discount_pct}% here`);
  }
  if (other.customer_id !== draft.customer_id) {
    notes.push(`customer differs from ${other.draft_id}: ${other.customer_id} there, ${draft.customer_id} here`);
  }
  return { originalId: match.duplicateOf ?? other.draft_id, notes };
}

/** What is being ordered, regardless of line order or small changes in the description. */
function lineFingerprint(draft: Draft): string {
  return JSON.stringify(draft.lines.map((l) => [l.part_number, l.quantity, l.unit].join("|")).sort());
}
