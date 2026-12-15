import { pgTable, serial, text, timestamp } from "drizzle-orm/pg-core";

// One-time, expiring password-reset tokens for the self-service "forgot
// password" flow. Covers BOTH account kinds:
//   - accountType "admin"  → users.id (varchar uuid)
//   - accountType "worker" → workers.id (serial, stored as text)
//
// Only a SHA-256 hash of the raw token is stored — a database leak must not
// hand out live reset links. The raw token travels only inside the emailed
// URL. Single-use is enforced by atomically stamping used_at.
export const passwordResetTokensTable = pgTable("password_reset_tokens", {
  id: serial("id").primaryKey(),
  tokenHash: text("token_hash").notNull().unique(),
  accountType: text("account_type").notNull(), // "admin" | "worker"
  accountId: text("account_id").notNull(),
  email: text("email").notNull(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  usedAt: timestamp("used_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});
