import { pgTable, serial, text, integer, timestamp, decimal, index, uniqueIndex, AnyPgColumn } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { createInsertSchema } from "drizzle-zod";
import { z } from "zod/v4";
import { clientsTable } from "./clients";
import { companiesTable } from "./companies";
import { workersTable } from "./workers";

export const LEAD_STAGES = [
  "new",
  // "Ready To Proceed" — a signed quote that is being prepped for the
  // calendar (deposit collected, permit filed/approved) before it becomes a
  // dated, scheduled job. Sits between "new" and "scheduled" so the signing
  // flow lands here first; the RTP checklist advances it to "scheduled".
  "rtp",
  "scheduled",
  "completed",
] as const;

export type LeadStage = typeof LEAD_STAGES[number];

export const leadsTable = pgTable("leads", {
  id: serial("id").primaryKey(),
  companyId: integer("company_id").notNull().references(() => companiesTable.id),
  firstName: text("first_name").notNull(),
  lastName: text("last_name").notNull(),
  company: text("company"),
  email: text("email"),
  phone: text("phone"),
  rccNumber: text("rcc_number"),
  address: text("address"),
  source: text("source"),
  stage: text("stage").notNull().default("new"),
  notes: text("notes"),
  // Detailed job scope/measurements the office fills in so Claude can
  // generate a material list + labor-hours estimate. Distinct from `notes`
  // (freeform CRM notes) — this is the AI estimator's structured input.
  scopeDetails: text("scope_details"),
  projectType: text("project_type"),
  estimatedValue: text("estimated_value"),
  // Dollar amount paid out to the worker(s) assigned to this job. When
  // null we fall back to computing 60% of `estimatedValue` so the worker
  // portal stays useful for legacy leads; an explicit value here (set by
  // admins from the scheduled-quote view) overrides that suggestion.
  payout: decimal("payout", { precision: 12, scale: 2 }),
  projectedStartDate: text("projected_start_date"),
  convertedToClientId: integer("converted_to_client_id").references(() => clientsTable.id),
  assignedWorkerId: integer("assigned_worker_id").references(() => workersTable.id, { onDelete: "set null" }),
  // When a newer lead for the same client/contact takes over, the older
  // one is marked superseded by pointing this column at the winner. The
  // row stays in the table (so historical context, attachments, and
  // contracts are preserved) but is hidden from the default Lead Pipeline
  // view so the team isn't acting on stale info. ON DELETE SET NULL: if
  // the winning lead is later deleted, the superseded marker is cleared
  // instead of cascading the delete (the older record then resurfaces).
  supersededByLeadId: integer("superseded_by_lead_id").references((): AnyPgColumn => leadsTable.id, { onDelete: "set null" }),
  supersededAt: timestamp("superseded_at"),
  // Set to `now()` when this (scheduled) lead's job invoice is marked Paid,
  // so the finished+paid job disappears from the Scheduled Leads / pipeline
  // views. Soft-archive only — the row and its attachments/contracts are
  // preserved. Cleared back to null if the invoice is un-marked as paid.
  archivedAt: timestamp("archived_at"),
  autoRemoveAt: timestamp("auto_remove_at").notNull().$defaultFn(() => {
    const d = new Date();
    d.setDate(d.getDate() + 30);
    return d;
  }),
  lastReminderSentAt: timestamp("last_reminder_sent_at"),
  // Stamped ONLY by the automatic 2-day follow-up sweep. Kept separate from
  // lastReminderSentAt (which manual "Send Reminder" also sets) so a manual
  // send — treated as the original quote going out — never suppresses the
  // one automatic nudge.
  autoFollowUpSentAt: timestamp("auto_follow_up_sent_at"),
  // When the lead entered the "rtp" stage. Drives the RTP page urgency
  // colors (green ≤2 days, orange on day 3, red + URGENT after). Set on
  // every transition INTO rtp; re-entering rtp (e.g. from scheduled)
  // restarts the timer.
  rtpEnteredAt: timestamp("rtp_entered_at"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
  // Optional client-supplied idempotency key. When a create request is
  // retried (double-click, flaky network) with the same key, the server
  // returns the previously-created row instead of inserting a duplicate.
  idempotencyKey: text("idempotency_key"),
}, (table) => [
  uniqueIndex("leads_company_idempotency_key_unique")
    .on(table.companyId, table.idempotencyKey)
    .where(sql`${table.idempotencyKey} IS NOT NULL`),
  index("leads_company_email_norm_idx").on(
    table.companyId,
    sql`lower(trim(${table.email}))`,
  ),
  index("leads_company_name_norm_idx").on(
    table.companyId,
    sql`lower(regexp_replace(trim(${table.firstName} || ' ' || ${table.lastName}), '[[:space:]]+', ' ', 'g'))`,
  ),
  index("leads_company_phone_norm_idx").on(
    table.companyId,
    sql`right(regexp_replace(${table.phone}, '[^0-9]', '', 'g'), 10)`,
  ),
  // Speeds up the "active leads only" filter the GET /leads route now
  // applies by default — without this index, hiding superseded rows
  // forces a full scan on tenants with thousands of leads.
  index("leads_company_active_idx").on(table.companyId, table.supersededByLeadId),
]);

export const insertLeadSchema = createInsertSchema(leadsTable).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
  autoRemoveAt: true,
});
export type InsertLead = z.infer<typeof insertLeadSchema>;
export type Lead = typeof leadsTable.$inferSelect;
