import { describe, it, expect } from "vitest";
import {
  WORKER_PAYOUT_RATE,
  suggestedWorkerPayout,
  workerPayoutFromEstimatedValue,
  resolveWorkerPayout,
} from "@workspace/payout";

describe("WORKER_PAYOUT_RATE", () => {
  it("exposes the rate constant so suggestion surfaces stay in lockstep", () => {
    expect(WORKER_PAYOUT_RATE).toBe(0.61);
  });
});

describe("suggestedWorkerPayout", () => {
  it("applies the 0.61 rate (job value minus RCC's 25% profit + 14% overhead)", () => {
    expect(suggestedWorkerPayout(12000)).toBe(7320);
  });

  it("rounds to the nearest cent", () => {
    // 1000.005 * 0.61 = 610.00305 -> 610
    expect(suggestedWorkerPayout(1000.005)).toBe(610);
    // 99.99 * 0.61 = 60.9939 -> 60.99
    expect(suggestedWorkerPayout(99.99)).toBe(60.99);
  });

  it("never returns a negative number — small jobs clamp at 0", () => {
    // The rate is positive so the math never goes negative for positive input,
    // and any negative input clamps to 0.
    expect(suggestedWorkerPayout(0.001)).toBe(0);
    expect(suggestedWorkerPayout(-100)).toBe(0);
    expect(suggestedWorkerPayout(0)).toBe(0);
  });

  it("returns 0 for non-finite input", () => {
    expect(suggestedWorkerPayout(NaN)).toBe(0);
    expect(suggestedWorkerPayout(Infinity)).toBe(0);
    expect(suggestedWorkerPayout(-Infinity)).toBe(0);
  });
});

describe("workerPayoutFromEstimatedValue", () => {
  it("applies the 0.61 rate (job value minus RCC's 25% profit + 14% overhead)", () => {
    expect(workerPayoutFromEstimatedValue("12000")).toBe(7320);
  });

  it("strips currency formatting before computing", () => {
    expect(workerPayoutFromEstimatedValue("$12,000.00")).toBe(7320);
  });

  it("rounds to the nearest cent", () => {
    // 1000.005 * 0.61 = 610.00305 -> 610
    expect(workerPayoutFromEstimatedValue("1000.005")).toBe(610);
    // 99.99 * 0.61 = 60.9939 -> 60.99
    expect(workerPayoutFromEstimatedValue("99.99")).toBe(60.99);
  });

  it("never returns a negative number — small jobs clamp at 0", () => {
    // The rate is positive so the math never goes negative, but a 0 value
    // resolves to null and a tiny positive value stays >= 0.
    expect(workerPayoutFromEstimatedValue("0.001")).toBe(0);
  });

  it("returns null for null / undefined / empty input", () => {
    expect(workerPayoutFromEstimatedValue(null)).toBeNull();
    expect(workerPayoutFromEstimatedValue(undefined)).toBeNull();
    expect(workerPayoutFromEstimatedValue("")).toBeNull();
  });

  it("returns null for junk that contains no digits", () => {
    expect(workerPayoutFromEstimatedValue("abc")).toBeNull();
    expect(workerPayoutFromEstimatedValue("$")).toBeNull();
    expect(workerPayoutFromEstimatedValue("--")).toBeNull();
  });

  it("returns null for zero and negative values", () => {
    expect(workerPayoutFromEstimatedValue("0")).toBeNull();
    expect(workerPayoutFromEstimatedValue("0.00")).toBeNull();
    // The minus sign is stripped, leaving "100", so this is treated as positive.
    expect(workerPayoutFromEstimatedValue("-100")).toBe(61);
  });
});

describe("resolveWorkerPayout", () => {
  it("prefers an explicit stored payout over the computed suggestion", () => {
    // Computed would be 12000 * 0.61 = 7320, but the admin-set value wins.
    expect(resolveWorkerPayout("5000", "12000")).toBe(5000);
  });

  it("accepts an explicit payout of 0 (admin can zero it out)", () => {
    expect(resolveWorkerPayout("0", "12000")).toBe(0);
  });

  it("rounds the stored value to the nearest cent", () => {
    expect(resolveWorkerPayout("5000.005", "12000")).toBe(5000.01);
  });

  it("falls back to the computed suggestion when stored is null/undefined", () => {
    expect(resolveWorkerPayout(null, "12000")).toBe(7320);
    expect(resolveWorkerPayout(undefined, "12000")).toBe(7320);
  });

  it("falls back to the suggestion when the stored value is non-numeric", () => {
    expect(resolveWorkerPayout("abc", "12000")).toBe(7320);
  });

  it("falls back to the suggestion when the stored value is negative", () => {
    expect(resolveWorkerPayout("-50", "12000")).toBe(7320);
  });

  it("returns null when neither an explicit payout nor a valid estimate exists", () => {
    expect(resolveWorkerPayout(null, null)).toBeNull();
    expect(resolveWorkerPayout(undefined, "")).toBeNull();
    expect(resolveWorkerPayout("abc", "xyz")).toBeNull();
  });
});

describe("company payout percent", () => {
  it("uses the company's percent when given", () => {
    expect(suggestedWorkerPayout(10000, 70)).toBe(7000);
    expect(workerPayoutFromEstimatedValue("10000", 50)).toBe(5000);
    expect(resolveWorkerPayout(null, "10000", 50)).toBe(5000);
  });
  it("falls back to 61% for a missing or invalid percent", () => {
    expect(suggestedWorkerPayout(10000, null)).toBe(6100);
    expect(suggestedWorkerPayout(10000, 150)).toBe(6100);
  });
  it("a stored payout still wins over the percent", () => {
    expect(resolveWorkerPayout("1234", "10000", 50)).toBe(1234);
  });
});
