import { beforeEach, describe, expect, it, vi } from "vitest";
import express, { type Express, type NextFunction, type Request, type Response } from "express";
import request from "supertest";

vi.mock("@workspace/db", async () => {
  const actual = await vi.importActual<typeof import("@workspace/db")>("@workspace/db");
  const { mockDb } = await import("../test/dbMock");
  return { ...actual, db: mockDb };
});

vi.mock("./leads", () => ({
  lockClientLeadsForAssignment: vi.fn(async () => undefined),
  setLeadAssignments: vi.fn(async () => undefined),
}));

import jobRequestsRouter from "./job-requests";
import { lockClientLeadsForAssignment, setLeadAssignments } from "./leads";
import { jobRequestsTable, jobsTable } from "@workspace/db";
import { dbOperations, queueDbResults, resetDbQueue } from "../test/dbMock";

const setLeadAssignmentsMock = vi.mocked(setLeadAssignments);
const lockClientLeadsForAssignmentMock = vi.mocked(lockClientLeadsForAssignment);
const companyId = 42;

function buildApp(user: Record<string, unknown> = { id: "admin-1", companyId }): Express {
  const app = express();
  app.use(express.json());
  app.use((req: Request, _res: Response, next: NextFunction) => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (req as any).user = user;
    next();
  });
  app.use(jobRequestsRouter);
  return app;
}

describe("admin Job Requests queue", () => {
  beforeEach(() => {
    resetDbQueue();
    setLeadAssignmentsMock.mockClear();
    lockClientLeadsForAssignmentMock.mockClear();
  });

  it("rejects PM/foreman worker-token identities", async () => {
    const app = buildApp({
      id: "worker:11",
      companyId,
      isWorkerToken: true,
      role: "project_manager",
    });
    const res = await request(app).get("/job-requests");
    expect(res.status).toBe(403);
    expect(dbOperations).toHaveLength(0);
  });

  it("denies a request without assigning anyone or changing the job", async () => {
    const app = buildApp();
    queueDbResults([{ requestId: 91, jobId: 7, workerId: 11 }]);

    const res = await request(app).post("/job-requests/91/deny");

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ requestId: 91, status: "denied" });
    expect(setLeadAssignmentsMock).not.toHaveBeenCalled();
    expect(dbOperations.some((op) => op.method === "update" && op.table === jobsTable)).toBe(false);
  });

  it("accepts in one transaction, assigns primary, and closes competitors", async () => {
    const app = buildApp();
    queueDbResults(
      [{ id: 91, jobId: 7, workerId: 11 }],
      [{ id: 7, clientId: 5, companyId, status: "scheduled", archivedAt: null }],
      [{ id: 91, jobId: 7, workerId: 11, status: "pending" }],
      [{ id: 11 }],
      [],
      [{ id: 33 }],
      [],
      [],
    );

    const res = await request(app).post("/job-requests/91/accept");

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      requestId: 91,
      jobId: 7,
      workerId: 11,
      status: "accepted",
    });
    expect(setLeadAssignmentsMock).toHaveBeenCalledWith(
      expect.anything(),
      companyId,
      33,
      [11],
      11,
    );
    expect(lockClientLeadsForAssignmentMock).toHaveBeenCalledWith(
      expect.anything(),
      companyId,
      5,
    );
    const requestUpdates = dbOperations.filter(
      (op) => op.method === "update" && op.table === jobRequestsTable,
    );
    expect(requestUpdates).toHaveLength(2);
    expect(requestUpdates[0]?.setArgs?.[0]).toMatchObject({ status: "accepted" });
    expect(requestUpdates[1]?.setArgs?.[0]).toMatchObject({ status: "denied" });
    expect(dbOperations.some((op) => op.method === "update" && op.table === jobsTable)).toBe(false);
  });

  it("loses a competing decision race without assigning the worker", async () => {
    const app = buildApp();
    queueDbResults(
      [{ id: 91, jobId: 7, workerId: 11 }],
      [{ id: 7, clientId: 5, companyId, status: "scheduled", archivedAt: null }],
      [{ id: 91, jobId: 7, workerId: 11, status: "denied" }],
    );

    const res = await request(app).post("/job-requests/91/accept");

    expect(res.status).toBe(409);
    expect(res.body.error).toMatch(/already been decided/i);
    expect(setLeadAssignmentsMock).not.toHaveBeenCalled();
  });

  it("rechecks that the job has no assignment before accepting", async () => {
    const app = buildApp();
    queueDbResults(
      [{ id: 91, jobId: 7, workerId: 11 }],
      [{ id: 7, clientId: 5, companyId, status: "scheduled", archivedAt: null }],
      [{ id: 91, jobId: 7, workerId: 11, status: "pending" }],
      [{ id: 11 }],
      [{ id: 301 }],
    );

    const res = await request(app).post("/job-requests/91/accept");

    expect(res.status).toBe(409);
    expect(res.body.error).toMatch(/no longer open/i);
    expect(setLeadAssignmentsMock).not.toHaveBeenCalled();
  });
});