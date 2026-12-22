import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "csv-parse/sync";

/**
 * Read-only loader for the nightly reporting export. This module only reads:
 * nothing in the service writes to the export or to SAP.
 *
 * A missing file or column throws. A bad single value becomes null, so one bad
 * row does not stop every quote; later steps flag it for the specialist.
 * Approver rows are stricter: a bad ID or absence date throws, because it could
 * send quotes to the wrong person.
 */
export interface Product {
  partNumber: string;
  description: string;
  unit: string;
  listPriceCents: number | null;
  status: string;
  replacedBy: string | null;
}

export interface Customer {
  customerId: string;
  name: string;
  region: string;
}

export interface ContractPrice {
  priceCents: number | null;
  validFrom: string | null;
  validTo: string | null;
}

export interface Approver {
  approverId: string;
  name: string;
  role: string;
  region: string;
  backupApproverId: string | null;
  outOfOfficeFrom: string | null;
  outOfOfficeTo: string | null;
}

export interface ReferenceData {
  exportedAt: Date | null;
  products: Map<string, Product>;
  customers: Map<string, Customer>;
  /** Keyed by contractKey(). A list, because one part can have several date ranges. */
  contractPrices: Map<string, ContractPrice[]>;
  approvers: Map<string, Approver>;
}

export const contractKey = (customerId: string, partNumber: string) => `${customerId}|${partNumber}`;

export function loadReferenceData(dir: string): ReferenceData {
  const products = readCsv(dir, "products.csv", [
    "part_number", "description", "unit", "list_price", "status", "replaced_by",
  ]);
  const customers = readCsv(dir, "customers.csv", ["customer_id", "name", "region"]);
  const contracts = readCsv(dir, "contract_prices.csv", [
    "customer_id", "part_number", "contract_price", "valid_from", "valid_to",
  ]);
  const approvers = readCsv(dir, "approvers.csv", [
    "approver_id", "name", "role", "region", "backup_approver_id", "out_of_office_from", "out_of_office_to",
  ]);
  const metadata = JSON.parse(readFileSync(join(dir, "export_metadata.json"), "utf8"));
  const exportedAt = new Date(metadata.exported_at ?? NaN);

  const contractPrices = new Map<string, ContractPrice[]>();
  for (const r of contracts) {
    const key = contractKey(r.customer_id!, r.part_number!);
    const entry = {
      priceCents: parseCents(r.contract_price!),
      validFrom: parseDate(r.valid_from!),
      validTo: parseDate(r.valid_to!),
    };
    contractPrices.set(key, [...(contractPrices.get(key) ?? []), entry]);
  }

  return {
    exportedAt: Number.isNaN(exportedAt.getTime()) ? null : exportedAt,
    products: uniqueBy("products.csv", "part_number", products, (r) => ({
      partNumber: r.part_number!,
      description: r.description!,
      unit: r.unit!,
      listPriceCents: parseCents(r.list_price!),
      status: r.status!,
      replacedBy: r.replaced_by || null,
    })),
    customers: uniqueBy("customers.csv", "customer_id", customers, (r) => ({
      customerId: r.customer_id!,
      name: r.name!,
      region: r.region!,
    })),
    contractPrices,
    approvers: uniqueBy("approvers.csv", "approver_id", approvers, (r) => ({
      approverId: r.approver_id!,
      name: r.name!,
      role: r.role!,
      region: r.region!,
      backupApproverId: r.backup_approver_id || null,
      outOfOfficeFrom: parseAbsenceDate(r, "out_of_office_from"),
      outOfOfficeTo: parseAbsenceDate(r, "out_of_office_to"),
    })),
  };
}

/** Whole cents, so exact limits such as $25,000.00 are not affected by floating point. */
export function parseCents(value: string): number | null {
  const match = /^(\d+)(?:\.(\d{1,2}))?$/.exec(value);
  if (!match) return null;
  const cents = Number(match[1]) * 100 + Number((match[2] ?? "").padEnd(2, "0"));
  return cents > 0 ? cents : null;
}

function parseDate(value: string): string | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const date = new Date(`${value}T00:00:00Z`);
  // The round trip rejects dates that do not exist, such as 2026-02-30.
  return !Number.isNaN(date.getTime()) && date.toISOString().startsWith(value) ? value : null;
}

/** Blank means "not out". A malformed date must not: the quote would wait on someone who is away. */
function parseAbsenceDate(row: Row, column: string): string | null {
  const value = row[column]!;
  if (value === "") return null;
  const date = parseDate(value);
  if (!date) throw new Error(`approvers.csv: ${row.approver_id} has an invalid ${column} "${value}"`);
  return date;
}

type Row = Record<string, string>;

function readCsv(dir: string, file: string, columns: string[]): Row[] {
  const rows = parse(readFileSync(join(dir, file), "utf8"), {
    columns: true,
    bom: true,
    trim: true,
    skip_empty_lines: true,
  }) as Row[];
  if (rows.length === 0) throw new Error(`${file} has no rows`);
  const missing = columns.filter((c) => !(c in rows[0]!));
  if (missing.length > 0) throw new Error(`${file} is missing columns: ${missing.join(", ")}`);
  return rows;
}

/** Two rows with the same ID are ambiguous. Refuse them instead of silently keeping one. */
function uniqueBy<T>(file: string, idColumn: string, rows: Row[], build: (row: Row) => T): Map<string, T> {
  const result = new Map<string, T>();
  for (const row of rows) {
    const id = row[idColumn]!;
    if (!id || result.has(id)) throw new Error(`${file}: empty or repeated ${idColumn} "${id}"`);
    result.set(id, build(row));
  }
  return result;
}
