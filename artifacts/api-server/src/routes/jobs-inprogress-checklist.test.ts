import { describe, it, expect, beforeEach } from "vitest";
import express, { type Express, type Request, type Response, type NextFunction } from "express";
import request from "supertest";
import { vi } from "vitest";

vi.mock("@workspace/db", async () => {
  const actual = await vi.importActual<typeof import("@workspace/db")>("@workspace/db");
  const { mockDb } = await import("../test/dbMock");
  return { ...actual, db: mockDb };
});

// The router module also exports the email-sending checklist endpoints,
// which pull in the Outlook client + assignments map; stub them so simply
// importing the router never touches connector code.
vi.mock("./leads", () => ({ getLeadAssignmentsMap: vi.fn() }));
vi.mock("../lib/outlookClient", () => ({ sendOutlookEmail: vi.fn(async () => undefined) }));
vi.mock("../lib/companyEmail", () => ({
  getCompanyEmailIdentity: vi.fn(async () => ({ email: "office@rcc.test", displayName: "RCC Masonry" })),
}));

import jobsRouter, { formatJob, type FormatJobInput } from "./jobs";
import { jobsTable } from "@workspace/db";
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
  app.use(jobsRouter);
  return app;
}

beforeEach(() => {
  resetDbQueue();
  dbOperations.length = 0;
});

describe("POST /jobs/:id/arrival-time", () => {
  it("rejects requests without a company context", async () => {
    const app = express();
    app.use(express.json());
    app.use(jobsRouter);
    const res = await request(app).post("/jobs/100/arrival-time").send({ arrivalTime: "08:00" });
    expect(res.status).toBe(401);
  });

  it("400s on a malformed time (single-digit hour, out-of-range, missing)", async () => {
    for (const arrivalTime of ["8:00", "24:00", "10:75", "", undefined]) {
      const res = await request(buildApp())
        .post("/jobs/100/arrival-time")
        .send(arrivalTime === undefined ? {} : { arrivalTime });
      expect(res.status).toBe(400);
      expect(res.body.error).toMatch(/valid arrival time/i);
    }
    // No DB writes on validation failures.
    expect(dbOperations.find((op) => op.method === "update")).toBeUndefined();
  });

  it("404s when the job is not in the caller's company", async () => {
    queueDbResults([]); // job lookup misses
    const res = await request(buildApp()).post("/jobs/100/arrival-time").send({ arrivalTime: "08:00" });
    expect(res.status).toBe(404);
  });

  it("saves the trimmed time WITHOUT touching updatedAt", async () => {
    queueDbResults(
      [{ id: 100 }], // job lookup
      [], // update jobs
    );
    const res = await request(buildApp()).post("/jobs/100/arrival-time").send({ arrivalTime: " 07:30 " });
    expect(res.status).toBe(200);
    expect(res.body.arrivalTime).toBe("07:30");

    const update = dbOperations.find((op) => op.method === "update");
    expect(update?.table).toBe(jobsTable);
    const set = (update?.setArgs?.[0] ?? {}) as Record<string, unknown>;
    expect(set.arrivalTime).toBe("07:30");
    // Checklist markers must not invalidate optimistic-concurrency tokens.
    expect(set).not.toHaveProperty("updatedAt");
  });
});

describe("formatJob — in-progress checklist fields", () => {
  const base: FormatJobInput = {
    id: 1,
    title: "Patio",
    clientId: 7,
    jobType: "concrete",
    status: "active",
    description: null,
    address: null,
    city: null,
    state: null,
    startDate: null,
    endDate: null,
    squareFootage: null,
    concreteDepth: null,
    concreteMix: null,
    estimatedYards: null,
    totalValue: "8000.00",
    phase: null,
    permitCompletedAt: null,
    depositLink: null,
    permitAppSubmitted: false,
    permitApprovedOverride: null,
    depositPaidOverride: null,
    createdAt: new Date("2026-08-01T00:00:00Z"),
    updatedAt: new Date("2026-08-01T00:00:00Z"),
    clientName: "Jane D",
  };

  it("passes arrivalTime through and coerces the Postgres SUM string to a number", () => {
    const out = formatJob({ ...base, arrivalTime: "08:00", depositsTotal: "4000.00" });
    expect(out.arrivalTime).toBe("08:00");
    expect(out.depositsTotal).toBe(4000);
  });

  it("emits nulls when the single-job paths don't select the fields", () => {
    const out = formatJob(base);
    expect(out.arrivalTime).toBeNull();
    expect(out.depositsTotal).toBeNull();
  });
});
