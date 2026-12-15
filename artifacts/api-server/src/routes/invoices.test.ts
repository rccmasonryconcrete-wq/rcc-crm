import { describe, it, expect, beforeEach, vi } from "vitest";
import express, { type Express, type Request, type Response, type NextFunction } from "express";
import request from "supertest";

vi.mock("@workspace/db", async () => {
  const actual = await vi.importActual<typeof import("@workspace/db")>("@workspace/db");
  const { mockDb } = await import("../test/dbMock");
  return { ...actual, db: mockDb };
});

// Avoid pulling in the real Google Drive client. The PUT /invoices/:id
// handler we exercise here doesn't touch Drive itself, but the route
// file imports these symbols transitively for its send / upload variants.
vi.mock("../lib/googleDrive", () => ({
  getJobFolderId: vi.fn(async () => "folder-id"),
  uploadFileToJobFolder: vi.fn(async () => ({ driveFileId: "drive-id", webViewLink: "" })),
  findFileInFolder: vi.fn(async () => null),
  deleteFileFromDrive: vi.fn(async () => undefined),
}));

// The paid-invoice Google-review email must never actually hit Resend in
// tests. The route only calls `sendGoogleReviewEmail`; we assert on the mock.
vi.mock("../lib/googleReviewEmail", () => ({
  GOOGLE_REVIEW_LINK: "https://g.page/r/CcayVgk_T3OKEBM/review",
  sendGoogleReviewEmail: vi.fn(async () => true),
}));

import invoicesRouter from "./invoices";
import { queueDbResults, resetDbQueue, dbOperations, mockDb, executeCalls } from "../test/dbMock";
import { jobsTable, leadsTable, invoicesTable } from "@workspace/db";
import { sendGoogleReviewEmail } from "../lib/googleReviewEmail";

const sendReviewMock = vi.mocked(sendGoogleReviewEmail);

function buildApp(): Express {
  const app = express();
  app.use(express.json());
  app.use((req: Request, _res: Response, next: NextFunction) => {
    // Stub the auth context the route reads via `req.user?.companyId`.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (req as any).user = { companyId: 42 };
    next();
  });
  app.use(invoicesRouter);
  return app;
}

// Minimal body that satisfies the wire schema (UpdateInvoiceBodyWire =
// CreateInvoiceBody + expectedUpdatedAt). `clientId` and `title` are
// the only non-defaulted required fields. `lineItems` defaults to []
// and the numeric fields default to 0.
function makeUpdateBody(overrides: Record<string, unknown> = {}) {
  return {
    clientId: 5,
    title: "Driveway pour — final invoice",
    ...overrides,
  };
}

