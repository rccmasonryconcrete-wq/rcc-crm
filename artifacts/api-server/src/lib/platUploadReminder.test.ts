import { describe, it, expect, beforeEach, vi } from "vitest";

vi.mock("@workspace/db", async () => {
  const actual = await vi.importActual<typeof import("@workspace/db")>("@workspace/db");
  const { mockDb } = await import("../test/dbMock");
  return { ...actual, db: mockDb };
});

const sendOutlookEmail = vi.fn().mockResolvedValue(undefined);
vi.mock("./outlookClient", () => ({
  sendOutlookEmail: (...args: unknown[]) => sendOutlookEmail(...args),
}));

import { sweepPlatUploadReminders, platUploadReminderDays } from "./platUploadReminder";
import { signingTokensTable } from "@workspace/db";
import { queueDbResults, queueDbError, resetDbQueue, dbOperations } from "../test/dbMock";

// A candidate row as the sweep's first query returns it: a plat-upload
// token older than the threshold, joined to its client and estimate.
function makeCandidate(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    id: 7,
    token: "tok-abc123",
    companyId: 42,
    clientId: 9,
    estimateId: 55,
    clientFirstName: "Jane",
    clientEmail: "jane@example.com",
    clientPhone: "555-123-4567",
    estimateNumber: "1024",
    ...overrides,
  };
}

