import { describe, it, expect, vi, afterEach } from "vitest";
import { daysSince, urgencyFor } from "./urgency";

describe("daysSince", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("returns 0 for missing dates", () => {
    expect(daysSince(null)).toBe(0);
    expect(daysSince(undefined)).toBe(0);
    expect(daysSince("")).toBe(0);
  });

  it("returns 0 for invalid dates instead of NaN", () => {
    // Regression: an unparseable createdAt must count as brand new, not
    // fall through urgencyFor(NaN) into a red "NaN days" banner.
    expect(daysSince("not-a-date")).toBe(0);
    expect(Number.isNaN(daysSince("not-a-date"))).toBe(false);
  });

  it("returns 0 for future dates (clock skew) instead of negatives", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-10T12:00:00.000Z"));
    expect(daysSince("2026-08-12T00:00:00.000Z")).toBe(0);
  });

  it("counts whole elapsed days", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-10T12:00:00.000Z"));
    expect(daysSince("2026-08-10T01:00:00.000Z")).toBe(0);
    expect(daysSince("2026-08-08T12:00:00.000Z")).toBe(2);
    expect(daysSince("2026-08-06T00:00:00.000Z")).toBe(4);
  });
});

describe("urgencyFor — traffic-light thresholds", () => {
  it("is green for the first two days", () => {
    expect(urgencyFor(0)).toBe("green");
    expect(urgencyFor(1)).toBe("green");
  });

  it("is orange on day 2", () => {
    expect(urgencyFor(2)).toBe("orange");
  });

  it("is red from day 3 onward", () => {
    expect(urgencyFor(3)).toBe("red");
    expect(urgencyFor(10)).toBe("red");
  });
});
