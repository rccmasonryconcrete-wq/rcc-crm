import { describe, it, expect, beforeEach, vi } from "vitest";
import express, { type Express, type Request, type Response, type NextFunction } from "express";
import request from "supertest";

vi.mock("@workspace/db", async () => {
  const actual = await vi.importActual<typeof import("@workspace/db")>("@workspace/db");
  const { mockDb } = await import("../test/dbMock");
  return { ...actual, db: mockDb };
});

import jobDepositsRouter from "./job-deposits";
import { jobsTable, jobDepositsTable } from "@workspace/db";
import { queueDbResults, resetDbQueue, dbOperations } from "../test/dbMock";

const COMPANY_ID = 42;

function buildApp(): Express {
  const app = express();
  app.use(express.json());
  app.use((req: Request, _res: Response, next: NextFunction) => {
    // Stub the auth context the route reads via `req.user?.companyId`.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (req as any).user = { companyId: COMPANY_ID };
    next();
  });
  app.use(jobDepositsRouter);
  return app;
}

describe("GET /jobs/:jobId/deposits", () => {
  let app: Express;

  beforeEach(() => {
    resetDbQueue();
    app = buildApp();
  });

  it("happy path: returns the deposits for a job that belongs to the caller's company", async () => {
    queueDbResults(
      // 1) jobInCompany SELECT jobs → row exists
      [{ id: 7 }],
      // 2) SELECT job_deposits → two rows
      [
        { id: 11, companyId: COMPANY_ID, jobId: 7, amount: "500.00", receivedDate: "2026-05-02", note: "second" },
        { id: 10, companyId: COMPANY_ID, jobId: 7, amount: "250.00", receivedDate: "2026-05-01", note: null },
      ],
    );

    const res = await request(app).get("/jobs/7/deposits");

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      deposits: [
        { id: 11, companyId: COMPANY_ID, jobId: 7, amount: "500.00", receivedDate: "2026-05-02", note: "second" },
        { id: 10, companyId: COMPANY_ID, jobId: 7, amount: "250.00", receivedDate: "2026-05-01", note: null },
      ],
    });

    // The deposits SELECT must be scoped to job_deposits.
    const depositSelect = dbOperations.find((op) => op.method === "select" && op.table === jobDepositsTable);
    expect(depositSelect).toBeDefined();
  });

  it("returns an empty list when the job exists but has no deposits", async () => {
    queueDbResults(
      // jobInCompany SELECT jobs → row exists
      [{ id: 7 }],
      // SELECT job_deposits → none
      [],
    );

    const res = await request(app).get("/jobs/7/deposits");

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ deposits: [] });
  });

  it("tenant isolation: 404 when the job belongs to another company (jobInCompany finds no row)", async () => {
    queueDbResults(
      // jobInCompany SELECT jobs → no row (other company's job)
      [],
    );

    const res = await request(app).get("/jobs/999/deposits");

    expect(res.status).toBe(404);
    expect(res.body).toMatchObject({ error: "Job not found" });

    // The job lookup happens, but the deposits SELECT must never run.
    const jobSelect = dbOperations.find((op) => op.method === "select" && op.table === jobsTable);
    expect(jobSelect).toBeDefined();
    const depositSelect = dbOperations.find((op) => op.method === "select" && op.table === jobDepositsTable);
    expect(depositSelect).toBeUndefined();
  });

  it("returns 404 for a non-existent / invalid job id without querying deposits", async () => {
    queueDbResults(
      // jobInCompany SELECT jobs → no row
      [],
    );

    const res = await request(app).get("/jobs/123456/deposits");

    expect(res.status).toBe(404);
    const depositSelect = dbOperations.find((op) => op.method === "select" && op.table === jobDepositsTable);
    expect(depositSelect).toBeUndefined();
  });
});

