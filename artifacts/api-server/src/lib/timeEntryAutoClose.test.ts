import { describe, it, expect, beforeEach, vi } from "vitest";

vi.mock("@workspace/db", async () => {
  const actual = await vi.importActual<typeof import("@workspace/db")>("@workspace/db");
  const { mockDb } = await import("../test/dbMock");
  return { ...actual, db: mockDb };
});

import { sweepAutoCloseTimeEntries, MAX_OPEN_MS } from "./timeEntryAutoClose";
import { queueDbResults, resetDbQueue, dbOperations } from "../test/dbMock";

const now = new Date("2026-08-05T07:30:00Z");
const staleEntry = {
  id: 5,
  companyId: 42,
  workerId: 11,
  jobId: 7,
  clockInAt: new Date(now.getTime() - MAX_OPEN_MS - 3600000),
  clockOutAt: null,
  breakMinutes: 0,
  breakStartedAt: null,
  status: "open",
  flagReason: null,
};

describe("sweepAutoCloseTimeEntries", () => {
  beforeEach(() => resetDbQueue());

  it("closes forgotten entries at ZERO hours, flags them, and notifies admins", async () => {
    queueDbResults(
      [staleEntry], // stale select
      [{ id: 5 }], // update returning
      [{ name: "Sam Worker" }], // worker lookup
      [{ id: 100 }], // notification insert
    );
    const result = await sweepAutoCloseTimeEntries(now);
    expect(result).toEqual({ closed: 1, notified: 1 });

    const set = dbOperations.find((o) => o.method === "update")?.setArgs?.[0] as Record<string, unknown>;
    // Closed at clock-in (zero paid hours) — never a silent guess.
    expect(set.clockOutAt).toEqual(staleEntry.clockInAt);
    expect(set.status).toBe("auto_closed");
    expect(set.flagReason).toBe("missing_clock_out");

    const notif = dbOperations.find((o) => o.method === "insert")?.valuesArgs?.[0] as Record<string, unknown>;
    expect(notif.type).toBe("timesheet_auto_closed");
    expect(notif.relatedType).toBe("time_entry");
    expect(notif.relatedId).toBe(5);
    expect(String(notif.title)).toContain("Sam Worker");
  });

  it("skips entries a concurrent clock-out already closed", async () => {
    queueDbResults([staleEntry], []); // update matched no rows
    const result = await sweepAutoCloseTimeEntries(now);
    expect(result).toEqual({ closed: 0, notified: 0 });
    expect(dbOperations.filter((o) => o.method === "insert")).toHaveLength(0);
  });

  it("does nothing when no entries are stale", async () => {
    queueDbResults([]);
    const result = await sweepAutoCloseTimeEntries(now);
    expect(result).toEqual({ closed: 0, notified: 0 });
  });

  it("still counts the close when the notification insert fails", async () => {
    const boom = new Error("notif failed");
    queueDbResults([staleEntry], [{ id: 5 }], [{ name: "Sam" }], boom);
    const result = await sweepAutoCloseTimeEntries(now);
    expect(result).toEqual({ closed: 1, notified: 0 });
  });
});
