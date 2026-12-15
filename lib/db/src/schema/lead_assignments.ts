import { pgTable, serial, integer, boolean, timestamp, decimal, uniqueIndex, index } from "drizzle-orm/pg-core";
import { companiesTable } from "./companies";
import { leadsTable } from "./leads";
import { workersTable } from "./workers";

// Join table linking leads to the workers assigned to them. Exactly one row
// per (lead, worker) pair, and at most one row per lead may have
// is_primary = true (enforced at the app layer; see setLeadAssignments).
// `leads.assigned_worker_id` is kept in sync as a denormalized pointer to
// the current primary worker so existing single-worker queries (payouts,
// joins on assigned_worker_id) keep working unchanged.
export const leadAssignmentsTable = pgTable("lead_assignments", {
  id: serial("id").primaryKey(),
  companyId: integer("company_id").notNull().references(() => companiesTable.id),
  leadId: integer("lead_id").notNull().references(() => leadsTable.id, { onDelete: "cascade" }),
  workerId: integer("worker_id").notNull().references(() => workersTable.id, { onDelete: "cascade" }),
  isPrimary: boolean("is_primary").notNull().default(false),
  // Planned labor hours for this worker on this job. Prefilled from the AI
  // labor estimate and editable by the office; W2 hours here seed the
  // payroll draft rows the office reviews before publishing.
  plannedHours: decimal("planned_hours", { precision: 10, scale: 2 }),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
}, (table) => [
  uniqueIndex("lead_assignments_lead_worker_unique").on(table.leadId, table.workerId),
  index("lead_assignments_worker_idx").on(table.workerId),
  index("lead_assignments_lead_idx").on(table.leadId),
]);

export type LeadAssignment = typeof leadAssignmentsTable.$inferSelect;
export type InsertLeadAssignment = typeof leadAssignmentsTable.$inferInsert;
