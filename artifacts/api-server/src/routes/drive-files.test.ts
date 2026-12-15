import { describe, it, expect, beforeEach, vi } from "vitest";
import express, { type Express, type Request, type Response, type NextFunction } from "express";
import request from "supertest";

vi.mock("@workspace/db", async () => {
  const actual = await vi.importActual<typeof import("@workspace/db")>("@workspace/db");
  const { mockDb } = await import("../test/dbMock");
  return { ...actual, db: mockDb };
});

// Stub the network-touching Drive call but keep the real DriveApiError /
// isDriveNotFoundError helpers so the route's catch block runs unchanged.
vi.mock("../lib/googleDrive", async () => {
  const actual = await vi.importActual<typeof import("../lib/googleDrive")>("../lib/googleDrive");
  return {
    ...actual,
    downloadFileFromDrive: vi.fn(),
  };
});

import driveFilesRouter from "./drive-files";
import { downloadFileFromDrive, DriveApiError } from "../lib/googleDrive";
import { queueDbResults, resetDbQueue, dbOperations, transactionCalls } from "../test/dbMock";

const downloadFileFromDriveMock = vi.mocked(downloadFileFromDrive);

type AuthState = { isAuth: boolean; companyId?: number };
let authState: AuthState = { isAuth: false };

function buildApp(): Express {
  const app = express();
  app.use(express.json());
  app.use((req: Request, _res: Response, next: NextFunction) => {
    // The route reads req.isAuthenticated() and req.user?.companyId; passport
    // isn't installed in tests, so we stub both ourselves.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (req as any).isAuthenticated = () => authState.isAuth;
    if (authState.isAuth) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (req as any).user = { companyId: authState.companyId };
    }
    next();
  });
  app.use(driveFilesRouter);
  return app;
}

function makeDriveStream(content: string) {
  const buf = Buffer.from(content);
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(buf);
      controller.close();
    },
  });
  return { stream, mimeType: "image/jpeg", size: String(buf.length) };
}

