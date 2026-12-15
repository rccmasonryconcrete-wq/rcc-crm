import { describe, it, expect, beforeEach, vi } from "vitest";
import express, { type Express, type Request, type Response, type NextFunction } from "express";
import request from "supertest";

vi.mock("@workspace/db", async () => {
  const actual = await vi.importActual<typeof import("@workspace/db")>("@workspace/db");
  const { mockDb } = await import("../test/dbMock");
  return { ...actual, db: mockDb };
});

import certifiedPayrollRouter from "./certified-payroll";
import { queueDbResults, queueDbError, resetDbQueue, dbOperations, executeCalls } from "../test/dbMock";

function buildApp(user: Record<string, unknown> = { id: "admin-1", companyId: 42, email: "boss@rcc.com" }): Express {
  const app = express();
  app.use(express.json());
  app.use((req: Request, _res: Response, next: NextFunction) => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (req as any).user = user;
    next();
  });
  app.use(certifiedPayrollRouter);
  return app;
}

const certifiedJob = {
  id: 7,
  companyId: 42,
  title: "Village Hall",
  clientId: 1,
  address: "123 Main St",
  city: "Lakemoor",
  state: "IL",
  certifiedPayrollEnabled: true,
  cpProjectName: "Village Hall Renovation",
  cpContractNumber: "DOT-2026-114",
  cpAwardingAgency: "Village of Lakemoor",
};

// Week of 2026-08-02: Mon–Fri 9h breakless shifts on job 7 = 45h.
function weekEntries(workerId = 11, jobId = 7) {
  const rows = [];
  for (let d = 3; d <= 7; d++) {
    rows.push({
      id: d,
      companyId: 42,
      workerId,
      jobId,
      clockInAt: new Date(`2026-08-0${d}T11:00:00Z`),
      clockOutAt: new Date(`2026-08-0${d}T20:00:00Z`),
      breakMinutes: 0,
      breakStartedAt: null,
      status: "closed",
      flagReason: null,
      workClassification: null,
    });
  }
  return rows;
}

const workerRow = { id: 11, name: "Sam Mason", hourlyRate: "30.00", defaultWorkClassification: "Bricklayer", ssnLastFour: "1234" };
const classificationRow = { id: 1, companyId: 42, jobId: 7, name: "Bricklayer", baseWage: "28.00", fringeRate: "9.50" };
const publishedRun = {
  id: 91, companyId: 42, workerId: 11, status: "published", classification: "w2",
  gross: "1425.00", federalAmount: "142.50", stateAmount: "70.54",
  socialSecurityAmount: "88.35", medicareAmount: "20.66", net: "1102.95",
  timesheetPeriodStart: "2026-08-02", timesheetPeriodEnd: "2026-08-08",
  createdAt: new Date("2026-08-10T12:00:00Z"),
};

const companyFringeRow = {
  name: "RCC Masonry & Concrete",
  address: "123 Main St, Lakemoor, IL 60051",
  cpFringePaidToFunds: false,
  cpFringePaidInCash: true,
  cpFringeExceptions: "",
  cpFringeRemarks: "",
};

// Queue order for POST /jobs/:jobId/certified-payroll/reports:
// job → entries → workers → classifications → approvals → runs →
// company (header snapshot) → existing-report lookup →
// (max payroll number → insert, inside a tx) | update.
function queueGenerate(opts: { existing?: { id: number; payrollNumber: number }; maxNumber?: number; savedRow: unknown }) {
  queueDbResults(
    [certifiedJob],
    weekEntries(),
    [workerRow],
    [classificationRow],
    [{ workerId: 11 }], // approvals
    [publishedRun],
    [companyFringeRow],
    opts.existing ? [opts.existing] : [],
    ...(opts.existing ? [[opts.savedRow]] : [[{ max: opts.maxNumber ?? 0 }], [opts.savedRow]]),
  );
}

