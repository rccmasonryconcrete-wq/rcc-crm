import { describe, it, expect, beforeEach, vi } from "vitest";
import express, { type Express } from "express";
import request from "supertest";

vi.mock("@workspace/db", async () => {
  const actual = await vi.importActual<typeof import("@workspace/db")>("@workspace/db");
  const { mockDb } = await import("../test/dbMock");
  return { ...actual, db: mockDb };
});

// Drive is external; uploads only need the returned file id and downloads
// only need a readable stream.
vi.mock("../lib/googleDrive", () => ({
  uploadFileToJobFolder: vi.fn(async () => ({
    driveFileId: "drive-file-1",
    webViewLink: "https://drive.example/file",
  })),
  downloadFileFromDrive: vi.fn(async () => ({
    stream: new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("%PDF-1.4 fake body"));
        controller.close();
      },
    }),
    mimeType: "application/pdf",
    size: 18,
  })),
  isDriveNotFoundError: vi.fn(() => false),
}));

import { platUploadPublicRouter } from "./plat-upload";
import { jobDocumentsTable, notificationsTable } from "@workspace/db";
import { queueDbResults, resetDbQueue, dbOperations } from "../test/dbMock";
import { uploadFileToJobFolder, downloadFileFromDrive } from "../lib/googleDrive";
import { PgDialect } from "drizzle-orm/pg-core";
import type { SQL } from "drizzle-orm";

const pgDialect = new PgDialect();
function renderWhere(where: unknown): string {
  return pgDialect.sqlToQuery(where as SQL).sql;
}

function buildApp(): Express {
  const app = express();
  app.use(platUploadPublicRouter);
  return app;
}

const TOKEN = "cafebabe";

// A plat-upload token minted at signing time for a permit-flagged quote.
const platToken = {
  token: TOKEN,
  documentType: "plat_upload" as const,
  documentId: 4576,
  attachmentIndex: null,
  clientId: 88,
  companyId: 42,
  status: "pending",
};

describe("GET /plat-upload/:token (public landing info)", () => {
  let app: Express;
  beforeEach(() => {
    resetDbQueue();
    vi.clearAllMocks();
    app = buildApp();
  });

  it("returns the client first name and quote number for a valid token", async () => {
    // 1. select signing_tokens (plat_upload) → [token]
    // 2. select clients                      → [client]
    // 3. select estimates                    → [estimate]
    queueDbResults(
      [platToken],
      [{ firstName: "Jane" }],
      [{ estimateNumber: "RCC 7001" }],
    );

    const res = await request(app).get(`/plat-upload/${TOKEN}`);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      clientFirstName: "Jane",
      estimateNumber: "RCC 7001",
    });
  });

  it("404s for an unknown token", async () => {
    queueDbResults([]);
    const res = await request(app).get(`/plat-upload/nope`);
    expect(res.status).toBe(404);
  });

  it("404s for a token of a different documentType (estimate signing token)", async () => {
    // The loadPlatToken SELECT filters on documentType = 'plat_upload', so a
    // signing token for an estimate never matches — the queue resolves [].
    queueDbResults([]);
    const res = await request(app).get(`/plat-upload/${TOKEN}`);
    expect(res.status).toBe(404);
  });

  it("returns project info and only client-safe documents when the job resolves", async () => {
    // 1. select signing_tokens              → [token]
    // 2. select clients                     → [client]
    // 3. select estimates                   → [estimate]
    // 4. select companies (identity)        → [company]
    // 5. select jobs (tier 1: RCC title)    → [job]
    // 6. select job_documents (allow-list)  → [docs]
    queueDbResults(
      [platToken],
      [{ firstName: "Jane" }],
      [{ estimateNumber: "RCC 7001" }],
      [{ name: "Acme Masonry" }],
      [
        {
          id: 555,
          title: "RCC #RCC 7001 — Jane Doe",
          status: "scheduled",
          startDate: "2026-09-07",
          address: "123 Main St",
          permitAppSubmitted: true,
          permitApprovedOverride: null,
          permitCompletedAt: null,
        },
      ],
      [
        {
          id: 9001,
          fileName: "signed-quote.pdf",
          fileType: "application/pdf",
          category: "signed-quote",
          createdAt: new Date("2026-08-01T12:00:00Z"),
        },
      ],
    );

    const res = await request(app).get(`/plat-upload/${TOKEN}`);
    expect(res.status).toBe(200);
    expect(res.body.project).toMatchObject({
      title: "RCC #RCC 7001 — Jane Doe",
      status: "scheduled",
      startDate: "2026-09-07",
      address: "123 Main St",
      permitAppSubmitted: true,
      permitApproved: false,
    });
    // No financial fields ever cross this public boundary.
    expect(JSON.stringify(res.body)).not.toMatch(/totalValue|deposit|payout/i);
    expect(res.body.documents).toEqual([
      expect.objectContaining({ id: 9001, category: "signed-quote" }),
    ]);

    // The document query itself must filter on the category allow-list —
    // receipts / sub-invoices must be excluded in SQL, not post-hoc.
    const docSelect = dbOperations.find(
      (o) => o.method === "select" && o.table === jobDocumentsTable,
    );
    expect(docSelect).toBeDefined();
    const where = renderWhere(docSelect?.whereArgs?.[0]);
    expect(where).toContain('"category" in (');
  });

  it("still works as a plain upload page when no job exists yet", async () => {
    // 1. token, 2. client, 3. estimate, 4. identity,
    // 5. jobs tier 1 → [], 6. jobs tier 2 → []
    queueDbResults(
      [platToken],
      [{ firstName: "Jane" }],
      [{ estimateNumber: "RCC 7001" }],
      [{ name: "Acme Masonry" }],
      [],
      [],
    );
    const res = await request(app).get(`/plat-upload/${TOKEN}`);
    expect(res.status).toBe(200);
    expect(res.body.project).toBeNull();
    expect(res.body.documents).toEqual([]);
  });
});

