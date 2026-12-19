import { pgTable, serial, text, integer, boolean, timestamp, index, uniqueIndex, unique } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { companiesTable } from "./companies";
import { clientsTable } from "./clients";

const companyId = () => integer("company_id").notNull().references(() => companiesTable.id, { onDelete: "cascade" });
const clientId = () => integer("client_id").notNull().references(() => clientsTable.id, { onDelete: "cascade" });

// Ages and due dates are compared with the app server's clock, so rows are
// stamped by it ($defaultFn) rather than by the database's own time zone.

// Where each client's project stands, as last seen by the project manager.
export const pmProjectsTable = pgTable("pm_projects", {
  id: serial("id").primaryKey(),
  companyId: companyId(),
  clientId: clientId(),
  step: text("step").notNull(),
  stepSince: timestamp("step_since").notNull().defaultNow(),
  remindersSent: integer("reminders_sent").notNull().default(0),
  lastReminderAt: timestamp("last_reminder_at"),
  // True for work that predates switching the project manager on: the client
  // is not emailed about the step it was already at.
  quiet: boolean("quiet").notNull().default(false),
  // The contractor asked for no automatic emails to this client.
  paused: boolean("paused").notNull().default(false),
  createdAt: timestamp("created_at").notNull().defaultNow().$defaultFn(() => new Date()),
}, (t) => [unique("pm_projects_company_client_unique").on(t.companyId, t.clientId)]);
export type PmProject = typeof pmProjectsTable.$inferSelect;

// Client chat.
export const pmMessagesTable = pgTable("pm_messages", {
  id: serial("id").primaryKey(),
  companyId: companyId(),
  clientId: clientId(),
  // client | assistant | contractor
  role: text("role").notNull(),
  content: text("content").notNull(),
  createdAt: timestamp("created_at").notNull().defaultNow().$defaultFn(() => new Date()),
}, (t) => [index("pm_messages_company_client_idx").on(t.companyId, t.clientId, t.id)]);

// Questions waiting on the contractor.
export const pmQuestionsTable = pgTable("pm_questions", {
  id: serial("id").primaryKey(),
  companyId: companyId(),
  clientId: clientId(),
  // client_question, or the step the project manager needs an answer for
  kind: text("kind").notNull(),
  question: text("question").notNull(),
  status: text("status").notNull().default("open"), // open | answered | dismissed
  answer: text("answer"),
  overdueAt: timestamp("overdue_at"),
  createdAt: timestamp("created_at").notNull().defaultNow().$defaultFn(() => new Date()),
  answeredAt: timestamp("answered_at"),
}, (t) => [
  index("pm_questions_company_status_idx").on(t.companyId, t.status),
  // At most one open question per client for each step.
  uniqueIndex("pm_questions_one_open_per_kind").on(t.companyId, t.clientId, t.kind)
    .where(sql`status = 'open' AND kind <> 'client_question'`),
]);

// What the project manager has learned about ONE company. Never shared
// between companies. Only `approved` facts are ever used with clients.
export const pmKnowledgeTable = pgTable("pm_knowledge", {
  id: serial("id").primaryKey(),
  companyId: companyId(),
  topic: text("topic").notNull(),
  content: text("content").notNull(),
  approved: boolean("approved").notNull().default(false),
  createdAt: timestamp("created_at").notNull().defaultNow().$defaultFn(() => new Date()),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
}, (t) => [index("pm_knowledge_company_idx").on(t.companyId)]);

// One row per automatic email. The unique key is claimed before sending so
// restarts and parallel servers can't send the same email twice.
export const pmEmailsTable = pgTable("pm_emails", {
  id: serial("id").primaryKey(),
  companyId: companyId(),
  clientId: integer("client_id").references(() => clientsTable.id, { onDelete: "cascade" }),
  dedupeKey: text("dedupe_key").notNull().unique(),
  kind: text("kind").notNull(),
  subject: text("subject").notNull(),
  createdAt: timestamp("created_at").notNull().defaultNow().$defaultFn(() => new Date()),
}, (t) => [index("pm_emails_company_client_idx").on(t.companyId, t.clientId)]);

// Money a client paid (or started paying) through the contractor's Stripe.
export const clientPaymentsTable = pgTable("client_payments", {
  id: serial("id").primaryKey(),
  companyId: companyId(),
  clientId: clientId(),
  kind: text("kind").notNull(), // deposit | invoice
  jobId: integer("job_id"),
  invoiceId: integer("invoice_id"),
  milestoneIndex: integer("milestone_index"),
  amountCents: integer("amount_cents").notNull(),
  stripeSessionId: text("stripe_session_id").notNull().unique(),
  // open = not finished, processing = bank transfer on its way, paid, failed
  status: text("status").notNull().default("open"),
  createdAt: timestamp("created_at").notNull().defaultNow().$defaultFn(() => new Date()),
  paidAt: timestamp("paid_at"),
}, (t) => [index("client_payments_company_client_idx").on(t.companyId, t.clientId)]);
export type ClientPayment = typeof clientPaymentsTable.$inferSelect;
