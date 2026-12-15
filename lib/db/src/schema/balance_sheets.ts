import { pgTable, serial, text, decimal, boolean, timestamp, jsonb, integer, unique } from "drizzle-orm/pg-core";
import { companiesTable } from "./companies";

export const balanceSheetsTable = pgTable("balance_sheets", {
  id: serial("id").primaryKey(),
  companyId: integer("company_id").notNull().references(() => companiesTable.id),
  period: text("period").notNull(),

  // Assets
  cashAndEquivalents: decimal("cash_and_equivalents", { precision: 12, scale: 2 }).notNull().default("0"),
  accountsReceivable: decimal("accounts_receivable", { precision: 12, scale: 2 }).notNull().default("0"),
  materialsInventory: decimal("materials_inventory", { precision: 12, scale: 2 }).notNull().default("0"),
  totalCurrentAssets: decimal("total_current_assets", { precision: 12, scale: 2 }).notNull().default("0"),
  fixedAssets: decimal("fixed_assets", { precision: 12, scale: 2 }).notNull().default("0"),
  totalAssets: decimal("total_assets", { precision: 12, scale: 2 }).notNull().default("0"),

  // Liabilities
  unearnedRevenue: decimal("unearned_revenue", { precision: 12, scale: 2 }).notNull().default("0"),
  totalCurrentLiabilities: decimal("total_current_liabilities", { precision: 12, scale: 2 }).notNull().default("0"),
  totalLiabilities: decimal("total_liabilities", { precision: 12, scale: 2 }).notNull().default("0"),

  // Equity
  retainedEarnings: decimal("retained_earnings", { precision: 12, scale: 2 }).notNull().default("0"),
  ownersEquity: decimal("owners_equity", { precision: 12, scale: 2 }).notNull().default("0"),
  totalEquity: decimal("total_equity", { precision: 12, scale: 2 }).notNull().default("0"),

  // Breakdown detail (JSON)
  breakdown: jsonb("breakdown"),
  notified: boolean("notified").notNull().default(false),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
}, (table) => [
  unique("balance_sheets_company_period_unique").on(table.companyId, table.period),
]);

export type BalanceSheet = typeof balanceSheetsTable.$inferSelect;
export type InsertBalanceSheet = typeof balanceSheetsTable.$inferInsert;
