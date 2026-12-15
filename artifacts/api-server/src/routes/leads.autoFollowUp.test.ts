import { describe, it, expect, beforeEach, vi } from "vitest";

vi.mock("@workspace/db", async () => {
  const actual = await vi.importActual<typeof import("@workspace/db")>("@workspace/db");
  const { mockDb } = await import("../test/dbMock");
  return { ...actual, db: mockDb };
});

vi.mock("../lib/googleDrive", () => ({
  getJobFolderId: vi.fn(async () => "folder-id"),
  uploadFileToJobFolder: vi.fn(async () => ({ driveFileId: "drive-id", webViewLink: "" })),
  findFileInFolder: vi.fn(async () => null),
  listFilesInFolderByPattern: vi.fn(async () => []),
  deleteFileFromDrive: vi.fn(async () => undefined),
  downloadFileFromDrive: vi.fn(async () => ({ stream: { getReader: () => ({ read: async () => ({ done: true, value: undefined }) }) } })),
}));

vi.mock("../lib/outlookClient", () => ({
  sendOutlookEmail: vi.fn(async () => undefined),
}));

import { sendAutoLeadFollowUps } from "./leads";
import { sendOutlookEmail } from "../lib/outlookClient";
import { leadsTable } from "@workspace/db";
import { queueDbResults, resetDbQueue, dbOperations } from "../test/dbMock";

const sendOutlookEmailMock = vi.mocked(sendOutlookEmail);

function makeLead(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    id: 1,
    firstName: "Jane",
    lastName: "Doe",
    email: "jane@example.com",
    stage: "new",
    companyId: 42,
    supersededByLeadId: null,
    lastReminderSentAt: null,
    autoFollowUpSentAt: null,
    createdAt: new Date(Date.now() - 3 * 24 * 60 * 60 * 1000),
    ...overrides,
  };
}

describe("sendAutoLeadFollowUps (daily 2-day unsigned-quote nudge)", () => {
  beforeEach(() => {
    resetDbQueue();
    sendOutlookEmailMock.mockClear();
    sendOutlookEmailMock.mockResolvedValue(undefined as never);
  });

  it("emails each due lead with the follow-up template and stamps lastReminderSentAt", async () => {
    const leadA = makeLead({ id: 1, email: "a@example.com", companyId: 42 });
    const leadB = makeLead({ id: 2, firstName: "Bob", email: "b@example.com", companyId: 77 });
    queueDbResults(
      [leadA, leadB], // select due leads
      [], // update lead 1
      [], // update lead 2
    );

    const result = await sendAutoLeadFollowUps();

    expect(result).toEqual({ sent: 2, failed: 0, considered: 2 });
    expect(sendOutlookEmailMock).toHaveBeenCalledTimes(2);
    expect(sendOutlookEmailMock).toHaveBeenCalledWith(
      expect.objectContaining({
        to: "a@example.com",
        subject: expect.stringMatching(/following up/i),
        companyId: 42,
      }),
    );
    // Each company's mail goes out under that company's own account.
    expect(sendOutlookEmailMock).toHaveBeenCalledWith(
      expect.objectContaining({ to: "b@example.com", companyId: 77 }),
    );

    const updates = dbOperations.filter((op) => op.method === "update" && op.table === leadsTable);
    expect(updates).toHaveLength(2);
    for (const u of updates) {
      const [payload] = (u.setArgs ?? []) as Array<Record<string, unknown>>;
      expect(payload?.lastReminderSentAt).toBeInstanceOf(Date);
      // The automatic sweep stamps its own marker — this (not
      // lastReminderSentAt) is what stops it from firing twice, so a manual
      // "Send Reminder" can no longer suppress the automatic nudge.
      expect(payload?.autoFollowUpSentAt).toBeInstanceOf(Date);
    }
  });

  it("still emails leads whose only prior reminder was a manual send (lastReminderSentAt set, autoFollowUpSentAt null)", async () => {
    // The due-leads query filters on autoFollowUpSentAt, so a manually
    // reminded lead is still returned by the select and must be emailed.
    const manuallyReminded = makeLead({
      id: 9,
      email: "manual@example.com",
      lastReminderSentAt: new Date(Date.now() - 60 * 60 * 1000),
      autoFollowUpSentAt: null,
    });
    queueDbResults(
      [manuallyReminded], // select due leads (gate is autoFollowUpSentAt IS NULL)
      [], // update stamp
    );

    const result = await sendAutoLeadFollowUps();

    expect(result).toEqual({ sent: 1, failed: 0, considered: 1 });
    expect(sendOutlookEmailMock).toHaveBeenCalledWith(
      expect.objectContaining({ to: "manual@example.com" }),
    );
  });

  it("skips leads without an email address (no send, no stamp)", async () => {
    queueDbResults([
      makeLead({ id: 3, email: "   " }),
    ]);

    const result = await sendAutoLeadFollowUps();

    expect(result).toEqual({ sent: 0, failed: 0, considered: 1 });
    expect(sendOutlookEmailMock).not.toHaveBeenCalled();
    expect(dbOperations.filter((op) => op.method === "update")).toHaveLength(0);
  });

  it("does NOT stamp lastReminderSentAt when the send fails, so the next sweep retries", async () => {
    queueDbResults([
      makeLead({ id: 4, email: "fail@example.com" }),
    ]);
    sendOutlookEmailMock.mockRejectedValueOnce(new Error("smtp down"));

    const result = await sendAutoLeadFollowUps();

    expect(result).toEqual({ sent: 0, failed: 1, considered: 0 + 1 });
    expect(dbOperations.filter((op) => op.method === "update")).toHaveLength(0);
  });

  it("returns zeros when no leads are due", async () => {
    queueDbResults([]);

    const result = await sendAutoLeadFollowUps();

    expect(result).toEqual({ sent: 0, failed: 0, considered: 0 });
    expect(sendOutlookEmailMock).not.toHaveBeenCalled();
  });
});
