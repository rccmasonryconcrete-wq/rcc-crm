import { db, auditLogTable } from "@workspace/db";
import { inArray, lt } from "drizzle-orm";
import { QueryBuilder } from "drizzle-orm/pg-core";

// Retention sweep for the audit_log table, which otherwise grows forever.
// Rows older than the retention window are deleted daily by the scheduler;
// recent history (what admins actually consult, export, or receive via the
// scheduled email digests) is never touched.
//
// The window is configurable via AUDIT_LOG_RETENTION_DAYS (positive integer,
// in days) and defaults to ~1 year. Deleting is safe: nothing in the app
// reads audit rows except the admin log views/exports, which are all
// time-window queries over recent history.
//
// Deletes run in bounded batches (id IN (SELECT id ... LIMIT batch)) so the
// very first production sweep — or a sweep after a long outage or a
// retention reduction — never tries to delete millions of rows in a single
// statement/transaction. Each batch is its own short transaction, keeps
// lock time and memory bounded, and the loop simply continues until a
// partial batch signals the backlog is drained. The subquery is built with
// a standalone QueryBuilder (not db.select()) so it composes into ONE SQL
// statement. A standalone audit_log(created_at) index (created in the
// startup migrations) supports the cutoff scan.

export const DEFAULT_AUDIT_LOG_RETENTION_DAYS = 365;

// Rows deleted per statement. Big enough to drain a year of typical
// activity in a few batches, small enough to keep each delete fast.
export const AUDIT_LOG_SWEEP_BATCH_SIZE = 5000;

// Hard cap on batches per run — bounds a single sweep's total work even
// against a pathological backlog; the next daily run continues the drain.
export const AUDIT_LOG_SWEEP_MAX_BATCHES = 200;

export function auditLogRetentionDays(): number {
  const raw = Number(process.env.AUDIT_LOG_RETENTION_DAYS);
  return Number.isInteger(raw) && raw > 0 ? raw : DEFAULT_AUDIT_LOG_RETENTION_DAYS;
}

export interface AuditLogRetentionSweepResult {
  deleted: number;
  retentionDays: number;
  cutoff: Date;
}

export async function sweepExpiredAuditLogEntries(now = new Date()): Promise<AuditLogRetentionSweepResult> {
  const retentionDays = auditLogRetentionDays();
  const cutoff = new Date(now.getTime() - retentionDays * 24 * 60 * 60 * 1000);

  let deleted = 0;
  for (let batch = 0; batch < AUDIT_LOG_SWEEP_MAX_BATCHES; batch++) {
    // Strictly older than the cutoff — a row exactly at the boundary is
    // kept. Built with QueryBuilder so it inlines as a subquery instead of
    // issuing a separate SELECT.
    const qb = new QueryBuilder();
    const expiredIds = qb
      .select({ id: auditLogTable.id })
      .from(auditLogTable)
      .where(lt(auditLogTable.createdAt, cutoff))
      .limit(AUDIT_LOG_SWEEP_BATCH_SIZE);

    const rows = await db
      .delete(auditLogTable)
      .where(inArray(auditLogTable.id, expiredIds))
      .returning({ id: auditLogTable.id });

    deleted += rows.length;
    // A partial (or empty) batch means the backlog is drained.
    if (rows.length < AUDIT_LOG_SWEEP_BATCH_SIZE) break;
  }

  return { deleted, retentionDays, cutoff };
}
