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

// Stub the atomic invoice-number allocator. The real implementation runs
// raw SQL via `executor.execute(...)` which dbMock doesn't model, so we
// hand the route a fixed number per test and assert that callers receive
// it on the inserted row. Race-safety is already exercised by
// invoiceNumber.race.test.ts.
vi.mock("../lib/invoiceNumber", () => ({
  nextInvoiceNumber: vi.fn(async () => "INV-0042"),
}));

import workerPortalRouter from "./worker-portal";
import { uploadFileToJobFolder, deleteFileFromDrive } from "../lib/googleDrive";
import { nextInvoiceNumber } from "../lib/invoiceNumber";
import { invoicesTable, leadsTable, notificationsTable } from "@workspace/db";
import { queueDbResults, resetDbQueue, dbOperations } from "../test/dbMock";

const nextInvoiceNumberMock = vi.mocked(nextInvoiceNumber);

const uploadFileToDriveMock = vi.mocked(uploadFileToJobFolder);
const deleteFileFromDriveMock = vi.mocked(deleteFileFromDrive);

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

describe("POST /worker-portal/jobs/:jobId/photos/upload (worker photo upload — concurrency)", () => {
  let app: Express;

  beforeEach(() => {
    resetDbQueue();
    uploadFileToDriveMock.mockClear();
    deleteFileFromDriveMock.mockClear();
    app = buildApp();
  });

  it("happy path: 201 when expectedUpdatedAt matches and returns the new updatedAt", async () => {
    const expected = new Date("2026-04-26T16:00:00.000Z");
    const newUpdatedAt = new Date("2026-04-26T16:05:00.000Z");

    queueDbResults(
      // 1) resolveWorkerFromToken → worker exists
      [workerRow],
      // 2) Pre-flight SELECT jobs at the expected version → row exists
      [{ id: 7 }],
      // 3) getWorkerJobRccInfo: SELECT jobs (title, clientId)
      [{ title: "Patio install", clientId: 3 }],
      // 4) getWorkerJobRccInfo: SELECT leads (rccNumber)
      [{ rccNumber: "RCC-1234" }],
      // 5) bumpRowUpdatedAtIfFresh: UPDATE jobs RETURNING updatedAt → success
      [{ updatedAt: newUpdatedAt }],
      // 6) INSERT job_photos → returns the inserted row
      [
        {
          id: 99,
          jobId: 7,
          workerId: 11,
          companyId: 42,
          driveFileId: "drive-id-xyz",
          caption: "Front entrance",
          visibleToClient: true,
        },
      ],
    );

    const res = await request(app)
      .post("/worker-portal/jobs/7/photos/upload")
      .set("Authorization", `Bearer ${WORKER_TOKEN}`)
      .field("expectedUpdatedAt", expected.toISOString())
      .field("caption", "Front entrance")
      .attach("file", Buffer.from("fake-image-bytes"), {
        filename: "photo.jpg",
        contentType: "image/jpeg",
      });

    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      id: 99,
      jobId: 7,
      driveFileId: "drive-id-xyz",
      updatedAt: newUpdatedAt.toISOString(),
    });
    expect(uploadFileToDriveMock).toHaveBeenCalledTimes(1);
    expect(deleteFileFromDriveMock).not.toHaveBeenCalled();
  });

  it("returns 409 with the stale_write envelope when expectedUpdatedAt is out-of-date and skips Drive upload", async () => {
    const stale = new Date("2026-04-26T15:00:00.000Z");
    const latest = new Date("2026-04-26T17:00:00.000Z");

    queueDbResults(
      // 1) resolveWorkerFromToken → worker exists
      [workerRow],
      // 2) Pre-flight SELECT jobs at the expected version → no row
      [],
      // 3) buildStaleRowConflict SELECT jobs → latest updatedAt
      [{ updatedAt: latest }],
    );

    const res = await request(app)
      .post("/worker-portal/jobs/7/photos/upload")
      .set("Authorization", `Bearer ${WORKER_TOKEN}`)
      .field("expectedUpdatedAt", stale.toISOString())
      .field("caption", "Front entrance")
      .attach("file", Buffer.from("fake-image-bytes"), {
        filename: "photo.jpg",
        contentType: "image/jpeg",
      });

    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({
      code: "stale_write",
      current: { updatedAt: latest.toISOString() },
    });
    expect(typeof res.body.error).toBe("string");
    expect(res.body.error).toMatch(/modified by someone else/);
    // Pre-flight blocked us before any Drive work happened.
    expect(uploadFileToDriveMock).not.toHaveBeenCalled();
    expect(deleteFileFromDriveMock).not.toHaveBeenCalled();
  });

  it("returns 400 when expectedUpdatedAt is missing entirely", async () => {
    queueDbResults(
      // resolveWorkerFromToken still runs before parseExpectedUpdatedAt
      [workerRow],
    );

    const res = await request(app)
      .post("/worker-portal/jobs/7/photos/upload")
      .set("Authorization", `Bearer ${WORKER_TOKEN}`)
      .field("caption", "Front entrance")
      .attach("file", Buffer.from("fake-image-bytes"), {
        filename: "photo.jpg",
        contentType: "image/jpeg",
      });

    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({
      error: expect.stringMatching(/expectedUpdatedAt is required/),
    });
    expect(uploadFileToDriveMock).not.toHaveBeenCalled();
  });

  it("returns 400 when expectedUpdatedAt is a malformed timestamp string", async () => {
    queueDbResults(
      // resolveWorkerFromToken still runs before parseExpectedUpdatedAt
      [workerRow],
    );

    const res = await request(app)
      .post("/worker-portal/jobs/7/photos/upload")
      .set("Authorization", `Bearer ${WORKER_TOKEN}`)
      .field("expectedUpdatedAt", "not-a-date")
      .field("caption", "Front entrance")
      .attach("file", Buffer.from("fake-image-bytes"), {
        filename: "photo.jpg",
        contentType: "image/jpeg",
      });

    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({
      error: expect.stringMatching(/Invalid expectedUpdatedAt/),
    });
    expect(uploadFileToDriveMock).not.toHaveBeenCalled();
  });

  it("deletes the just-uploaded Drive file when the conditional UPDATE loses the race", async () => {
    const expected = new Date("2026-04-26T16:00:00.000Z");
    const latest = new Date("2026-04-26T17:30:00.000Z");

    uploadFileToDriveMock.mockResolvedValueOnce({ driveFileId: "drive-photo-fresh", webViewLink: "" });

    queueDbResults(
      // 1) resolveWorkerFromToken
      [workerRow],
      // 2) Pre-flight SELECT jobs at expected version → row exists
      [{ id: 7 }],
      // 3) getWorkerJobRccInfo: SELECT jobs (title, clientId)
      [{ title: "Patio install", clientId: 3 }],
      // 4) getWorkerJobRccInfo: SELECT leads (rccNumber)
      [{ rccNumber: "RCC-1234" }],
      // 5) bumpRowUpdatedAtIfFresh → no row (lost race after Drive upload)
      [],
      // 6) buildStaleRowConflict SELECT jobs → latest updatedAt
      [{ updatedAt: latest }],
    );

    const res = await request(app)
      .post("/worker-portal/jobs/7/photos/upload")
      .set("Authorization", `Bearer ${WORKER_TOKEN}`)
      .field("expectedUpdatedAt", expected.toISOString())
      .field("caption", "Front entrance")
      .attach("file", Buffer.from("fake-image-bytes"), {
        filename: "photo.jpg",
        contentType: "image/jpeg",
      });

    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ code: "stale_write" });
    expect(uploadFileToDriveMock).toHaveBeenCalledTimes(1);
    expect(deleteFileFromDriveMock).toHaveBeenCalledTimes(1);
    expect(deleteFileFromDriveMock).toHaveBeenCalledWith("drive-photo-fresh");
  });

  it("deletes the just-uploaded Drive file when the INSERT throws", async () => {
    const expected = new Date("2026-04-26T16:00:00.000Z");
    const newUpdatedAt = new Date("2026-04-26T16:05:00.000Z");

    uploadFileToDriveMock.mockResolvedValueOnce({ driveFileId: "drive-photo-fresh", webViewLink: "" });

    queueDbResults(
      // 1) resolveWorkerFromToken
      [workerRow],
      // 2) Pre-flight SELECT jobs at expected version → row exists
      [{ id: 7 }],
      // 3) getWorkerJobRccInfo: SELECT jobs (title, clientId)
      [{ title: "Patio install", clientId: 3 }],
      // 4) getWorkerJobRccInfo: SELECT leads (rccNumber)
      [{ rccNumber: "RCC-1234" }],
      // 5) bumpRowUpdatedAtIfFresh → success
      [{ updatedAt: newUpdatedAt }],
      // 6) INSERT job_photos → throws (e.g. constraint violation)
      new Error("simulated insert failure"),
    );

    const res = await request(app)
      .post("/worker-portal/jobs/7/photos/upload")
      .set("Authorization", `Bearer ${WORKER_TOKEN}`)
      .field("expectedUpdatedAt", expected.toISOString())
      .field("caption", "Front entrance")
      .attach("file", Buffer.from("fake-image-bytes"), {
        filename: "photo.jpg",
        contentType: "image/jpeg",
      });

    expect(res.status).toBe(500);
    expect(uploadFileToDriveMock).toHaveBeenCalledTimes(1);
    expect(deleteFileFromDriveMock).toHaveBeenCalledTimes(1);
    expect(deleteFileFromDriveMock).toHaveBeenCalledWith("drive-photo-fresh");
  });
});

