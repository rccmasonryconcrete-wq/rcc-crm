import { describe, it, expect, beforeEach, vi } from "vitest";
import express, { type Express, type Request, type Response, type NextFunction } from "express";
import request from "supertest";

vi.mock("@workspace/db", async () => {
  const actual = await vi.importActual<typeof import("@workspace/db")>("@workspace/db");
  const { mockDb } = await import("../test/dbMock");
  return { ...actual, db: mockDb };
});

// Avoid pulling in the real Google Drive client. The atomic POST /expenses
// route is the only one that touches Drive now (when a multipart file is
// attached), but the route file imports these symbols transitively.
vi.mock("../lib/googleDrive", () => ({
  uploadFileToJobFolder: vi.fn(async () => ({ driveFileId: "drive-id", webViewLink: "" })),
  deleteFileFromDrive: vi.fn(async () => undefined),
  uploadFileToDrive: vi.fn(async () => ({ driveFileId: "drive-general-id", webViewLink: "" })),
  getRccRootFolderId: vi.fn(async () => "root-folder-id"),
}));

import expensesRouter from "./expenses";
import { uploadFileToJobFolder, deleteFileFromDrive } from "../lib/googleDrive";
import { queueDbResults, resetDbQueue } from "../test/dbMock";

const uploadFileToDriveMock = vi.mocked(uploadFileToJobFolder);
const deleteFileFromDriveMock = vi.mocked(deleteFileFromDrive);

function buildApp(): Express {
  const app = express();
  app.use(express.json());
  app.use((req: Request, _res: Response, next: NextFunction) => {
    // Stub the auth context the route reads via `req.user?.companyId`.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (req as any).user = { companyId: 42 };
    next();
  });
  app.use(expensesRouter);
  return app;
}

