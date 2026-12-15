import { describe, it, expect, beforeEach, vi } from "vitest";
import express, { type Express, type Request, type Response, type NextFunction } from "express";
import request from "supertest";

vi.mock("@workspace/db", async () => {
  const actual = await vi.importActual<typeof import("@workspace/db")>("@workspace/db");
  const { mockDb } = await import("../test/dbMock");
  return { ...actual, db: mockDb };
});

// Avoid pulling in the real Google Drive client. Only the upload variant
// would touch Drive, but the JSON POST/DELETE handlers we exercise also
// import these symbols transitively.
vi.mock("../lib/googleDrive", () => ({
  getJobFolderId: vi.fn(async () => "folder-id"),
  uploadFileToJobFolder: vi.fn(async () => ({ driveFileId: "drive-id", webViewLink: "" })),
  deleteFileFromDrive: vi.fn(async () => undefined),
}));

import photosRouter from "./photos";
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
  app.use(photosRouter);
  return app;
}

describe("POST /jobs/:jobId/photos (job photo create — concurrency)", () => {
  let app: Express;

  beforeEach(() => {
    resetDbQueue();
    app = buildApp();
  });

  it("happy path: accepts the request when expectedUpdatedAt matches and returns the new updatedAt", async () => {
    const expected = new Date("2026-04-26T10:00:00.000Z");
    const newUpdatedAt = new Date("2026-04-26T10:05:00.000Z");

    queueDbResults(
      // 1) SELECT jobs at the expected version → row exists
      [{ id: 7 }],
      // 2) UPDATE jobs (bumpRowUpdatedAtIfFresh) → returns new updatedAt
      [{ updatedAt: newUpdatedAt }],
      // 3) INSERT job_photos → returns the inserted row
      [
        {
          id: 99,
          jobId: 7,
          companyId: 42,
          driveFileId: "drive-id-xyz",
          caption: null,
          visibleToClient: true,
        },
      ],
    );

    const res = await request(app)
      .post("/jobs/7/photos")
      .send({
        driveFileId: "drive-id-xyz",
        expectedUpdatedAt: expected.toISOString(),
      });

    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      id: 99,
      jobId: 7,
      driveFileId: "drive-id-xyz",
      updatedAt: newUpdatedAt.toISOString(),
    });
  });

  it("returns 409 with the stale_write envelope when expectedUpdatedAt is out-of-date", async () => {
    const stale = new Date("2026-04-26T09:00:00.000Z");
    const latest = new Date("2026-04-26T11:00:00.000Z");

    queueDbResults(
      // 1) SELECT jobs at the expected version → no row (someone else moved it)
      [],
      // 2) SELECT jobs (buildStaleRowConflict) → latest updatedAt
      [{ updatedAt: latest }],
    );

    const res = await request(app)
      .post("/jobs/7/photos")
      .send({
        driveFileId: "drive-id-xyz",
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
      .post("/jobs/7/photos")
      .send({ driveFileId: "drive-id-xyz" });

    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({
      error: expect.stringMatching(/expectedUpdatedAt is required/),
    });
  });

  it("returns 400 when expectedUpdatedAt is a malformed timestamp string", async () => {
    const res = await request(app)
      .post("/jobs/7/photos")
      .send({
        driveFileId: "drive-id-xyz",
        expectedUpdatedAt: "not-a-date",
      });

    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({
      error: expect.stringMatching(/Invalid expectedUpdatedAt/),
    });
  });
});

