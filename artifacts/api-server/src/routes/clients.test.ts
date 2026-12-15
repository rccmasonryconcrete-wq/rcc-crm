import { describe, it, expect, beforeEach, vi } from "vitest";
import express, { type Express, type Request, type Response, type NextFunction } from "express";
import request from "supertest";

vi.mock("@workspace/db", async () => {
  const actual = await vi.importActual<typeof import("@workspace/db")>("@workspace/db");
  const { mockDb } = await import("../test/dbMock");
  return { ...actual, db: mockDb };
});

vi.mock("../lib/outlookClient", () => ({
  sendOutlookEmail: vi.fn(async () => undefined),
}));

import { notificationsTable } from "@workspace/db";
import clientsRouter from "./clients";
import { sendOutlookEmail } from "../lib/outlookClient";
import { queueDbResults, resetDbQueue, executeCalls, dbOperations } from "../test/dbMock";

function buildApp(): Express {
  const app = express();
  app.use(express.json());
  app.use((req: Request, _res: Response, next: NextFunction) => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (req as any).user = { companyId: 42 };
    next();
  });
  app.use(clientsRouter);
  return app;
}

describe("POST /clients (dedup under concurrency)", () => {
  let app: Express;

  beforeEach(() => {
    resetDbQueue();
    app = buildApp();
  });

  it("acquires advisory locks before the existence check inside the transaction", async () => {
    // findExistingClient (email branch): no row → moves to phone branch
    // findExistingClient (phone branch): no row
    // INSERT clients .returning() → the new row
    queueDbResults([], [], [{
      id: 101,
      firstName: "Jane",
      lastName: "Doe",
      email: "jane@example.com",
      phone: "555-1212",
      companyId: 42,
      portalToken: "tok",
      createdAt: new Date(),
      updatedAt: new Date(),
    }]);

    const res = await request(app)
      .post("/clients")
      .send({ firstName: "Jane", lastName: "Doe", email: "jane@example.com", phone: "555-1212" });

    expect(res.status).toBe(201);
    expect(res.body.id).toBe(101);
    // Both an email-keyed and a phone+name-keyed advisory lock should
    // have been taken on the transaction handle before any work.
    expect(executeCalls.length).toBe(2);
  });

  it("DELETE /clients/:id soft-deletes (returns 204 when row found)", async () => {
    queueDbResults([{ id: 5 }]);
    const res = await request(app).delete("/clients/5");
    expect(res.status).toBe(204);
  });

  it("DELETE /clients/:id is idempotent (returns 204 even when no row matches)", async () => {
    queueDbResults([]);
    const res = await request(app).delete("/clients/9999");
    expect(res.status).toBe(204);
  });

  it("POST /clients/:id/restore returns 404 when no soft-deleted row matches", async () => {
    queueDbResults([]);
    const res = await request(app).post("/clients/5/restore").send({});
    expect(res.status).toBe(404);
  });

  it("POST /clients/:id/restore clears deletedAt and returns the row with deletedAt: null", async () => {
    queueDbResults([{
      id: 5,
      firstName: "Jane",
      lastName: "Doe",
      email: "jane@example.com",
      phone: "555-1212",
      companyId: 42,
      portalToken: "fresh-tok",
      createdAt: new Date(),
      updatedAt: new Date(),
      deletedAt: null,
    }]);
    const res = await request(app).post("/clients/5/restore").send({});
    expect(res.status).toBe(200);
    expect(res.body.id).toBe(5);
    expect(res.body.deletedAt).toBeNull();
    expect(res.body.portalToken).toBe("fresh-tok");
  });

  it("GET /clients?includeDeleted=only formats deletedAt as an ISO string", async () => {
    const deletedAt = new Date("2025-01-15T10:00:00Z");
    queueDbResults([{
      id: 5,
      firstName: "Jane",
      lastName: "Doe",
      company: null, email: null, phone: null, address: null, city: null, state: null, zip: null, notes: null,
      status: "active", portalToken: null,
      createdAt: new Date(),
      updatedAt: new Date(),
      deletedAt,
      jobCount: 0,
      totalJobValue: 0,
    }]);
    const res = await request(app).get("/clients?includeDeleted=only");
    expect(res.status).toBe(200);
    expect(Array.isArray(res.body)).toBe(true);
    expect(res.body[0].deletedAt).toBe(deletedAt.toISOString());
  });

  it("reuses the existing client when findExistingClient hits inside the transaction (no INSERT)", async () => {
    // findExistingClient email branch returns an existing id
    // SELECT for the existing row returns the row
    queueDbResults(
      [{ id: 77 }],
      [{
        id: 77,
        firstName: "Jane",
        lastName: "Doe",
        email: "jane@example.com",
        phone: "555-1212",
        companyId: 42,
        portalToken: "tok",
        createdAt: new Date(),
        updatedAt: new Date(),
      }],
    );

    const res = await request(app)
      .post("/clients")
      .send({ firstName: "Jane", lastName: "Doe", email: "jane@example.com", phone: "555-1212" });

    // 200 (not 201) because we reused the existing row instead of inserting.
    expect(res.status).toBe(200);
    expect(res.body.id).toBe(77);
    // Lock for the email key was acquired before the lookup. (The
    // phone+name lock isn't taken because the email branch matched first
    // and short-circuits before the second lock is reached only if email
    // is absent — here it's present, so both locks still fire because
    // acquireClientDedupLock takes them up-front.)
    expect(executeCalls.length).toBe(2);
  });
});

