import { db, timeEntriesTable, notificationsTable, workersTable } from "@workspace/db";
import { eq, and, lt, isNull } from "drizzle-orm";

// Nightly auto-close for forgotten clock-outs (task #566). Any entry still
// "open" whose clock-in is older than the cutoff gets closed with
// clock_out_at = clock_in_at (ZERO paid hours) and flagged
// missing_clock_out. We deliberately do NOT guess the real end time — the
// flag + admin notification force a human correction on the Timesheets
// page, and approval is blocked while the flag stands, so bad hours can
// never silently reach payroll.
//
// Runs from the 03:30 Eastern scheduler sweep; entries older than
// MAX_OPEN_MS (14h) are considered forgotten. Idempotent by construction:
// closing flips status away from "open", so an entry is only ever swept
// once.

export const MAX_OPEN_MS = 14 * 60 * 60 * 1000;

export interface AutoCloseResult {
  closed: number;
  notified: number;
}

export async function sweepAutoCloseTimeEntries(now = new Date()): Promise<AutoCloseResult> {
  const cutoff = new Date(now.getTime() - MAX_OPEN_MS);
  const stale = await db
    .select()
    .from(timeEntriesTable)
    .where(and(eq(timeEntriesTable.status, "open"), lt(timeEntriesTable.clockInAt, cutoff)));

  let closed = 0;
  let notified = 0;
  for (const entry of stale) {
    const [updated] = await db
      .update(timeEntriesTable)
      .set({
        clockOutAt: entry.clockInAt,
        breakStartedAt: null,
        status: "auto_closed",
        flagReason: "missing_clock_out",
        updatedAt: now,
      })
      // status guard: a concurrent clock-out between SELECT and UPDATE wins.
      .where(and(eq(timeEntriesTable.id, entry.id), eq(timeEntriesTable.status, "open")))
      .returning({ id: timeEntriesTable.id });
    if (!updated) continue;
    closed += 1;

    try {
      const [worker] = await db
        .select({ name: workersTable.name })
        .from(workersTable)
        .where(eq(workersTable.id, entry.workerId));
      await db.insert(notificationsTable).values({
        companyId: entry.companyId,
        type: "timesheet_auto_closed",
        title: `Missing clock-out: ${worker?.name ?? `Worker #${entry.workerId}`}`,
        message:
          "A time entry was left open and has been auto-closed with zero hours. " +
          "Correct the clock-out time on the Timesheets page before approving the week.",
        relatedType: "time_entry",
        relatedId: entry.id,
      });
      notified += 1;
    } catch (err) {
      console.error(`[TimeClock] Auto-close notification failed for entry ${entry.id}:`, err);
    }
  }
  return { closed, notified };
}
