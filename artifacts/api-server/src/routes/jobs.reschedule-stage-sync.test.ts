import { describe, it, expect, beforeEach, vi } from "vitest";
import express, { type Express, type Request, type Response, type NextFunction } from "express";
import request from "supertest";

vi.mock("@workspace/db", async () => {
  const actual = await vi.importActual<typeof import("@workspace/db")>("@workspace/db");
  const { mockDb } = await import("../test/dbMock");
  return { ...actual, db: mockDb };
});

// Stub external side-effect modules the jobs router imports.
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
import { leadsTable } from "@workspace/db";
import { queueDbResults, resetDbQueue, dbOperations } from "../test/dbMock";

const pgDialect = new PgDialect();
const COMPANY_ID = 42;
const CLIENT_ID = 9;
const EXPECTED = new Date("2026-08-13T12:00:00.000Z");

function buildApp(): Express {
  const app = express();
  app.use(express.json());
  app.use((req: Request, _res: Response, next: NextFunction) => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (req as any).user = { companyId: COMPANY_ID };
    next();
  });
  app.use(jobsRouter);
  return app;
}

// A returned job row as the UPDATE ... RETURNING produces it.
function jobRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 7,
    companyId: COMPANY_ID,
    clientId: CLIENT_ID,
    title: "Driveway pour",
    status: "scheduled",
    jobType: "concrete",
    startDate: "2026-08-24",
    address: null,
    updatedAt: new Date("2026-08-13T12:05:00.000Z"),
    archivedAt: null,
    ...overrides,
  };
}

// Find the leads-stage advance among captured update ops: it sets
// stage "scheduled" — the job update itself never touches `stage`.
function findLeadStageUpdate() {
  return dbOperations.find(
    (op) =>
      op.method === "update" &&
      op.setArgs?.some((s) => (s as { stage?: string }).stage === "scheduled"),
  );
}

describe("PUT /jobs/:id — reschedule keeps lead stage in sync", () => {
  let app: Express;

  beforeEach(() => {
    resetDbQueue();
    app = buildApp();
  });

  it("advances the client's rtp leads to scheduled when the job has a start date", async () => {
    queueDbResults(
      // 1) validateClientOwnership select → client belongs to company
      [{ id: CLIENT_ID }],
      // 2) oldJob status select
      [{ status: "pending" }],
      // 3) job UPDATE ... RETURNING → dated, non-terminal job
      [jobRow()],
      // 4) grouped lead-stage advance UPDATE (result unused)
      [],
    );

    const res = await request(app)
      .put("/jobs/7")
      .send({
        title: "Driveway pour",
        clientId: CLIENT_ID,
        status: "scheduled",
        jobType: "concrete",
        startDate: "2026-08-24",
        expectedUpdatedAt: EXPECTED.toISOString(),
      });

    expect(res.status).toBe(200);
    const leadUpdate = findLeadStageUpdate();
    expect(leadUpdate).toBeDefined();
    // The advance must be scoped to this company + client and only move
    // leads that are currently in the rtp stage (mirror of the RTP route).
    const where = leadUpdate!.whereArgs?.[0];
    expect(where).toBeInstanceOf(SQL);
    const q = pgDialect.sqlToQuery(where as SQL);
    expect(q.sql).toContain(leadsTable.stage.name);
    expect(q.params).toEqual(expect.arrayContaining([COMPANY_ID, CLIENT_ID, "rtp"]));
  });

  it("does NOT touch lead stages when the job still has no start date", async () => {
    queueDbResults(
      [{ id: CLIENT_ID }],
      [{ status: "pending" }],
      [jobRow({ startDate: null, status: "pending" })],
    );

    const res = await request(app)
      .put("/jobs/7")
      .send({
        title: "Driveway pour",
        clientId: CLIENT_ID,
        status: "pending",
        jobType: "concrete",
        expectedUpdatedAt: EXPECTED.toISOString(),
      });

    expect(res.status).toBe(200);
    expect(findLeadStageUpdate()).toBeUndefined();
  });

  it("does NOT advance leads when the job is completed", async () => {
    queueDbResults(
      [{ id: CLIENT_ID }],
      [{ status: "completed" }],
      [jobRow({ status: "completed" })],
    );

    const res = await request(app)
      .put("/jobs/7")
      .send({
        title: "Driveway pour",
        clientId: CLIENT_ID,
        status: "completed",
        jobType: "concrete",
        startDate: "2026-08-24",
        expectedUpdatedAt: EXPECTED.toISOString(),
      });

    expect(res.status).toBe(200);
    expect(findLeadStageUpdate()).toBeUndefined();
  });
});
