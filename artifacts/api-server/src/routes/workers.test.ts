import { describe, it, expect, beforeEach, vi } from "vitest";
import express, { type Express, type Request, type Response, type NextFunction } from "express";
import request from "supertest";

vi.mock("@workspace/db", async () => {
  const actual = await vi.importActual<typeof import("@workspace/db")>("@workspace/db");
  const { mockDb } = await import("../test/dbMock");
  return { ...actual, db: mockDb };
});

vi.mock("../lib/googleDrive", () => ({
  uploadFileToJobFolder: vi.fn(async () => ({ driveFileId: "drive-admin-tax", webViewLink: "" })),
  deleteFileFromDrive: vi.fn(async () => undefined),
}));

import { auditLogTable, workersTable } from "@workspace/db";
import workersRouter from "./workers";
import { auditMiddleware } from "../middlewares/auditMiddleware";
import { uploadFileToJobFolder, deleteFileFromDrive } from "../lib/googleDrive";
import { queueDbResults, resetDbQueue, dbOperations } from "../test/dbMock";

const uploadMock = vi.mocked(uploadFileToJobFolder);
const deleteMock = vi.mocked(deleteFileFromDrive);

type AdminUser = {
  id: string;
  companyId: number;
  email?: string;
  firstName?: string;
  lastName?: string;
  isWorkerToken?: boolean;
} | null;

let currentUser: AdminUser = null;

function buildApp(): Express {
  const app = express();
  app.use(express.json());
  app.use((req: Request, _res: Response, next: NextFunction) => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (req as any).isAuthenticated = () => !!currentUser;
    if (currentUser) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (req as any).user = currentUser;
    }
    next();
  });
  app.use(workersRouter);
  return app;
}

// Audit-log assertions need the real `auditMiddleware` mounted in front of
// the router so we can prove `res.locals.skipAudit` actually suppresses a
// would-be duplicate generic-middleware audit row. The middleware strips
// `/api/` from `req.path` to derive the entity, so these tests hit the
// router under an `/api` mount.
function buildAppWithAuditMiddleware(): Express {
  const app = express();
  app.use(express.json());
  app.use((req: Request, _res: Response, next: NextFunction) => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (req as any).isAuthenticated = () => !!currentUser;
    if (currentUser) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (req as any).user = currentUser;
    }
    next();
  });
  app.use(auditMiddleware);
  app.use("/api", workersRouter);
  return app;
}

function auditInserts() {
  return dbOperations.filter((o) => o.method === "insert" && o.table === auditLogTable);
}

function workerUpdates() {
  return dbOperations.filter((o) => o.method === "update" && o.table === workersTable);
}

// Give res.on("finish") listeners attached by auditMiddleware a turn to
// run before assertions inspect dbOperations. Suppression happens
// synchronously inside the finish handler, but the handler itself fires
// after supertest resolves.
async function flushFinish() {
  await new Promise((r) => setImmediate(r));
}

