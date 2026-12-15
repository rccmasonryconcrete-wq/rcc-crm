import { describe, it, expect, beforeEach, vi } from "vitest";
import express, { type Express, type Request, type Response, type NextFunction } from "express";
import request from "supertest";

vi.mock("@workspace/db", async () => {
  const actual = await vi.importActual<typeof import("@workspace/db")>("@workspace/db");
  const { mockDb } = await import("../test/dbMock");
  return { ...actual, db: mockDb };
});

import permitsRouter from "./permits";
import { jobsTable, jobDocumentsTable, leadsTable } from "@workspace/db";
import { queueDbResults, resetDbQueue, dbOperations } from "../test/dbMock";

const COMPANY_ID = 42;

function buildApp(): Express {
  const app = express();
  app.use(express.json());
  app.use((req: Request, _res: Response, next: NextFunction) => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (req as any).user = { companyId: COMPANY_ID };
    next();
  });
  app.use(permitsRouter);
  return app;
}

describe("GET /permits/pending (list jobs awaiting permit completion)", () => {
  let app: Express;

  beforeEach(() => {
    resetDbQueue();
    app = buildApp();
  });

  // The route's filter clause is asserted by the SQL Drizzle generates: it
  // selects from leads (stage='scheduled', non-null rccNumber and
  // convertedToClientId), joins estimates whose notes JSON contains
  // `"permitNeeded":true` AND a non-empty `clientSignature` (unsigned
  // quotes stay out), joins jobs without a permitCompletedAt and
  // whose status isn't completed/cancelled, and computes hasPermitDoc via
  // an EXISTS sub-select on job_documents.category='permit'. The
  // dbMock can't execute SQL, but it does record which table the route
  // .from()'d, and resolves the chained query to the rows we queue. So
  // the test verifies the route's *response shape* and *post-query
  // ordering / mapping*, while leaving the join correctness to the
  // integration layer (real DB) that the route runs against in prod.
  it("happy path: maps rows, derives client name + address, sorts by startDate then leadId, and sets hasPermitDoc", async () => {
    const updatedAt1 = new Date("2026-04-26T10:00:00.000Z");
    const updatedAt2 = new Date("2026-04-26T11:00:00.000Z");
    const updatedAt3 = new Date("2026-04-26T12:00:00.000Z");

    queueDbResults([
      // Two rows on the same start date — we expect the lower leadId to
      // sort first. The third has a null startDate so it should sort last.
      {
        leadId: 12,
        jobId: 102,
        jobTitle: "Driveway pour",
        address: "456 Oak Ave",
        city: "Springfield",
        state: "MA",
        leadAddress: null,
        startDate: "2026-05-15",
        clientName: "Bob Jones",
        rccNumber: "RCC-2024-002",
        hasPermitDoc: false,
        updatedAt: updatedAt2,
        leadUpdatedAt: new Date("2026-04-01T00:00:00.000Z"),
      },
      {
        leadId: 11,
        jobId: 101,
        jobTitle: "Patio install",
        address: "123 Main St",
        city: null,
        state: null,
        leadAddress: null,
        startDate: "2026-05-15",
        clientName: "Jane Doe",
        rccNumber: "RCC-2024-001",
        hasPermitDoc: true,
        updatedAt: updatedAt1,
        leadUpdatedAt: new Date("2026-04-01T00:00:00.000Z"),
      },
      {
        leadId: 13,
        jobId: 103,
        jobTitle: "Wall repair",
        address: null,
        city: null,
        state: null,
        leadAddress: null,
        startDate: null,
        clientName: null,
        rccNumber: "RCC-2024-003",
        hasPermitDoc: false,
        updatedAt: updatedAt3,
        leadUpdatedAt: new Date("2026-04-01T00:00:00.000Z"),
      },
    ]);

    const res = await request(app).get("/permits/pending");

    expect(res.status).toBe(200);

    // Guard against accidentally swapping the FROM table during a refactor:
    // the route must drive the query off `leads` (filtered to stage='scheduled'
    // with permitNeeded estimates) and JOIN jobs in, NOT the other way
    // around — otherwise jobs without a source lead would leak into the
    // result set.
    const fromTables = dbOperations
      .filter((op) => op.method === "select")
      .map((op) => op.table);
    expect(fromTables).toContain(leadsTable);

    expect(res.body).toEqual([
      {
        leadId: 11,
        jobId: 101,
        jobTitle: "Patio install",
        clientName: "Jane Doe",
        address: "123 Main St",
        startDate: "2026-05-15",
        rccNumber: "RCC-2024-001",
        hasPermitDoc: true,
        updatedAt: updatedAt1.toISOString(),
      },
      {
        leadId: 12,
        jobId: 102,
        jobTitle: "Driveway pour",
        clientName: "Bob Jones",
        address: "456 Oak Ave, Springfield, MA",
        startDate: "2026-05-15",
        rccNumber: "RCC-2024-002",
        hasPermitDoc: false,
        updatedAt: updatedAt2.toISOString(),
      },
      {
        leadId: 13,
        jobId: 103,
        jobTitle: "Wall repair",
        clientName: "Unknown client",
        address: null,
        startDate: null,
        rccNumber: "RCC-2024-003",
        hasPermitDoc: false,
        updatedAt: updatedAt3.toISOString(),
      },
    ]);
  });

  it("job-less row (signed quote whose lead hasn't advanced yet): jobId null, falls back to lead address + lead updatedAt", async () => {
    const leadUpdatedAt = new Date("2026-07-01T09:00:00.000Z");
    queueDbResults([
      {
        leadId: 42,
        jobId: null,
        jobTitle: null,
        address: null,
        city: null,
        state: null,
        leadAddress: "77 Brick Ln",
        startDate: null,
        clientName: "Carl Mason",
        rccNumber: "RCC-2026-042",
        hasPermitDoc: false,
        updatedAt: null,
        leadUpdatedAt,
      },
    ]);

    const res = await request(app).get("/permits/pending");

    expect(res.status).toBe(200);
    expect(res.body).toEqual([
      {
        leadId: 42,
        jobId: null,
        jobTitle: null,
        clientName: "Carl Mason",
        address: "77 Brick Ln",
        startDate: null,
        rccNumber: "RCC-2026-042",
        hasPermitDoc: false,
        updatedAt: leadUpdatedAt.toISOString(),
      },
    ]);
  });

  it("coerces a truthy hasPermitDoc value to a strict boolean", async () => {
    queueDbResults([
      {
        leadId: 20,
        jobId: 200,
        jobTitle: "Foundation",
        address: "1 Pine Rd",
        city: "Shelbyville",
        state: "MA",
        leadAddress: null,
        startDate: "2026-06-01",
        clientName: "Alice Smith",
        rccNumber: "RCC-2024-099",
        // EXISTS in real Postgres returns boolean true; Drizzle preserves
        // it as-is. We still want the response shape to be a real bool.
        hasPermitDoc: 1,
        updatedAt: new Date("2026-04-26T13:00:00.000Z"),
        leadUpdatedAt: new Date("2026-04-01T00:00:00.000Z"),
      },
    ]);

    const res = await request(app).get("/permits/pending");

    expect(res.status).toBe(200);
    expect(res.body[0].hasPermitDoc).toBe(true);
  });

  it("returns an empty list when no scheduled jobs need a permit", async () => {
    queueDbResults([]);

    const res = await request(app).get("/permits/pending");

    expect(res.status).toBe(200);
    expect(res.body).toEqual([]);
  });

  it("returns 401 when the request has no company context", async () => {
    const noAuthApp = express();
    noAuthApp.use(express.json());
    noAuthApp.use(permitsRouter);

    const res = await request(noAuthApp).get("/permits/pending");

    expect(res.status).toBe(401);
    expect(res.body).toMatchObject({ error: expect.stringMatching(/company/i) });
  });
});

