import { describe, it, expect, beforeEach, vi } from "vitest";
import express, { type Express, type Request, type Response, type NextFunction } from "express";
import request from "supertest";

vi.mock("@workspace/db", async () => {
  const actual = await vi.importActual<typeof import("@workspace/db")>("@workspace/db");
  const { mockDb } = await import("../test/dbMock");
  return { ...actual, db: mockDb };
});

// The checklist endpoints resolve the assigned crew via getLeadAssignmentsMap
// (shared with the jobs list). Mocking it keeps the dbMock queue focused on
// the queries the endpoints themselves issue.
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
  startDate: "2026-08-20",
  clientId: 7,
};

const LEAD = { id: 10, email: "lead@example.com", payout: "1500.00", estimatedValue: "4000.00" };

function assignments(rows: Array<{ workerId: number; workerName: string | null; isPrimary: boolean }>) {
  assignmentsMapMock.mockResolvedValueOnce(new Map([[LEAD.id, rows]]));
}

beforeEach(() => {
  resetDbQueue();
  dbOperations.length = 0;
  sendEmailMock.mockClear();
  assignmentsMapMock.mockReset();
});

describe("POST /jobs/:id/share-pay-sheet", () => {
  it("rejects requests without a company context", async () => {
    const res = await request(noAuthApp()).post("/jobs/100/share-pay-sheet");
    expect(res.status).toBe(401);
    expect(sendEmailMock).not.toHaveBeenCalled();
  });

  it("404s when the job doesn't exist for this company", async () => {
    queueDbResults([]); // job select
    const res = await request(buildApp()).post("/jobs/100/share-pay-sheet");
    expect(res.status).toBe(404);
    expect(sendEmailMock).not.toHaveBeenCalled();
  });

  it("400s when no contractor is assigned to the linked lead", async () => {
    queueDbResults([JOB], [LEAD]); // job, lead
    assignments([]);
    const res = await request(buildApp()).post("/jobs/100/share-pay-sheet");
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/assign a contractor/i);
    expect(sendEmailMock).not.toHaveBeenCalled();
  });

  it("400s when there is no lead linked to the job's client at all", async () => {
    queueDbResults([JOB], []); // job, no lead
    const res = await request(buildApp()).post("/jobs/100/share-pay-sheet");
    expect(res.status).toBe(400);
    expect(sendEmailMock).not.toHaveBeenCalled();
  });

  it("400s when the assigned contractor has a blank email", async () => {
    queueDbResults([JOB], [LEAD], [{ id: 5, name: "Sam Mason", email: "   " }]);
    assignments([{ workerId: 5, workerName: "Sam Mason", isPrimary: true }]);
    const res = await request(buildApp()).post("/jobs/100/share-pay-sheet");
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/no email/i);
    expect(sendEmailMock).not.toHaveBeenCalled();
  });

  it("emails the PRIMARY contractor their payout and stamps subPaySheetSharedAt", async () => {
    queueDbResults(
      [JOB],
      [LEAD],
      [{ id: 6, name: "Pat Primary", email: "pat@example.com" }], // worker select
      [], // update jobs
    );
    // Two workers assigned; the primary (second in the list) must win.
    assignments([
      { workerId: 5, workerName: "Sam Helper", isPrimary: false },
      { workerId: 6, workerName: "Pat Primary", isPrimary: true },
    ]);

    const res = await request(buildApp()).post("/jobs/100/share-pay-sheet");
    expect(res.status).toBe(200);
    expect(typeof res.body.subPaySheetSharedAt).toBe("string");
    expect(new Date(res.body.subPaySheetSharedAt).toString()).not.toBe("Invalid Date");

    expect(sendEmailMock).toHaveBeenCalledTimes(1);
    const call = sendEmailMock.mock.calls[0][0] as unknown as Record<string, unknown>;
    expect(call.to).toBe("pat@example.com");
    expect(call.subject).toContain("Patio install");
    expect(call.companyId).toBe(COMPANY_ID);
    const html = String(call.html);
    // Explicit lead payout wins over the suggested 61% of estimated value.
    expect(html).toContain("$1,500.00");
    expect(html).toContain("August 20, 2026");
    expect(html).toContain("123 Main St");

    // Stamp lands on the jobs table WITHOUT touching updated_at (would
    // invalidate open optimistic-concurrency tokens).
    const update = dbOperations.find((op) => op.method === "update");
    expect(update?.table).toBe(jobsTable);
    const set = (update?.setArgs?.[0] ?? {}) as Record<string, unknown>;
    expect(set.subPaySheetSharedAt).toBeInstanceOf(Date);
    expect(set).not.toHaveProperty("updatedAt");
  });

  it("escapes admin-entered values in the email HTML", async () => {
    queueDbResults(
      [{ ...JOB, title: "<script>alert(1)</script>", address: "1 & 2 <Oak>" }],
      [LEAD],
      [{ id: 6, name: "Pat", email: "pat@example.com" }],
      [],
    );
    assignments([{ workerId: 6, workerName: "Pat", isPrimary: true }]);
    const res = await request(buildApp()).post("/jobs/100/share-pay-sheet");
    expect(res.status).toBe(200);
    const html = String((sendEmailMock.mock.calls[0][0] as unknown as Record<string, unknown>).html);
    expect(html).not.toContain("<script>");
    expect(html).toContain("&lt;script&gt;");
    expect(html).toContain("1 &amp; 2 &lt;Oak&gt;");
  });
});

