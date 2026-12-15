import { describe, it, expect, beforeEach, vi } from "vitest";

vi.mock("@workspace/db", async () => {
  const actual = await vi.importActual<typeof import("@workspace/db")>("@workspace/db");
  const { mockDb } = await import("../test/dbMock");
  return { ...actual, db: mockDb };
});

vi.mock("../lib/outlookClient", () => ({
  sendOutlookEmail: vi.fn(async () => undefined),
}));

import { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { jobsTable, notificationsTable } from "@workspace/db";
import { sendAutoJobReminders, handleClientEmailAdded } from "./reminders";
import { sendOutlookEmail } from "../lib/outlookClient";
import { queueDbResults, resetDbQueue, dbOperations } from "../test/dbMock";

const pgDialect = new PgDialect();
const mockedSend = vi.mocked(sendOutlookEmail);

// Render the WHERE clause the sweep's due-jobs SELECT passed to Drizzle into
// a concrete SQL string + bound parameters. The db mock never executes SQL,
// so the "today+1 / today+3 / completed / cancelled / archived jobs are
// skipped" guarantees live in this clause — asserting on the rendered SQL
// is what pins them against a refactor. The sweep's first SELECT (per-company
// settings) has no WHERE, so we grab the first select that captured one.
function renderSelectWhere(): { sql: string; params: unknown[] } {
  // The sweep now runs a companies-settings select (no where) before the jobs
  // select — pick the first select that actually carries a SQL where clause.
  const where = dbOperations
    .filter((o) => o.method === "select")
    .map((o) => o.whereArgs?.[0])
    .find((w): w is SQL => w instanceof SQL);
  if (!where) {
    throw new Error("No SQL where() captured for the sweep's select");
  }
  const q = pgDialect.sqlToQuery(where);
  return { sql: q.sql, params: q.params as unknown[] };
}

// Per-company reminder settings row consumed by the sweep's first select.
// Lead time 2 preserves the original "today+2" semantics of these tests.
function companyRow(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    id: 42,
    autoJobReminderEnabled: true,
    autoJobReminderLeadDays: 2,
    ...overrides,
  };
}

function dueJobRow(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    id: 7,
    title: "Patio pour",
    companyId: 42,
    clientId: 3,
    startDate: "2026-07-14",
    address: "12 Main St",
    city: "Boston",
    state: "MA",
    crew: "Crew A",
    clientFirstName: "Sam",
    clientLastName: "Rivera",
    clientEmail: "sam@example.com",
    ...overrides,
  };
}

