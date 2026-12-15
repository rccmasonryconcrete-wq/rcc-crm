import { pgTable, text, integer, timestamp } from "drizzle-orm/pg-core";

// Durable login rate-limit / lockout counters (see api-server
// lib/loginRateLimit.ts). One row per "<scope>:<identifier>" key
// (e.g. "admin-login:jane@x.com"). Persisted so lockouts survive API
// server restarts and are shared across scaled-out instances.
//
// The api-server accesses this table exclusively through raw SQL
// (db.execute) so route tests' queue-based db mock is never disturbed;
// the drizzle definition exists so `drizzle push` (seed script /
// publish schema sync) knows about the table.
export const loginRateLimitsTable = pgTable("login_rate_limits", {
  key: text("key").primaryKey(),
  failureCount: integer("failure_count").notNull().default(0),
  windowStartedAt: timestamp("window_started_at", { withTimezone: true }).notNull().defaultNow(),
  lockedUntil: timestamp("locked_until", { withTimezone: true }),
});

export type LoginRateLimit = typeof loginRateLimitsTable.$inferSelect;
export type InsertLoginRateLimit = typeof loginRateLimitsTable.$inferInsert;
