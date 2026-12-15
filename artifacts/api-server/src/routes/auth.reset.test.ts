import { describe, it, expect, beforeEach, vi } from "vitest";
import express, { type Express } from "express";
import request from "supertest";

vi.mock("@workspace/db", async () => {
  const actual = await vi.importActual<typeof import("@workspace/db")>("@workspace/db");
  const { mockDb } = await import("../test/dbMock");
  return { ...actual, db: mockDb };
});

vi.mock("../lib/auth", async () => {
  const actual = await vi.importActual<Record<string, unknown>>("../lib/auth");
  return {
    ...actual,
    getSessionId: vi.fn(() => "test-sid"),
    getSession: vi.fn(async () => ({ user: { id: "anonymous" } })),
    createSession: vi.fn(async () => "test-sid"),
    updateSession: vi.fn(async () => undefined),
  };
});

// Fake Outlook sender so no email leaves the test and we can inspect the
// reset URL that would have been sent.
const sendMock = vi.fn(async (_args: Record<string, unknown>): Promise<void> => undefined);
vi.mock("../lib/outlookClient", () => ({
  sendOutlookEmail: (args: Record<string, unknown>) => sendMock(args),
  getUncachableOutlookClient: vi.fn(),
}));

import authRouter from "./auth";
import { hashPassword, verifyPassword, sha256Hex } from "../lib/passwords";
import { resetLoginRateLimit, MAX_LOGIN_FAILURES } from "../lib/loginRateLimit";
import { queueDbResults, resetDbQueue, dbOperations } from "../test/dbMock";

function buildApp(): Express {
  const app = express();
  app.use(express.json());
  app.use(authRouter);
  return app;
}

const RAW_TOKEN = "ab".repeat(32); // 64 hex chars

