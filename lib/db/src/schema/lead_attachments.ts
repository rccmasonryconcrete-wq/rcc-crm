import { pgTable, serial, integer, text, timestamp } from "drizzle-orm/pg-core";
import { leadsTable } from "./leads";
import { workersTable } from "./workers";
import { companiesTable } from "./companies";

export const leadAttachmentsTable = pgTable("lead_attachments", {
  id: serial("id").primaryKey(),
  companyId: integer("company_id").notNull().references(() => companiesTable.id),
  leadId: integer("lead_id").notNull().references(() => leadsTable.id, { onDelete: "cascade" }),
  workerId: integer("worker_id").references(() => workersTable.id, { onDelete: "set null" }),
  driveFileId: text("drive_file_id").notNull(),
  fileName: text("file_name").notNull(),
  fileType: text("file_type"),
  kind: text("kind").notNull().default("document"),
  notes: text("notes"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
});

export type LeadAttachment = typeof leadAttachmentsTable.$inferSelect;
export type InsertLeadAttachment = typeof leadAttachmentsTable.$inferInsert;
