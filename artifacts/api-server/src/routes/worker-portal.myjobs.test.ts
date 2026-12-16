import { describe, it, expect, beforeEach, vi } from "vitest";
import express, { type Express } from "express";
import request from "supertest";

vi.mock("@workspace/db", async () => {
  const actual = await vi.importActual<typeof import("@workspace/db")>("@workspace/db");
  const { mockDb } = await import("../test/dbMock");
  return { ...actual, db: mockDb };
});

vi.mock("../lib/googleDrive", () => ({
  getJobFolderId: vi.fn(async () => "folder-id"),
  uploadFileToDrive: vi.fn(async () => ({ driveFileId: "drive-id-xyz", webViewLink: "" })),
  uploadFileToJobFolder: vi.fn(async () => ({ driveFileId: "drive-id-xyz", webViewLink: "" })),
  deleteFileFromDrive: vi.fn(async () => undefined),
  downloadFileFromDrive: vi.fn(async () => ({
    stream: new ReadableStream<Uint8Array>({
      start(c) { c.enqueue(new Uint8Array([1, 2, 3])); c.close(); },
    }),
    mimeType: "application/pdf",
    size: "3",
  })),
}));

vi.mock("../lib/invoiceNumber", () => ({
  nextInvoiceNumber: vi.fn(async () => "INV-0042"),
}));

import workerPortalRouter from "./worker-portal";
import { queueDbResults, resetDbQueue } from "../test/dbMock";

// The company's sub payout percent is looked up with an extra DB read; stub it
// so the queued fake DB results in this file stay in order.
vi.mock("../lib/payout", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/payout")>()),
  getCompanySubPayoutPercent: async () => 61,
}));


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

// Row shape returned by the my-jobs list select (leads ⋈ assignments ⋈
// latest-job-per-client subquery).
function myJobRow(overrides: Record<string, unknown> = {}) {
  return {
    leadId: 1,
    firstName: "Ana",
    lastName: "García",
    rccNumber: "RCC-1001",
    address: "123 Main St",
    projectType: "concrete",
    projectedStartDate: "2026-08-10",
    stage: "scheduled",
    estimatedValue: "1000",
    storedPayout: null,
    updatedAt: new Date("2026-08-01T12:00:00.000Z"),
    isPrimary: true,
    jobId: 7,
    jobTitle: "Patio install",
    jobStatus: "active",
    startDate: "2026-08-12",
    endDate: null,
    ...overrides,
  };
}

