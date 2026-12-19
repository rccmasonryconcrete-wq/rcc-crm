import { pgTable, text, integer, boolean, timestamp, jsonb } from "drizzle-orm/pg-core";
import { companiesTable } from "./companies";

// How each contractor has personalized the CRM, their setup checklist, their
// connected Stripe account, and their AI project manager settings. Kept apart
// from `companies` so the many existing company queries are unaffected; a
// missing row simply means "all defaults".
export const companyProfilesTable = pgTable("company_profiles", {
  companyId: integer("company_id").primaryKey().references(() => companiesTable.id, { onDelete: "cascade" }),

  // Look and wording on everything the client sees.
  brandColor: text("brand_color"),
  services: jsonb("services").$type<string[]>().notNull().default([]),
  serviceArea: text("service_area"),
  businessHours: text("business_hours"),
  licenseNumber: text("license_number"),
  intakeHeadline: text("intake_headline"),
  thankYouMessage: text("thank_you_message"),
  emailSignature: text("email_signature"),
  // Used when a contract doesn't name its own deposit.
  depositPercent: integer("deposit_percent").notNull().default(25),

  // Setup checklist: steps with nothing to check automatically are ticked by hand.
  setupDone: jsonb("setup_done").$type<string[]>().notNull().default([]),
  setupDismissedAt: timestamp("setup_dismissed_at"),
  testEmailSentAt: timestamp("test_email_sent_at"),

  // The contractor's own Stripe account (client payments). Separate from
  // companies.stripe_customer_id, which is their CRM subscription.
  stripeAccountId: text("stripe_account_id").unique(),
  stripeChargesEnabled: boolean("stripe_charges_enabled").notNull().default(false),
  stripePayoutsEnabled: boolean("stripe_payouts_enabled").notNull().default(false),
  stripeDetailsSubmitted: boolean("stripe_details_submitted").notNull().default(false),

  // AI project manager.
  pmEnabled: boolean("pm_enabled").notNull().default(false),
  pmEnabledAt: timestamp("pm_enabled_at"),
  pmReminderDays: integer("pm_reminder_days").notNull().default(3),
  pmTone: text("pm_tone").notNull().default("friendly"),

  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
});
export type CompanyProfile = typeof companyProfilesTable.$inferSelect;

// Logo bytes live in the database so uploads work on any host.
export const companyLogosTable = pgTable("company_logos", {
  companyId: integer("company_id").primaryKey().references(() => companiesTable.id, { onDelete: "cascade" }),
  contentType: text("content_type").notNull(),
  dataBase64: text("data_base64").notNull(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
});
