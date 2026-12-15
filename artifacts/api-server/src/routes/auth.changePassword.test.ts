import { describe, it, expect, beforeEach, vi } from "vitest";
import express, { type Express } from "express";
import request from "supertest";

vi.mock("@workspace/db", async () => {
  const actual = await vi.importActual<typeof import("@workspace/db")>("@workspace/db");
  const { mockDb } = await import("../test/dbMock");
  return { ...actual, db: mockDb };
});

// Mutable session so each test can control who's "signed in".
let sessionData: Record<string, unknown> | null = null;
vi.mock("../lib/auth", async () => {
  const actual = await vi.importActual<Record<string, unknown>>("../lib/auth");
  return {
    ...actual,
    getSessionId: vi.fn(() => "test-sid"),
    getSession: vi.fn(async () => sessionData),
    createSession: vi.fn(async () => "test-sid"),
    updateSession: vi.fn(async () => undefined),
  };
});

vi.mock("../lib/outlookClient", () => ({
  sendOutlookEmail: vi.fn(async () => undefined),
  getUncachableOutlookClient: vi.fn(),
}));

import authRouter from "./auth";
import workerPortalRouter from "./worker-portal";
import { hashPassword, verifyPassword } from "../lib/passwords";
import { resetLoginRateLimit, MAX_LOGIN_FAILURES } from "../lib/loginRateLimit";
import { queueDbResults, resetDbQueue, dbOperations } from "../test/dbMock";

function buildApp(): Express {
  const app = express();
  app.use(express.json());
  app.use(authRouter);
  app.use(workerPortalRouter);
  return app;
}

const ADMIN_SESSION = {
  user: { id: "anonymous" },
  pinVerified: true,
  verifiedPortal: "admin",
  companyId: 1,
  companyName: "RCC",
  adminUserId: "user-1",
  adminEmail: "jane@rcc.test",
};

describe("POST /auth/change-password", () => {
  let app: Express;

  beforeEach(() => {
    resetDbQueue();
    resetLoginRateLimit();
    sessionData = { ...ADMIN_SESSION };
    app = buildApp();
  });

  it("stores a new scrypt hash after verifying the current password", async () => {
    queueDbResults(
      [{ id: "user-1", passwordHash: hashPassword("old-pass-123") }], // user select
      [], // update
    );
    const res = await request(app)
      .post("/auth/change-password")
      .send({ currentPassword: "old-pass-123", newPassword: "brand-new-pass" });
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    const updateOp = dbOperations.find((op) => op.method === "update");
    const setArg = (updateOp?.setArgs?.[0] ?? {}) as { passwordHash?: string };
    expect(setArg.passwordHash).toMatch(/^scrypt:/);
    expect(verifyPassword("brand-new-pass", setArg.passwordHash)).toBe(true);
  });

  it("rejects a wrong current password with 401 and no write", async () => {
    queueDbResults([{ id: "user-1", passwordHash: hashPassword("old-pass-123") }]);
    const res = await request(app)
      .post("/auth/change-password")
      .send({ currentPassword: "wrong", newPassword: "brand-new-pass" });
    expect(res.status).toBe(401);
    expect(dbOperations.some((op) => op.method === "update")).toBe(false);
  });

  it("requires an admin session", async () => {
    sessionData = { user: { id: "anonymous" } };
    const res = await request(app)
      .post("/auth/change-password")
      .send({ currentPassword: "x", newPassword: "brand-new-pass" });
    expect(res.status).toBe(401);
    expect(dbOperations.length).toBe(0);
  });

  it("enforces the minimum new-password length", async () => {
    const res = await request(app)
      .post("/auth/change-password")
      .send({ currentPassword: "old-pass-123", newPassword: "short" });
    expect(res.status).toBe(400);
  });

  it("rate-limits repeated wrong-current-password attempts like login", async () => {
    for (let i = 0; i < MAX_LOGIN_FAILURES; i++) {
      queueDbResults([{ id: "user-1", passwordHash: hashPassword("old-pass-123") }]);
      const res = await request(app)
        .post("/auth/change-password")
        .send({ currentPassword: "wrong", newPassword: "brand-new-pass" });
      expect(res.status).toBe(401);
    }
    const locked = await request(app)
      .post("/auth/change-password")
      .send({ currentPassword: "old-pass-123", newPassword: "brand-new-pass" });
    expect(locked.status).toBe(429);
  });
});

describe("POST /worker-portal/change-password", () => {
  let app: Express;

  const workerRow = (overrides: Record<string, unknown> = {}) => ({
    id: 7,
    token: "worker-token",
    email: "worker@rcc.test",
    name: "Walt",
    status: "active",
    role: "member",
    companyId: 1,
    passwordHash: hashPassword("old-pass-123"),
    ...overrides,
  });

  beforeEach(() => {
    resetDbQueue();
    resetLoginRateLimit();
    app = buildApp();
  });

  it("stores a new scrypt hash after verifying the current password", async () => {
    queueDbResults(
      [workerRow()], // token lookup
      [], // update
    );
    const res = await request(app)
      .post("/worker-portal/change-password")
      .set("Authorization", "Bearer worker-token")
      .send({ currentPassword: "old-pass-123", newPassword: "brand-new-pass" });
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    const updateOp = dbOperations.find((op) => op.method === "update");
    const setArg = (updateOp?.setArgs?.[0] ?? {}) as { passwordHash?: string };
    expect(setArg.passwordHash).toMatch(/^scrypt:/);
    expect(verifyPassword("brand-new-pass", setArg.passwordHash)).toBe(true);
  });

  it("rejects a wrong current password with 401 and no write", async () => {
    queueDbResults([workerRow()]);
    const res = await request(app)
      .post("/worker-portal/change-password")
      .set("Authorization", "Bearer worker-token")
      .send({ currentPassword: "wrong", newPassword: "brand-new-pass" });
    expect(res.status).toBe(401);
    expect(dbOperations.some((op) => op.method === "update")).toBe(false);
  });

  it("requires a bearer token", async () => {
    const res = await request(app)
      .post("/worker-portal/change-password")
      .send({ currentPassword: "x", newPassword: "brand-new-pass" });
    expect(res.status).toBe(401);
  });

  it("answers 409 setup-required for a worker without a password yet", async () => {
    queueDbResults([workerRow({ passwordHash: null })]);
    const res = await request(app)
      .post("/worker-portal/change-password")
      .set("Authorization", "Bearer worker-token")
      .send({ currentPassword: "x", newPassword: "brand-new-pass" });
    expect(res.status).toBe(409);
    expect(res.body.setupRequired).toBe(true);
  });

  it("rate-limits repeated wrong-current-password attempts like login", async () => {
    for (let i = 0; i < MAX_LOGIN_FAILURES; i++) {
      queueDbResults([workerRow()]);
      const res = await request(app)
        .post("/worker-portal/change-password")
        .set("Authorization", "Bearer worker-token")
        .send({ currentPassword: "wrong", newPassword: "brand-new-pass" });
      expect(res.status).toBe(401);
    }
    queueDbResults([workerRow()]);
    const locked = await request(app)
      .post("/worker-portal/change-password")
      .set("Authorization", "Bearer worker-token")
      .send({ currentPassword: "old-pass-123", newPassword: "brand-new-pass" });
    expect(locked.status).toBe(429);
  });
});
