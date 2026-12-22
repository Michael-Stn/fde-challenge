import { readFileSync } from "node:fs";

/** Policy thresholds. Values live in config/rules.json; approval_rules.md is the source of truth. */
export interface Rules {
  timezone: string;
  approval: {
    specialistMaxDiscountPct: number;
    managerMaxDiscountPct: number;
    managerMinNetTotalUsd: number;
  };
  review: {
    minExtractionConfidence: number;
    maxStockAgeHours: number;
    maxExportAgeHours: number;
  };
  duplicates: { windowHours: number };
  stock: { timeoutMs: number; maxAttempts: number; backoffBaseMs: number; maxBackoffMs: number };
}

const REQUIRED_NUMBERS = {
  approval: ["specialistMaxDiscountPct", "managerMaxDiscountPct", "managerMinNetTotalUsd"],
  review: ["minExtractionConfidence", "maxStockAgeHours", "maxExportAgeHours"],
  duplicates: ["windowHours"],
  stock: ["timeoutMs", "maxAttempts", "backoffBaseMs", "maxBackoffMs"],
} as const;

const DEFAULT_PATH = new URL("../config/rules.json", import.meta.url);

export function loadRules(path: string | URL = DEFAULT_PATH): Rules {
  return parseRules(JSON.parse(readFileSync(path, "utf8")));
}

/** Stop at startup on a bad threshold: a typo here could send quotes to the wrong approver. */
export function parseRules(raw: any): Rules {
  for (const [section, keys] of Object.entries(REQUIRED_NUMBERS)) {
    for (const key of keys) {
      const value = raw?.[section]?.[key];
      if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
        throw new Error(`rules config: ${section}.${key} must be a positive number`);
      }
    }
  }
  if (raw.approval.specialistMaxDiscountPct >= raw.approval.managerMaxDiscountPct) {
    throw new Error("rules config: specialistMaxDiscountPct must be below managerMaxDiscountPct");
  }
  if (!Number.isInteger(raw.stock.maxAttempts)) {
    throw new Error("rules config: stock.maxAttempts must be a whole number");
  }
  if (typeof raw.timezone !== "string") throw new Error("rules config: timezone is required");
  new Intl.DateTimeFormat("en-US", { timeZone: raw.timezone }); // throws if the zone is unknown
  return raw as Rules;
}
