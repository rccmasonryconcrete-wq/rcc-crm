import { pgTable, serial, text, integer, decimal, timestamp, jsonb, unique, uniqueIndex } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { createInsertSchema } from "drizzle-zod";
import { z } from "zod/v4";
import { clientsTable } from "./clients";
import { jobsTable } from "./jobs";
import { companiesTable } from "./companies";

export const estimatesTable = pgTable("estimates", {
  id: serial("id").primaryKey(),
  companyId: integer("company_id").notNull().references(() => companiesTable.id),
  estimateNumber: text("estimate_number").notNull(),
  clientId: integer("client_id").notNull().references(() => clientsTable.id),
  jobId: integer("job_id").references(() => jobsTable.id),
  title: text("title").notNull(),
  status: text("status").notNull().default("draft"),
  subtotal: decimal("subtotal", { precision: 12, scale: 2 }).notNull().default("0"),
  taxRate: decimal("tax_rate", { precision: 5, scale: 4 }).notNull().default("0"),
  taxAmount: decimal("tax_amount", { precision: 12, scale: 2 }).notNull().default("0"),
  total: decimal("total", { precision: 12, scale: 2 }).notNull().default("0"),
  notes: text("notes"),
  // Server-owned, immutable policy snapshot; populated by the publish/sign trigger.
  customerTerms: jsonb("customer_terms"),
  lineItems: jsonb("line_items").notNull().default([]),
  validUntil: text("valid_until"),
  // Optional site-visit (walk-through) date for a draft estimate, stored as
  // a plain `yyyy-MM-dd` string to match `schedule.date` / `jobs.start_date`.
  // Setting it auto-books a linked `site_visit` entry on the calendar.
  siteVisitDate: text("site_visit_date"),
  // Optional start time (`HH:mm`) and crew for the walk-through. These ride
  // along with `siteVisitDate` and are mirrored onto the linked `site_visit`
  // schedule row so the calendar can show when the visit happens and who's
  // going. Both are nullable — a date can be booked without a time or crew.
  siteVisitTime: text("site_visit_time"),
  siteVisitCrew: text("site_visit_crew"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
  // Optional client-supplied idempotency key. When a create request is
  // retried (double-click, flaky network) with the same key, the server
  // returns the previously-created row instead of inserting a duplicate.
  idempotencyKey: text("idempotency_key"),
}, (table) => [
  // Database-level safety net for the estimate-number race condition: even
  // if two callers somehow compute the same number, only one INSERT can
  // succeed per (company_id, estimate_number) tuple.
  unique("estimates_company_estimate_number_unique").on(table.companyId, table.estimateNumber),
  uniqueIndex("estimates_company_idempotency_key_unique")
    .on(table.companyId, table.idempotencyKey)
    .where(sql`${table.idempotencyKey} IS NOT NULL`),
]);

export const insertEstimateSchema = createInsertSchema(estimatesTable).omit({ id: true, createdAt: true, updatedAt: true });
export type InsertEstimate = z.infer<typeof insertEstimateSchema>;
export type Estimate = typeof estimatesTable.$inferSelect;