describe("sendAutoJobReminders", () => {
  beforeEach(() => {
    resetDbQueue();
    mockedSend.mockReset();
    mockedSend.mockResolvedValue(undefined as never);
  });

  it("emails the client of a job starting exactly 2 days out and stamps the once-only marker after the send", async () => {
    queueDbResults([companyRow()]); // SELECT company reminder settings
    queueDbResults([dueJobRow()]); // SELECT due jobs
    queueDbResults([]); // UPDATE marker stamp

    const result = await sendAutoJobReminders("2026-07-12");

    expect(result).toEqual({ sent: 1, failed: 0, considered: 1 });
    expect(mockedSend).toHaveBeenCalledTimes(1);
    expect(mockedSend).toHaveBeenCalledWith(
      expect.objectContaining({
        to: "sam@example.com",
        companyId: 42,
        subject: expect.stringContaining("2026-07-14"),
      }),
    );

    // Marker is stamped on the jobs table only AFTER the send succeeded.
    const updateOp = dbOperations.find((o) => o.method === "update");
    expect(updateOp?.table).toBe(jobsTable);
    expect(
      (updateOp?.setArgs?.[0] as { autoReminderSentAt?: unknown })?.autoReminderSentAt,
    ).toBeInstanceOf(Date);
  });

  it("targets the whole reminder window (today through today+2) so a missed sweep day still catches up, but never past-dated jobs", async () => {
    queueDbResults([companyRow()]); // company settings (lead time 2)
    queueDbResults([]); // due jobs

    await sendAutoJobReminders("2026-07-12");

    const { sql, params } = renderSelectWhere();
    // Window bounds: today (2026-07-12) through today+leadDays (2026-07-14).
    // A range — not strict equality — is deliberate: production sleeps when
    // idle (autoscale), so a day with no sweep run must not permanently skip
    // the jobs whose exact lead-day date passed. auto_reminder_sent_at
    // still guarantees at most one reminder per job.
    expect(params).toContain("2026-07-12");
    expect(params).toContain("2026-07-14");
    // Upper bound only — today+3 (2026-07-15) stays out of reach, and jobs
    // that already started (start_date < today) are never reminded.
    expect(params).not.toContain("2026-07-15");
    expect(params).not.toContain("2026-07-11");
    expect(sql).toMatch(/"start_date" >= /i);
    expect(sql).toMatch(/"start_date" <= /i);
    expect(sql).not.toMatch(/"start_date" = /i);
  });

  it("excludes completed/cancelled jobs, archived jobs, client-less jobs, and jobs already reminded", async () => {
    queueDbResults([companyRow()]); // company settings
    queueDbResults([]); // due jobs

    await sendAutoJobReminders("2026-07-12");

    const { sql } = renderSelectWhere();
    expect(sql).toContain("NOT IN ('completed', 'cancelled')");
    expect(sql).toMatch(/"archived_at" is null/i);
    expect(sql).toMatch(/"client_id" is not null/i);
    // Once-only marker gate: only never-reminded jobs are selected.
    expect(sql).toMatch(/"auto_reminder_sent_at" is null/i);
  });

  it("crosses a month boundary correctly when computing today+2", async () => {
    queueDbResults([companyRow()]); // company settings
    queueDbResults([]); // due jobs

    await sendAutoJobReminders("2026-07-30");

    const { params } = renderSelectWhere();
    expect(params).toContain("2026-08-01");
  });

  it("skips jobs with no client email without sending or counting a failure, and notifies admins about each skipped job", async () => {
    queueDbResults([companyRow()]); // company settings
    queueDbResults([
      dueJobRow({ id: 1, title: "Walkway repair", clientId: 11, clientEmail: null }),
      dueJobRow({ id: 2, title: "Steps rebuild", clientId: 12, clientEmail: "   " }),
      dueJobRow({ id: 3, clientEmail: "real@example.com" }),
    ]);
    queueDbResults([]); // SELECT notification dedup for job 1 → none
    queueDbResults([]); // INSERT notification for job 1
    queueDbResults([]); // SELECT notification dedup for job 2 → none
    queueDbResults([]); // INSERT notification for job 2
    queueDbResults([]); // UPDATE marker for job 3

    const result = await sendAutoJobReminders("2026-07-12");

    expect(result).toEqual({ sent: 1, failed: 0, considered: 3 });
    expect(mockedSend).toHaveBeenCalledTimes(1);
    expect(mockedSend).toHaveBeenCalledWith(expect.objectContaining({ to: "real@example.com" }));
    // Skipped jobs must NOT be stamped — they'd otherwise never get a
    // reminder once an email is added. Only one update (for job 3) runs.
    expect(dbOperations.filter((o) => o.method === "update")).toHaveLength(1);

    // Each skipped job raised an admin notification that names the job and
    // client and links to the client record so the email can be added.
    const inserts = dbOperations.filter(
      (o) => o.method === "insert" && o.table === notificationsTable,
    );
    expect(inserts).toHaveLength(2);
    expect(inserts[0]?.valuesArgs?.[0]).toEqual(
      expect.objectContaining({
        companyId: 42,
        type: "job_reminder_no_email",
        title: expect.stringContaining("Walkway repair"),
        message: expect.stringContaining("Sam Rivera"),
        relatedType: "client",
        relatedId: 11,
      }),
    );
    expect(inserts[1]?.valuesArgs?.[0]).toEqual(
      expect.objectContaining({
        type: "job_reminder_no_email",
        title: expect.stringContaining("Steps rebuild"),
        relatedType: "client",
        relatedId: 12,
      }),
    );
  });

  it("falls back to the sweep's target date in the notification when the due job has no start date", async () => {
    queueDbResults([companyRow()]); // company settings (lead time 2 → target 2026-07-14)
    queueDbResults([dueJobRow({ id: 1, clientId: 11, clientEmail: null, startDate: null })]);
    queueDbResults([]); // SELECT notification dedup → none
    queueDbResults([]); // INSERT notification

    const result = await sendAutoJobReminders("2026-07-12");

    expect(result).toEqual({ sent: 0, failed: 0, considered: 1 });
    const inserts = dbOperations.filter(
      (o) => o.method === "insert" && o.table === notificationsTable,
    );
    expect(inserts).toHaveLength(1);
    const values = inserts[0]?.valuesArgs?.[0] as Record<string, unknown>;
    // The deterministic dedup title still carries a concrete date — the
    // sweep's target date stands in for the missing start_date. Without a
    // date the title would collapse to "starts null" (or vary per refactor)
    // and dedup could either stack duplicates or suppress real alerts.
    expect(values.title).toContain("2026-07-14");
    expect(values.title).not.toContain("null");
    expect(values.message).toContain("2026-07-14");
    expect(values).toEqual(
      expect.objectContaining({
        companyId: 42,
        type: "job_reminder_no_email",
        relatedType: "client",
        relatedId: 11,
      }),
    );
  });

  it("a clientless row skips the notification entirely (no dedup lookup, no insert) and the sweep continues", async () => {
    // The due-jobs SELECT filters client_id IS NOT NULL, but the notification
    // helper must stay null-safe on its own: a refactor of the query (or a
    // row shape change) must not crash the sweep or write a notification
    // pointing at relatedId null.
    queueDbResults([companyRow()]); // company settings
    queueDbResults([
      dueJobRow({ id: 1, clientId: null, clientEmail: null }),
      dueJobRow({ id: 2, clientEmail: "ok@example.com" }),
    ]);
    queueDbResults([]); // company identity for job 2
    queueDbResults([]); // UPDATE marker for job 2 (no dedup select/insert for job 1)

    const result = await sendAutoJobReminders("2026-07-12");

    expect(result).toEqual({ sent: 1, failed: 0, considered: 2 });
    // No dedup lookup ran against the notifications table for the clientless
    // job — the only selects are company settings + due jobs + the branding
    // identity fetch for the one job that actually sent.
    expect(dbOperations.filter((o) => o.method === "select")).toHaveLength(3);
    expect(
      dbOperations.filter((o) => o.method === "insert" && o.table === notificationsTable),
    ).toHaveLength(0);
    // The sweep still processed the remaining job normally.
    expect(mockedSend).toHaveBeenCalledTimes(1);
    expect(mockedSend).toHaveBeenCalledWith(expect.objectContaining({ to: "ok@example.com" }));
    expect(dbOperations.filter((o) => o.method === "update")).toHaveLength(1);
  });

  it("does not re-notify for the same skipped job on a repeated sweep (notification dedup)", async () => {
    // First sweep: no email → dedup lookup finds nothing → notification inserted.
    queueDbResults([companyRow()]);
    queueDbResults([dueJobRow({ id: 1, clientId: 11, clientEmail: null })]);
    queueDbResults([]); // SELECT notification dedup → none
    queueDbResults([]); // INSERT notification
    const first = await sendAutoJobReminders("2026-07-12");
    expect(first).toEqual({ sent: 0, failed: 0, considered: 1 });
    expect(
      dbOperations.filter((o) => o.method === "insert" && o.table === notificationsTable),
    ).toHaveLength(1);

    // Second sweep the same day: the job is still email-less (marker unset,
    // so it's re-selected), but the dedup lookup now finds the existing
    // notification and no second insert happens.
    queueDbResults([companyRow()]);
    queueDbResults([dueJobRow({ id: 1, clientId: 11, clientEmail: null })]);
    queueDbResults([{ id: 900 }]); // SELECT notification dedup → already notified
    const second = await sendAutoJobReminders("2026-07-12");
    expect(second).toEqual({ sent: 0, failed: 0, considered: 1 });
    expect(
      dbOperations.filter((o) => o.method === "insert" && o.table === notificationsTable),
    ).toHaveLength(1); // still just the one from the first sweep
    expect(mockedSend).not.toHaveBeenCalled();
  });

  it("a notification failure never breaks the sweep — remaining jobs still get their reminders", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    queueDbResults([companyRow()]);
    queueDbResults([
      dueJobRow({ id: 1, clientId: 11, clientEmail: null }),
      dueJobRow({ id: 2, clientEmail: "ok@example.com" }),
    ]);
    queueDbResults([]); // SELECT notification dedup → none
    queueDbResults(new Error("insert failed")); // INSERT notification blows up
    queueDbResults([]); // UPDATE marker for job 2

    const result = await sendAutoJobReminders("2026-07-12");

    expect(result).toEqual({ sent: 1, failed: 0, considered: 2 });
    expect(mockedSend).toHaveBeenCalledTimes(1);
    expect(mockedSend).toHaveBeenCalledWith(expect.objectContaining({ to: "ok@example.com" }));
    errSpy.mockRestore();
  });

  it("a repeated sweep after a successful send does not re-email (marker filter yields no rows)", async () => {
    // First sweep: one due job, send succeeds, marker stamped.
    queueDbResults([companyRow()]);
    queueDbResults([dueJobRow()]);
    queueDbResults([]);
    const first = await sendAutoJobReminders("2026-07-12");
    expect(first).toEqual({ sent: 1, failed: 0, considered: 1 });
    expect(mockedSend).toHaveBeenCalledTimes(1);

    // Second sweep the same day: the stamped job no longer satisfies the
    // auto_reminder_sent_at IS NULL gate, so the SELECT returns nothing.
    queueDbResults([companyRow()]);
    queueDbResults([]);
    const second = await sendAutoJobReminders("2026-07-12");
    expect(second).toEqual({ sent: 0, failed: 0, considered: 0 });
    expect(mockedSend).toHaveBeenCalledTimes(1); // no additional email
  });

  it("a send failure leaves the marker unset so the next daily sweep retries", async () => {
    queueDbResults([companyRow()]);
    queueDbResults([dueJobRow()]);
    mockedSend.mockRejectedValueOnce(new Error("SMTP down"));
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    const result = await sendAutoJobReminders("2026-07-12");

    expect(result).toEqual({ sent: 0, failed: 1, considered: 1 });
    // No UPDATE ran — auto_reminder_sent_at stays NULL, so the job still
    // satisfies the marker gate and a later sweep can retry the send.
    expect(dbOperations.filter((o) => o.method === "update")).toHaveLength(0);

    // And a later sweep with the send working again does deliver + stamp.
    queueDbResults([companyRow()]);
    queueDbResults([dueJobRow()]);
    queueDbResults([]);
    const retry = await sendAutoJobReminders("2026-07-12");
    expect(retry).toEqual({ sent: 1, failed: 0, considered: 1 });
    expect(dbOperations.filter((o) => o.method === "update")).toHaveLength(1);
    errSpy.mockRestore();
  });

  it("one bad address doesn't block the rest of the batch", async () => {
    queueDbResults([companyRow()]); // company settings
    queueDbResults([
      dueJobRow({ id: 1, clientEmail: "bounce@example.com" }),
      dueJobRow({ id: 2, clientEmail: "ok@example.com" }),
    ]);
    queueDbResults([]); // UPDATE marker for job 2
    mockedSend.mockRejectedValueOnce(new Error("mailbox unavailable"));
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    const result = await sendAutoJobReminders("2026-07-12");

    expect(result).toEqual({ sent: 1, failed: 1, considered: 2 });
    expect(mockedSend).toHaveBeenCalledTimes(2);
    // Only the successful job got stamped.
    expect(dbOperations.filter((o) => o.method === "update")).toHaveLength(1);
    errSpy.mockRestore();
  });
});

