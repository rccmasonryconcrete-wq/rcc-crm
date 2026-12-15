import { pgTable, serial, text, integer, timestamp, uniqueIndex } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { createInsertSchema } from "drizzle-zod";
import { z } from "zod/v4";
import { jobsTable } from "./jobs";
import { clientsTable } from "./clients";
import { companiesTable } from "./companies";
import { estimatesTable } from "./estimates";

export const scheduleTable = pgTable("schedule", {
  id: serial("id").primaryKey(),
  companyId: integer("company_id").notNull().references(() => companiesTable.id),
  jobId: integer("job_id").references(() => jobsTable.id),
  clientId: integer("client_id").references(() => clientsTable.id),
  // Links a `site_visit` entry back to the draft estimate that booked it so
  // re-saving the draft's site-visit date updates this single row instead of
  // creating duplicates.
  estimateId: integer("estimate_id").references(() => estimatesTable.id),
  title: text("title").notNull(),
  date: text("date").notNull(),
  startTime: text("start_time"),
  endTime: text("end_time"),
  crew: text("crew"),
  notes: text("notes"),
  type: text("type").notNull().default("job"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
}, (table) => [
  uniqueIndex("schedule_unique_estimate_date_company_idx")
    .on(table.companyId, table.date)
    .where(sql`${table.type} = 'estimate_request'`),
  // One site-visit calendar entry per draft estimate. The sync helper finds
  // and updates the existing row, but this partial unique index is the
  // DB-level safety net against duplicate site-visit entries.
  uniqueIndex("schedule_unique_site_visit_estimate_idx")
    .on(table.companyId, table.estimateId)
    .where(sql`${table.type} = 'site_visit'`),
]);

export const insertScheduleSchema = createInsertSchema(scheduleTable).omit({ id: true, createdAt: true, updatedAt: true });
export type InsertSchedule = z.infer<typeof insertScheduleSchema>;
export type Schedule = typeof scheduleTable.$inferSelect;