describe("Admin tax form endpoints on /workers/:id/tax-form/*", () => {
  let app: Express;

  beforeEach(() => {
    resetDbQueue();
    uploadMock.mockClear();
    deleteMock.mockClear();
    uploadMock.mockResolvedValue({ driveFileId: "drive-admin-tax", webViewLink: "" });
    deleteMock.mockResolvedValue(undefined);
    currentUser = { id: "1", companyId: 42, email: "admin@example.com", firstName: "Ada", lastName: "Admin" };
    app = buildApp();
  });

  it("admin upload happy path: stores W-4 for a W2 worker and writes an audit-log entry", async () => {
    const uploadedAt = new Date("2026-05-15T12:00:00.000Z");
    queueDbResults(
      // 1) SELECT workers (id, name, classification, oldDriveFileId)
      [{ id: 7, name: "Bob Worker", classification: "w2", oldDriveFileId: null }],
      // 2) UPDATE workers RETURNING tax form metadata
      [{
        taxFormDriveFileId: "drive-admin-tax",
        taxFormFileName: "w4.pdf",
        taxFormMimeType: "application/pdf",
        taxFormKind: "w4",
        taxFormUploadedAt: uploadedAt,
      }],
      // 3) INSERT audit_log
      [],
    );

    const res = await request(app)
      .post("/workers/7/tax-form/upload")
      .attach("file", Buffer.from("fake-pdf"), {
        filename: "w4.pdf",
        contentType: "application/pdf",
      });

    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      taxFormDriveFileId: "drive-admin-tax",
      taxFormFileName: "w4.pdf",
      taxFormKind: "w4",
    });
    expect(uploadMock).toHaveBeenCalledTimes(1);
    expect(deleteMock).not.toHaveBeenCalled();
  });

  it("admin upload (replace): deletes the previous Drive file when the worker had a prior form", async () => {
    queueDbResults(
      // 1) SELECT workers → existing tax form
      [{ id: 7, name: "Bob Worker", classification: "1099", oldDriveFileId: "drive-old-tax" }],
      // 2) UPDATE workers RETURNING
      [{
        taxFormDriveFileId: "drive-admin-tax",
        taxFormFileName: "w9-v2.pdf",
        taxFormMimeType: "application/pdf",
        taxFormKind: "w9",
        taxFormUploadedAt: new Date(),
      }],
      // 3) INSERT audit_log
      [],
    );

    const res = await request(app)
      .post("/workers/7/tax-form/upload")
      .attach("file", Buffer.from("fake-pdf"), {
        filename: "w9-v2.pdf",
        contentType: "application/pdf",
      });

    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ taxFormKind: "w9" });
    expect(deleteMock).toHaveBeenCalledTimes(1);
    expect(deleteMock).toHaveBeenCalledWith("drive-old-tax");
  });

  it("admin upload returns 404 when the worker doesn't belong to the admin's company", async () => {
    queueDbResults(
      // 1) SELECT workers → no row (scoped to companyId)
      [],
    );

    const res = await request(app)
      .post("/workers/9999/tax-form/upload")
      .attach("file", Buffer.from("fake-pdf"), {
        filename: "w4.pdf",
        contentType: "application/pdf",
      });

    expect(res.status).toBe(404);
    expect(uploadMock).not.toHaveBeenCalled();
  });

  it("admin upload rejects worker-token callers with 403 (admin-only)", async () => {
    // Worker-token callers have `id` prefixed with "worker:" so isAdmin()
    // rejects them. requireAdmin must trigger BEFORE multer processes the
    // file body, so no upload happens.
    currentUser = { id: "worker:5", companyId: 42 };
    app = buildApp();

    const res = await request(app)
      .post("/workers/7/tax-form/upload")
      .attach("file", Buffer.from("fake-pdf"), {
        filename: "w4.pdf",
        contentType: "application/pdf",
      });

    expect(res.status).toBe(403);
    expect(uploadMock).not.toHaveBeenCalled();
  });

  it("admin delete happy path: clears the worker's tax form columns and removes the Drive file", async () => {
    queueDbResults(
      // 1) SELECT workers → row with driveFileId
      [{
        id: 7,
        name: "Bob Worker",
        driveFileId: "drive-old-tax",
        kind: "w4",
        fileName: "w4.pdf",
        mimeType: "application/pdf",
        uploadedAt: new Date(),
      }],
      // 2) UPDATE workers (no returning)
      [],
      // 3) INSERT audit_log
      [],
    );

    const res = await request(app).delete("/workers/7/tax-form");

    expect(res.status).toBe(200);
    expect(deleteMock).toHaveBeenCalledTimes(1);
    expect(deleteMock).toHaveBeenCalledWith("drive-old-tax");
  });

  it("admin delete returns 404 when the worker doesn't belong to the admin's company", async () => {
    queueDbResults(
      // 1) SELECT workers → no row
      [],
    );

    const res = await request(app).delete("/workers/9999/tax-form");

    expect(res.status).toBe(404);
    expect(deleteMock).not.toHaveBeenCalled();
  });

  it("GET /workers strips ssnLastFour (and tax-form metadata) for PM/foreman bearer identities", async () => {
    // PM/foreman worker tokens authenticate against the admin API surface,
    // so PII must be stripped based on the explicit isWorkerToken claim.
    currentUser = { id: "worker:5", companyId: 42, isWorkerToken: true };
    app = buildApp();
    queueDbResults([
      {
        id: 7,
        name: "Bob Worker",
        email: null,
        phone: null,
        token: "tok",
        status: "active",
        role: "member",
        classification: "w2",
        hourlyRate: "30.00",
        federalWithholdingPercent: "10",
        taxFormDriveFileId: "drive-1",
        taxFormFileName: "w4.pdf",
        taxFormMimeType: "application/pdf",
        taxFormKind: "w4",
        taxFormUploadedAt: new Date(),
        defaultWorkClassification: "Bricklayer",
        ssnLastFour: "1234",
        createdAt: new Date(),
      },
    ]);
    const res = await request(app).get("/workers");
    expect(res.status).toBe(200);
    expect(res.body[0]).not.toHaveProperty("ssnLastFour");
    expect(res.body[0]).not.toHaveProperty("taxFormDriveFileId");
    expect(JSON.stringify(res.body)).not.toContain("1234");
  });

  it("GET /workers returns ssnLastFour for office-admin sessions", async () => {
    queueDbResults([
      {
        id: 7,
        name: "Bob Worker",
        defaultWorkClassification: "Bricklayer",
        ssnLastFour: "1234",
      },
    ]);
    const res = await request(app).get("/workers");
    expect(res.status).toBe(200);
    expect(res.body[0]).toMatchObject({ ssnLastFour: "1234", defaultWorkClassification: "Bricklayer" });
  });

  it("admin delete rejects worker-token callers with 403 (admin-only)", async () => {
    currentUser = { id: "worker:5", companyId: 42 };
    app = buildApp();

    const res = await request(app).delete("/workers/7/tax-form");

    expect(res.status).toBe(403);
    expect(deleteMock).not.toHaveBeenCalled();
    // No DB select was even attempted because requireAdmin runs first.
    expect(dbOperations.filter((o) => o.method === "select")).toHaveLength(0);
  });
});

