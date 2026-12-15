import { db } from "@workspace/db";
import { sql } from "drizzle-orm";
import { runOnce } from "./runOnce";

// Startup migration for the standalone audit_log(created_at) index the
// daily retention sweep relies on (it filters on created_at alone, with no
// company_id, so without this index it would seq-scan the ever-growing
// table on every run).
//
// This is deliberately a SEPARATE migration marker from add_audit_log_table:
// that migration has long since run on existing deployments, so anything
// appended inside it would never execute there. New deployments run both —
// CREATE INDEX IF NOT EXISTS makes the order irrelevant.

export const AUDIT_LOG_CREATED_IDX_MIGRATION = "add_audit_log_created_idx";

export async function ensureAuditLogCreatedAtIndex(): Promise<void> {
  await runOnce(AUDIT_LOG_CREATED_IDX_MIGRATION, async () => {
    await db.execute(sql`CREATE INDEX IF NOT EXISTS audit_log_created_idx ON audit_log(created_at)`);
  });
}
