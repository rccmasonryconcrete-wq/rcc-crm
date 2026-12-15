import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

vi.mock("@workspace/db", async () => {
  const actual = await vi.importActual<typeof import("@workspace/db")>("@workspace/db");
  const { mockDb } = await import("../test/dbMock");
  return { ...actual, db: mockDb };
});

import {
  sweepExpiredAuditLogEntries,
  auditLogRetentionDays,
  DEFAULT_AUDIT_LOG_RETENTION_DAYS,
  AUDIT_LOG_SWEEP_BATCH_SIZE,
  AUDIT_LOG_SWEEP_MAX_BATCHES,
} from "./auditLogRetentionSweep";
import { auditLogTable } from "@workspace/db";
import { inArray, lt } from "drizzle-orm";
import { QueryBuilder, PgDialect } from "drizzle-orm/pg-core";
import type { SQL } from "drizzle-orm";

// SQL objects don't compare cleanly with deep-equal (internal decoder
// state differs); compare the rendered SQL text + bound params instead.
const dialect = new PgDialect();
function rendered(condition: unknown) {
  return dialect.sqlToQuery(condition as SQL);
}
import { queueDbResults, resetDbQueue, dbOperations } from "../test/dbMock";

const NOW = new Date("2026-08-17T12:00:00.000Z");
const DAY_MS = 24 * 60 * 60 * 1000;

function fullBatch(): Array<{ id: number }> {
  return Array.from({ length: AUDIT_LOG_SWEEP_BATCH_SIZE }, (_, i) => ({ id: i + 1 }));
}

function expectedWhere(cutoff: Date) {
  const qb = new QueryBuilder();
  return inArray(
    auditLogTable.id,
    qb
      .select({ id: auditLogTable.id })
      .from(auditLogTable)
      .where(lt(auditLogTable.createdAt, cutoff))
      .limit(AUDIT_LOG_SWEEP_BATCH_SIZE),
  );
}

describe("sweepExpiredAuditLogEntries", () => {
  beforeEach(() => {
    resetDbQueue();
    delete process.env.AUDIT_LOG_RETENTION_DAYS;
  });

  afterEach(() => {
    delete process.env.AUDIT_LOG_RETENTION_DAYS;
  });

  it("defaults to a ~1 year retention window", () => {
    expect(DEFAULT_AUDIT_LOG_RETENTION_DAYS).toBe(365);
    expect(auditLogRetentionDays()).toBe(365);
  });

  it("honors AUDIT_LOG_RETENTION_DAYS when it is a positive integer", () => {
    process.env.AUDIT_LOG_RETENTION_DAYS = "90";
    expect(auditLogRetentionDays()).toBe(90);
  });

  it("falls back to the default for invalid env values", () => {
    for (const bad of ["0", "-5", "1.5", "abc", ""]) {
      process.env.AUDIT_LOG_RETENTION_DAYS = bad;
      expect(auditLogRetentionDays()).toBe(DEFAULT_AUDIT_LOG_RETENTION_DAYS);
    }
  });

  it("deletes only rows strictly older than the cutoff via a bounded id subquery — recent rows never match", async () => {
    queueDbResults([{ id: 1 }, { id: 2 }, { id: 3 }]); // partial batch → stops

    const result = await sweepExpiredAuditLogEntries(NOW);

    const expectedCutoff = new Date(NOW.getTime() - 365 * DAY_MS);
    expect(result).toEqual({ deleted: 3, retentionDays: 365, cutoff: expectedCutoff });

    const deletes = dbOperations.filter((op) => op.method === "delete");
    expect(deletes).toHaveLength(1);
    expect(deletes[0].table).toBe(auditLogTable);
    expect(deletes[0].whereArgs).toHaveLength(1);
    // Strict less-than inside the LIMITed id subquery: a row created
    // exactly at the cutoff (or any time after) is kept, and each
    // statement touches at most AUDIT_LOG_SWEEP_BATCH_SIZE rows.
    expect(rendered(deletes[0].whereArgs![0])).toEqual(rendered(expectedWhere(expectedCutoff)));
    // No extra SELECT is issued: the subquery composes into the DELETE.
    expect(dbOperations.filter((op) => op.method === "select")).toHaveLength(0);
  });

  it("keeps deleting in batches until a partial batch drains the backlog", async () => {
    queueDbResults(fullBatch(), fullBatch(), [{ id: 99 }]);

    const result = await sweepExpiredAuditLogEntries(NOW);

    expect(result.deleted).toBe(2 * AUDIT_LOG_SWEEP_BATCH_SIZE + 1);
    expect(dbOperations.filter((op) => op.method === "delete")).toHaveLength(3);
  });

  it("caps a single run at AUDIT_LOG_SWEEP_MAX_BATCHES batches", async () => {
    queueDbResults(...Array.from({ length: AUDIT_LOG_SWEEP_MAX_BATCHES + 5 }, () => fullBatch()));

    const result = await sweepExpiredAuditLogEntries(NOW);

    expect(dbOperations.filter((op) => op.method === "delete")).toHaveLength(AUDIT_LOG_SWEEP_MAX_BATCHES);
    expect(result.deleted).toBe(AUDIT_LOG_SWEEP_MAX_BATCHES * AUDIT_LOG_SWEEP_BATCH_SIZE);
  });

  it("uses the configured retention window for the cutoff", async () => {
    process.env.AUDIT_LOG_RETENTION_DAYS = "30";
    queueDbResults([]);

    const result = await sweepExpiredAuditLogEntries(NOW);

    const expectedCutoff = new Date(NOW.getTime() - 30 * DAY_MS);
    expect(result).toEqual({ deleted: 0, retentionDays: 30, cutoff: expectedCutoff });
    const [del] = dbOperations.filter((op) => op.method === "delete");
    expect(rendered(del.whereArgs![0])).toEqual(rendered(expectedWhere(expectedCutoff)));
  });

  it("returns zero and stops after one statement when nothing is old enough", async () => {
    queueDbResults([]);
    const result = await sweepExpiredAuditLogEntries(NOW);
    expect(result.deleted).toBe(0);
    expect(dbOperations.filter((op) => op.method === "delete")).toHaveLength(1);
  });
});