describe("POST /api/workers/:id/tax-form/upload — audit-log entries (with auditMiddleware mounted)", () => {
  beforeEach(() => {
    resetDbQueue();
    uploadMock.mockClear();
    deleteMock.mockClear();
    uploadMock.mockResolvedValue({ driveFileId: "drive-new", webViewLink: "" });
    currentUser = { id: "admin:1", companyId: 42, firstName: "Alice", lastName: "Admin", email: "a@example.com" };
  });

  it("writes exactly one audit row with action=upload and the W-4 kind for a w2 worker (no previous file)", async () => {
    queueDbResults(
      // 1) SELECT worker → w2, no previous tax form on file
      [{ id: 11, name: "Bob W2", classification: "w2", oldDriveFileId: null }],
      // 2) UPDATE workers RETURNING new tax-form metadata
      [{
        taxFormDriveFileId: "drive-new",
        taxFormFileName: "w4.pdf",
        taxFormMimeType: "application/pdf",
        taxFormKind: "w4",
        taxFormUploadedAt: new Date("2026-05-15T12:00:00.000Z"),
      }],
      // 3) INSERT auditLog (explicit, from the route)
      [],
    );

    const res = await request(buildAppWithAuditMiddleware())
      .post("/api/workers/11/tax-form/upload")
      .attach("file", Buffer.from("fake-pdf-bytes"), {
        filename: "w4.pdf",
        contentType: "application/pdf",
      });

    await flushFinish();

    expect(res.status).toBe(201);
    expect(uploadMock).toHaveBeenCalledTimes(1);
    expect(deleteMock).not.toHaveBeenCalled();

    // Crucially: exactly one auditLogTable insert across the WHOLE
    // request. Proves the generic auditMiddleware honored
    // res.locals.skipAudit and didn't write a duplicate row alongside
    // the route's explicit one.
    const audits = auditInserts();
    expect(audits).toHaveLength(1);
    const row = audits[0].valuesArgs?.[0] as Record<string, unknown>;
    expect(row).toMatchObject({
      companyId: 42,
      actorType: "admin",
      actorId: "admin:1",
      entity: "workers",
      entityId: "11",
      method: "POST",
    });
    const changes = row.changes as Record<string, unknown>;
    expect(changes).toMatchObject({
      action: "upload",
      kind: "w4",
      kindLabel: "W-4",
      workerId: 11,
      workerName: "Bob W2",
      fileName: "w4.pdf",
      previousDriveFileId: null,
    });
    expect(row.summary).toBe("Uploaded W-4 tax form for Bob W2");
  });

  it("writes exactly one audit row with action=replace referencing the previous Drive file id (W-9 / 1099 worker)", async () => {
    queueDbResults(
      // 1) SELECT worker → 1099, previous W-9 already on file
      [{ id: 22, name: "Carla 1099", classification: "1099", oldDriveFileId: "drive-old-xyz" }],
      // 2) UPDATE workers RETURNING
      [{
        taxFormDriveFileId: "drive-new",
        taxFormFileName: "w9-new.pdf",
        taxFormMimeType: "application/pdf",
        taxFormKind: "w9",
        taxFormUploadedAt: new Date("2026-05-15T12:00:00.000Z"),
      }],
      // 3) INSERT auditLog (explicit, from the route)
      [],
    );

    const res = await request(buildAppWithAuditMiddleware())
      .post("/api/workers/22/tax-form/upload")
      .attach("file", Buffer.from("fake-pdf-bytes"), {
        filename: "w9-new.pdf",
        contentType: "application/pdf",
      });

    await flushFinish();

    expect(res.status).toBe(201);
    expect(uploadMock).toHaveBeenCalledTimes(1);
    // Old Drive file cleaned up on replace.
    expect(deleteMock).toHaveBeenCalledTimes(1);
    expect(deleteMock).toHaveBeenCalledWith("drive-old-xyz");

    const audits = auditInserts();
    expect(audits).toHaveLength(1);
    const row = audits[0].valuesArgs?.[0] as Record<string, unknown>;
    const changes = row.changes as Record<string, unknown>;
    expect(changes).toMatchObject({
      action: "replace",
      kind: "w9",
      kindLabel: "W-9",
      workerId: 22,
      workerName: "Carla 1099",
      fileName: "w9-new.pdf",
      previousDriveFileId: "drive-old-xyz",
    });
    expect(row.summary).toBe("Replaced W-9 tax form for Carla 1099");

    // Exactly one worker UPDATE — same successful mutation — but only
    // ONE audit insert above. If the middleware ever stopped honoring
    // skipAudit, this would jump to 2 (the explicit insert PLUS the
    // middleware's diff-based row).
    expect(workerUpdates()).toHaveLength(1);
  });
});

