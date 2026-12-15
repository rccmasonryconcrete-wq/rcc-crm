import { describe, it, expect, beforeEach, vi } from "vitest";

vi.mock("@workspace/db", async () => {
  const actual = await vi.importActual<typeof import("@workspace/db")>("@workspace/db");
  const { mockDb } = await import("../test/dbMock");
  return { ...actual, db: mockDb };
});

vi.mock("../lib/outlookClient", () => ({
  sendOutlookEmail: vi.fn(async () => undefined),
}));

import { sendAutoJobReminders } from "./reminders";
import { sendOutlookEmail } from "../lib/outlookClient";
import { jobsTable } from "@workspace/db";
import { queueDbResults, resetDbQueue, dbOperations } from "../test/dbMock";

const sendOutlookEmailMock = vi.mocked(sendOutlookEmail);

function makeCompany(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    id: 42,
    autoJobReminderEnabled: true,
    autoJobReminderLeadDays: 2,
    ...overrides,
  };
}

function makeDueJob(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    id: 1,
    title: "Patio pour",
    companyId: 42,
    clientId: 10,
    startDate: "2026-07-14",
    address: "1 Main St",
    city: "Boston",
    state: "MA",
    crew: "Crew A",
    clientFirstName: "Jane",
    clientEmail: "jane@example.com",
    ...overrides,
  };
}

describe("sendAutoJobReminders (per-company toggle + lead time)", () => {
  beforeEach(() => {
    resetDbQueue();
    sendOutlookEmailMock.mockClear();
    sendOutlookEmailMock.mockResolvedValue(undefined as never);
  });

  it("emails clients of due jobs for enabled companies and stamps autoReminderSentAt", async () => {
    queueDbResults(
      [makeCompany()], // select companies
      [makeDueJob()], // due jobs for the 2-day group
      [], // update job stamp
    );

    const result = await sendAutoJobReminders("2026-07-12");

    expect(result).toEqual({ sent: 1, failed: 0, considered: 1 });
    expect(sendOutlookEmailMock).toHaveBeenCalledTimes(1);
    expect(sendOutlookEmailMock).toHaveBeenCalledWith(
      expect.objectContaining({
        to: "jane@example.com",
        subject: expect.stringContaining("2026-07-14"),
        companyId: 42,
      }),
    );

    const updates = dbOperations.filter((op) => op.method === "update" && op.table === jobsTable);
    expect(updates).toHaveLength(1);
    const [payload] = (updates[0].setArgs ?? []) as Array<Record<string, unknown>>;
    expect(payload?.autoReminderSentAt).toBeInstanceOf(Date);
  });

  it("sends nothing when the company has the auto reminder disabled", async () => {
    queueDbResults(
      [makeCompany({ autoJobReminderEnabled: false })], // select companies — only query
    );

    const result = await sendAutoJobReminders("2026-07-12");

    expect(result).toEqual({ sent: 0, failed: 0, considered: 0 });
    expect(sendOutlookEmailMock).not.toHaveBeenCalled();
    const updates = dbOperations.filter((op) => op.method === "update");
    expect(updates).toHaveLength(0);
  });

  it("sweeps each configured lead time as its own target-date group", async () => {
    queueDbResults(
      [
        makeCompany({ id: 42, autoJobReminderLeadDays: 2 }),
        makeCompany({ id: 77, autoJobReminderLeadDays: 7 }),
      ], // select companies
      [makeDueJob()], // group: today+2 (company 42)
      [], // company identity for job 1 (empty → legacy fallback)
      [], // stamp job 1
      [
        makeDueJob({
          id: 9,
          companyId: 77,
          startDate: "2026-07-19",
          clientEmail: "bob@example.com",
          clientFirstName: "Bob",
        }),
      ], // group: today+7 (company 77)
      [], // company identity for job 9
      [], // stamp job 9
    );

    const result = await sendAutoJobReminders("2026-07-12");

    expect(result).toEqual({ sent: 2, failed: 0, considered: 2 });
    expect(sendOutlookEmailMock).toHaveBeenCalledWith(
      expect.objectContaining({ to: "jane@example.com", companyId: 42 }),
    );
    expect(sendOutlookEmailMock).toHaveBeenCalledWith(
      expect.objectContaining({
        to: "bob@example.com",
        companyId: 77,
        subject: expect.stringContaining("2026-07-19"),
      }),
    );
  });

  it("skips jobs with no client email without counting them as failures", async () => {
    queueDbResults(
      [makeCompany()], // select companies
      [makeDueJob({ clientEmail: null })], // due jobs
    );

    const result = await sendAutoJobReminders("2026-07-12");

    expect(result).toEqual({ sent: 0, failed: 0, considered: 1 });
    expect(sendOutlookEmailMock).not.toHaveBeenCalled();
  });

  it("counts a mail failure and does not stamp the job", async () => {
    sendOutlookEmailMock.mockRejectedValueOnce(new Error("smtp down"));
    queueDbResults(
      [makeCompany()], // select companies
      [makeDueJob()], // due jobs
    );

    const result = await sendAutoJobReminders("2026-07-12");

    expect(result).toEqual({ sent: 0, failed: 1, considered: 1 });
    const updates = dbOperations.filter((op) => op.method === "update" && op.table === jobsTable);
    expect(updates).toHaveLength(0);
  });
});
