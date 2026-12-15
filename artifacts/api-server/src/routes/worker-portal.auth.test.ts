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
  uploadFileToDrive: vi.fn(async () => ({ driveFileId: "d", webViewLink: "" })),
  uploadFileToJobFolder: vi.fn(async () => ({ driveFileId: "d", webViewLink: "" })),
  deleteFileFromDrive: vi.fn(async () => undefined),
  downloadFileFromDrive: vi.fn(async () => ({ stream: null, mimeType: "application/pdf", size: "0" })),
}));

import workerPortalRouter from "./worker-portal";
import { hashPassword } from "../lib/passwords";
import { resetLoginRateLimit, MAX_LOGIN_FAILURES } from "../lib/loginRateLimit";
import { queueDbResults, resetDbQueue, dbOperations } from "../test/dbMock";

function buildApp(): Express {
  const app = express();
  app.use(express.json());
  app.use(workerPortalRouter);
  return app;
}

const PASSWORD = "worker-password-1";
const SETUP_CODE = "ABCDE-FGHJK";

const baseWorker = {
  id: 11,
  companyId: 42,
  name: "Sam Worker",
  email: "sam@example.com",
  status: "active",
  token: "worker-token-123",
  role: "member",
  setupCodeHash: null as string | null,
  passwordHash: hashPassword(PASSWORD),
};

describe("POST /worker-portal/login (per-worker passwords)", () => {
  let app: Express;

  beforeEach(() => {
    resetDbQueue();
    resetLoginRateLimit();
    app = buildApp();
  });

  it("logs in with email + personal password", async () => {
    queueDbResults([baseWorker]);
    const res = await request(app).post("/worker-portal/login").send({ email: baseWorker.email, password: PASSWORD });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ token: baseWorker.token, workerId: 11, role: "member" });
  });

  it("rejects the old universal PIN as a credential", async () => {
    queueDbResults([baseWorker]);
    const res = await request(app).post("/worker-portal/login").send({ email: baseWorker.email, pin: "2580" });
    expect(res.status).toBe(401);
  });

  it("401s a wrong password and 429s after repeated failures", async () => {
    for (let i = 0; i < MAX_LOGIN_FAILURES; i++) {
      queueDbResults([baseWorker]);
      const res = await request(app).post("/worker-portal/login").send({ email: baseWorker.email, password: "nope" });
      expect(res.status).toBe(401);
    }
    const res = await request(app).post("/worker-portal/login").send({ email: baseWorker.email, password: PASSWORD });
    expect(res.status).toBe(429);
    expect(res.body.error).toMatch(/too many failed attempts/i);
  });

  it("answers 409 setupRequired when the worker has no password yet", async () => {
    queueDbResults([{ ...baseWorker, passwordHash: null }]);
    const res = await request(app).post("/worker-portal/login").send({ email: baseWorker.email, password: "anything" });
    expect(res.status).toBe(409);
    expect(res.body.setupRequired).toBe(true);
  });

  it("403s an inactive worker", async () => {
    queueDbResults([{ ...baseWorker, status: "inactive" }]);
    const res = await request(app).post("/worker-portal/login").send({ email: baseWorker.email, password: PASSWORD });
    expect(res.status).toBe(403);
  });
});

describe("POST /worker-portal/setup-password (one-time setup code)", () => {
  let app: Express;
  const pendingWorker = {
    ...baseWorker,
    passwordHash: null,
    setupCodeHash: hashPassword(SETUP_CODE),
  };

  beforeEach(() => {
    resetDbQueue();
    resetLoginRateLimit();
    app = buildApp();
  });

  it("redeems the setup code, stores an scrypt password hash, consumes the code and logs in", async () => {
    queueDbResults(
      [pendingWorker],           // worker lookup
      [{ id: pendingWorker.id }], // atomic consume update (1 row)
    );
    const res = await request(app).post("/worker-portal/setup-password").send({
      email: baseWorker.email, setupCode: SETUP_CODE, newPassword: "brand-new-pass",
    });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ token: baseWorker.token, workerId: 11 });
    const update = dbOperations.find((op) => op.method === "update");
    const set = update?.setArgs?.[0] as Record<string, unknown>;
    expect(String(set.passwordHash)).toMatch(/^scrypt:/);
    expect(String(set.passwordHash)).not.toContain("brand-new-pass");
    // The code is cleared in the same UPDATE — it can never be redeemed twice.
    expect(set.setupCodeHash).toBeNull();
  });

  it("409s (no overwrite) when the code was already consumed by a concurrent redemption", async () => {
    queueDbResults(
      [pendingWorker], // stale snapshot still shows the code
      [],              // conditional update matched 0 rows
    );
    const res = await request(app).post("/worker-portal/setup-password").send({
      email: baseWorker.email, setupCode: SETUP_CODE, newPassword: "brand-new-pass",
    });
    expect(res.status).toBe(409);
  });

  it("401s when no setup code is outstanding (e.g. already used and cleared)", async () => {
    queueDbResults([{ ...baseWorker, passwordHash: null, setupCodeHash: null }]);
    const res = await request(app).post("/worker-portal/setup-password").send({
      email: baseWorker.email, setupCode: SETUP_CODE, newPassword: "brand-new-pass",
    });
    expect(res.status).toBe(401);
  });

  it("REJECTS the legacy universal PIN — it is no longer a setup credential", async () => {
    queueDbResults([pendingWorker]);
    const res = await request(app).post("/worker-portal/setup-password").send({
      email: baseWorker.email, setupCode: "2580", newPassword: "attacker-pass",
    });
    expect(res.status).toBe(401);
  });

  it("401s a wrong setup code and locks out after repeated failures", async () => {
    for (let i = 0; i < MAX_LOGIN_FAILURES; i++) {
      queueDbResults([pendingWorker]);
      const res = await request(app).post("/worker-portal/setup-password").send({
        email: baseWorker.email, setupCode: "WRONG-WRONG", newPassword: "brand-new-pass",
      });
      expect(res.status).toBe(401);
    }
    const res = await request(app).post("/worker-portal/setup-password").send({
      email: baseWorker.email, setupCode: SETUP_CODE, newPassword: "brand-new-pass",
    });
    expect(res.status).toBe(429);
  });

  it("409s when a password is already set (no silent overwrite)", async () => {
    queueDbResults([{ ...baseWorker, setupCodeHash: hashPassword(SETUP_CODE) }]);
    const res = await request(app).post("/worker-portal/setup-password").send({
      email: baseWorker.email, setupCode: SETUP_CODE, newPassword: "brand-new-pass",
    });
    expect(res.status).toBe(409);
  });

  it("400s a too-short new password", async () => {
    const res = await request(app).post("/worker-portal/setup-password").send({
      email: baseWorker.email, setupCode: SETUP_CODE, newPassword: "short",
    });
    expect(res.status).toBe(400);
  });
});
