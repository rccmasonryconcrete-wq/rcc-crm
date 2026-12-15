import { describe, it, expect, beforeEach, vi } from "vitest";

vi.mock("@workspace/db", async () => {
  const actual = await vi.importActual<typeof import("@workspace/db")>("@workspace/db");
  const { mockDb } = await import("../test/dbMock");
  return { ...actual, db: mockDb };
});

const sendOutlookEmail = vi.fn();
vi.mock("./outlookClient", () => ({
  sendOutlookEmail: (...args: unknown[]) => sendOutlookEmail(...args),
}));

import { sweepUnpaidInvoiceAlerts, handleClientEmailAddedForInvoices } from "./unpaidInvoiceAlerts";
import { notificationsTable, invoicesTable } from "@workspace/db";
import { queueDbResults, resetDbQueue, dbOperations } from "../test/dbMock";

function makeStaleInvoice(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    id: 5,
    companyId: 42,
    invoiceNumber: "INV-1007",
    title: "Driveway pour",
    status: "sent",
    balance: "1250.00",
    dueDate: "2026-07-01",
    paymentReminderSentAt: null,
    clientId: 77,
    clientFirstName: "Jane",
    clientLastName: "Doe",
    clientEmail: "jane@example.com",
    // Company fields now JOINed into the invoice select.
    paymentReminderEmailEnabled: true,
    companyOverdueDays: 14,
    ...overrides,
  };
}