describe("certified payroll report generation", () => {
  let app: Express;
  beforeEach(() => {
    resetDbQueue();
    app = buildApp();
  });

  it("creates the first report with payroll number 1 and the assembled WH-347 data", async () => {
    const saved = { id: 501, payrollNumber: 1, weekStart: "2026-08-02", weekEnding: "2026-08-08" };
    queueGenerate({ maxNumber: 0, savedRow: saved });
    const res = await request(app).post("/jobs/7/certified-payroll/reports").send({ weekStart: "2026-08-02" });
    expect(res.status).toBe(201);
    expect(res.body.report.payrollNumber).toBe(1);
    expect(res.body.warnings).toEqual([]);
    const insert = dbOperations.find((op) => op.method === "insert");
    expect(insert?.valuesArgs?.[0]).toMatchObject({ companyId: 42, jobId: 7, payrollNumber: 1, weekStart: "2026-08-02" });
    const data = (insert?.valuesArgs?.[0] as { data: { rows: unknown[]; totalGrossThisProject: number } }).data;
    expect(data.totalGrossThisProject).toBe(1425);
    expect(data.rows).toHaveLength(1);
    expect(data.rows[0]).toMatchObject({
      workerIdLast4: "1234",
      classification: "Bricklayer",
      straightHours: 40,
      overtimeHours: 5,
      grossThisProject: 1425,
      grossAllProjects: 1425,
      netWages: 1102.95,
    });
    // The full PDF header (project/contractor/fringe) is snapshotted so
    // later settings edits can't change an already-generated report.
    expect((insert?.valuesArgs?.[0] as { data: { header: unknown } }).data.header).toMatchObject({
      contractorName: "RCC Masonry & Concrete",
      contractorAddress: "123 Main St, Lakemoor, IL 60051",
      projectName: "Village Hall Renovation",
      fringe: { paidInCash: true, paidToFunds: false },
    });
    // Numbering runs inside a transaction serialized by a per-job
    // transaction-scoped advisory lock (MAX+1 and INSERT on one session).
    const sqls = executeCalls.map((c) => JSON.stringify(c));
    expect(sqls.some((s) => s.includes("pg_advisory_xact_lock"))).toBe(true);
  });

  it("assigns the next sequential number per project", async () => {
    const saved = { id: 502, payrollNumber: 4, weekStart: "2026-08-02", weekEnding: "2026-08-08" };
    queueGenerate({ maxNumber: 3, savedRow: saved });
    const res = await request(app).post("/jobs/7/certified-payroll/reports").send({ weekStart: "2026-08-02" });
    expect(res.status).toBe(201);
    const insert = dbOperations.find((op) => op.method === "insert");
    expect(insert?.valuesArgs?.[0]).toMatchObject({ payrollNumber: 4 });
  });

  it("answers a numbering/week collision (unique violation) with a deterministic 409", async () => {
    queueDbResults(
      [certifiedJob],
      weekEntries(),
      [workerRow],
      [classificationRow],
      [{ workerId: 11 }],
      [publishedRun],
      [companyFringeRow],
      [], // no existing report
      [{ max: 0 }],
    );
    const dup = Object.assign(new Error("duplicate key value violates unique constraint"), { code: "23505" });
    queueDbError(dup);
    const res = await request(app).post("/jobs/7/certified-payroll/reports").send({ weekStart: "2026-08-02" });
    expect(res.status).toBe(409);
    expect(res.body.error).toMatch(/just generated/);
  });

  it("regenerating an existing week replaces the snapshot and keeps its number", async () => {
    const saved = { id: 501, payrollNumber: 2, weekStart: "2026-08-02", weekEnding: "2026-08-08" };
    queueGenerate({ existing: { id: 501, payrollNumber: 2 }, savedRow: saved });
    const res = await request(app).post("/jobs/7/certified-payroll/reports").send({ weekStart: "2026-08-02" });
    expect(res.status).toBe(200);
    expect(res.body.report.payrollNumber).toBe(2);
    expect(dbOperations.some((op) => op.method === "insert")).toBe(false);
    const update = dbOperations.find((op) => op.method === "update");
    expect(update?.setArgs?.[0]).toHaveProperty("data");
  });

  it("refuses when the job is not flagged for certified payroll", async () => {
    queueDbResults([{ ...certifiedJob, certifiedPayrollEnabled: false }]);
    const res = await request(app).post("/jobs/7/certified-payroll/reports").send({ weekStart: "2026-08-02" });
    expect(res.status).toBe(400);
  });

  it("409s when no time was recorded on the project that week", async () => {
    queueDbResults([certifiedJob], weekEntries(11, 999)); // all entries on another job
    const res = await request(app).post("/jobs/7/certified-payroll/reports").send({ weekStart: "2026-08-02" });
    expect(res.status).toBe(409);
  });

  it("refuses to generate over blocking warnings without an explicit acknowledgment", async () => {
    queueDbResults(
      [certifiedJob],
      weekEntries(),
      [{ ...workerRow, hourlyRate: "20.00", defaultWorkClassification: null, ssnLastFour: null }],
      [classificationRow],
      [], // no approvals -> week_not_approved
      [], // no published runs
      [companyFringeRow],
    );
    const res = await request(app).post("/jobs/7/certified-payroll/reports").send({ weekStart: "2026-08-02" });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe("warnings_ack_required");
    const blocking = (res.body.blockingWarnings as { code: string }[]).map((w) => w.code).sort();
    expect(blocking).toEqual(["missing_classification", "week_not_approved"]);
    // Nothing was written.
    expect(dbOperations.some((op) => op.method === "insert" || op.method === "update")).toBe(false);
  });

  it("generates over blocking warnings when acknowledged and stamps who/when on the stored report", async () => {
    const saved = { id: 503, payrollNumber: 1, weekStart: "2026-08-02", weekEnding: "2026-08-08" };
    queueDbResults(
      [certifiedJob],
      weekEntries(),
      [{ ...workerRow, hourlyRate: "20.00", defaultWorkClassification: null, ssnLastFour: null }],
      [classificationRow],
      [], // no approvals
      [], // no published runs
      [companyFringeRow],
      [], // no existing report
      [{ max: 0 }],
      [saved],
    );
    const res = await request(app)
      .post("/jobs/7/certified-payroll/reports")
      .send({ weekStart: "2026-08-02", acknowledgeWarnings: true });
    expect(res.status).toBe(201);
    const codes = (res.body.warnings as { code: string }[]).map((w) => w.code).sort();
    expect(codes).toEqual(["missing_classification", "missing_worker_id", "no_published_payroll_run", "week_not_approved"]);
    const insert = dbOperations.find((op) => op.method === "insert");
    const values = insert?.valuesArgs?.[0] as { warningsAcknowledgedAt: unknown; warningsAcknowledgedBy: unknown };
    expect(values.warningsAcknowledgedAt).toBeInstanceOf(Date);
    expect(values.warningsAcknowledgedBy).toBe("boss@rcc.com");
  });

  it("non-blocking warnings (e.g. missing SSN) do not require an acknowledgment", async () => {
    const saved = { id: 504, payrollNumber: 1, weekStart: "2026-08-02", weekEnding: "2026-08-08" };
    queueDbResults(
      [certifiedJob],
      weekEntries(),
      [{ ...workerRow, ssnLastFour: null }], // classification set, week approved below
      [classificationRow],
      [{ workerId: 11 }], // approved
      [publishedRun],
      [companyFringeRow],
      [], // no existing report
      [{ max: 0 }],
      [saved],
    );
    const res = await request(app).post("/jobs/7/certified-payroll/reports").send({ weekStart: "2026-08-02" });
    expect(res.status).toBe(201);
    const insert = dbOperations.find((op) => op.method === "insert");
    const values = insert?.valuesArgs?.[0] as { warningsAcknowledgedAt: unknown; warningsAcknowledgedBy: unknown };
    expect(values.warningsAcknowledgedAt).toBeNull();
    expect(values.warningsAcknowledgedBy).toBeNull();
  });

  it("a clean regeneration clears a previous acknowledgment stamp", async () => {
    const saved = { id: 501, payrollNumber: 2, weekStart: "2026-08-02", weekEnding: "2026-08-08" };
    queueGenerate({ existing: { id: 501, payrollNumber: 2 }, savedRow: saved });
    const res = await request(app).post("/jobs/7/certified-payroll/reports").send({ weekStart: "2026-08-02" });
    expect(res.status).toBe(200);
    const update = dbOperations.find((op) => op.method === "update");
    expect(update?.setArgs?.[0]).toMatchObject({ warningsAcknowledgedAt: null, warningsAcknowledgedBy: null });
  });

  it("rejects a non-Sunday weekStart", async () => {
    const res = await request(app).post("/jobs/7/certified-payroll/reports").send({ weekStart: "2026-08-03" });
    expect(res.status).toBe(400);
  });

  it("renders the PDF from the stored header snapshot, ignoring later settings changes", async () => {
    const storedReport = {
      id: 501,
      companyId: 42,
      jobId: 7,
      payrollNumber: 3,
      weekStart: "2026-08-02",
      weekEnding: "2026-08-08",
      warnings: [],
      data: {
        weekStart: "2026-08-02",
        weekEnding: "2026-08-08",
        totalGrossThisProject: 1425,
        rows: [{
          workerId: 11, workerName: "Sam Mason", workerIdLast4: "1234", classification: "Bricklayer",
          dailyStraight: [0, 8, 8, 8, 8, 8, 0], dailyOvertime: [0, 1, 1, 1, 1, 1, 0],
          straightHours: 40, overtimeHours: 5, totalHours: 45,
          straightRate: 30, overtimeRate: 45, prevailingBaseWage: 28, prevailingFringeRate: 9.5,
          grossThisProject: 1425, grossAllProjects: 1425,
          deductions: { federal: 142.5, state: 70.54, socialSecurity: 88.35, medicare: 20.66, other: 0, total: 322.05 },
          netWages: 1102.95,
        }],
        header: {
          contractorName: "Snapshot Contractor LLC",
          contractorAddress: "",
          projectName: "Snapshot Project Name",
          contractNumber: "SNAP-1",
          awardingAgency: "Snapshot Agency",
          projectLocation: "Lakemoor, IL",
          fringe: { paidToFunds: true, paidInCash: false, exceptions: "None", remarks: "" },
        },
      },
    };
    // Only the report row is queued: with a header snapshot the route must
    // NOT read the current job/company settings at all.
    queueDbResults([storedReport]);
    const res = await request(app).get("/certified-payroll/reports/501/pdf");
    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toContain("application/pdf");
    // No further selects beyond the single report fetch (settings edits
    // after generation can't leak into the rendered PDF).
    expect(dbOperations.filter((op) => op.method === "select")).toHaveLength(1);
  }, 30000);
});

