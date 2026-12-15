import { describe, it, expect, beforeEach, vi } from "vitest";
import express, { type Express } from "express";
import request from "supertest";

vi.mock("@workspace/db", async () => {
  const actual = await vi.importActual<typeof import("@workspace/db")>("@workspace/db");
  const { mockDb } = await import("../test/dbMock");
  return { ...actual, db: mockDb };
});

import workerPortalRouter from "./worker-portal";
import { queueDbResults, resetDbQueue, dbOperations } from "../test/dbMock";

const WORKER_TOKEN = "worker-token-123";
const workerRow = {
  id: 11,
  companyId: 42,
  name: "Sam Worker",
  email: "sam@example.com",
  status: "active",
  token: WORKER_TOKEN,
  role: "member",
  // Time-clock routes are W2-only; the shared resolver 403s anyone else.
  classification: "w2",
};

const openEntry = {
  id: 5,
  companyId: 42,
  workerId: 11,
  jobId: 7,
  clockInAt: new Date("2026-08-03T12:00:00Z"),
  clockOutAt: null,
  breakMinutes: 0,
  breakStartedAt: null,
  status: "open",
  flagReason: null,
};

function buildApp(): Express {
  const app = express();
  app.use(express.json());
  app.use(workerPortalRouter);
  return app;
}

const auth = { Authorization: `Bearer ${WORKER_TOKEN}` };

