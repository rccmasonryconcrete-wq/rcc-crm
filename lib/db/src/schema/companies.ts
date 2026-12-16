import { pgTable, serial, text, timestamp, boolean, integer } from "drizzle-orm/pg-core";

export const companiesTable = pgTable("companies", {
  id: serial("id").primaryKey(),
  name: text("name").notNull(),
  // One-time admin signup code, stored as a scrypt hash. This is the old
  // shared admin PIN, repurposed: it can no longer log anyone in — it only
  // authorizes creating a personal admin account (email + password) for
  // this company via POST /auth/register-admin. NULL = closed signup (new
  // companies create their first admin at company creation instead).
  adminSetupCodeHash: text("admin_setup_code_hash"),
  email: text("email"),
  // Per-company contact phone shown in client-facing emails (e.g. the
  // job-completion footer). NULL/empty = no phone line rendered.
  phone: text("phone"),
  // Per-company public website shown on quotes, invoices, and PDFs.
  // NULL/empty = no website line rendered (RCC falls back to the historical
  // hardcoded value when blank).
  website: text("website"),
  // Company mailing address, printed in the WH-347 certified payroll
  // header's "Address" field. NULL/empty = the field renders blank.
  address: text("address"),
  emailDisplayName: text("email_display_name"),
  autoJobReminderEnabled: boolean("auto_job_reminder_enabled").notNull().default(true),
  autoJobReminderLeadDays: integer("auto_job_reminder_lead_days").notNull().default(2),
  // Whether the daily unpaid-invoice sweep also emails the client a polite
  // payment reminder (in addition to the internal admin alert).
  paymentReminderEmailEnabled: boolean("reminder_emails_enabled").notNull().default(true),
  generalLiabilityDocPath: text("general_liability_doc_path"),
  generalLiabilityDocName: text("general_liability_doc_name"),
  workersCompDocPath: text("workers_comp_doc_path"),
  workersCompDocName: text("workers_comp_doc_name"),
  logoUrl: text("logo_url"),
  // Per-company Google review link used by the post-payment review email.
  // NULL/empty = the review email is skipped for this company.
  googleReviewLink: text("google_review_link"),
  // Marketing tab: daily auto-run toggle + Eastern "HH:MM" run time.
  // Auto-runs only GENERATE content for review; nothing sends/publishes
  // without an explicit approval click.
  marketingAutoRunEnabled: boolean("marketing_auto_run_enabled").notNull().default(false),
  marketingAutoRunTime: text("marketing_auto_run_time").notNull().default("07:00"),
  // YYYY-MM-DD (Eastern) of the last auto-run, so the sweep fires at most
  // once per day per company.
  marketingLastAutoRunDate: text("marketing_last_auto_run_date"),
  // Rotation indexes into the email/social angle lists (cycle daily).
  marketingEmailAngleIdx: integer("marketing_email_angle_idx").notNull().default(0),
  marketingSocialAngleIdx: integer("marketing_social_angle_idx").notNull().default(0),
  // Certified payroll (WH-347/WH-348) Statement of Compliance fringe
  // section. 4(a): fringes paid to approved plans/funds/programs; 4(b):
  // fringes paid in cash; 4(c) exceptions text (one per line, "CRAFT —
  // EXPLANATION"); plus free-text remarks. Filled from Settings so every
  // generated statement is pre-populated and ready for signature.
  cpFringePaidToFunds: boolean("cp_fringe_paid_to_funds").notNull().default(false),
  cpFringePaidInCash: boolean("cp_fringe_paid_in_cash").notNull().default(true),
  cpFringeExceptions: text("cp_fringe_exceptions"),
  cpFringeRemarks: text("cp_fringe_remarks"),
  // Per-company "Where We Stand" dashboard thresholds. admins can tune both
  // to match how fast their operation actually works.
  //   awaitingQuoteDays: lead counts as "waiting on a quote" after this many days
  //   overdueInvoiceDays: invoice counts as overdue after this many days (also
  //     drives the unpaid-invoice alert sweep, falling back to env DEFAULT 14)
  awaitingQuoteDays: integer("awaiting_quote_days").notNull().default(2),
  overdueInvoiceDays: integer("overdue_invoice_days").notNull().default(14),
  // Subscription billing (Stripe). Companies that existed before billing
  // was added are marked billing_exempt so they keep full access for free.
  // New companies get access while their subscription is trialing, active
  // or past_due (the 5-day retry window); canceled/unpaid/none = locked.
  billingExempt: boolean("billing_exempt").notNull().default(false),
  stripeCustomerId: text("stripe_customer_id"),
  stripeSubscriptionId: text("stripe_subscription_id"),
  subscriptionStatus: text("subscription_status"),
  subscriptionTrialEndsAt: timestamp("subscription_trial_ends_at"),
  subscriptionCurrentPeriodEnd: timestamp("subscription_current_period_end"),
  subscriptionCancelAtPeriodEnd: boolean("subscription_cancel_at_period_end").notNull().default(false),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
});

export type Company = typeof companiesTable.$inferSelect;
export type InsertCompany = typeof companiesTable.$inferInsert;