describe("PUT /clients/:id (no-email alert cleanup on email add)", () => {
  let app: Express;

  const updatedRow = {
    id: 11,
    firstName: "Sam",
    lastName: "Rivera",
    company: null,
    email: "added@example.com",
    phone: "555-1212",
    address: null, city: null, state: null, zip: null, notes: null,
    status: "active",
    portalToken: "tok",
    companyId: 42,
    createdAt: new Date(),
    updatedAt: new Date(),
    deletedAt: null,
  };

  beforeEach(() => {
    resetDbQueue();
    vi.mocked(sendOutlookEmail).mockClear();
    app = buildApp();
  });

  it("adding an email to a client that had none resolves its job_reminder_no_email alerts", async () => {
    queueDbResults([{ email: null }]); // SELECT prior email → none
    queueDbResults([updatedRow]); // UPDATE clients .returning()
    queueDbResults([]); // UPDATE notifications (mark read/completed)
    queueDbResults([{ autoJobReminderEnabled: true, autoJobReminderLeadDays: 2 }]); // company settings
    queueDbResults([]); // SELECT jobs in window → none
    queueDbResults([]); // UPDATE notifications (payment_reminder_no_email)
    queueDbResults([{ paymentReminderEmailEnabled: true }]); // payment toggle
    queueDbResults([]); // SELECT pending stale invoices → none

    const res = await request(app)
      .put("/clients/11")
      .send({ firstName: "Sam", lastName: "Rivera", email: "added@example.com" });

    expect(res.status).toBe(200);
    expect(res.body.email).toBe("added@example.com");
    const notifUpdates = dbOperations.filter(
      (o) => o.method === "update" && o.table === notificationsTable,
    );
    // One resolve for job_reminder_no_email, one for payment_reminder_no_email.
    expect(notifUpdates).toHaveLength(2);
  });

  it("does NOT touch notifications when the client already had an email", async () => {
    queueDbResults([{ email: "old@example.com" }]); // SELECT prior email → present
    queueDbResults([updatedRow]); // UPDATE clients .returning()

    const res = await request(app)
      .put("/clients/11")
      .send({ firstName: "Sam", lastName: "Rivera", email: "added@example.com" });

    expect(res.status).toBe(200);
    expect(
      dbOperations.filter((o) => o.method === "update" && o.table === notificationsTable),
    ).toHaveLength(0);
    expect(sendOutlookEmail).not.toHaveBeenCalled();
  });

  it("does NOT touch notifications when the saved email is still empty", async () => {
    queueDbResults([{ email: null }]); // SELECT prior email → none
    queueDbResults([{ ...updatedRow, email: null }]); // UPDATE clients .returning()

    const res = await request(app)
      .put("/clients/11")
      .send({ firstName: "Sam", lastName: "Rivera" });

    expect(res.status).toBe(200);
    expect(
      dbOperations.filter((o) => o.method === "update" && o.table === notificationsTable),
    ).toHaveLength(0);
  });

  it("a cleanup failure never fails the client update itself", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    queueDbResults([{ email: null }]); // SELECT prior email → none
    queueDbResults([updatedRow]); // UPDATE clients .returning()
    queueDbResults(new Error("notifications table unavailable")); // UPDATE notifications blows up (job flow)
    queueDbResults(new Error("notifications table unavailable")); // UPDATE notifications blows up (payment flow)

    const res = await request(app)
      .put("/clients/11")
      .send({ firstName: "Sam", lastName: "Rivera", email: "added@example.com" });

    expect(res.status).toBe(200);
    expect(res.body.id).toBe(11);
    errSpy.mockRestore();
  });

  it("sends the catch-up reminder for a job already inside the reminder window", async () => {
    queueDbResults([{ email: null }]); // SELECT prior email → none
    queueDbResults([updatedRow]); // UPDATE clients .returning()
    queueDbResults([]); // UPDATE notifications
    queueDbResults([{ autoJobReminderEnabled: true, autoJobReminderLeadDays: 2 }]); // company settings
    queueDbResults([
      {
        id: 7,
        title: "Patio pour",
        companyId: 42,
        startDate: "2026-07-13",
        address: "12 Main St",
        city: "Boston",
        state: "MA",
        crew: "Crew A",
      },
    ]); // jobs in window
    queueDbResults([]); // UPDATE marker stamp
    queueDbResults([]); // UPDATE notifications (payment_reminder_no_email)
    queueDbResults([{ paymentReminderEmailEnabled: false }]); // payment toggle off

    const res = await request(app)
      .put("/clients/11")
      .send({ firstName: "Sam", lastName: "Rivera", email: "added@example.com" });

    expect(res.status).toBe(200);
    expect(sendOutlookEmail).toHaveBeenCalledTimes(1);
    expect(sendOutlookEmail).toHaveBeenCalledWith(
      expect.objectContaining({ to: "added@example.com", companyId: 42 }),
    );
  });
});

