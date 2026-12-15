import { describe, it, expect, beforeEach, vi } from "vitest";
import express, { type Express, type Request, type Response, type NextFunction } from "express";
import request from "supertest";

vi.mock("@workspace/db", async () => {
  const actual = await vi.importActual<typeof import("@workspace/db")>("@workspace/db");
  const { mockDb } = await import("../test/dbMock");
  return { ...actual, db: mockDb };
});

// Outlook is mocked so sends never touch the db queue and can be asserted.
const sendOutlookEmail = vi.fn(async (_opts: unknown): Promise<void> => undefined);
vi.mock("../lib/outlookClient", () => ({
  sendOutlookEmail: (opts: unknown) => sendOutlookEmail(opts),
}));

// PDF rendering spins up a worker; stub it to a deterministic attachment.
vi.mock("../lib/buildQuotePdf", () => ({
  buildSignedQuotePdf: vi.fn(async () => ({
    buffer: Buffer.from("pdf-bytes"),
    fileName: "RCC_Quote_7001.pdf",
  })),
}));

import rtpRouter from "./rtp";
import { jobsTable, notificationsTable } from "@workspace/db";
import { queueDbResults, resetDbQueue, dbOperations } from "../test/dbMock";

function buildApp(user: Record<string, unknown> = { companyId: 42 }): Express {
  const app = express();
  app.use(express.json());
  app.use((req: Request, _res: Response, next: NextFunction) => {
    (req as unknown as { user: Record<string, unknown> }).user = user;
    next();
  });
  app.use(rtpRouter);
  return app;
}

const EXPECTED = "2026-07-20T10:00:00.000Z";
const LINK = "https://pay.example.com/deposit/abc";

// Job row loaded by the PATCH before updating (old checklist values).
function jobRow(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    id: 300,
    clientId: 88,
    depositLink: null,
    depositEmailSentAt: null,
    ...overrides,
  };
}

const clientRow = {
  id: 88,
  email: "jane@example.com",
  firstName: "Jane",
  lastName: "Doe",
};

const signedEstimateRow = {
  id: 4576,
  companyId: 42,
  clientId: 88,
  estimateNumber: "RCC 7001",
  notes: JSON.stringify({
    _quoteData: true,
    clientName: "Jane Q. Doe",
    clientEmail: "quote-jane@example.com",
    clientSignature: "data:image/png;base64,AAAA",
  }),
  lineItems: [],
  subtotal: "1000",
  taxRate: "0",
  taxAmount: "0",
  total: "1000",
  createdAt: new Date("2026-07-01T00:00:00Z"),
  updatedAt: new Date("2026-07-02T00:00:00Z"),
};

function patchChecklist(app: Express, body: Record<string, unknown>) {
  return request(app)
    .patch("/jobs/300/rtp-checklist")
    .send({ expectedUpdatedAt: EXPECTED, ...body });
}