describe("GET /worker-portal/my-jobs", () => {
  let app: Express;

  beforeEach(() => {
    resetDbQueue();
    app = buildApp();
  });

  it("401 without a worker token", async () => {
    const res = await request(app).get("/worker-portal/my-jobs");
    expect(res.status).toBe(401);
  });

  it("lists jobs across ALL stages, with payout only for primary rows", async () => {
    queueDbResults(
      // 1) resolveWorkerFromToken
      [workerRow],
      // 2) leads ⋈ assignments ⋈ latest job — the QueryBuilder subquery
      //    must NOT consume a queue entry, so this is the second select.
      [
        myJobRow({ leadId: 1, stage: "scheduled", isPrimary: true, jobId: 7 }),
        myJobRow({ leadId: 2, stage: "completed", isPrimary: false, jobId: 8, firstName: "Bob", lastName: "Stone", estimatedValue: "5000" }),
        myJobRow({ leadId: 3, stage: "rtp", isPrimary: true, jobId: null, jobTitle: null, jobStatus: null, startDate: null, estimatedValue: null }),
      ],
      // 3) payroll runs for this worker
      [],
    );

    const res = await request(app)
      .get("/worker-portal/my-jobs")
      .set("Authorization", `Bearer ${WORKER_TOKEN}`);

    expect(res.status).toBe(200);
    expect(res.body).toHaveLength(3);

    // All stages come through — this is the worker's history, not just
    // "scheduled" like the dashboard list.
    expect(res.body.map((r: { stage: string }) => r.stage)).toEqual(["scheduled", "completed", "rtp"]);

    // Primary with estimatedValue 1000 → 61% payout.
    expect(res.body[0]).toMatchObject({ leadId: 1, isPrimary: true, payout: 610, jobId: 7 });

    // Co-assigned (non-primary): the payout key must be entirely absent —
    // not null, absent — and the raw deal value must never appear.
    expect(res.body[1].isPrimary).toBe(false);
    expect("payout" in res.body[1]).toBe(false);
    expect(JSON.stringify(res.body)).not.toContain("5000");
    expect(JSON.stringify(res.body)).not.toContain("estimatedValue");

    // No job yet → null jobId, payout falls back to Not-set (null).
    expect(res.body[2]).toMatchObject({ leadId: 3, jobId: null, payout: null, paid: false });
  });

  it("paid flag counts only NON-draft 1099 runs for this worker+job", async () => {
    queueDbResults(
      [workerRow],
      [
        myJobRow({ leadId: 1, jobId: 7 }),
        myJobRow({ leadId: 2, jobId: 8, firstName: "Bob", lastName: "Stone" }),
        myJobRow({ leadId: 3, jobId: 9, firstName: "Cara", lastName: "Lopez" }),
      ],
      [
        // Draft 1099 run → must NOT mark job 7 paid.
        { jobId: 7, status: "draft", classification: "1099" },
        // Published 1099 run → marks job 8 paid.
        { jobId: 8, status: "published", classification: "1099" },
        // Published W2 run tied to a job → not a contractor payment.
        { jobId: 9, status: "published", classification: "w2" },
        // Jobless W2 run → ignored.
        { jobId: null, status: "published", classification: "w2" },
      ],
    );

    const res = await request(app)
      .get("/worker-portal/my-jobs")
      .set("Authorization", `Bearer ${WORKER_TOKEN}`);

    expect(res.status).toBe(200);
    const paidByLead = Object.fromEntries(
      res.body.map((r: { leadId: number; paid: boolean }) => [r.leadId, r.paid]),
    );
    expect(paidByLead).toEqual({ 1: false, 2: true, 3: false });
  });

  it("an explicit stored payout wins over the 61% suggestion", async () => {
    queueDbResults(
      [workerRow],
      [myJobRow({ leadId: 1, estimatedValue: "1000", storedPayout: "750" })],
      [],
    );

    const res = await request(app)
      .get("/worker-portal/my-jobs")
      .set("Authorization", `Bearer ${WORKER_TOKEN}`);

    expect(res.status).toBe(200);
    expect(res.body[0].payout).toBe(750);
  });
});

// ---------------------------------------------------------------------------

const folderJobRow = {
  id: 7,
  companyId: 42,
  title: "Patio install",
  clientId: 3,
  jobType: "concrete",
  status: "active",
  description: "Pour the back patio",
  address: "123 Main St",
  city: "Chicago",
  state: "IL",
  squareFootage: "400",
  concreteDepth: "4",
  concreteMix: "5-bag",
  estimatedYards: "12",
  totalValue: "9000",
  phase: "pour",
  startDate: "2026-08-12",
  endDate: null,
  permitCompletedAt: null,
  createdAt: new Date("2026-07-01T00:00:00.000Z"),
  updatedAt: new Date("2026-08-01T12:00:00.000Z"),
  clientFirstName: "Ana",
  clientLastName: "García",
  clientEmail: "ana@example.com",
  clientPhone: "555-0101",
};

const folderLeadRow = {
  id: 1,
  rccNumber: "RCC-1001",
  company: null,
  address: "123 Main St",
  phone: "555-0101",
  email: "ana@example.com",
  estimatedValue: "1000",
  payout: null,
  projectedStartDate: "2026-08-10",
  assignedWorkerId: 11,
};

function folderDoc(id: number, category: string) {
  return {
    id,
    companyId: 42,
    jobId: 7,
    objectPath: null,
    driveFileId: `drive-${id}`,
    fileName: `${category}-${id}.pdf`,
    fileType: "application/pdf",
    category,
    notes: null,
    createdAt: new Date("2026-07-15T00:00:00.000Z"),
  };
}

