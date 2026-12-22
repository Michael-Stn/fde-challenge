import { describe, expect, it } from "vitest";
import { businessDate, createClock, hoursBetween } from "../src/clock.ts";

const SAMPLE_NOW = "2026-10-12T09:30:00-05:00";

describe("clock", () => {
  it("returns the fixed time when one is configured", () => {
    expect(createClock(SAMPLE_NOW)().toISOString()).toBe("2026-10-12T14:30:00.000Z");
  });

  it("rejects a time without an offset", () => {
    expect(() => createClock("2026-10-12T09:30:00")).toThrow("APP_NOW");
    expect(() => createClock("tomorrow")).toThrow("APP_NOW");
  });

  it("uses the Central date, not the UTC date", () => {
    const lateEvening = new Date("2026-10-13T03:00:00Z"); // 22:00 on Oct 12 in Central
    expect(businessDate(lateEvening, "America/Chicago")).toBe("2026-10-12");
  });

  it("measures age in hours across offsets", () => {
    const exported = new Date("2026-10-11T02:00:00-05:00");
    expect(hoursBetween(exported, new Date(SAMPLE_NOW))).toBe(31.5);
  });
});