describe("POST /clients/:id/send-portal-link", () => {
  let app: Express;

  beforeEach(() => {
    resetDbQueue();
    vi.mocked(sendOutlookEmail).mockClear();
    app = buildApp();
  });

  it("returns 404 when the client does not exist", async () => {
    queueDbResults([]);
    const res = await request(app).post("/clients/999/send-portal-link").send({});
    expect(res.status).toBe(404);
    expect(sendOutlookEmail).not.toHaveBeenCalled();
  });

  it("returns 400 when the client has no email on file", async () => {
    queueDbResults([{ id: 7, companyId: 42, firstName: "Sam", lastName: "Rivera", email: null, portalToken: "tok-abc" }]);
    const res = await request(app).post("/clients/7/send-portal-link").send({});
    expect(res.status).toBe(400);
    expect(sendOutlookEmail).not.toHaveBeenCalled();
  });

  it("emails the existing portal link without minting a new token", async () => {
    queueDbResults([{ id: 7, companyId: 42, firstName: "Sam", lastName: "Rivera", email: "sam@example.com", portalToken: "tok-abc" }]);
    const res = await request(app).post("/clients/7/send-portal-link").send({});
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(sendOutlookEmail).toHaveBeenCalledTimes(1);
    const call = vi.mocked(sendOutlookEmail).mock.calls[0]![0];
    expect(call.to).toBe("sam@example.com");
    expect(call.companyId).toBe(42);
    expect(call.html).toContain("/portal/tok-abc");
  });

  it("mints a token first when the client has none, and emails that link", async () => {
    queueDbResults([{ id: 8, companyId: 42, firstName: "Ana", lastName: "Lopez", email: "ana@example.com", portalToken: null }]);
    queueDbResults([]); // UPDATE clients SET portal_token
    const res = await request(app).post("/clients/8/send-portal-link").send({});
    expect(res.status).toBe(200);
    expect(sendOutlookEmail).toHaveBeenCalledTimes(1);
    const call = vi.mocked(sendOutlookEmail).mock.calls[0]![0];
    expect(call.html).toMatch(/\/portal\/[0-9a-f]{16,}/);
  });

  it("escapes HTML in the client first name", async () => {
    queueDbResults([{ id: 9, companyId: 42, firstName: "<img src=x>", lastName: "X", email: "x@example.com", portalToken: "tok-x" }]);
    const res = await request(app).post("/clients/9/send-portal-link").send({});
    expect(res.status).toBe(200);
    const call = vi.mocked(sendOutlookEmail).mock.calls[0]![0];
    expect(call.html).not.toContain("<img src=x>");
    expect(call.html).toContain("&lt;img src=x&gt;");
  });
});