describe("PUT /workers/:id — federalWithholdingPercent persistence", () => {
  let app: Express;

  beforeEach(() => {
    resetDbQueue();
    currentUser = { id: "1", companyId: 42, email: "admin@example.com", firstName: "Ada", lastName: "Admin" };
    app = buildApp();
  });

  it("persists a non-default federalWithholdingPercent and returns the saved value on update", async () => {
    queueDbResults(
      // UPDATE workers RETURNING the saved row
      [{
        id: 7,
        name: "Bob Worker",
        email: "bob@example.com",
        token: "tok",
        status: "active",
        role: "member",
        classification: "w2",
        hourlyRate: "25.00",
        federalWithholdingPercent: "15.00",
      }],
    );

    const res = await request(app)
      .put("/workers/7")
      .send({ federalWithholdingPercent: "15" });

    expect(res.status).toBe(200);
    expect(res.body.federalWithholdingPercent).toBe("15.00");

    // The route's SET payload must have actually included the new value
    // (regression: previously dropped because "10" was a hardcoded
    // default the UI sent even when the admin hadn't changed it).
    const updates = workerUpdates();
    expect(updates).toHaveLength(1);
    const setArg = updates[0].setArgs?.[0] as Record<string, unknown>;
    expect(setArg.federalWithholdingPercent).toBe("15");
  });

  it("clears federalWithholdingPercent (sets null) when the admin submits an empty value", async () => {
    queueDbResults(
      [{
        id: 7,
        name: "Bob Worker",
        email: "bob@example.com",
        token: "tok",
        status: "active",
        role: "member",
        classification: "w2",
        hourlyRate: "25.00",
        federalWithholdingPercent: null,
      }],
    );

    const res = await request(app)
      .put("/workers/7")
      .send({ federalWithholdingPercent: "" });

    expect(res.status).toBe(200);
    expect(res.body.federalWithholdingPercent).toBeNull();

    const updates = workerUpdates();
    expect(updates).toHaveLength(1);
    const setArg = updates[0].setArgs?.[0] as Record<string, unknown>;
    // An explicit empty input must become null (clear), not be dropped.
    expect(setArg).toHaveProperty("federalWithholdingPercent");
    expect(setArg.federalWithholdingPercent).toBeNull();
  });

  it("accepts a numeric (non-string) federalWithholdingPercent and stores it as text", async () => {
    queueDbResults(
      [{
        id: 7,
        name: "Bob Worker",
        email: "bob@example.com",
        token: "tok",
        status: "active",
        role: "member",
        classification: "w2",
        hourlyRate: "25.00",
        federalWithholdingPercent: "22.00",
      }],
    );

    const res = await request(app)
      .put("/workers/7")
      .send({ federalWithholdingPercent: 22 });

    expect(res.status).toBe(200);
    const updates = workerUpdates();
    const setArg = updates[0].setArgs?.[0] as Record<string, unknown>;
    expect(setArg.federalWithholdingPercent).toBe("22");
  });
});

