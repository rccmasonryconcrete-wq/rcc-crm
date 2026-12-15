import { pgTable, text, timestamp, primaryKey } from "drizzle-orm/pg-core";

// Cross-instance/restart claims for the API server's scheduled sweeps.
//
// Production runs on autoscale: instances sleep, wake on traffic, restart on
// deploys, and can run in parallel. An in-memory "already ran today" flag
// therefore can't stop two processes from both running the same daily sweep
// (e.g. the 10am lead follow-up emails). Each sweep instead claims its
// (name, period_key) row here with INSERT ... ON CONFLICT DO NOTHING before
// running — only the process that wins the insert runs the sweep for that
// period. period_key is the Eastern day (YYYY-MM-DD) for daily sweeps, the
// week's Monday date for weekly ones, and YYYY-MM for monthly ones.
//
// A claim is a LEASE, not a permanent mark: completed_at is stamped only
// after the sweep finishes. If the owning process crashes mid-run (SIGKILL,
// autoscale eviction), the claim's completed_at stays NULL and any process
// may take the claim over once claimed_at is older than the lease window —
// so a crash never permanently suppresses a sweep for its period. A sweep
// that throws deletes its claim immediately for a faster retry.
// `owner` is the fencing token: a random id minted per claim/takeover.
// Completion and release must match it, so a stale owner that lost its
// lease to a takeover can no longer stamp or delete the successor's claim.
export const schedulerRunsTable = pgTable(
  "scheduler_runs",
  {
    name: text("name").notNull(),
    periodKey: text("period_key").notNull(),
    owner: text("owner"),
    claimedAt: timestamp("claimed_at").notNull().defaultNow(),
    completedAt: timestamp("completed_at"),
  },
  (table) => [primaryKey({ columns: [table.name, table.periodKey] })],
);

export type SchedulerRun = typeof schedulerRunsTable.$inferSelect;