// Queue the folder route's reads: worker → light job → assignments →
// shared core (job, lead, estimate, permit source, docs, photos).
function queueFolderHappyPath(assignments: Array<{ isPrimary: boolean }>) {
  queueDbResults(
    [workerRow],
    [{ id: 7, clientId: 3 }],
    assignments,
    [folderJobRow],
    [folderLeadRow],
    [{ id: 55 }],
    [{ notes: '{"permitNeeded":true}' }],
    [
      folderDoc(101, "general"),
      folderDoc(102, "signed-quote"),
      folderDoc(103, "receipt"),
      folderDoc(104, "sub-invoice"),
      folderDoc(105, "permit"),
    ],
    [
      {
        id: 201,
        jobId: 7,
        workerId: 11,
        workerName: "Sam Worker",
        objectPath: null,
        driveFileId: "drive-photo-1",
        caption: "Formwork",
        visibleToClient: true,
        createdAt: new Date("2026-07-20T00:00:00.000Z"),
      },
    ],
  );
}

describe("GET /worker-portal/jobs/:jobId/folder", () => {
  let app: Express;

  beforeEach(() => {
    resetDbQueue();
    app = buildApp();
  });

  it("401 without a worker token", async () => {
    const res = await request(app).get("/worker-portal/jobs/7/folder");
    expect(res.status).toBe(401);
  });

  it("404 when the job doesn't exist in the worker's company (cross-company ids look identical)", async () => {
    queueDbResults(
      [workerRow],
      // Company-scoped job fetch → no row (either nonexistent or another
      // company's job — indistinguishable by design).
      [],
    );

    const res = await request(app)
      .get("/worker-portal/jobs/7/folder")
      .set("Authorization", `Bearer ${WORKER_TOKEN}`);

    expect(res.status).toBe(404);
  });

  it("403 when the worker holds no assignment on any lead for the job's client", async () => {
    queueDbResults(
      [workerRow],
      [{ id: 7, clientId: 3 }],
      // Assignment check → empty.
      [],
    );

    const res = await request(app)
      .get("/worker-portal/jobs/7/folder")
      .set("Authorization", `Bearer ${WORKER_TOKEN}`);

    expect(res.status).toBe(403);
  });

  it("primary assignee: folder data with financials stripped and only their own payout", async () => {
    queueFolderHappyPath([{ isPrimary: true }]);

    const res = await request(app)
      .get("/worker-portal/jobs/7/folder")
      .set("Authorization", `Bearer ${WORKER_TOKEN}`);

    expect(res.status).toBe(200);

    // Layout data is intact.
    expect(res.body.job).toMatchObject({
      id: 7,
      title: "Patio install",
      clientName: "Ana García",
      status: "active",
      address: "123 Main St",
      permitNeeded: true,
    });
    expect(res.body.lead).toMatchObject({ id: 1, rccNumber: "RCC-1001" });
    expect(res.body.photos).toHaveLength(1);
    expect(res.body.isPrimary).toBe(true);
    expect(res.body.myPayout).toBe(610);

    // Financial redaction: no job total, no deal value, no estimate link,
    // no admin `sub` payout block.
    expect(res.body.job.totalValue).toBeUndefined();
    expect(res.body.estimateId).toBeUndefined();
    expect(res.body.sub).toBeUndefined();
    expect(JSON.stringify(res.body)).not.toContain("estimatedValue");
    expect(JSON.stringify(res.body)).not.toContain("9000");

    // Financial document categories are filtered out; the rest survive.
    const categories = res.body.documents.map((d: { category: string }) => d.category).sort();
    expect(categories).toEqual(["general", "permit"]);
  });

  it("co-assigned (non-primary) worker: same folder but no payout at all", async () => {
    queueFolderHappyPath([{ isPrimary: false }]);

    const res = await request(app)
      .get("/worker-portal/jobs/7/folder")
      .set("Authorization", `Bearer ${WORKER_TOKEN}`);

    expect(res.status).toBe(200);
    expect(res.body.isPrimary).toBe(false);
    expect(res.body.myPayout).toBeNull();
    // Still no internal financials anywhere in the payload.
    expect(JSON.stringify(res.body)).not.toContain("9000");
    expect(JSON.stringify(res.body)).not.toContain("estimatedValue");
  });
});
