import { pgTable, serial, text, timestamp, jsonb, integer } from "drizzle-orm/pg-core";
import { companiesTable } from "./companies";

export const requestTokensTable = pgTable("request_tokens", {
  id: serial("id").primaryKey(),
  companyId: integer("company_id").notNull().references(() => companiesTable.id),
  token: text("token").notNull().unique(),
  status: text("status").notNull().default("pending"),
  recipientEmail: text("recipient_email"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
  submittedData: jsonb("submitted_data"),
  resultClientId: text("result_client_id"),
  resultEstimateId: text("result_estimate_id"),
});

export type RequestToken = typeof requestTokensTable.$inferSelect;