describe("worker time clock", () => {
  let app: Express;
  beforeEach(() => {
    resetDbQueue();
    app = buildApp();
  });

  it("POST clock-in creates an open entry against a company job", async () => {
    queueDbResults(
      [workerRow], // token → worker
      [{ id: 7 }], // job in company
      [], // no open entry
      [], // week not approved
      [{ ...openEntry }], // insert returning
    );
    const res = await request(app).post("/worker-portal/time-clock/clock-in").set(auth).send({ jobId: 7 });
    expect(res.status).toBe(201);
    expect(res.body.entry.jobId).toBe(7);
    const insertOp = dbOperations.find((o) => o.method === "insert");
    const values = insertOp?.valuesArgs?.[0] as Record<string, unknown>;
    expect(values.companyId).toBe(42);
    expect(values.workerId).toBe(11);
  });

  it("403s a 1099 contractor on every time-clock route (W2-only)", async () => {
    // The gate lives in the shared resolver, so one route per verb-shape
    // is representative: a read (GET status) and a write (clock-in).
    queueDbResults([{ ...workerRow, classification: "1099" }]);
    const readRes = await request(app).get("/worker-portal/time-clock").set(auth);
    expect(readRes.status).toBe(403);
    expect(readRes.body.error).toContain("W2");

    resetDbQueue();
    queueDbResults([{ ...workerRow, classification: "1099" }]);
    const writeRes = await request(app).post("/worker-portal/time-clock/clock-in").set(auth).send({ jobId: 7 });
    expect(writeRes.status).toBe(403);
    expect(dbOperations.filter((o) => o.method === "insert")).toHaveLength(0);
  });

  it("POST clock-in rejects a second open entry with 409", async () => {
    queueDbResults([workerRow], [{ id: 7 }], [openEntry]);
    const res = await request(app).post("/worker-portal/time-clock/clock-in").set(auth).send({ jobId: 7 });
    expect(res.status).toBe(409);
    expect(dbOperations.filter((o) => o.method === "insert")).toHaveLength(0);
  });

  it("POST clock-in maps a unique-index race to 409", async () => {
    const dup = Object.assign(new Error("duplicate key"), { code: "23505" });
    queueDbResults([workerRow], [{ id: 7 }], [], [], dup);
    const res = await request(app).post("/worker-portal/time-clock/clock-in").set(auth).send({ jobId: 7 });
    expect(res.status).toBe(409);
  });

  it("POST clock-in 409s when this week's timesheet is already approved (locked)", async () => {
    queueDbResults([workerRow], [{ id: 7 }], [], [{ id: 99 }]); // approval exists
    const res = await request(app).post("/worker-portal/time-clock/clock-in").set(auth).send({ jobId: 7 });
    expect(res.status).toBe(409);
    expect(res.body.error).toContain("approved");
    expect(dbOperations.filter((o) => o.method === "insert")).toHaveLength(0);
  });

  it("POST clock-in 404s for a job outside the company", async () => {
    queueDbResults([workerRow], []);
    const res = await request(app).post("/worker-portal/time-clock/clock-in").set(auth).send({ jobId: 999 });
    expect(res.status).toBe(404);
  });

  it("break start/end: cannot start twice, end folds minutes in", async () => {
    queueDbResults([workerRow], [{ ...openEntry, breakStartedAt: new Date() }]);
    const startRes = await request(app).post("/worker-portal/time-clock/break/start").set(auth).send({});
    expect(startRes.status).toBe(409);

    resetDbQueue();
    const started = new Date(Date.now() - 20 * 60000); // 20 min ago
    queueDbResults(
      [workerRow],
      [{ ...openEntry, breakMinutes: 10, breakStartedAt: started }],
      [{ ...openEntry, breakMinutes: 30, breakStartedAt: null }],
    );
    const endRes = await request(app).post("/worker-portal/time-clock/break/end").set(auth).send({});
    expect(endRes.status).toBe(200);
    const updateOp = dbOperations.find((o) => o.method === "update");
    const set = updateOp?.setArgs?.[0] as Record<string, unknown>;
    expect(set.breakMinutes).toBe(30); // 10 accumulated + ~20 running
    expect(set.breakStartedAt).toBeNull();
  });

  it("POST break/end 409s when no break is running", async () => {
    queueDbResults([workerRow], [openEntry]);
    const res = await request(app).post("/worker-portal/time-clock/break/end").set(auth).send({});
    expect(res.status).toBe(409);
  });

  it("POST clock-out closes the entry and folds in a running break", async () => {
    const started = new Date(Date.now() - 15 * 60000);
    const clockIn = new Date(Date.now() - 8 * 3600000);
    queueDbResults(
      [workerRow],
      [{ ...openEntry, clockInAt: clockIn, breakMinutes: 30, breakStartedAt: started }],
      [{ ...openEntry, clockInAt: clockIn, clockOutAt: new Date(), breakMinutes: 45, breakStartedAt: null, status: "closed" }],
    );
    const res = await request(app).post("/worker-portal/time-clock/clock-out").set(auth).send({});
    expect(res.status).toBe(200);
    const set = dbOperations.find((o) => o.method === "update")?.setArgs?.[0] as Record<string, unknown>;
    expect(set.status).toBe("closed");
    expect(set.breakMinutes).toBe(45);
    expect(res.body.paidMinutes).toBe(8 * 60 - 45);
  });

  it("POST clock-out 409s when not clocked in", async () => {
    queueDbResults([workerRow], []);
    const res = await request(app).post("/worker-portal/time-clock/clock-out").set(auth).send({});
    expect(res.status).toBe(409);
  });

  it("GET week returns totals, flags, and approval state", async () => {
    const entries = [
      { ...openEntry, id: 1, status: "closed", clockInAt: new Date("2026-08-03T11:00:00Z"), clockOutAt: new Date("2026-08-03T20:00:00Z"), breakMinutes: 60 },
      { ...openEntry, id: 2, status: "auto_closed", flagReason: "missing_clock_out", clockInAt: new Date("2026-08-04T11:00:00Z"), clockOutAt: new Date("2026-08-04T11:00:00Z") },
    ];
    queueDbResults(
      [workerRow],
      entries,
      [{ id: 7, title: "Patio job" }],
      [], // no approval
    );
    const res = await request(app).get("/worker-portal/time-clock/week?weekStart=2026-08-02").set(auth);
    expect(res.status).toBe(200);
    expect(res.body.approved).toBe(false);
    expect(res.body.totalMinutes).toBe(8 * 60);
    expect(res.body.regularHours).toBe(8);
    expect(res.body.overtimeHours).toBe(0);
    expect(res.body.entries[0].jobTitle).toBe("Patio job");
    expect(res.body.entries[1].flags).toContain("auto_closed");
  });

  it("GET week rejects a non-Sunday weekStart", async () => {
    queueDbResults([workerRow]);
    const res = await request(app).get("/worker-portal/time-clock/week?weekStart=2026-08-03").set(auth);
    expect(res.status).toBe(400);
  });

  it("requires a worker token", async () => {
    const res = await request(app).get("/worker-portal/time-clock");
    expect(res.status).toBe(401);
  });
});
