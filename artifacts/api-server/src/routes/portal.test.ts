import { describe, it, expect, beforeEach, vi } from "vitest";
import express, { type Express } from "express";
import request from "supertest";

vi.mock("@workspace/db", async () => {
  const actual = await vi.importActual<typeof import("@workspace/db")>("@workspace/db");
  const { mockDb } = await import("../test/dbMock");
  return { ...actual, db: mockDb };
});

import portalRouter from "./portal";
import { queueDbResults, resetDbQueue } from "../test/dbMock";

function buildApp(): Express {
  const app = express();
  app.use(express.json());
  app.use(portalRouter);
  return app;
}

const CLIENT = {
  id: 9,
  companyId: 42,
  firstName: "Test",
  lastName: "Convert",
  company: null,
  email: "t@example.com",
  phone: null,
  portalToken: "tok-portal",
};

// Queue order for GET /portal/:token (each db.select() shifts one result):
// 1. client by token
// 2. invoices
// 3. schedule (booked dates)
// 4. jobs for client
// 5. deposit sums          (only when jobs exist)
// 6. published estimates
// 7. pending signing tokens (only when unsigned estimates exist)
// 8. job photos            (only when jobs exist)

describe("GET /portal/:token", () => {
  let app: Express;

  beforeEach(() => {
    resetDbQueue();
    app = buildApp();
  });

  it("returns 404 for an unknown token", async () => {
    queueDbResults([]);
    const res = await request(app).get("/portal/nope");
    expect(res.status).toBe(404);
  });

  it("returns quotes with signed parsing and exposes pending signing tokens only for unsigned ones", async () => {
    queueDbResults([CLIENT]); // client
    queueDbResults([]); // invoices
    queueDbResults([]); // schedule
    queueDbResults([]); // jobs (none → no deposit sums, no photos queries)
    queueDbResults([
      { id: 7, estimateNumber: "4386", title: "Concrete", total: "5000.00", notes: JSON.stringify({ _quoteData: {} }), createdAt: new Date("2026-08-01") },
      { id: 8, estimateNumber: "4387", title: "Patio", total: "3000.00", notes: JSON.stringify({ _quoteData: { clientSignature: "data:image/png;base64,x", clientSignedAt: "2026-08-02T00:00:00Z" } }), createdAt: new Date("2026-08-02") },
    ]); // estimates
    queueDbResults([{ token: "sign-tok-7", documentId: 7, createdAt: new Date() }]); // pending tokens (only unsigned id 7)

    const res = await request(app).get("/portal/tok-portal");
    expect(res.status).toBe(200);
    const q7 = res.body.quotes.find((q: { id: number }) => q.id === 7);
    const q8 = res.body.quotes.find((q: { id: number }) => q.id === 8);
    expect(q7.signed).toBe(false);
    expect(q7.signToken).toBe("sign-tok-7");
    expect(q8.signed).toBe(true);
    expect(q8.signedAt).toBe("2026-08-02T00:00:00Z");
    expect(q8.signToken).toBeNull();
  });

  async function jobsResponse(job: Record<string, unknown>, depositSum: number | null) {
    queueDbResults([CLIENT]); // client
    queueDbResults([]); // invoices
    queueDbResults([]); // schedule
    queueDbResults([{ id: 11, title: "Job", status: "scheduled", startDate: "2026-09-01", depositLink: "https://pay.example/d", depositPaidOverride: null, totalValue: null, ...job }]); // jobs
    queueDbResults(depositSum == null ? [] : [{ jobId: 11, total: String(depositSum) }]); // deposit sums
    queueDbResults([]); // estimates
    queueDbResults([]); // photos
    const res = await request(app).get("/portal/tok-portal");
    expect(res.status).toBe(200);
    return res.body.jobs[0];
  }

  it("deposit override true wins even with zero deposits", async () => {
    const job = await jobsResponse({ depositPaidOverride: true, totalValue: "1000.00" }, null);
    expect(job.depositPaid).toBe(true);
    expect(job.depositLink).toBeNull();
  });

  it("deposit override false wins even when the threshold is met", async () => {
    const job = await jobsResponse({ depositPaidOverride: false, totalValue: "1000.00" }, 900);
    expect(job.depositPaid).toBe(false);
    expect(job.depositLink).toBe("https://pay.example/d");
  });

  it("auto-paid when deposits reach 25% of the quote total", async () => {
    const job = await jobsResponse({ totalValue: "1000.00" }, 250);
    expect(job.depositPaid).toBe(true);
    expect(job.depositLink).toBeNull();
  });

  it("not auto-paid below the 25% threshold", async () => {
    const job = await jobsResponse({ totalValue: "1000.00" }, 249);
    expect(job.depositPaid).toBe(false);
    expect(job.depositLink).toBe("https://pay.example/d");
  });

  it("missing quote total: any recorded deposit counts as paid (RTP fallback rule)", async () => {
    const job = await jobsResponse({ totalValue: null }, 50);
    expect(job.depositPaid).toBe(true);
    expect(job.depositLink).toBeNull();
  });

  it("missing quote total and no deposits: unpaid, link exposed", async () => {
    const job = await jobsResponse({ totalValue: null }, null);
    expect(job.depositPaid).toBe(false);
    expect(job.depositLink).toBe("https://pay.example/d");
  });
});
