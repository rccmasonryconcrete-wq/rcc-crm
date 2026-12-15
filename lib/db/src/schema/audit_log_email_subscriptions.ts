import { pgTable, serial, text, integer, timestamp, boolean, index } from "drizzle-orm/pg-core";
import { companiesTable } from "./companies";

export const auditLogEmailSubscriptionsTable = pgTable(
  "audit_log_email_subscriptions",
  {
    id: serial("id").primaryKey(),
    companyId: integer("company_id")
      .notNull()
      .references(() => companiesTable.id, { onDelete: "cascade" }),
    email: text("email").notNull(),
    frequency: text("frequency").notNull(),
    enabled: boolean("enabled").notNull().default(true),
    // Optional cadence overrides:
    //  - dayOfWeek: 0 (Sunday) – 6 (Saturday); only meaningful for weekly subs.
    //  - dayOfMonth: 1–31; only meaningful for monthly subs (clamped to last day).
    dayOfWeek: integer("day_of_week"),
    dayOfMonth: integer("day_of_month"),
    // Optional content filters carried through to the PDF builder.
    // Stored as text[] (Postgres arrays) — null means "no filter".
    entities: text("entities").array(),
    actions: text("actions").array(),
    // Optional email customization.
    subjectPrefix: text("subject_prefix"),
    bodyNote: text("body_note"),
    lastSentAt: timestamp("last_sent_at"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
  },
  (table) => [
    index("audit_log_email_subs_company_idx").on(table.companyId),
  ],
);

export type AuditLogEmailSubscription = typeof auditLogEmailSubscriptionsTable.$inferSelect;
export type NewAuditLogEmailSubscription = typeof auditLogEmailSubscriptionsTable.$inferInsert;