describe("PUT /invoices/:id (invoice update — concurrency)", () => {
  let app: Express;

  beforeEach(() => {
    resetDbQueue();
    app = buildApp();
  });

  it("happy path: 200 when expectedUpdatedAt matches and returns the updated invoice with the new updatedAt", async () => {
    const expected = new Date("2026-04-26T14:00:00.000Z");
    const newUpdatedAt = new Date("2026-04-26T14:05:00.000Z");

    queueDbResults(
      // 1) validateClientOwnership: SELECT clients → row exists
      [{ id: 5 }],
      // 2) bumpRowUpdatedAtIfFresh: UPDATE invoices RETURNING updatedAt → success
      [{ updatedAt: newUpdatedAt }],
      // 3) UPDATE invoices (payload write, gated on the just-bumped updatedAt)
      //    RETURNING the new row
      [
        {
          id: 9,
          companyId: 42,
          clientId: 5,
          jobId: null,
          estimateId: null,
          invoiceNumber: "INV-2026-0009",
          title: "Driveway pour — final invoice",
          status: "draft",
          notes: null,
          lineItems: [{ description: "Concrete", quantity: 1, unitPrice: 100, total: 100 }],
          paymentMilestones: [],
          attachments: [],
          taxRate: "0",
          amountPaid: "0",
          subtotal: "100",
          taxAmount: "0",
          total: "100",
          balance: "100",
          createdAt: new Date("2026-04-20T10:00:00.000Z"),
          updatedAt: newUpdatedAt,
        },
      ],
    );

    const res = await request(app)
      .put("/invoices/9")
      .send(makeUpdateBody({
        lineItems: [{ description: "Concrete", quantity: 1, unitPrice: 100, total: 100 }],
        taxRate: 0,
        amountPaid: 0,
        expectedUpdatedAt: expected.toISOString(),
      }));

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      id: 9,
      invoiceNumber: "INV-2026-0009",
      title: "Driveway pour — final invoice",
      total: 100,
      balance: 100,
      updatedAt: newUpdatedAt.toISOString(),
    });
  });

  it("returns 400 when expectedUpdatedAt is missing entirely", async () => {
    // No DB results queued — validateBody must reject before any DB work.
    const res = await request(app)
      .put("/invoices/9")
      .send(makeUpdateBody({ lineItems: [] }));

    expect(res.status).toBe(400);
    expect(typeof res.body.error).toBe("string");
    expect(res.body.error).toMatch(/expectedUpdatedAt is required/);
  });

  it("returns 400 when expectedUpdatedAt is a malformed timestamp string", async () => {
    // No DB results queued — validateBody must reject before any DB work.
    const res = await request(app)
      .put("/invoices/9")
      .send(makeUpdateBody({
        lineItems: [],
        expectedUpdatedAt: "not-a-date",
      }));

    expect(res.status).toBe(400);
    expect(typeof res.body.error).toBe("string");
    expect(res.body.error).toMatch(/Invalid expectedUpdatedAt/);
  });

  it("returns 409 with the stale_write envelope when expectedUpdatedAt is out-of-date", async () => {
    const stale = new Date("2026-04-26T13:00:00.000Z");
    const latest = new Date("2026-04-26T15:00:00.000Z");

    queueDbResults(
      // 1) validateClientOwnership: SELECT clients → row exists
      [{ id: 5 }],
      // 2) bumpRowUpdatedAtIfFresh: UPDATE invoices RETURNING → empty (someone
      //    else moved the row past the expected version)
      [],
      // 3) buildStaleRowConflict SELECT invoices → latest updatedAt
      [{ updatedAt: latest }],
    );

    const res = await request(app)
      .put("/invoices/9")
      .send(makeUpdateBody({
        lineItems: [],
        expectedUpdatedAt: stale.toISOString(),
      }));

    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({
      code: "stale_write",
      current: { updatedAt: latest.toISOString() },
    });
    expect(typeof res.body.error).toBe("string");
    expect(res.body.error).toMatch(/modified by someone else/);
  });

  it("returns 404 when the invoice id is unknown (no row at the expected version and no row at all)", async () => {
    const expected = new Date("2026-04-26T14:00:00.000Z");

    queueDbResults(
      // 1) validateClientOwnership: SELECT clients → row exists (the client
      //    is fine, only the invoice id is unknown)
      [{ id: 5 }],
      // 2) bumpRowUpdatedAtIfFresh: UPDATE invoices RETURNING → empty
      [],
      // 3) buildStaleRowConflict SELECT invoices → no row at all (unknown id
      //    or wrong tenant) → returns null → route should fall through to 404
      [],
    );

    const res = await request(app)
      .put("/invoices/9999")
      .send(makeUpdateBody({
        lineItems: [],
        expectedUpdatedAt: expected.toISOString(),
      }));

    expect(res.status).toBe(404);
    expect(res.body).toMatchObject({
      error: expect.stringMatching(/Invoice not found/),
    });
  });
});

