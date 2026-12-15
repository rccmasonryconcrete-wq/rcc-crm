import { pgTable, serial, text, timestamp, integer, date, index, uniqueIndex } from "drizzle-orm/pg-core";
import { companiesTable } from "./companies";
import { workersTable } from "./workers";
import { jobsTable } from "./jobs";

// One row per worker shift: clock-in → clock-out against a job, with unpaid
// break minutes accumulated as the worker starts/ends breaks. Weekly
// timesheets, overtime math, and payroll pre-fill are all derived from these
// rows (see api-server lib/timesheets.ts). A worker can have at most ONE
// "open" entry at a time (enforced by a partial unique index).
export const timeEntriesTable = pgTable("time_entries", {
  id: serial("id").primaryKey(),
  companyId: integer("company_id").notNull().references(() => companiesTable.id),
  workerId: integer("worker_id").notNull().references(() => workersTable.id),
  jobId: integer("job_id").notNull().references(() => jobsTable.id),
  clockInAt: timestamp("clock_in_at").notNull(),
  clockOutAt: timestamp("clock_out_at"),
  // Unpaid break time already accumulated on this entry, in whole minutes.
  breakMinutes: integer("break_minutes").notNull().default(0),
  // Non-null while the worker is currently ON a break; ending the break
  // folds the elapsed time into breakMinutes and nulls this out.
  breakStartedAt: timestamp("break_started_at"),
  // "open" (clocked in), "closed" (worker clocked out), "auto_closed"
  // (nightly sweep closed a forgotten entry — needs admin correction).
  status: text("status").notNull().default("open"),
  // Set by the auto-close sweep or the anomaly detector when the entry needs
  // admin attention (e.g. "missing_clock_out"). Cleared by an admin edit.
  flagReason: text("flag_reason"),
  // Audit trail for admin corrections: who edited, when, and why. An edit
  // note is REQUIRED whenever an admin changes an entry.
  editedBy: text("edited_by"),
  editNote: text("edit_note"),
  editedAt: timestamp("edited_at"),
  // Davis-Bacon work classification for this shift on a certified-payroll
  // job. NULL = fall back to the worker's default classification. Ignored
  // (and left NULL) on non-certified jobs.
  workClassification: text("work_classification"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
}, (table) => [
  index("time_entries_company_worker_in_idx").on(table.companyId, table.workerId, table.clockInAt),
  index("time_entries_company_in_idx").on(table.companyId, table.clockInAt),
]);

export type TimeEntry = typeof timeEntriesTable.$inferSelect;
export type InsertTimeEntry = typeof timeEntriesTable.$inferInsert;

// Per worker-week approval stamp. `weekStart` is the Eastern-local Sunday
// (YYYY-MM-DD) that starts the FLSA workweek. Approving locks the week:
// admin entry edits are rejected until it is unapproved, and payroll
// pre-fill only reads approved weeks.
export const timesheetApprovalsTable = pgTable("timesheet_approvals", {
  id: serial("id").primaryKey(),
  companyId: integer("company_id").notNull().references(() => companiesTable.id),
  workerId: integer("worker_id").notNull().references(() => workersTable.id),
  weekStart: date("week_start").notNull(),
  approvedBy: text("approved_by"),
  approvedAt: timestamp("approved_at").notNull().defaultNow(),
}, (table) => [
  uniqueIndex("timesheet_approvals_company_worker_week_idx").on(table.companyId, table.workerId, table.weekStart),
]);

export type TimesheetApproval = typeof timesheetApprovalsTable.$inferSelect;
export type InsertTimesheetApproval = typeof timesheetApprovalsTable.$inferInsert;