describe("GET /plat-upload/:token/documents/:docId/download (public document download)", () => {
  let app: Express;
  beforeEach(() => {
    resetDbQueue();
    vi.clearAllMocks();
    app = buildApp();
  });

  const jobRow = {
    id: 555,
    title: "RCC #RCC 7001 — Jane Doe",
    status: "scheduled",
    startDate: "2026-09-07",
    address: "123 Main St",
    permitAppSubmitted: false,
    permitApprovedOverride: null,
    permitCompletedAt: null,
  };

  it("streams a client-safe document as an attachment", async () => {
    // 1. select signing_tokens             → [token]
    // 2. select estimates                  → [estimate]
    // 3. select jobs (tier 1: RCC title)   → [job]
    // 4. select job_documents (allow-list) → [doc]
    queueDbResults(
      [platToken],
      [{ estimateNumber: "RCC 7001" }],
      [jobRow],
      [{ driveFileId: "drive-file-1", fileName: "signed-quote.pdf" }],
    );

    const res = await request(app).get(
      `/plat-upload/${TOKEN}/documents/9001/download`,
    );
    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toContain("application/pdf");
    expect(res.headers["content-disposition"]).toContain("attachment");
    expect(res.headers["content-disposition"]).toContain("signed-quote.pdf");
    expect(downloadFileFromDrive).toHaveBeenCalledWith("drive-file-1");

    // The lookup joins document id + job + company + category allow-list in
    // ONE where clause — knowing a doc id is never enough on its own.
    const docSelect = dbOperations.find(
      (o) => o.method === "select" && o.table === jobDocumentsTable,
    );
    const where = renderWhere(docSelect?.whereArgs?.[0]);
    expect(where).toContain('"id" =');
    expect(where).toContain('"job_id" =');
    expect(where).toContain('"category" in (');
  });

  it("404s for a document outside the allow-list (e.g. a receipt)", async () => {
    // The allow-list is part of the SQL where clause, so a receipt-category
    // doc resolves to no row → 404 without ever touching Drive.
    queueDbResults(
      [platToken],
      [{ estimateNumber: "RCC 7001" }],
      [jobRow],
      [],
    );
    const res = await request(app).get(
      `/plat-upload/${TOKEN}/documents/9002/download`,
    );
    expect(res.status).toBe(404);
    expect(downloadFileFromDrive).not.toHaveBeenCalled();
  });

  it("404s when the job cannot be resolved", async () => {
    // 1. token, 2. estimate, 3. jobs tier 1 → [], 4. jobs tier 2 → []
    queueDbResults([platToken], [{ estimateNumber: "RCC 7001" }], [], []);
    const res = await request(app).get(
      `/plat-upload/${TOKEN}/documents/9001/download`,
    );
    expect(res.status).toBe(404);
    expect(downloadFileFromDrive).not.toHaveBeenCalled();
  });

  it("404s for an invalid token without touching the job folder", async () => {
    queueDbResults([]);
    const res = await request(app).get(
      `/plat-upload/nope/documents/9001/download`,
    );
    expect(res.status).toBe(404);
    expect(downloadFileFromDrive).not.toHaveBeenCalled();
  });
});