// Archive rule: an invoice's linked job + scheduled lead are archived only
// when BOTH the client has paid (status = "paid") AND the contractor payout
// is done (contractorPaidOut = true). Whichever flips second triggers the
// archive; undoing either un-archives.
describe("archive-after-both-payments rule", () => {
  let app: Express;

  beforeEach(() => {
    resetDbQueue();
    app = buildApp();
  });

  // Minimal invoice row as returned by the UPDATE ... RETURNING in both
  // PATCH endpoints. jobId + clientId drive the archive side effects.
  function invoiceRow(overrides: Record<string, unknown> = {}) {
    return {
      id: 9,
      companyId: 42,
      clientId: 5,
      jobId: 7,
      estimateId: null,
      invoiceNumber: "INV-2026-0009",
      title: "Driveway pour",
      status: "draft",
      contractorPaidOut: false,
      lineItems: [],
      paymentMilestones: [],
      attachments: [],
      subtotal: "100",
      taxAmount: "0",
      total: "100",
      amountPaid: "0",
      balance: "100",
      notes: null,
      dueDate: null,
      paidDate: null,
      createdAt: new Date("2026-07-01T00:00:00Z"),
      updatedAt: new Date("2026-07-01T00:00:00Z"),
      ...overrides,
    };
  }

  // Pull the archivedAt each endpoint wrote to jobs and leads.
  function archivedAtWrites() {
    const jobUpdate = dbOperations.find((op) => op.method === "update" && op.table === jobsTable);
    const leadUpdate = dbOperations.find((op) => op.method === "update" && op.table === leadsTable);
    return {
      job: (jobUpdate?.setArgs?.[0] as { archivedAt?: unknown } | undefined)?.archivedAt,
      lead: (leadUpdate?.setArgs?.[0] as { archivedAt?: unknown } | undefined)?.archivedAt,
    };
  }

  it("marking paid while the contractor payout is pending does NOT archive", async () => {
    queueDbResults(
      // 1) UPDATE invoices ... RETURNING → paid, payout still pending
      [invoiceRow({ status: "paid", contractorPaidOut: false })],
      // 2) UPDATE jobs (setArchivedForInvoice) 3) UPDATE leads
      [], [],
    );

    const res = await request(app).patch("/invoices/9/status").send({ status: "paid" });

    expect(res.status).toBe(200);
    const writes = archivedAtWrites();
    expect(writes.job).toBeNull();
    expect(writes.lead).toBeNull();
  });

  it("toggling the contractor payout ON for an already-paid invoice archives", async () => {
    queueDbResults(
      [invoiceRow({ status: "paid", contractorPaidOut: true })],
      [], [],
    );

    const res = await request(app).patch("/invoices/9/contractor-paid").send({ contractorPaidOut: true });

    expect(res.status).toBe(200);
    const writes = archivedAtWrites();
    expect(writes.job).toBeInstanceOf(Date);
    expect(writes.lead).toBeInstanceOf(Date);
  });

  it("payout first (no archive), then marking paid archives", async () => {
    // Step 1: contractor paid but invoice still draft → no archive.
    queueDbResults(
      [invoiceRow({ status: "draft", contractorPaidOut: true })],
      [], [],
    );
    let res = await request(app).patch("/invoices/9/contractor-paid").send({ contractorPaidOut: true });
    expect(res.status).toBe(200);
    let writes = archivedAtWrites();
    expect(writes.job).toBeNull();
    expect(writes.lead).toBeNull();

    // Step 2: now the client pays → both conditions met → archive.
    resetDbQueue();
    queueDbResults(
      [invoiceRow({ status: "paid", contractorPaidOut: true })],
      [], [],
    );
    res = await request(app).patch("/invoices/9/status").send({ status: "paid" });
    expect(res.status).toBe(200);
    writes = archivedAtWrites();
    expect(writes.job).toBeInstanceOf(Date);
    expect(writes.lead).toBeInstanceOf(Date);
  });

  it("reverting the paid status un-archives even though the payout stays on", async () => {
    queueDbResults(
      [invoiceRow({ status: "draft", contractorPaidOut: true })],
      [], [],
    );

    const res = await request(app).patch("/invoices/9/status").send({ status: "draft" });

    expect(res.status).toBe(200);
    const writes = archivedAtWrites();
    expect(writes.job).toBeNull();
    expect(writes.lead).toBeNull();
  });

  it("toggling the contractor payout OFF on a paid invoice un-archives", async () => {
    queueDbResults(
      [invoiceRow({ status: "paid", contractorPaidOut: false })],
      [], [],
    );

    const res = await request(app).patch("/invoices/9/contractor-paid").send({ contractorPaidOut: false });

    expect(res.status).toBe(200);
    const writes = archivedAtWrites();
    expect(writes.job).toBeNull();
    expect(writes.lead).toBeNull();
  });
});

