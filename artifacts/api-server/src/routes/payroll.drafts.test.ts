import { describe, it, expect, beforeEach, vi } from "vitest";
import express, { type Express, type Request, type Response, type NextFunction } from "express";
import request from "supertest";

vi.mock("@workspace/db", async () => {
  const actual = await vi.importActual<typeof import("@workspace/db")>("@workspace/db");
  const { mockDb } = await import("../test/dbMock");
  return { ...actual, db: mockDb };
});

// The publish flow renders a PDF and uploads it to Drive. Stub both so the
// test never touches PDFKit or the real Google Drive client.
vi.mock("../lib/payrollPdf", () => ({
  generatePayrollPdf: vi.fn(async () => Buffer.from("pdf")),
}));
vi.mock("../lib/googleDrive", () => ({
  uploadFileToPayrollFolder: vi.fn(async () => ({ driveFileId: "drive-1", webViewLink: "https://drive/1" })),
}));

import payrollRouter from "./payroll";
import { uploadFileToPayrollFolder } from "../lib/googleDrive";
import { generatePayrollPdf } from "../lib/payrollPdf";
import { queueDbResults, resetDbQueue, dbOperations } from "../test/dbMock";

const uploadMock = vi.mocked(uploadFileToPayrollFolder);
const pdfMock = vi.mocked(generatePayrollPdf);

function buildApp(): Express {
  const app = express();
  app.use(express.json());
  app.use((req: Request, _res: Response, next: NextFunction) => {
    // Admin context (id must NOT start with "worker:" to pass requireAdmin).
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (req as any).user = { companyId: 42, id: "admin-1" };
    next();
  });
  app.use(payrollRouter);
  return app;
}