describe("POST /jobs/:jobId/permit/complete (mark a permit as complete)", () => {
  let app: Express;

  beforeEach(() => {
    resetDbQueue();
    app = buildApp();
  });

  const EXPECTED_UPDATED_AT = "2026-04-26T14:00:00.000Z";

  it("happy path: 200 with the new permitCompletedAt timestamp when a permit doc exists", async () => {
    const completedAt = new Date("2026-04-26T15:00:00.000Z");

    queueDbResults(
      // 1) SELECT jobs (id, permitCompletedAt) — found, not yet completed
      [{ id: 7, permitCompletedAt: null }],
      // 2) SELECT job_documents (id) for category='permit' — at least one row
      [{ id: 99 }],
      // 3) UPDATE jobs ... RETURNING permitCompletedAt — guarded by
      //    expectedUpdatedAt; the row matched, so the update succeeds.
      [{ permitCompletedAt: completedAt }],
    );

    const res = await request(app)
      .post("/jobs/7/permit/complete")
      .send({ expectedUpdatedAt: EXPECTED_UPDATED_AT });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      success: true,
      permitCompletedAt: completedAt.toISOString(),
    });

    // The route should UPDATE the jobs table — guards against the
    // refactor mistake of writing to the wrong table.
    const lastUpdate = dbOperations.find((op) => op.method === "update");
    expect(lastUpdate?.table).toBe(jobsTable);

    // And the doc-existence check should query job_documents.
    const docSelect = dbOperations.filter((op) => op.method === "select")[1];
    expect(docSelect?.table).toBe(jobDocumentsTable);
  });

  it("returns 409 stale_write when another admin already bumped the job between read and write", async () => {
    const latestUpdatedAt = new Date("2026-04-26T15:30:00.000Z");

    queueDbResults(
      // 1) SELECT jobs — found, not yet completed (read sees the stale view)
      [{ id: 7, permitCompletedAt: null }],
      // 2) SELECT job_documents — permit doc on file
      [{ id: 99 }],
      // 3) UPDATE jobs guarded by expectedUpdatedAt — no row matches because
      //    a concurrent admin already bumped updatedAt elsewhere.
      [],
      // 4) buildStaleRowConflict's SELECT updatedAt — returns the new value
      //    so the 409 envelope can carry the latest token.
      [{ updatedAt: latestUpdatedAt }],
    );

    const res = await request(app)
      .post("/jobs/7/permit/complete")
      .send({ expectedUpdatedAt: EXPECTED_UPDATED_AT });

    expect(res.status).toBe(409);
    expect(res.body).toEqual({
      error: expect.stringMatching(/modified by someone else/i),
      code: "stale_write",
      current: { updatedAt: latestUpdatedAt.toISOString() },
    });
  });

  it("returns 400 when expectedUpdatedAt is missing from the body", async () => {
    const res = await request(app).post("/jobs/7/permit/complete").send({});

    expect(res.status).toBe(400);
    // Body validation must happen before any DB work.
    expect(dbOperations).toHaveLength(0);
  });

  it("returns 400 with a helpful message when no permit document is on file", async () => {
    queueDbResults(
      // 1) SELECT jobs — found, not yet completed
      [{ id: 7, permitCompletedAt: null }],
      // 2) SELECT job_documents for category='permit' — none
      [],
    );

    const res = await request(app)
      .post("/jobs/7/permit/complete")
      .send({ expectedUpdatedAt: EXPECTED_UPDATED_AT });

    expect(res.status).toBe(400);
    expect(res.body).toEqual({
      error: "Upload a permit document before marking the permit complete.",
    });

    // The route must NOT have updated jobs when the precondition fails.
    expect(dbOperations.some((op) => op.method === "update")).toBe(false);
  });

  it("idempotent: returns 200 with the existing permitCompletedAt if the job is already complete (and skips the doc check + update)", async () => {
    const alreadyCompletedAt = new Date("2026-04-20T09:00:00.000Z");

    queueDbResults(
      // 1) SELECT jobs — found, already completed
      [{ id: 7, permitCompletedAt: alreadyCompletedAt }],
    );

    const res = await request(app)
      .post("/jobs/7/permit/complete")
      .send({ expectedUpdatedAt: EXPECTED_UPDATED_AT });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      success: true,
      permitCompletedAt: alreadyCompletedAt.toISOString(),
    });

    // No second SELECT (job_documents) and no UPDATE — the route short-circuits.
    expect(dbOperations).toHaveLength(1);
    expect(dbOperations[0].method).toBe("select");
  });

  it("returns 404 when the job doesn't belong to the caller's company", async () => {
    queueDbResults(
      // 1) SELECT jobs — no row (filtered by companyId)
      [],
    );

    const res = await request(app)
      .post("/jobs/7/permit/complete")
      .send({ expectedUpdatedAt: EXPECTED_UPDATED_AT });

    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: "Job not found" });
    expect(dbOperations).toHaveLength(1);
  });

  it("returns 400 when the jobId path param isn't a positive integer", async () => {
    const res = await request(app)
      .post("/jobs/abc/permit/complete")
      .send({ expectedUpdatedAt: EXPECTED_UPDATED_AT });

    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: "Invalid jobId" });
    // No DB work should happen for malformed input.
    expect(dbOperations).toHaveLength(0);
  });

  it("returns 401 when there's no company context", async () => {
    const noAuthApp = express();
    noAuthApp.use(express.json());
    noAuthApp.use(permitsRouter);

    const res = await request(noAuthApp)
      .post("/jobs/7/permit/complete")
      .send({ expectedUpdatedAt: EXPECTED_UPDATED_AT });

    expect(res.status).toBe(401);
  });
});