describe("POST /auth/forgot-password", () => {
  let app: Express;

  beforeEach(() => {
    resetDbQueue();
    resetLoginRateLimit();
    sendMock.mockClear();
    app = buildApp();
  });

  it("emails a reset link for a known admin account and answers generically", async () => {
    queueDbResults(
      [{ id: "user-1", email: "jane@rcc.test", passwordHash: hashPassword("old-pass") }], // users select
      [], // token insert
    );
    const res = await request(app)
      .post("/auth/forgot-password")
      .send({ email: "Jane@RCC.test", portal: "admin" });
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(sendMock).toHaveBeenCalledTimes(1);
    const args = sendMock.mock.calls[0]![0] as { to: string; html: string };
    expect(args.to).toBe("jane@rcc.test");
    expect(args.html).toMatch(/\/reset-password\/[0-9a-f]{64}\?portal=admin/);
    // The inserted row stores only the hash of the emailed token.
    const insertOp = dbOperations.find((op) => op.method === "insert");
    const values = (insertOp?.valuesArgs?.[0] ?? {}) as { tokenHash?: string };
    const rawFromEmail = /\/reset-password\/([0-9a-f]{64})/.exec(args.html)![1]!;
    expect(values.tokenHash).toBe(sha256Hex(rawFromEmail));
  });

  it("answers the same generic success for an unknown email without sending", async () => {
    queueDbResults([]); // users select: no row
    const res = await request(app)
      .post("/auth/forgot-password")
      .send({ email: "nobody@rcc.test", portal: "admin" });
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(sendMock).not.toHaveBeenCalled();
  });

  it("emails a reset link for an active worker with a password", async () => {
    queueDbResults(
      [{ id: 7, email: "worker@rcc.test", status: "active", passwordHash: hashPassword("old") }],
      [], // token insert
    );
    const res = await request(app)
      .post("/auth/forgot-password")
      .send({ email: "worker@rcc.test", portal: "worker" });
    expect(res.status).toBe(200);
    expect(sendMock).toHaveBeenCalledTimes(1);
    const args = sendMock.mock.calls[0]![0] as { html: string };
    expect(args.html).toMatch(/\?portal=worker/);
  });

  it("does NOT email a worker who never finished password setup", async () => {
    queueDbResults(
      [{ id: 7, email: "worker@rcc.test", status: "active", passwordHash: null }],
    );
    const res = await request(app)
      .post("/auth/forgot-password")
      .send({ email: "worker@rcc.test", portal: "worker" });
    expect(res.status).toBe(200);
    expect(sendMock).not.toHaveBeenCalled();
  });

  it("ignores an attacker-controlled Host/X-Forwarded-Host when building the reset link", async () => {
    vi.stubEnv("REPLIT_DOMAINS", "app.example.repl.co");
    try {
      queueDbResults(
        [{ id: "user-1", email: "jane@rcc.test", passwordHash: hashPassword("old-pass") }],
        [],
      );
      const res = await request(app)
        .post("/auth/forgot-password")
        .set("X-Forwarded-Host", "evil.attacker.example")
        .set("Host", "evil.attacker.example")
        .send({ email: "jane@rcc.test", portal: "admin" });
      expect(res.status).toBe(200);
      expect(sendMock).toHaveBeenCalledTimes(1);
      const args = sendMock.mock.calls[0]![0] as { html: string };
      expect(args.html).not.toContain("evil.attacker.example");
      expect(args.html).not.toContain("evil.attacker.example");
      expect(args.html).toContain("https://app.example.repl.co/reset-password/");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("rejects a hostile authority that embeds a trusted host as userinfo (host:443@evil)", async () => {
    vi.stubEnv("REPLIT_DOMAINS", "app.example.repl.co");
    try {
      queueDbResults(
        [{ id: "user-1", email: "jane@rcc.test", passwordHash: hashPassword("old-pass") }],
        [],
      );
      const res = await request(app)
        .post("/auth/forgot-password")
        .set("X-Forwarded-Host", "app.example.repl.co:443@evil.example")
        .send({ email: "jane@rcc.test", portal: "admin" });
      expect(res.status).toBe(200);
      const args = sendMock.mock.calls[0]![0] as { html: string };
      expect(args.html).not.toContain("evil.example");
      expect(args.html).not.toContain("evil.example");
      const url = /https:\/\/\S+/.exec(args.html)![0]!;
      expect(url).not.toContain("@");
      expect(url).toMatch(/^https:\/\/app\.example\.repl\.co\/reset-password\//);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("rejects other malformed authority forms (paths, spaces, bad ports)", async () => {
    vi.stubEnv("REPLIT_DOMAINS", "app.example.repl.co");
    try {
      for (const hostile of [
        "app.example.repl.co/evil.example",
        "app.example.repl.co evil.example",
        "app.example.repl.co:abc",
        "app.example.repl.co:443:80",
        "[::1]",
      ]) {
        sendMock.mockClear();
        queueDbResults(
          [{ id: "user-1", email: "jane@rcc.test", passwordHash: hashPassword("old-pass") }],
          [],
        );
        const res = await request(app)
          .post("/auth/forgot-password")
          .set("X-Forwarded-Host", hostile)
          .send({ email: "jane@rcc.test", portal: "admin" });
        expect(res.status).toBe(200);
        const args = sendMock.mock.calls[0]![0] as { html: string };
        expect(args.html).toContain("https://app.example.repl.co/reset-password/");
        expect(args.html).not.toContain("evil.example");
      }
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("uses the requested host when it IS a trusted Replit domain", async () => {
    vi.stubEnv("REPLIT_DOMAINS", "app.example.repl.co");
    try {
      queueDbResults(
        [{ id: "user-1", email: "jane@rcc.test", passwordHash: hashPassword("old-pass") }],
        [],
      );
      const res = await request(app)
        .post("/auth/forgot-password")
        .set("X-Forwarded-Host", "app.example.repl.co")
        .send({ email: "jane@rcc.test", portal: "admin" });
      expect(res.status).toBe(200);
      const args = sendMock.mock.calls[0]![0] as { html: string };
      expect(args.html).toContain("https://app.example.repl.co/reset-password/");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("prefers a configured PUBLIC_APP_ORIGIN over any request header", async () => {
    vi.stubEnv("PUBLIC_APP_ORIGIN", "https://crm.rcc.com");
    try {
      queueDbResults(
        [{ id: "user-1", email: "jane@rcc.test", passwordHash: hashPassword("old-pass") }],
        [],
      );
      const res = await request(app)
        .post("/auth/forgot-password")
        .set("X-Forwarded-Host", "evil.attacker.example")
        .send({ email: "jane@rcc.test", portal: "admin" });
      expect(res.status).toBe(200);
      const args = sendMock.mock.calls[0]![0] as { html: string };
      expect(args.html).toContain("https://crm.rcc.com/reset-password/");
      expect(args.html).not.toContain("evil.attacker.example");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("rate-limits repeated requests per email", async () => {
    for (let i = 0; i < MAX_LOGIN_FAILURES; i++) {
      queueDbResults([]);
      const res = await request(app)
        .post("/auth/forgot-password")
        .send({ email: "spam@rcc.test", portal: "admin" });
      expect(res.status).toBe(200);
    }
    const locked = await request(app)
      .post("/auth/forgot-password")
      .send({ email: "spam@rcc.test", portal: "admin" });
    expect(locked.status).toBe(429);
  });
});

describe("POST /auth/reset-password", () => {
  let app: Express;

  beforeEach(() => {
    resetDbQueue();
    resetLoginRateLimit();
    sendMock.mockClear();
    app = buildApp();
  });

  it("sets a new scrypt-hashed admin password from a valid token", async () => {
    queueDbResults(
      [{ id: 1, accountType: "admin", accountId: "user-1", email: "jane@rcc.test" }], // consume token (update)
      [{ id: "user-1" }], // users update
      [], // invalidate outstanding tokens
    );
    const res = await request(app)
      .post("/auth/reset-password")
      .send({ token: RAW_TOKEN, newPassword: "brand-new-pass" });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ success: true, portal: "admin" });
    // Second update op is the users table password write; verify scrypt hash.
    const updates = dbOperations.filter((op) => op.method === "update");
    const setArg = (updates[1]?.setArgs?.[0] ?? {}) as { passwordHash?: string };
    expect(setArg.passwordHash).toMatch(/^scrypt:/);
    expect(verifyPassword("brand-new-pass", setArg.passwordHash)).toBe(true);
  });

  it("resets a worker password and reports the worker portal", async () => {
    queueDbResults(
      [{ id: 2, accountType: "worker", accountId: "7", email: "worker@rcc.test" }],
      [{ id: 7 }],
      [],
    );
    const res = await request(app)
      .post("/auth/reset-password")
      .send({ token: RAW_TOKEN, newPassword: "brand-new-pass" });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ success: true, portal: "worker" });
  });

  it("rejects an unknown/expired/used token with a generic 400", async () => {
    queueDbResults([]); // consume returns no row
    const res = await request(app)
      .post("/auth/reset-password")
      .send({ token: RAW_TOKEN, newPassword: "brand-new-pass" });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/invalid, expired, or already used/i);
  });

  it("rejects malformed tokens without touching the database", async () => {
    const res = await request(app)
      .post("/auth/reset-password")
      .send({ token: "not-a-token", newPassword: "brand-new-pass" });
    expect(res.status).toBe(400);
    expect(dbOperations.length).toBe(0);
  });

  it("enforces a minimum password length", async () => {
    const res = await request(app)
      .post("/auth/reset-password")
      .send({ token: RAW_TOKEN, newPassword: "short" });
    expect(res.status).toBe(400);
  });

  it("rate-limits repeated failed redemptions of the same token", async () => {
    for (let i = 0; i < MAX_LOGIN_FAILURES; i++) {
      queueDbResults([]);
      const res = await request(app)
        .post("/auth/reset-password")
        .send({ token: RAW_TOKEN, newPassword: "brand-new-pass" });
      expect(res.status).toBe(400);
    }
    const locked = await request(app)
      .post("/auth/reset-password")
      .send({ token: RAW_TOKEN, newPassword: "brand-new-pass" });
    expect(locked.status).toBe(429);
  });
});