describe("certified payroll authorization", () => {
  beforeEach(() => resetDbQueue());

  it("403s PM/foreman worker-token identities (isWorkerToken claim) on the SSN/classification mutation", async () => {
    const app = buildApp({ id: "worker:5", companyId: 42, isWorkerToken: true });
    const res = await request(app)
      .put("/certified-payroll/workers/11/classification")
      .send({ defaultWorkClassification: "Bricklayer", ssnLastFour: "9999" });
    expect(res.status).toBe(403);
    // requireAdmin fires before any DB access.
    expect(dbOperations).toHaveLength(0);
  });

  it("403s worker-token identities on report generation", async () => {
    const app = buildApp({ id: "worker:5", companyId: 42, isWorkerToken: true });
    const res = await request(app).post("/jobs/7/certified-payroll/reports").send({ weekStart: "2026-08-02" });
    expect(res.status).toBe(403);
  });
});

describe("certified payroll settings", () => {
  let app: Express;
  beforeEach(() => {
    resetDbQueue();
    app = buildApp();
  });

  it("rejects duplicate classification names", async () => {
    queueDbResults([certifiedJob]);
    const res = await request(app)
      .put("/jobs/7/certified-payroll/classifications")
      .send({ classifications: [
        { name: "Bricklayer", baseWage: 28, fringeRate: 9.5 },
        { name: "bricklayer", baseWage: 30, fringeRate: 1 },
      ] });
    expect(res.status).toBe(400);
  });

  it("updates the job's certified payroll settings", async () => {
    queueDbResults([certifiedJob], [{ ...certifiedJob, cpProjectName: "New Name" }]);
    const res = await request(app)
      .put("/jobs/7/certified-payroll/settings")
      .send({ certifiedPayrollEnabled: true, cpProjectName: "New Name", cpContractNumber: "C-1", cpAwardingAgency: "IDOT" });
    expect(res.status).toBe(200);
    expect(res.body.settings.cpProjectName).toBe("New Name");
  });
});
