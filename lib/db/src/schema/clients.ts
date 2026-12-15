import { pgTable, serial, text, integer, decimal, timestamp, index, uniqueIndex } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { createInsertSchema } from "drizzle-zod";
import { z } from "zod/v4";
import { companiesTable } from "./companies";

export const clientsTable = pgTable("clients", {
  id: serial("id").primaryKey(),
  companyId: integer("company_id").notNull().references(() => companiesTable.id),
  firstName: text("first_name").notNull(),
  lastName: text("last_name").notNull(),
  company: text("company"),
  email: text("email"),
  phone: text("phone"),
  address: text("address"),
  city: text("city"),
  state: text("state"),
  zip: text("zip"),
  notes: text("notes"),
  status: text("status").notNull().default("active"),
  portalToken: text("portal_token").unique(),
  stripeCustomerId: text("stripe_customer_id"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
  deletedAt: timestamp("deleted_at"),
  // Optional client-supplied idempotency key. When a create request is
  // retried (double-click, flaky network) with the same key, the server
  // returns the previously-created row instead of inserting a duplicate.
  idempotencyKey: text("idempotency_key"),
}, (table) => [
  // Partial unique index so two concurrent inserts with the same key
  // collide at the DB layer; rows without a key are unaffected.
  uniqueIndex("clients_company_idempotency_key_unique")
    .on(table.companyId, table.idempotencyKey)
    .where(sql`${table.idempotencyKey} IS NOT NULL`),
  index("clients_company_email_norm_idx").on(
    table.companyId,
    sql`lower(trim(${table.email}))`,
  ),
  index("clients_company_phone_name_norm_idx").on(
    table.companyId,
    sql`right(regexp_replace(${table.phone}, '[^0-9]', '', 'g'), 10)`,
    sql`lower(regexp_replace(trim(${table.firstName} || ' ' || ${table.lastName}), '[[:space:]]+', ' ', 'g'))`,
  ),
]);

export const insertClientSchema = createInsertSchema(clientsTable).omit({ id: true, createdAt: true, updatedAt: true });
export type InsertClient = z.infer<typeof insertClientSchema>;
export type Client = typeof clientsTable.$inferSelect;
