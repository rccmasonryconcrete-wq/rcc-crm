import { pgTable, serial, text, integer, timestamp, unique, boolean } from "drizzle-orm/pg-core";
import { companiesTable } from "./companies";

// A contractor's QuickBooks Online login. Tokens are encrypted.
export const qboConnectionsTable = pgTable("qbo_connections", {
  companyId: integer("company_id").primaryKey().references(() => companiesTable.id, { onDelete: "cascade" }),
  realmId: text("realm_id"),
  qboCompanyName: text("qbo_company_name"),
  accessToken: text("access_token"),
  refreshToken: text("refresh_token"),
  accessExpiresAt: timestamp("access_expires_at"),
  needsReconnect: boolean("needs_reconnect").notNull().default(false),
  // Only invoices written after this are copied, so older ones a contractor
  // already typed into QuickBooks are never doubled.
  syncFrom: timestamp("sync_from"),
  itemId: text("item_id"),
  lastSyncAt: timestamp("last_sync_at"),
  oauthState: text("oauth_state"),
  oauthStateAt: timestamp("oauth_state_at"),
});

// Which CRM record became which QuickBooks record.
export const qboLinksTable = pgTable("qbo_links", {
  id: serial("id").primaryKey(),
  companyId: integer("company_id").notNull().references(() => companiesTable.id, { onDelete: "cascade" }),
  kind: text("kind").notNull(), // customer | invoice
  localId: integer("local_id").notNull(),
  qboId: text("qbo_id"),
  contentHash: text("content_hash"),
  paidCents: integer("paid_cents").notNull().default(0),
  error: text("error"),
  updatedAt: timestamp("updated_at").notNull().defaultNow().$defaultFn(() => new Date()),
}, (t) => [unique("qbo_links_company_kind_local_unique").on(t.companyId, t.kind, t.localId)]);