describe("PATCH /jobs/:jobId/rtp-checklist — combined deposit-request email", () => {
  let app: Express;

  beforeEach(() => {
    resetDbQueue();
    sendOutlookEmail.mockClear();
    app = buildApp();
  });

  it("sends the combined email once when the deposit link goes empty → set, and stamps the marker", async () => {
    // Queue order (dbMock shifts one entry per top-level db.* call):
    //   1. select job (old values)          → [job: no link, marker unset]
    //   2. update jobs (checklist save)     → [{updatedAt}]
    //   3. select client                    → [client with email]
    //   4. select latest signed estimate    → [signed estimate]
    //   5. update jobs (stamp marker)       → []
    queueDbResults(
      [jobRow()],
      [{ updatedAt: new Date("2026-07-21T12:00:00Z") }],
      [clientRow],
      [signedEstimateRow],
      [],
    );

    const res = await patchChecklist(app, { depositLink: LINK });

    expect(res.status).toBe(200);
    expect(sendOutlookEmail).toHaveBeenCalledTimes(1);
    const arg = sendOutlookEmail.mock.calls[0][0] as {
      to: string;
      subject: string;
      html: string;
      attachments?: { name: string }[];
    };
    // Client-record email wins over the quote email; greeting uses the name
    // written on the quote; the deposit link and PDF ride along.
    expect(arg.to).toBe("jane@example.com");
    expect(arg.subject).toContain("25% deposit");
    expect(arg.html).toContain("Hi Jane Q. Doe,");
    expect(arg.html).toContain(LINK);
    expect(arg.attachments?.[0]?.name).toBe("RCC_Quote_7001.pdf");

    // The once-only marker got stamped (second jobs update), without
    // touching updatedAt so the concurrency token stays valid.
    const jobUpdates = dbOperations.filter(
      (o) => o.method === "update" && o.table === jobsTable,
    );
    expect(jobUpdates).toHaveLength(2);
    const stamp = jobUpdates[1].setArgs?.[0] as Record<string, unknown>;
    expect(stamp.depositEmailSentAt).toBeInstanceOf(Date);
    expect(stamp.updatedAt).toBeUndefined();
  });

  it("does not send when editing an existing link (old value non-empty)", async () => {
    queueDbResults(
      [jobRow({ depositLink: "https://old-link.example.com" })],
      [{ updatedAt: new Date() }],
    );

    const res = await patchChecklist(app, { depositLink: LINK });

    expect(res.status).toBe(200);
    expect(sendOutlookEmail).not.toHaveBeenCalled();
    // Only the checklist save touched jobs — no marker stamp.
    const jobUpdates = dbOperations.filter(
      (o) => o.method === "update" && o.table === jobsTable,
    );
    expect(jobUpdates).toHaveLength(1);
  });

  it("does not re-send after clear + re-enter once the marker is set", async () => {
    // Link was cleared earlier, so old value is empty — but the marker says
    // the email already went out, so re-entering must not send again.
    queueDbResults(
      [jobRow({ depositLink: null, depositEmailSentAt: new Date("2026-07-10T00:00:00Z") })],
      [{ updatedAt: new Date() }],
    );

    const res = await patchChecklist(app, { depositLink: LINK });

    expect(res.status).toBe(200);
    expect(sendOutlookEmail).not.toHaveBeenCalled();
  });

  it("does not send when the PATCH only touches other checklist fields", async () => {
    queueDbResults([jobRow()], [{ updatedAt: new Date() }]);

    const res = await patchChecklist(app, { permitAppSubmitted: true });

    expect(res.status).toBe(200);
    expect(sendOutlookEmail).not.toHaveBeenCalled();
  });

  it("clearing the link never sends", async () => {
    queueDbResults(
      [jobRow({ depositLink: "https://old-link.example.com" })],
      [{ updatedAt: new Date() }],
    );

    const res = await patchChecklist(app, { depositLink: null });

    expect(res.status).toBe(200);
    expect(sendOutlookEmail).not.toHaveBeenCalled();
  });

  it("falls back to the quote email when the client record has none", async () => {
    queueDbResults(
      [jobRow()],
      [{ updatedAt: new Date() }],
      [{ ...clientRow, email: null }],
      [signedEstimateRow],
      [], // marker stamp update
    );

    const res = await patchChecklist(app, { depositLink: LINK });

    expect(res.status).toBe(200);
    expect(sendOutlookEmail).toHaveBeenCalledTimes(1);
    const arg = sendOutlookEmail.mock.calls[0][0] as { to: string };
    expect(arg.to).toBe("quote-jane@example.com");
  });

  it("creates an admin notification (no send, no marker) when there is no email anywhere", async () => {
    const noEmailEstimate = {
      ...signedEstimateRow,
      notes: JSON.stringify({
        _quoteData: true,
        clientName: "Jane Q. Doe",
        clientSignature: "data:image/png;base64,AAAA",
      }),
    };
    // Queue order:
    //   1. select job                       → [job]
    //   2. update jobs (checklist save)     → [{updatedAt}]
    //   3. select client                    → [client without email]
    //   4. select latest signed estimate    → [estimate without clientEmail]
    //   5. select existing notification     → []  (no dup)
    //   6. insert notification              → []
    queueDbResults(
      [jobRow()],
      [{ updatedAt: new Date() }],
      [{ ...clientRow, email: null }],
      [noEmailEstimate],
      [],
      [],
    );

    const res = await patchChecklist(app, { depositLink: LINK });

    expect(res.status).toBe(200);
    expect(sendOutlookEmail).not.toHaveBeenCalled();

    const notifInsert = dbOperations.find(
      (o) => o.method === "insert" && o.table === notificationsTable,
    );
    expect(notifInsert?.valuesArgs?.[0]).toMatchObject({
      companyId: 42,
      type: "deposit_request_no_email",
      relatedType: "client",
      relatedId: 88,
    });

    // Marker must stay unset so re-entering after adding an email can send.
    const jobUpdates = dbOperations.filter(
      (o) => o.method === "update" && o.table === jobsTable,
    );
    expect(jobUpdates).toHaveLength(1);
  });

  it("dedups the no-email notification when one already exists", async () => {
    const noEmailEstimate = {
      ...signedEstimateRow,
      notes: JSON.stringify({
        _quoteData: true,
        clientName: "Jane Q. Doe",
        clientSignature: "data:image/png;base64,AAAA",
      }),
    };
    queueDbResults(
      [jobRow()],
      [{ updatedAt: new Date() }],
      [{ ...clientRow, email: null }],
      [noEmailEstimate],
      [{ id: 555 }], // existing notification → skip insert
    );

    const res = await patchChecklist(app, { depositLink: LINK });

    expect(res.status).toBe(200);
    const notifInsert = dbOperations.find(
      (o) => o.method === "insert" && o.table === notificationsTable,
    );
    expect(notifInsert).toBeUndefined();
  });

  it("does not stamp the marker when the outbound send fails, so it stays re-sendable", async () => {
    sendOutlookEmail.mockRejectedValueOnce(new Error("graph down"));
    queueDbResults(
      [jobRow()],
      [{ updatedAt: new Date() }],
      [clientRow],
      [signedEstimateRow],
    );

    const res = await patchChecklist(app, { depositLink: LINK });

    // Checklist save still succeeds — email is best-effort.
    expect(res.status).toBe(200);
    const jobUpdates = dbOperations.filter(
      (o) => o.method === "update" && o.table === jobsTable,
    );
    expect(jobUpdates).toHaveLength(1);
  });
});

