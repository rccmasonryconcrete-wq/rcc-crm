import { pgTable, serial, text, integer, decimal, timestamp, jsonb, boolean, unique } from "drizzle-orm/pg-core";
import { createInsertSchema } from "drizzle-zod";
import { z } from "zod/v4";
import { clientsTable } from "./clients";
import { jobsTable } from "./jobs";
import { estimatesTable } from "./estimates";
import { companiesTable } from "./companies";

export const invoicesTable = pgTable("invoices", {
  id: serial("id").primaryKey(),
  companyId: integer("company_id").notNull().references(() => companiesTable.id),
  invoiceNumber: text("invoice_number").notNull(),
  clientId: integer("client_id").notNull().references(() => clientsTable.id),
  jobId: integer("job_id").references(() => jobsTable.id),
  estimateId: integer("estimate_id").references(() => estimatesTable.id),
  title: text("title").notNull(),
  status: text("status").notNull().default("draft"),
  subtotal: decimal("subtotal", { precision: 12, scale: 2 }).notNull().default("0"),
  taxRate: decimal("tax_rate", { precision: 5, scale: 4 }).notNull().default("0"),
  taxAmount: decimal("tax_amount", { precision: 12, scale: 2 }).notNull().default("0"),
  total: decimal("total", { precision: 12, scale: 2 }).notNull().default("0"),
  amountPaid: decimal("amount_paid", { precision: 12, scale: 2 }).notNull().default("0"),
  balance: decimal("balance", { precision: 12, scale: 2 }).notNull().default("0"),
  notes: text("notes"),
  lineItems: jsonb("line_items").notNull().default([]),
  dueDate: text("due_date"),
  paidDate: text("paid_date"),
  // Whether the contractor working the job has been paid out for this
  // invoice's work. Independent of `status` ("paid" = the client paid us).
  contractorPaidOut: boolean("contractor_paid_out").notNull().default(false),
  paymentScheduleType: text("payment_schedule_type").notNull().default("standard"),
  paymentMilestones: jsonb("payment_milestones").notNull().default([]),
  attachments: jsonb("attachments").notNull().default([]),
  stripePaymentIntentId: text("stripe_payment_intent_id"),
  // Stamped when the post-payment "leave us a Google review" email was sent
  // to the client. NULL = not sent yet. Ensures the review request goes out
  // at most once per invoice, even if the paid status is toggled repeatedly.
  reviewEmailSentAt: timestamp("review_email_sent_at"),
  // Stamped when the automated overdue-payment reminder email was sent to the
  // client by the unpaid-invoice sweep. NULL = not sent yet. Stamped only
  // after a successful send so transient failures retry on the next daily
  // sweep; ensures the client is nudged at most once per invoice.
  paymentReminderSentAt: timestamp("payment_reminder_sent_at"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
}, (table) => [
  // Database-level safety net for the invoice-number race condition: even
  // if two callers somehow compute the same number, only one INSERT can
  // succeed per (company_id, invoice_number) tuple.
  unique("invoices_company_invoice_number_unique").on(table.companyId, table.invoiceNumber),
]);

export const insertInvoiceSchema = createInsertSchema(invoicesTable).omit({ id: true, createdAt: true, updatedAt: true });
export type InsertInvoice = z.infer<typeof insertInvoiceSchema>;
export type Invoice = typeof invoicesTable.$inferSelect;