describe("POST /jobs/:jobId/expenses (admin expense create — atomic flow, JSON path)", () => {
  let app: Express;

  beforeEach(() => {
    resetDbQueue();
    uploadFileToDriveMock.mockClear();
    deleteFileFromDriveMock.mockClear();
    deleteFileFromDriveMock.mockResolvedValue(undefined);
    app = buildApp();
  });

  it("happy path: 201 when expectedUpdatedAt matches and returns the new updatedAt", async () => {
    const expected = new Date("2026-04-26T16:00:00.000Z");
    const newUpdatedAt = new Date("2026-04-26T16:05:00.000Z");

    queueDbResults(
      // 1) Pre-flight SELECT jobs at the expected version → row exists
      [{ id: 7 }],
      // 2) findDuplicateExpense SELECT → no match
      [],
      // 3) bumpRowUpdatedAtIfFresh: UPDATE jobs RETURNING updatedAt → success
      [{ updatedAt: newUpdatedAt }],
      // 4) INSERT job_expenses → returns the inserted row
      [
        {
          id: 51,
          jobId: 7,
          companyId: 42,
          workerId: null,
          category: "materials",
          description: "Home Depot",
          amount: "123.45",
          receiptObjectPath: null,
          receiptDriveFileId: "drive-receipt-1",
          date: "2026-04-26",
          notes: null,
        },
      ],
    );

    const res = await request(app)
      .post("/jobs/7/expenses")
      .send({
        category: "materials",
        description: "Home Depot",
        amount: 123.45,
        date: "2026-04-26",
        receiptDriveFileId: "drive-receipt-1",
        expectedUpdatedAt: expected.toISOString(),
      });

    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      id: 51,
      jobId: 7,
      description: "Home Depot",
      amount: "123.45",
      receiptDriveFileId: "drive-receipt-1",
      updatedAt: newUpdatedAt.toISOString(),
    });
    // No file in the request, so Drive should not have been touched.
    expect(uploadFileToDriveMock).not.toHaveBeenCalled();
  });

  it("returns 409 with the stale_write envelope when expectedUpdatedAt is out-of-date (and skips Drive work)", async () => {
    const stale = new Date("2026-04-26T16:00:00.000Z");
    const latest = new Date("2026-04-26T17:00:00.000Z");

    queueDbResults(
      // 1) Pre-flight SELECT jobs at the expected version → no row
      [],
      // 2) buildStaleRowConflict SELECT jobs → latest updatedAt
      [{ updatedAt: latest }],
    );

    const res = await request(app)
      .post("/jobs/7/expenses")
      .send({
        category: "materials",
        description: "Home Depot",
        amount: 123.45,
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
    expect(uploadFileToDriveMock).not.toHaveBeenCalled();
  });

  it("returns 400 when expectedUpdatedAt is missing entirely", async () => {
    const res = await request(app)
      .post("/jobs/7/expenses")
      .send({
        category: "materials",
        description: "Home Depot",
        amount: 123.45,
        date: "2026-04-26",
      });

    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({
      error: expect.stringMatching(/expectedUpdatedAt is required/),
    });
  });

  it("cleans up a caller-supplied receiptDriveFileId when the pre-flight version check fails (legacy JSON callers)", async () => {
    const stale = new Date("2026-04-26T16:00:00.000Z");
    const latest = new Date("2026-04-26T17:00:00.000Z");

    queueDbResults(
      // 1) Pre-flight SELECT jobs at the expected version → no row
      [],
      // 2) buildStaleRowConflict SELECT jobs → latest updatedAt
      [{ updatedAt: latest }],
    );

    const res = await request(app)
      .post("/jobs/7/expenses")
      .send({
        category: "materials",
        description: "Home Depot",
        amount: 123.45,
        date: "2026-04-26",
        receiptDriveFileId: "drive-staged-orphan",
        expectedUpdatedAt: stale.toISOString(),
      });

    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ code: "stale_write" });
    // Legacy JSON callers had to upload the file themselves before calling
    // us, so we honour the existing 409-cleanup contract: delete the orphan.
    expect(deleteFileFromDriveMock).toHaveBeenCalledTimes(1);
    expect(deleteFileFromDriveMock).toHaveBeenCalledWith("drive-staged-orphan");
  });

  it("cleans up a caller-supplied receiptDriveFileId when the conditional UPDATE loses the race (409)", async () => {
    const expected = new Date("2026-04-26T16:00:00.000Z");
    const latest = new Date("2026-04-26T17:30:00.000Z");

    queueDbResults(
      // 1) Pre-flight SELECT jobs at the expected version → row exists
      [{ id: 7 }],
      // 2) findDuplicateExpense → no match
      [],
      // 3) bumpRowUpdatedAtIfFresh: UPDATE jobs RETURNING updatedAt → no row (lost race)
      [],
      // 4) buildStaleRowConflict SELECT jobs → latest updatedAt
      [{ updatedAt: latest }],
    );

    const res = await request(app)
      .post("/jobs/7/expenses")
      .send({
        category: "materials",
        description: "Home Depot",
        amount: 123.45,
        date: "2026-04-26",
        receiptDriveFileId: "drive-staged-orphan-2",
        expectedUpdatedAt: expected.toISOString(),
      });

    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ code: "stale_write" });
    expect(deleteFileFromDriveMock).toHaveBeenCalledTimes(1);
    expect(deleteFileFromDriveMock).toHaveBeenCalledWith("drive-staged-orphan-2");
  });

  it("does not call Drive cleanup when 409 occurs but no receipt was attached", async () => {
    const stale = new Date("2026-04-26T16:00:00.000Z");
    const latest = new Date("2026-04-26T17:00:00.000Z");

    queueDbResults(
      [],
      [{ updatedAt: latest }],
    );

    const res = await request(app)
      .post("/jobs/7/expenses")
      .send({
        category: "materials",
        description: "Home Depot",
        amount: 123.45,
        date: "2026-04-26",
        expectedUpdatedAt: stale.toISOString(),
      });

    expect(res.status).toBe(409);
    expect(deleteFileFromDriveMock).not.toHaveBeenCalled();
  });

  it("does not call Drive cleanup on the happy path", async () => {
    const expected = new Date("2026-04-26T16:00:00.000Z");
    const newUpdatedAt = new Date("2026-04-26T16:05:00.000Z");

    queueDbResults(
      [{ id: 7 }],
      // findDuplicateExpense → no match
      [],
      [{ updatedAt: newUpdatedAt }],
      [
        {
          id: 52,
          jobId: 7,
          companyId: 42,
          workerId: null,
          category: "materials",
          description: "Home Depot",
          amount: "9.99",
          receiptObjectPath: null,
          receiptDriveFileId: "drive-receipt-keep",
          date: "2026-04-26",
          notes: null,
        },
      ],
    );

    const res = await request(app)
      .post("/jobs/7/expenses")
      .send({
        category: "materials",
        description: "Home Depot",
        amount: 9.99,
        date: "2026-04-26",
        receiptDriveFileId: "drive-receipt-keep",
        expectedUpdatedAt: expected.toISOString(),
      });

    expect(res.status).toBe(201);
    expect(deleteFileFromDriveMock).not.toHaveBeenCalled();
  });
});

