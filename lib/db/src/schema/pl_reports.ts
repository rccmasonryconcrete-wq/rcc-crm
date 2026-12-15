import { pgTable, serial, text, decimal, jsonb, boolean, timestamp, integer, unique } from "drizzle-orm/pg-core";
import { companiesTable } from "./companies";

export const plReportsTable = pgTable("pl_reports", {
  id: serial("id").primaryKey(),
  companyId: integer("company_id").notNull().references(() => companiesTable.id),
  period: text("period").notNull(),
  revenue: decimal("revenue", { precision: 12, scale: 2 }).notNull().default("0"),
  cogs: decimal("cogs", { precision: 12, scale: 2 }).notNull().default("0"),
  grossProfit: decimal("gross_profit", { precision: 12, scale: 2 }).notNull().default("0"),
  overhead: decimal("overhead", { precision: 12, scale: 2 }).notNull().default("0"),
  operatingProfit: decimal("operating_profit", { precision: 12, scale: 2 }).notNull().default("0"),
  tax: decimal("tax", { precision: 12, scale: 2 }).notNull().default("0"),
  netProfit: decimal("net_profit", { precision: 12, scale: 2 }).notNull().default("0"),
  breakdown: jsonb("breakdown").notNull().default({}),
  notified: boolean("notified").notNull().default(false),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
}, (table) => [
  unique("pl_reports_company_period_unique").on(table.companyId, table.period),
]);

export type PlReport = typeof plReportsTable.$inferSelect;
