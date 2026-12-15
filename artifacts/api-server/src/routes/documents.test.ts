import { describe, it, expect, beforeEach, vi } from "vitest";
import express, { type Express, type Request, type Response, type NextFunction } from "express";
import request from "supertest";

vi.mock("@workspace/db", async () => {
  const actual = await vi.importActual<typeof import("@workspace/db")>("@workspace/db");
  const { mockDb } = await import("../test/dbMock");
  return { ...actual, db: mockDb };
});

// Avoid pulling in the real Google Drive client. The JSON POST handler we
// exercise doesn't touch Drive itself, but the route file imports these
// symbols transitively for its upload variant.
vi.mock("../lib/googleDrive", () => ({
  getJobFolderId: vi.fn(async () => "folder-id"),
  uploadFileToJobFolder: vi.fn(async () => ({ driveFileId: "drive-id", webViewLink: "" })),
  deleteFileFromDrive: vi.fn(async () => undefined),
}));

import documentsRouter from "./documents";
import { jobsTable } from "@workspace/db";
import { uploadFileToJobFolder, deleteFileFromDrive } from "../lib/googleDrive";
import { queueDbResults, resetDbQueue, dbOperations } from "../test/dbMock";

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
  app.use(documentsRouter);
  return app;
}

describe("POST /jobs/:jobId/documents (job document create — concurrency)", () => {
  let app: Express;

  beforeEach(() => {
    resetDbQueue();
    app = buildApp();
  });

  it("happy path: 201 when expectedUpdatedAt matches and returns the new updatedAt", async () => {
    const expected = new Date("2026-04-26T14:00:00.000Z");
    const newUpdatedAt = new Date("2026-04-26T14:05:00.000Z");

    queueDbResults(
      // 1) SELECT jobs at the expected version → row exists
      [{ id: 7 }],
      // 2) UPDATE jobs (bumpRowUpdatedAtIfFresh) → returns new updatedAt
      [{ updatedAt: newUpdatedAt }],
      // 3) INSERT job_documents → returns the inserted row
      [
        {
          id: 17,
          jobId: 7,
          companyId: 42,
          driveFileId: "drive-doc-1",
          fileName: "permit.pdf",
          fileType: "application/pdf",
          category: "permit",
          notes: null,
        },
      ],
    );

    const res = await request(app)
      .post("/jobs/7/documents")
      .send({
        driveFileId: "drive-doc-1",
        fileName: "permit.pdf",
        fileType: "application/pdf",
        category: "permit",
        expectedUpdatedAt: expected.toISOString(),
      });

    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      id: 17,
      jobId: 7,
      driveFileId: "drive-doc-1",
      fileName: "permit.pdf",
      updatedAt: newUpdatedAt.toISOString(),
    });
  });

  it("returns 409 with the stale_write envelope when expectedUpdatedAt is out-of-date", async () => {
    const stale = new Date("2026-04-26T13:00:00.000Z");
    const latest = new Date("2026-04-26T15:00:00.000Z");

    queueDbResults(
      // 1) SELECT jobs at the expected version → no row (someone else moved it)
      [],
      // 2) SELECT jobs (buildStaleRowConflict) → latest updatedAt
      [{ updatedAt: latest }],
    );

    const res = await request(app)
      .post("/jobs/7/documents")
      .send({
        driveFileId: "drive-doc-1",
        fileName: "permit.pdf",
        fileType: "application/pdf",
        category: "permit",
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
    const res = await request(app)
      .post("/jobs/7/documents")
      .send({
        driveFileId: "drive-doc-1",
        fileName: "permit.pdf",
      });

    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({
      error: expect.stringMatching(/expectedUpdatedAt is required/),
    });
  });

  it("returns 400 when expectedUpdatedAt is a malformed timestamp string", async () => {
    const res = await request(app)
      .post("/jobs/7/documents")
      .send({
        driveFileId: "drive-doc-1",
        fileName: "permit.pdf",
        expectedUpdatedAt: "not-a-date",
      });

    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({
      error: expect.stringMatching(/Invalid expectedUpdatedAt/),
    });
  });
});