describe("POST /jobs/:jobId/expenses (admin expense create — atomic flow, multipart with file)", () => {
  let app: Express;

  beforeEach(() => {
    resetDbQueue();
    uploadFileToDriveMock.mockClear();
    deleteFileFromDriveMock.mockClear();
    uploadFileToDriveMock.mockResolvedValue({ driveFileId: "drive-receipt-fresh", webViewLink: "" });
    deleteFileFromDriveMock.mockResolvedValue(undefined);
    app = buildApp();
  });

  it("happy path: uploads the receipt to Drive and inserts the expense in one request", async () => {
    const expected = new Date("2026-04-26T16:00:00.000Z");
    const newUpdatedAt = new Date("2026-04-26T16:05:00.000Z");

    queueDbResults(
      // 1) Pre-flight SELECT jobs at the expected version → row exists
      [{ id: 7 }],
      // 2) findDuplicateExpense → no match
      [],
      // 3) getRccNumberForJob: SELECT jobs (title, clientId)
      [{ title: "Driveway pour", clientId: 3 }],
      // 4) getRccNumberForJob: SELECT leads (rccNumber)
      [{ rccNumber: "RCC-2024" }],
      // 5) bumpRowUpdatedAtIfFresh: UPDATE jobs RETURNING updatedAt → success
      [{ updatedAt: newUpdatedAt }],
      // 6) INSERT job_expenses → returns the inserted row
      [
        {
          id: 60,
          jobId: 7,
          companyId: 42,
          workerId: null,
          category: "materials",
          description: "Home Depot",
          amount: "42.00",
          receiptObjectPath: null,
          receiptDriveFileId: "drive-receipt-fresh",
          date: "2026-04-26",
          notes: null,
        },
      ],
    );

    const res = await request(app)
      .post("/jobs/7/expenses")
      .field("category", "materials")
      .field("description", "Home Depot")
      .field("amount", "42")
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

  it("skips the Drive upload entirely when the pre-flight version check fails", async () => {
    const stale = new Date("2026-04-26T16:00:00.000Z");
    const latest = new Date("2026-04-26T17:00:00.000Z");

    queueDbResults(
      // 1) Pre-flight SELECT jobs at the expected version → no row
      [],
      // 2) buildStaleRowConflict SELECT jobs → latest updatedAt
      [{ updatedAt: latest }],
    );

    const res = await request(app)
      .post("/jobs/7/expenses")
      .field("category", "materials")
      .field("description", "Home Depot")
      .field("amount", "42")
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

  it("deletes the just-uploaded Drive file when the conditional UPDATE loses the race", async () => {
    const expected = new Date("2026-04-26T16:00:00.000Z");
    const latest = new Date("2026-04-26T17:30:00.000Z");

    queueDbResults(
      // 1) Pre-flight SELECT jobs at the expected version → row exists
      [{ id: 7 }],
      // 2) findDuplicateExpense → no match
      [],
      // 3) getRccNumberForJob: SELECT jobs (title, clientId)
      [{ title: "Driveway pour", clientId: 3 }],
      // 4) getRccNumberForJob: SELECT leads (rccNumber)
      [{ rccNumber: "RCC-2024" }],
      // 5) bumpRowUpdatedAtIfFresh: UPDATE jobs RETURNING updatedAt → no row (lost race)
      [],
      // 6) buildStaleRowConflict SELECT jobs → latest updatedAt
      [{ updatedAt: latest }],
    );

    const res = await request(app)
      .post("/jobs/7/expenses")
      .field("category", "materials")
      .field("description", "Home Depot")
      .field("amount", "42")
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
    const res = await request(app)
      .post("/jobs/7/expenses")
      .field("category", "materials")
      .field("description", "Home Depot")
      .field("amount", "42")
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
      // Pre-flight SELECT jobs at the expected version → row exists
      [{ id: 7 }],
    );
    // The route bails out at the file+receiptDriveFileId 400 BEFORE the
    // duplicate check or any RCC lookup, so no other queue entries are
    // consumed.

    const res = await request(app)
      .post("/jobs/7/expenses")
      .field("category", "materials")
      .field("description", "Home Depot")
      .field("amount", "42")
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
});

describe("POST /jobs/:jobId/expenses (admin expense create — duplicate-receipt guard)", () => {
  let app: Express;

  beforeEach(() => {
    resetDbQueue();
    uploadFileToDriveMock.mockClear();
    deleteFileFromDriveMock.mockClear();
    uploadFileToDriveMock.mockResolvedValue({ driveFileId: "drive-receipt-fresh", webViewLink: "" });
    deleteFileFromDriveMock.mockResolvedValue(undefined);
    app = buildApp();
  });

  it("exact duplicate (same date+amount+materials) is blocked — skips insert and Drive upload, returns 200 skipped", async () => {
    const expected = new Date("2026-04-26T16:00:00.000Z");

    queueDbResults(
      // 1) Pre-flight SELECT jobs at the expected version → row exists
      [{ id: 7 }],
      // 2) findDuplicateExpense SELECT → existing expense row id
      [{ id: 99 }],
    );

    const res = await request(app)
      .post("/jobs/7/expenses")
      .field("category", "materials")
      .field("description", "Home Depot")
      .field("amount", "42")
      .field("date", "2026-04-26")
      .field("expectedUpdatedAt", expected.toISOString())
      .attach("file", Buffer.from("fake-image-bytes"), {
        filename: "receipt.jpg",
        contentType: "image/jpeg",
      });

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      skipped: "duplicate",
      duplicateExpenseId: 99,
      date: "2026-04-26",
      amount: "42.00",
    });
    // No new expense was inserted — and crucially, the Drive upload never
    // happened, so there's nothing to orphan on the duplicate path.
    expect(uploadFileToDriveMock).not.toHaveBeenCalled();
    expect(deleteFileFromDriveMock).not.toHaveBeenCalled();
  });

  it("duplicate path cleans up a caller-supplied receiptDriveFileId so no orphan is left behind", async () => {
    const expected = new Date("2026-04-26T16:00:00.000Z");

    queueDbResults(
      // 1) Pre-flight SELECT jobs at the expected version → row exists
      [{ id: 7 }],
      // 2) findDuplicateExpense → existing match
      [{ id: 99 }],
    );

    const res = await request(app)
      .post("/jobs/7/expenses")
      .send({
        category: "materials",
        description: "Home Depot",
        amount: 42,
        date: "2026-04-26",
        receiptDriveFileId: "drive-pre-uploaded-orphan",
        expectedUpdatedAt: expected.toISOString(),
      });

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ skipped: "duplicate", duplicateExpenseId: 99 });
    expect(deleteFileFromDriveMock).toHaveBeenCalledTimes(1);
    expect(deleteFileFromDriveMock).toHaveBeenCalledWith("drive-pre-uploaded-orphan");
  });

  it("same materials + amount but different date is allowed through (201)", async () => {
    const expected = new Date("2026-04-26T16:00:00.000Z");
    const newUpdatedAt = new Date("2026-04-26T16:05:00.000Z");

    queueDbResults(
      // Pre-flight SELECT jobs → exists
      [{ id: 7 }],
      // findDuplicateExpense → empty (different date)
      [],
      // bumpRowUpdatedAtIfFresh → success
      [{ updatedAt: newUpdatedAt }],
      // INSERT job_expenses → returns the inserted row
      [
        {
          id: 70,
          jobId: 7,
          companyId: 42,
          workerId: null,
          category: "materials",
          description: "Home Depot",
          amount: "42.00",
          receiptObjectPath: null,
          receiptDriveFileId: null,
          date: "2026-04-27",
          notes: null,
        },
      ],
    );

    const res = await request(app)
      .post("/jobs/7/expenses")
      .send({
        category: "materials",
        description: "Home Depot",
        amount: 42,
        date: "2026-04-27",
        expectedUpdatedAt: expected.toISOString(),
      });

    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ id: 70, date: "2026-04-27" });
  });

  it("same date + materials but different amount is allowed through (201)", async () => {
    const expected = new Date("2026-04-26T16:00:00.000Z");
    const newUpdatedAt = new Date("2026-04-26T16:05:00.000Z");

    queueDbResults(
      [{ id: 7 }],
      // findDuplicateExpense → empty (different amount)
      [],
      [{ updatedAt: newUpdatedAt }],
      [
        {
          id: 71,
          jobId: 7,
          companyId: 42,
          workerId: null,
          category: "materials",
          description: "Home Depot",
          amount: "55.00",
          receiptObjectPath: null,
          receiptDriveFileId: null,
          date: "2026-04-26",
          notes: null,
        },
      ],
    );

    const res = await request(app)
      .post("/jobs/7/expenses")
      .send({
        category: "materials",
        description: "Home Depot",
        amount: 55,
        date: "2026-04-26",
        expectedUpdatedAt: expected.toISOString(),
      });

    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ id: 71, amount: "55.00" });
  });

  it("same date + amount but different materials (description) is allowed through (201)", async () => {
    const expected = new Date("2026-04-26T16:00:00.000Z");
    const newUpdatedAt = new Date("2026-04-26T16:05:00.000Z");

    queueDbResults(
      [{ id: 7 }],
      // findDuplicateExpense → empty (different description)
      [],
      [{ updatedAt: newUpdatedAt }],
      [
        {
          id: 72,
          jobId: 7,
          companyId: 42,
          workerId: null,
          category: "materials",
          description: "Lowe's",
          amount: "42.00",
          receiptObjectPath: null,
          receiptDriveFileId: null,
          date: "2026-04-26",
          notes: null,
        },
      ],
    );

    const res = await request(app)
      .post("/jobs/7/expenses")
      .send({
        category: "materials",
        description: "Lowe's",
        amount: 42,
        date: "2026-04-26",
        expectedUpdatedAt: expected.toISOString(),
      });

    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ id: 72, description: "Lowe's" });
  });
});

