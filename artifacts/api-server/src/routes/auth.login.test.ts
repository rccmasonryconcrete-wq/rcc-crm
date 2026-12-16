import { describe, it, expect, beforeEach, vi } from "vitest";
import express, { type Express } from "express";
import request from "supertest";

vi.mock("@workspace/db", async () => {
  const actual = await vi.importActual<typeof import("@workspace/db")>("@workspace/db");
  const { mockDb } = await import("../test/dbMock");
  return { ...actual, db: mockDb };
});

// Session layer stub: every request "has" a session so the routes exercise
// credential checking, not cookie plumbing.
const updateSessionMock = vi.fn(async (_sid: string, _data: Record<string, unknown>) => undefined);
vi.mock("../lib/auth", async () => {
  const actual = await vi.importActual<Record<string, unknown>>("../lib/auth");
  return {
    ...actual,
    getSessionId: vi.fn(() => "test-sid"),
    getSession: vi.fn(async () => ({ user: { id: "anonymous" } })),
    createSession: vi.fn(async () => "test-sid"),
    updateSession: (sid: string, data: Record<string, unknown>) => updateSessionMock(sid, data),
  };
});

import authRouter from "./auth";
import { hashPassword } from "../lib/passwords";
import { resetLoginRateLimit, MAX_LOGIN_FAILURES } from "../lib/loginRateLimit";
import { queueDbResults, resetDbQueue, dbOperations } from "../test/dbMock";

function buildApp(): Express {
  const app = express();
  app.use(express.json());
  app.use(authRouter);
  return app;
}

const PASSWORD = "correct-horse-battery";
const userRow = {
  id: "user-1",
  email: "jane@rcc.test",
  passwordHash: hashPassword(PASSWORD),
  companyId: 42,
};
const companyRow = { id: 42, name: "RCC Masonry & Concrete" };

describe("POST /auth/login (per-user admin credentials)", () => {
  let app: Express;

  beforeEach(() => {
    resetDbQueue();
    resetLoginRateLimit();
    updateSessionMock.mockClear();
    app = buildApp();
  });

  it("logs in with a valid email + password and stamps the admin session", async () => {
    queueDbResults([userRow], [companyRow]);
    const res = await request(app).post("/auth/login").send({ email: "Jane@RCC.test", password: PASSWORD });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ success: true, companyName: companyRow.name });
    expect(updateSessionMock).toHaveBeenCalledTimes(1);
    const session = updateSessionMock.mock.calls[0]![1];
    expect(session).toMatchObject({
      pinVerified: true,
      verifiedPortal: "admin",
      companyId: 42,
      adminUserId: "user-1",
      adminEmail: "jane@rcc.test",
    });
  });

  it("rejects a wrong password with 401 and never touches the session", async () => {
    queueDbResults([userRow]);
    const res = await request(app).post("/auth/login").send({ email: "jane@rcc.test", password: "wrong-password" });
    expect(res.status).toBe(401);
    expect(res.body.error).toMatch(/invalid email or password/i);
    expect(updateSessionMock).not.toHaveBeenCalled();
  });

  it("rejects an unknown email with the same generic 401", async () => {
    queueDbResults([]);
    const res = await request(app).post("/auth/login").send({ email: "nobody@rcc.test", password: PASSWORD });
    expect(res.status).toBe(401);
    expect(res.body.error).toMatch(/invalid email or password/i);
  });

  it("locks the account out (429) after repeated failures, even with the right password", async () => {
    for (let i = 0; i < MAX_LOGIN_FAILURES; i++) {
      queueDbResults([userRow]);
      const res = await request(app).post("/auth/login").send({ email: "jane@rcc.test", password: "wrong" });
      expect(res.status).toBe(401);
    }
    // Now locked: no DB rows queued on purpose — the limiter must short-circuit.
    const res = await request(app).post("/auth/login").send({ email: "jane@rcc.test", password: PASSWORD });
    expect(res.status).toBe(429);
    expect(res.body.error).toMatch(/too many failed attempts/i);
  });

  it("400s on a malformed body", async () => {
    const res = await request(app).post("/auth/login").send({ email: "not-an-email", password: "" });
    expect(res.status).toBe(400);
  });

  it("403s for a stranger once a company already exists (no open sign-up)", async () => {
    dbOperations.length = 0;
    queueDbResults([{ id: 1 }]);
    const res = await request(app).post("/auth/companies").send({
      name: "Stranger Co", adminEmail: "who@stranger.test", adminPassword: "long-enough-pass",
    });
    expect(res.status).toBe(403);
    expect(dbOperations.filter((op) => op.method === "insert")).toHaveLength(0);
  });

  it("lets a signed-in office admin add a company even when others exist", async () => {
    const adminApp = express();
    adminApp.use(express.json());
    adminApp.use((req, _res, next) => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (req as any).user = { id: "admin-1", companyId: 1 };
      next();
    });
    adminApp.use(authRouter);
    queueDbResults([], [{ id: 8, name: "Second Co" }], []);
    const res = await request(adminApp).post("/auth/companies").send({
      name: "Second Co", adminEmail: "boss@second.test", adminPassword: "long-enough-pass",
    });
    expect(res.status).toBe(200);
  });
});

