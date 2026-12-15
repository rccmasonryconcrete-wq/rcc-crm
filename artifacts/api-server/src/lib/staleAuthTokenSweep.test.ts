import { describe, it, expect, beforeEach, vi } from "vitest";

vi.mock("@workspace/db", async () => {
  const actual = await vi.importActual<typeof import("@workspace/db")>("@workspace/db");
  const { mockDb } = await import("../test/dbMock");
  return { ...actual, db: mockDb };
});

import { sweepStaleAuthTokens, STALE_TOKEN_GRACE_MS } from "./staleAuthTokenSweep";
import { adminInvitesTable, passwordResetTokensTable } from "@workspace/db";
import { and, isNotNull, lt, or } from "drizzle-orm";
import { queueDbResults, resetDbQueue, dbOperations } from "../test/dbMock";

const NOW = new Date("2026-08-05T12:00:00.000Z");
const CUTOFF = new Date(NOW.getTime() - STALE_TOKEN_GRACE_MS);

describe("sweepStaleAuthTokens", () => {
  beforeEach(() => {
    resetDbQueue();
  });

  it("deletes from both token tables and reports the counts", async () => {
    queueDbResults(
      [{ id: 1 }, { id: 2 }], // admin_invites delete .returning
      [{ id: 7 }], // password_reset_tokens delete .returning
    );

    const result = await sweepStaleAuthTokens(NOW);

    expect(result).toEqual({ invitesDeleted: 2, resetTokensDeleted: 1 });
    const deletes = dbOperations.filter((op) => op.method === "delete");
    expect(deletes).toHaveLength(2);
    expect(deletes[0].table).toBe(adminInvitesTable);
    expect(deletes[1].table).toBe(passwordResetTokensTable);
  });

  it("grace period is ~30 days", () => {
    expect(STALE_TOKEN_GRACE_MS).toBe(30 * 24 * 60 * 60 * 1000);
  });

  it("selects invites consumed >30d ago OR expired >30d ago — never pending unexpired rows", async () => {
    queueDbResults([], []);

    await sweepStaleAuthTokens(NOW);

    const [inviteDelete] = dbOperations.filter(
      (op) => op.method === "delete" && op.table === adminInvitesTable,
    );
    const expected = or(
      and(isNotNull(adminInvitesTable.consumedAt), lt(adminInvitesTable.consumedAt, CUTOFF)),
      lt(adminInvitesTable.expiresAt, CUTOFF),
    );
    expect(inviteDelete.whereArgs).toHaveLength(1);
    expect(inviteDelete.whereArgs![0]).toEqual(expected);
  });

  it("selects reset tokens used >30d ago OR expired >30d ago", async () => {
    queueDbResults([], []);

    await sweepStaleAuthTokens(NOW);

    const [resetDelete] = dbOperations.filter(
      (op) => op.method === "delete" && op.table === passwordResetTokensTable,
    );
    const expected = or(
      and(isNotNull(passwordResetTokensTable.usedAt), lt(passwordResetTokensTable.usedAt, CUTOFF)),
      lt(passwordResetTokensTable.expiresAt, CUTOFF),
    );
    expect(resetDelete.whereArgs).toHaveLength(1);
    expect(resetDelete.whereArgs![0]).toEqual(expected);
  });

  it("returns zero counts when nothing is stale", async () => {
    queueDbResults([], []);
    const result = await sweepStaleAuthTokens(NOW);
    expect(result).toEqual({ invitesDeleted: 0, resetTokensDeleted: 0 });
  });
});
