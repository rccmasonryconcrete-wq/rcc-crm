import { describe, it, expect, beforeEach, vi } from "vitest";
import express, { type Express, type Request, type Response, type NextFunction } from "express";
import request from "supertest";

vi.mock("@workspace/db", async () => {
  const actual = await vi.importActual<typeof import("@workspace/db")>("@workspace/db");
  const { mockDb } = await import("../test/dbMock");
  return { ...actual, db: mockDb };
});

// notify-client-arrival never touches crew assignments, but jobs.ts imports
// getLeadAssignmentsMap at module scope — mock it to keep the dbMock queue
// focused on the queries the endpoint itself issues.
const assignmentsMapMock = vi.hoisted(() => vi.fn());
vi.mock("./leads", () => ({
  getLeadAssignmentsMap: assignmentsMapMock,
}));

const sendEmailMock = vi.hoisted(() => vi.fn(async (_opts?: unknown) => undefined));
vi.mock("../lib/outlookClient", () => ({
  sendOutlookEmail: sendEmailMock,
}));

vi.mock("../lib/companyEmail", () => ({
  getCompanyEmailIdentity: vi.fn(async () => ({ email: "office@rcc.test", displayName: "RCC Masonry" })),
}));

import jobsRouter from "./jobs";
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

function noAuthApp(): Express {
  const app = express();
  app.use(express.json());
  app.use(jobsRouter);
  return app;
}

const JOB = {
  id: 100,
  title: "Patio install",
  address: "123 Main St",
  arrivalTime: "08:00",
  clientId: 7,
};

const LEAD = { id: 10, email: "lead@example.com" };

beforeEach(() => {
  resetDbQueue();
  dbOperations.length = 0;
  sendEmailMock.mockClear();
  assignmentsMapMock.mockReset();
});

describe("POST /jobs/:id/notify-client-arrival", () => {
  it("rejects requests without a company context", async () => {
    const res = await request(noAuthApp()).post("/jobs/100/notify-client-arrival");
    expect(res.status).toBe(401);
    expect(sendEmailMock).not.toHaveBeenCalled();
  });

  it("400s on a non-numeric job id", async () => {
    const res = await request(buildApp()).post("/jobs/abc/notify-client-arrival");
    expect(res.status).toBe(400);
    expect(sendEmailMock).not.toHaveBeenCalled();
  });

  it("404s when the job doesn't exist for this company", async () => {
    queueDbResults([]); // job select
    const res = await request(buildApp()).post("/jobs/100/notify-client-arrival");
    expect(res.status).toBe(404);
    expect(sendEmailMock).not.toHaveBeenCalled();
  });

  it("400s when the job has no arrival time yet", async () => {
    queueDbResults([{ ...JOB, arrivalTime: null }]);
    const res = await request(buildApp()).post("/jobs/100/notify-client-arrival");
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/set the arrival time/i);
    expect(sendEmailMock).not.toHaveBeenCalled();
  });

  it("400s when neither the client nor the lead has an email", async () => {
    queueDbResults(
      [JOB],
      [{ firstName: "Jane", email: null }], // client without email
      [{ ...LEAD, email: "  " }], // lead fallback also blank
    );
    const res = await request(buildApp()).post("/jobs/100/notify-client-arrival");
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/no client email/i);
    expect(sendEmailMock).not.toHaveBeenCalled();
  });

  it("falls back to the linked lead's email when the client record has none", async () => {
    queueDbResults(
      [JOB],
      [{ firstName: "Jane", email: "" }],
      [LEAD], // lead fallback supplies the email
      [], // update jobs
    );
    const res = await request(buildApp()).post("/jobs/100/notify-client-arrival");
    expect(res.status).toBe(200);
    const call = sendEmailMock.mock.calls[0][0] as unknown as Record<string, unknown>;
    expect(call.to).toBe("lead@example.com");
  });

  it("emails the client the arrival time and stamps arrivalNotifiedAt", async () => {
    queueDbResults(
      [JOB],
      [{ firstName: "Jane", email: "jane@example.com" }],
      [], // update jobs
    );
    const res = await request(buildApp()).post("/jobs/100/notify-client-arrival");
    expect(res.status).toBe(200);
    expect(typeof res.body.arrivalNotifiedAt).toBe("string");
    expect(new Date(res.body.arrivalNotifiedAt).toString()).not.toBe("Invalid Date");

    expect(sendEmailMock).toHaveBeenCalledTimes(1);
    const call = sendEmailMock.mock.calls[0][0] as unknown as Record<string, unknown>;
    expect(call.to).toBe("jane@example.com");
    expect(call.companyId).toBe(COMPANY_ID);
    const html = String(call.html);
    expect(html).toContain("Jane");
    // "08:00" (24h stored form) renders as 8:00 AM in the email.
    expect(html).toContain("8:00 AM");
    expect(html).toContain("Patio install");
    expect(html).toContain("123 Main St");

    // Stamp lands on the jobs table WITHOUT touching updated_at (would
    // invalidate open optimistic-concurrency tokens).
    const update = dbOperations.find((op) => op.method === "update");
    expect(update?.table).toBe(jobsTable);
    const set = (update?.setArgs?.[0] ?? {}) as Record<string, unknown>;
    expect(set.arrivalNotifiedAt).toBeInstanceOf(Date);
    expect(set).not.toHaveProperty("updatedAt");
  });

  it("renders an afternoon time with a PM suffix", async () => {
    queueDbResults(
      [{ ...JOB, arrivalTime: "13:30" }],
      [{ firstName: "Jane", email: "jane@example.com" }],
      [],
    );
    const res = await request(buildApp()).post("/jobs/100/notify-client-arrival");
    expect(res.status).toBe(200);
    const html = String((sendEmailMock.mock.calls[0][0] as unknown as Record<string, unknown>).html);
    expect(html).toContain("1:30 PM");
  });

  it("escapes admin-entered values in the email HTML", async () => {
    queueDbResults(
      [{ ...JOB, title: "<script>alert(1)</script>", address: "1 & 2 <Oak>" }],
      [{ firstName: "Jane", email: "jane@example.com" }],
      [],
    );
    const res = await request(buildApp()).post("/jobs/100/notify-client-arrival");
    expect(res.status).toBe(200);
    const html = String((sendEmailMock.mock.calls[0][0] as unknown as Record<string, unknown>).html);
    expect(html).not.toContain("<script>");
    expect(html).toContain("&lt;script&gt;");
    expect(html).toContain("1 &amp; 2 &lt;Oak&gt;");
  });
});
