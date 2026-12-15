import { pgTable, text, timestamp } from "drizzle-orm/pg-core";

export const startupMigrationsTable = pgTable("startup_migrations", {
  name: text("name").primaryKey(),
  ranAt: timestamp("ran_at", { withTimezone: true }).notNull().defaultNow(),
});

export type StartupMigration = typeof startupMigrationsTable.$inferSelect;
export type InsertStartupMigration = typeof startupMigrationsTable.$inferInsert;
