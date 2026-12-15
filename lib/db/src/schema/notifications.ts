import { pgTable, serial, text, integer, timestamp, index } from "drizzle-orm/pg-core";
import { companiesTable } from "./companies";
import { workersTable } from "./workers";

export const notificationsTable = pgTable(
  "notifications",
  {
    id: serial("id").primaryKey(),
    companyId: integer("company_id")
      .notNull()
      .references(() => companiesTable.id, { onDelete: "cascade" }),
    // When set, this notification is targeted at a specific worker
    // (e.g. "you were assigned to RCC #123") and is surfaced via the
    // worker portal instead of the company-wide admin feed. When null,
    // it's a company/admin-level notification and only shows up in the
    // admin notification bell. See task #262.
    workerId: integer("worker_id").references(() => workersTable.id, { onDelete: "cascade" }),
    type: text("type").notNull(),
    title: text("title").notNull(),
    message: text("message"),
    relatedType: text("related_type"),
    relatedId: integer("related_id"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    readAt: timestamp("read_at"),
    // When set, this notification represents a task the office has explicitly
    // checked off (e.g. a "contractor payout due" alert marked done). This is
    // distinct from `readAt`: opening/clicking a notification marks it read,
    // but only the dedicated checkmark marks it completed.
    completedAt: timestamp("completed_at"),
  },
  (table) => ({
    companyCreatedIdx: index("notifications_company_created_idx").on(
      table.companyId,
      table.createdAt.desc(),
    ),
    workerCreatedIdx: index("notifications_worker_created_idx").on(
      table.workerId,
      table.createdAt.desc(),
    ),
  }),
);

export type Notification = typeof notificationsTable.$inferSelect;
export type NewNotification = typeof notificationsTable.$inferInsert;