// One-time Google review request on the first "paid" transition.
//
// ORDER-SENSITIVE: `invoices.ts` caches a positive startup-migration check in
// module state (`reviewEmailMigrationRan`), so the "migration not recorded
// yet" test MUST run before any test that lets the gate pass. The mock's
// default `db.execute` resolves to `[]` (rowCount undefined → gate closed);
// later tests open the gate by stubbing `mockDb.execute`, after which the
// positive result stays cached for the rest of the file — which is exactly
// the production behavior.
describe("paid-invoice Google review email (dedup + gating)", () => {
  let app: Express;

  beforeEach(() => {
    resetDbQueue();
    sendReviewMock.mockClear();
    sendReviewMock.mockResolvedValue(true);
    app = buildApp();
  });

  // Row returned by the PATCH /invoices/:id/status UPDATE ... RETURNING.
  function paidInvoiceRow(overrides: Record<string, unknown> = {}) {
    return {
      id: 9,
      companyId: 42,
      clientId: 5,
      jobId: 7,
      estimateId: null,
      invoiceNumber: "INV-2026-0009",
      title: "Driveway pour",
      status: "paid",
      contractorPaidOut: false,
      reviewEmailSentAt: null,
      lineItems: [],
      paymentMilestones: [],
      attachments: [],
      subtotal: "100",
      taxAmount: "0",
      total: "100",
      amountPaid: "100",
      balance: "0",
      notes: null,
      dueDate: null,
      paidDate: null,
      createdAt: new Date("2026-07-01T00:00:00Z"),
      updatedAt: new Date("2026-07-01T00:00:00Z"),
      ...overrides,
    };
  }

  // All UPDATE ops against the invoices table. Op #0 is always the status
  // update itself; any further ones are the claim / rollback writes from
  // maybeSendReviewRequestEmail.
  function invoiceUpdates() {
    return dbOperations.filter((op) => op.method === "update" && op.table === invoicesTable);
  }

  it("does NOT send before the review_email_sent_at backfill migration flag exists", async () => {
    // Default mock `db.execute` resolves [] → startup_migrations row absent.
    queueDbResults(
      [paidInvoiceRow()], // status UPDATE ... RETURNING
      [], [],             // setArchivedForInvoice: jobs + leads updates
    );

    const res = await request(app).patch("/invoices/9/status").send({ status: "paid" });

    expect(res.status).toBe(200);
    // The gate was actually consulted…
    expect(executeCalls.length).toBeGreaterThan(0);
    // …and blocked: no email, no claim write.
    expect(sendReviewMock).not.toHaveBeenCalled();
    expect(invoiceUpdates()).toHaveLength(1);
  });

  it("first paid transition sends the email and stamps reviewEmailSentAt", async () => {
    // Open the gate: the backfill migration is now recorded. This caches
    // positive for the rest of the file (matches production behavior).
    vi.spyOn(mockDb, "execute").mockResolvedValue({ rowCount: 1, rows: [{ "?column?": 1 }] } as never);

    queueDbResults(
      [paidInvoiceRow()],                              // status UPDATE
      [], [],                                          // archive: jobs + leads
      [{ email: "ana@example.com", firstName: "Ana" }],// client lookup
      [{ name: "RCC Masonry", googleReviewLink: "https://g.page/r/test/review" }], // company lookup
      [{ id: 9 }],                                     // claim UPDATE (stamp) succeeded
      [{ name: "RCC Masonry", phone: "(555) 111-2222" }], // getCompanyIdentity (branding phone)
    );

    const res = await request(app).patch("/invoices/9/status").send({ status: "paid" });

    expect(res.status).toBe(200);
    expect(sendReviewMock).toHaveBeenCalledTimes(1);
    expect(sendReviewMock).toHaveBeenCalledWith({
      to: "ana@example.com",
      firstName: "Ana",
      companyName: "RCC Masonry",
      reviewLink: "https://g.page/r/test/review",
      companyPhone: "(555) 111-2222",
    });

    const updates = invoiceUpdates();
    expect(updates).toHaveLength(2);
    const claim = updates[1]?.setArgs?.[0] as { reviewEmailSentAt?: unknown };
    expect(claim.reviewEmailSentAt).toBeInstanceOf(Date);
  });

  it("a second paid toggle does NOT re-send (reviewEmailSentAt already stamped)", async () => {
    queueDbResults(
      [paidInvoiceRow({ reviewEmailSentAt: new Date("2026-07-02T00:00:00Z") })],
      [], [],
    );

    const res = await request(app).patch("/invoices/9/status").send({ status: "paid" });

    expect(res.status).toBe(200);
    expect(sendReviewMock).not.toHaveBeenCalled();
    // Only the status update itself touched invoices — no claim attempt.
    expect(invoiceUpdates()).toHaveLength(1);
  });

  it("a lost claim race (another request already stamped) does NOT send", async () => {
    queueDbResults(
      [paidInvoiceRow()],
      [], [],
      [{ email: "ana@example.com", firstName: "Ana" }],
      [{ name: "RCC Masonry", googleReviewLink: "https://g.page/r/test/review" }], // company lookup
      [], // claim UPDATE matched zero rows — someone else got there first
    );

    const res = await request(app).patch("/invoices/9/status").send({ status: "paid" });

    expect(res.status).toBe(200);
    expect(sendReviewMock).not.toHaveBeenCalled();
  });

  it("send failure clears the stamp so a later retry can send, without breaking the response", async () => {
    sendReviewMock.mockRejectedValueOnce(new Error("resend is down"));
    queueDbResults(
      [paidInvoiceRow()],
      [], [],
      [{ email: "ana@example.com", firstName: "Ana" }],
      [{ name: "RCC Masonry", googleReviewLink: "https://g.page/r/test/review" }], // company lookup
      [{ id: 9 }], // claim succeeded
      [{ name: "RCC Masonry", phone: "(555) 111-2222" }], // getCompanyIdentity (branding phone)
      [],          // rollback UPDATE (reviewEmailSentAt → null)
    );

    const res = await request(app).patch("/invoices/9/status").send({ status: "paid" });

    // Best-effort: the mail failure never breaks the status update.
    expect(res.status).toBe(200);
    expect(sendReviewMock).toHaveBeenCalledTimes(1);

    const updates = invoiceUpdates();
    expect(updates).toHaveLength(3);
    const claim = updates[1]?.setArgs?.[0] as { reviewEmailSentAt?: unknown };
    expect(claim.reviewEmailSentAt).toBeInstanceOf(Date);
    const rollback = updates[2]?.setArgs?.[0] as { reviewEmailSentAt?: unknown };
    expect(rollback.reviewEmailSentAt).toBeNull();
  });

  it("does NOT send when the client has no email on file", async () => {
    queueDbResults(
      [paidInvoiceRow()],
      [], [],
      [{ email: "   ", firstName: "Ana" }], // whitespace-only email
    );

    const res = await request(app).patch("/invoices/9/status").send({ status: "paid" });

    expect(res.status).toBe(200);
    expect(sendReviewMock).not.toHaveBeenCalled();
    expect(invoiceUpdates()).toHaveLength(1); // no claim write
  });

  it("does NOT send when the invoice leaves the paid status", async () => {
    queueDbResults(
      [paidInvoiceRow({ status: "draft" })],
      [], [],
    );

    const res = await request(app).patch("/invoices/9/status").send({ status: "draft" });

    expect(res.status).toBe(200);
    expect(sendReviewMock).not.toHaveBeenCalled();
  });

  // The full-edit path must trigger the same one-time hook: a user opening
  // the invoice form and switching status to "paid" goes through
  // PUT /invoices/:id, not the status PATCH. Runs after the gate-opening
  // test above, so the cached-positive migration check lets the send through
  // (same ORDER-SENSITIVE caveat as the rest of this describe block).
  it("PUT /invoices/:id flipping status to paid sends the email and stamps exactly once", async () => {
    const expected = new Date("2026-07-01T00:00:00.000Z");
    const newUpdatedAt = new Date("2026-07-03T09:00:00.000Z");

    // Self-contained gate: stub the migration check open here rather than
    // relying on an earlier test having primed the module cache, so this
    // test also passes when run in isolation.
    vi.spyOn(mockDb, "execute").mockResolvedValue({ rowCount: 1, rows: [{ "?column?": 1 }] } as never);

    queueDbResults(
      // 1) validateClientOwnership: SELECT clients → row exists
      [{ id: 5 }],
      // 2) bumpRowUpdatedAtIfFresh: UPDATE invoices RETURNING updatedAt
      [{ updatedAt: newUpdatedAt }],
      // 3) payload UPDATE ... RETURNING → the edited row, now paid, unstamped
      [paidInvoiceRow({ status: "paid", reviewEmailSentAt: null, updatedAt: newUpdatedAt })],
      // maybeSendReviewRequestEmail:
      [{ email: "ana@example.com", firstName: "Ana" }],                              // client lookup
      [{ name: "RCC Masonry", googleReviewLink: "https://g.page/r/test/review" }],   // company lookup
      [{ id: 9 }],                                                                    // claim UPDATE (stamp) succeeded
      [{ name: "RCC Masonry", phone: "" }],                                           // getCompanyIdentity — empty phone → legacy RCC fallback
    );

    const res = await request(app)
      .put("/invoices/9")
      .send(makeUpdateBody({
        status: "paid",
        lineItems: [],
        expectedUpdatedAt: expected.toISOString(),
      }));

    expect(res.status).toBe(200);
    expect(sendReviewMock).toHaveBeenCalledTimes(1);
    expect(sendReviewMock).toHaveBeenCalledWith({
      to: "ana@example.com",
      firstName: "Ana",
      companyName: "RCC Masonry",
      reviewLink: "https://g.page/r/test/review",
      // Legacy RCC row has no phone stored — the branding identity helper
      // falls back to the historical RCC office number.
      companyPhone: "(224) 441-5284 (Office: 7am\u20133pm)",
    });

    // Invoice UPDATEs: bump, payload write, claim (stamp) — exactly one claim.
    const updates = invoiceUpdates();
    expect(updates).toHaveLength(3);
    const claim = updates[2]?.setArgs?.[0] as { reviewEmailSentAt?: unknown };
    expect(claim.reviewEmailSentAt).toBeInstanceOf(Date);
  });
});
