import { describe, it, expect, beforeEach, vi } from "vitest";

vi.mock("@workspace/db", async () => {
  const actual = await vi.importActual<typeof import("@workspace/db")>("@workspace/db");
  const { mockDb } = await import("../test/dbMock");
  return { ...actual, db: mockDb };
});

import {
  ensureAuditLogCreatedAtIndex,
  AUDIT_LOG_CREATED_IDX_MIGRATION,
} from "./auditLogCreatedIdxMigration";
import { queueDbResults, resetDbQueue, executeCalls, dbOperations } from "../test/dbMock";

describe("ensureAuditLogCreatedAtIndex", () => {
  beforeEach(() => {
    resetDbQueue();
  });

  it("uses its own migration marker, distinct from the original audit-log table migration", () => {
    // The add_audit_log_table marker has already run on existing
    // deployments; a shared marker would mean the index never gets created
    // there. A separate name guarantees the index migration still executes.
    expect(AUDIT_LOG_CREATED_IDX_MIGRATION).toBe("add_audit_log_created_idx");
    expect(AUDIT_LOG_CREATED_IDX_MIGRATION).not.toBe("add_audit_log_table");
  });

  it("creates the created_at index when its marker is absent (even though add_audit_log_table already ran)", async () => {
    queueDbResults(
      [], // startup_migrations lookup for add_audit_log_created_idx → not run yet
      [], // marker insert
    );

    await ensureAuditLogCreatedAtIndex();

    const created = executeCalls.some((c) =>
      JSON.stringify(c).includes("audit_log_created_idx"),
    );
    expect(created).toBe(true);
    // Marker row is recorded so the migration runs exactly once.
    expect(dbOperations.filter((op) => op.method === "insert")).toHaveLength(1);
  });

  it("skips the index DDL when its own marker is already recorded", async () => {
    queueDbResults([{ name: AUDIT_LOG_CREATED_IDX_MIGRATION }]); // marker exists

    await ensureAuditLogCreatedAtIndex();

    expect(executeCalls).toHaveLength(0);
    expect(dbOperations.filter((op) => op.method === "insert")).toHaveLength(0);
  });
});