describe("POST /worker-portal/jobs/:jobId/expenses (worker expense create — concurrency)", () => {
  let app: Express;

  beforeEach(() => {
    resetDbQueue();
    uploadFileToDriveMock.mockClear();
    deleteFileFromDriveMock.mockClear();
    uploadFileToDriveMock.mockResolvedValue({ driveFileId: "drive-receipt-fresh", webViewLink: "" });
    deleteFileFromDriveMock.mockResolvedValue(undefined);
    app = buildApp();
  });

  it("happy path: 201 when expectedUpdatedAt matches and returns the new updatedAt", async () => {
    const expected = new Date("2026-04-26T16:00:00.000Z");
    const newUpdatedAt = new Date("2026-04-26T16:05:00.000Z");

    queueDbResults(
      // 1) resolveWorkerFromToken → worker exists
      [workerRow],
      // 2) Pre-flight SELECT jobs at the expected version → row exists
      [{ id: 7 }],
      // 3) findDuplicateExpense → no match
      [],
      // 4) bumpRowUpdatedAtIfFresh: UPDATE jobs RETURNING updatedAt → success
      [{ updatedAt: newUpdatedAt }],
      // 5) INSERT job_expenses → returns the inserted row
      [
        {
          id: 51,
          jobId: 7,
          companyId: 42,
          workerId: 11,
          category: "materials",
          description: "Lumber",
          amount: "75.00",
          receiptObjectPath: null,
          receiptDriveFileId: "drive-receipt-id",
          date: "2026-04-26",
          notes: null,
        },
      ],
    );

    const res = await request(app)
      .post("/worker-portal/jobs/7/expenses")
      .set("Authorization", `Bearer ${WORKER_TOKEN}`)
      .send({
        category: "materials",
        description: "Lumber",
        amount: 75,
        date: "2026-04-26",
        receiptDriveFileId: "drive-receipt-id",
        expectedUpdatedAt: expected.toISOString(),
      });

    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      id: 51,
      jobId: 7,
      description: "Lumber",
      amount: "75.00",
      receiptDriveFileId: "drive-receipt-id",
      updatedAt: newUpdatedAt.toISOString(),
    });
  });

  it("returns 409 with the stale_write envelope when expectedUpdatedAt is out-of-date", async () => {
    const stale = new Date("2026-04-26T16:00:00.000Z");
    const latest = new Date("2026-04-26T17:00:00.000Z");

    queueDbResults(
      // 1) resolveWorkerFromToken → worker exists
      [workerRow],
      // 2) Pre-flight SELECT jobs at the expected version → no row
      [],
      // 3) buildStaleRowConflict SELECT jobs → latest updatedAt
      [{ updatedAt: latest }],
    );

    const res = await request(app)
      .post("/worker-portal/jobs/7/expenses")
      .set("Authorization", `Bearer ${WORKER_TOKEN}`)
      .send({
        category: "materials",
        description: "Lumber",
        amount: 75,
        date: "2026-04-26",
        expectedUpdatedAt: stale.toISOString(),
      });

    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({
      code: "stale_write",
      current: { updatedAt: latest.toISOString() },
    });
    expect(typeof res.body.error).toBe("string");
    expect(res.body.error).toMatch(/modified by someone else/);
  });

  it("returns 400 when expectedUpdatedAt is missing entirely", async () => {
    queueDbResults([workerRow]);

    const res = await request(app)
      .post("/worker-portal/jobs/7/expenses")
      .set("Authorization", `Bearer ${WORKER_TOKEN}`)
      .send({
        category: "materials",
        description: "Lumber",
        amount: 75,
        date: "2026-04-26",
      });

    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({
      error: expect.stringMatching(/expectedUpdatedAt is required/),
    });
  });

  it("multipart happy path: uploads receipt to Drive and inserts the expense in one request", async () => {
    const expected = new Date("2026-04-26T16:00:00.000Z");
    const newUpdatedAt = new Date("2026-04-26T16:05:00.000Z");

    queueDbResults(
      // 1) resolveWorkerFromToken
      [workerRow],
      // 2) Pre-flight SELECT jobs at expected version → row exists
      [{ id: 7 }],
      // 3) findDuplicateExpense → no match
      [],
      // 4) getWorkerJobRccInfo: SELECT jobs (title, clientId)
      [{ title: "Driveway pour", clientId: 3 }],
      // 5) getWorkerJobRccInfo: SELECT leads (rccNumber)
      [{ rccNumber: "RCC-1234" }],
      // 6) bumpRowUpdatedAtIfFresh → success
      [{ updatedAt: newUpdatedAt }],
      // 7) INSERT job_expenses → returns the inserted row
      [
        {
          id: 60,
          jobId: 7,
          companyId: 42,
          workerId: 11,
          category: "materials",
          description: "Lumber",
          amount: "75.00",
          receiptObjectPath: null,
          receiptDriveFileId: "drive-receipt-fresh",
          date: "2026-04-26",
          notes: null,
        },
      ],
    );

    const res = await request(app)
      .post("/worker-portal/jobs/7/expenses")
      .set("Authorization", `Bearer ${WORKER_TOKEN}`)
      .field("category", "materials")
      .field("description", "Lumber")
      .field("amount", "75")
      .field("date", "2026-04-26")
      .field("expectedUpdatedAt", expected.toISOString())
      .attach("file", Buffer.from("fake-image-bytes"), {
        filename: "receipt.jpg",
        contentType: "image/jpeg",
      });

    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      id: 60,
      receiptDriveFileId: "drive-receipt-fresh",
      updatedAt: newUpdatedAt.toISOString(),
    });
    expect(uploadFileToDriveMock).toHaveBeenCalledTimes(1);
    expect(deleteFileFromDriveMock).not.toHaveBeenCalled();
  });

  it("multipart pre-flight 409: skips Drive upload entirely", async () => {
    const stale = new Date("2026-04-26T16:00:00.000Z");
    const latest = new Date("2026-04-26T17:00:00.000Z");

    queueDbResults(
      // 1) resolveWorkerFromToken
      [workerRow],
      // 2) Pre-flight SELECT jobs at expected version → no row
      [],
      // 3) buildStaleRowConflict SELECT jobs → latest updatedAt
      [{ updatedAt: latest }],
    );

    const res = await request(app)
      .post("/worker-portal/jobs/7/expenses")
      .set("Authorization", `Bearer ${WORKER_TOKEN}`)
      .field("category", "materials")
      .field("description", "Lumber")
      .field("amount", "75")
      .field("date", "2026-04-26")
      .field("expectedUpdatedAt", stale.toISOString())
      .attach("file", Buffer.from("fake-image-bytes"), {
        filename: "receipt.jpg",
        contentType: "image/jpeg",
      });

    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ code: "stale_write" });
    expect(uploadFileToDriveMock).not.toHaveBeenCalled();
    expect(deleteFileFromDriveMock).not.toHaveBeenCalled();
  });

  it("multipart conditional-update 409: deletes the just-uploaded Drive file", async () => {
    const expected = new Date("2026-04-26T16:00:00.000Z");
    const latest = new Date("2026-04-26T17:30:00.000Z");

    queueDbResults(
      // 1) resolveWorkerFromToken
      [workerRow],
      // 2) Pre-flight SELECT jobs at expected version → row exists
      [{ id: 7 }],
      // 3) findDuplicateExpense → no match
      [],
      // 4) getWorkerJobRccInfo (jobs)
      [{ title: "Driveway pour", clientId: 3 }],
      // 5) getWorkerJobRccInfo (leads)
      [{ rccNumber: "RCC-1234" }],
      // 6) bumpRowUpdatedAtIfFresh → no row (lost race)
      [],
      // 7) buildStaleRowConflict SELECT jobs → latest updatedAt
      [{ updatedAt: latest }],
    );

    const res = await request(app)
      .post("/worker-portal/jobs/7/expenses")
      .set("Authorization", `Bearer ${WORKER_TOKEN}`)
      .field("category", "materials")
      .field("description", "Lumber")
      .field("amount", "75")
      .field("date", "2026-04-26")
      .field("expectedUpdatedAt", expected.toISOString())
      .attach("file", Buffer.from("fake-image-bytes"), {
        filename: "receipt.jpg",
        contentType: "image/jpeg",
      });

    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ code: "stale_write" });
    expect(uploadFileToDriveMock).toHaveBeenCalledTimes(1);
    expect(deleteFileFromDriveMock).toHaveBeenCalledTimes(1);
    expect(deleteFileFromDriveMock).toHaveBeenCalledWith("drive-receipt-fresh");
  });

  it("rejects 415 for disallowed file types without doing any DB or Drive work", async () => {
    queueDbResults([workerRow]);

    const res = await request(app)
      .post("/worker-portal/jobs/7/expenses")
      .set("Authorization", `Bearer ${WORKER_TOKEN}`)
      .field("category", "materials")
      .field("description", "Lumber")
      .field("amount", "75")
      .field("date", "2026-04-26")
      .field("expectedUpdatedAt", new Date().toISOString())
      .attach("file", Buffer.from("not-an-image"), {
        filename: "evil.exe",
        contentType: "application/x-msdownload",
      });

    expect(res.status).toBe(415);
    expect(uploadFileToDriveMock).not.toHaveBeenCalled();
    expect(deleteFileFromDriveMock).not.toHaveBeenCalled();
  });

  it("rejects 400 when both a file and a receiptDriveFileId are sent (ambiguous)", async () => {
    const expected = new Date("2026-04-26T16:00:00.000Z");

    queueDbResults(
      // 1) resolveWorkerFromToken
      [workerRow],
      // 2) Pre-flight SELECT jobs at expected version → row exists
      [{ id: 7 }],
    );

    const res = await request(app)
      .post("/worker-portal/jobs/7/expenses")
      .set("Authorization", `Bearer ${WORKER_TOKEN}`)
      .field("category", "materials")
      .field("description", "Lumber")
      .field("amount", "75")
      .field("date", "2026-04-26")
      .field("receiptDriveFileId", "drive-from-elsewhere")
      .field("expectedUpdatedAt", expected.toISOString())
      .attach("file", Buffer.from("fake-image-bytes"), {
        filename: "receipt.jpg",
        contentType: "image/jpeg",
      });

    expect(res.status).toBe(400);
    expect(uploadFileToDriveMock).not.toHaveBeenCalled();
    expect(deleteFileFromDriveMock).not.toHaveBeenCalled();
  });

  it("legacy JSON pre-flight 409: cleans up caller-supplied receiptDriveFileId", async () => {
    const stale = new Date("2026-04-26T16:00:00.000Z");
    const latest = new Date("2026-04-26T17:00:00.000Z");

    queueDbResults(
      // 1) resolveWorkerFromToken
      [workerRow],
      // 2) Pre-flight SELECT jobs at expected version → no row
      [],
      // 3) buildStaleRowConflict SELECT jobs → latest updatedAt
      [{ updatedAt: latest }],
    );

    const res = await request(app)
      .post("/worker-portal/jobs/7/expenses")
      .set("Authorization", `Bearer ${WORKER_TOKEN}`)
      .send({
        category: "materials",
        description: "Lumber",
        amount: 75,
        date: "2026-04-26",
        receiptDriveFileId: "drive-staged-orphan",
        expectedUpdatedAt: stale.toISOString(),
      });

    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ code: "stale_write" });
    expect(deleteFileFromDriveMock).toHaveBeenCalledTimes(1);
    expect(deleteFileFromDriveMock).toHaveBeenCalledWith("drive-staged-orphan");
  });
});