describe("POST /expenses/general (general overhead expense — no job)", () => {
  let app: Express;

  beforeEach(() => {
    resetDbQueue();
    app = buildApp();
  });

  it("happy path: 201 inserts a general expense with jobId null (JSON, no receipt)", async () => {
    queueDbResults(
      // 1) findDuplicateExpense SELECT → no match
      [],
      // 2) INSERT job_expenses → returns the inserted row
      [
        {
          id: 80,
          jobId: null,
          companyId: 42,
          workerId: null,
          category: "overhead",
          description: "Office supplies",
          amount: "35.00",
          receiptObjectPath: null,
          receiptDriveFileId: null,
          date: "2026-05-01",
          notes: null,
        },
      ],
    );

    const res = await request(app)
      .post("/expenses/general")
      .send({
        category: "overhead",
        description: "Office supplies",
        amount: 35,
        date: "2026-05-01",
      });

    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ id: 80, jobId: null, category: "overhead" });
  });

  it("exact duplicate returns 200 skipped without inserting", async () => {
    queueDbResults(
      // findDuplicateExpense → existing match
      [{ id: 99 }],
    );

    const res = await request(app)
      .post("/expenses/general")
      .send({
        category: "overhead",
        description: "Office supplies",
        amount: 35,
        date: "2026-05-01",
      });

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ skipped: "duplicate", duplicateExpenseId: 99 });
  });

  it("returns 400 when required fields are missing", async () => {
    const res = await request(app)
      .post("/expenses/general")
      .send({ category: "overhead", amount: 35, date: "2026-05-01" });

    expect(res.status).toBe(400);
  });
});

