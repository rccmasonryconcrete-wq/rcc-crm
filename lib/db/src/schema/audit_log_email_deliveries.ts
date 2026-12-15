import { pgTable, serial, text, integer, timestamp, index } from "drizzle-orm/pg-core";
import { auditLogEmailSubscriptionsTable } from "./audit_log_email_subscriptions";

export const auditLogEmailDeliveriesTable = pgTable(
  "audit_log_email_deliveries",
  {
    id: serial("id").primaryKey(),
    subscriptionId: integer("subscription_id")
      .notNull()
      .references(() => auditLogEmailSubscriptionsTable.id, { onDelete: "cascade" }),
    attemptedAt: timestamp("attempted_at").notNull().defaultNow(),
    status: text("status").notNull(),
    error: text("error"),
    rowCount: integer("row_count"),
    windowStart: timestamp("window_start"),
    windowEnd: timestamp("window_end"),
    resendMessageId: text("resend_message_id"),
  },
  (table) => [
    index("audit_log_email_deliveries_sub_attempted_idx").on(
      table.subscriptionId,
      table.attemptedAt,
    ),
  ],
);

export type AuditLogEmailDelivery = typeof auditLogEmailDeliveriesTable.$inferSelect;
export type NewAuditLogEmailDelivery = typeof auditLogEmailDeliveriesTable.$inferInsert;
