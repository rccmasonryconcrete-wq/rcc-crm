import { describe, it, expect, beforeEach, vi } from "vitest";
import express, { type Express } from "express";
import request from "supertest";

vi.mock("@workspace/db", async () => {
  const actual = await vi.importActual<typeof import("@workspace/db")>("@workspace/db");
  const { mockDb } = await import("../test/dbMock");
  return { ...actual, db: mockDb };
});

// No email may fire at signing time (the thank-you + deposit email is sent
// later from the RTP checklist), so this mock both isolates the db queue and
// lets tests assert nothing was sent.
vi.mock("../lib/outlookClient", () => ({
  sendOutlookEmail: vi.fn(async () => undefined),
}));

import { signingPublicRouter } from "./signing";
import { leadsTable, notificationsTable, jobsTable } from "@workspace/db";
import { queueDbResults, resetDbQueue, dbOperations } from "../test/dbMock";

function buildApp(): Express {
  const app = express();
  app.use(express.json());
  app.use(signingPublicRouter);
  return app;
}

const TOKEN = "deadbeef";

// A pending signing token claimed by the submit handler. Only the fields the
// estimate branch reads are needed.
const estimateSigningToken = {
  token: TOKEN,
  documentType: "estimate" as const,
  documentId: 4576,
  attachmentIndex: null,
  clientId: 88,
  companyId: 42,
  status: "signed",
};

const signingClient = {
  id: 88,
  companyId: 42,
  firstName: "Jane",
  lastName: "Doe",
  email: "jane@example.com",
  phone: "555-0001",
};

const signedEstimate = {
  id: 4576,
  companyId: 42,
  estimateNumber: "RCC 7001",
  clientId: 88,
  title: "Patio quote",
  // No client signature yet — the submit handler writes it.
  notes: JSON.stringify({ _quoteData: true }),
};

