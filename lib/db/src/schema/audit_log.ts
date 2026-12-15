import { pgTable, serial, text, integer, timestamp, jsonb, index } from "drizzle-orm/pg-core";
import { companiesTable } from "./companies";

export const auditLogTable = pgTable(
  "audit_log",
  {
    id: serial("id").primaryKey(),
    companyId: integer("company_id")
      .notNull()
      .references(() => companiesTable.id, { onDelete: "cascade" }),
    actorType: text("actor_type").notNull(),
    actorId: text("actor_id"),
    actorLabel: text("actor_label"),
    actorRole: text("actor_role"),
    method: text("method").notNull(),
    path: text("path").notNull(),
    entity: text("entity"),
    entityId: text("entity_id"),
    summary: text("summary").notNull(),
    changes: jsonb("changes"),
    statusCode: integer("status_code").notNull(),
    ipAddress: text("ip_address"),
    userAgent: text("user_agent"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (table) => ({
    companyCreatedIdx: index("audit_log_company_created_idx").on(
      table.companyId,
      table.createdAt.desc(),
    ),
    // Standalone created_at index: the daily retention sweep filters on
    // created_at alone (no company_id).
    createdIdx: index("audit_log_created_idx").on(table.createdAt),
    companyActorCreatedIdx: index("audit_log_company_actor_created_idx").on(
      table.companyId,
      table.actorId,
      table.createdAt.desc(),
    ),
  }),
);

export type AuditLogRow = typeof auditLogTable.$inferSelect;
export type NewAuditLogRow = typeof auditLogTable.$inferInsert;