describe("Payroll drafts", () => {
  let app: Express;

  beforeEach(() => {
    resetDbQueue();
    uploadMock.mockClear();
    pdfMock.mockClear();
    app = buildApp();
  });

  it("GET /payroll/drafts returns draft rows", async () => {
    queueDbResults([
      { id: 1, workerId: 5, workerName: "Worker Five", classification: "w2", hours: "8.00", hourlyRate: "30.00", gross: "240.00", net: "200.00", federalAmount: "24.00", stateAmount: "0", socialSecurityAmount: "0", medicareAmount: "0", federalWithholdingPercent: "10.00", notes: null, payDate: "2026-07-01", createdAt: new Date().toISOString() },
    ]);
    const res = await request(app).get("/payroll/drafts");
    expect(res.status).toBe(200);
    expect(res.body.drafts).toHaveLength(1);
    expect(res.body.drafts[0].workerName).toBe("Worker Five");
  });

  it("POST /payroll/drafts/generate sums planned hours per W2 worker and skips workers missing a rate", async () => {
    queueDbResults(
      // 1) assignments joined workers: worker 5 twice (8 + 4 = 12h), worker 6 has no rate
      [
        { workerId: 5, workerName: "Worker Five", classification: "w2", hourlyRate: "30", federalWithholdingPercent: "10", plannedHours: "8" },
        { workerId: 5, workerName: "Worker Five", classification: "w2", hourlyRate: "30", federalWithholdingPercent: "10", plannedHours: "4" },
        { workerId: 6, workerName: "Worker Six", classification: "w2", hourlyRate: null, federalWithholdingPercent: "10", plannedHours: "5" },
      ],
      // 2) existing drafts: none
      [],
      // 3) insert for worker 5
      [],
    );
    const res = await request(app).post("/payroll/drafts/generate").send({});
    expect(res.status).toBe(200);
    expect(res.body.created).toBe(1);
    expect(res.body.skipped).toEqual(["Worker Six"]);

    // Verify the inserted draft was for the summed 12 hours at status "draft".
    const insertOp = dbOperations.find((o) => o.method === "insert");
    expect(insertOp).toBeTruthy();
    const values = insertOp?.valuesArgs?.[0] as Record<string, unknown>;
    expect(values.hours).toBe("12");
    expect(values.gross).toBe("360");
    expect(values.status).toBe("draft");
    expect(values.workerId).toBe(5);
  });

  it("POST /payroll/drafts/generate skips workers who already have a draft", async () => {
    queueDbResults(
      [{ workerId: 5, workerName: "Worker Five", classification: "w2", hourlyRate: "30", federalWithholdingPercent: "10", plannedHours: "8" }],
      // existing draft already exists for worker 5
      [{ workerId: 5 }],
    );
    const res = await request(app).post("/payroll/drafts/generate").send({});
    expect(res.status).toBe(200);
    expect(res.body.created).toBe(0);
    expect(dbOperations.find((o) => o.method === "insert")).toBeUndefined();
  });

  it("PUT /payroll/drafts/:id recomputes withholding for the new hours", async () => {
    queueDbResults(
      // load draft
      [{ id: 3, companyId: 42, workerId: 5, status: "draft", hourlyRate: "30", federalWithholdingPercent: "10", payDate: "2026-07-01", notes: null }],
      // update returning
      [{ id: 3, hours: "10.00", gross: "300.00", net: "250.00" }],
    );
    const res = await request(app).put("/payroll/drafts/3").send({ hours: 10 });
    expect(res.status).toBe(200);
    expect(res.body.draft.id).toBe(3);
    const updateOp = dbOperations.find((o) => o.method === "update");
    const setArgs = updateOp?.setArgs?.[0] as Record<string, unknown>;
    expect(setArgs.hours).toBe("10");
    expect(setArgs.gross).toBe("300");
  });

  it("PUT /payroll/drafts/:id 404s when the draft does not exist", async () => {
    queueDbResults([]); // no draft found
    const res = await request(app).put("/payroll/drafts/999").send({ hours: 5 });
    expect(res.status).toBe(404);
  });

  it("DELETE /payroll/drafts/:id discards the draft", async () => {
    queueDbResults([{ id: 7 }]); // delete returning
    const res = await request(app).delete("/payroll/drafts/7");
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
  });

  it("DELETE /payroll/drafts/:id 404s when nothing was deleted", async () => {
    queueDbResults([]); // delete returning empty
    const res = await request(app).delete("/payroll/drafts/7");
    expect(res.status).toBe(404);
  });

  it("POST /payroll/drafts/:id/publish generates a PDF, uploads it, and flips the row to published", async () => {
    queueDbResults(
      // 1) load draft
      [{ id: 9, companyId: 42, workerId: 5, status: "draft", payDate: "2026-07-01", hours: "8.00", hourlyRate: "30.00", gross: "240.00", federalAmount: "24.00", stateAmount: "0", socialSecurityAmount: "0", medicareAmount: "0", net: "216.00", federalWithholdingPercent: "10.00", notes: null }],
      // 2) load worker
      [{ name: "Worker Five", email: "w5@example.com" }],
      // 3) update returning
      [{ id: 9, status: "published", driveFileId: "drive-1" }],
    );
    const res = await request(app).post("/payroll/drafts/9/publish").send({});
    expect(res.status).toBe(200);
    expect(pdfMock).toHaveBeenCalledOnce();
    expect(uploadMock).toHaveBeenCalledOnce();
    expect(res.body.run.status).toBe("published");
    const updateOp = dbOperations.find((o) => o.method === "update");
    const setArgs = updateOp?.setArgs?.[0] as Record<string, unknown>;
    expect(setArgs.status).toBe("published");
    expect(setArgs.driveFileId).toBe("drive-1");
  });

  it("POST /payroll/drafts/:id/publish 409s if the row is no longer a draft after upload (concurrent finalize)", async () => {
    queueDbResults(
      [{ id: 9, companyId: 42, workerId: 5, status: "draft", payDate: "2026-07-01", hours: "8.00", hourlyRate: "30.00", gross: "240.00", federalAmount: "24.00", stateAmount: "0", socialSecurityAmount: "0", medicareAmount: "0", net: "216.00", federalWithholdingPercent: "10.00", notes: null }],
      [{ name: "Worker Five", email: "w5@example.com" }],
      // update returning nothing → row already published/removed by another admin
      [],
    );
    const res = await request(app).post("/payroll/drafts/9/publish").send({});
    expect(res.status).toBe(409);
  });

  it("GET /payroll/summary filters to published runs only (drafts excluded from KPIs)", async () => {
    queueDbResults(
      [{ gross: "1000", net: "800", count: "3" }], // ytd
      [{ gross: "500", net: "400", count: "1" }], // month
    );
    const res = await request(app).get("/payroll/summary");
    expect(res.status).toBe(200);
    // Both aggregate queries must carry a status='published' predicate.
    const selectOps = dbOperations.filter((o) => o.method === "select");
    expect(selectOps).toHaveLength(2);
    // The where clause is a drizzle SQL object; walk its queryChunks looking
    // for the literal 'published' predicate (avoids circular JSON.stringify).
    const hasPublished = (arg: unknown): boolean => {
      const chunks = (arg as { queryChunks?: unknown[] })?.queryChunks ?? [];
      return chunks.some((c) => {
        const val = (c as { value?: unknown })?.value;
        const text = Array.isArray(val) ? val.join("") : String(val ?? "");
        return text.includes("published");
      });
    };
    for (const op of selectOps) {
      expect((op.whereArgs ?? []).some(hasPublished)).toBe(true);
    }
  });

  it("POST /payroll/drafts/:id/publish keeps the draft when the Drive upload fails (502)", async () => {
    uploadMock.mockRejectedValueOnce(new Error("drive down"));
    queueDbResults(
      [{ id: 9, companyId: 42, workerId: 5, status: "draft", payDate: "2026-07-01", hours: "8.00", hourlyRate: "30.00", gross: "240.00", federalAmount: "24.00", stateAmount: "0", socialSecurityAmount: "0", medicareAmount: "0", net: "216.00", federalWithholdingPercent: "10.00", notes: null }],
      [{ name: "Worker Five", email: "w5@example.com" }],
    );
    const res = await request(app).post("/payroll/drafts/9/publish").send({});
    expect(res.status).toBe(502);
    // No UPDATE should have run — the draft stays a draft.
    expect(dbOperations.find((o) => o.method === "update")).toBeUndefined();
  });
});
