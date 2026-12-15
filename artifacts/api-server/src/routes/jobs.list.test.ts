import { describe, it, expect, beforeEach, vi } from "vitest";
import express, { type Express, type Request, type Response, type NextFunction } from "express";
import request from "supertest";

vi.mock("@workspace/db", async () => {
  const actual = await vi.importActual<typeof import("@workspace/db")>("@workspace/db");
  const { mockDb } = await import("../test/dbMock");
  return { ...actual, db: mockDb };
});

// The jobs router pulls in Google Drive + Outlook side-effects at import
// time via the job-completion email path. None of that runs for GET /jobs,
// but stub the modules so importing the router never touches real external
// clients.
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

// GET /jobs builds two DISTINCT ON subqueries via db.selectDistinctOn
// (leads + estimates) before the main jobs select. The mock shifts the
// result queue on every top-level select call — including the never-awaited
// subquery builders — so tests must queue two throwaway entries first.
function queueListResults(jobsRows: unknown[]) {
  queueDbResults(
    [], // latest_lead subquery builder (never awaited, still shifts)
    [], // latest_estimate subquery builder (never awaited, still shifts)
    jobsRows, // the main jobs select
    // getLeadAssignmentsMap only queries when some row has a leadId —
    // the rows in these tests have leadId null, so nothing more is needed.
  );
}

// Render the main jobs select's where(...) argument (the one whose .from()
// was the jobs table) into SQL + params so tests can assert exactly which
// filters the route applied.
function renderJobsWhere(): { sql: string; params: unknown[] } {
  const op = dbOperations.find((o) => o.method === "select" && o.table === jobsTable);
  const where = op?.whereArgs?.[0];
  if (!(where instanceof SQL)) {
    throw new Error("No SQL where() captured for the jobs select");
  }
  const q = pgDialect.sqlToQuery(where);
  return { sql: q.sql, params: q.params as unknown[] };
}

function buildApp(user: { companyId: number | null } | null = { companyId: COMPANY_ID }): Express {
  const app = express();
  app.use(express.json());
  app.use((req: Request, _res: Response, next: NextFunction) => {
    if (user) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (req as any).user = user;
    }
    next();
  });
  app.use(jobsRouter);
  return app;
}

function completedJobRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 7,
    title: "Patio pour",
    clientId: 3,
    jobType: "concrete",
    status: "completed",
    description: null,
    address: "12 Elm St",
    city: null,
    state: null,
    startDate: "2026-07-01",
    endDate: "2026-07-15",
    squareFootage: null,
    concreteDepth: null,
    concreteMix: null,
    estimatedYards: null,
    totalValue: "4200",
    phase: null,
    permitCompletedAt: null,
    depositLink: null,
    permitAppSubmitted: false,
    permitApprovedOverride: null,
    depositPaidOverride: null,
    archivedAt: new Date("2026-07-20T12:00:00.000Z"),
    createdAt: new Date("2026-06-01T00:00:00.000Z"),
    updatedAt: new Date("2026-07-20T12:00:00.000Z"),
    clientName: "Jane Doe",
    leadId: null,
    estimateId: null,
    permitNeeded: false,
    permitDocDriveFileId: null,
    ...overrides,
  };
}

describe("GET /jobs — completed & archived listing", () => {
  let app: Express;

  beforeEach(() => {
    resetDbQueue();
    app = buildApp();
  });

  it("default call keeps hiding archived and completed jobs (existing callers unchanged)", async () => {
    queueListResults([]);
    const res = await request(app).get("/jobs");
    expect(res.status).toBe(200);

    const { sql, params } = renderJobsWhere();
    expect(sql).toContain('"archived_at" is null');
    expect(sql).toContain("<> 'completed'");
    expect(params).toContain(COMPANY_ID);
  });

  it("includeArchived=true with status=completed drops the archived filter and pins status", async () => {
    queueListResults([completedJobRow()]);
    const res = await request(app).get("/jobs?status=completed&includeArchived=true");
    expect(res.status).toBe(200);

    const { sql, params } = renderJobsWhere();
    expect(sql).not.toContain('"archived_at" is null');
    // Explicit status filter replaces the default "<> 'completed'" exclusion.
    expect(sql).not.toContain("<> 'completed'");
    expect(params).toContain("completed");
    // Still scoped to the caller's company.
    expect(sql).toContain('"company_id"');
    expect(params).toContain(COMPANY_ID);
  });

  it("serializes archivedAt so the Completed page can badge invoice-paid jobs", async () => {
    queueListResults([
      completedJobRow(),
      completedJobRow({ id: 8, archivedAt: null, clientName: "John Roe" }),
    ]);
    const res = await request(app).get("/jobs?status=completed&includeArchived=true");
    expect(res.status).toBe(200);
    expect(res.body).toHaveLength(2);
    expect(res.body[0].archivedAt).toBe("2026-07-20T12:00:00.000Z");
    expect(res.body[1].archivedAt).toBeNull();
  });

  it("includeArchived with a non-true value still hides archived jobs", async () => {
    queueListResults([]);
    const res = await request(app).get("/jobs?status=completed&includeArchived=false");
    expect(res.status).toBe(200);

    const { sql } = renderJobsWhere();
    expect(sql).toContain('"archived_at" is null');
  });

  it("rejects callers without a company context", async () => {
    const res = await request(buildApp(null)).get("/jobs?status=completed&includeArchived=true");
    expect(res.status).toBe(401);
  });
});