describe("sweepUnpaidInvoiceAlerts", () => {
  beforeEach(() => {
    resetDbQueue();
    sendOutlookEmail.mockReset();
    sendOutlookEmail.mockResolvedValue(undefined);
    delete process.env.UNPAID_INVOICE_ALERT_DAYS;
  });

  it("creates a deduplicated notification, emails the client, and stamps the invoice", async () => {
    queueDbResults(
      [makeStaleInvoice()], // stale invoices (company data JOINed in)
      [], // dedup lookup — none existing
      [], // insert notification
      [], // update payment_reminder_sent_at stamp
    );

    const result = await sweepUnpaidInvoiceAlerts("2026-07-17");

    expect(result).toEqual({
      created: 1,
      considered: 1,
      emailed: 1,
      emailFailed: 0,
      emailSkippedNoEmail: 0,
    });
    const inserts = dbOperations.filter(
      (op) => op.method === "insert" && op.table === notificationsTable,
    );
    expect(inserts).toHaveLength(1);
    const [payload] = (inserts[0].valuesArgs ?? []) as Array<Record<string, unknown>>;
    expect(payload).toMatchObject({
      companyId: 42,
      type: "invoice_unpaid_overdue",
      relatedType: "invoice",
      relatedId: 5,
    });
    expect(payload.title).toContain("INV-1007");
    expect(payload.title).toContain("14+");
    expect(payload.message).toContain("Jane Doe");
    expect(payload.message).toContain("$1250.00");

    // Client reminder email went out and the invoice was stamped afterwards.
    expect(sendOutlookEmail).toHaveBeenCalledTimes(1);
    const emailArgs = sendOutlookEmail.mock.calls[0][0] as Record<string, unknown>;
    expect(emailArgs.to).toBe("jane@example.com");
    expect(emailArgs.companyId).toBe(42);
    expect(String(emailArgs.subject)).toContain("INV-1007");
    expect(String(emailArgs.subject)).toContain("OVERDUE"); // dueDate < today
    expect(String(emailArgs.html)).toContain("Driveway pour");
    const updates = dbOperations.filter(
      (op) => op.method === "update" && op.table === invoicesTable,
    );
    expect(updates).toHaveLength(1);
    const [setPayload] = (updates[0].setArgs ?? []) as Array<Record<string, unknown>>;
    expect(setPayload.paymentReminderSentAt).toBeInstanceOf(Date);
  });

  it("still emails on later sweeps when the admin alert already exists (retry path)", async () => {
    queueDbResults(
      [makeStaleInvoice()], // stale invoices (company data JOINed in)
      [{ id: 999 }], // dedup lookup — existing notification
      [], // update stamp
    );

    const result = await sweepUnpaidInvoiceAlerts("2026-07-17");

    expect(result.created).toBe(0);
    expect(result.emailed).toBe(1);
    expect(sendOutlookEmail).toHaveBeenCalledTimes(1);
  });

  it("does not email when the invoice was already reminded", async () => {
    queueDbResults(
      [makeStaleInvoice({ paymentReminderSentAt: new Date("2026-07-10") })], // company data JOINed in
      [{ id: 999 }], // dedup lookup — existing notification
    );

    const result = await sweepUnpaidInvoiceAlerts("2026-07-17");

    expect(result.emailed).toBe(0);
    expect(sendOutlookEmail).not.toHaveBeenCalled();
    expect(dbOperations.filter((op) => op.method === "update")).toHaveLength(0);
  });

  it("does not email when the company toggle is off (but still alerts admins)", async () => {
    queueDbResults(
      [makeStaleInvoice({ paymentReminderEmailEnabled: false })], // toggle embedded via JOIN
      [], // dedup lookup
      [], // insert notification
    );

    const result = await sweepUnpaidInvoiceAlerts("2026-07-17");

    expect(result.created).toBe(1);
    expect(result.emailed).toBe(0);
    expect(sendOutlookEmail).not.toHaveBeenCalled();
  });

  it("surfaces a deduped no-email notification instead of sending", async () => {
    queueDbResults(
      [makeStaleInvoice({ clientEmail: null })], // company data JOINed in
      [], // overdue dedup lookup
      [], // insert overdue notification
      [], // no-email dedup lookup
      [], // insert no-email notification
    );

    const result = await sweepUnpaidInvoiceAlerts("2026-07-17");

    expect(result.emailSkippedNoEmail).toBe(1);
    expect(sendOutlookEmail).not.toHaveBeenCalled();
    const inserts = dbOperations.filter(
      (op) => op.method === "insert" && op.table === notificationsTable,
    );
    expect(inserts).toHaveLength(2);
    const [noEmailPayload] = (inserts[1].valuesArgs ?? []) as Array<Record<string, unknown>>;
    expect(noEmailPayload).toMatchObject({
      companyId: 42,
      type: "payment_reminder_no_email",
      relatedType: "client",
      relatedId: 77,
    });
    expect(noEmailPayload.title).toContain("INV-1007");
  });

  it("skips the no-email insert when a matching notification already exists", async () => {
    queueDbResults(
      [makeStaleInvoice({ clientEmail: "  " })], // company data JOINed in
      [{ id: 1 }], // overdue dedup — existing
      [{ id: 2 }], // no-email dedup — existing
    );

    const result = await sweepUnpaidInvoiceAlerts("2026-07-17");

    expect(result.emailSkippedNoEmail).toBe(1);
    expect(dbOperations.filter((op) => op.method === "insert")).toHaveLength(0);
  });

  it("does not stamp the invoice when the email send fails (retries next sweep)", async () => {
    sendOutlookEmail.mockRejectedValueOnce(new Error("smtp down"));
    queueDbResults(
      [makeStaleInvoice()], // company data JOINed in
      [{ id: 999 }], // dedup lookup — existing notification
    );

    const result = await sweepUnpaidInvoiceAlerts("2026-07-17");

    expect(result.emailFailed).toBe(1);
    expect(result.emailed).toBe(0);
    expect(dbOperations.filter((op) => op.method === "update")).toHaveLength(0);
  });

  it("does nothing when no stale invoices are found", async () => {
    queueDbResults(
      [], // stale invoices — none
    );

    const result = await sweepUnpaidInvoiceAlerts("2026-07-17");

    expect(result).toEqual({
      created: 0,
      considered: 0,
      emailed: 0,
      emailFailed: 0,
      emailSkippedNoEmail: 0,
    });
    expect(dbOperations.filter((op) => op.method === "insert")).toHaveLength(0);
  });

  it("words the message for partially paid invoices and respects the company threshold", async () => {
    queueDbResults(
      [makeStaleInvoice({ status: "partial", balance: "0", companyOverdueDays: 30 })], // company threshold via JOIN
      [], // dedup lookup
      [], // insert
      [], // update stamp
    );

    const result = await sweepUnpaidInvoiceAlerts("2026-07-17");

    expect(result.created).toBe(1);
    const inserts = dbOperations.filter((op) => op.method === "insert");
    const [payload] = (inserts[0].valuesArgs ?? []) as Array<Record<string, unknown>>;
    expect(payload.title).toContain("30+");
    expect(payload.message).toContain("partially paid");
    expect(payload.message).not.toContain("$");
  });

  it("falls back to UNPAID_INVOICE_ALERT_DAYS when company has no per-company threshold", async () => {
    process.env.UNPAID_INVOICE_ALERT_DAYS = "30";
    try {
      queueDbResults(
        // companyOverdueDays null simulates COALESCE fallback (NOT NULL in prod,
        // but this exercises the env-var path used during COALESCE evaluation
        // and verifies the notification message uses the env-configured day count)
        [makeStaleInvoice({ companyOverdueDays: null as unknown as number })],
        [], // dedup lookup
        [], // insert
        [], // update stamp
      );

      const result = await sweepUnpaidInvoiceAlerts("2026-07-17");

      expect(result.created).toBe(1);
      const inserts = dbOperations.filter((op) => op.method === "insert");
      const [payload] = (inserts[0].valuesArgs ?? []) as Array<Record<string, unknown>>;
      // Notification title should reflect the env-configured 30-day threshold
      expect(payload.title).toContain("30+");
    } finally {
      delete process.env.UNPAID_INVOICE_ALERT_DAYS;
    }
  });

  it("continues sweeping after a per-invoice failure", async () => {
    queueDbResults(
      [makeStaleInvoice({ id: 1 }), makeStaleInvoice({ id: 2, invoiceNumber: "INV-1008" })], // company data JOINed
      new Error("boom"), // dedup lookup for invoice 1 fails
      [], // update stamp for invoice 1 (email still attempted)
      [], // dedup lookup for invoice 2
      [], // insert for invoice 2
      [], // update stamp for invoice 2
    );

    const result = await sweepUnpaidInvoiceAlerts("2026-07-17");

    expect(result.created).toBe(1);
    expect(result.considered).toBe(2);
    expect(result.emailed).toBe(2);
    const inserts = dbOperations.filter(
      (op) => op.method === "insert" && op.table === notificationsTable,
    );
    expect(inserts).toHaveLength(1);
    const [payload] = (inserts[0].valuesArgs ?? []) as Array<Record<string, unknown>>;
    expect(payload.relatedId).toBe(2);
  });
});

