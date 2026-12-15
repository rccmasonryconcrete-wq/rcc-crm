import { describe, it, expect, beforeEach, vi } from "vitest";
import express, { type Express, type Request, type Response, type NextFunction } from "express";
import request from "supertest";

vi.mock("@workspace/db", async () => {
  const actual = await vi.importActual<typeof import("@workspace/db")>("@workspace/db");
  const { mockDb } = await import("../test/dbMock");
  return { ...actual, db: mockDb };
});

vi.mock("../lib/payrollPdf", () => ({
  generatePayrollPdf: vi.fn(async () => Buffer.from("pdf")),
}));
vi.mock("../lib/googleDrive", () => ({
  uploadFileToPayrollFolder: vi.fn(async () => ({ driveFileId: "drive-1", webViewLink: "https://drive/1" })),
}));

import payrollRouter from "./payroll";
import { queueDbResults, resetDbQueue, dbOperations, executeCalls } from "../test/dbMock";

function buildApp(): Express {
  const app = express();
  app.use(express.json());
  app.use((req: Request, _res: Response, next: NextFunction) => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (req as any).user = { id: "admin-1", companyId: 42, email: "boss@rcc.com" };
    next();
  });
  app.use(payrollRouter);
  return app;
}

// Week of 2026-08-02 (Sunday). Five 9h breakless days = 45h → 40 reg + 5 OT.
function weekEntries(workerId: number) {
  const rows = [];
  for (let d = 3; d <= 7; d++) {
    rows.push({
      id: d,
      companyId: 42,
      workerId,
      jobId: 7,
      clockInAt: new Date(`2026-08-0${d}T11:00:00Z`),
      clockOutAt: new Date(`2026-08-0${d}T20:00:00Z`),
      breakMinutes: 0,
      breakStartedAt: null,
      status: "closed",
      flagReason: null,
    });
  }
  return rows;
}

// Five 9h breakless days (Mon–Fri) starting the day after `sundayISO`.
// 45h → 40 regular + 5 OT, matching weekEntries' shape.
function entriesForWeek(workerId: number, sundayISO: string, idBase: number) {
  const rows = [];
  for (let i = 1; i <= 5; i++) {
    const d = new Date(`${sundayISO}T00:00:00Z`);
    d.setUTCDate(d.getUTCDate() + i);
    const day = d.toISOString().slice(0, 10);
    rows.push({
      id: idBase + i,
      companyId: 42,
      workerId,
      jobId: 7,
      clockInAt: new Date(`${day}T11:00:00Z`),
      clockOutAt: new Date(`${day}T20:00:00Z`),
      breakMinutes: 0,
      breakStartedAt: null,
      status: "closed",
      flagReason: null,
    });
  }
  return rows;
}

const w2Worker = {
  id: 11,
  companyId: 42,
  name: "Sam Worker",
  email: "sam@example.com",
  classification: "w2",
  hourlyRate: "20.00",
  federalWithholdingPercent: "10.00",
  status: "active",
};

