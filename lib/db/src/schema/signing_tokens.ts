import { pgTable, serial, text, integer, timestamp } from "drizzle-orm/pg-core";
import { createInsertSchema } from "drizzle-zod";
import { z } from "zod/v4";
import { clientsTable } from "./clients";
import { companiesTable } from "./companies";

export const signingTokensTable = pgTable("signing_tokens", {
  id: serial("id").primaryKey(),
  companyId: integer("company_id").notNull().references(() => companiesTable.id),
  token: text("token").notNull().unique(),
  documentType: text("document_type").notNull(),
  documentId: integer("document_id").notNull(),
  attachmentIndex: integer("attachment_index"),
  clientId: integer("client_id").notNull().references(() => clientsTable.id),
  status: text("status").notNull().default("pending"),
  sentVia: text("sent_via").notNull().default("email"),
  documentName: text("document_name"),
  // Plat-upload tokens only: when the "still waiting for your plat of
  // survey" reminder email was sent. NULL = not reminded yet. Set at most
  // once, so the reminder can never send twice.
  reminderSentAt: timestamp("reminder_sent_at"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
});

export const insertSigningTokenSchema = createInsertSchema(signingTokensTable).omit({ id: true, createdAt: true, updatedAt: true });
export type InsertSigningToken = z.infer<typeof insertSigningTokenSchema>;
export type SigningToken = typeof signingTokensTable.$inferSelect;
