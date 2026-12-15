import { pgTable, serial, integer, text, decimal, timestamp } from "drizzle-orm/pg-core";
import { jobsTable } from "./jobs";
import { workersTable } from "./workers";
import { companiesTable } from "./companies";

export const jobExpensesTable = pgTable("job_expenses", {
  id: serial("id").primaryKey(),
  companyId: integer("company_id").notNull().references(() => companiesTable.id),
  jobId: integer("job_id").references(() => jobsTable.id, { onDelete: "cascade" }),
  workerId: integer("worker_id").references(() => workersTable.id, { onDelete: "set null" }),
  category: text("category").notNull(),
  description: text("description").notNull(),
  amount: decimal("amount", { precision: 12, scale: 2 }).notNull().default("0"),
  receiptObjectPath: text("receipt_object_path"),
  receiptDriveFileId: text("receipt_drive_file_id"),
  date: text("date").notNull(),
  notes: text("notes"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
});

export type JobExpense = typeof jobExpensesTable.$inferSelect;
export type InsertJobExpense = typeof jobExpensesTable.$inferInsert;
