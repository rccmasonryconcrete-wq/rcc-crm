import type { TimeEntry } from "@workspace/db";

// Shared timesheet math: Eastern-local work weeks, regular vs overtime
// split, and per-entry anomaly flags. Used by the worker portal weekly
// summary, the admin Timesheets view, and W2 payroll pre-fill so all three
// always agree on the same numbers.
//
// The FLSA workweek used here is Sunday 00:00 → Saturday 24:00 in
// America/New_York — RCC's crews and office are Eastern, and all the other
// date-driven sweeps in this app already use the Eastern-local calendar.

export const TIMESHEET_TIMEZONE = "America/New_York";
export const OVERTIME_WEEKLY_MINUTES = 40 * 60;
export const OVERTIME_MULTIPLIER = 1.5;

// Anomaly thresholds. A shift longer than 12 paid hours is suspicious; a
// shift of 6+ hours with zero break time likely means the worker forgot to
// log their break.
export const LONG_SHIFT_MINUTES = 12 * 60;
export const MISSING_BREAK_SHIFT_MINUTES = 6 * 60;

// YYYY-MM-DD of the given instant in the Eastern timezone (en-CA formats
// as YYYY-MM-DD, matching how dates are stored elsewhere in the app).
export function easternDateOf(d: Date): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: TIMESHEET_TIMEZONE }).format(d);
}

// Day-of-week (0=Sunday..6=Saturday) of a YYYY-MM-DD calendar date.
// Parsing at noon UTC keeps the calendar date stable regardless of the
// server's own timezone.
function dayOfWeek(dateStr: string): number {
  return new Date(`${dateStr}T12:00:00Z`).getUTCDay();
}

