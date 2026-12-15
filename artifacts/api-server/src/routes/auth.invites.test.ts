import { describe, it, expect, beforeEach, vi } from "vitest";
import express, { type Express } from "express";
import request from "supertest";

vi.mock("@workspace/db", async () => {
  const actual = await vi.importActual<typeof import("@workspace/db")>("@workspace/db");
  const { mockDb } = await import("../test/dbMock");
  return { ...actual, db: mockDb };
});

// Session layer stub. `sessionData` controls whether the caller looks like a
// signed-in admin; tests flip it per scenario.
let sessionData: Record<string, unknown> | null = {
  user: { id: "anonymous" },
  pinVerified: true,
  verifiedPortal: "admin",
  companyId: 42,
  adminEmail: "boss@rcc.test",
};
const updateSessionMock = vi.fn(async (_sid: string, _data: Record<string, unknown>) => undefined);
vi.mock("../lib/auth", async () => {
  const actual = await vi.importActual<Record<string, unknown>>("../lib/auth");
  return {
    ...actual,
    getSessionId: vi.fn(() => "test-sid"),
    getSession: vi.fn(async () => sessionData),
    createSession: vi.fn(async () => "test-sid"),
    updateSession: (sid: string, data: Record<string, unknown>) => updateSessionMock(sid, data),
  };
});

// Fake Outlook sender so no email leaves the test and we can inspect the
// invite URL that would have been sent.
const sendMock = vi.fn(async (_args: Record<string, unknown>): Promise<void> => undefined);
vi.mock("../lib/outlookClient", () => ({
  sendOutlookEmail: (args: Record<string, unknown>) => sendMock(args),
  getUncachableOutlookClient: vi.fn(),
}));

import authRouter from "./auth";
import { sha256Hex, hashPassword, verifyPassword } from "../lib/passwords";
import { resetLoginRateLimit, MAX_LOGIN_FAILURES } from "../lib/loginRateLimit";
import { queueDbResults, resetDbQueue, dbOperations } from "../test/dbMock";

function buildApp(): Express {
  const app = express();
  app.use(express.json());
  app.use(authRouter);
  return app;
}

const RAW_TOKEN = "cd".repeat(32); // 64 hex chars
const companyRow = { id: 42, name: "RCC Masonry & Concrete" };
const adminSession = {
  user: { id: "anonymous" },
  pinVerified: true,
  verifiedPortal: "admin",
  companyId: 42,
  adminEmail: "boss@rcc.test",
};