describe("POST /jobs/:jobId/documents/upload (multipart job document upload — concurrency)", () => {
  let app: Express;

  beforeEach(() => {
    resetDbQueue();
    uploadFileToDriveMock.mockClear();
    deleteFileFromDriveMock.mockClear();
    uploadFileToDriveMock.mockResolvedValue({ driveFileId: "drive-id", webViewLink: "" });
    app = buildApp();
  });

  it("happy path: 201 when expectedUpdatedAt matches and returns the new updatedAt", async () => {
    const expected = new Date("2026-04-26T18:00:00.000Z");
    const newUpdatedAt = new Date("2026-04-26T18:05:00.000Z");

    queueDbResults(
      // 1) Pre-flight SELECT jobs at the expected version → row exists
      [{ id: 7 }],
      // 2) getRccNumberForJob: SELECT jobs (title, clientId)
      [{ title: "Driveway pour", clientId: 3 }],
      // 3) getRccNumberForJob: SELECT leads (rccNumber)
      [{ rccNumber: "RCC-2024" }],
      // 4) bumpRowUpdatedAtIfFresh: UPDATE jobs RETURNING updatedAt → success
      [{ updatedAt: newUpdatedAt }],
      // 5) INSERT job_documents → returns the inserted row
      [
        {
          id: 31,
          jobId: 7,
          companyId: 42,
          driveFileId: "drive-id",
          fileName: "permit.pdf",
          fileType: "application/pdf",
          category: "permit",
          notes: null,
        },
      ],
    );

    const res = await request(app)
      .post("/jobs/7/documents/upload")
      .field("expectedUpdatedAt", expected.toISOString())
      .field("category", "permit")
      .attach("file", Buffer.from("fake-pdf-bytes"), {
        filename: "permit.pdf",
        contentType: "application/pdf",
      });

    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      id: 31,
      jobId: 7,
      driveFileId: "drive-id",
      fileName: "permit.pdf",
      updatedAt: newUpdatedAt.toISOString(),
    });
    expect(uploadFileToDriveMock).toHaveBeenCalledTimes(1);
    expect(deleteFileFromDriveMock).not.toHaveBeenCalled();
  });

  it("returns 409 with the stale_write envelope and cleans up the orphaned Drive upload when the bump loses the race", async () => {
    const stale = new Date("2026-04-26T18:00:00.000Z");
    const latest = new Date("2026-04-26T19:00:00.000Z");

    // Drive upload succeeds with a specific id we can assert the cleanup
    // call against.
    uploadFileToDriveMock.mockResolvedValue({ driveFileId: "drive-orphan-1", webViewLink: "" });

    queueDbResults(
      // 1) Pre-flight SELECT jobs at the expected version → row exists (we
      //    only lose the race during the conditional UPDATE)
      [{ id: 7 }],
      // 2) getRccNumberForJob: SELECT jobs (title, clientId)
      [{ title: "Driveway pour", clientId: 3 }],
      // 3) getRccNumberForJob: SELECT leads (rccNumber)
      [{ rccNumber: "RCC-2024" }],
      // 4) bumpRowUpdatedAtIfFresh: UPDATE jobs RETURNING → empty (lost race)
      [],
      // 5) buildStaleRowConflict SELECT jobs → latest updatedAt
      [{ updatedAt: latest }],
    );

    const res = await request(app)
      .post("/jobs/7/documents/upload")
      .field("expectedUpdatedAt", stale.toISOString())
      .field("category", "permit")
      .attach("file", Buffer.from("fake-pdf-bytes"), {
        filename: "permit.pdf",
        contentType: "application/pdf",
      });

    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({
      code: "stale_write",
      current: { updatedAt: latest.toISOString() },
    });
    expect(typeof res.body.error).toBe("string");
    expect(res.body.error).toMatch(/modified by someone else/);
    // Drive upload happened (the pre-flight passed), and we cleaned up the
    // orphan with the just-uploaded driveFileId.
    expect(uploadFileToDriveMock).toHaveBeenCalledTimes(1);
    expect(deleteFileFromDriveMock).toHaveBeenCalledTimes(1);
    expect(deleteFileFromDriveMock).toHaveBeenCalledWith("drive-orphan-1");
  });
});

