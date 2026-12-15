import { pgTable, serial, integer, decimal, text, timestamp, index } from "drizzle-orm/pg-core";
import { jobsTable } from "./jobs";
import { companiesTable } from "./companies";

// Deposits/payments logged against a specific Job Folder. Each row records an
// amount received and the date it came in, plus an optional free-text note.
// Add + delete only (no in-place editing); the Job Folder UI shows a running
// total. Scoped by company; cascades when the parent job is removed.
export const jobDepositsTable = pgTable("job_deposits", {
  id: serial("id").primaryKey(),
  companyId: integer("company_id").notNull().references(() => companiesTable.id),
  jobId: integer("job_id").notNull().references(() => jobsTable.id, { onDelete: "cascade" }),
  amount: decimal("amount", { precision: 12, scale: 2 }).notNull(),
  receivedDate: text("received_date").notNull(),
  note: text("note"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
}, (table) => [
  index("job_deposits_company_job_idx").on(table.companyId, table.jobId),
]);

export type JobDeposit = typeof jobDepositsTable.$inferSelect;
export type InsertJobDeposit = typeof jobDepositsTable.$inferInsert;
