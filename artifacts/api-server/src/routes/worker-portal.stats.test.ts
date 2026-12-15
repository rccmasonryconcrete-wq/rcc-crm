import { describe, it, expect, beforeEach, vi } from "vitest";
import express, { type Express } from "express";
import request from "supertest";

vi.mock("@workspace/db", async () => {
  const actual = await vi.importActual<typeof import("@workspace/db")>("@workspace/db");
  const { mockDb } = await import("../test/dbMock");
  return { ...actual, db: mockDb };
});

import workerPortalRouter from "./worker-portal";
import { queueDbResults, resetDbQueue } from "../test/dbMock";

const WORKER_TOKEN = "worker-token-123";
const workerRow = {
  id: 11,
  companyId: 42,
  name: "Sam Worker",
  email: "sam@example.com",
  status: "active",
  token: WORKER_TOKEN,
  setupCodeHash: null,
};

function buildApp(): Express {
  const app = express();
  app.use(express.json());
  app.use(workerPortalRouter);
  return app;
}

// GET /worker-portal/stats — completed vs pending assigned-job counts that
// feed the worker dashboard stat cards.
describe("GET /worker-portal/stats", () => {
  let app: Express;

  beforeEach(() => {
    resetDbQueue();
    app = buildApp();
  });

  it("returns the worker's completed and pending counts as numbers", async () => {
    queueDbResults(
      // 1) resolveWorkerFromToken → worker exists
      [workerRow],
      // 2) aggregate count query — pg returns count(*) as strings; the
      //    route must normalize them to numbers for the client.
      [{ completedJobs: "3", pendingJobs: "2" }],
    );

    const res = await request(app)
      .get("/worker-portal/stats")
      .set("Authorization", `Bearer ${WORKER_TOKEN}`);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ completedJobs: 3, pendingJobs: 2 });
  });

  it("returns zeros when the worker has no assigned leads at all", async () => {
    queueDbResults(
      [workerRow],
      // Aggregate over zero joined rows still yields one row of 0-counts,
      // but guard the no-row shape too — the route must coalesce to 0.
      [],
    );

    const res = await request(app)
      .get("/worker-portal/stats")
      .set("Authorization", `Bearer ${WORKER_TOKEN}`);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ completedJobs: 0, pendingJobs: 0 });
  });

  it("401s without a bearer token", async () => {
    const res = await request(app).get("/worker-portal/stats");
    expect(res.status).toBe(401);
  });

  it("401s when the token doesn't resolve to an active worker", async () => {
    queueDbResults(
      // resolveWorkerFromToken → no match
      [],
    );

    const res = await request(app)
      .get("/worker-portal/stats")
      .set("Authorization", "Bearer bogus-token");

    expect(res.status).toBe(401);
  });
});

// The read/read-all endpoints predate this task but are what the new
// Important Tasks inbox drives, so pin down the contract the UI relies on:
// scoped updates and an updated-count response.
describe("worker notifications read endpoints (Important Tasks inbox contract)", () => {
  let app: Express;

  beforeEach(() => {
    resetDbQueue();
    app = buildApp();
  });

  it("read-all reports how many rows it marked read", async () => {
    queueDbResults(
      [workerRow],
      // UPDATE ... RETURNING — two unread rows were flipped
      [{ id: 7 }, { id: 9 }],
    );

    const res = await request(app)
      .post("/worker-portal/notifications/read-all")
      .set("Authorization", `Bearer ${WORKER_TOKEN}`);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true, updated: 2 });
  });

  it("marking a single notification 404s when it isn't the worker's own", async () => {
    queueDbResults(
      [workerRow],
      // UPDATE ... RETURNING → no row matched the worker-scoped WHERE
      [],
    );

    const res = await request(app)
      .post("/worker-portal/notifications/123/read")
      .set("Authorization", `Bearer ${WORKER_TOKEN}`);

    expect(res.status).toBe(404);
  });
});