// Fired from PUT /clients/:id when an email is saved onto a client that had
// none. Must (1) resolve the client's open job_reminder_no_email alerts and
// (2) send catch-up reminders for jobs already inside the reminder window.
describe("handleClientEmailAdded", () => {
  const client = {
    id: 11,
    companyId: 42,
    email: "added@example.com",
    firstName: "Sam",
    lastName: "Rivera",
  };

  function windowJobRow(overrides: Partial<Record<string, unknown>> = {}) {
    return {
      id: 7,
      title: "Patio pour",
      companyId: 42,
      startDate: "2026-07-13",
      address: "12 Main St",
      city: "Boston",
      state: "MA",
      crew: "Crew A",
      ...overrides,
    };
  }

  beforeEach(() => {
    resetDbQueue();
    mockedSend.mockReset();
    mockedSend.mockResolvedValue(undefined as never);
  });

  it("marks the client's open no-email notifications read AND completed (scoped to type + client)", async () => {
    queueDbResults([]); // UPDATE notifications
    queueDbResults([companyRow({ autoJobReminderEnabled: false })]); // company settings → disabled, no send path

    await handleClientEmailAdded(client, "2026-07-12");

    const notifUpdate = dbOperations.find(
      (o) => o.method === "update" && o.table === notificationsTable,
    );
    expect(notifUpdate).toBeDefined();
    const set = notifUpdate?.setArgs?.[0] as Record<string, unknown>;
    // Both timestamps are stamped (via COALESCE SQL, not raw Dates).
    expect(set.readAt).toBeDefined();
    expect(set.completedAt).toBeDefined();
    const where = notifUpdate?.whereArgs?.[0];
    expect(where).toBeInstanceOf(SQL);
    const q = pgDialect.sqlToQuery(where as SQL);
    expect(q.sql).toContain('"type" =');
    expect(q.params).toContain("job_reminder_no_email");
    expect(q.params).toContain(11); // relatedId = the client
    // Only open rows are touched — already read+completed rows are left alone.
    expect(q.sql).toMatch(/"read_at" is null.*or.*"completed_at" is null/i);
  });

  it("sends catch-up reminders for jobs inside [today, today+lead] and stamps the once-only marker", async () => {
    queueDbResults([]); // UPDATE notifications
    queueDbResults([companyRow()]); // company settings (enabled, lead 2)
    queueDbResults([windowJobRow()]); // jobs in window
    queueDbResults([]); // UPDATE marker stamp

    const result = await handleClientEmailAdded(client, "2026-07-12");

    expect(result).toEqual({ sent: 1, failed: 0 });
    expect(mockedSend).toHaveBeenCalledTimes(1);
    expect(mockedSend).toHaveBeenCalledWith(
      expect.objectContaining({
        to: "added@example.com",
        companyId: 42,
        subject: expect.stringContaining("2026-07-13"),
      }),
    );
    // Marker stamped on the jobs table so the daily sweep never double-sends.
    const jobUpdate = dbOperations.find((o) => o.method === "update" && o.table === jobsTable);
    expect(
      (jobUpdate?.setArgs?.[0] as { autoReminderSentAt?: unknown })?.autoReminderSentAt,
    ).toBeInstanceOf(Date);
  });

  it("the jobs query is bounded to the window and excludes stamped/archived/finished jobs", async () => {
    queueDbResults([]); // UPDATE notifications
    queueDbResults([companyRow()]); // company settings (lead 2)
    queueDbResults([]); // jobs in window → none

    await handleClientEmailAdded(client, "2026-07-12");

    const jobsSelect = dbOperations
      .filter((o) => o.method === "select")
      .map((o) => o.whereArgs?.[0])
      .filter((w): w is SQL => w instanceof SQL)
      .map((w) => pgDialect.sqlToQuery(w))
      .find((q) => q.sql.includes('"start_date"'));
    expect(jobsSelect).toBeDefined();
    expect(jobsSelect!.params).toContain("2026-07-12"); // window start = today
    expect(jobsSelect!.params).toContain("2026-07-14"); // window end = today + lead(2)
    expect(jobsSelect!.params).toContain(11); // scoped to this client
    expect(jobsSelect!.sql).toMatch(/"auto_reminder_sent_at" is null/i);
    expect(jobsSelect!.sql).toMatch(/"archived_at" is null/i);
    expect(jobsSelect!.sql).toContain("NOT IN ('completed', 'cancelled')");
  });

  it("still clears notifications but sends nothing when the company reminder is disabled", async () => {
    queueDbResults([]); // UPDATE notifications
    queueDbResults([companyRow({ autoJobReminderEnabled: false })]); // company settings

    const result = await handleClientEmailAdded(client, "2026-07-12");

    expect(result).toEqual({ sent: 0, failed: 0 });
    expect(mockedSend).not.toHaveBeenCalled();
    expect(
      dbOperations.filter((o) => o.method === "update" && o.table === notificationsTable),
    ).toHaveLength(1);
  });

  it("a send failure leaves the marker unset so the daily sweep can retry", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    queueDbResults([]); // UPDATE notifications
    queueDbResults([companyRow()]); // company settings
    queueDbResults([windowJobRow()]); // jobs in window
    mockedSend.mockRejectedValueOnce(new Error("SMTP down"));

    const result = await handleClientEmailAdded(client, "2026-07-12");

    expect(result).toEqual({ sent: 0, failed: 1 });
    expect(dbOperations.filter((o) => o.method === "update" && o.table === jobsTable)).toHaveLength(
      0,
    );
    errSpy.mockRestore();
  });
});