describe("POST /jobs/:jobId/deposits", () => {
  let app: Express;

  beforeEach(() => {
    resetDbQueue();
    app = buildApp();
  });

  it("happy path: 201 and inserts a deposit scoped to the company + job", async () => {
    queueDbResults(
      // 1) jobInCompany SELECT jobs → row exists
      [{ id: 7 }],
      // 2) INSERT job_deposits → returns the inserted row
      [
        {
          id: 20,
          companyId: COMPANY_ID,
          jobId: 7,
          amount: "1000.00",
          receivedDate: "2026-05-10",
          note: "deposit 1",
        },
      ],
    );

    const res = await request(app)
      .post("/jobs/7/deposits")
      .send({ amount: 1000, receivedDate: "2026-05-10", note: "deposit 1" });

    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      id: 20,
      companyId: COMPANY_ID,
      jobId: 7,
      amount: "1000.00",
      receivedDate: "2026-05-10",
      note: "deposit 1",
    });

    // The insert must target job_deposits and carry the company + job scope.
    const insertOp = dbOperations.find((op) => op.method === "insert" && op.table === jobDepositsTable);
    expect(insertOp).toBeDefined();
    expect(insertOp?.valuesArgs?.[0]).toMatchObject({
      companyId: COMPANY_ID,
      jobId: 7,
      amount: "1000.00",
      receivedDate: "2026-05-10",
      note: "deposit 1",
    });
  });

  it("accepts a numeric string amount and stores it with 2 decimals; blank note becomes null", async () => {
    queueDbResults(
      [{ id: 7 }],
      [
        {
          id: 21,
          companyId: COMPANY_ID,
          jobId: 7,
          amount: "42.50",
          receivedDate: "2026-05-11",
          note: null,
        },
      ],
    );

    const res = await request(app)
      .post("/jobs/7/deposits")
      .send({ amount: "42.5", receivedDate: "2026-05-11", note: "   " });

    expect(res.status).toBe(201);
    const insertOp = dbOperations.find((op) => op.method === "insert" && op.table === jobDepositsTable);
    expect(insertOp?.valuesArgs?.[0]).toMatchObject({
      amount: "42.50",
      note: null,
    });
  });

  it("tenant isolation: 404 (and no insert) when the job belongs to another company", async () => {
    queueDbResults(
      // jobInCompany SELECT jobs → no row
      [],
    );

    const res = await request(app)
      .post("/jobs/999/deposits")
      .send({ amount: 100, receivedDate: "2026-05-10" });

    expect(res.status).toBe(404);
    expect(res.body).toMatchObject({ error: "Job not found" });
    const insertOp = dbOperations.find((op) => op.method === "insert");
    expect(insertOp).toBeUndefined();
  });

  it("validation: 400 when amount is 0", async () => {
    queueDbResults([{ id: 7 }]);

    const res = await request(app)
      .post("/jobs/7/deposits")
      .send({ amount: 0, receivedDate: "2026-05-10" });

    expect(res.status).toBe(400);
    expect(typeof res.body.error).toBe("string");
    expect(res.body.error).toMatch(/Amount must be greater than 0/);
    expect(dbOperations.find((op) => op.method === "insert")).toBeUndefined();
  });

  it("validation: 400 when amount is negative", async () => {
    queueDbResults([{ id: 7 }]);

    const res = await request(app)
      .post("/jobs/7/deposits")
      .send({ amount: -50, receivedDate: "2026-05-10" });

    expect(res.status).toBe(400);
    expect(typeof res.body.error).toBe("string");
    expect(res.body.error).toMatch(/Amount must be greater than 0/);
    expect(dbOperations.find((op) => op.method === "insert")).toBeUndefined();
  });

  it("validation: 400 when amount is not a number", async () => {
    queueDbResults([{ id: 7 }]);

    const res = await request(app)
      .post("/jobs/7/deposits")
      .send({ amount: "abc", receivedDate: "2026-05-10" });

    expect(res.status).toBe(400);
    expect(typeof res.body.error).toBe("string");
    expect(res.body.error).toMatch(/Amount must be greater than 0/);
    expect(dbOperations.find((op) => op.method === "insert")).toBeUndefined();
  });

  it("validation: 400 when receivedDate is missing", async () => {
    queueDbResults([{ id: 7 }]);

    const res = await request(app)
      .post("/jobs/7/deposits")
      .send({ amount: 100 });

    expect(res.status).toBe(400);
    expect(typeof res.body.error).toBe("string");
    expect(res.body.error).toMatch(/Received date is required/);
    expect(dbOperations.find((op) => op.method === "insert")).toBeUndefined();
  });

  it("validation: 400 when receivedDate is not a valid YYYY-MM-DD string", async () => {
    queueDbResults([{ id: 7 }]);

    const res = await request(app)
      .post("/jobs/7/deposits")
      .send({ amount: 100, receivedDate: "05/10/2026" });

    expect(res.status).toBe(400);
    expect(typeof res.body.error).toBe("string");
    expect(res.body.error).toMatch(/Received date must be a valid YYYY-MM-DD date/);
    expect(dbOperations.find((op) => op.method === "insert")).toBeUndefined();
  });

  it("validation: 400 when receivedDate is well-formatted but not a real calendar date", async () => {
    queueDbResults([{ id: 7 }]);

    const res = await request(app)
      .post("/jobs/7/deposits")
      .send({ amount: 100, receivedDate: "2026-13-40" });

    expect(res.status).toBe(400);
    expect(typeof res.body.error).toBe("string");
    expect(res.body.error).toMatch(/Received date must be a valid YYYY-MM-DD date/);
    expect(dbOperations.find((op) => op.method === "insert")).toBeUndefined();
  });
});

describe("DELETE /jobs/:jobId/deposits/:depositId", () => {
  let app: Express;

  beforeEach(() => {
    resetDbQueue();
    app = buildApp();
  });

  it("happy path: 200 and deletes the deposit scoped to company + job + deposit id", async () => {
    queueDbResults(
      // DELETE job_deposits → returns the deleted id
      [{ id: 30 }],
    );

    const res = await request(app).delete("/jobs/7/deposits/30");

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true });

    const deleteOp = dbOperations.find((op) => op.method === "delete" && op.table === jobDepositsTable);
    expect(deleteOp).toBeDefined();
  });

  it("tenant isolation: 404 when the deposit belongs to another company (delete matches no row)", async () => {
    queueDbResults(
      // DELETE job_deposits → no row deleted (scoped out by companyId)
      [],
    );

    const res = await request(app).delete("/jobs/7/deposits/30");

    expect(res.status).toBe(404);
    expect(res.body).toMatchObject({ error: "Deposit not found" });
  });

  it("404 when the deposit does not exist", async () => {
    queueDbResults([]);

    const res = await request(app).delete("/jobs/7/deposits/123456");

    expect(res.status).toBe(404);
    expect(res.body).toMatchObject({ error: "Deposit not found" });
  });

  it("validation: 400 for a non-numeric job id without touching the db", async () => {
    const res = await request(app).delete("/jobs/abc/deposits/30");

    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ error: "Invalid job id" });
    expect(dbOperations.find((op) => op.method === "delete")).toBeUndefined();
  });

  it("validation: 400 for a non-numeric deposit id without touching the db", async () => {
    const res = await request(app).delete("/jobs/7/deposits/abc");

    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ error: "Invalid deposit id" });
    expect(dbOperations.find((op) => op.method === "delete")).toBeUndefined();
  });
});