describe("GET /worker-portal/jobs/:jobId/expenses (worker expense list — exposes concurrency token)", () => {
  let app: Express;

  beforeEach(() => {
    resetDbQueue();
    app = buildApp();
  });

  it("returns the job's current updatedAt alongside the expenses array", async () => {
    const updatedAt = new Date("2026-04-26T12:00:00.000Z");
    const expenseRow = {
      id: 1,
      jobId: 7,
      companyId: 42,
      workerId: 11,
      category: "materials",
      description: "Lumber",
      amount: "75.00",
      receiptObjectPath: null,
      receiptDriveFileId: null,
      date: "2026-04-26",
      notes: null,
    };

    queueDbResults(
      // 1) resolveWorkerFromToken → worker exists
      [workerRow],
      // 2) SELECT jobs (updatedAt) → row exists
      [{ updatedAt }],
      // 3) SELECT job_expenses → list of expenses
      [expenseRow],
    );

    const res = await request(app)
      .get("/worker-portal/jobs/7/expenses")
      .set("Authorization", `Bearer ${WORKER_TOKEN}`);

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      updatedAt: updatedAt.toISOString(),
      expenses: [expect.objectContaining({ id: 1, description: "Lumber" })],
    });
  });

  it("returns 404 when the job doesn't exist for this worker's company", async () => {
    queueDbResults(
      // 1) resolveWorkerFromToken → worker exists
      [workerRow],
      // 2) SELECT jobs (updatedAt) → no row
      [],
    );

    const res = await request(app)
      .get("/worker-portal/jobs/7/expenses")
      .set("Authorization", `Bearer ${WORKER_TOKEN}`);

    expect(res.status).toBe(404);
  });
});

describe("GET /worker-portal/leads (assigned-leads list — surfaces lastReminderSentAt)", () => {
  let app: Express;

  beforeEach(() => {
    resetDbQueue();
    app = buildApp();
  });

  it("returns lastReminderSentAt as an ISO string when set, and null when unset", async () => {
    const reminderSentAt = new Date("2026-04-30T20:00:00.000Z");
    queueDbResults(
      // 1) resolveWorkerFromToken → worker exists
      [workerRow],
      // 2) SELECT leads → two assigned scheduled leads
      [
        {
          id: 101,
          firstName: "Test",
          lastName: "Client",
          rccNumber: "RCC-9001",
          address: "1 Main St",
          phone: "5551234567",
          email: "test@example.com",
          projectType: "concrete",
          projectedStartDate: null,
          notes: null,
          stage: "scheduled",
          lastReminderSentAt: reminderSentAt,
        },
        {
          id: 102,
          firstName: "Other",
          lastName: "Client",
          rccNumber: "RCC-9002",
          address: null,
          phone: null,
          email: null,
          projectType: null,
          projectedStartDate: null,
          notes: null,
          stage: "scheduled",
          lastReminderSentAt: null,
        },
      ],
    );

    const res = await request(app)
      .get("/worker-portal/leads")
      .set("Authorization", `Bearer ${WORKER_TOKEN}`);

    expect(res.status).toBe(200);
    expect(Array.isArray(res.body)).toBe(true);
    expect(res.body).toHaveLength(2);
    expect(res.body[0]).toMatchObject({
      id: 101,
      firstName: "Test",
      stage: "scheduled",
      lastReminderSentAt: reminderSentAt.toISOString(),
    });
    expect(res.body[1]).toMatchObject({
      id: 102,
      stage: "scheduled",
      lastReminderSentAt: null,
    });
  });

  it("returns 401 without a worker token", async () => {
    const res = await request(app).get("/worker-portal/leads");
    expect(res.status).toBe(401);
  });
});