describe("POST /expenses/import-bank-statement (bank statement import — dedup + insert)", () => {
  let app: Express;

  beforeEach(() => {
    resetDbQueue();
    app = buildApp();
  });

  it("skips already-recorded transactions and inserts only the new ones, returning a summary", async () => {
    queueDbResults(
      // txn 1 (duplicate): findDuplicateExpenseCandidates SELECT → a matching row
      [
        {
          id: 201,
          jobId: null,
          jobTitle: null,
          date: "2026-05-02",
          amount: "42.00",
          category: "materials",
          description: "Home Depot",
        },
      ],
      // txn 2 (new): findDuplicateExpenseCandidates SELECT → no match
      [],
      // txn 2 INSERT job_expenses → returns the inserted row
      [
        {
          id: 202,
          date: "2026-05-03",
          amount: "17.50",
          category: "overhead",
          description: "Shell Fuel",
        },
      ],
    );

    const res = await request(app)
      .post("/expenses/import-bank-statement")
      .send({
        transactions: [
          { date: "2026-05-02", description: "Home Depot", amount: 42, category: "materials" },
          // Parsed as "labor" but must persist as general overhead.
          { date: "2026-05-03", description: "Shell Fuel", amount: 17.5, category: "labor" },
        ],
      });

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ addedCount: 1, skippedCount: 1 });
    expect(res.body.added).toHaveLength(1);
    expect(res.body.added[0]).toMatchObject({ id: 202, description: "Shell Fuel" });
  });

  it("forces imported rows to the overhead category regardless of parsed category", async () => {
    queueDbResults(
      // txn 1: no duplicate candidates
      [],
      // txn 1 INSERT → row is persisted as overhead
      [{ id: 210, date: "2026-05-04", amount: "88.00", category: "overhead", description: "Sysco" }],
    );

    const res = await request(app)
      .post("/expenses/import-bank-statement")
      .send({
        transactions: [
          { date: "2026-05-04", description: "Sysco", amount: 88, category: "materials" },
        ],
      });

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ addedCount: 1, skippedCount: 0 });
    expect(res.body.added[0]).toMatchObject({ category: "overhead" });
  });

  it("returns 400 when the transactions array is missing", async () => {
    const res = await request(app).post("/expenses/import-bank-statement").send({});
    expect(res.status).toBe(400);
  });
});

