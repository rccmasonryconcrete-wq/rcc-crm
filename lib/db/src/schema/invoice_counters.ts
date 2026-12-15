import { pgTable, integer, timestamp } from "drizzle-orm/pg-core";
import { companiesTable } from "./companies";

// Per-company monotonic counter that backs the invoice-number generator.
// The counter is the source of truth for "next" invoice numbers; concurrent
// allocations serialize on the per-company row lock that an upsert acquires,
// so no two callers can ever observe the same `val`. The unique
// (company_id, invoice_number) constraint on the invoices table is the
// safety net that catches any legacy/backfill code paths that bypass this
// counter.
export const invoiceCountersTable = pgTable("invoice_counters", {
  companyId: integer("company_id")
    .primaryKey()
    .references(() => companiesTable.id),
  val: integer("val").notNull(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
});

export type InvoiceCounter = typeof invoiceCountersTable.$inferSelect;
export type InsertInvoiceCounter = typeof invoiceCountersTable.$inferInsert;