describe("GET /drive/files/:fileId — file download authorization", () => {
  let app: Express;

  beforeEach(() => {
    resetDbQueue();
    downloadFileFromDriveMock.mockReset();
    authState = { isAuth: false };
    app = buildApp();
  });

  describe("session-authenticated admin", () => {
    it("can fetch a file that belongs to their company", async () => {
      authState = { isAuth: true, companyId: 42 };

      queueDbResults(
        // 1) isLeadAttachmentForCompany → not a lead attachment
        [],
        // 2) isKnownDriveFileForCompany / job_photos → matches in this company
        [{ id: 99 }],
      );
      downloadFileFromDriveMock.mockResolvedValue(makeDriveStream("hello-bytes"));

      const res = await request(app).get("/drive/files/drive-file-1");

      expect(res.status).toBe(200);
      expect(res.headers["content-type"]).toContain("image/jpeg");
      expect(downloadFileFromDriveMock).toHaveBeenCalledWith("drive-file-1");
    });

    it("returns 404 for a file that does not belong to their company", async () => {
      authState = { isAuth: true, companyId: 42 };

      queueDbResults(
        // 1) isLeadAttachmentForCompany → no row in this company
        [],
        // 2) job_photos → no row
        [],
        // 3) job_documents → no row
        [],
        // 4) job_expenses → no row
        [],
        // 5) estimates LIKE search → no candidates
        [],
      );

      const res = await request(app).get("/drive/files/other-company-file");

      expect(res.status).toBe(404);
      expect(res.body).toMatchObject({ error: "File not found" });
      expect(downloadFileFromDriveMock).not.toHaveBeenCalled();
    });

    it("responds 404 (not 500) when Google Drive reports the authorized file no longer exists", async () => {
      authState = { isAuth: true, companyId: 42 };

      queueDbResults(
        // 1) isLeadAttachmentForCompany → no
        [],
        // 2) job_photos → match (so authorization passes)
        [{ id: 7 }],
      );
      downloadFileFromDriveMock.mockRejectedValue(
        new DriveApiError(404, "Drive metadata fetch failed (404)"),
      );

      const res = await request(app).get("/drive/files/drive-file-1");

      expect(res.status).toBe(404);
      expect(res.body).toMatchObject({ error: "File not found" });
    });
  });

  describe("worker bearer token", () => {
    it("can fetch a lead attachment for a lead they are currently assigned to", async () => {
      queueDbResults(
        // 1) resolveWorkerCompany (outside the tx) → worker exists
        [{ id: 5, companyId: 42 }],
        // 2) isLeadAttachmentForAssignedWorker → row exists → authorized
        [{ id: 1 }],
      );
      downloadFileFromDriveMock.mockResolvedValue(makeDriveStream("worker-bytes"));

      const res = await request(app)
        .get("/drive/files/lead-att-assigned")
        .set("Authorization", "Bearer worker-token");

      expect(res.status).toBe(200);
      expect(downloadFileFromDriveMock).toHaveBeenCalledWith("lead-att-assigned");
    });

    it("can fetch a customer-uploaded request-info photo when the estimate's lead is assigned to them", async () => {
      // Customer photos live in `estimates.notes` JSON, not lead_attachments.
      // An assigned worker should still be able to load them in the worker
      // portal — via the assignment-scoped estimates search (estimates link
      // to leads by estimateNumber == leads.rccNumber).
      queueDbResults(
        // 1) resolveWorkerCompany → member worker
        [{ id: 5, companyId: 42, role: "member" }],
        // 2) isLeadAttachmentForAssignedWorker → no row (not a lead att)
        [],
        // 3) isOwnWorkerTaxForm → no row
        [],
        // 4) own job_photos → no row
        [],
        // 5) assigned-job job_photos → no row
        [],
        // 6) assigned-job job_documents → no row
        [],
        // 7) assigned-lead estimates LIKE search → one candidate whose
        //    notes references our id
        [{
          notes: JSON.stringify({
            photos: [{ driveFileId: "drive-customer-1", fileName: "porch.jpg", source: "request-info" }],
          }),
        }],
      );
      downloadFileFromDriveMock.mockResolvedValue(makeDriveStream("customer-bytes"));

      const res = await request(app)
        .get("/drive/files/drive-customer-1")
        .set("Authorization", "Bearer worker-token");

      expect(res.status).toBe(200);
      expect(downloadFileFromDriveMock).toHaveBeenCalledWith("drive-customer-1");
    });

    it("cannot fetch a lead attachment for a lead they are NOT assigned to (404)", async () => {
      queueDbResults(
        // 1) resolveWorkerCompany → member worker
        [{ id: 5, companyId: 42, role: "member" }],
        // 2) isLeadAttachmentForAssignedWorker → no row (worker not assigned)
        [],
        // 3) isOwnWorkerTaxForm → no row
        [],
        // Falls through to the assignment-scoped member checks, which must
        // also miss (lead attachments aren't tracked in job_* tables).
        // 4) own job_photos → no row
        [],
        // 5) assigned-job job_photos → no row
        [],
        // 6) assigned-job job_documents → no row
        [],
        // 7) assigned-lead estimates LIKE search → no candidates
        [],
      );

      const res = await request(app)
        .get("/drive/files/lead-att-other")
        .set("Authorization", "Bearer worker-token");

      expect(res.status).toBe(404);
      expect(res.body).toMatchObject({ error: "File not found" });
      expect(downloadFileFromDriveMock).not.toHaveBeenCalled();
    });

    it("member worker can fetch a photo on a job they are assigned to", async () => {
      queueDbResults(
        [{ id: 5, companyId: 42, role: "member" }],
        // lead attachment → no; own tax form → no; own photo → no
        [], [], [],
        // assigned-job photo join → match
        [{ id: 71 }],
      );
      downloadFileFromDriveMock.mockResolvedValue(makeDriveStream("photo-bytes"));

      const res = await request(app)
        .get("/drive/files/assigned-job-photo")
        .set("Authorization", "Bearer worker-token");

      expect(res.status).toBe(200);
      expect(downloadFileFromDriveMock).toHaveBeenCalledWith("assigned-job-photo");
    });

    it("member worker can fetch a photo they uploaded themselves", async () => {
      queueDbResults(
        [{ id: 5, companyId: 42, role: "member" }],
        // lead attachment → no; own tax form → no
        [], [],
        // own-photo check (jobPhotos.workerId = caller) → match
        [{ id: 72 }],
      );
      downloadFileFromDriveMock.mockResolvedValue(makeDriveStream("own-bytes"));

      const res = await request(app)
        .get("/drive/files/own-upload")
        .set("Authorization", "Bearer worker-token");

      expect(res.status).toBe(200);
    });

    it("member worker can fetch a non-financial document on an assigned job", async () => {
      queueDbResults(
        [{ id: 5, companyId: 42, role: "member" }],
        // lead att → no; own tax form → no; own photo → no; assigned photo → no
        [], [], [], [],
        // assigned-job document join → match, permitted category
        [{ id: 81, category: "permit" }],
      );
      downloadFileFromDriveMock.mockResolvedValue(makeDriveStream("permit-bytes"));

      const res = await request(app)
        .get("/drive/files/assigned-permit-doc")
        .set("Authorization", "Bearer worker-token");

      expect(res.status).toBe(200);
      expect(downloadFileFromDriveMock).toHaveBeenCalledWith("assigned-permit-doc");
    });

    it("member worker CANNOT fetch a financial document (signed-quote) even on their OWN assigned job (404)", async () => {
      // The worker folder endpoint redacts signed quotes, receipts, and sub
      // invoices; the download route must enforce the same policy or the
      // redaction is bypassable by driveFileId.
      queueDbResults(
        [{ id: 5, companyId: 42, role: "member" }],
        // lead att → no; own tax form → no; own photo → no; assigned photo → no
        [], [], [], [],
        // assigned-job document join → row exists but category is hidden
        [{ id: 82, category: "signed-quote" }],
        // assigned-lead estimates search → no candidates
        [],
      );

      const res = await request(app)
        .get("/drive/files/assigned-signed-quote")
        .set("Authorization", "Bearer worker-token");

      expect(res.status).toBe(404);
      expect(downloadFileFromDriveMock).not.toHaveBeenCalled();
    });

    it("member worker CANNOT fetch another job's document by guessing its driveFileId (404)", async () => {
      // The assignment joins exclude jobs the worker isn't assigned to, so
      // every member-scoped check misses even though the file DOES exist in
      // the company. Opaque Drive ids are not an authorization boundary.
      queueDbResults(
        [{ id: 5, companyId: 42, role: "member" }],
        // lead att → no; own tax form → no; own photo → no;
        // assigned-job photo join → no; assigned-job document join → no;
        // assigned-lead estimates search → no
        [], [], [], [], [], [],
      );

      const res = await request(app)
        .get("/drive/files/other-jobs-doc")
        .set("Authorization", "Bearer worker-token");

      expect(res.status).toBe(404);
      expect(downloadFileFromDriveMock).not.toHaveBeenCalled();
    });

    it("PM/foreman worker tokens retain company-wide access to job files", async () => {
      queueDbResults(
        // resolveWorkerCompany → project manager
        [{ id: 6, companyId: 42, role: "project_manager" }],
        // lead attachment → no; own tax form → no
        [], [],
        // company-wide isKnownDriveFileForCompany: job_photos → match
        [{ id: 91 }],
      );
      downloadFileFromDriveMock.mockResolvedValue(makeDriveStream("pm-bytes"));

      const res = await request(app)
        .get("/drive/files/any-company-photo")
        .set("Authorization", "Bearer pm-token");

      expect(res.status).toBe(200);
      expect(downloadFileFromDriveMock).toHaveBeenCalledWith("any-company-photo");
    });
  });

  describe("worker tax form access", () => {
    // Tax forms are a sensitive admin-scoped resource: a worker may only
    // ever fetch their OWN W-4/W-9 (so the worker portal can show a
    // "View" link). Other workers' tax forms must remain admin-only even
    // when the caller knows or guesses the driveFileId.
    it("worker A can fetch their OWN tax form via /drive/files/:fileId", async () => {
      queueDbResults(
        // 1) resolveWorkerCompany (outer db) → worker A
        [{ id: 5, companyId: 42 }],
        // 2) isLeadAttachmentForAssignedWorker (tx) → not a lead att
        [],
        // 3) isOwnWorkerTaxForm (tx) → match → authorized
        [{ id: 5 }],
      );
      downloadFileFromDriveMock.mockResolvedValue(makeDriveStream("tax-bytes"));

      const res = await request(app)
        .get("/drive/files/drive-tax-form-A")
        .set("Authorization", "Bearer worker-A-token");

      expect(res.status).toBe(200);
      expect(downloadFileFromDriveMock).toHaveBeenCalledWith("drive-tax-form-A");
    });

    it("worker A CANNOT fetch worker B's tax form even when they guess the driveFileId (404)", async () => {
      // Worker B's tax form lives on workersTable.taxFormDriveFileId, NOT
      // on any of the job_* tables checked by isKnownDriveFileForCompany.
      // The worker-token branch only consults isOwnWorkerTaxForm (which is
      // scoped to the caller's id), so worker A's request misses every
      // authorization check and the route returns 404.
      queueDbResults(
        // 1) resolveWorkerCompany (outer db) → worker A
        [{ id: 5, companyId: 42 }],
        // 2) isLeadAttachmentForAssignedWorker (tx) → no
        [],
        // 3) isOwnWorkerTaxForm (tx) — must look up by caller's id, so
        //    even though worker B has this driveFileId on file the
        //    `id = 5` clause filters it out → no row
        [],
        // 4) member-scoped checks fall through:
        //    own job_photos → no
        [],
        //    assigned-job job_photos → no
        [],
        //    assigned-job job_documents → no
        [],
        //    assigned-lead estimates LIKE search → no candidates
        [],
      );

      const res = await request(app)
        .get("/drive/files/drive-tax-form-B")
        .set("Authorization", "Bearer worker-A-token");

      expect(res.status).toBe(404);
      expect(res.body).toMatchObject({ error: "File not found" });
      expect(downloadFileFromDriveMock).not.toHaveBeenCalled();
    });

    it("worker-token branch NEVER consults the admin-only isWorkerTaxFormForCompany check", async () => {
      // Regression guard: the admin-only branch does a company-wide tax
      // form lookup that would happily match worker B's driveFileId for
      // any caller in the same company. The route must avoid that branch
      // on the worker code path. We assert that by counting the number of
      // SELECTs issued from inside the tx — the member-worker branch runs
      // exactly:
      //   1) lead_attachments,
      //   2) workers (isOwnWorkerTaxForm),
      //   3) own job_photos,
      //   4) assigned-job job_photos,
      //   5) assigned-job job_documents,
      //   6) assigned-lead estimates LIKE search
      // — six selects, never the broader company-wide tax-form lookup.
      queueDbResults(
        [{ id: 5, companyId: 42, role: "member" }],
        // every tx select empty so we walk the whole chain
        [], [], [], [], [], [],
      );

      const res = await request(app)
        .get("/drive/files/drive-tax-form-B")
        .set("Authorization", "Bearer worker-A-token");

      expect(res.status).toBe(404);
      const txSelects = dbOperations.filter((op) => op.method === "select" && op.scope === "tx");
      // Worker branch must NOT run the admin-only company-wide tax form
      // select. There are exactly six tx selects on this code path.
      expect(txSelects).toHaveLength(6);
    });

    it("admin still sees any worker's tax form in their company (company-wide check)", async () => {
      authState = { isAuth: true, companyId: 42 };

      queueDbResults(
        // 1) isLeadAttachmentForCompany (tx) → not a lead att
        [],
        // 2) isWorkerTaxFormForCompany (tx) → match → authorized
        [{ id: 7 }],
      );
      downloadFileFromDriveMock.mockResolvedValue(makeDriveStream("tax-bytes"));

      const res = await request(app).get("/drive/files/drive-tax-form-B");

      expect(res.status).toBe(200);
      expect(downloadFileFromDriveMock).toHaveBeenCalledWith("drive-tax-form-B");
    });

    it("admin from a different company cannot fetch the tax form (404)", async () => {
      authState = { isAuth: true, companyId: 999 };

      queueDbResults(
        // 1) isLeadAttachmentForCompany → no
        [],
        // 2) isWorkerTaxFormForCompany scoped to companyId=999 → no row
        [],
        // 3..6) isKnownDriveFileForCompany → all miss
        [], [], [], [],
      );

      const res = await request(app).get("/drive/files/drive-tax-form-B");

      expect(res.status).toBe(404);
      expect(downloadFileFromDriveMock).not.toHaveBeenCalled();
    });
  });

  describe("signing token", () => {
    it("can fetch a photo referenced by its exact estimate", async () => {
      queueDbResults(
        // 1) signing_tokens lookup → valid estimate token
        [{ token: "sign-tok", documentType: "estimate", documentId: 5 }],
        // 2) estimates lookup → notes JSON that references our file id
        [{
          notes: JSON.stringify({
            photos: [{ driveFileId: "estimate-photo-1", fileName: "x.jpg" }],
          }),
        }],
      );
      downloadFileFromDriveMock.mockResolvedValue(makeDriveStream("estimate-bytes"));

      const res = await request(app).get(
        "/drive/files/estimate-photo-1?signingToken=sign-tok",
      );

      expect(res.status).toBe(200);
      expect(downloadFileFromDriveMock).toHaveBeenCalledWith("estimate-photo-1");
    });

    it("cannot fetch a photo NOT referenced by its estimate", async () => {
      queueDbResults(
        // 1) signing_tokens lookup → valid estimate token
        [{ token: "sign-tok", documentType: "estimate", documentId: 5 }],
        // 2) estimates lookup → notes references a DIFFERENT photo id
        [{
          notes: JSON.stringify({
            photos: [{ driveFileId: "different-photo", fileName: "x.jpg" }],
          }),
        }],
      );

      const res = await request(app).get(
        "/drive/files/estimate-photo-1?signingToken=sign-tok",
      );

      // A signing-token-only request that fails authorization has no
      // companyId fallback, so the route's contract is to surface this as
      // 401 Unauthorized rather than 404.
      expect(res.status).toBe(401);
      expect(res.body).toMatchObject({ error: "Unauthorized" });
      expect(downloadFileFromDriveMock).not.toHaveBeenCalled();
    });
  });

  it("returns 401 when no credentials are supplied", async () => {
    const res = await request(app).get("/drive/files/drive-file-1");

    expect(res.status).toBe(401);
    expect(res.body).toMatchObject({ error: "Unauthorized" });
    expect(downloadFileFromDriveMock).not.toHaveBeenCalled();
  });

  // The route's TOCTOU fix wraps every authorization lookup in a single
  // REPEATABLE READ transaction so each check sees the same DB snapshot.
  // These tests guard against that wrapper being accidentally removed in
  // the future — without them, moving the lookups back onto the outer
  // `db` would still pass the branch tests above.
  describe("authorization runs inside a REPEATABLE READ transaction", () => {
    it("admin path: opens exactly one repeatable-read tx and runs all auth selects via tx (not db)", async () => {
      authState = { isAuth: true, companyId: 42 };

      queueDbResults(
        // 1) isLeadAttachmentForCompany → no
        [],
        // 2) job_photos → match → authorized
        [{ id: 99 }],
      );
      downloadFileFromDriveMock.mockResolvedValue(makeDriveStream("ok"));

      const res = await request(app).get("/drive/files/drive-file-1");

      expect(res.status).toBe(200);

      // Exactly one transaction, with the REPEATABLE READ isolation level
      // the TOCTOU fix relies on.
      expect(transactionCalls).toEqual([
        expect.objectContaining({ isolationLevel: "repeatable read" }),
      ]);

      // Every authorization lookup happened inside the transaction. There
      // must be ZERO outer-db selects on the admin path (no worker token
      // resolution, no signing token lookups, etc. before the tx).
      const dbSelects = dbOperations.filter((op) => op.method === "select" && op.scope === "db");
      const txSelects = dbOperations.filter((op) => op.method === "select" && op.scope === "tx");
      expect(dbSelects).toHaveLength(0);
      expect(txSelects.length).toBeGreaterThanOrEqual(2);
    });

    it("worker path: resolves the worker on the outer db, but runs the file authorization checks via tx", async () => {
      queueDbResults(
        // 1) resolveWorkerCompany on the outer db → worker exists
        [{ id: 5, companyId: 42 }],
        // 2) isLeadAttachmentForAssignedWorker on tx → match
        [{ id: 1 }],
      );
      downloadFileFromDriveMock.mockResolvedValue(makeDriveStream("ok"));

      const res = await request(app)
        .get("/drive/files/lead-att-1")
        .set("Authorization", "Bearer worker-token");

      expect(res.status).toBe(200);

      // Same isolation guarantee for the worker authorization branch.
      expect(transactionCalls).toEqual([
        expect.objectContaining({ isolationLevel: "repeatable read" }),
      ]);

      // resolveWorkerCompany is intentionally outside the tx (it only
      // identifies the caller and is independent of the file-authz
      // snapshot). Everything else must be tx-scoped.
      const dbSelects = dbOperations.filter((op) => op.method === "select" && op.scope === "db");
      const txSelects = dbOperations.filter((op) => op.method === "select" && op.scope === "tx");
      expect(dbSelects).toHaveLength(1);
      expect(txSelects.length).toBeGreaterThanOrEqual(1);
    });

    it("signing-token path: runs both the token lookup and the estimate lookup inside the same tx", async () => {
      queueDbResults(
        // 1) signing_tokens lookup (inside tx)
        [{ token: "sign-tok", documentType: "estimate", documentId: 5 }],
        // 2) estimates lookup (inside tx) referencing our file id
        [{
          notes: JSON.stringify({
            photos: [{ driveFileId: "estimate-photo-1", fileName: "x.jpg" }],
          }),
        }],
      );
      downloadFileFromDriveMock.mockResolvedValue(makeDriveStream("ok"));

      const res = await request(app).get(
        "/drive/files/estimate-photo-1?signingToken=sign-tok",
      );

      expect(res.status).toBe(200);

      expect(transactionCalls).toEqual([
        expect.objectContaining({ isolationLevel: "repeatable read" }),
      ]);

      // Signing-token-only request: nothing on the outer db, both lookups
      // happen inside the same snapshot.
      const dbSelects = dbOperations.filter((op) => op.method === "select" && op.scope === "db");
      const txSelects = dbOperations.filter((op) => op.method === "select" && op.scope === "tx");
      expect(dbSelects).toHaveLength(0);
      expect(txSelects.length).toBeGreaterThanOrEqual(2);
    });
  });
});