describe("GET /worker-portal/leads/:leadId/attachments (worker + customer photos)", () => {
  let app: Express;

  beforeEach(() => {
    resetDbQueue();
    app = buildApp();
  });

  it("includes customer-uploaded photos from the linked estimate's notes for an assigned worker", async () => {
    const customerPhoto = {
      driveFileId: "drive-customer-1",
      fileName: "porch.jpg",
      mimeType: "image/jpeg",
      uploadedAt: "2026-04-25T12:00:00.000Z",
      source: "request-info",
    };
    const adminPhoto = {
      driveFileId: "drive-admin-7",
      fileName: "ignored.jpg",
      mimeType: "image/jpeg",
      uploadedAt: "2026-04-26T12:00:00.000Z",
      source: "admin",
    };
    const estimateNotes = JSON.stringify({
      _quoteData: true,
      _customerRequest: true,
      photos: [customerPhoto, adminPhoto],
    });

    const workerAttachmentRow = {
      id: 555,
      leadId: 101,
      companyId: 42,
      workerId: 11,
      driveFileId: "drive-worker-1",
      fileName: "site.jpg",
      fileType: "image/jpeg",
      kind: "photo",
      notes: null,
      createdAt: new Date("2026-04-30T10:00:00.000Z"),
    };

    queueDbResults(
      // 1) resolveWorkerFromToken
      [workerRow],
      // 2) SELECT lead → exists in this worker's company, has rccNumber
      [{ id: 101, assignedWorkerId: 11, rccNumber: "RCC-9001" }],
      // 3) SELECT lead_assignments → this worker is assigned
      [{ id: 1 }],
      // 4) SELECT lead_attachments
      [workerAttachmentRow],
      // 5) SELECT estimates (notes by rccNumber)
      [{ notes: estimateNotes }],
    );

    const res = await request(app)
      .get("/worker-portal/leads/101/attachments")
      .set("Authorization", `Bearer ${WORKER_TOKEN}`);

    expect(res.status).toBe(200);
    expect(Array.isArray(res.body)).toBe(true);
    expect(res.body).toHaveLength(2);
    // Customer photo first.
    expect(res.body[0]).toMatchObject({
      id: "customer:drive-customer-1",
      driveFileId: "drive-customer-1",
      fileName: "porch.jpg",
      kind: "photo",
      source: "customer",
    });
    // Admin-source photos from the estimate are NOT surfaced here — they're
    // not customer uploads.
    expect(res.body.find((r: { driveFileId: string }) => r.driveFileId === "drive-admin-7")).toBeUndefined();
    // Worker-uploaded row preserved with `source: "worker"`.
    expect(res.body[1]).toMatchObject({
      id: 555,
      driveFileId: "drive-worker-1",
      source: "worker",
    });
  });

  it("returns 403 to a worker who isn't assigned to this lead (no customer photos leak)", async () => {
    queueDbResults(
      // 1) resolveWorkerFromToken
      [workerRow],
      // 2) SELECT lead → exists in company, assigned to a DIFFERENT worker
      [{ id: 101, assignedWorkerId: 999, rccNumber: "RCC-9001" }],
    );

    const res = await request(app)
      .get("/worker-portal/leads/101/attachments")
      .set("Authorization", `Bearer ${WORKER_TOKEN}`);

    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({ error: expect.stringMatching(/not assigned/i) });
  });

  it("skips the estimate lookup when the lead has no rccNumber", async () => {
    queueDbResults(
      // 1) resolveWorkerFromToken
      [workerRow],
      // 2) SELECT lead → exists in company, no rccNumber
      [{ id: 101, assignedWorkerId: 11, rccNumber: null }],
      // 3) SELECT lead_assignments → this worker is assigned
      [{ id: 1 }],
      // 4) SELECT lead_attachments → empty
      [],
    );

    const res = await request(app)
      .get("/worker-portal/leads/101/attachments")
      .set("Authorization", `Bearer ${WORKER_TOKEN}`);

    expect(res.status).toBe(200);
    expect(res.body).toEqual([]);
  });
});

const LEAD_ID = 73;
const CLIENT_ID = 19;
const ESTIMATE_ID = 31;

function makeExistingLeadForComplete(overrides: Record<string, unknown> = {}) {
  return {
    id: LEAD_ID,
    companyId: workerRow.companyId,
    firstName: "Jane",
    lastName: "Doe",
    rccNumber: "RCC-2026-007",
    address: "123 Main St",
    phone: "555-1234",
    email: "jane@example.com",
    projectType: "patio",
    projectedStartDate: "2026-05-15",
    notes: "Backyard patio install",
    stage: "scheduled",
    estimatedValue: "$5000",
    convertedToClientId: CLIENT_ID,
    assignedWorkerId: workerRow.id,
    supersededByLeadId: null,
    supersededAt: null,
    autoRemoveAt: null,
    lastReminderSentAt: null,
    createdAt: new Date("2026-04-01T00:00:00.000Z"),
    updatedAt: new Date("2026-04-15T00:00:00.000Z"),
    ...overrides,
  };
}

function makeLinkedEstimate(overrides: Record<string, unknown> = {}) {
  return {
    id: ESTIMATE_ID,
    companyId: workerRow.companyId,
    clientId: CLIENT_ID,
    estimateNumber: "EST-0007",
    status: "sent",
    subtotal: "4800",
    taxRate: "0.06",
    taxAmount: "288",
    total: "5088",
    notes: "Final pricing per walkthrough",
    lineItems: [
      { description: "Concrete patio - 12x16", quantity: 1, unitPrice: 4800, total: 4800 },
    ],
    createdAt: new Date("2026-04-02T00:00:00.000Z"),
    updatedAt: new Date("2026-04-10T00:00:00.000Z"),
    ...overrides,
  };
}