describe("POST /jobs/:jobId/documents/receipt-import (multipart receipt import — concurrency)", () => {
  let app: Express;

  beforeEach(() => {
    resetDbQueue();
    uploadFileToDriveMock.mockClear();
    deleteFileFromDriveMock.mockClear();
    uploadFileToDriveMock.mockResolvedValue({ driveFileId: "drive-id", webViewLink: "" });
    app = buildApp();
  });

  it("happy path: 201 when expectedUpdatedAt matches and returns document + expense + new updatedAt", async () => {
    const expected = new Date("2026-04-26T20:00:00.000Z");
    const newUpdatedAt = new Date("2026-04-26T20:05:00.000Z");

    uploadFileToDriveMock.mockResolvedValue({ driveFileId: "drive-receipt-1", webViewLink: "" });

    queueDbResults(
      // 1) Pre-flight SELECT jobs at the expected version → row exists
      [{ id: 7 }],
      // 2) getRccNumberForJob: SELECT jobs (title, clientId)
      [{ title: "Driveway pour", clientId: 3 }],
      // 3) getRccNumberForJob: SELECT leads (rccNumber)
      [{ rccNumber: "RCC-2024" }],
      // 4) bumpRowUpdatedAtIfFresh: UPDATE jobs RETURNING updatedAt → success
      [{ updatedAt: newUpdatedAt }],
      // 5) tx.insert(jobDocumentsTable) → inserted document row
      [
        {
          id: 41,
          jobId: 7,
          companyId: 42,
          driveFileId: "drive-receipt-1",
          fileName: "receipt.jpg",
          fileType: "image/jpeg",
          category: "receipt",
          notes: null,
        },
      ],
      // 6) tx.insert(jobExpensesTable) → inserted expense row
      [
        {
          id: 51,
          jobId: 7,
          companyId: 42,
          category: "materials",
          description: "Home Depot",
          amount: "123.45",
          receiptDriveFileId: "drive-receipt-1",
          date: "2026-04-26",
          notes: null,
        },
      ],
    );

    const res = await request(app)
      .post("/jobs/7/documents/receipt-import")
      .field("expectedUpdatedAt", expected.toISOString())
      .field("vendor", "Home Depot")
      .field("amount", "123.45")
      .field("date", "2026-04-26")
      .field("expenseCategory", "materials")
      .attach("file", Buffer.from("fake-image-bytes"), {
        filename: "receipt.jpg",
        contentType: "image/jpeg",
      });

    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      document: {
        id: 41,
        driveFileId: "drive-receipt-1",
        category: "receipt",
      },
      expense: {
        id: 51,
        description: "Home Depot",
        amount: "123.45",
        receiptDriveFileId: "drive-receipt-1",
      },
      updatedAt: newUpdatedAt.toISOString(),
    });
    expect(uploadFileToDriveMock).toHaveBeenCalledTimes(1);
    expect(deleteFileFromDriveMock).not.toHaveBeenCalled();
  });

  it("returns 409 with the stale_write envelope and cleans up the orphaned Drive upload when the bump loses the race", async () => {
    const stale = new Date("2026-04-26T20:00:00.000Z");
    const latest = new Date("2026-04-26T21:00:00.000Z");

    uploadFileToDriveMock.mockResolvedValue({ driveFileId: "drive-orphan-receipt", webViewLink: "" });

    queueDbResults(
      // 1) Pre-flight SELECT jobs at the expected version → row exists
      [{ id: 7 }],
      // 2) getRccNumberForJob: SELECT jobs (title, clientId)
      [{ title: "Driveway pour", clientId: 3 }],
      // 3) getRccNumberForJob: SELECT leads (rccNumber)
      [{ rccNumber: "RCC-2024" }],
      // 4) bumpRowUpdatedAtIfFresh: UPDATE jobs RETURNING → empty (lost race)
      [],
      // 5) buildStaleRowConflict SELECT jobs → latest updatedAt
      [{ updatedAt: latest }],
    );

    const res = await request(app)
      .post("/jobs/7/documents/receipt-import")
      .field("expectedUpdatedAt", stale.toISOString())
      .field("vendor", "Home Depot")
      .field("amount", "123.45")
      .field("date", "2026-04-26")
      .field("expenseCategory", "materials")
      .attach("file", Buffer.from("fake-image-bytes"), {
        filename: "receipt.jpg",
        contentType: "image/jpeg",
      });

    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({
      code: "stale_write",
      current: { updatedAt: latest.toISOString() },
    });
    expect(typeof res.body.error).toBe("string");
    expect(res.body.error).toMatch(/modified by someone else/);
    expect(uploadFileToDriveMock).toHaveBeenCalledTimes(1);
    expect(deleteFileFromDriveMock).toHaveBeenCalledTimes(1);
    expect(deleteFileFromDriveMock).toHaveBeenCalledWith("drive-orphan-receipt");
  });
});