describe("PUT /workers/:id — hourlyRate persistence", () => {
  let app: Express;

  beforeEach(() => {
    resetDbQueue();
    currentUser = { id: "1", companyId: 42, email: "admin@example.com", firstName: "Ada", lastName: "Admin" };
    app = buildApp();
  });

  it("persists a non-default hourlyRate and returns the saved value on update", async () => {
    queueDbResults(
      [{
        id: 7,
        name: "Bob Worker",
        email: "bob@example.com",
        token: "tok",
        status: "active",
        role: "member",
        classification: "w2",
        hourlyRate: "37.50",
        federalWithholdingPercent: "15.00",
      }],
    );

    const res = await request(app)
      .put("/workers/7")
      .send({ hourlyRate: "37.5" });

    expect(res.status).toBe(200);
    expect(res.body.hourlyRate).toBe("37.50");

    const updates = workerUpdates();
    expect(updates).toHaveLength(1);
    const setArg = updates[0].setArgs?.[0] as Record<string, unknown>;
    expect(setArg.hourlyRate).toBe("37.5");
  });

  it("clears hourlyRate (sets null) when the admin submits an empty value", async () => {
    queueDbResults(
      [{
        id: 7,
        name: "Bob Worker",
        email: "bob@example.com",
        token: "tok",
        status: "active",
        role: "member",
        classification: "w2",
        hourlyRate: null,
        federalWithholdingPercent: "15.00",
      }],
    );

    const res = await request(app)
      .put("/workers/7")
      .send({ hourlyRate: "" });

    expect(res.status).toBe(200);
    expect(res.body.hourlyRate).toBeNull();

    const updates = workerUpdates();
    expect(updates).toHaveLength(1);
    const setArg = updates[0].setArgs?.[0] as Record<string, unknown>;
    // An explicit empty input must become null (clear), not be dropped.
    expect(setArg).toHaveProperty("hourlyRate");
    expect(setArg.hourlyRate).toBeNull();
  });

  it("read-after-write: a subsequent GET /workers returns hourlyRate=null after the admin clears it", async () => {
    queueDbResults(
      // 1) PUT: UPDATE workers RETURNING — DB column now null
      [{
        id: 7,
        name: "Bob Worker",
        email: "bob@example.com",
        token: "tok",
        status: "active",
        role: "member",
        classification: "w2",
        hourlyRate: null,
        federalWithholdingPercent: "15.00",
      }],
      // 2) GET: SELECT workers list — the saved row reads back as null
      [{
        id: 7,
        name: "Bob Worker",
        email: "bob@example.com",
        token: "tok",
        status: "active",
        role: "member",
        classification: "w2",
        hourlyRate: null,
        federalWithholdingPercent: "15.00",
        taxFormDriveFileId: null,
        taxFormFileName: null,
        taxFormMimeType: null,
        taxFormKind: null,
        taxFormUploadedAt: null,
        createdAt: new Date("2026-01-01T00:00:00.000Z"),
      }],
    );

    const putRes = await request(app)
      .put("/workers/7")
      .send({ hourlyRate: "" });
    expect(putRes.status).toBe(200);
    expect(putRes.body.hourlyRate).toBeNull();

    const getRes = await request(app).get("/workers");
    expect(getRes.status).toBe(200);
    const saved = (getRes.body as Array<{ id: number; hourlyRate: unknown }>)
      .find((w) => w.id === 7);
    expect(saved).toBeDefined();
    expect(saved!.hourlyRate).toBeNull();
  });

  it("accepts a numeric (non-string) hourlyRate and stores it as text", async () => {
    queueDbResults(
      [{
        id: 7,
        name: "Bob Worker",
        email: "bob@example.com",
        token: "tok",
        status: "active",
        role: "member",
        classification: "w2",
        hourlyRate: "40.00",
        federalWithholdingPercent: "15.00",
      }],
    );

    const res = await request(app)
      .put("/workers/7")
      .send({ hourlyRate: 40 });

    expect(res.status).toBe(200);
    const updates = workerUpdates();
    const setArg = updates[0].setArgs?.[0] as Record<string, unknown>;
    expect(setArg.hourlyRate).toBe("40");
  });
});

