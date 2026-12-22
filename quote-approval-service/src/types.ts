/** A draft as produced by the extraction team's service. */
export interface Draft {
  draft_id: string;
  rfq_id: string;
  customer_id: string;
  created_at: string;
  prepared_by: string;
  proposed_discount_pct: number;
  lines: DraftLine[];
  note?: string;
}

export interface DraftLine {
  line: number;
  part_number: string;
  description: string;
  quantity: number;
  unit: string;
  extraction_confidence: number;
}

/** Something the specialist must see. `line` is null when it concerns the whole quote. */
export interface Flag {
  line: number | null;
  reason: string;
  /** True when a specialist must check it before the quote goes to a manager or the VP. */
  blocksRouting: boolean;
}