describe("POST /jobs/:jobId/resend-deposit-email — manual admin re-send", () => {
  let app: Express;

  beforeEach(() => {
    resetDbQueue();
    sendOutlookEmail.mockClear();
    app = buildApp();
  });

  it("re-sends with the current link even though the once-only marker is set, and re-stamps it", async () => {
    // Queue order:
    //   1. select job (link + marker already set) → [job]
    //   2. select client                          → [client]
    //   3. select latest signed estimate          → [signed estimate]
    //   4. update jobs (re-stamp marker)          → []
    queueDbResults(
      [jobRow({ depositLink: LINK, depositEmailSentAt: new Date("2026-07-10T00:00:00Z") })],
      [clientRow],
      [signedEstimateRow],
      [],
    );

    const res = await request(app).post("/jobs/300/resend-deposit-email").send();

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true, sent: true });
    expect(sendOutlookEmail).toHaveBeenCalledTimes(1);
    const arg = sendOutlookEmail.mock.calls[0][0] as { to: string; html: string };
    expect(arg.to).toBe("jane@example.com");
    expect(arg.html).toContain(LINK);

    // Marker re-stamped with the new send time, still without touching updatedAt.
    const jobUpdates = dbOperations.filter(
      (o) => o.method === "update" && o.table === jobsTable,
    );
    expect(jobUpdates).toHaveLength(1);
    const stamp = jobUpdates[0].setArgs?.[0] as Record<string, unknown>;
    expect(stamp.depositEmailSentAt).toBeInstanceOf(Date);
    expect(stamp.updatedAt).toBeUndefined();
  });

  it("rejects worker tokens with 403 (admin only)", async () => {
    const workerApp = buildApp({ companyId: 42, id: "worker:9" });

    const res = await request(workerApp).post("/jobs/300/resend-deposit-email").send();

    expect(res.status).toBe(403);
    expect(sendOutlookEmail).not.toHaveBeenCalled();
  });

  it("returns 400 when the job has no deposit link yet", async () => {
    queueDbResults([jobRow({ depositLink: "   " })]);

    const res = await request(app).post("/jobs/300/resend-deposit-email").send();

    expect(res.status).toBe(400);
    expect(sendOutlookEmail).not.toHaveBeenCalled();
  });

  it("returns 404 when the job does not exist", async () => {
    queueDbResults([]);

    const res = await request(app).post("/jobs/300/resend-deposit-email").send();

    expect(res.status).toBe(404);
    expect(sendOutlookEmail).not.toHaveBeenCalled();
  });

  it("returns sent:false and surfaces the no-email notification when there is no email anywhere", async () => {
    const noEmailEstimate = {
      ...signedEstimateRow,
      notes: JSON.stringify({
        _quoteData: true,
        clientName: "Jane Q. Doe",
        clientSignature: "data:image/png;base64,AAAA",
      }),
    };
    // Queue order:
    //   1. select job                  → [job with link]
    //   2. select client               → [client without email]
    //   3. select latest signed est.   → [estimate without clientEmail]
    //   4. select existing notification→ []  (no dup)
    //   5. insert notification         → []
    queueDbResults(
      [jobRow({ depositLink: LINK })],
      [{ ...clientRow, email: null }],
      [noEmailEstimate],
      [],
      [],
    );

    const res = await request(app).post("/jobs/300/resend-deposit-email").send();

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true, sent: false });
    expect(sendOutlookEmail).not.toHaveBeenCalled();

    const notifInsert = dbOperations.find(
      (o) => o.method === "insert" && o.table === notificationsTable,
    );
    expect(notifInsert?.valuesArgs?.[0]).toMatchObject({
      companyId: 42,
      type: "deposit_request_no_email",
      relatedType: "client",
      relatedId: 88,
    });
    // No marker stamp when nothing was sent.
    const jobUpdates = dbOperations.filter(
      (o) => o.method === "update" && o.table === jobsTable,
    );
    expect(jobUpdates).toHaveLength(0);
  });
});