function addDays(dateStr: string, days: number): string {
  const d = new Date(`${dateStr}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

// The Sunday (YYYY-MM-DD) that starts the Eastern work week containing the
// given Eastern-local calendar date.
export function weekStartOfDate(dateStr: string): string {
  return addDays(dateStr, -dayOfWeek(dateStr));
}

// The Sunday that starts the Eastern work week containing the given instant.
export function weekStartOf(d: Date): string {
  return weekStartOfDate(easternDateOf(d));
}

export function weekEndOf(weekStart: string): string {
  return addDays(weekStart, 6);
}

export function isValidWeekStart(weekStart: string): boolean {
  return /^\d{4}-\d{2}-\d{2}$/.test(weekStart) && dayOfWeek(weekStart) === 0;
}

// Paid minutes worked on an entry: wall time minus unpaid breaks (including
// a still-running break). Open entries are measured up to `now`. Never
// negative — a bad edit can't produce negative pay.
export function paidMinutes(entry: Pick<TimeEntry, "clockInAt" | "clockOutAt" | "breakMinutes" | "breakStartedAt">, now = new Date()): number {
  const end = entry.clockOutAt ?? now;
  let mins = (end.getTime() - entry.clockInAt.getTime()) / 60000;
  mins -= entry.breakMinutes ?? 0;
  if (entry.breakStartedAt && !entry.clockOutAt) {
    mins -= (now.getTime() - entry.breakStartedAt.getTime()) / 60000;
  }
  return Math.max(0, Math.round(mins));
}

// Split a week's total paid minutes into regular vs overtime hours
// (2 decimals). Overtime = anything past 40 hrs/week, paid at 1.5×.
export function splitOvertime(totalMinutes: number): { regularHours: number; overtimeHours: number; totalHours: number } {
  const regular = Math.min(totalMinutes, OVERTIME_WEEKLY_MINUTES);
  const overtime = Math.max(0, totalMinutes - OVERTIME_WEEKLY_MINUTES);
  const r2 = (n: number) => Math.round((n / 60) * 100) / 100;
  return { regularHours: r2(regular), overtimeHours: r2(overtime), totalHours: r2(regular + overtime) };
}

// Gross pay for a week at the given base hourly rate, honoring the 1.5×
// overtime multiplier. Returned in dollars, rounded to cents.
export function weeklyGross(regularHours: number, overtimeHours: number, hourlyRate: number): number {
  return Math.round((regularHours * hourlyRate + overtimeHours * hourlyRate * OVERTIME_MULTIPLIER) * 100) / 100;
}

export type TimesheetFlag = "missing_clock_out" | "auto_closed" | "long_shift" | "missing_break" | "still_open";

// Anomaly flags for one entry. `missing_clock_out`/`auto_closed` come from
// the sweep; `still_open` marks an entry the worker hasn't closed yet;
// long/breakless shifts are computed from the entry itself.
// An admin-audited entry (editedAt set — every edit requires an audit note)
// counts as reviewed: the computed long_shift / missing_break anomalies are
// suppressed, because a human explicitly looked at the entry and vouched for
// it. Structural problems (still open, auto-closed, missing clock-out)
// always flag regardless.
export function entryFlags(entry: Pick<TimeEntry, "clockInAt" | "clockOutAt" | "breakMinutes" | "breakStartedAt" | "status" | "flagReason" | "editedAt">, now = new Date()): TimesheetFlag[] {
  const flags: TimesheetFlag[] = [];
  if (entry.status === "auto_closed") flags.push("auto_closed");
  if (entry.flagReason === "missing_clock_out" && !flags.includes("auto_closed")) flags.push("missing_clock_out");
  if (entry.status === "open") flags.push("still_open");
  if (!entry.editedAt) {
    const mins = paidMinutes(entry, now);
    if (mins > LONG_SHIFT_MINUTES) flags.push("long_shift");
    if (mins >= MISSING_BREAK_SHIFT_MINUTES && (entry.breakMinutes ?? 0) === 0 && !entry.breakStartedAt) {
      flags.push("missing_break");
    }
  }
  return flags;
}

// Approval gate: EVERY flag blocks approval. An admin accepts an anomalous
// entry by editing it with an audit note (which clears the computed flags
// via the editedAt suppression above), so nothing flagged in the UI can be
// approved — and therefore can never reach payroll pre-fill.
export function approvalBlockingFlags(entry: Parameters<typeof entryFlags>[0], now = new Date()): TimesheetFlag[] {
  return entryFlags(entry, now);
}

// A week can only be approved once it is fully in the past (Eastern) — an
// in-progress week could still accrue entries after approval, which would
// silently feed unreviewed hours to payroll.
export function isWeekComplete(weekStart: string, now = new Date()): boolean {
  return easternWeekBoundsUtc(weekStart).end.getTime() <= now.getTime();
}

export interface WeekSummary {
  weekStart: string;
  weekEnd: string;
  totalMinutes: number;
  regularHours: number;
  overtimeHours: number;
  totalHours: number;
  entryCount: number;
  flaggedCount: number;
}

// Bucket entries into Eastern work weeks (by their clock-in instant) and
// compute per-week totals + overtime split.
export function summarizeWeeks(entries: TimeEntry[], now = new Date()): WeekSummary[] {
  const byWeek = new Map<string, { totalMinutes: number; entryCount: number; flaggedCount: number }>();
  for (const e of entries) {
    const ws = weekStartOf(e.clockInAt);
    const agg = byWeek.get(ws) ?? { totalMinutes: 0, entryCount: 0, flaggedCount: 0 };
    agg.totalMinutes += paidMinutes(e, now);
    agg.entryCount += 1;
    if (entryFlags(e, now).length > 0) agg.flaggedCount += 1;
    byWeek.set(ws, agg);
  }
  return Array.from(byWeek.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([weekStart, agg]) => ({
      weekStart,
      weekEnd: weekEndOf(weekStart),
      totalMinutes: agg.totalMinutes,
      ...splitOvertime(agg.totalMinutes),
      entryCount: agg.entryCount,
      flaggedCount: agg.flaggedCount,
    }));
}

// UTC instants bounding an Eastern-local week [weekStart 00:00, next Sunday
// 00:00). Uses the actual UTC offset in effect on each boundary date so DST
// transitions land on the correct local midnight.
export function easternWeekBoundsUtc(weekStart: string): { start: Date; end: Date } {
  return { start: easternMidnightUtc(weekStart), end: easternMidnightUtc(addDays(weekStart, 7)) };
}

// The UTC instant of Eastern-local midnight on the given calendar date.
export function easternMidnightUtc(dateStr: string): Date {
  // Guess: midnight Eastern is 04:00 or 05:00 UTC. Start from 05:00 UTC
  // (EST) and correct by however far the guess lands from local midnight.
  const guess = new Date(`${dateStr}T05:00:00Z`);
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: TIMESHEET_TIMEZONE,
    hour12: false,
    year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit",
  }).formatToParts(guess);
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value ?? 0);
  const localAsUtc = Date.UTC(get("year"), get("month") - 1, get("day"), get("hour") % 24, get("minute"));
  const targetAsUtc = Date.UTC(
    Number(dateStr.slice(0, 4)), Number(dateStr.slice(5, 7)) - 1, Number(dateStr.slice(8, 10)), 0, 0,
  );
  return new Date(guess.getTime() + (targetAsUtc - localAsUtc));
}
