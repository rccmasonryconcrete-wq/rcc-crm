import { beforeEach, describe, expect, it, vi } from "vitest";
import express, { type Express } from "express";
import request from "supertest";

vi.mock("@workspace/db", async () => {
  const actual = await vi.importActual<typeof import("@workspace/db")>("@workspace/db");
  const { mockDb } = await import("../test/dbMock");
  return { ...actual, db: mockDb };
});

vi.mock("../lib/googleDrive", () => ({
  getJobFolderId: vi.fn(async () => "folder-id"),
  uploadFileToDrive: vi.fn(),
  uploadFileToJobFolder: vi.fn(),
  deleteFileFromDrive: vi.fn(),
  downloadFileFromDrive: vi.fn(),
}));

import workerPortalRouter from "./worker-portal";
import { jobRequestsTable } from "@workspace/db";
import {
  dbOperations,
  queueDbError,
  queueDbResults,
  resetDbQueue,
} from "../test/dbMock";

const TOKEN = "marketplace-worker-token";
const worker = {
  id: 11,
  companyId: 42,
  name: "Sam Worker",
  email: "sam@example.com",
  token: TOKEN,
  status: "active",
  role: "member",
};
const safeJob = {
  id: 7,
  jobType: "concrete",
  status: "scheduled",
  scopeOfWork: "Remove and replace the existing patio with reinforced concrete.",
  city: "Waukegan",
  state: "IL",
  phase: "forming",
  startDate: "2026-09-01",
  endDate: "2026-09-03",
  squareFootage: "1250.00",
  concreteDepth: "4.00",
  concreteMix: "4000 PSI",
  estimatedYards: "15.50",
  latestRequestStatus: null,
};

function buildApp(): Express {
  const app = express();
  app.use(express.json());
  app.use(workerPortalRouter);
  return app;
}

describe("worker Open Jobs marketplace", () => {
  let app: Express;

  beforeEach(() => {
    resetDbQueue();
    app = buildApp();
  });

  it("returns a strictly redacted same-company projection", async () => {
    queueDbResults(
      [worker],
      [{
        ...safeJob,
        title: "Jane Doe patio",
        clientName: "Jane Doe",
        phone: "555-1111",
        email: "jane@example.com",
        address: "123 Main St",
        totalValue: "25000",
        payout: "9000",
        photos: [{ id: 1 }],
        documents: [{ id: 2 }],
      }],
    );

    const res = await request(app)
      .get("/worker-portal/open-jobs")
      .set("Authorization", `Bearer ${TOKEN}`);

    expect(res.status).toBe(200);
    expect(res.body).toEqual([{
      id: 7,
      jobType: "concrete",
      status: "scheduled",
      scopeOfWork: "Remove and replace the existing patio with reinforced concrete.",
      city: "Waukegan",
      state: "IL",
      phase: "forming",
      startDate: "2026-09-01",
      endDate: "2026-09-03",
      squareFootage: 1250,
      concreteDepth: 4,
      concreteMix: "4000 PSI",
      estimatedYards: 15.5,
      latestRequestStatus: null,
    }]);
    const forbidden = [
      "title", "clientName", "phone", "email", "address", "totalValue",
      "payout", "photos", "documents", "notes", "description",
    ];
    expect(forbidden.filter((key) => key in res.body[0])).toEqual([]);
  });

  it("falls back to the client city and state without exposing either exact address", async () => {
    queueDbResults(
      [worker],
      [{
        ...safeJob,
        city: null,
        state: null,
        jobAddress: null,
        clientCity: "Waukegan",
        clientState: "IL",
        clientAddress: "456 Private Ave, Waukegan, IL 60085",
      }],
    );

    const res = await request(app)
      .get("/worker-portal/open-jobs")
      .set("Authorization", `Bearer ${TOKEN}`);

    expect(res.status).toBe(200);
    expect(res.body[0]).toMatchObject({ city: "Waukegan", state: "IL" });
    expect(res.body[0]).not.toHaveProperty("jobAddress");
    expect(res.body[0]).not.toHaveProperty("clientAddress");
  });

  it("rejects inactive workers before querying marketplace jobs", async () => {
    queueDbResults([{ ...worker, status: "inactive" }]);
    const res = await request(app)
      .get("/worker-portal/open-jobs")
      .set("Authorization", `Bearer ${TOKEN}`);
    expect(res.status).toBe(403);
    expect(dbOperations).toHaveLength(1);
  });

  it("does not reveal whether a foreign-company job id exists", async () => {
    queueDbResults([worker], []);
    const res = await request(app)
      .get("/worker-portal/open-jobs/999")
      .set("Authorization", `Bearer ${TOKEN}`);
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: "Open job not found" });
  });

  it("requires a positive own bid and forbids a bid with company pricing", async () => {
    queueDbResults([worker]);
    const missingBid = await request(app)
      .post("/worker-portal/open-jobs/7/requests")
      .set("Authorization", `Bearer ${TOKEN}`)
      .send({ pricingChoice: "own_bid" });
    expect(missingBid.status).toBe(400);

    resetDbQueue();
    queueDbResults([worker]);
    const unexpectedBid = await request(app)
      .post("/worker-portal/open-jobs/7/requests")
      .set("Authorization", `Bearer ${TOKEN}`)
      .send({ pricingChoice: "company_pricing", ownBidAmount: 5000 });
    expect(unexpectedBid.status).toBe(400);
  });

  it("returns 409 when the pending-request unique index wins a duplicate race", async () => {
    queueDbResults([worker], [safeJob], [{ id: safeJob.id }]);
    const duplicate = Object.assign(new Error("duplicate request"), { code: "23505" });
    queueDbError(duplicate);

    const res = await request(app)
      .post("/worker-portal/open-jobs/7/requests")
      .set("Authorization", `Bearer ${TOKEN}`)
      .send({ pricingChoice: "company_pricing" });

    expect(res.status).toBe(409);
    expect(res.body.error).toMatch(/already have a pending request/i);
  });

  it("stores a worker's own bid as review information only", async () => {
    const createdAt = new Date("2026-08-21T16:00:00.000Z");
    queueDbResults(
      [worker],
      [safeJob],
      [{ id: safeJob.id }],
      [{
        id: 91,
        companyId: worker.companyId,
        jobId: safeJob.id,
        workerId: worker.id,
        pricingChoice: "own_bid",
        ownBidAmount: "8750",
        status: "pending",
        decidedAt: null,
        createdAt,
        updatedAt: createdAt,
      }],
    );

    const res = await request(app)
      .post("/worker-portal/open-jobs/7/requests")
      .set("Authorization", `Bearer ${TOKEN}`)
      .send({ pricingChoice: "own_bid", ownBidAmount: 8750 });

    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      id: 91,
      jobId: 7,
      pricingChoice: "own_bid",
      ownBidAmount: 8750,
      status: "pending",
    });
    const insert = dbOperations.find(
      (op) => op.method === "insert" && op.table === jobRequestsTable,
    );
    expect(insert?.valuesArgs?.[0]).toMatchObject({
      companyId: 42,
      jobId: 7,
      workerId: 11,
      pricingChoice: "own_bid",
      ownBidAmount: "8750",
    });
  });
});