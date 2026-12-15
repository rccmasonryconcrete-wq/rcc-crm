import { pgTable, serial, integer, text, timestamp } from "drizzle-orm/pg-core";
import { leadsTable } from "./leads";
import { companiesTable } from "./companies";

export const leadContractsTable = pgTable("lead_contracts", {
  id: serial("id").primaryKey(),
  companyId: integer("company_id").notNull().references(() => companiesTable.id),
  leadId: integer("lead_id").notNull().references(() => leadsTable.id, { onDelete: "cascade" }),
  objectPath: text("object_path").notNull(),
  fileName: text("file_name").notNull(),
  fileSize: integer("file_size"),
  contentType: text("content_type"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
});

export type LeadContract = typeof leadContractsTable.$inferSelect;
export type InsertLeadContract = typeof leadContractsTable.$inferInsert;
