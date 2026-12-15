import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import express, { type Express, type Request, type Response, type NextFunction } from "express";
import request from "supertest";

vi.mock("@workspace/db", async () => {
  const actual = await vi.importActual<typeof import("@workspace/db")>("@workspace/db");
  const { mockDb } = await import("../test/dbMock");
  return { ...actual, db: mockDb };
});

import timesheetsRouter from "./timesheets";
import { queueDbResults, resetDbQueue, dbOperations } from "../test/dbMock";

const entryRow = {
  id: 5,
  companyId: 42,
  workerId: 11,
  jobId: 7,
  clockInAt: new Date("2026-08-03T11:00:00Z"),
  clockOutAt: new Date("2026-08-03T20:00:00Z"),
  breakMinutes: 30,
  breakStartedAt: null,
  status: "closed",
  flagReason: null,
};

function buildApp(user: { id: string; companyId: number; email?: string } | null = { id: "admin-1", companyId: 42, email: "boss@rcc.com" }): Express {
  const app = express();
  app.use(express.json());
  app.use((req: Request, _res: Response, next: NextFunction) => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    if (user) (req as any).user = user;
    next();
  });
  app.use(timesheetsRouter);
  return app;
}

describe("admin timesheets", () => {
  let app: Express;
  beforeEach(() => {
    resetDbQueue();
    app = buildApp();
    // Freeze "now" past the end of the 2026-08-02 week so it is approvable;
    // only Date is faked so supertest's real timers keep working.
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-08-12T15:00:00Z") });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("rejects worker tokens (admin only)", async () => {
    const workerApp = buildApp({ id: "worker:11", companyId: 42 });
    const res = await request(workerApp).get("/timesheets?weekStart=2026-08-02");
    expect(res.status).toBe(403);
  });

  it("GET /timesheets rolls up per-worker totals, flags, and approval", async () => {
    queueDbResults(
      [
        { id: 11, name: "Sam", classification: "w2", hourlyRate: "20.00", status: "active" },
        { id: 12, name: "Tim", classification: "w2", hourlyRate: "25.00", status: "active" },
        // Active 1099 contractor with no entries this week — timesheets are
        // a W2 concept, so no zero-hour placeholder row for him.
        { id: 13, name: "Carl", classification: "1099", hourlyRate: null, status: "active" },
      ],
      [
        { ...entryRow }, // Sam: 8.5h paid, breakless? has 30m break → no flag
        { ...entryRow, id: 6, workerId: 12, status: "auto_closed", flagReason: "missing_clock_out", clockOutAt: entryRow.clockInAt },
      ],
      [{ id: 1, companyId: 42, workerId: 11, weekStart: "2026-08-02", approvedAt: new Date(), approvedBy: "boss@rcc.com" }],
    );
    const res = await request(app).get("/timesheets?weekStart=2026-08-02");
    expect(res.status).toBe(200);
    const sam = res.body.workers.find((w: { workerId: number }) => w.workerId === 11);
    const tim = res.body.workers.find((w: { workerId: number }) => w.workerId === 12);
    expect(sam.totalMinutes).toBe(8.5 * 60);
    expect(sam.approved).toBe(true);
    expect(sam.flaggedCount).toBe(0);
    expect(tim.flaggedCount).toBe(1);
    expect(tim.approved).toBe(false);
    // Carl (active 1099, no entries) must not get a placeholder row.
    const carl = res.body.workers.find((w: { workerId: number }) => w.workerId === 13);
    expect(carl).toBeUndefined();
  });

  it("PUT /timesheets/entries/:id requires an audit note", async () => {
    const res = await request(app).put("/timesheets/entries/5").send({
      clockInAt: "2026-08-03T11:00:00Z",
      clockOutAt: "2026-08-03T19:00:00Z",
      breakMinutes: 30,
    });
    expect(res.status).toBe(400);
  });

  it("PUT /timesheets/entries/:id 409s while the week is approved (locking)", async () => {
    queueDbResults(
      [entryRow],
      [{ weekStart: "2026-08-02" }], // approval exists
    );
    const res = await request(app).put("/timesheets/entries/5").send({
      clockInAt: "2026-08-03T11:00:00Z",
      clockOutAt: "2026-08-03T19:00:00Z",
      breakMinutes: 30,
      editNote: "fixing clock-out",
    });
    expect(res.status).toBe(409);
    expect(dbOperations.filter((o) => o.method === "update")).toHaveLength(0);
  });

  it("PUT /timesheets/entries/:id applies the correction with audit fields", async () => {
    queueDbResults(
      [{ ...entryRow, status: "auto_closed", flagReason: "missing_clock_out" }],
      [], // no approval
      [{ ...entryRow, clockOutAt: new Date("2026-08-03T19:00:00Z") }],
    );
    const res = await request(app).put("/timesheets/entries/5").send({
      clockInAt: "2026-08-03T11:00:00Z",
      clockOutAt: "2026-08-03T19:00:00Z",
      breakMinutes: 45,
      editNote: "worker forgot to clock out",
    });
    expect(res.status).toBe(200);
    const set = dbOperations.find((o) => o.method === "update")?.setArgs?.[0] as Record<string, unknown>;
    expect(set.editNote).toBe("worker forgot to clock out");
    expect(set.editedBy).toBe("boss@rcc.com");
    expect(set.status).toBe("closed");
    expect(set.flagReason).toBeNull();
    expect(set.breakMinutes).toBe(45);
  });

  it("PUT rejects clock-out before clock-in", async () => {
    queueDbResults([entryRow]);
    const res = await request(app).put("/timesheets/entries/5").send({
      clockInAt: "2026-08-03T19:00:00Z",
      clockOutAt: "2026-08-03T11:00:00Z",
      breakMinutes: 0,
      editNote: "oops",
    });
    expect(res.status).toBe(400);
  });

  it("POST /timesheets/approve refuses an in-progress week", async () => {
    const res = await request(app).post("/timesheets/approve").send({ workerId: 11, weekStart: "2026-08-09" });
    expect(res.status).toBe(409);
    expect(res.body.error).toContain("isn't over");
  });

  it("POST /timesheets/approve refuses a long breakless shift until an admin audits it", async () => {
    // 13h shift, no break → long_shift + missing_break flags
    queueDbResults([
      { ...entryRow, breakMinutes: 0, clockOutAt: new Date("2026-08-04T00:00:00Z") },
    ]);
    const res = await request(app).post("/timesheets/approve").send({ workerId: 11, weekStart: "2026-08-02" });
    expect(res.status).toBe(409);
    expect(res.body.blockingEntryIds).toEqual([5]);
  });

  it("POST /timesheets/approve refuses a 6h+ shift with no break", async () => {
    queueDbResults([
      { ...entryRow, breakMinutes: 0 }, // 9h wall, zero break
    ]);
    const res = await request(app).post("/timesheets/approve").send({ workerId: 11, weekStart: "2026-08-02" });
    expect(res.status).toBe(409);
  });

  it("POST /timesheets/approve accepts an anomalous entry once it carries an audit edit", async () => {
    queueDbResults(
      [{ ...entryRow, breakMinutes: 0, editedAt: new Date("2026-08-10T12:00:00Z"), editNote: "confirmed no break taken", editedBy: "boss@rcc.com" }],
      [{ id: 9, companyId: 42, workerId: 11, weekStart: "2026-08-02", approvedBy: "boss@rcc.com" }],
    );
    const res = await request(app).post("/timesheets/approve").send({ workerId: 11, weekStart: "2026-08-02" });
    expect(res.status).toBe(201);
  });

  it("POST /timesheets/approve refuses while flagged/open entries remain", async () => {
    queueDbResults([[{ ...entryRow, status: "auto_closed", flagReason: "missing_clock_out" }]][0]);
    const res = await request(app).post("/timesheets/approve").send({ workerId: 11, weekStart: "2026-08-02" });
    expect(res.status).toBe(409);
    expect(res.body.blockingEntryIds).toEqual([5]);
    expect(dbOperations.filter((o) => o.method === "insert")).toHaveLength(0);
  });

  it("POST /timesheets/approve stamps the worker-week", async () => {
    queueDbResults(
      [entryRow],
      [{ id: 9, companyId: 42, workerId: 11, weekStart: "2026-08-02", approvedBy: "boss@rcc.com" }],
    );
    const res = await request(app).post("/timesheets/approve").send({ workerId: 11, weekStart: "2026-08-02" });
    expect(res.status).toBe(201);
    const values = dbOperations.find((o) => o.method === "insert")?.valuesArgs?.[0] as Record<string, unknown>;
    expect(values.approvedBy).toBe("boss@rcc.com");
  });

  it("POST /timesheets/approve 409s when already approved (conflict no-op)", async () => {
    queueDbResults([entryRow], []);
    const res = await request(app).post("/timesheets/approve").send({ workerId: 11, weekStart: "2026-08-02" });
    expect(res.status).toBe(409);
  });

  it("POST /timesheets/unapprove removes the stamp", async () => {
    queueDbResults([{ id: 9 }]);
    const res = await request(app).post("/timesheets/unapprove").send({ workerId: 11, weekStart: "2026-08-02" });
    expect(res.status).toBe(200);
  });
});