describe("POST /jobs/:jobId/photos/upload (admin photo upload — atomic flow)", () => {
  let app: Express;

  beforeEach(() => {
    resetDbQueue();
    uploadFileToDriveMock.mockClear();
    deleteFileFromDriveMock.mockClear();
    uploadFileToDriveMock.mockResolvedValue({ driveFileId: "drive-photo-fresh", webViewLink: "" });
    deleteFileFromDriveMock.mockResolvedValue(undefined);
    app = buildApp();
  });

  it("happy path: uploads the photo to Drive and inserts the row in one request", async () => {
    const expected = new Date("2026-04-26T16:00:00.000Z");
    const newUpdatedAt = new Date("2026-04-26T16:05:00.000Z");

    queueDbResults(
      // 1) Pre-flight SELECT jobs at the expected version → row exists
      [{ id: 7 }],
      // 2) getRccNumberForJob: SELECT jobs (title, clientId)
      [{ title: "Patio install", clientId: 3 }],
      // 3) getRccNumberForJob: SELECT leads (rccNumber)
      [{ rccNumber: "RCC-2024" }],
      // 4) bumpRowUpdatedAtIfFresh: UPDATE jobs RETURNING updatedAt → success
      [{ updatedAt: newUpdatedAt }],
      // 5) INSERT job_photos → returns the inserted row
      [
        {
          id: 99,
          jobId: 7,
          companyId: 42,
          driveFileId: "drive-photo-fresh",
          caption: "front",
          visibleToClient: true,
        },
      ],
    );

    const res = await request(app)
      .post("/jobs/7/photos/upload")
      .field("expectedUpdatedAt", expected.toISOString())
      .field("caption", "front")
      .attach("file", Buffer.from("fake-image-bytes"), {
        filename: "photo.jpg",
        contentType: "image/jpeg",
      });

    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      id: 99,
      driveFileId: "drive-photo-fresh",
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
      .post("/jobs/7/photos/upload")
      .field("expectedUpdatedAt", stale.toISOString())
      .attach("file", Buffer.from("fake-image-bytes"), {
        filename: "photo.jpg",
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
      // 2) getRccNumberForJob: SELECT jobs (title, clientId)
      [{ title: "Patio install", clientId: 3 }],
      // 3) getRccNumberForJob: SELECT leads (rccNumber)
      [{ rccNumber: "RCC-2024" }],
      // 4) bumpRowUpdatedAtIfFresh: UPDATE jobs RETURNING updatedAt → no row (lost race)
      [],
      // 5) buildStaleRowConflict SELECT jobs → latest updatedAt
      [{ updatedAt: latest }],
    );

    const res = await request(app)
      .post("/jobs/7/photos/upload")
      .field("expectedUpdatedAt", expected.toISOString())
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

    queueDbResults(
      // 1) Pre-flight SELECT jobs at the expected version → row exists
      [{ id: 7 }],
      // 2) getRccNumberForJob: SELECT jobs (title, clientId)
      [{ title: "Patio install", clientId: 3 }],
      // 3) getRccNumberForJob: SELECT leads (rccNumber)
      [{ rccNumber: "RCC-2024" }],
      // 4) bumpRowUpdatedAtIfFresh: UPDATE jobs RETURNING updatedAt → success
      [{ updatedAt: newUpdatedAt }],
      // 5) INSERT job_photos → throws (e.g. constraint violation)
      new Error("simulated insert failure"),
    );

    const res = await request(app)
      .post("/jobs/7/photos/upload")
      .field("expectedUpdatedAt", expected.toISOString())
      .attach("file", Buffer.from("fake-image-bytes"), {
        filename: "photo.jpg",
        contentType: "image/jpeg",
      });

    expect(res.status).toBe(500);
    expect(uploadFileToDriveMock).toHaveBeenCalledTimes(1);
    expect(deleteFileFromDriveMock).toHaveBeenCalledTimes(1);
    expect(deleteFileFromDriveMock).toHaveBeenCalledWith("drive-photo-fresh");
  });

  it("rejects 415 for disallowed file types after pre-flight without doing Drive work", async () => {
    const expected = new Date("2026-04-26T16:00:00.000Z");

    queueDbResults(
      // Pre-flight SELECT jobs → row exists; the route then rejects on mimetype
      // before getting to the Drive upload step.
      [{ id: 7 }],
    );

    const res = await request(app)
      .post("/jobs/7/photos/upload")
      .field("expectedUpdatedAt", expected.toISOString())
      .attach("file", Buffer.from("not-an-image"), {
        filename: "evil.exe",
        contentType: "application/x-msdownload",
      });

    expect(res.status).toBe(415);
    expect(uploadFileToDriveMock).not.toHaveBeenCalled();
    expect(deleteFileFromDriveMock).not.toHaveBeenCalled();
  });
});