describe("POST /auth/register-admin (one-time setup-code registration)", () => {
  let app: Express;
  const SETUP_CODE = "070727";
  const companyWithCode = { id: 42, name: "RCC", adminSetupCodeHash: hashPassword(SETUP_CODE) };

  beforeEach(() => {
    resetDbQueue();
    resetLoginRateLimit();
    updateSessionMock.mockClear();
    app = buildApp();
  });

  it("creates a personal admin account with a valid setup code and hashes the password", async () => {
    queueDbResults(
      [companyWithCode],                 // company lookup
      [],                                 // existing-email check
      [{ id: 42 }],                       // atomic setup-code consumption (update returning)
      [{ id: "user-9", email: "new@rcc.test" }], // insert returning
    );
    const res = await request(app).post("/auth/register-admin").send({
      companyId: 42,
      setupCode: SETUP_CODE,
      email: "New@RCC.test",
      password: "long-enough-pass",
    });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ success: true, companyName: "RCC" });
    const insert = dbOperations.find((op) => op.method === "insert");
    const values = insert?.valuesArgs?.[0] as Record<string, unknown>;
    expect(values.email).toBe("new@rcc.test");
    expect(values.companyId).toBe(42);
    // Never stored in plaintext.
    expect(String(values.passwordHash)).toMatch(/^scrypt:/);
    expect(String(values.passwordHash)).not.toContain("long-enough-pass");
    // The setup code is consumed atomically with registration.
    const update = dbOperations.find((op) => op.method === "update");
    expect(update).toBeTruthy();
  });

  it("409s (no account created) when the setup code was already consumed by a concurrent registration", async () => {
    queueDbResults(
      [companyWithCode], // company lookup (stale snapshot still shows the hash)
      [],                // existing-email check
      [],                // conditional update matched 0 rows — code already consumed
    );
    const res = await request(app).post("/auth/register-admin").send({
      companyId: 42, setupCode: SETUP_CODE, email: "x@y.test", password: "long-enough-pass",
    });
    expect(res.status).toBe(409);
    expect(dbOperations.find((op) => op.method === "insert")).toBeUndefined();
  });

  it("401s on a wrong setup code and locks out after repeated attempts", async () => {
    for (let i = 0; i < MAX_LOGIN_FAILURES; i++) {
      queueDbResults([companyWithCode]);
      const res = await request(app).post("/auth/register-admin").send({
        companyId: 42, setupCode: "999999", email: "x@y.test", password: "long-enough-pass",
      });
      expect(res.status).toBe(401);
    }
    const res = await request(app).post("/auth/register-admin").send({
      companyId: 42, setupCode: SETUP_CODE, email: "x@y.test", password: "long-enough-pass",
    });
    expect(res.status).toBe(429);
  });

  it("400s when the company has no setup code (signup closed)", async () => {
    queueDbResults([{ id: 42, name: "RCC", adminSetupCodeHash: null }]);
    const res = await request(app).post("/auth/register-admin").send({
      companyId: 42, setupCode: SETUP_CODE, email: "x@y.test", password: "long-enough-pass",
    });
    expect(res.status).toBe(400);
  });

  it("409s when the email is already registered", async () => {
    queueDbResults([companyWithCode], [{ id: "existing" }]);
    const res = await request(app).post("/auth/register-admin").send({
      companyId: 42, setupCode: SETUP_CODE, email: "x@y.test", password: "long-enough-pass",
    });
    expect(res.status).toBe(409);
  });

  it("400s on a too-short password", async () => {
    const res = await request(app).post("/auth/register-admin").send({
      companyId: 42, setupCode: SETUP_CODE, email: "x@y.test", password: "short",
    });
    expect(res.status).toBe(400);
  });

  it("403s for a stranger once a company already exists (no open sign-up)", async () => {
    dbOperations.length = 0;
    queueDbResults([{ id: 1 }]);
    const res = await request(app).post("/auth/companies").send({
      name: "Stranger Co", adminEmail: "who@stranger.test", adminPassword: "long-enough-pass",
    });
    expect(res.status).toBe(403);
    expect(dbOperations.filter((op) => op.method === "insert")).toHaveLength(0);
  });

  it("lets a signed-in office admin add a company even when others exist", async () => {
    const adminApp = express();
    adminApp.use(express.json());
    adminApp.use((req, _res, next) => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (req as any).user = { id: "admin-1", companyId: 1 };
      next();
    });
    adminApp.use(authRouter);
    queueDbResults([], [{ id: 8, name: "Second Co" }], []);
    const res = await request(adminApp).post("/auth/companies").send({
      name: "Second Co", adminEmail: "boss@second.test", adminPassword: "long-enough-pass",
    });
    expect(res.status).toBe(200);
  });
});