describe("POST /signing/:token/submit (public signing flow — lead advance)", () => {
  let app: Express;

  beforeEach(() => {
    resetDbQueue();
    app = buildApp();
  });

  it("advances a matching 'new' lead to rtp via the rcc tier", async () => {
    // DB sequence for the estimate submit path:
    //   1. db.update signingTokens (claim) .returning → [token]
    //   2. db.select clients                          → [client]
    //   3. db.select estimates                        → [estimate]
    //   4. db.update estimates (persist signature)    → []
    //   5. db.insert notifications (estimate_signed)  → []
    //   6. advanceSignedLead tier-1 rcc select leads  → [lead]
    //   7. db.update leads (move to rtp)              → []
    queueDbResults(
      [estimateSigningToken],
      [signingClient],
      [signedEstimate],
      [],
      [],
      [{ id: 901 }],
      [],
    );

    const res = await request(app)
      .post(`/signing/${TOKEN}/submit`)
      .send({ signatureData: "data:image/png;base64,AAAA", signerName: "Jane Doe" });

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ success: true });

    // The advance flips the matched lead's stage to "rtp" — the signed quote
    // lands in the RTP pipeline stage, not straight to scheduled.
    const leadUpdate = dbOperations.find(
      (o) => o.method === "update" && o.table === leadsTable,
    );
    expect(leadUpdate?.setArgs?.[0]).toMatchObject({ stage: "rtp" });
    // No customer email at signing time — the thank-you + deposit request
    // is sent later when the deposit link is entered on the RTP checklist.
    const { sendOutlookEmail } = await import("../lib/outlookClient");
    expect(vi.mocked(sendOutlookEmail)).not.toHaveBeenCalled();
  });

  it("creates the job folder for the advanced lead (rcc tier) end-to-end", async () => {
    // Full submit path through advanceSignedLead → ensureJobForLead, proving
    // the route actually inserts a job row (not just flips the lead stage):
    //   1. db.update signingTokens (claim) .returning → [token]
    //   2. db.select clients                          → [client]
    //   3. db.select estimates                        → [estimate]
    //   4. db.update estimates (persist signature)    → []
    //   5. db.insert notifications (estimate_signed)  → []
    //   6. advanceSignedLead tier-1 rcc select leads  → [lead]
    //   7. db.update leads (move to rtp)              → []
    //   8. ensureJobForLead select lead               → [lead w/ clientId]
    //   9. ensureJobForLead select existing job       → []  (none)
    //  10. ensureJobForLead insert jobsTable          → []
    queueDbResults(
      [estimateSigningToken],
      [signingClient],
      [signedEstimate],
      [],
      [],
      [{ id: 901 }],
      [],
      [
        {
          id: 901,
          firstName: "Jane",
          lastName: "Doe",
          rccNumber: "RCC 7001",
          address: "1 Main St",
          notes: null,
          convertedToClientId: 88,
        },
      ],
      [],
      [],
    );

    const res = await request(app)
      .post(`/signing/${TOKEN}/submit`)
      .send({ signatureData: "data:image/png;base64,AAAA", signerName: "Jane Doe" });

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ success: true });

    // The lead moved to rtp AND a job row was inserted so the RTP checklist
    // has a folder to hang off of.
    const leadUpdate = dbOperations.find(
      (o) => o.method === "update" && o.table === leadsTable,
    );
    expect(leadUpdate?.setArgs?.[0]).toMatchObject({ stage: "rtp" });

    const jobInsert = dbOperations.find(
      (o) => o.method === "insert" && o.table === jobsTable,
    );
    expect(jobInsert).toBeDefined();
    expect(jobInsert?.valuesArgs?.[0]).toMatchObject({
      companyId: 42,
      clientId: 88,
      status: "scheduled",
    });
  });

  it("does NOT insert a second job when the client already has an active job", async () => {
    // A repeat customer whose live (non-completed) job still exists must reuse
    // it — ensureJobForLead dedups by client, so the existing-job SELECT
    // returning a row short-circuits before any insert:
    //   1. db.update signingTokens (claim) .returning → [token]
    //   2. db.select clients                          → [client]
    //   3. db.select estimates                        → [estimate]
    //   4. db.update estimates (persist signature)    → []
    //   5. db.insert notifications (estimate_signed)  → []
    //   6. advanceSignedLead tier-1 rcc select leads  → [lead]
    //   7. db.update leads (move to rtp)              → []
    //   8. ensureJobForLead select lead               → [lead w/ clientId]
    //   9. ensureJobForLead select existing job       → [active job]  (reuse)
    queueDbResults(
      [estimateSigningToken],
      [signingClient],
      [signedEstimate],
      [],
      [],
      [{ id: 901 }],
      [],
      [
        {
          id: 901,
          firstName: "Jane",
          lastName: "Doe",
          rccNumber: "RCC 7001",
          address: "1 Main St",
          notes: null,
          convertedToClientId: 88,
        },
      ],
      [{ id: 555 }],
    );

    const res = await request(app)
      .post(`/signing/${TOKEN}/submit`)
      .send({ signatureData: "data:image/png;base64,AAAA", signerName: "Jane Doe" });

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ success: true });

    // The lead still advances to rtp, but no new job folder is spawned — the
    // active job is reused.
    const leadUpdate = dbOperations.find(
      (o) => o.method === "update" && o.table === leadsTable,
    );
    expect(leadUpdate?.setArgs?.[0]).toMatchObject({ stage: "rtp" });

    expect(
      dbOperations.some((o) => o.method === "insert" && o.table === jobsTable),
    ).toBe(false);
  });

  it("inserts a fresh job when the client's only prior job is completed/cancelled", async () => {
    // A repeat customer whose previous job is finished must get a NEW folder.
    // ensureJobForLead's dedup SELECT guards `status NOT IN
    // ('completed','cancelled')`, so the completed job is invisible to it and
    // the SELECT resolves to [] → the insert fires:
    //   1. db.update signingTokens (claim) .returning → [token]
    //   2. db.select clients                          → [client]
    //   3. db.select estimates                        → [estimate]
    //   4. db.update estimates (persist signature)    → []
    //   5. db.insert notifications (estimate_signed)  → []
    //   6. advanceSignedLead tier-1 rcc select leads  → [lead]
    //   7. db.update leads (move to rtp)              → []
    //   8. ensureJobForLead select lead               → [lead w/ clientId]
    //   9. ensureJobForLead select existing job       → []  (completed job filtered out)
    //  10. ensureJobForLead insert jobsTable          → []
    queueDbResults(
      [estimateSigningToken],
      [signingClient],
      [signedEstimate],
      [],
      [],
      [{ id: 901 }],
      [],
      [
        {
          id: 901,
          firstName: "Jane",
          lastName: "Doe",
          rccNumber: "RCC 7001",
          address: "1 Main St",
          notes: null,
          convertedToClientId: 88,
        },
      ],
      [],
      [],
    );

    const res = await request(app)
      .post(`/signing/${TOKEN}/submit`)
      .send({ signatureData: "data:image/png;base64,AAAA", signerName: "Jane Doe" });

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ success: true });

    // A fresh job row is inserted for the repeat customer instead of reusing
    // the finished one.
    const jobInsert = dbOperations.find(
      (o) => o.method === "insert" && o.table === jobsTable,
    );
    expect(jobInsert).toBeDefined();
    expect(jobInsert?.valuesArgs?.[0]).toMatchObject({
      companyId: 42,
      clientId: 88,
      status: "scheduled",
    });
  });

  it("creates the job folder for the advanced lead (tier-2 client-id fallback) end-to-end", async () => {
    // No rcc lead matches, but the client-id fallback tier finds exactly one
    // "new" lead. The single fallback match must still flow through
    // advanceSignedLead → ensureJobForLead and insert a job row, so a signed
    // quote is never stranded folder-less on the RTP page:
    //   1. db.update signingTokens (claim) .returning → [token]
    //   2. db.select clients                          → [client]
    //   3. db.select estimates                        → [estimate]
    //   4. db.update estimates (persist signature)    → []
    //   5. db.insert notifications (estimate_signed)  → []
    //   6. advanceSignedLead tier-1 rcc select leads  → []  (no rcc match)
    //   7. tier-2 client-id select leads              → [lead]  (one match)
    //   8. db.update leads (move to rtp)              → []
    //   9. ensureJobForLead select lead               → [lead w/ clientId]
    //  10. ensureJobForLead select existing job       → []  (none)
    //  11. ensureJobForLead insert jobsTable          → []
    queueDbResults(
      [estimateSigningToken],
      [signingClient],
      [signedEstimate],
      [],
      [],
      [],
      [{ id: 901 }],
      [],
      [
        {
          id: 901,
          firstName: "Jane",
          lastName: "Doe",
          rccNumber: null,
          address: "1 Main St",
          notes: null,
          convertedToClientId: 88,
        },
      ],
      [],
      [],
    );

    const res = await request(app)
      .post(`/signing/${TOKEN}/submit`)
      .send({ signatureData: "data:image/png;base64,AAAA", signerName: "Jane Doe" });

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ success: true });

    // The single tier-2 fallback match moved to rtp AND got a job row.
    const leadUpdate = dbOperations.find(
      (o) => o.method === "update" && o.table === leadsTable,
    );
    expect(leadUpdate?.setArgs?.[0]).toMatchObject({ stage: "rtp" });

    const jobInsert = dbOperations.find(
      (o) => o.method === "insert" && o.table === jobsTable,
    );
    expect(jobInsert).toBeDefined();
    expect(jobInsert?.valuesArgs?.[0]).toMatchObject({
      companyId: 42,
      clientId: 88,
      status: "scheduled",
    });
  });

  it("creates the job folder for the advanced lead (tier-3 email/phone fallback) end-to-end", async () => {
    // No rcc match and no client-id match, but the email/phone contact tier
    // finds exactly one "new" lead. This single fallback match must also flow
    // through ensureJobForLead and insert a job row:
    //   1. db.update signingTokens (claim) .returning → [token]
    //   2. db.select clients                          → [client]
    //   3. db.select estimates                        → [estimate]
    //   4. db.update estimates (persist signature)    → []
    //   5. db.insert notifications (estimate_signed)  → []
    //   6. advanceSignedLead tier-1 rcc select leads  → []  (no rcc match)
    //   7. tier-2 client-id select leads              → []  (no client match)
    //   8. tier-3 email/phone select leads            → [lead]  (one match)
    //   9. db.update leads (move to rtp)              → []
    //  10. ensureJobForLead select lead               → [lead w/ clientId]
    //  11. ensureJobForLead select existing job       → []  (none)
    //  12. ensureJobForLead insert jobsTable          → []
    queueDbResults(
      [estimateSigningToken],
      [signingClient],
      [signedEstimate],
      [],
      [],
      [],
      [],
      [{ id: 901 }],
      [],
      [
        {
          id: 901,
          firstName: "Jane",
          lastName: "Doe",
          rccNumber: null,
          address: "1 Main St",
          notes: null,
          convertedToClientId: 88,
        },
      ],
      [],
      [],
    );

    const res = await request(app)
      .post(`/signing/${TOKEN}/submit`)
      .send({ signatureData: "data:image/png;base64,AAAA", signerName: "Jane Doe" });

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ success: true });

    // The single tier-3 fallback match moved to rtp AND got a job row.
    const leadUpdate = dbOperations.find(
      (o) => o.method === "update" && o.table === leadsTable,
    );
    expect(leadUpdate?.setArgs?.[0]).toMatchObject({ stage: "rtp" });

    const jobInsert = dbOperations.find(
      (o) => o.method === "insert" && o.table === jobsTable,
    );
    expect(jobInsert).toBeDefined();
    expect(jobInsert?.valuesArgs?.[0]).toMatchObject({
      companyId: 42,
      clientId: 88,
      status: "scheduled",
    });
  });

  it("skips ambiguous fallback matches (>1 'new' lead) without moving a lead", async () => {
    // No rcc lead matches, but the client-id fallback tier finds two "new"
    // leads — ambiguous, so the helper notifies instead of guessing.
    //   1. db.update signingTokens (claim) .returning → [token]
    //   2. db.select clients                          → [client]
    //   3. db.select estimates                        → [estimate]
    //   4. db.update estimates (persist signature)    → []
    //   5. db.insert notifications (estimate_signed)  → []
    //   6. tier-1 rcc select leads                    → []   (no match)
    //   7. tier-2 client-id select leads              → [2]  (ambiguous)
    //   8. db.insert notifications (lead_advance_ambiguous) → []
    queueDbResults(
      [estimateSigningToken],
      [signingClient],
      [signedEstimate],
      [],
      [],
      [],
      [{ id: 901 }, { id: 902 }],
      [],
    );

    const res = await request(app)
      .post(`/signing/${TOKEN}/submit`)
      .send({ signatureData: "data:image/png;base64,AAAA", signerName: "Jane Doe" });

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ success: true });

    // No lead UPDATE should have run for an ambiguous match.
    expect(
      dbOperations.some((o) => o.method === "update" && o.table === leadsTable),
    ).toBe(false);

    // The ambiguity is surfaced as a notification instead.
    const ambiguousNotif = dbOperations.find(
      (o) =>
        o.method === "insert" &&
        o.table === notificationsTable &&
        (o.valuesArgs?.[0] as { type?: string } | undefined)?.type ===
          "lead_advance_ambiguous",
    );
    expect(ambiguousNotif).toBeDefined();
  });

  it("returns 400 when the signature payload is missing", async () => {
    const res = await request(app).post(`/signing/${TOKEN}/submit`).send({});
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/Signature data is required|Invalid request body/);
  });
});