describe("POST /worker-portal/leads/:leadId/complete (draft invoice + notification)", () => {
  let app: Express;

  beforeEach(() => {
    resetDbQueue();
    nextInvoiceNumberMock.mockClear();
    nextInvoiceNumberMock.mockResolvedValue("INV-0042");
    app = buildApp();
  });

  it("happy path: flips stage, allocates an invoice number, inserts a draft invoice that mirrors the estimate, and queues the admin notification", async () => {
    const movedLead = {
      id: LEAD_ID,
      firstName: "Jane",
      lastName: "Doe",
      rccNumber: "RCC-2026-007",
    };
    const existingLead = makeExistingLeadForComplete();
    const estimate = makeLinkedEstimate();

    queueDbResults(
      // 1) resolveWorkerFromToken
      [workerRow],
      // 2) tx.select lead_assignments → this worker is assigned
      [{ id: 1 }],
      // 3) tx.update(leadsTable) ... RETURNING — stage flip succeeded
      [movedLead],
      // 4) helper: SELECT lead FOR UPDATE
      [existingLead],
      // 5) helper: SELECT jobs by RCC # → none linked
      [],
      // 6) helper: SELECT jobs fallback (latest for client) → none linked
      [],
      // 7) helper: SELECT estimates for client
      [estimate],
      // 8) helper: SELECT invoices (dup check) — none
      [],
      // 9) helper: INSERT invoices RETURNING
      [{ id: 555, invoiceNumber: "INV-0042" }],
      // 10) helper: INSERT notifications (payout_due)
      [],
      // 11) route: INSERT notifications (lead_ready_for_invoicing)
      [],
      // 12) route: SELECT lead_assignments (co-crew fan-out) → none
      [],
    );

    const res = await request(app)
      .post(`/worker-portal/leads/${LEAD_ID}/complete`)
      .set("Authorization", `Bearer ${WORKER_TOKEN}`)
      .send({});

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true });

    // The stage flip was performed via a tx UPDATE on leadsTable, and
    // the invoice + notification inserts were issued under the same
    // transaction handle — i.e. all three side effects share one tx,
    // so a failure rolls all of them back together.
    const leadUpdates = dbOperations.filter(
      (op) => op.method === "update" && op.table === leadsTable,
    );
    expect(leadUpdates).toHaveLength(1);
    expect(leadUpdates[0].scope).toBe("tx");
    expect(leadUpdates[0].setArgs?.[0]).toMatchObject({ stage: "completed" });

    // A draft invoice was inserted with the estimate's line items, totals,
    // and the freshly-allocated invoice number.
    expect(nextInvoiceNumberMock).toHaveBeenCalledTimes(1);
    expect(nextInvoiceNumberMock).toHaveBeenCalledWith(workerRow.companyId, expect.anything());

    const invoiceInserts = dbOperations.filter(
      (op) => op.method === "insert" && op.table === invoicesTable,
    );
    expect(invoiceInserts).toHaveLength(1);
    expect(invoiceInserts[0].scope).toBe("tx");
    expect(invoiceInserts[0].valuesArgs?.[0]).toMatchObject({
      invoiceNumber: "INV-0042",
      clientId: CLIENT_ID,
      companyId: workerRow.companyId,
      estimateId: ESTIMATE_ID,
      status: "draft",
      subtotal: "4800",
      taxRate: "0.06",
      taxAmount: "288",
      total: "5088",
      amountPaid: "0",
      balance: "5088",
      lineItems: [
        { description: "Concrete patio - 12x16", quantity: 1, unitPrice: 4800, total: 4800 },
      ],
    });

    // The admin "ready for invoicing" notification was queued, scoped to
    // the worker's company and pointed at this lead. (The helper also queues
    // a separate "payout_due" notification, so we look up the office one by
    // type rather than asserting it's the only insert.)
    const notificationInserts = dbOperations.filter(
      (op) => op.method === "insert" && op.table === notificationsTable,
    );
    const readyForInvoicing = notificationInserts.find(
      (op) =>
        (op.valuesArgs?.[0] as { type?: string } | undefined)?.type ===
        "lead_ready_for_invoicing",
    );
    expect(readyForInvoicing).toBeDefined();
    expect(readyForInvoicing?.scope).toBe("tx");
    expect(readyForInvoicing?.valuesArgs?.[0]).toMatchObject({
      companyId: workerRow.companyId,
      type: "lead_ready_for_invoicing",
      relatedType: "lead",
      relatedId: LEAD_ID,
    });
  });

  it("dup invoice already exists for the client+estimate: skips the INSERT but still notifies the office", async () => {
    const movedLead = {
      id: LEAD_ID,
      firstName: "Jane",
      lastName: "Doe",
      rccNumber: "RCC-2026-007",
    };

    queueDbResults(
      // 1) resolveWorkerFromToken
      [workerRow],
      // 2) tx.update(leadsTable) ... RETURNING
      [movedLead],
      // 3) helper: SELECT lead FOR UPDATE
      [makeExistingLeadForComplete()],
      // 4) helper: SELECT estimates
      [makeLinkedEstimate()],
      // 5) helper: SELECT invoices (dup check) — found one
      [{ id: 999 }],
      // 6) tx.insert(notificationsTable)
      [],
    );

    const res = await request(app)
      .post(`/worker-portal/leads/${LEAD_ID}/complete`)
      .set("Authorization", `Bearer ${WORKER_TOKEN}`)
      .send({});

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true });

    // No second invoice row was created and no counter was burned.
    expect(nextInvoiceNumberMock).not.toHaveBeenCalled();
    const invoiceInserts = dbOperations.filter(
      (op) => op.method === "insert" && op.table === invoicesTable,
    );
    expect(invoiceInserts).toHaveLength(0);

    // Office still gets the notification — the office decides what to
    // do with the existing draft.
    const notificationInserts = dbOperations.filter(
      (op) => op.method === "insert" && op.table === notificationsTable,
    );
    expect(notificationInserts).toHaveLength(1);
  });

  it("409 when the lead is no longer in the scheduled stage (repeat call): no invoice or notification is created", async () => {
    queueDbResults(
      // 1) resolveWorkerFromToken
      [workerRow],
      // 2) tx.select lead_assignments → this worker is assigned
      [{ id: 1 }],
      // 3) tx.update(leadsTable) — conditional UPDATE matched nothing
      [],
      // 4) follow-up db.select to figure out why: lead is already completed
      [{ stage: "completed", supersededByLeadId: null }],
      // 5) follow-up db.select lead_assignments → still assigned (not a 403)
      [{ workerId: workerRow.id }],
    );

    const res = await request(app)
      .post(`/worker-portal/leads/${LEAD_ID}/complete`)
      .set("Authorization", `Bearer ${WORKER_TOKEN}`)
      .send({});

    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ error: expect.stringMatching(/scheduled jobs/) });

    expect(nextInvoiceNumberMock).not.toHaveBeenCalled();
    expect(
      dbOperations.some((op) => op.method === "insert" && op.table === invoicesTable),
    ).toBe(false);
    expect(
      dbOperations.some((op) => op.method === "insert" && op.table === notificationsTable),
    ).toBe(false);
  });

  it("403 when the lead is assigned to a different worker: no invoice or notification is created", async () => {
    queueDbResults(
      // 1) resolveWorkerFromToken
      [workerRow],
      // 2) tx.update(leadsTable) — conditional UPDATE matched nothing
      [],
      // 3) follow-up db.select: lead exists but belongs to another worker
      [{ assignedWorkerId: workerRow.id + 1, stage: "scheduled", supersededByLeadId: null }],
    );

    const res = await request(app)
      .post(`/worker-portal/leads/${LEAD_ID}/complete`)
      .set("Authorization", `Bearer ${WORKER_TOKEN}`)
      .send({});

    expect(res.status).toBe(403);
    expect(nextInvoiceNumberMock).not.toHaveBeenCalled();
    expect(
      dbOperations.some((op) => op.method === "insert" && op.table === invoicesTable),
    ).toBe(false);
    expect(
      dbOperations.some((op) => op.method === "insert" && op.table === notificationsTable),
    ).toBe(false);
  });

  it("404 when the lead does not belong to this worker's company: no invoice or notification is created", async () => {
    queueDbResults(
      // 1) resolveWorkerFromToken
      [workerRow],
      // 2) tx.update(leadsTable) — conditional UPDATE matched nothing
      [],
      // 3) follow-up db.select — no matching row at all
      [],
    );

    const res = await request(app)
      .post(`/worker-portal/leads/${LEAD_ID}/complete`)
      .set("Authorization", `Bearer ${WORKER_TOKEN}`)
      .send({});

    expect(res.status).toBe(404);
    expect(nextInvoiceNumberMock).not.toHaveBeenCalled();
    expect(
      dbOperations.some((op) => op.method === "insert" && op.table === invoicesTable),
    ).toBe(false);
    expect(
      dbOperations.some((op) => op.method === "insert" && op.table === notificationsTable),
    ).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Worker self-service tax form (W-4 / W-9) upload + delete. These are
// sensitive: a worker may only ever act on their OWN row. The drive-files
// route is responsible for blocking cross-worker tax-form reads — those
// access rules are covered separately in drive-files.test.ts.
// ---------------------------------------------------------------------------
describe("Worker self-service tax form flow (/worker-portal/me/tax-form/*)", () => {
  let app: Express;

  const w2Worker = { ...workerRow, classification: "w2", role: "member" };
  const taxFormDriveId = "drive-tax-form-xyz";

  beforeEach(() => {
    resetDbQueue();
    uploadFileToDriveMock.mockClear();
    deleteFileFromDriveMock.mockClear();
    uploadFileToDriveMock.mockResolvedValue({ driveFileId: taxFormDriveId, webViewLink: "" });
    deleteFileFromDriveMock.mockResolvedValue(undefined);
    app = buildApp();
  });

  it("upload happy path: stores the W-4 for a W2 worker and returns the new tax-form metadata", async () => {
    const uploadedRow = {
      taxFormDriveFileId: taxFormDriveId,
      taxFormFileName: "w4.pdf",
      taxFormMimeType: "application/pdf",
      taxFormKind: "w4",
      taxFormUploadedAt: new Date("2026-05-15T12:00:00.000Z"),
    };

    queueDbResults(
      // 1) resolveWorkerFromToken → W2 worker, no existing tax form
      [{ ...w2Worker, taxFormDriveFileId: null }],
      // 2) UPDATE workers RETURNING tax form metadata
      [uploadedRow],
    );

    const res = await request(app)
      .post("/worker-portal/me/tax-form/upload")
      .set("Authorization", `Bearer ${WORKER_TOKEN}`)
      .attach("file", Buffer.from("fake-pdf"), {
        filename: "w4.pdf",
        contentType: "application/pdf",
      });

    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      taxFormDriveFileId: taxFormDriveId,
      taxFormFileName: "w4.pdf",
      taxFormKind: "w4",
    });
    expect(uploadFileToDriveMock).toHaveBeenCalledTimes(1);
    // No old tax form on file → no Drive cleanup happens.
    expect(deleteFileFromDriveMock).not.toHaveBeenCalled();
  });

  it("upload (replace): deletes the previous Drive file when the worker already had a tax form", async () => {
    const oldDriveId = "drive-tax-form-old";
    queueDbResults(
      // 1) resolveWorkerFromToken → worker with an existing tax form
      [{ ...w2Worker, taxFormDriveFileId: oldDriveId }],
      // 2) UPDATE workers RETURNING tax form metadata (new id)
      [{
        taxFormDriveFileId: taxFormDriveId,
        taxFormFileName: "w4-v2.pdf",
        taxFormMimeType: "application/pdf",
        taxFormKind: "w4",
        taxFormUploadedAt: new Date(),
      }],
    );

    const res = await request(app)
      .post("/worker-portal/me/tax-form/upload")
      .set("Authorization", `Bearer ${WORKER_TOKEN}`)
      .attach("file", Buffer.from("fake-pdf"), {
        filename: "w4-v2.pdf",
        contentType: "application/pdf",
      });

    expect(res.status).toBe(201);
    expect(deleteFileFromDriveMock).toHaveBeenCalledTimes(1);
    expect(deleteFileFromDriveMock).toHaveBeenCalledWith(oldDriveId);
  });

  it("upload uses W-9 kind for 1099 workers", async () => {
    queueDbResults(
      // 1) resolveWorkerFromToken → 1099 worker
      [{ ...workerRow, classification: "1099", taxFormDriveFileId: null }],
      // 2) UPDATE workers RETURNING
      [{
        taxFormDriveFileId: taxFormDriveId,
        taxFormFileName: "w9.pdf",
        taxFormMimeType: "application/pdf",
        taxFormKind: "w9",
        taxFormUploadedAt: new Date(),
      }],
    );

    const res = await request(app)
      .post("/worker-portal/me/tax-form/upload")
      .set("Authorization", `Bearer ${WORKER_TOKEN}`)
      .attach("file", Buffer.from("fake-pdf"), {
        filename: "w9.pdf",
        contentType: "application/pdf",
      });

    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ taxFormKind: "w9" });
  });

  it("upload returns 400 when the worker has no classification set yet", async () => {
    queueDbResults(
      // 1) resolveWorkerFromToken → no classification
      [{ ...workerRow, classification: null, taxFormDriveFileId: null }],
    );

    const res = await request(app)
      .post("/worker-portal/me/tax-form/upload")
      .set("Authorization", `Bearer ${WORKER_TOKEN}`)
      .attach("file", Buffer.from("fake-pdf"), {
        filename: "w4.pdf",
        contentType: "application/pdf",
      });

    expect(res.status).toBe(400);
    expect(uploadFileToDriveMock).not.toHaveBeenCalled();
  });

  it("upload rejects 415 for disallowed file types and does no DB or Drive work", async () => {
    queueDbResults([{ ...w2Worker, taxFormDriveFileId: null }]);

    const res = await request(app)
      .post("/worker-portal/me/tax-form/upload")
      .set("Authorization", `Bearer ${WORKER_TOKEN}`)
      .attach("file", Buffer.from("not-a-pdf"), {
        filename: "evil.exe",
        contentType: "application/x-msdownload",
      });

    expect(res.status).toBe(415);
    expect(uploadFileToDriveMock).not.toHaveBeenCalled();
    expect(deleteFileFromDriveMock).not.toHaveBeenCalled();
  });

  it("upload returns 401 without a bearer token", async () => {
    const res = await request(app)
      .post("/worker-portal/me/tax-form/upload")
      .attach("file", Buffer.from("fake-pdf"), {
        filename: "w4.pdf",
        contentType: "application/pdf",
      });

    expect(res.status).toBe(401);
    expect(uploadFileToDriveMock).not.toHaveBeenCalled();
  });

  it("upload returns 401 when the bearer token doesn't resolve to a worker", async () => {
    // 1) resolveWorkerFromToken → no row
    queueDbResults([]);

    const res = await request(app)
      .post("/worker-portal/me/tax-form/upload")
      .set("Authorization", "Bearer nonexistent-token")
      .attach("file", Buffer.from("fake-pdf"), {
        filename: "w4.pdf",
        contentType: "application/pdf",
      });

    expect(res.status).toBe(401);
    expect(uploadFileToDriveMock).not.toHaveBeenCalled();
  });

  it("GET /worker-portal/me surfaces only the worker's OWN tax form metadata", async () => {
    const uploadedAt = new Date("2026-05-15T12:00:00.000Z");
    queueDbResults([{
      ...w2Worker,
      hourlyRate: "25.00",
      federalWithholdingPercent: "10.00",
      taxFormDriveFileId: taxFormDriveId,
      taxFormFileName: "w4.pdf",
      taxFormMimeType: "application/pdf",
      taxFormKind: "w4",
      taxFormUploadedAt: uploadedAt,
    }]);

    const res = await request(app)
      .get("/worker-portal/me")
      .set("Authorization", `Bearer ${WORKER_TOKEN}`);

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      id: w2Worker.id,
      taxFormDriveFileId: taxFormDriveId,
      taxFormFileName: "w4.pdf",
      taxFormKind: "w4",
      taxFormUploadedAt: uploadedAt.toISOString(),
    });
  });

  it("delete happy path: clears the worker's tax form columns and removes the Drive file", async () => {
    queueDbResults(
      // 1) resolveWorkerFromToken → worker with a tax form on file
      [{ ...w2Worker, taxFormDriveFileId: taxFormDriveId }],
      // 2) UPDATE workers (no RETURNING) → []
      [],
    );

    const res = await request(app)
      .delete("/worker-portal/me/tax-form")
      .set("Authorization", `Bearer ${WORKER_TOKEN}`);

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ success: true });
    expect(deleteFileFromDriveMock).toHaveBeenCalledTimes(1);
    expect(deleteFileFromDriveMock).toHaveBeenCalledWith(taxFormDriveId);
  });

  it("delete is a no-op for Drive when the worker has no tax form on file", async () => {
    queueDbResults(
      // 1) resolveWorkerFromToken → no existing tax form
      [{ ...w2Worker, taxFormDriveFileId: null }],
      // 2) UPDATE workers
      [],
    );

    const res = await request(app)
      .delete("/worker-portal/me/tax-form")
      .set("Authorization", `Bearer ${WORKER_TOKEN}`);

    expect(res.status).toBe(200);
    expect(deleteFileFromDriveMock).not.toHaveBeenCalled();
  });

  it("delete returns 401 without a bearer token", async () => {
    const res = await request(app).delete("/worker-portal/me/tax-form");

    expect(res.status).toBe(401);
    expect(deleteFileFromDriveMock).not.toHaveBeenCalled();
  });

  it("delete returns 401 when the bearer token doesn't resolve to a worker", async () => {
    queueDbResults([]);
    const res = await request(app)
      .delete("/worker-portal/me/tax-form")
      .set("Authorization", "Bearer nope");

    expect(res.status).toBe(401);
    expect(deleteFileFromDriveMock).not.toHaveBeenCalled();
  });

  it("PATCH /worker-portal/me persists a new federalWithholdingPercent and returns the saved value", async () => {
    queueDbResults(
      // 1) resolveWorkerFromToken
      [w2Worker],
      // 2) UPDATE workers RETURNING the saved profile
      [{
        id: w2Worker.id,
        name: w2Worker.name,
        email: w2Worker.email,
        status: "active",
        role: "member",
        classification: "w2",
        hourlyRate: "25.00",
        federalWithholdingPercent: "18.00",
      }],
    );

    const res = await request(app)
      .patch("/worker-portal/me")
      .set("Authorization", `Bearer ${WORKER_TOKEN}`)
      .send({ federalWithholdingPercent: 18 });

    expect(res.status).toBe(200);
    expect(res.body.federalWithholdingPercent).toBe("18.00");

    // Confirm the SET payload carried the edited fed % into the UPDATE,
    // serialized as a decimal-text string the way Drizzle's decimal
    // column expects.
    const updates = dbOperations.filter((o) => o.method === "update");
    expect(updates.length).toBeGreaterThanOrEqual(1);
    const setArg = updates[updates.length - 1].setArgs?.[0] as Record<string, unknown>;
    expect(setArg.federalWithholdingPercent).toBe("18");
  });

  it("PATCH /worker-portal/me ignores classification — it is admin-only now", async () => {
    // A body that ONLY carries classification has nothing editable left
    // after zod strips the unknown key, so the route answers 400 and
    // never touches the workers table.
    queueDbResults(
      // 1) resolveWorkerFromToken
      [w2Worker],
    );

    const res = await request(app)
      .patch("/worker-portal/me")
      .set("Authorization", `Bearer ${WORKER_TOKEN}`)
      .send({ classification: "1099" });

    expect(res.status).toBe(400);
    expect(dbOperations.filter((o) => o.method === "update")).toHaveLength(0);
  });

  it("PATCH /worker-portal/me drops classification from a mixed body but saves the rate", async () => {
    queueDbResults(
      [w2Worker],
      [{
        id: w2Worker.id,
        name: w2Worker.name,
        email: w2Worker.email,
        status: "active",
        role: "member",
        classification: "w2",
        hourlyRate: "30.00",
        federalWithholdingPercent: "15.00",
      }],
    );

    const res = await request(app)
      .patch("/worker-portal/me")
      .set("Authorization", `Bearer ${WORKER_TOKEN}`)
      .send({ classification: "1099", hourlyRate: 30 });

    expect(res.status).toBe(200);
    const updates = dbOperations.filter((o) => o.method === "update");
    expect(updates.length).toBeGreaterThanOrEqual(1);
    const setArg = updates[updates.length - 1].setArgs?.[0] as Record<string, unknown>;
    expect(setArg.hourlyRate).toBe("30");
    expect(setArg.classification).toBeUndefined();
  });
});

