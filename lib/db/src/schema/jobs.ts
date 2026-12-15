import { pgTable, serial, text, integer, decimal, timestamp, boolean, index } from "drizzle-orm/pg-core";
import { createInsertSchema } from "drizzle-zod";
import { z } from "zod/v4";
import { clientsTable } from "./clients";
import { companiesTable } from "./companies";

export const jobsTable = pgTable("jobs", {
  id: serial("id").primaryKey(),
  companyId: integer("company_id").notNull().references(() => companiesTable.id),
  title: text("title").notNull(),
  clientId: integer("client_id").notNull().references(() => clientsTable.id),
  jobType: text("job_type").notNull().default("concrete"),
  status: text("status").notNull().default("pending"),
  description: text("description"),
  address: text("address"),
  city: text("city"),
  state: text("state"),
  startDate: text("start_date"),
  endDate: text("end_date"),
  squareFootage: decimal("square_footage", { precision: 10, scale: 2 }),
  concreteDepth: decimal("concrete_depth", { precision: 5, scale: 2 }),
  concreteMix: text("concrete_mix"),
  estimatedYards: decimal("estimated_yards", { precision: 10, scale: 2 }),
  notes: text("notes"),
  totalValue: decimal("total_value", { precision: 12, scale: 2 }),
  phase: text("phase"),
  crew: text("crew"),
  // Set to `now()` when an admin marks the job's permit task complete from
  // the dashboard Permits card. Treated together with a permit-category
  // job_documents row as the "permit is in" signal — see
  // POST /api/jobs/:jobId/permit/complete which refuses to set this
  // column unless at least one permit document exists.
  permitCompletedAt: timestamp("permit_completed_at"),
  // RTP (Ready To Proceed) checklist fields. The lead lives at stage="rtp"
  // while these are worked through; once the required boxes are satisfied the
  // job gets a startDate and the lead advances to "scheduled".
  //
  // Free-text link/reference the office sends the customer to collect the
  // deposit (a Stripe/QuickBooks payment link, etc.). Manual entry only.
  depositLink: text("deposit_link"),
  // Manual checkbox — the permit application has been submitted to the
  // municipality. Not auto-derived from anything; default off.
  permitAppSubmitted: boolean("permit_app_submitted").notNull().default(false),
  // Manual OVERRIDE for the "Permit Approved?" box. NULL = follow the
  // auto-tracked value (permitCompletedAt IS NOT NULL); true/false = the
  // admin forced the box on/off regardless of the auto value. Checking the
  // box normally goes through POST /jobs/:id/permit/complete (doc-gated) so
  // it stays two-way synced with the dashboard; this column only records an
  // explicit manual divergence.
  permitApprovedOverride: boolean("permit_approved_override"),
  // Manual OVERRIDE for the "25% deposit paid?" box. NULL = follow the
  // auto-tracked value (a deposit has been recorded in the Payment Tracker,
  // i.e. SUM(job_deposits.amount) > 0); true/false = admin forced it.
  depositPaidOverride: boolean("deposit_paid_override"),
  // Set to `now()` when the job's invoice is marked Paid. An archived job is
  // hidden from every active view (Scheduled Leads, Jobs, Calendar,
  // Dashboard) and only surfaces through its now-Paid invoice in the
  // Invoices "Archived" folder. Soft-archive, not delete: all linked
  // receipts/expenses/documents/photos are preserved. Cleared back to null
  // if the invoice is later un-marked as paid.
  archivedAt: timestamp("archived_at"),
  // Set to `now()` when the automatic "2 days before your job" appointment
  // reminder email has been sent to the client. NULL = not yet sent. The
  // daily scheduler sweep only emails jobs where this is unset, so a job
  // never receives duplicate auto-reminders on repeated runs. The existing
  // manual "Send reminder" button does not touch this column.
  autoReminderSentAt: timestamp("auto_reminder_sent_at"),
  // Set to `now()` when the combined "thanks for signing + 25% deposit
  // request" email (with the deposit link) has been sent to the client.
  // NULL = not yet sent. The RTP checklist PATCH only emails when the
  // deposit link transitions empty -> non-empty AND this is unset, so
  // editing/clearing/re-entering the link never re-sends the email.
  depositEmailSentAt: timestamp("deposit_email_sent_at"),
  // Certified payroll (Davis-Bacon / WH-347) settings. When
  // `certifiedPayrollEnabled` is on, the job is a prevailing-wage project:
  // time entries on it must carry a work classification, and weekly WH-347
  // certified payroll reports can be generated from the Certified Payroll
  // panel. The three cp* text fields are the report header identity —
  // project name, contract/project number, and awarding agency.
  // Scheduled-leads prep checklist stamps (the two items that aren't
  // derivable from other data — "contractor assigned" comes from
  // lead_assignments and "lead scheduled" from startDate):
  //
  // Set to `now()` each time the sub pay sheet email (job details + the
  // contractor's payout) is sent to the primary assigned contractor via
  // POST /jobs/:id/share-pay-sheet. NULL = never shared.
  subPaySheetSharedAt: timestamp("sub_pay_sheet_shared_at"),
  // Set to `now()` each time the "your project is scheduled" update email
  // is sent to the client via POST /jobs/:id/notify-client-schedule.
  // NULL = client never notified.
  clientScheduleNotifiedAt: timestamp("client_schedule_notified_at"),
  // In-progress checklist: the crew's arrival time for this job, stored as
  // a 24h "HH:MM" string (set via POST /jobs/:id/arrival-time). Display
  // formatting (AM/PM, locale) is the frontend's concern. NULL = not set.
  arrivalTime: text("arrival_time"),
  // Set to `now()` each time the "our crew arrives at ..." heads-up email is
  // sent to the client via POST /jobs/:id/notify-client-arrival.
  // NULL = client never notified of the arrival time.
  arrivalNotifiedAt: timestamp("arrival_notified_at"),
  certifiedPayrollEnabled: boolean("certified_payroll_enabled").notNull().default(false),
  cpProjectName: text("cp_project_name"),
  cpContractNumber: text("cp_contract_number"),
  cpAwardingAgency: text("cp_awarding_agency"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
}, (table) => [
  // Supports the open-jobs-per-client dedup pass in
  // `deduplicateOpenJobsPerClient`, which has to find clients with more than
  // one non-completed/non-cancelled job. The (company_id, client_id) prefix
  // lets Postgres group by client without scanning the full table, and
  // including `status` in the index lets it filter completed/cancelled rows
  // straight from the index instead of fetching every job row.
  index("jobs_company_client_status_idx").on(
    table.companyId,
    table.clientId,
    table.status,
  ),
]);

export const insertJobSchema = createInsertSchema(jobsTable).omit({ id: true, createdAt: true, updatedAt: true });
export type InsertJob = z.infer<typeof insertJobSchema>;
export type Job = typeof jobsTable.$inferSelect;
