import type { ApprovalLevel } from "./approvalLevel.ts";
import type { Approver } from "./referenceData.ts";

export interface Resolution {
  /** Null when nobody can be determined. The quote then stays unassigned and flagged. */
  approverId: string | null;
  /** Why the quote went to a backup or to nobody. Null in the normal case. */
  note: string | null;
}

/**
 * Which PERSON covers a level today. It knows nothing about discounts or
 * totals: the level comes from approvalLevel.ts.
 */
export function resolveApprover(
  level: Exclude<ApprovalLevel, "specialist">,
  region: string,
  approvers: Map<string, Approver>,
  today: string,
): Resolution {
  const label = level === "vp_sales" ? "VP of Sales" : `regional manager for ${region}`;
  const candidates = [...approvers.values()].filter(
    (a) => a.role === level && (level === "vp_sales" || a.region === region),
  );
  if (candidates.length !== 1) {
    return { approverId: null, note: `expected one ${label}, found ${candidates.length}` };
  }

  const skipped: Approver[] = [];
  let current = candidates[0]!;
  while (isOutOfOffice(current, today)) {
    skipped.push(current);
    const names = skipped.map((a) => a.approverId).join(", ");
    const backup = current.backupApproverId ? approvers.get(current.backupApproverId) : undefined;
    if (!backup || skipped.includes(backup)) {
      return { approverId: null, note: `no available approver: ${names} out of office` };
    }
    current = backup;
  }

  return {
    approverId: current.approverId,
    note: skipped.length === 0
      ? null
      : `${skipped.map((a) => a.approverId).join(", ")} out of office; routed to backup ${current.approverId}`,
  };
}

/** Both dates are inclusive. A missing end date means "out until further notice". */
export function isOutOfOffice(approver: Approver, today: string): boolean {
  const { outOfOfficeFrom: from, outOfOfficeTo: to } = approver;
  if (!from && !to) return false;
  return (!from || from <= today) && (!to || today <= to);
}
