// Regression: admin-only routers used a bare `router.use(requireAdmin)`.
// Every router is mounted at /api, so that guard ran for EVERY request that
// passed through the router — locking PM/foreman worker tokens out of every
// route mounted after it (documents, permits, notifications, RTP, ...).
import { describe, it, expect, vi } from "vitest";
import express, { type Request, type Response, type NextFunction } from "express";
import request from "supertest";

vi.mock("@workspace/db", async () => {
  const actual = await vi.importActual<typeof import("@workspace/db")>("@workspace/db");
  const { mockDb } = await import("../test/dbMock");
  return { ...actual, db: mockDb };
});
vi.mock("../lib/googleDrive", () => ({}));
vi.mock("../lib/outlookClient", () => ({ sendOutlookEmail: vi.fn() }));

import bookkeepingRouter from "./bookkeeping";
import accountingRouter from "./accounting";
import taxInfoRouter from "./tax-info";
import payrollRouter from "./payroll";
import certifiedPayrollRouter from "./certified-payroll";

function app(user: Record<string, unknown>) {
  const a = express();
  a.use((req: Request, _res: Response, next: NextFunction) => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (req as any).user = user;
    next();
  });
  for (const r of [bookkeepingRouter, accountingRouter, taxInfoRouter, payrollRouter, certifiedPayrollRouter]) a.use(r);
  a.get("/documents/ping", (_req, res) => { res.json({ ok: true }); });
  return a;
}

const foreman = { id: "worker:5", companyId: 1, isWorkerToken: true };

describe("admin-only routers do not block unrelated routes", () => {
  it("a foreman can reach a route mounted after the admin-only routers", async () => {
    const res = await request(app(foreman)).get("/documents/ping");
    expect(res.status).toBe(200);
  });

  it.each(["/bookkeeping", "/accounting/pl-reports", "/accounting/tax-info", "/payroll/runs", "/certified-payroll/company-settings", "/jobs/3/certified-payroll"])(
    "a foreman is still refused on %s",
    async (path) => {
      const res = await request(app(foreman)).get(path);
      expect(res.status).toBe(403);
    },
  );
});
