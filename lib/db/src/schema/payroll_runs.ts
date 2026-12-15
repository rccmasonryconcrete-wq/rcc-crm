import { pgTable, serial, text, integer, decimal, timestamp, date, index, uniqueIndex } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { companiesTable } from "./companies";
import { workersTable } from "./workers";
import { jobsTable } from "./jobs";

export const payrollRunsTable = pgTable("payroll_runs", {
  id: serial("id").primaryKey(),
  companyId: integer("company_id").notNull().references(() => companiesTable.id),
  workerId: integer("worker_id").notNull().references(() => workersTable.id),
  // Snapshot of worker.classification at the time of the run. Either
  // "w2" or "1099". Lets us keep history accurate even if a worker
  // switches classifications later.
  classification: text("classification").notNull(),
  // For W2 runs: hours x hourlyRate. For 1099 runs: jobId is required
  // and gross == the worker's cut of that job's totalValue.
  jobId: integer("job_id").references(() => jobsTable.id),
  hours: decimal("hours", { precision: 10, scale: 2 }),
  hourlyRate: decimal("hourly_rate", { precision: 10, scale: 2 }),
  gross: decimal("gross", { precision: 12, scale: 2 }).notNull(),
  federalWithholdingPercent: decimal("federal_withholding_percent", { precision: 5, scale: 2 }),
  federalAmount: decimal("federal_amount", { precision: 12, scale: 2 }).notNull().default("0"),
  stateAmount: decimal("state_amount", { precision: 12, scale: 2 }).notNull().default("0"),
  socialSecurityAmount: decimal("social_security_amount", { precision: 12, scale: 2 }).notNull().default("0"),
  medicareAmount: decimal("medicare_amount", { precision: 12, scale: 2 }).notNull().default("0"),
  net: decimal("net", { precision: 12, scale: 2 }).notNull(),
  // "draft" while the office is reviewing hours ahead of a pay period (no
  // PDF receipt yet), "published" once finalized (PDF generated). Existing
  // rows default to "published" so history is unaffected.
  status: text("status").notNull().default("published"),
  notes: text("notes"),
  // The pay date that appears on the receipt and that summaries bucket
  // into YTD / month totals. Distinct from `createdAt` so that backdated
  // entries land in the correct accounting period.
  payDate: date("pay_date").notNull(),
  // When this W2 run's hours were pre-filled from approved timesheets,
  // these bound the Eastern-local date range (inclusive) the hours cover,
  // linking the run back to the timesheet period. NULL for manual runs.
  timesheetPeriodStart: date("timesheet_period_start"),
  timesheetPeriodEnd: date("timesheet_period_end"),
  // Drive file id of the saved PDF "receipt" for this run.
  driveFileId: text("drive_file_id"),
  driveWebViewLink: text("drive_web_view_link"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
}, (table) => [
  index("payroll_runs_company_created_idx").on(table.companyId, table.createdAt),
  index("payroll_runs_company_pay_date_idx").on(table.companyId, table.payDate),
  index("payroll_runs_company_worker_idx").on(table.companyId, table.workerId),
  index("payroll_runs_company_job_idx").on(table.companyId, table.jobId),
  // Race-safe duplicate-payment guard for 1099 contractors: enforces a
  // single payroll run per (company, worker, job) for 1099 runs. W2 runs
  // (with classification != '1099' or null jobId) are excluded by the
  // partial WHERE clause so hourly runs can repeat freely.
  uniqueIndex("payroll_runs_1099_unique_job_idx")
    .on(table.companyId, table.workerId, table.jobId)
    .where(sql`classification = '1099' AND job_id IS NOT NULL`),
]);

export type PayrollRun = typeof payrollRunsTable.$inferSelect;
export type InsertPayrollRun = typeof payrollRunsTable.$inferInsert;