describe("POST /auth/companies (company + first admin)", () => {
  let app: Express;

  beforeEach(() => {
    resetDbQueue();
    resetLoginRateLimit();
    app = buildApp();
  });

  it("creates the company and a hashed first-admin account", async () => {
    queueDbResults(
      [],                              // no companies yet (first-time setup)
      [],                              // existing-email check
      [{ id: 7, name: "New Co" }],     // company insert returning
      [],                              // user insert
    );
    const res = await request(app).post("/auth/companies").send({
      name: "New Co", adminEmail: "boss@newco.test", adminPassword: "long-enough-pass",
    });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ id: 7, name: "New Co" });
    const userInsert = dbOperations.filter((op) => op.method === "insert")[1];
    const values = userInsert?.valuesArgs?.[0] as Record<string, unknown>;
    expect(values.companyId).toBe(7);
    expect(String(values.passwordHash)).toMatch(/^scrypt:/);
  });

  it("409s when the admin email is taken", async () => {
    queueDbResults([], [{ id: "existing" }]);
    const res = await request(app).post("/auth/companies").send({
      name: "New Co", adminEmail: "boss@newco.test", adminPassword: "long-enough-pass",
    });
    expect(res.status).toBe(409);
  });

  it("400s on a short admin password", async () => {
    queueDbResults([]);
    const res = await request(app).post("/auth/companies").send({
      name: "New Co", adminEmail: "boss@newco.test", adminPassword: "short",
    });
    expect(res.status).toBe(400);
  });

  it("403s for a stranger once a company already exists (no open sign-up)", async () => {
    dbOperations.length = 0;
    queueDbResults([{ id: 1 }]);
    const res = await request(app).post("/auth/companies").send({
      name: "Stranger Co", adminEmail: "who@stranger.test", adminPassword: "long-enough-pass",
    });
    expect(res.status).toBe(403);
    expect(dbOperations.filter((op) => op.method === "insert")).toHaveLength(0);
  });

  it("lets a signed-in office admin add a company even when others exist", async () => {
    const adminApp = express();
    adminApp.use(express.json());
    adminApp.use((req, _res, next) => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (req as any).user = { id: "admin-1", companyId: 1 };
      next();
    });
    adminApp.use(authRouter);
    queueDbResults([], [{ id: 8, name: "Second Co" }], []);
    const res = await request(adminApp).post("/auth/companies").send({
      name: "Second Co", adminEmail: "boss@second.test", adminPassword: "long-enough-pass",
    });
    expect(res.status).toBe(200);
  });
});