describe("handleClientEmailAddedForInvoices", () => {
  const client = {
    id: 77,
    companyId: 42,
    email: "jane@example.com",
    firstName: "Jane",
  };

  function pendingInvoiceRow(overrides: Partial<Record<string, unknown>> = {}) {
    return {
      id: 5,
      companyId: 42,
      invoiceNumber: "INV-1007",
      title: "Driveway pour",
      balance: "1250.00",
      dueDate: "2026-07-01",
      ...overrides,
    };
  }

  beforeEach(() => {
    resetDbQueue();
    sendOutlookEmail.mockReset();
    sendOutlookEmail.mockResolvedValue(undefined);
    delete process.env.UNPAID_INVOICE_ALERT_DAYS;
  });

  it("resolves no-email alerts, sends the pending reminder, and stamps the invoice", async () => {
    queueDbResults(
      [], // update: resolve payment_reminder_no_email notifications
      [{ paymentReminderEmailEnabled: true, overdueInvoiceDays: 14 }], // company toggle + threshold
      [pendingInvoiceRow()], // pending stale invoices
      [], // stamp update
    );

    const result = await handleClientEmailAddedForInvoices(client, "2026-07-17");

    expect(result).toEqual({ sent: 1, failed: 0 });
    // Notification resolution ran first, against the notifications table.
    const notifUpdates = dbOperations.filter(
      (op) => op.method === "update" && op.table === notificationsTable,
    );
    expect(notifUpdates).toHaveLength(1);

    expect(sendOutlookEmail).toHaveBeenCalledTimes(1);
    const emailArgs = sendOutlookEmail.mock.calls[0][0] as Record<string, unknown>;
    expect(emailArgs.to).toBe("jane@example.com");
    expect(emailArgs.companyId).toBe(42);
    expect(String(emailArgs.subject)).toContain("INV-1007");
    expect(String(emailArgs.subject)).toContain("OVERDUE"); // dueDate < today
    expect(String(emailArgs.html)).toContain("Driveway pour");

    const invoiceUpdates = dbOperations.filter(
      (op) => op.method === "update" && op.table === invoicesTable,
    );
    expect(invoiceUpdates).toHaveLength(1);
    const [setPayload] = (invoiceUpdates[0].setArgs ?? []) as Array<Record<string, unknown>>;
    expect(setPayload.paymentReminderSentAt).toBeInstanceOf(Date);
  });

  it("resolves the alerts but sends nothing when the company toggle is off", async () => {
    queueDbResults(
      [], // resolve notifications
      [{ paymentReminderEmailEnabled: false, overdueInvoiceDays: 14 }], // company toggle off + threshold
    );

    const result = await handleClientEmailAddedForInvoices(client, "2026-07-17");

    expect(result).toEqual({ sent: 0, failed: 0 });
    expect(sendOutlookEmail).not.toHaveBeenCalled();
    expect(
      dbOperations.filter((op) => op.method === "update" && op.table === notificationsTable),
    ).toHaveLength(1);
  });

  it("sends nothing when the client has no pending stale invoices", async () => {
    queueDbResults(
      [], // resolve notifications
      [{ paymentReminderEmailEnabled: true, overdueInvoiceDays: 14 }],
      [], // no pending invoices
    );

    const result = await handleClientEmailAddedForInvoices(client, "2026-07-17");

    expect(result).toEqual({ sent: 0, failed: 0 });
    expect(sendOutlookEmail).not.toHaveBeenCalled();
    expect(
      dbOperations.filter((op) => op.method === "update" && op.table === invoicesTable),
    ).toHaveLength(0);
  });

  it("does not stamp when the send fails so the daily sweep retries", async () => {
    sendOutlookEmail.mockRejectedValueOnce(new Error("smtp down"));
    queueDbResults(
      [], // resolve notifications
      [{ paymentReminderEmailEnabled: true, overdueInvoiceDays: 14 }],
      [pendingInvoiceRow()],
    );

    const result = await handleClientEmailAddedForInvoices(client, "2026-07-17");

    expect(result).toEqual({ sent: 0, failed: 1 });
    expect(
      dbOperations.filter((op) => op.method === "update" && op.table === invoicesTable),
    ).toHaveLength(0);
  });

  it("sends one reminder per pending invoice and continues past a failure", async () => {
    sendOutlookEmail
      .mockRejectedValueOnce(new Error("smtp down"))
      .mockResolvedValueOnce(undefined);
    queueDbResults(
      [], // resolve notifications
      [{ paymentReminderEmailEnabled: true, overdueInvoiceDays: 14 }],
      [pendingInvoiceRow({ id: 1 }), pendingInvoiceRow({ id: 2, invoiceNumber: "INV-1008", dueDate: "2026-08-01" })],
      [], // stamp for invoice 2
    );

    const result = await handleClientEmailAddedForInvoices(client, "2026-07-17");

    expect(result).toEqual({ sent: 1, failed: 1 });
    expect(sendOutlookEmail).toHaveBeenCalledTimes(2);
    const secondArgs = sendOutlookEmail.mock.calls[1][0] as Record<string, unknown>;
    expect(String(secondArgs.subject)).toContain("Payment Reminder"); // not overdue
  });
});