describe("POST /worker-portal/jobs/:jobId/expenses (worker expense create — duplicate-receipt guard)", () => {
  let app: Express;

  beforeEach(() => {
    resetDbQueue();
    uploadFileToDriveMock.mockClear();
    deleteFileFromDriveMock.mockClear();
    uploadFileToDriveMock.mockResolvedValue({ driveFileId: "drive-receipt-fresh", webViewLink: "" });
    deleteFileFromDriveMock.mockResolvedValue(undefined);
    app = buildApp();
  });

  it("exact duplicate is blocked — skips insert and Drive upload, returns 200 skipped (no orphan)", async () => {
    const expected = new Date("2026-04-26T16:00:00.000Z");

    queueDbResults(
      // 1) resolveWorkerFromToken
      [workerRow],
      // 2) Pre-flight SELECT jobs at expected version → exists
      [{ id: 7 }],
      // 3) findDuplicateExpense → existing match
      [{ id: 88 }],
    );

    const res = await request(app)
      .post("/worker-portal/jobs/7/expenses")
      .set("Authorization", `Bearer ${WORKER_TOKEN}`)
      .field("category", "materials")
      .field("description", "Lumber")
      .field("amount", "75")
      .field("date", "2026-04-26")
      .field("expectedUpdatedAt", expected.toISOString())
      .attach("file", Buffer.from("fake-image-bytes"), {
        filename: "receipt.jpg",
        contentType: "image/jpeg",
      });

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      skipped: "duplicate",
      duplicateExpenseId: 88,
      date: "2026-04-26",
      amount: "75.00",
    });
    // Drive upload is short-circuited entirely; no file to orphan.
    expect(uploadFileToDriveMock).not.toHaveBeenCalled();
    expect(deleteFileFromDriveMock).not.toHaveBeenCalled();
  });

  it("duplicate path cleans up a caller-supplied receiptDriveFileId (legacy JSON)", async () => {
    const expected = new Date("2026-04-26T16:00:00.000Z");

    queueDbResults(
      [workerRow],
      [{ id: 7 }],
      [{ id: 88 }],
    );

    const res = await request(app)
      .post("/worker-portal/jobs/7/expenses")
      .set("Authorization", `Bearer ${WORKER_TOKEN}`)
      .send({
        category: "materials",
        description: "Lumber",
        amount: 75,
        date: "2026-04-26",
        receiptDriveFileId: "drive-pre-uploaded-orphan",
        expectedUpdatedAt: expected.toISOString(),
      });

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ skipped: "duplicate", duplicateExpenseId: 88 });
    expect(deleteFileFromDriveMock).toHaveBeenCalledTimes(1);
    expect(deleteFileFromDriveMock).toHaveBeenCalledWith("drive-pre-uploaded-orphan");
  });

  it("same materials + amount but different date is allowed through (201)", async () => {
    const expected = new Date("2026-04-26T16:00:00.000Z");
    const newUpdatedAt = new Date("2026-04-26T16:05:00.000Z");

    queueDbResults(
      [workerRow],
      [{ id: 7 }],
      // findDuplicateExpense → empty
      [],
      [{ updatedAt: newUpdatedAt }],
      [
        {
          id: 80,
          jobId: 7,
          companyId: 42,
          workerId: 11,
          category: "materials",
          description: "Lumber",
          amount: "75.00",
          receiptObjectPath: null,
          receiptDriveFileId: null,
          date: "2026-04-27",
          notes: null,
        },
      ],
    );

    const res = await request(app)
      .post("/worker-portal/jobs/7/expenses")
      .set("Authorization", `Bearer ${WORKER_TOKEN}`)
      .send({
        category: "materials",
        description: "Lumber",
        amount: 75,
        date: "2026-04-27",
        expectedUpdatedAt: expected.toISOString(),
      });

    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ id: 80, date: "2026-04-27" });
  });

  it("same date + materials but different amount is allowed through (201)", async () => {
    const expected = new Date("2026-04-26T16:00:00.000Z");
    const newUpdatedAt = new Date("2026-04-26T16:05:00.000Z");

    queueDbResults(
      [workerRow],
      [{ id: 7 }],
      [],
      [{ updatedAt: newUpdatedAt }],
      [
        {
          id: 81,
          jobId: 7,
          companyId: 42,
          workerId: 11,
          category: "materials",
          description: "Lumber",
          amount: "90.00",
          receiptObjectPath: null,
          receiptDriveFileId: null,
          date: "2026-04-26",
          notes: null,
        },
      ],
    );

    const res = await request(app)
      .post("/worker-portal/jobs/7/expenses")
      .set("Authorization", `Bearer ${WORKER_TOKEN}`)
      .send({
        category: "materials",
        description: "Lumber",
        amount: 90,
        date: "2026-04-26",
        expectedUpdatedAt: expected.toISOString(),
      });

    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ id: 81, amount: "90.00" });
  });

  it("same date + amount but different materials (description) is allowed through (201)", async () => {
    const expected = new Date("2026-04-26T16:00:00.000Z");
    const newUpdatedAt = new Date("2026-04-26T16:05:00.000Z");

    queueDbResults(
      [workerRow],
      [{ id: 7 }],
      [],
      [{ updatedAt: newUpdatedAt }],
      [
        {
          id: 82,
          jobId: 7,
          companyId: 42,
          workerId: 11,
          category: "materials",
          description: "Concrete bags",
          amount: "75.00",
          receiptObjectPath: null,
          receiptDriveFileId: null,
          date: "2026-04-26",
          notes: null,
        },
      ],
    );

    const res = await request(app)
      .post("/worker-portal/jobs/7/expenses")
      .set("Authorization", `Bearer ${WORKER_TOKEN}`)
      .send({
        category: "materials",
        description: "Concrete bags",
        amount: 75,
        date: "2026-04-26",
        expectedUpdatedAt: expected.toISOString(),
      });

    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ id: 82, description: "Concrete bags" });
  });
});

