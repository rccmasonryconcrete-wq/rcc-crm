import { pgTable, serial, varchar, timestamp, text, integer } from "drizzle-orm/pg-core";
import { companiesTable } from "./companies";

export const employeeApplicationsTable = pgTable("employee_applications", {
  id: serial("id").primaryKey(),
  companyId: integer("company_id").notNull().references(() => companiesTable.id),
  email: varchar("email").notNull(),
  fullName: varchar("full_name").notNull(),
  status: varchar("status", { length: 20 }).notNull().default("pending"),
  notes: text("notes"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow().$onUpdate(() => new Date()),
});

export type EmployeeApplication = typeof employeeApplicationsTable.$inferSelect;
export type InsertEmployeeApplication = typeof employeeApplicationsTable.$inferInsert;
