import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import express, { type Express, type Request, type Response, type NextFunction } from "express";
import request from "supertest";

vi.mock("@workspace/db", async () => {
  const actual = await vi.importActual<typeof import("@workspace/db")>("@workspace/db");
  const { mockDb } = await import("../test/dbMock");
  return { ...actual, db: mockDb };
});

// The jobs router pulls in Google Drive + Outlook side-effects at import
// time via the job-completion email path. None of that runs for
// /jobs/advance-in-progress, but stub the modules so importing the router
// never touches real external clients.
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

import { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import jobsRouter from "./jobs";
import { jobsTable } from "@workspace/db";
import { queueDbResults, resetDbQueue, dbOperations } from "../test/dbMock";

const pgDialect = new PgDialect();
const COMPANY_ID = 42;

// Render the captured `where(...)` argument from the update op into a
// concrete SQL string + bound parameters so tests can assert the route
// translated the validated `today` into the date comparison and excluded
// the terminal statuses.
function renderUpdateWhere(): { sql: string; params: unknown[] } {
  const op = dbOperations.find((o) => o.method === "update");
  const where = op?.whereArgs?.[0];
  if (!(where instanceof SQL)) {
    throw new Error("No SQL where() captured for update op");
  }
  const q = pgDialect.sqlToQuery(where);
  return { sql: q.sql, params: q.params as unknown[] };
}

function buildApp(user: { companyId: number | null } | null = { companyId: COMPANY_ID }): Express {
  const app = express();
  app.use(express.json());
  // Capture res.locals.skipAudit so the test can assert the system
  // transition stays out of the admin-visible audit log.
  const localsSpy: { skipAudit?: boolean } = {};
  app.use((req: Request, res: Response, next: NextFunction) => {
    if (user) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (req as any).user = user;
    }
    const origJson = res.json.bind(res);
    res.json = (body: unknown) => {
      localsSpy.skipAudit = (res.locals as { skipAudit?: boolean }).skipAudit;
      return origJson(body);
    };
    next();
  });
  app.use(jobsRouter);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (app as any).localsSpy = localsSpy;
  return app;
}

describe("POST /jobs/advance-in-progress", () => {
  let app: Express;

  beforeEach(() => {
    resetDbQueue();
    app = buildApp();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("401s when there is no company context", async () => {
    const noAuthApp = buildApp(null);
    const res = await request(noAuthApp).post("/jobs/advance-in-progress").send({});
    expect(res.status).toBe(401);
  });

  it("reports the number of rows the UPDATE flipped to in_progress", async () => {
    // The route runs a single UPDATE ... RETURNING; queue the rows it
    // returns (two qualifying jobs were advanced).
    queueDbResults([{ id: 1 }, { id: 2 }]);

    const res = await request(app)
      .post("/jobs/advance-in-progress")
      .send({ today: "2026-06-22" });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ updated: 2 });

    const updateOp = dbOperations.find((o) => o.method === "update");
    expect(updateOp?.table).toBe(jobsTable);
    // Sets the status label to in_progress (with an updatedAt bump).
    expect(updateOp?.setArgs?.[0]).toMatchObject({ status: "in_progress" });
    expect((updateOp?.setArgs?.[0] as { updatedAt?: unknown })?.updatedAt).toBeInstanceOf(Date);
  });

  it("only targets qualifying rows: scopes to the company, requires a non-empty start date <= today, and excludes terminal/already-advanced statuses", async () => {
    queueDbResults([]);

    await request(app)
      .post("/jobs/advance-in-progress")
      .send({ today: "2026-06-22" });

    const { sql, params } = renderUpdateWhere();
    // Tenant scope + the validated `today` are bound as parameters.
    expect(params).toContain(COMPANY_ID);
    expect(params).toContain("2026-06-22");
    // Date gate: start_date present, non-empty, and on/before today.
    expect(sql).toMatch(/"start_date" is not null/i);
    expect(sql).toContain("<> ''");
    expect(sql).toContain("<=");
    // Never re-touches jobs that are already in_progress or terminal.
    expect(sql).toContain("NOT IN ('in_progress', 'completed', 'cancelled')");
    // Skips soft-archived (paid) jobs.
    expect(sql).toMatch(/"archived_at" is null/i);
  });

  it("respects the validated `today` body param", async () => {
    queueDbResults([]);
    await request(app)
      .post("/jobs/advance-in-progress")
      .send({ today: "2026-01-15" });

    const { params } = renderUpdateWhere();
    expect(params).toContain("2026-01-15");
  });

  it("falls back to the server's date when `today` is missing", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-03-10T08:30:00Z"));
    queueDbResults([]);

    await request(app).post("/jobs/advance-in-progress").send({});

    const { params } = renderUpdateWhere();
    expect(params).toContain("2026-03-10");
  });

  it("falls back to the server's date when `today` is malformed", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-03-10T08:30:00Z"));
    queueDbResults([]);

    await request(app)
      .post("/jobs/advance-in-progress")
      .send({ today: "06/22/2026" });

    const { params } = renderUpdateWhere();
    expect(params).toContain("2026-03-10");
    expect(params).not.toContain("06/22/2026");
  });

  it("is idempotent: a repeat call after everything has advanced reports 0 updated", async () => {
    // First call flips one job.
    queueDbResults([{ id: 1 }]);
    const first = await request(app)
      .post("/jobs/advance-in-progress")
      .send({ today: "2026-06-22" });
    expect(first.body).toEqual({ updated: 1 });

    // Second call: nothing qualifies anymore (already in_progress is
    // excluded by the WHERE), so the UPDATE returns no rows.
    resetDbQueue();
    queueDbResults([]);
    const second = await request(app)
      .post("/jobs/advance-in-progress")
      .send({ today: "2026-06-22" });
    expect(second.body).toEqual({ updated: 0 });
  });

  it("flags the transition as skip-audit so routine page loads don't spam the audit log", async () => {
    queueDbResults([]);
    await request(app).post("/jobs/advance-in-progress").send({ today: "2026-06-22" });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect((app as any).localsSpy.skipAudit).toBe(true);
  });
});
