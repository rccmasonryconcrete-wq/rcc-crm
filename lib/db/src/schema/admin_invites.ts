import { integer, pgTable, serial, text, timestamp } from "drizzle-orm/pg-core";

// Admin-initiated teammate invites. Once the one-time setup code is consumed
// (`companies.admin_setup_code_hash` cleared), this is the ONLY way to mint a
// new personal admin account: a signed-in admin invites an email, the invitee
// opens a single-use expiring link and picks a password.
//
// Like password_reset_tokens, only a SHA-256 hash of the raw token is stored —
// a database leak must not hand out live invite links. Single-use is enforced
// by atomically stamping consumed_at.
export const adminInvitesTable = pgTable("admin_invites", {
  id: serial("id").primaryKey(),
  companyId: integer("company_id").notNull(),
  email: text("email").notNull(),
  name: text("name"),
  tokenHash: text("token_hash").notNull().unique(),
  invitedByEmail: text("invited_by_email"),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  consumedAt: timestamp("consumed_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export type AdminInvite = typeof adminInvitesTable.$inferSelect;