describe("sweepPlatUploadReminders", () => {
  beforeEach(() => {
    resetDbQueue();
    sendOutlookEmail.mockClear();
    process.env.PUBLIC_APP_URL = "https://app.example.com";
    delete process.env.PLAT_UPLOAD_REMINDER_DAYS;
  });

  it("emails one reminder with the original upload link and stamps reminder_sent_at", async () => {
    queueDbResults(
      [makeCandidate()], // candidate tokens
      [], // uploaded-plat check — none
      [], // tombstone check — none
      [], // update reminder_sent_at
    );

    const result = await sweepPlatUploadReminders("2026-07-22");

    expect(result).toEqual({ sent: 1, failed: 0, considered: 1 });
    expect(sendOutlookEmail).toHaveBeenCalledTimes(1);
    const arg = sendOutlookEmail.mock.calls[0][0] as Record<string, unknown>;
    expect(arg.to).toBe("jane@example.com");
    expect(arg.companyId).toBe(42);
    expect(String(arg.subject).toLowerCase()).toContain("plat of survey");
    expect(arg.html).toContain("https://app.example.com/plat-upload/tok-abc123");
    expect(arg.html).toContain("Jane");

    const updates = dbOperations.filter(
      (op) => op.method === "update" && op.table === signingTokensTable,
    );
    expect(updates).toHaveLength(1);
    const [setPayload] = (updates[0].setArgs ?? []) as Array<Record<string, unknown>>;
    expect(setPayload.reminderSentAt).toBeInstanceOf(Date);
  });

  it("skips clients with no email on file without sending or stamping", async () => {
    queueDbResults(
      [makeCandidate({ clientEmail: "   " })], // candidate tokens
    );

    const result = await sweepPlatUploadReminders("2026-07-22");

    expect(result).toEqual({ sent: 0, failed: 0, considered: 1 });
    expect(sendOutlookEmail).not.toHaveBeenCalled();
    expect(dbOperations.filter((op) => op.method === "update")).toHaveLength(0);
  });

  it("skips when the client already uploaded a plat of survey", async () => {
    queueDbResults(
      [makeCandidate()], // candidate tokens
      [{ id: 501 }], // uploaded-plat check — a plat-of-survey doc exists
    );

    const result = await sweepPlatUploadReminders("2026-07-22");

    expect(result).toEqual({ sent: 0, failed: 0, considered: 1 });
    expect(sendOutlookEmail).not.toHaveBeenCalled();
    expect(dbOperations.filter((op) => op.method === "update")).toHaveLength(0);
  });

  it("scopes the uploaded-plat check to the token's estimate so a repeat customer's old plat doc doesn't suppress the reminder", async () => {
    queueDbResults(
      [makeCandidate({ estimateNumber: "2048" })], // candidate tokens
      // uploaded-plat check — empty because the query is title-scoped to
      // `RCC #2048 %`; the client's old job's plat doc doesn't match.
      [],
      [], // tombstone check
      [], // update reminder_sent_at
    );

    const result = await sweepPlatUploadReminders("2026-07-22");

    expect(result).toEqual({ sent: 1, failed: 0, considered: 1 });
    // The uploaded check must carry the RCC-title binding for this estimate.
    // Render the captured where-condition to SQL and inspect its bound
    // params (JSON.stringify chokes on circular table refs inside columns).
    const { PgDialect } = await import("drizzle-orm/pg-core");
    const selects = dbOperations.filter((op) => op.method === "select");
    const where = selects[1].whereArgs?.[0] as import("drizzle-orm").SQL;
    const rendered = new PgDialect().sqlToQuery(where);
    expect(rendered.params).toContain("RCC #2048 %");
    expect(rendered.sql.toLowerCase()).toContain("like");
  });

  it("falls back to a client-wide uploaded check when the quote has no estimate number", async () => {
    queueDbResults(
      [makeCandidate({ estimateNumber: null })], // candidate tokens
      [{ id: 700 }], // uploaded-plat check (client-wide) — doc exists
    );

    const result = await sweepPlatUploadReminders("2026-07-22");

    expect(result).toEqual({ sent: 0, failed: 0, considered: 1 });
    expect(sendOutlookEmail).not.toHaveBeenCalled();
  });

  it("respects lead deletion tombstones", async () => {
    queueDbResults(
      [makeCandidate()], // candidate tokens
      [], // uploaded-plat check — none
      [{ id: 88 }], // tombstone check — matched
    );

    const result = await sweepPlatUploadReminders("2026-07-22");

    expect(result).toEqual({ sent: 0, failed: 0, considered: 1 });
    expect(sendOutlookEmail).not.toHaveBeenCalled();
    expect(dbOperations.filter((op) => op.method === "update")).toHaveLength(0);
  });

  it("does not stamp reminder_sent_at when the email send fails (retried next run)", async () => {
    sendOutlookEmail.mockRejectedValueOnce(new Error("smtp down"));
    queueDbResults(
      [makeCandidate()], // candidate tokens
      [], // uploaded-plat check
      [], // tombstone check
    );

    const result = await sweepPlatUploadReminders("2026-07-22");

    expect(result).toEqual({ sent: 0, failed: 1, considered: 1 });
    expect(dbOperations.filter((op) => op.method === "update")).toHaveLength(0);
  });

  it("continues sweeping after a per-token failure", async () => {
    queueDbResults(
      [makeCandidate({ id: 1, token: "tok-1" }), makeCandidate({ id: 2, token: "tok-2" })],
      [], // uploaded-plat check for token 1
      [], // tombstone check for token 1
      [], // company identity for token 1
    );
    queueDbError(new Error("boom")); // reminder_sent_at update for token 1 fails
    queueDbResults(
      [], // uploaded-plat check for token 2
      [], // tombstone check for token 2
      [], // company identity for token 2
      [], // update for token 2
    );

    const result = await sweepPlatUploadReminders("2026-07-22");

    expect(result).toEqual({ sent: 1, failed: 1, considered: 2 });
    expect(sendOutlookEmail).toHaveBeenCalledTimes(2);
    const arg = sendOutlookEmail.mock.calls[1][0] as Record<string, unknown>;
    expect(arg.html).toContain("tok-2");
  });

  it("does nothing when there is no public base URL", async () => {
    delete process.env.PUBLIC_APP_URL;
    delete process.env.REPLIT_DEV_DOMAIN;
    delete process.env.REPLIT_DOMAINS;

    const result = await sweepPlatUploadReminders("2026-07-22");

    expect(result).toEqual({ sent: 0, failed: 0, considered: 0 });
    expect(sendOutlookEmail).not.toHaveBeenCalled();
  });

  it("reads the threshold from PLAT_UPLOAD_REMINDER_DAYS with a default of 3", () => {
    expect(platUploadReminderDays()).toBe(3);
    process.env.PLAT_UPLOAD_REMINDER_DAYS = "7";
    expect(platUploadReminderDays()).toBe(7);
    process.env.PLAT_UPLOAD_REMINDER_DAYS = "-2";
    expect(platUploadReminderDays()).toBe(3);
  });
});
