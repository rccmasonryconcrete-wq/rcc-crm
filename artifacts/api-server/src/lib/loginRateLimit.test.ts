import { describe, it, expect, beforeEach, vi } from "vitest";

// Mock @workspace/db with a controllable `execute` so we can simulate the
// persisted login_rate_limits table (and DB failures) without Postgres.
// A `{ rows: [...] }` resolution mimics a real pg QueryResult (DB is
// authoritative); a bare-array resolution mimics the route tests' db mock
// (treated as "no usable DB" → in-memory fallback).
const executeMock = vi.fn(async (_q: unknown): Promise<unknown> => []);
vi.mock("@workspace/db", () => ({
  db: { execute: (q: unknown) => executeMock(q) },
}));

import {
  lockedForSeconds,
  recordLoginFailure,
  clearLoginFailures,
  resetLoginRateLimit,
  MAX_LOGIN_FAILURES,
} from "./loginRateLimit";

describe("loginRateLimit (Postgres-backed, authoritative DB)", () => {
  beforeEach(() => {
    resetLoginRateLimit();
    executeMock.mockReset();
    executeMock.mockResolvedValue([]); // default: unusable driver shape → memory fallback
  });

  it("locks after MAX_LOGIN_FAILURES via the in-memory fallback when no real DB answers", async () => {
    for (let i = 0; i < MAX_LOGIN_FAILURES; i++) {
      await recordLoginFailure("admin-login", "jane@x.com");
    }
    expect(await lockedForSeconds("admin-login", "jane@x.com")).toBeGreaterThan(0);
  });

  it("records failure + threshold lock in ONE atomic statement and honors the returned lock", async () => {
    // The single upsert RETURNING locked_until reports the lock that the
    // same statement stamped when the shared count crossed the threshold
    // (e.g. failures accumulated by other instances).
    const lockedUntil = new Date(Date.now() + 15 * 60 * 1000);
    executeMock.mockResolvedValueOnce({ rows: [{ locked_until: lockedUntil }] });
    await recordLoginFailure("admin-login", "jane@x.com");
    // Exactly one DB statement — no separate increment-then-lock window.
    expect(executeMock).toHaveBeenCalledTimes(1);
    executeMock.mockResolvedValue({ rows: [{ locked_until: lockedUntil }] });
    expect(await lockedForSeconds("admin-login", "jane@x.com")).toBeGreaterThan(0);
  });

  it("finds a lock persisted in the DB after a restart (empty memory)", async () => {
    const lockedUntil = new Date(Date.now() + 10 * 60 * 1000);
    executeMock.mockResolvedValue({ rows: [{ locked_until: lockedUntil }] });
    expect(await lockedForSeconds("worker-login", "Bob@X.com")).toBeGreaterThan(9 * 60);
  });

  it("honors a clear performed by ANOTHER instance: DB row gone → not locked, despite local cache", async () => {
    // Locally record a lock (memory mirror gets populated).
    const lockedUntil = new Date(Date.now() + 15 * 60 * 1000);
    executeMock.mockResolvedValueOnce({ rows: [{ locked_until: lockedUntil }] });
    await recordLoginFailure("admin-login", "jane@x.com");
    // Another instance cleared the row (password reset / successful login):
    // the authoritative "no row" answer must win over the local mirror.
    executeMock.mockResolvedValue({ rows: [] });
    expect(await lockedForSeconds("admin-login", "jane@x.com")).toBe(0);
  });

  it("clearLoginFailures wipes memory and issues a DB delete", async () => {
    for (let i = 0; i < MAX_LOGIN_FAILURES; i++) {
      await recordLoginFailure("admin-login", "jane@x.com");
    }
    executeMock.mockClear();
    executeMock.mockResolvedValue([]);
    await clearLoginFailures("admin-login", "jane@x.com");
    expect(executeMock).toHaveBeenCalledTimes(1);
    expect(await lockedForSeconds("admin-login", "jane@x.com")).toBe(0);
  });

  it("fails open to in-memory counting when the DB is unavailable", async () => {
    executeMock.mockRejectedValue(new Error("db down"));
    for (let i = 0; i < MAX_LOGIN_FAILURES; i++) {
      await recordLoginFailure("admin-login", "jane@x.com");
    }
    expect(await lockedForSeconds("admin-login", "jane@x.com")).toBeGreaterThan(0);
  });

  it("keys are scoped: one identifier's lock never affects another", async () => {
    for (let i = 0; i < MAX_LOGIN_FAILURES; i++) {
      await recordLoginFailure("admin-login", "jane@x.com");
    }
    expect(await lockedForSeconds("admin-login", "other@x.com")).toBe(0);
    expect(await lockedForSeconds("worker-login", "jane@x.com")).toBe(0);
  });
});
