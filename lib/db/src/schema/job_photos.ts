import { pgTable, serial, integer, text, boolean, timestamp } from "drizzle-orm/pg-core";
import { jobsTable } from "./jobs";
import { workersTable } from "./workers";
import { companiesTable } from "./companies";

export const jobPhotosTable = pgTable("job_photos", {
  id: serial("id").primaryKey(),
  companyId: integer("company_id").notNull().references(() => companiesTable.id),
  jobId: integer("job_id").notNull().references(() => jobsTable.id, { onDelete: "cascade" }),
  workerId: integer("worker_id").references(() => workersTable.id, { onDelete: "set null" }),
  objectPath: text("object_path"),
  driveFileId: text("drive_file_id"),
  caption: text("caption"),
  visibleToClient: boolean("visible_to_client").notNull().default(true),
  createdAt: timestamp("created_at").notNull().defaultNow(),
});

export type JobPhoto = typeof jobPhotosTable.$inferSelect;
export type InsertJobPhoto = typeof jobPhotosTable.$inferInsert;