describe("POST /auth/invites (create + email an invite)", () => {
  let app: Express;

  beforeEach(() => {
    resetDbQueue();
    resetLoginRateLimit();
    sendMock.mockClear();
    updateSessionMock.mockClear();
    sessionData = { ...adminSession };
    app = buildApp();
  });

  it("mints a hashed single-use token scoped to the admin's company and emails the link", async () => {
    queueDbResults(
      [],            // existing-user check
      [companyRow],  // company lookup
      [],            // invite insert
    );
    const res = await request(app).post("/auth/invites").send({ email: "New@Teammate.test", name: "Pat" });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ success: true });
    expect(sendMock).toHaveBeenCalledTimes(1);
    const args = sendMock.mock.calls[0]![0] as { to: string; html: string };
    expect(args.to).toBe("new@teammate.test");
    expect(args.html).toMatch(/\/accept-invite\/[0-9a-f]{64}/);
    // Only the SHA-256 hash of the emailed token is stored, scoped to company 42.
    const insertOp = dbOperations.find((op) => op.method === "insert");
    const values = (insertOp?.valuesArgs?.[0] ?? {}) as { tokenHash?: string; companyId?: number; email?: string };
    const rawFromEmail = /\/accept-invite\/([0-9a-f]{64})/.exec(args.html)![1]!;
    expect(values.tokenHash).toBe(sha256Hex(rawFromEmail));
    expect(values.companyId).toBe(42);
    expect(values.email).toBe("new@teammate.test");
  });

  it("401s when there is no session at all", async () => {
    sessionData = null;
    const res = await request(app).post("/auth/invites").send({ email: "x@y.test" });
    expect(res.status).toBe(403);
    expect(sendMock).not.toHaveBeenCalled();
  });

  it("403s for a non-admin session", async () => {
    sessionData = { user: { id: "anonymous" } };
    const res = await request(app).post("/auth/invites").send({ email: "x@y.test" });
    expect(res.status).toBe(403);
    expect(sendMock).not.toHaveBeenCalled();
    expect(dbOperations.length).toBe(0);
  });

  it("409s (no invite created) when the email already has an account", async () => {
    queueDbResults([{ id: "existing-user" }]);
    const res = await request(app).post("/auth/invites").send({ email: "taken@rcc.test" });
    expect(res.status).toBe(409);
    expect(res.body.error).toMatch(/already exists/i);
    expect(dbOperations.find((op) => op.method === "insert")).toBeUndefined();
    expect(sendMock).not.toHaveBeenCalled();
  });

  it("400s on a malformed email", async () => {
    const res = await request(app).post("/auth/invites").send({ email: "not-an-email" });
    expect(res.status).toBe(400);
  });

  it("502s when the invite email fails to send", async () => {
    sendMock.mockRejectedValueOnce(new Error("resend down"));
    queueDbResults([], [companyRow], []);
    const res = await request(app).post("/auth/invites").send({ email: "x@y.test" });
    expect(res.status).toBe(502);
    // Regression: the message must not point users at the retired Resend
    // integration — it refers to the retry ("resend") option in the UI.
    expect(res.body.error).toMatch(/resend option/i);
    expect(res.body.error).not.toMatch(/use Resend\b/);
  });

  it("ignores attacker-controlled Host headers when building the invite link", async () => {
    vi.stubEnv("REPLIT_DOMAINS", "app.example.repl.co");
    try {
      queueDbResults([], [companyRow], []);
      const res = await request(app)
        .post("/auth/invites")
        .set("X-Forwarded-Host", "evil.attacker.example")
        .set("Host", "evil.attacker.example")
        .send({ email: "x@y.test" });
      expect(res.status).toBe(200);
      const args = sendMock.mock.calls[0]![0] as { html: string };
      expect(args.html).not.toContain("evil.attacker.example");
      expect(args.html).not.toContain("evil.attacker.example");
      expect(args.html).toContain("https://app.example.repl.co/accept-invite/");
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe("GET /auth/invites (pending list)", () => {
  let app: Express;

  beforeEach(() => {
    resetDbQueue();
    resetLoginRateLimit();
    sessionData = { ...adminSession };
    app = buildApp();
  });

  it("returns pending invites with an expired flag", async () => {
    const future = new Date(Date.now() + 86400_000);
    const past = new Date(Date.now() - 1000);
    queueDbResults([
      { id: 1, email: "a@x.test", name: null, invitedByEmail: "boss@rcc.test", expiresAt: future, createdAt: new Date() },
      { id: 2, email: "b@x.test", name: "B", invitedByEmail: "boss@rcc.test", expiresAt: past, createdAt: new Date() },
    ]);
    const res = await request(app).get("/auth/invites");
    expect(res.status).toBe(200);
    expect(res.body).toHaveLength(2);
    expect(res.body[0]).toMatchObject({ id: 1, expired: false });
    expect(res.body[1]).toMatchObject({ id: 2, expired: true });
  });

  it("403s for non-admins", async () => {
    sessionData = { user: { id: "anonymous" } };
    const res = await request(app).get("/auth/invites");
    expect(res.status).toBe(403);
  });
});

describe("POST /auth/invites/:id/resend", () => {
  let app: Express;

  beforeEach(() => {
    resetDbQueue();
    resetLoginRateLimit();
    sendMock.mockClear();
    sessionData = { ...adminSession };
    app = buildApp();
  });

  it("re-mints the token (fresh hash + expiry) and re-emails the invitee", async () => {
    queueDbResults(
      [companyRow], // company lookup
      [{ id: 5, companyId: 42, email: "again@x.test", name: null }], // remint update returning
    );
    const res = await request(app).post("/auth/invites/5/resend").send({});
    expect(res.status).toBe(200);
    expect(sendMock).toHaveBeenCalledTimes(1);
    const args = sendMock.mock.calls[0]![0] as { to: string; html: string };
    expect(args.to).toBe("again@x.test");
    const rawFromEmail = /\/accept-invite\/([0-9a-f]{64})/.exec(args.html)![1]!;
    const update = dbOperations.find((op) => op.method === "update");
    const setArg = (update?.setArgs?.[0] ?? {}) as { tokenHash?: string };
    expect(setArg.tokenHash).toBe(sha256Hex(rawFromEmail));
  });

  it("404s when the invite belongs to another company or was already accepted (0-row update)", async () => {
    queueDbResults([companyRow], []);
    const res = await request(app).post("/auth/invites/9/resend").send({});
    expect(res.status).toBe(404);
    expect(sendMock).not.toHaveBeenCalled();
  });
});

describe("DELETE /auth/invites/:id (cancel a pending invite)", () => {
  let app: Express;

  beforeEach(() => {
    resetDbQueue();
    resetLoginRateLimit();
    sendMock.mockClear();
    sessionData = { ...adminSession };
    app = buildApp();
  });

  it("stamps consumed_at scoped to the admin's company so the link stops working", async () => {
    queueDbResults(
      [{ id: 5, companyId: 42, email: "oops@x.test", name: null }], // cancel update returning
    );
    const res = await request(app).delete("/auth/invites/5");
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ success: true, email: "oops@x.test" });
    const update = dbOperations.find((op) => op.method === "update");
    const setArg = (update?.setArgs?.[0] ?? {}) as { consumedAt?: unknown };
    expect(setArg.consumedAt).toBeInstanceOf(Date);
  });

  it("404s when the invite belongs to another company or was already accepted (0-row update)", async () => {
    queueDbResults([]);
    const res = await request(app).delete("/auth/invites/9");
    expect(res.status).toBe(404);
    expect(res.body.error).toMatch(/not found or already accepted/i);
  });

  it("400s on a non-numeric invite id without touching the database", async () => {
    const res = await request(app).delete("/auth/invites/not-a-number");
    expect(res.status).toBe(400);
    expect(dbOperations.length).toBe(0);
  });

  it("403s for non-admins", async () => {
    sessionData = { user: { id: "anonymous" } };
    const res = await request(app).delete("/auth/invites/5");
    expect(res.status).toBe(403);
    expect(dbOperations.length).toBe(0);
  });

  it("a cancelled token can no longer be accepted", async () => {
    // Cancel succeeds, then the accept's atomic consume matches 0 rows
    // (consumed_at is stamped) and the accept is rejected.
    queueDbResults(
      [{ id: 3, companyId: 42, email: "new@teammate.test", name: "Pat" }], // cancel update returning
      [], // accept's consume: already consumed
    );
    const cancel = await request(app).delete("/auth/invites/3");
    expect(cancel.status).toBe(200);

    sessionData = { user: { id: "anonymous" } };
    const accept = await request(app)
      .post("/auth/accept-invite")
      .send({ token: RAW_TOKEN, password: "long-enough-pass" });
    expect(accept.status).toBe(400);
    expect(accept.body.error).toMatch(/invalid, expired, or already used/i);
    expect(dbOperations.find((op) => op.method === "insert")).toBeUndefined();
  });
});

describe("POST /auth/accept-invite", () => {
  let app: Express;
  const inviteRow = { id: 3, companyId: 42, email: "new@teammate.test", name: "Pat" };

  beforeEach(() => {
    resetDbQueue();
    resetLoginRateLimit();
    sendMock.mockClear();
    updateSessionMock.mockClear();
    sessionData = { user: { id: "anonymous" } };
    app = buildApp();
  });

  it("consumes the token, creates a hashed user, and stamps the admin session", async () => {
    queueDbResults(
      [inviteRow],   // atomic consume (update returning)
      [],            // duplicate-email check
      [companyRow],  // company lookup
      [{ id: "user-7", email: "new@teammate.test" }], // user insert returning
    );
    const res = await request(app).post("/auth/accept-invite").send({ token: RAW_TOKEN, password: "long-enough-pass" });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ success: true, companyName: companyRow.name, email: "new@teammate.test" });
    const insert = dbOperations.find((op) => op.method === "insert");
    const values = (insert?.valuesArgs?.[0] ?? {}) as Record<string, unknown>;
    expect(values.email).toBe("new@teammate.test");
    expect(values.companyId).toBe(42);
    expect(String(values.passwordHash)).toMatch(/^scrypt:/);
    expect(verifyPassword("long-enough-pass", String(values.passwordHash))).toBe(true);
    // Signed straight in as an admin of the invite's company.
    expect(updateSessionMock).toHaveBeenCalledTimes(1);
    expect(updateSessionMock.mock.calls[0]![1]).toMatchObject({
      pinVerified: true,
      verifiedPortal: "admin",
      companyId: 42,
      adminUserId: "user-7",
      adminEmail: "new@teammate.test",
    });
  });

  it("rejects an expired/used/unknown token with a generic 400 (consume matched 0 rows)", async () => {
    queueDbResults([]);
    const res = await request(app).post("/auth/accept-invite").send({ token: RAW_TOKEN, password: "long-enough-pass" });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/invalid, expired, or already used/i);
    expect(updateSessionMock).not.toHaveBeenCalled();
  });

  it("rejects malformed tokens without touching the database", async () => {
    const res = await request(app).post("/auth/accept-invite").send({ token: "not-a-token", password: "long-enough-pass" });
    expect(res.status).toBe(400);
    expect(dbOperations.length).toBe(0);
  });

  it("409s when the invited email registered some other way in the meantime", async () => {
    queueDbResults(
      [inviteRow],        // consume succeeds
      [{ id: "existing" }], // duplicate-email check hits
    );
    const res = await request(app).post("/auth/accept-invite").send({ token: RAW_TOKEN, password: "long-enough-pass" });
    expect(res.status).toBe(409);
    expect(dbOperations.find((op) => op.method === "insert")).toBeUndefined();
    expect(updateSessionMock).not.toHaveBeenCalled();
  });

  it("only lets one of two concurrent accepts through (single-use consume)", async () => {
    // First accept: consume returns the row; second: 0 rows (already stamped).
    queueDbResults(
      [inviteRow], [], [companyRow], [{ id: "user-7", email: inviteRow.email }],
      [], // second request's consume: already used
    );
    const first = await request(app).post("/auth/accept-invite").send({ token: RAW_TOKEN, password: "long-enough-pass" });
    const second = await request(app).post("/auth/accept-invite").send({ token: RAW_TOKEN, password: "other-long-pass" });
    expect(first.status).toBe(200);
    expect(second.status).toBe(400);
    expect(dbOperations.filter((op) => op.method === "insert")).toHaveLength(1);
  });

  it("enforces a minimum password length", async () => {
    const res = await request(app).post("/auth/accept-invite").send({ token: RAW_TOKEN, password: "short" });
    expect(res.status).toBe(400);
  });

  it("rate-limits repeated failed redemptions of the same token", async () => {
    for (let i = 0; i < MAX_LOGIN_FAILURES; i++) {
      queueDbResults([]);
      const res = await request(app).post("/auth/accept-invite").send({ token: RAW_TOKEN, password: "long-enough-pass" });
      expect(res.status).toBe(400);
    }
    const locked = await request(app).post("/auth/accept-invite").send({ token: RAW_TOKEN, password: "long-enough-pass" });
    expect(locked.status).toBe(429);
  });
});