describe("POST /jobs/:id/notify-client-schedule", () => {
  it("rejects requests without a company context", async () => {
    const res = await request(noAuthApp()).post("/jobs/100/notify-client-schedule");
    expect(res.status).toBe(401);
  });

  it("400s when the job has no start date yet", async () => {
    queueDbResults([{ ...JOB, startDate: null }]);
    const res = await request(buildApp()).post("/jobs/100/notify-client-schedule");
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/schedule the job/i);
    expect(sendEmailMock).not.toHaveBeenCalled();
  });

  it("400s when neither the client nor the lead has an email", async () => {
    queueDbResults(
      [JOB],
      [{ firstName: "Jane", email: null }], // client without email
      [{ ...LEAD, email: "  " }], // lead fallback also blank
    );
    const res = await request(buildApp()).post("/jobs/100/notify-client-schedule");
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
    const res = await request(buildApp()).post("/jobs/100/notify-client-schedule");
    expect(res.status).toBe(200);
    const call = sendEmailMock.mock.calls[0][0] as unknown as Record<string, unknown>;
    expect(call.to).toBe("lead@example.com");
  });

  it("emails the client the scheduled date and stamps clientScheduleNotifiedAt", async () => {
    queueDbResults(
      [JOB],
      [{ firstName: "Jane", email: "jane@example.com" }],
      [], // update jobs
    );
    const res = await request(buildApp()).post("/jobs/100/notify-client-schedule");
    expect(res.status).toBe(200);
    expect(typeof res.body.clientScheduleNotifiedAt).toBe("string");

    expect(sendEmailMock).toHaveBeenCalledTimes(1);
    const call = sendEmailMock.mock.calls[0][0] as unknown as Record<string, unknown>;
    expect(call.to).toBe("jane@example.com");
    expect(call.companyId).toBe(COMPANY_ID);
    const html = String(call.html);
    expect(html).toContain("Jane");
    expect(html).toContain("August 20, 2026");
    expect(html).toContain("Patio install");

    const update = dbOperations.find((op) => op.method === "update");
    expect(update?.table).toBe(jobsTable);
    const set = (update?.setArgs?.[0] ?? {}) as Record<string, unknown>;
    expect(set.clientScheduleNotifiedAt).toBeInstanceOf(Date);
    expect(set).not.toHaveProperty("updatedAt");
  });
});