// ---------------------------------------------------------------------------
// POST /worker-portal/leads/:leadId/complete — co-crew notifications. When
// one crew member marks a shared job complete, every OTHER worker on the
// crew gets a worker-targeted notification so they know the job is done and
// who finished it. The acting worker is excluded. See task #262.
// ---------------------------------------------------------------------------
import { leadAssignmentsTable } from "@workspace/db";

// The company's sub payout percent is looked up with an extra DB read; stub it
// so the queued fake DB results in this file stay in order.
vi.mock("../lib/payout", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/payout")>()),
  getCompanySubPayoutPercent: async () => 61,
}));


describe("POST /worker-portal/leads/:leadId/complete (co-crew notifications)", () => {
  let app: Express;

  beforeEach(() => {
    resetDbQueue();
    nextInvoiceNumberMock.mockClear();
    nextInvoiceNumberMock.mockResolvedValue("INV-0042");
    app = buildApp();
  });

  it("inserts one worker-targeted notification per co-crew member when the lead has multiple workers assigned", async () => {
    const movedLead = {
      id: LEAD_ID,
      firstName: "Jane",
      lastName: "Doe",
      rccNumber: "RCC-2026-007",
    };

    queueDbResults(
      // 1) resolveWorkerFromToken
      [workerRow],
      // 2) tx: assignment existence check for acting worker
      [{ id: 9999 }],
      // 3) tx.update(leadsTable) ... RETURNING — stage flip succeeded
      [movedLead],
      // 4) helper: SELECT lead FOR UPDATE — keep helper happy with a
      //    convertedToClientId-less row so the dup-invoice branch
      //    short-circuits and we don't need to mock the estimate/invoice
      //    select queue entries.
      [{
        id: LEAD_ID,
        companyId: workerRow.companyId,
        rccNumber: movedLead.rccNumber,
        convertedToClientId: null,
        firstName: "Jane",
        lastName: "Doe",
      }],
      // 5) tx.insert(notificationsTable) — admin "ready for invoicing"
      [],
      // 6) tx.select lead_assignments for co-crew lookup — three workers
      //    on the crew (acting worker + two co-crew members)
      [
        { workerId: workerRow.id },
        { workerId: 222 },
        { workerId: 333 },
      ],
      // 7) tx.insert(notificationsTable) — co-crew batch
      [],
    );

    const res = await request(app)
      .post(`/worker-portal/leads/${LEAD_ID}/complete`)
      .set("Authorization", `Bearer ${WORKER_TOKEN}`)
      .send({});

    expect(res.status).toBe(200);

    const notificationInserts = dbOperations.filter(
      (op) => op.method === "insert" && op.table === notificationsTable,
    );
    // First insert is the admin "ready for invoicing" row; second insert
    // is the co-crew batch.
    expect(notificationInserts).toHaveLength(2);
    expect(notificationInserts[0].valuesArgs?.[0]).toMatchObject({
      companyId: workerRow.companyId,
      type: "lead_ready_for_invoicing",
      relatedType: "lead",
      relatedId: LEAD_ID,
    });
    const coCrewRows = notificationInserts[1].valuesArgs?.[0] as Array<Record<string, unknown>>;
    expect(coCrewRows).toHaveLength(2);
    const workerIds = coCrewRows.map((r) => r["workerId"]).sort();
    expect(workerIds).toEqual([222, 333]);
    for (const row of coCrewRows) {
      expect(row).toMatchObject({
        companyId: workerRow.companyId,
        type: "lead_completed_by_crew",
        relatedType: "lead",
        relatedId: LEAD_ID,
      });
      expect(String(row["message"])).toContain("Sam Worker");
    }
  });

  it("inserts only the admin notification (no co-crew batch) when the acting worker is the only crew member", async () => {
    const movedLead = {
      id: LEAD_ID,
      firstName: "Jane",
      lastName: "Doe",
      rccNumber: "RCC-2026-007",
    };

    queueDbResults(
      // 1) resolveWorkerFromToken
      [workerRow],
      // 2) tx: assignment existence check
      [{ id: 9999 }],
      // 3) tx.update(leadsTable) RETURNING
      [movedLead],
      // 4) helper: SELECT lead FOR UPDATE (no client → invoice helper no-ops)
      [{
        id: LEAD_ID,
        companyId: workerRow.companyId,
        rccNumber: movedLead.rccNumber,
        convertedToClientId: null,
        firstName: "Jane",
        lastName: "Doe",
      }],
      // 5) tx.insert(notificationsTable) — admin "ready for invoicing"
      [],
      // 6) tx.select lead_assignments — only acting worker on the crew
      [{ workerId: workerRow.id }],
    );

    const res = await request(app)
      .post(`/worker-portal/leads/${LEAD_ID}/complete`)
      .set("Authorization", `Bearer ${WORKER_TOKEN}`)
      .send({});

    expect(res.status).toBe(200);
    const notificationInserts = dbOperations.filter(
      (op) => op.method === "insert" && op.table === notificationsTable,
    );
    // Exactly one insert — admin "ready for invoicing". No co-crew batch.
    expect(notificationInserts).toHaveLength(1);
    expect(notificationInserts[0].valuesArgs?.[0]).toMatchObject({
      type: "lead_ready_for_invoicing",
    });
  });
});

