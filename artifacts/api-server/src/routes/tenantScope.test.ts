// Regression tests for cross-company data leaks found in the Dec 2026 review.
//
// drizzle's `.where()` REPLACES any earlier condition on the same builder,
// so `query.where(companyScope).$dynamic(); query = query.where(status)`
// silently dropped the company filter. These tests render the FINAL where
// clause each list query sends and assert it is still company-scoped.
import { describe, it, expect, beforeEach, vi } from "vitest";
import express, { type Express, type Request, type Response, type NextFunction } from "express";
import request from "supertest";
import { PgDialect } from "drizzle-orm/pg-core";

vi.mock("@workspace/db", async () => {
  const actual = await vi.importActual<typeof import("@workspace/db")>("@workspace/db");
  const { mockDb } = await import("../test/dbMock");
  return { ...actual, db: mockDb };
});
vi.mock("../lib/googleDrive", () => ({
  getJobFolderId: vi.fn(async () => "folder-id"),
  uploadFileToJobFolder: vi.fn(async () => ({ driveFileId: "drive-id", webViewLink: "" })),
  findFileInFolder: vi.fn(async () => null),
  deleteFileFromDrive: vi.fn(async () => undefined),
}));
vi.mock("../lib/googleReviewEmail", () => ({
  GOOGLE_REVIEW_LINK: "https://example.test/review",
  sendGoogleReviewEmail: vi.fn(async () => true),
}));
vi.mock("../lib/tenantGuard", () => ({
  validateClientOwnership: vi.fn(async () => true),
  validateJobOwnership: vi.fn(async () => true),
}));
vi.mock("../lib/outlookClient", () => ({
  sendOutlookEmail: vi.fn(async () => undefined),
}));
vi.mock("../lib/companyEmail", () => ({
  getCompanyEmailIdentity: vi.fn(async () => ({ email: "office@company.test" })),
}));
vi.mock("../lib/companyIdentity", () => ({
  getCompanyIdentity: vi.fn(async () => ({ name: "Co", phone: "", website: "", address: "", email: "office@company.test" })),
}));

import invoicesRouter from "./invoices";
import estimatesRouter from "./estimates";
import clientsRouter from "./clients";
import remindersRouter from "./reminders";
import { invoicesTable, estimatesTable, clientsTable, scheduleTable } from "@workspace/db";
import { queueDbResults, resetDbQueue, dbOperations } from "../test/dbMock";
import { sendOutlookEmail } from "../lib/outlookClient";

const COMPANY = 42;
const dialect = new PgDialect();

function buildApp(router: express.Router): Express {
  const app = express();
  app.use(express.json());
  app.use((req: Request, _res: Response, next: NextFunction) => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (req as any).user = { id: "admin-1", companyId: COMPANY };
    next();
  });
  app.use(router);
  return app;
}

/** Render the LAST .where() applied to the first select on `table`. */
function finalWhere(table: unknown): { sql: string; params: unknown[] } {
  const op = dbOperations.find((o) => o.method === "select" && o.table === table);
  expect(op, "expected a select on the table").toBeTruthy();
  const args = op!.whereArgs ?? [];
  expect(args.length).toBeGreaterThan(0);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const q = dialect.sqlToQuery(args[args.length - 1] as any);
  return { sql: q.sql, params: q.params };
}

function expectCompanyScoped(w: { sql: string; params: unknown[] }, col: string) {
  expect(w.sql).toContain(`"${col}"."company_id" = `);
  expect(w.params).toContain(COMPANY);
}

beforeEach(() => {
  resetDbQueue();
  dbOperations.length = 0;
  vi.mocked(sendOutlookEmail).mockClear();
});

describe("list endpoints keep the company scope when filters are applied", () => {
  it("GET /invoices?status=&clientId= stays scoped to the caller's company", async () => {
    queueDbResults([]);
    await request(buildApp(invoicesRouter)).get("/invoices?status=paid&clientId=7");
    const w = finalWhere(invoicesTable);
    expectCompanyScoped(w, "invoices");
    expect(w.params).toEqual(expect.arrayContaining([COMPANY, "paid", 7]));
  });

  it("GET /estimates?status=&clientId= stays scoped to the caller's company", async () => {
    queueDbResults([]);
    await request(buildApp(estimatesRouter)).get("/estimates?status=draft&clientId=7");
    const w = finalWhere(estimatesTable);
    expectCompanyScoped(w, "estimates");
    expect(w.params).toEqual(expect.arrayContaining([COMPANY, "draft", 7]));
  });

  it("GET /clients?search=&status= applies BOTH filters (status used to drop search)", async () => {
    // rcc-number lead lookup, then the clients list
    queueDbResults([], []);
    await request(buildApp(clientsRouter)).get("/clients?search=smith&status=active");
    const w = finalWhere(clientsTable);
    expectCompanyScoped(w, "clients");
    expect(w.params).toContain("active");
    expect(w.params).toContain("%smith%");
  });
});

describe("POST /reminders/send only acts on the caller's own records", () => {
  it("does not email about another company's invoice", async () => {
    queueDbResults([]); // invoice lookup scoped to company → not found
    const res = await request(buildApp(remindersRouter))
      .post("/reminders/send")
      .send({ type: "invoice", id: 999, target: "both" });
    expect(res.status).toBe(404);
    expectCompanyScoped(finalWhere(invoicesTable), "invoices");
    expect(vi.mocked(sendOutlookEmail)).not.toHaveBeenCalled();
  });

  it("does not email about another company's schedule entry", async () => {
    queueDbResults([]);
    const res = await request(buildApp(remindersRouter))
      .post("/reminders/send")
      .send({ type: "job", id: 999, target: "both" });
    expect(res.status).toBe(404);
    expectCompanyScoped(finalWhere(scheduleTable), "schedule");
    expect(vi.mocked(sendOutlookEmail)).not.toHaveBeenCalled();
  });
});
