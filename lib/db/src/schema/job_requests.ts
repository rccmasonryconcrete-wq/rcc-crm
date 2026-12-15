import { pgTable, serial, integer, text, decimal, timestamp, index, uniqueIndex } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { createInsertSchema } from "drizzle-zod";
import { z } from "zod/v4";
import { companiesTable } from "./companies";
import { jobsTable } from "./jobs";
import { workersTable } from "./workers";

// A worker's request to take an unassigned job. Requests deliberately keep
// pricing as review-only information: accepting one assigns the worker but
// never writes to a job, lead, payroll, or payout amount.
export const jobRequestsTable = pgTable("job_requests", {
  id: serial("id").primaryKey(),
  companyId: integer("company_id").notNull().references(() => companiesTable.id),
  jobId: integer("job_id").notNull().references(() => jobsTable.id, { onDelete: "cascade" }),
  workerId: integer("worker_id").notNull().references(() => workersTable.id, { onDelete: "cascade" }),
  pricingChoice: text("pricing_choice").notNull(),
  ownBidAmount: decimal("own_bid_amount", { precision: 12, scale: 2 }),
  status: text("status").notNull().default("pending"),
  decidedAt: timestamp("decided_at"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
}, (table) => [
  index("job_requests_company_status_created_idx").on(table.companyId, table.status, table.createdAt),
  index("job_requests_worker_created_idx").on(table.workerId, table.createdAt),
  index("job_requests_job_status_idx").on(table.jobId, table.status),
  // A worker may try again after a denial, but there can only ever be one
  // active (pending) request for the same job.
  uniqueIndex("job_requests_pending_worker_job_unique")
    .on(table.companyId, table.jobId, table.workerId)
    .where(sql`status = 'pending'`),
]);

export const insertJobRequestSchema = createInsertSchema(jobRequestsTable).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
  decidedAt: true,
});
export type InsertJobRequest = z.infer<typeof insertJobRequestSchema>;
export type JobRequest = typeof jobRequestsTable.$inferSelect;