describe("POST /plat-upload/:token/upload (public plat upload)", () => {
  let app: Express;
  beforeEach(() => {
    resetDbQueue();
    vi.clearAllMocks();
    app = buildApp();
  });

  it("stores the file under the plat-of-survey category and notifies admins", async () => {
    // 1. select signing_tokens (plat_upload)   → [token]
    // 2. select estimates (rcc number)         → [estimate]
    // 3. select jobs (tier 1: title RCC match) → [job]
    // 4. select clients (name for notif)       → [client]
    // 5. insert job_documents .returning       → [doc]
    // 6. insert notifications                  → []
    queueDbResults(
      [platToken],
      [{ estimateNumber: "RCC 7001" }],
      [{ id: 555, title: "Patio job" }],
      [{ firstName: "Jane", lastName: "Doe" }],
      [{ id: 9001, fileName: "plat.pdf" }],
      [],
    );

    const res = await request(app)
      .post(`/plat-upload/${TOKEN}/upload`)
      .attach("file", Buffer.from("%PDF-1.4 fake"), {
        filename: "plat.pdf",
        contentType: "application/pdf",
      });

    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ success: true, fileName: "plat.pdf" });

    // Drive upload targeted the job's folder via the quote's rcc number.
    expect(uploadFileToJobFolder).toHaveBeenCalledWith(
      42,
      "RCC 7001",
      "Patio job",
      expect.any(Buffer),
      "plat.pdf",
      "application/pdf",
    );

    // The document row lands in the dedicated plat-of-survey category.
    const docInsert = dbOperations.find(
      (o) => o.method === "insert" && o.table === jobDocumentsTable,
    );
    expect(docInsert?.valuesArgs?.[0]).toMatchObject({
      jobId: 555,
      companyId: 42,
      driveFileId: "drive-file-1",
      category: "plat-of-survey",
    });

    // Admins get an in-app alert deep-linking to the job folder.
    const notifInsert = dbOperations.find(
      (o) => o.method === "insert" && o.table === notificationsTable,
    );
    expect(notifInsert?.valuesArgs?.[0]).toMatchObject({
      companyId: 42,
      type: "plat_of_survey_uploaded",
      relatedType: "job",
      relatedId: 555,
    });
  });

  it("rejects disallowed file types", async () => {
    queueDbResults([platToken]);
    const res = await request(app)
      .post(`/plat-upload/${TOKEN}/upload`)
      .attach("file", Buffer.from("MZ fake exe"), {
        filename: "virus.exe",
        contentType: "application/octet-stream",
      });
    expect(res.status).toBe(400);
    expect(uploadFileToJobFolder).not.toHaveBeenCalled();
  });

  it("scopes the upload to the quote's own job when the client has several open jobs", async () => {
    // Regression: a client with two open jobs must get the file in the job
    // created for THIS quote (title `RCC #<estimateNumber> — …`), never the
    // latest open job.
    // 1. select signing_tokens                  → [token]
    // 2. select estimates                       → [estimate RCC 7001]
    // 3. select jobs (tier 1: title RCC match)  → [job for quote A]
    // 4. select clients                         → [client]
    // 5. insert job_documents .returning        → [doc]
    // 6. insert notifications                   → []
    queueDbResults(
      [platToken],
      [{ estimateNumber: "RCC 7001" }],
      [{ id: 555, title: "RCC #RCC 7001 — Jane Doe" }],
      [{ firstName: "Jane", lastName: "Doe" }],
      [{ id: 9001, fileName: "plat.pdf" }],
      [],
    );

    const res = await request(app)
      .post(`/plat-upload/${TOKEN}/upload`)
      .attach("file", Buffer.from("%PDF-1.4 fake"), {
        filename: "plat.pdf",
        contentType: "application/pdf",
      });

    expect(res.status).toBe(201);
    const docInsert = dbOperations.find(
      (o) => o.method === "insert" && o.table === jobDocumentsTable,
    );
    expect(docInsert?.valuesArgs?.[0]).toMatchObject({ jobId: 555 });
  });

  it("refuses with 409 when the quote matches no job and the client has multiple open jobs", async () => {
    // Regression: with no precise RCC-title match and 2+ open jobs, guessing
    // could inject the file into the wrong project — refuse instead.
    // 1. select signing_tokens                  → [token]
    // 2. select estimates                       → [estimate]
    // 3. select jobs (tier 1: title RCC match)  → []
    // 4. select jobs (tier 2: client fallback)  → [job A, job B]
    queueDbResults(
      [platToken],
      [{ estimateNumber: "RCC 7001" }],
      [],
      [
        { id: 555, title: "Patio job" },
        { id: 444, title: "Driveway job" },
      ],
    );

    const res = await request(app)
      .post(`/plat-upload/${TOKEN}/upload`)
      .attach("file", Buffer.from("%PDF-1.4 fake"), {
        filename: "plat.pdf",
        contentType: "application/pdf",
      });

    expect(res.status).toBe(409);
    expect(res.body.error).toMatch(/couldn't automatically match/i);
    expect(uploadFileToJobFolder).not.toHaveBeenCalled();
  });

  it("returns a friendly 409 when the job folder does not exist yet", async () => {
    // 1. select signing_tokens                  → [token]
    // 2. select estimates                       → []  (no estimate number)
    // 3. select jobs (tier 2: client fallback)  → []  (job row not created yet)
    queueDbResults([platToken], [], []);
    const res = await request(app)
      .post(`/plat-upload/${TOKEN}/upload`)
      .attach("file", Buffer.from("%PDF-1.4 fake"), {
        filename: "plat.pdf",
        contentType: "application/pdf",
      });
    expect(res.status).toBe(409);
    expect(res.body.error).toMatch(/try again/i);
    expect(uploadFileToJobFolder).not.toHaveBeenCalled();
  });

  it("404s for an invalid token without touching Drive", async () => {
    queueDbResults([]);
    const res = await request(app)
      .post(`/plat-upload/nope/upload`)
      .attach("file", Buffer.from("%PDF-1.4 fake"), {
        filename: "plat.pdf",
        contentType: "application/pdf",
      });
    expect(res.status).toBe(404);
    expect(uploadFileToJobFolder).not.toHaveBeenCalled();
  });
});
