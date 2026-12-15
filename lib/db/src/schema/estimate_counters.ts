import { pgTable, integer, timestamp } from "drizzle-orm/pg-core";
import { companiesTable } from "./companies";

// Per-company monotonic counter that backs the estimate-number generator.
// The counter is the source of truth for "next" estimate numbers; concurrent
// allocations serialize on the per-company row lock that an upsert acquires,
// so no two callers can ever observe the same `val`. The unique
// (company_id, estimate_number) constraint on the estimates table is the
// safety net that catches any legacy/backfill code paths that bypass this
// counter.
export const estimateCountersTable = pgTable("estimate_counters", {
  companyId: integer("company_id")
    .primaryKey()
    .references(() => companiesTable.id),
  val: integer("val").notNull(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
});

export type EstimateCounter = typeof estimateCountersTable.$inferSelect;
export type InsertEstimateCounter = typeof estimateCountersTable.$inferInsert;
