import { describe, it, expect } from "vitest";
import {
  isWeekComplete,
  approvalBlockingFlags,
  paidMinutes,
  splitOvertime,
  weeklyGross,
  entryFlags,
  weekStartOf,
  weekStartOfDate,
  weekEndOf,
  isValidWeekStart,
  easternMidnightUtc,
  easternWeekBoundsUtc,
  summarizeWeeks,
} from "./timesheets";
import type { TimeEntry } from "@workspace/db";

function entry(over: Partial<TimeEntry>): TimeEntry {
  return {
    id: 1,
    companyId: 42,
    workerId: 11,
    jobId: 7,
    clockInAt: new Date("2026-08-03T12:00:00Z"),
    clockOutAt: new Date("2026-08-03T20:00:00Z"),
    breakMinutes: 0,
    breakStartedAt: null,
    status: "closed",
    flagReason: null,
    editedBy: null,
    editNote: null,
    editedAt: null,
    createdAt: new Date("2026-08-03T12:00:00Z"),
    updatedAt: new Date("2026-08-03T12:00:00Z"),
    ...over,
  } as TimeEntry;
}

describe("paidMinutes", () => {
  it("subtracts unpaid break minutes from wall time", () => {
    expect(paidMinutes(entry({ breakMinutes: 30 }))).toBe(8 * 60 - 30);
  });

  it("measures open entries up to now, including a running break", () => {
    const now = new Date("2026-08-03T16:00:00Z");
    const e = entry({ clockOutAt: null, status: "open", breakStartedAt: new Date("2026-08-03T15:30:00Z") });
    // 4h wall - 30min running break
    expect(paidMinutes(e, now)).toBe(210);
  });

  it("never goes negative on bad data", () => {
    expect(paidMinutes(entry({ breakMinutes: 10000 }))).toBe(0);
  });
});

describe("splitOvertime", () => {
  it("keeps everything regular at or below 40h", () => {
    expect(splitOvertime(40 * 60)).toEqual({ regularHours: 40, overtimeHours: 0, totalHours: 40 });
  });

  it("moves the excess above 40h into overtime", () => {
    expect(splitOvertime(45.5 * 60)).toEqual({ regularHours: 40, overtimeHours: 5.5, totalHours: 45.5 });
  });
});

describe("weeklyGross", () => {
  it("pays overtime at 1.5x the base rate", () => {
    // 40h * $20 + 5h * $30 = 800 + 150
    expect(weeklyGross(40, 5, 20)).toBe(950);
  });
});

describe("week helpers (Eastern, Sunday start)", () => {
  it("computes the Sunday of a mid-week date", () => {
    expect(weekStartOfDate("2026-08-05")).toBe("2026-08-02"); // Wednesday → Sunday
    expect(weekStartOfDate("2026-08-02")).toBe("2026-08-02"); // Sunday stays
    expect(weekEndOf("2026-08-02")).toBe("2026-08-08");
  });

  it("buckets a late-night UTC instant into the EARLIER Eastern day", () => {
    // 2026-08-02T02:00Z is Aug 1 (Saturday) 22:00 Eastern → previous week.
    expect(weekStartOf(new Date("2026-08-02T02:00:00Z"))).toBe("2026-07-26");
  });

  it("validates week starts", () => {
    expect(isValidWeekStart("2026-08-02")).toBe(true);
    expect(isValidWeekStart("2026-08-03")).toBe(false);
    expect(isValidWeekStart("garbage")).toBe(false);
  });

  it("computes Eastern midnight in UTC across DST", () => {
    // EDT (UTC-4) in August, EST (UTC-5) in January.
    expect(easternMidnightUtc("2026-08-02").toISOString()).toBe("2026-08-02T04:00:00.000Z");
    expect(easternMidnightUtc("2026-01-04").toISOString()).toBe("2026-01-04T05:00:00.000Z");
    const bounds = easternWeekBoundsUtc("2026-08-02");
    expect(bounds.start.toISOString()).toBe("2026-08-02T04:00:00.000Z");
    expect(bounds.end.toISOString()).toBe("2026-08-09T04:00:00.000Z");
  });
});

describe("entryFlags", () => {
  it("flags auto-closed entries", () => {
    expect(entryFlags(entry({ status: "auto_closed", flagReason: "missing_clock_out", clockOutAt: entry({}).clockInAt }))).toContain("auto_closed");
  });

  it("flags very long shifts", () => {
    const e = entry({ clockOutAt: new Date("2026-08-04T01:30:00Z") }); // 13.5h
    expect(entryFlags(e)).toContain("long_shift");
  });

  it("flags 6h+ shifts with no break", () => {
    expect(entryFlags(entry({}))).toContain("missing_break"); // 8h, 0 break
    expect(entryFlags(entry({ breakMinutes: 30 }))).toEqual([]);
  });

  it("suppresses computed anomalies once an admin audit edit exists", () => {
    const audited = entry({ breakMinutes: 0, editedAt: new Date("2026-08-10T12:00:00Z") }); // 8h no break
    expect(entryFlags(audited)).toEqual([]);
    expect(approvalBlockingFlags(audited)).toEqual([]);
    // Structural flags survive an edit
    expect(entryFlags(entry({ status: "auto_closed", editedAt: new Date() }))).toContain("auto_closed");
  });

  it("flags still-open entries", () => {
    const now = new Date("2026-08-03T14:00:00Z");
    expect(entryFlags(entry({ clockOutAt: null, status: "open" }), now)).toContain("still_open");
  });
});

describe("summarizeWeeks", () => {
  it("buckets entries into Eastern weeks and splits overtime", () => {
    const entries: TimeEntry[] = [];
    // Five 9h days (45h) in the week of Aug 2.
    for (let d = 3; d <= 7; d++) {
      entries.push(entry({
        id: d,
        clockInAt: new Date(`2026-08-0${d}T11:00:00Z`),
        clockOutAt: new Date(`2026-08-0${d}T20:00:00Z`),
        breakMinutes: 0,
      }));
    }
    // One 8h day the following week.
    entries.push(entry({ id: 99, clockInAt: new Date("2026-08-10T12:00:00Z"), clockOutAt: new Date("2026-08-10T20:00:00Z") }));
    const weeks = summarizeWeeks(entries);
    expect(weeks).toHaveLength(2);
    expect(weeks[0].weekStart).toBe("2026-08-02");
    expect(weeks[0].regularHours).toBe(40);
    expect(weeks[0].overtimeHours).toBe(5);
    expect(weeks[0].flaggedCount).toBe(5); // all breakless 9h shifts
    expect(weeks[1].weekStart).toBe("2026-08-09");
    expect(weeks[1].totalHours).toBe(8);
  });
});

describe("isWeekComplete", () => {
  it("is false while the week is still running and true after Saturday ends (Eastern)", () => {
    expect(isWeekComplete("2026-08-02", new Date("2026-08-05T12:00:00Z"))).toBe(false);
    // Sunday Aug 9, 03:59 UTC is still Saturday night Eastern
    expect(isWeekComplete("2026-08-02", new Date("2026-08-09T03:59:00Z"))).toBe(false);
    expect(isWeekComplete("2026-08-02", new Date("2026-08-09T04:00:00Z"))).toBe(true);
  });
});
