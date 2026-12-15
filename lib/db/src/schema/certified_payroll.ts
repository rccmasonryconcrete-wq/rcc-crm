import { pgTable, serial, text, integer, decimal, timestamp, date, jsonb, index, uniqueIndex } from "drizzle-orm/pg-core";
import { companiesTable } from "./companies";
import { jobsTable } from "./jobs";

// Davis-Bacon work classifications for a certified-payroll (prevailing wage)
// job. Each classification carries the prevailing BASE hourly wage and the
// hourly FRINGE rate from the wage determination the admin entered. Time
// entries reference classifications by NAME (snapshot semantics: renaming a
// classification does not rewrite historical entries).
export const workClassificationsTable = pgTable("work_classifications", {
  id: serial("id").primaryKey(),
  companyId: integer("company_id").notNull().references(() => companiesTable.id),
  jobId: integer("job_id").notNull().references(() => jobsTable.id),
  name: text("name").notNull(),
  // Prevailing base hourly wage (dollars).
  baseWage: decimal("base_wage", { precision: 10, scale: 2 }).notNull(),
  // Hourly fringe-benefit rate (dollars) from the wage determination.
  fringeRate: decimal("fringe_rate", { precision: 10, scale: 2 }).notNull().default("0"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
}, (table) => [
  uniqueIndex("work_classifications_job_name_idx").on(table.jobId, table.name),
  index("work_classifications_company_job_idx").on(table.companyId, table.jobId),
]);

export type WorkClassification = typeof workClassificationsTable.$inferSelect;
export type InsertWorkClassification = typeof workClassificationsTable.$inferInsert;

// One generated WH-347 certified payroll report per (job, work week).
// `payrollNumber` is sequential per job (1, 2, 3, …) in week order and is
// KEPT when a week's report is regenerated — regeneration replaces the data
// snapshot in place instead of burning a new number. The full assembled row
// structure (per-worker daily hours, rates, grosses, deductions, net) plus
// the incomplete-data warnings live in `data`/`warnings` so the PDF can be
// re-rendered at any time exactly as generated.
export const certifiedPayrollReportsTable = pgTable("certified_payroll_reports", {
  id: serial("id").primaryKey(),
  companyId: integer("company_id").notNull().references(() => companiesTable.id),
  jobId: integer("job_id").notNull().references(() => jobsTable.id),
  payrollNumber: integer("payroll_number").notNull(),
  // Sunday that starts the work week (matches timesheet weeks).
  weekStart: date("week_start").notNull(),
  // Saturday the week ends on — the WH-347 "For week ending" date.
  weekEnding: date("week_ending").notNull(),
  data: jsonb("data").notNull(),
  warnings: jsonb("warnings").notNull().default([]),
  // Compliance acknowledgment: when generation produced blocking warnings
  // (unapproved timesheet week / missing classification), the admin must
  // explicitly acknowledge them before the report is stored. Who + when are
  // recorded here; NULL means the report was generated with no blocking
  // warnings outstanding.
  warningsAcknowledgedAt: timestamp("warnings_acknowledged_at"),
  warningsAcknowledgedBy: text("warnings_acknowledged_by"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
}, (table) => [
  uniqueIndex("certified_payroll_reports_job_week_idx").on(table.companyId, table.jobId, table.weekStart),
  // Safety net for the sequential numbering: even if two generations race
  // past the advisory lock, duplicate payroll numbers are impossible.
  uniqueIndex("certified_payroll_reports_job_number_idx").on(table.companyId, table.jobId, table.payrollNumber),
  index("certified_payroll_reports_company_job_idx").on(table.companyId, table.jobId),
]);

export type CertifiedPayrollReport = typeof certifiedPayrollReportsTable.$inferSelect;
export type InsertCertifiedPayrollReport = typeof certifiedPayrollReportsTable.$inferInsert;