describe("GET /worker-portal/jobs/:jobId/expenses (role-based expense visibility)", () => {
  let app: Express;

  beforeEach(() => {
    resetDbQueue();
    app = buildApp();
  });

  // Render the expenses SELECT's captured where() into concrete SQL +
  // bound params so the test proves the filter is server-enforced, not
  // just hidden by the UI. Query order: 1) resolveWorkerFromToken,
  // 2) job lookup, 3) expenses — so the expenses where is on selects[2].
  async function renderExpensesWhere(): Promise<{ sql: string; params: unknown[] }> {
    const { PgDialect } = await import("drizzle-orm/pg-core");
    const selects = dbOperations.filter((op) => op.method === "select");
    const where = selects[2].whereArgs?.[0] as import("drizzle-orm").SQL;
    const q = new PgDialect().sqlToQuery(where);
    return { sql: q.sql, params: q.params as unknown[] };
  }

  it("regular worker (member role): expenses query is scoped to their own worker_id", async () => {
    queueDbResults(
      [{ ...workerRow, role: "member" }],
      [{ updatedAt: new Date("2026-08-13T12:00:00.000Z") }],
      [{ id: 1, jobId: 7, workerId: 11, amount: "45.00", category: "materials" }],
    );

    const res = await request(app)
      .get("/worker-portal/jobs/7/expenses")
      .set("Authorization", `Bearer ${WORKER_TOKEN}`);

    expect(res.status).toBe(200);
    const { sql, params } = await renderExpensesWhere();
    expect(sql.toLowerCase()).toContain("worker_id");
    expect(params).toContain(11);
  });

  it("foreman: expenses query has NO worker_id restriction (full job costs visible)", async () => {
    queueDbResults(
      [{ ...workerRow, role: "foreman" }],
      [{ updatedAt: new Date("2026-08-13T12:00:00.000Z") }],
      [
        { id: 1, jobId: 7, workerId: 11, amount: "45.00", category: "materials" },
        { id: 2, jobId: 7, workerId: 12, amount: "600.00", category: "materials" },
      ],
    );

    const res = await request(app)
      .get("/worker-portal/jobs/7/expenses")
      .set("Authorization", `Bearer ${WORKER_TOKEN}`);

    expect(res.status).toBe(200);
    expect(res.body.expenses).toHaveLength(2);
    const { sql } = await renderExpensesWhere();
    expect(sql.toLowerCase()).not.toContain("worker_id");
  });
});

void leadAssignmentsTable;

