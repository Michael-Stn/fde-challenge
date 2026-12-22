import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { contractKey, loadReferenceData, parseCents } from "../src/referenceData.ts";

const EXPORT_DIR = fileURLToPath(new URL("../../data-pack_platform/reporting_db", import.meta.url));

describe("reference data", () => {
  it("loads the sample export", () => {
    const data = loadReferenceData(EXPORT_DIR);
    expect(data.products.size).toBe(200);
    expect(data.customers.size).toBe(10);
    expect(data.approvers.size).toBe(8);
    expect(data.exportedAt?.toISOString()).toBe("2026-10-11T07:00:00.000Z");
    // Description contains a comma inside quotes, so this also checks CSV quoting.
    expect(data.products.get("RL104165")).toMatchObject({
      description: "Deep groove ball bearing 6205-2RS, rubber sealed both sides",
      listPriceCents: 930,
    });
    expect(data.approvers.get("U02")).toMatchObject({
      backupApproverId: "U04",
      outOfOfficeFrom: "2026-10-12",
      outOfOfficeTo: "2026-10-16",
    });
    expect(data.approvers.get("U05")?.backupApproverId).toBeNull();
  });

  it("keeps expired contract prices so they can be flagged later", () => {
    const data = loadReferenceData(EXPORT_DIR);
    expect(data.contractPrices.get(contractKey("C1003", "RL171482"))).toMatchObject([
      { priceCents: 689, validTo: "2025-12-31" },
    ]);
  });

  it("parses prices to whole cents and refuses anything unclear", () => {
    expect(parseCents("9.30")).toBe(930);
    expect(parseCents("1174")).toBe(117400);
    expect(parseCents("0.5")).toBe(50);
    for (const bad of ["", "0.00", "-5.00", "N/A", "1,174.00", "9.305"]) expect(parseCents(bad)).toBeNull();
  });

  describe("with a damaged export", () => {
    let dir: string;
    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), "export-"));
      cpSync(EXPORT_DIR, dir, { recursive: true });
    });
    afterEach(() => rmSync(dir, { recursive: true }));

    const edit = (file: string, from: string, to: string) => {
      const text = readFileSync(join(dir, file), "utf8");
      expect(text).toContain(from);
      writeFileSync(join(dir, file), text.replace(from, to));
    };

    it("turns one bad price into null and still loads the rest", () => {
      edit("products.csv", "EA,9.30,", "EA,TBD,");
      const data = loadReferenceData(dir);
      expect(data.products.get("RL104165")?.listPriceCents).toBeNull();
      expect(data.products.size).toBe(200);
    });

    it("throws on a missing column", () => {
      edit("products.csv", "list_price", "price");
      expect(() => loadReferenceData(dir)).toThrow("missing columns: list_price");
    });

    it("throws on a malformed out-of-office date instead of assuming the person is in", () => {
      edit("approvers.csv", "2026-10-12,2026-10-16", "10/12/2026,2026-10-16");
      expect(() => loadReferenceData(dir)).toThrow("U02 has an invalid out_of_office_from");
    });

    it("throws on a repeated ID", () => {
      edit("approvers.csv", "U02,", "U01,");
      expect(() => loadReferenceData(dir)).toThrow('repeated approver_id "U01"');
    });
  });
});