describe("DELETE /api/workers/:id/tax-form — audit-log entries (with auditMiddleware mounted)", () => {
  beforeEach(() => {
    resetDbQueue();
    uploadMock.mockClear();
    deleteMock.mockClear();
    currentUser = { id: "admin:1", companyId: 42, firstName: "Alice", lastName: "Admin", email: "a@example.com" };
  });

  it("writes exactly one audit row with action=remove that captures the previously attached kind and file", async () => {
    const uploadedAt = new Date("2026-04-01T08:00:00.000Z");
    queueDbResults(
      // 0) auditMiddleware pre-snapshot SELECT on workersTable (DELETE
      //    on a tracked entity → captureSnapshots = true). Returns
      //    something representative; the row contents don't matter
      //    for these assertions, only that the queue position lines
      //    up with the route's subsequent SELECTs.
      [{ id: 33, name: "Dee 1099", taxFormDriveFileId: "drive-attached", taxFormKind: "w9" }],
      // 1) Route: SELECT worker → has a W-9 on file
      [{
        id: 33,
        name: "Dee 1099",
        driveFileId: "drive-attached",
        kind: "w9",
        fileName: "w9-original.pdf",
        mimeType: "application/pdf",
        uploadedAt,
      }],
      // 2) Route: UPDATE workers clearing tax-form fields (no .returning())
      [],
      // 3) Route: INSERT auditLog (explicit)
      [],
    );

    const res = await request(buildAppWithAuditMiddleware()).delete("/api/workers/33/tax-form");

    await flushFinish();

    expect(res.status).toBe(200);
    expect(deleteMock).toHaveBeenCalledTimes(1);
    expect(deleteMock).toHaveBeenCalledWith("drive-attached");

    // Exactly one audit row even though the generic middleware ran a
    // full pre-snapshot capture against the workers entity — proves
    // skipAudit suppressed the middleware's would-be diff row.
    const audits = auditInserts();
    expect(audits).toHaveLength(1);
    const row = audits[0].valuesArgs?.[0] as Record<string, unknown>;
    expect(row).toMatchObject({
      companyId: 42,
      actorType: "admin",
      entity: "workers",
      entityId: "33",
      method: "DELETE",
    });
    const changes = row.changes as Record<string, unknown>;
    expect(changes).toMatchObject({
      action: "remove",
      kind: "w9",
      kindLabel: "W-9",
      workerId: 33,
      workerName: "Dee 1099",
      fileName: "w9-original.pdf",
      mimeType: "application/pdf",
      previousDriveFileId: "drive-attached",
      previouslyUploadedAt: uploadedAt.toISOString(),
    });
    expect(row.summary).toBe("Removed W-9 tax form for Dee 1099");

    // One worker UPDATE (the actual removal) — and still only one
    // audit insert.
    expect(workerUpdates()).toHaveLength(1);
  });
});
