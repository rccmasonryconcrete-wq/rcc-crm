import { pgTable, serial, text, integer, timestamp, index } from "drizzle-orm/pg-core";
import { companiesTable } from "./companies";

// Tombstones for intentionally deleted leads. When an admin deletes a lead,
// enough identifying info is copied here so the startup repair sweeps
// (backfillLeadsForOrphanedEstimates, the orphan customer-request repair)
// can tell "this quote's lead was deleted on purpose" apart from "this
// quote's lead was lost to a bug" — and never resurrect the former.
//
// No FK to leads (the lead row is gone) and no FK to clients (the client may
// be deleted later); clientId is a plain pointer used only for matching.
export const leadDeletionTombstonesTable = pgTable("lead_deletion_tombstones", {
  id: serial("id").primaryKey(),
  companyId: integer("company_id").notNull().references(() => companiesTable.id),
  // The strongest match key: the quote/RCC number the deleted lead carried.
  rccNumber: text("rcc_number"),
  // Fallback match keys, mirroring what the backfill uses to build a lead.
  clientId: integer("client_id"),
  email: text("email"),
  phone: text("phone"),
  firstName: text("first_name"),
  lastName: text("last_name"),
  deletedAt: timestamp("deleted_at").notNull().defaultNow(),
}, (table) => [
  index("lead_tombstones_company_rcc_idx").on(table.companyId, table.rccNumber),
  index("lead_tombstones_company_client_idx").on(table.companyId, table.clientId),
]);

export type LeadDeletionTombstone = typeof leadDeletionTombstonesTable.$inferSelect;
