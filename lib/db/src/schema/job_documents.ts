import { pgTable, serial, integer, text, timestamp, index } from "drizzle-orm/pg-core";
import { jobsTable } from "./jobs";
import { companiesTable } from "./companies";

export const jobDocumentsTable = pgTable("job_documents", {
  id: serial("id").primaryKey(),
  companyId: integer("company_id").notNull().references(() => companiesTable.id),
  jobId: integer("job_id").notNull().references(() => jobsTable.id, { onDelete: "cascade" }),
  objectPath: text("object_path"),
  driveFileId: text("drive_file_id"),
  fileName: text("file_name").notNull(),
  fileType: text("file_type"),
  category: text("category").notNull().default("general"),
  notes: text("notes"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
}, (table) => [
  // Supports the duplicate-document detection pass in `deduplicateDocuments`,
  // which groups by (company_id, job_id, file_name) to find attachments
  // uploaded twice for the same job. With this index Postgres can satisfy the
  // ROW_NUMBER() partition lookup from the index alone instead of pulling the
  // full row set into Node.
  index("job_documents_company_job_filename_idx").on(
    table.companyId,
    table.jobId,
    table.fileName,
  ),
]);

export type JobDocument = typeof jobDocumentsTable.$inferSelect;
export type InsertJobDocument = typeof jobDocumentsTable.$inferInsert;