describe("payroll timesheet pre-fill", () => {
  let app: Express;
  beforeEach(() => {
    resetDbQueue();
    app = buildApp();
  });

  it("GET /payroll/timesheet-hours returns the approved regular/OT split", async () => {
    queueDbResults(
      [{ id: 1, companyId: 42, workerId: 11, weekStart: "2026-08-02" }], // approvals
      weekEntries(11), // that week's entries
    );
    const res = await request(app).get("/payroll/timesheet-hours?weekStart=2026-08-02&weeks=1");
    expect(res.status).toBe(200);
    expect(res.body.periodStart).toBe("2026-08-02");
    expect(res.body.periodEnd).toBe("2026-08-08");
    expect(res.body.workers).toHaveLength(1);
    expect(res.body.workers[0]).toMatchObject({ workerId: 11, regularHours: 40, overtimeHours: 5, totalHours: 45 });
  });

  it("GET /payroll/timesheet-hours rejects a non-Sunday weekStart", async () => {
    const res = await request(app).get("/payroll/timesheet-hours?weekStart=2026-08-03");
    expect(res.status).toBe(400);
  });

  it("POST /payroll/drafts/from-timesheets creates a draft with OT-aware gross and period link", async () => {
    queueDbResults(
      [{ id: 1, companyId: 42, workerId: 11, weekStart: "2026-08-02" }], // approvals
      weekEntries(11),
      [w2Worker], // company workers
      [], // no existing drafts
      [], // no overlapping timesheet-period runs
      [{ id: 77 }], // insert returning
    );
    const res = await request(app).post("/payroll/drafts/from-timesheets").send({ weekStart: "2026-08-02", weeks: 1, payDate: "2026-08-10" });
    expect(res.status).toBe(201);
    expect(res.body.created).toBe(1);

    const values = dbOperations.find((o) => o.method === "insert")?.valuesArgs?.[0] as Record<string, unknown>;
    // 40h * $20 + 5h * $20 * 1.5 = 800 + 150 = 950
    expect(values.gross).toBe("950");
    expect(values.hours).toBe("45");
    expect(values.status).toBe("draft");
    expect(values.timesheetPeriodStart).toBe("2026-08-02");
    expect(values.timesheetPeriodEnd).toBe("2026-08-08");
    expect(String(values.notes)).toContain("40h regular + 5h OT");
  });

  it("POST /payroll/drafts/from-timesheets 409s when nothing is approved", async () => {
    queueDbResults([]); // no approvals
    const res = await request(app).post("/payroll/drafts/from-timesheets").send({ weekStart: "2026-08-02" });
    expect(res.status).toBe(409);
  });

  it("skips workers with an existing draft or missing rate", async () => {
    const noRate = { ...w2Worker, id: 12, name: "No Rate", hourlyRate: null };
    queueDbResults(
      [
        { id: 1, companyId: 42, workerId: 11, weekStart: "2026-08-02" },
        { id: 2, companyId: 42, workerId: 12, weekStart: "2026-08-02" },
      ],
      weekEntries(11),
      weekEntries(12),
      [w2Worker, noRate],
      [{ workerId: 11 }], // worker 11 already has a draft
      [], // no overlapping timesheet-period runs
    );
    const res = await request(app).post("/payroll/drafts/from-timesheets").send({ weekStart: "2026-08-02" });
    expect(res.status).toBe(201);
    expect(res.body.created).toBe(0);
    const reasons = Object.fromEntries(res.body.skipped.map((s: { workerId: number; reason: string }) => [s.workerId, s.reason]));
    expect(reasons[11]).toBe("existing_draft");
    expect(reasons[12]).toBe("missing_rate");
  });

  it("skips a worker whose whole period is already covered by an existing run", async () => {
    queueDbResults(
      [{ id: 1, companyId: 42, workerId: 11, weekStart: "2026-08-02" }], // approvals
      weekEntries(11),
      [w2Worker],
      [], // no existing drafts
      // A published run already covers 2026-08-02..2026-08-08.
      [{ workerId: 11, timesheetPeriodStart: "2026-08-02", timesheetPeriodEnd: "2026-08-08" }],
    );
    const res = await request(app).post("/payroll/drafts/from-timesheets").send({ weekStart: "2026-08-02" });
    expect(res.status).toBe(201);
    expect(res.body.created).toBe(0);
    expect(res.body.skipped).toEqual([{ workerId: 11, name: "Sam Worker", reason: "already_paid" }]);
    expect(res.body.skippedWeeks).toEqual([{ workerId: 11, name: "Sam Worker", weekStart: "2026-08-02" }]);
    expect(dbOperations.find((o) => o.method === "insert")).toBeUndefined();
  });

  it("pays only the uncovered week when a 2-week run overlaps an earlier 1-week run", async () => {
    // Week 2 (2026-08-09): Mon–Fri Aug 10–14, 9h breakless days = 45h.
    const week2Entries = [];
    for (let d = 10; d <= 14; d++) {
      week2Entries.push({
        id: 100 + d,
        companyId: 42,
        workerId: 11,
        jobId: 7,
        clockInAt: new Date(`2026-08-${d}T11:00:00Z`),
        clockOutAt: new Date(`2026-08-${d}T20:00:00Z`),
        breakMinutes: 0,
        breakStartedAt: null,
        status: "closed",
        flagReason: null,
      });
    }
    queueDbResults(
      [
        { id: 1, companyId: 42, workerId: 11, weekStart: "2026-08-02" },
        { id: 2, companyId: 42, workerId: 11, weekStart: "2026-08-09" },
      ], // approvals
      weekEntries(11), // week 1 entries
      week2Entries, // week 2 entries
      [w2Worker],
      [], // no existing drafts
      // Earlier 1-week run already paid 2026-08-02..2026-08-08.
      [{ workerId: 11, timesheetPeriodStart: "2026-08-02", timesheetPeriodEnd: "2026-08-08" }],
      [{ id: 88 }], // insert returning
    );
    const res = await request(app).post("/payroll/drafts/from-timesheets").send({ weekStart: "2026-08-02", weeks: 2 });
    expect(res.status).toBe(201);
    expect(res.body.created).toBe(1);
    expect(res.body.skippedWeeks).toEqual([{ workerId: 11, name: "Sam Worker", weekStart: "2026-08-02" }]);

    const values = dbOperations.find((o) => o.method === "insert")?.valuesArgs?.[0] as Record<string, unknown>;
    // Only week 2 is paid: 40h * $20 + 5h * $20 * 1.5 = 950 (not 1900).
    expect(values.gross).toBe("950");
    expect(values.hours).toBe("45");
    expect(values.timesheetPeriodStart).toBe("2026-08-09");
    expect(values.timesheetPeriodEnd).toBe("2026-08-15");
  });

  it("a DRAFT covering week one pays only the uncovered week two", async () => {
    const week2Entries = [];
    for (let d = 10; d <= 14; d++) {
      week2Entries.push({
        id: 200 + d,
        companyId: 42,
        workerId: 11,
        jobId: 7,
        clockInAt: new Date(`2026-08-${d}T11:00:00Z`),
        clockOutAt: new Date(`2026-08-${d}T20:00:00Z`),
        breakMinutes: 0,
        breakStartedAt: null,
        status: "closed",
        flagReason: null,
      });
    }
    queueDbResults(
      [
        { id: 1, companyId: 42, workerId: 11, weekStart: "2026-08-02" },
        { id: 2, companyId: 42, workerId: 11, weekStart: "2026-08-09" },
      ],
      weekEntries(11),
      week2Entries,
      [w2Worker],
      [], // no legacy (period-less) drafts
      // An existing DRAFT already covers week one.
      [{ workerId: 11, timesheetPeriodStart: "2026-08-02", timesheetPeriodEnd: "2026-08-08" }],
      [{ id: 89 }], // insert returning
    );
    const res = await request(app).post("/payroll/drafts/from-timesheets").send({ weekStart: "2026-08-02", weeks: 2 });
    expect(res.status).toBe(201);
    expect(res.body.created).toBe(1);
    expect(res.body.skippedWeeks).toEqual([{ workerId: 11, name: "Sam Worker", weekStart: "2026-08-02" }]);
    const values = dbOperations.find((o) => o.method === "insert")?.valuesArgs?.[0] as Record<string, unknown>;
    expect(values.timesheetPeriodStart).toBe("2026-08-09");
    expect(values.timesheetPeriodEnd).toBe("2026-08-15");
  });

  it("a draft with a timesheet period for a DIFFERENT (disjoint) week doesn't block payment", async () => {
    queueDbResults(
      [{ id: 1, companyId: 42, workerId: 11, weekStart: "2026-08-02" }],
      weekEntries(11),
      [w2Worker],
      [], // no legacy (period-less) drafts — the disjoint-period draft isn't in this set
      [], // and the overlap query (bounded to this period) returns nothing
      [{ id: 90 }], // insert returning
    );
    const res = await request(app).post("/payroll/drafts/from-timesheets").send({ weekStart: "2026-08-02" });
    expect(res.status).toBe(201);
    expect(res.body.created).toBe(1);
    expect(res.body.skippedWeeks).toEqual([]);
    const values = dbOperations.find((o) => o.method === "insert")?.valuesArgs?.[0] as Record<string, unknown>;
    expect(values.gross).toBe("950");
    expect(values.timesheetPeriodStart).toBe("2026-08-02");
    expect(values.timesheetPeriodEnd).toBe("2026-08-08");
  });

  it("sparse approvals (weeks 1 and 3 only) create two separate drafts, never spanning the gap", async () => {
    queueDbResults(
      [
        { id: 1, companyId: 42, workerId: 11, weekStart: "2026-08-02" },
        { id: 2, companyId: 42, workerId: 11, weekStart: "2026-08-16" },
      ], // approvals — week 2 (08-09) NOT approved
      entriesForWeek(11, "2026-08-02", 300),
      entriesForWeek(11, "2026-08-16", 400),
      [w2Worker],
      [], // no legacy drafts
      [], // no overlapping runs
      [{ id: 91 }], // insert returning (week 1 run)
      [{ id: 92 }], // insert returning (week 3 run)
    );
    const res = await request(app).post("/payroll/drafts/from-timesheets").send({ weekStart: "2026-08-02", weeks: 3 });
    expect(res.status).toBe(201);
    expect(res.body.created).toBe(2);
    const inserts = dbOperations.filter((o) => o.method === "insert").map((o) => o.valuesArgs?.[0] as Record<string, unknown>);
    expect(inserts).toHaveLength(2);
    // Neither run's period may cover the unpaid gap week 2026-08-09.
    expect(inserts[0].timesheetPeriodStart).toBe("2026-08-02");
    expect(inserts[0].timesheetPeriodEnd).toBe("2026-08-08");
    expect(inserts[1].timesheetPeriodStart).toBe("2026-08-16");
    expect(inserts[1].timesheetPeriodEnd).toBe("2026-08-22");
  });

  it("a covered MIDDLE week splits the remaining weeks into two runs", async () => {
    queueDbResults(
      [
        { id: 1, companyId: 42, workerId: 11, weekStart: "2026-08-02" },
        { id: 2, companyId: 42, workerId: 11, weekStart: "2026-08-09" },
        { id: 3, companyId: 42, workerId: 11, weekStart: "2026-08-16" },
      ],
      entriesForWeek(11, "2026-08-02", 300),
      entriesForWeek(11, "2026-08-09", 400),
      entriesForWeek(11, "2026-08-16", 500),
      [w2Worker],
      [], // no legacy drafts
      // Week 2 already paid.
      [{ workerId: 11, timesheetPeriodStart: "2026-08-09", timesheetPeriodEnd: "2026-08-15" }],
      [{ id: 93 }],
      [{ id: 94 }],
    );
    const res = await request(app).post("/payroll/drafts/from-timesheets").send({ weekStart: "2026-08-02", weeks: 3 });
    expect(res.status).toBe(201);
    expect(res.body.created).toBe(2);
    expect(res.body.skippedWeeks).toEqual([{ workerId: 11, name: "Sam Worker", weekStart: "2026-08-09" }]);
    const inserts = dbOperations.filter((o) => o.method === "insert").map((o) => o.valuesArgs?.[0] as Record<string, unknown>);
    expect(inserts[0].timesheetPeriodStart).toBe("2026-08-02");
    expect(inserts[0].timesheetPeriodEnd).toBe("2026-08-08");
    expect(inserts[1].timesheetPeriodStart).toBe("2026-08-16");
    expect(inserts[1].timesheetPeriodEnd).toBe("2026-08-22");
  });

  it("serializes draft creation behind a per-company advisory lock inside a transaction", async () => {
    queueDbResults(
      [{ id: 1, companyId: 42, workerId: 11, weekStart: "2026-08-02" }],
      weekEntries(11),
      [w2Worker],
      [],
      [],
      [{ id: 95 }],
    );
    const res = await request(app).post("/payroll/drafts/from-timesheets").send({ weekStart: "2026-08-02" });
    expect(res.status).toBe(201);
    const sqls = executeCalls.map((c) => JSON.stringify(c));
    expect(sqls.some((s) => s.includes("pg_advisory_xact_lock"))).toBe(true);
    // The overlap read and the insert must run inside the same transaction
    // as the lock so a concurrent request can't interleave between them.
    const txOps = dbOperations.filter((o) => o.scope === "tx").map((o) => o.method);
    expect(txOps).toContain("select");
    expect(txOps).toContain("insert");
  });
});