describe("GET /auth/invites/lookup/:token (public peek)", () => {
  let app: Express;

  beforeEach(() => {
    resetDbQueue();
    resetLoginRateLimit();
    sessionData = null;
    app = buildApp();
  });

  it("returns the invite email + company for a valid token", async () => {
    queueDbResults(
      [{ id: 3, companyId: 42, email: "new@teammate.test", name: "Pat" }],
      [{ name: companyRow.name }],
    );
    const res = await request(app).get(`/auth/invites/lookup/${RAW_TOKEN}`);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ email: "new@teammate.test", name: "Pat", companyName: companyRow.name });
  });

  it("400s generically for an unknown/expired token", async () => {
    queueDbResults([]);
    const res = await request(app).get(`/auth/invites/lookup/${RAW_TOKEN}`);
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/invalid, expired, or already used/i);
  });
});

// Register-page messaging: the closed-registration paths now point at the
// invite flow instead of a dead end.
describe("register-admin closed-registration messaging", () => {
  let app: Express;

  beforeEach(() => {
    resetDbQueue();
    resetLoginRateLimit();
    sessionData = { user: { id: "anonymous" } };
    app = buildApp();
  });

  it("mentions the Settings invite flow when the setup code is gone", async () => {
    queueDbResults([{ id: 42, name: "RCC", adminSetupCodeHash: null }]);
    const res = await request(app).post("/auth/register-admin").send({
      companyId: 42, setupCode: "070727", email: "x@y.test", password: "long-enough-pass",
    });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/invite you from Settings/i);
  });

  it("mentions the Settings invite flow when the code was consumed concurrently", async () => {
    const companyWithCode = { id: 42, name: "RCC", adminSetupCodeHash: hashPassword("070727") };
    queueDbResults([companyWithCode], [], []);
    const res = await request(app).post("/auth/register-admin").send({
      companyId: 42, setupCode: "070727", email: "x@y.test", password: "long-enough-pass",
    });
    expect(res.status).toBe(409);
    expect(res.body.error).toMatch(/invite you from Settings/i);
  });
});