describe("DELETE /jobs/:jobId/documents/:docId (job document delete — concurrency)", () => {
  let app: Express;

  beforeEach(() => {
    resetDbQueue();
    uploadFileToDriveMock.mockClear();
    deleteFileFromDriveMock.mockClear();
    app = buildApp();
  });

  it("happy path: 200 when expectedUpdatedAt is passed via query string and matches", async () => {
    const expected = new Date("2026-04-26T22:00:00.000Z");
    const newUpdatedAt = new Date("2026-04-26T22:05:00.000Z");

    queueDbResults(
      // 1) Pre-flight SELECT jobs at the expected version → row exists
      [{ id: 7 }],
      // 2) SELECT job_documents → row exists with a Drive file id
      [{ driveFileId: "drive-existing-1" }],
      // 3) bumpRowUpdatedAtIfFresh: UPDATE jobs RETURNING updatedAt → success
      [{ updatedAt: newUpdatedAt }],
      // 4) DELETE job_documents → no return value needed
      [],
    );

    const res = await request(app)
      .delete(`/jobs/7/documents/17?expectedUpdatedAt=${encodeURIComponent(expected.toISOString())}`);

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      success: true,
      updatedAt: newUpdatedAt.toISOString(),
    });
    // The route also asks Drive to remove the underlying file.
    expect(deleteFileFromDriveMock).toHaveBeenCalledTimes(1);
    expect(deleteFileFromDriveMock).toHaveBeenCalledWith("drive-existing-1");
  });

  it("returns 409 with the stale_write envelope when the query-string expectedUpdatedAt is out-of-date", async () => {
    const stale = new Date("2026-04-26T22:00:00.000Z");
    const latest = new Date("2026-04-26T23:00:00.000Z");

    queueDbResults(
      // 1) Pre-flight SELECT jobs at the expected version → no row
      [],
      // 2) buildStaleRowConflict SELECT jobs → latest updatedAt
      [{ updatedAt: latest }],
    );

    const res = await request(app)
      .delete(`/jobs/7/documents/17?expectedUpdatedAt=${encodeURIComponent(stale.toISOString())}`);

    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({
      code: "stale_write",
      current: { updatedAt: latest.toISOString() },
    });
    expect(typeof res.body.error).toBe("string");
    expect(res.body.error).toMatch(/modified by someone else/);
    // Pre-flight blocked us before any Drive work happened.
    expect(deleteFileFromDriveMock).not.toHaveBeenCalled();
  });

  // Two-way permit sync: deleting the *last* permit doc must walk back the
  // job's auto-approval (permitCompletedAt) so the RTP checklist + dashboard
  // don't keep showing "approved" with no document behind it.
  it("clears permitCompletedAt when deleting the last permit document", async () => {
    const expected = new Date("2026-04-27T10:00:00.000Z");
    const newUpdatedAt = new Date("2026-04-27T10:05:00.000Z");

    queueDbResults(
      // 1) Pre-flight SELECT jobs at the expected version → row exists
      [{ id: 7 }],
      // 2) SELECT job_documents → the permit doc being deleted
      [{ driveFileId: "drive-permit-1", category: "permit" }],
      // 3) COUNT other permit docs → none remain
      [{ count: 0 }],
      // 4) UPDATE jobs (bump + null permitCompletedAt) RETURNING updatedAt
      [{ updatedAt: newUpdatedAt }],
      // 5) DELETE job_documents
      [],
    );

    const res = await request(app)
      .delete(`/jobs/7/documents/17?expectedUpdatedAt=${encodeURIComponent(expected.toISOString())}`);

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ success: true, updatedAt: newUpdatedAt.toISOString() });

    // The job update nulled out permitCompletedAt as part of the bump.
    const jobUpdate = dbOperations.find((op) => op.method === "update" && op.table === jobsTable);
    expect(jobUpdate?.setArgs?.[0]).toMatchObject({ permitCompletedAt: null });
    expect(deleteFileFromDriveMock).toHaveBeenCalledWith("drive-permit-1");
  });

  // When another permit doc is still on file, the approval stands — only the
  // updatedAt bump happens, permitCompletedAt is left alone.
  it("keeps permitCompletedAt when other permit documents remain", async () => {
    const expected = new Date("2026-04-27T11:00:00.000Z");
    const newUpdatedAt = new Date("2026-04-27T11:05:00.000Z");

    queueDbResults(
      // 1) Pre-flight SELECT jobs at the expected version → row exists
      [{ id: 7 }],
      // 2) SELECT job_documents → the permit doc being deleted
      [{ driveFileId: "drive-permit-2", category: "permit" }],
      // 3) COUNT other permit docs → one still remains
      [{ count: 1 }],
      // 4) bumpRowUpdatedAtIfFresh: UPDATE jobs RETURNING updatedAt
      [{ updatedAt: newUpdatedAt }],
      // 5) DELETE job_documents
      [],
    );

    const res = await request(app)
      .delete(`/jobs/7/documents/18?expectedUpdatedAt=${encodeURIComponent(expected.toISOString())}`);

    expect(res.status).toBe(200);
    const jobUpdate = dbOperations.find((op) => op.method === "update" && op.table === jobsTable);
    // Plain bump only — no permitCompletedAt in the set payload.
    expect(jobUpdate?.setArgs?.[0]).not.toHaveProperty("permitCompletedAt");
  });

  // A non-permit doc deletion never touches the count query or permit state.
  it("does not run the permit count for a non-permit document", async () => {
    const expected = new Date("2026-04-27T12:00:00.000Z");
    const newUpdatedAt = new Date("2026-04-27T12:05:00.000Z");

    queueDbResults(
      // 1) Pre-flight SELECT jobs at the expected version → row exists
      [{ id: 7 }],
      // 2) SELECT job_documents → a survey doc (not a permit)
      [{ driveFileId: "drive-survey-1", category: "survey" }],
      // 3) bumpRowUpdatedAtIfFresh: UPDATE jobs RETURNING updatedAt
      [{ updatedAt: newUpdatedAt }],
      // 4) DELETE job_documents
      [],
    );

    const res = await request(app)
      .delete(`/jobs/7/documents/19?expectedUpdatedAt=${encodeURIComponent(expected.toISOString())}`);

    expect(res.status).toBe(200);
    // Exactly two selects: the job pre-flight + the doc lookup. No count query.
    const selects = dbOperations.filter((op) => op.method === "select");
    expect(selects).toHaveLength(2);
    const jobUpdate = dbOperations.find((op) => op.method === "update" && op.table === jobsTable);
    expect(jobUpdate?.setArgs?.[0]).not.toHaveProperty("permitCompletedAt");
  });
});