describe("DELETE /jobs/:jobId/expenses/:id (admin expense delete — concurrency)", () => {
  let app: Express;

  beforeEach(() => {
    resetDbQueue();
    app = buildApp();
  });

  it("happy path: 200 when expectedUpdatedAt is passed via query string and matches", async () => {
    const expected = new Date("2026-04-26T18:00:00.000Z");
    const newUpdatedAt = new Date("2026-04-26T18:05:00.000Z");

    queueDbResults(
      // 1) Pre-flight SELECT jobs at the expected version → row exists
      [{ id: 7 }],
      // 2) SELECT job_expenses → row exists
      [{ id: 51 }],
      // 3) bumpRowUpdatedAtIfFresh: UPDATE jobs RETURNING updatedAt → success
      [{ updatedAt: newUpdatedAt }],
      // 4) DELETE job_expenses → no return value needed
      [],
    );

    const res = await request(app).delete(
      `/jobs/7/expenses/51?expectedUpdatedAt=${encodeURIComponent(expected.toISOString())}`,
    );

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      success: true,
      updatedAt: newUpdatedAt.toISOString(),
    });
  });

  it("returns 409 with the stale_write envelope when the query-string expectedUpdatedAt is out-of-date", async () => {
    const stale = new Date("2026-04-26T18:00:00.000Z");
    const latest = new Date("2026-04-26T19:00:00.000Z");

    queueDbResults(
      // 1) Pre-flight SELECT jobs at the expected version → no row
      [],
      // 2) buildStaleRowConflict SELECT jobs → latest updatedAt
      [{ updatedAt: latest }],
    );

    const res = await request(app).delete(
      `/jobs/7/expenses/51?expectedUpdatedAt=${encodeURIComponent(stale.toISOString())}`,
    );

    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({
      code: "stale_write",
      current: { updatedAt: latest.toISOString() },
    });
    expect(typeof res.body.error).toBe("string");
    expect(res.body.error).toMatch(/modified by someone else/);
  });

  it("returns 400 when expectedUpdatedAt is missing from both query string and body", async () => {
    const res = await request(app).delete("/jobs/7/expenses/51");

    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({
      error: expect.stringMatching(/expectedUpdatedAt is required/),
    });
  });
});
