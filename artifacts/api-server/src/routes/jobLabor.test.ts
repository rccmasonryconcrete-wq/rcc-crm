import { describe, it, expect, beforeEach, vi } from "vitest";
import express, { type Express, type Request, type Response, type NextFunction } from "express";
import request from "supertest";

vi.mock("@workspace/db", async () => {
  const actual = await vi.importActual<typeof import("@workspace/db")>("@workspace/db");
  const { mockDb } = await import("../test/dbMock");
  return { ...actual, db: mockDb };
});

// expenses.ts (which hosts GET /jobs/:jobId/labor) transitively imports the
// Drive client; stub it out like expenses.test.ts does.
vi.mock("../lib/googleDrive", () => ({
  uploadFileToJobFolder: vi.fn(async () => ({ driveFileId: "drive-id", webViewLink: "" })),
  deleteFileFromDrive: vi.fn(async () => undefined),
  uploadFileToDrive: vi.fn(async () => ({ driveFileId: "drive-general-id", webViewLink: "" })),
  getRccRootFolderId: vi.fn(async () => "root-folder-id"),
}));

import expensesRouter from "./expenses";
import bookkeepingRouter from "./bookkeeping";
import { queueDbResults, resetDbQueue } from "../test/dbMock";

function buildApp(router: express.Router, userId = "admin-1"): Express {
  const app = express();
  app.use(express.json());
  app.use((req: Request, _res: Response, next: NextFunction) => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (req as any).user = { companyId: 42, id: userId };
    next();
  });
  app.use(router);
  return app;
}

// A closed, unflagged time entry helper. Hours are wall-clock (no breaks).
function entry(opts: { workerId: number; jobId: number; startIso: string; hours: number }) {
  const clockInAt = new Date(opts.startIso);
  return {
    id: Math.floor(Math.random() * 100000),
    companyId: 42,
    workerId: opts.workerId,
    jobId: opts.jobId,
    clockInAt,
    clockOutAt: new Date(clockInAt.getTime() + opts.hours * 3600_000),
    breakMinutes: 0,
    breakStartedAt: null,
    status: "closed",
    flagReason: null,
    editedAt: null,
  };
}

describe("GET /jobs/:jobId/labor (clocked-hours job costing)", () => {
  let app: Express;

  beforeEach(() => {
    resetDbQueue();
    app = buildApp(expensesRouter);
  });

  it("404s when the job is not in the caller's company", async () => {
    queueDbResults([]); // job lookup → no row
    const res = await request(app).get("/jobs/7/labor");
    expect(res.status).toBe(404);
  });

  it("returns an empty summary when nobody clocked time on the job", async () => {
    queueDbResults(
      [{ id: 7 }], // job exists
      [],          // time entries for job → none
    );
    const res = await request(app).get("/jobs/7/labor");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      totalMinutes: 0,
      totalHours: 0,
      totalCost: null,
      costIncomplete: false,
      workers: [],
    });
  });

  it("prices hours per worker, prorates the weekly OT premium, and leaves rate-less 1099 workers cost-null", async () => {
    // Worker 1 (W2, $20/hr): 45h in one Eastern week (Sun 2026-01-04),
    // 30h of it on job 7 → base 30h*$20 = $600, plus 2/3 of the week's
    // 5 OT hours' premium (5h * $20 * 0.5 * 30/45) = $33.33 → $633.33.
    // Worker 2 (1099, no rate): 10h on job 7 → hours shown, cost null.
    const w1e1 = entry({ workerId: 1, jobId: 7, startIso: "2026-01-05T13:00:00Z", hours: 15 });
    const w1e2 = entry({ workerId: 1, jobId: 7, startIso: "2026-01-06T13:00:00Z", hours: 15 });
    const w1eOther = entry({ workerId: 1, jobId: 9, startIso: "2026-01-07T13:00:00Z", hours: 15 });
    const w2e1 = entry({ workerId: 2, jobId: 7, startIso: "2026-01-05T13:00:00Z", hours: 10 });

    queueDbResults(
      [{ id: 7 }],                    // job exists
      [w1e1, w1e2, w2e1],             // entries on job 7
      [w1e1, w1e2, w1eOther, w2e1],   // ALL entries for those workers (OT context)
      [                               // workers lookup
        { id: 1, name: "Alice", classification: "w2", hourlyRate: "20.00" },
        { id: 2, name: "Bob", classification: "1099", hourlyRate: null },
      ],
    );

    const res = await request(app).get("/jobs/7/labor");
    expect(res.status).toBe(200);
    expect(res.body.totalMinutes).toBe(40 * 60);
    expect(res.body.totalHours).toBe(40);
    expect(res.body.costIncomplete).toBe(true);
    expect(res.body.totalCost).toBeCloseTo(633.33, 2);

    const [alice, bob] = res.body.workers;
    expect(alice).toMatchObject({ workerId: 1, workerName: "Alice", totalHours: 30 });
    expect(alice.cost).toBeCloseTo(633.33, 2);
    // 5 OT hours in the week, 2/3 attributable to job 7.
    expect(alice.overtimeHours).toBeCloseTo(3.33, 2);
    expect(bob).toMatchObject({
      workerId: 2,
      workerName: "Bob",
      classification: "1099",
      totalHours: 10,
      cost: null,
    });
  });

  it("does not apply OT premium when the week stays under 40 hours", async () => {
    const e1 = entry({ workerId: 1, jobId: 7, startIso: "2026-01-05T13:00:00Z", hours: 8 });
    queueDbResults(
      [{ id: 7 }],
      [e1],
      [e1],
      [{ id: 1, name: "Alice", classification: "w2", hourlyRate: "25.00" }],
    );
    const res = await request(app).get("/jobs/7/labor");
    expect(res.status).toBe(200);
    expect(res.body.totalCost).toBe(200); // 8h * $25, no OT
    expect(res.body.workers[0].overtimeHours).toBe(0);
    expect(res.body.costIncomplete).toBe(false);
  });
});

describe("GET /bookkeeping timesheetLabor block", () => {
  beforeEach(() => resetDbQueue());

  it("reports clocked labor separately without touching category totals", async () => {
    const app = buildApp(bookkeepingRouter);
    const e1 = entry({ workerId: 1, jobId: 7, startIso: "2026-01-05T13:00:00Z", hours: 10 });
    queueDbResults(
      [], // job_expenses
      [], // payroll_runs
      [e1], // time entries (company-wide → doubles as OT context)
      [{ id: 1, name: "Alice", classification: "w2", hourlyRate: "20.00" }],
    );
    const res = await request(app).get("/bookkeeping");
    expect(res.status).toBe(200);
    expect(res.body.totals).toEqual({}); // clocked labor NOT merged into totals
    expect(res.body.timesheetLabor).toMatchObject({
      totalMinutes: 600,
      totalHours: 10,
      totalCost: 200,
      costIncomplete: false,
      workerCount: 1,
    });
  });

  it("skips the clocked-labor computation when a non-labor category filter is set", async () => {
    const app = buildApp(bookkeepingRouter);
    queueDbResults([]); // job_expenses only — payroll & timesheet queries must not run
    const res = await request(app).get("/bookkeeping?category=materials");
    expect(res.status).toBe(200);
    expect(res.body.timesheetLabor).toBeNull();
  });
});
