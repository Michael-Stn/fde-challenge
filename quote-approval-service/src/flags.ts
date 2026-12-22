import { hoursBetween } from "./clock.ts";
import type { Rules } from "./config.ts";
import type { ReferenceData } from "./referenceData.ts";
import type { StockResult } from "./stockClient.ts";
import type { Draft, DraftLine, Flag } from "./types.ts";

export interface Review {
  flags: Flag[];
  /** Useful to know, but not a problem under the policy. Kept apart so real flags stand out. */
  notes: string[];
}

/**
 * Data checks for the specialist (rules 8 to 10). Pricing problems are flagged in pricing.ts.
 */
export function reviewDraft(
  draft: Draft,
  data: ReferenceData,
  stock: Map<string, StockResult>,
  now: Date,
  limits: Rules["review"],
): Review {
  const flags: Flag[] = [];
  const notes: string[] = [];
  const flag = (line: number | null, reason: string, blocksRouting = true) =>
    flags.push({ line, reason, blocksRouting });

  if (Number.isNaN(Date.parse(draft.created_at))) {
    flag(null, "draft has no valid created_at, so duplicates cannot be checked");
  }

  if (data.exportedAt === null) {
    flag(null, "reporting database export has no valid date");
  } else {
    const age = hoursBetween(data.exportedAt, now);
    if (age > limits.maxExportAgeHours) flag(null, `reporting database export is ${age.toFixed(1)} hours old`);
  }

  // One flag for the quote instead of the same message on every line.
  const stockDown = draft.lines.length > 0 &&
    draft.lines.every((l) => stock.get(l.part_number)?.kind === "unavailable");
  if (stockDown) flag(null, "stock unavailable");

  for (const line of draft.lines) {
    const confidence = line.extraction_confidence;
    if (typeof confidence !== "number" || !(confidence >= 0 && confidence <= 1)) {
      flag(line.line, "extraction confidence is missing or not valid");
    } else if (confidence < limits.minExtractionConfidence) {
      flag(line.line, `extraction confidence ${confidence.toFixed(2)}`);
    }

    const product = data.products.get(line.part_number);
    if (product && product.status !== "active") {
      const replacement = product.replacedBy ? `; replaced by ${product.replacedBy}` : "";
      flag(line.line, `part ${line.part_number} is ${product.status}${replacement}`);
    }

    if (!stockDown) reviewStock(line, draft, stock.get(line.part_number), now, limits, flag, notes);
  }
  return { flags, notes };
}

function reviewStock(
  line: DraftLine,
  draft: Draft,
  stock: StockResult | undefined,
  now: Date,
  limits: Rules["review"],
  flag: (line: number, reason: string, blocksRouting?: boolean) => void,
  notes: string[],
): void {
  if (!stock || stock.kind === "unavailable") return flag(line.line, "stock unavailable");
  if (stock.kind === "not_found") return flag(line.line, `part ${line.part_number} not found in the stock API`);
  if (stock.kind === "unreadable") return flag(line.line, "stock reading is missing or malformed");

  const age = hoursBetween(stock.asOf, now);
  if (age > limits.maxStockAgeHours) flag(line.line, `stock reading is ${age.toFixed(1)} hours old`);
  if (age < 0) flag(line.line, "stock reading is dated in the future");

  const quantities = Object.values(stock.warehouses);
  const available = quantities.reduce((sum, q) => sum + q, 0);
  // The same part can be on several lines, and they all draw from the same stock.
  const needed = draft.lines
    .filter((l) => l.part_number === line.part_number)
    .reduce((sum, l) => sum + l.quantity, 0);

  if (available === 0) {
    flag(line.line, "out of stock in all warehouses");
  } else if (available < needed) {
    // Rule 9 only blocks when every warehouse is empty, so this one informs the final sign-off.
    flag(line.line, `only ${available} in stock across all warehouses, ${needed} requested`, false);
  } else if (Math.max(...quantities) < needed) {
    notes.push(`line ${line.line}: no single warehouse has ${needed}; the order would ship from more than one`);
  }
}
