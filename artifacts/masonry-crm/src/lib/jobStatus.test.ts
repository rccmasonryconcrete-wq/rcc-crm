import { describe, it, expect } from "vitest";
import { isJobInProgress, statusAfterReschedule, todayLocalDate } from "./jobStatus";

const TODAY = "2026-06-22";

describe("isJobInProgress", () => {
  it("returns false for an empty-string start date (stays on Scheduled Leads)", () => {
    expect(isJobInProgress({ startDate: "" }, TODAY)).toBe(false);
  });

  it("returns false for whitespace-only start date", () => {
    expect(isJobInProgress({ startDate: "   " }, TODAY)).toBe(false);
  });

  it("returns false for a null start date (stays on Scheduled Leads)", () => {
    expect(isJobInProgress({ startDate: null }, TODAY)).toBe(false);
  });

  it("returns false for a future start date (stays scheduled)", () => {
    expect(isJobInProgress({ startDate: "2026-06-23" }, TODAY)).toBe(false);
  });

  it("returns true when the start date is today", () => {
    expect(isJobInProgress({ startDate: "2026-06-22" }, TODAY)).toBe(true);
  });

  it("returns true for a past start date", () => {
    expect(isJobInProgress({ startDate: "2026-06-21" }, TODAY)).toBe(true);
  });

  it("compares only the date portion of a longer timestamp string", () => {
    // start_date is a yyyy-MM-dd text column, but be defensive: a value
    // carrying a time suffix must still compare on its date prefix only.
    expect(isJobInProgress({ startDate: "2026-06-22T15:00:00Z" }, TODAY)).toBe(true);
    expect(isJobInProgress({ startDate: "2026-06-23T00:00:00Z" }, TODAY)).toBe(false);
  });

  it("defaults to the browser's local date when no `today` is given", () => {
    // A clearly-past date is always in progress regardless of the local
    // clock, so this exercises the default-parameter path without coupling
    // the test to the real current date.
    expect(isJobInProgress({ startDate: "2000-01-01" })).toBe(true);
    expect(isJobInProgress({ startDate: "" })).toBe(false);
  });
});

describe("todayLocalDate", () => {
  it("produces an ISO yyyy-MM-dd string", () => {
    expect(todayLocalDate()).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });
});

describe("statusAfterReschedule", () => {
  it("reverts an in_progress job to scheduled when moved to a future date", () => {
    expect(statusAfterReschedule({ status: "in_progress" }, "2026-06-23", TODAY)).toBe("scheduled");
  });

  it("reverts an in_progress job to scheduled when its date is cleared", () => {
    expect(statusAfterReschedule({ status: "in_progress" }, null, TODAY)).toBe("scheduled");
    expect(statusAfterReschedule({ status: "in_progress" }, "", TODAY)).toBe("scheduled");
  });

  it("keeps in_progress when rescheduled to today or earlier", () => {
    expect(statusAfterReschedule({ status: "in_progress" }, "2026-06-22", TODAY)).toBe("in_progress");
    expect(statusAfterReschedule({ status: "in_progress" }, "2026-06-20", TODAY)).toBe("in_progress");
  });

  it("advances a scheduled job to in_progress when moved to today or earlier", () => {
    expect(statusAfterReschedule({ status: "scheduled" }, "2026-06-22", TODAY)).toBe("in_progress");
    expect(statusAfterReschedule({ status: "scheduled" }, "2026-06-21", TODAY)).toBe("in_progress");
  });

  it("keeps scheduled when moved to a future date", () => {
    expect(statusAfterReschedule({ status: "scheduled" }, "2026-06-23", TODAY)).toBe("scheduled");
  });

  it("passes other statuses through unchanged", () => {
    expect(statusAfterReschedule({ status: "pending" }, "2026-06-20", TODAY)).toBe("pending");
    expect(statusAfterReschedule({ status: "completed" }, "2026-06-23", TODAY)).toBe("completed");
  });

  it("compares only the date portion of a longer timestamp string", () => {
    expect(statusAfterReschedule({ status: "in_progress" }, "2026-06-23T00:00:00Z", TODAY)).toBe("scheduled");
    expect(statusAfterReschedule({ status: "scheduled" }, "2026-06-22T15:00:00Z", TODAY)).toBe("in_progress");
  });
});
