import { pgTable, serial, integer, decimal, timestamp } from "drizzle-orm/pg-core";
import { invoicesTable } from "./invoices";
import { companiesTable } from "./companies";

export const depositAllocationsTable = pgTable("deposit_allocations", {
  id: serial("id").primaryKey(),
  companyId: integer("company_id").notNull().references(() => companiesTable.id),
  invoiceId: integer("invoice_id").notNull().references(() => invoicesTable.id, { onDelete: "cascade" }).unique(),
  profitPct: decimal("profit_pct", { precision: 5, scale: 2 }).notNull().default("0"),
  overheadPct: decimal("overhead_pct", { precision: 5, scale: 2 }).notNull().default("0"),
  materialsPct: decimal("materials_pct", { precision: 5, scale: 2 }).notNull().default("0"),
  laborPct: decimal("labor_pct", { precision: 5, scale: 2 }).notNull().default("0"),
  taxPct: decimal("tax_pct", { precision: 5, scale: 2 }).notNull().default("0"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
});

export type DepositAllocation = typeof depositAllocationsTable.$inferSelect;
export type InsertDepositAllocation = typeof depositAllocationsTable.$inferInsert;
