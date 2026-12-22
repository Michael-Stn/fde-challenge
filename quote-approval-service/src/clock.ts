export type Clock = () => Date;

/**
 * Real time by default. Pass a fixed ISO timestamp (the APP_NOW env var) to
 * replay the sample data, e.g. 2026-10-12T09:30:00-05:00.
 */
export function createClock(fixedNow?: string): Clock {
  if (!fixedNow) return () => new Date();
  // Without an offset, the result would depend on the machine's own timezone.
  if (!/T.*(Z|[+-]\d{2}:\d{2})$/.test(fixedNow) || Number.isNaN(Date.parse(fixedNow))) {
    throw new Error(`APP_NOW must be an ISO timestamp with an offset, got "${fixedNow}"`);
  }
  return () => new Date(fixedNow);
}

/** Calendar date (YYYY-MM-DD) in the business timezone, for contract and out-of-office dates. */
export function businessDate(now: Date, timezone: string): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(now);
  const get = (type: string) => parts.find((p) => p.type === type)!.value;
  return `${get("year")}-${get("month")}-${get("day")}`;
}

export function hoursBetween(earlier: Date, later: Date): number {
  return (later.getTime() - earlier.getTime()) / 3_600_000;
}
