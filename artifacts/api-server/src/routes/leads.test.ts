import { describe, it, expect, beforeEach, vi } from "vitest";
import express, { type Express, type Request, type Response, type NextFunction } from "express";
import request from "supertest";

vi.mock("@workspace/db", async () => {
  const actual = await vi.importActual<typeof import("@workspace/db")>("@workspace/db");
  const { mockDb } = await import("../test/dbMock");
  return { ...actual, db: mockDb };
});

// The route schedules post-commit Drive side-effects when a lead transitions
// to "scheduled". Stub them so the test never touches the real Google Drive
// client (and so the fire-and-forget promises resolve cleanly).
vi.mock("../lib/googleDrive", () => ({
  getJobFolderId: vi.fn(async () => "folder-id"),
  uploadFileToJobFolder: vi.fn(async () => ({ driveFileId: "drive-id", webViewLink: "" })),
  findFileInFolder: vi.fn(async () => null),
  listFilesInFolderByPattern: vi.fn(async () => []),
  deleteFileFromDrive: vi.fn(async () => undefined),
  downloadFileFromDrive: vi.fn(async () => ({ stream: { getReader: () => ({ read: async () => ({ done: true, value: undefined }) }) } })),
}));

// Stub the atomic invoice-number allocator. The real implementation runs
// raw SQL via `executor.execute(...)` which dbMock doesn't model, so we
// hand the route a fixed number per test and assert that callers receive
// it on the inserted invoice row. Race-safety is already exercised by
// invoiceNumber.race.test.ts.
vi.mock("../lib/invoiceNumber", () => ({
  nextInvoiceNumber: vi.fn(async () => "INV-0042"),
  isInvoiceNumberConflict: vi.fn(() => false),
}));

import leadsRouter from "./leads";
import { nextInvoiceNumber } from "../lib/invoiceNumber";
import { jobsTable, scheduleTable, leadsTable, estimatesTable, invoicesTable, notificationsTable } from "@workspace/db";
import { queueDbResults, resetDbQueue, dbOperations } from "../test/dbMock";

const nextInvoiceNumberMock = vi.mocked(nextInvoiceNumber);

const COMPANY_ID = 42;
const LEAD_ID = 7;
const CLIENT_ID = 5;

function buildApp(): Express {
  const app = express();
  app.use(express.json());
  app.use((req: Request, _res: Response, next: NextFunction) => {
    // Stub the auth context the route reads via `req.user?.companyId`.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (req as any).user = { companyId: COMPANY_ID };
    next();
  });
  app.use(leadsRouter);
  return app;
}

describe("GET /leads preserves lead history", () => {
  beforeEach(() => {
    resetDbQueue();
  });

  it("lists leads without deleting expired New Lead rows", async () => {
    queueDbResults([]);

    const res = await request(buildApp()).get("/leads");

    expect(res.status).toBe(200);
    expect(res.body).toEqual([]);
    expect(
      dbOperations.filter((operation) => operation.method === "delete"),
    ).toEqual([]);
  });
});

// A "new"-stage lead row that is already linked to a client (so the
// transition never has to walk the findExistingClient / new-client branch
// — that path is exercised by other tests). The route reuses
// existing.convertedToClientId directly when it's truthy.
function makeExistingLead() {
  return {
    id: LEAD_ID,
    companyId: COMPANY_ID,
    firstName: "Jane",
    lastName: "Doe",
    company: null,
    email: "jane@example.com",
    phone: "555-1234",
    rccNumber: "RCC-2024-001",
    address: "123 Main St",
    source: null,
    stage: "new",
    notes: "Patio quote",
    projectType: "patio",
    estimatedValue: "$5000",
    projectedStartDate: null,
    convertedToClientId: CLIENT_ID,
    assignedWorkerId: null,
    autoRemoveAt: new Date("2026-06-01T00:00:00.000Z"),
    lastReminderSentAt: null,
    createdAt: new Date("2026-04-01T00:00:00.000Z"),
    updatedAt: new Date("2026-04-01T00:00:00.000Z"),
  };
}

// Mirrors the row the final `tx.update(leadsTable)...returning()` would
// emit after the transition commits.
function makeUpdatedLead() {
  return {
    ...makeExistingLead(),
    stage: "scheduled",
    projectedStartDate: "2026-05-15",
    updatedAt: new Date("2026-05-01T12:00:00.000Z"),
  };
}

describe("PUT /leads/:id (new → scheduled transition — job reuse vs creation)", () => {
  let app: Express;

  beforeEach(() => {
    resetDbQueue();
    app = buildApp();
  });

  it("reuses the most recent open job for the client (UPDATE jobs, no INSERT into jobs)", async () => {
    // Order of DB calls the route actually makes for a new→scheduled
    // transition on a lead that already has a convertedToClientId
    // (see leads.ts ~L536-L791):
    //   1. Pre-tx SELECT lead (supersededByLeadId guard)           → existing lead row
    //   2. tx SELECT lead FOR UPDATE                               → existing lead row
    //   3. tx INSERT scheduleTable (because projectedStartDate set) → []
    //   4. tx SELECT jobs WHERE clientId AND status NOT IN (...)   → one open job
    //   5. tx UPDATE jobs SET status='scheduled', updatedAt[, startDate]
    //   6. tx UPDATE estimates SET status='approved' WHERE clientId
    //   7. tx UPDATE leads ... RETURNING                           → updated lead row
    //   8. tx SELECT competitors (supersedeCompetingLeadsOnInsert) → []
    queueDbResults(
      [makeExistingLead()],
      [makeExistingLead()],
      [],
      [{ id: 100, startDate: null }],
      [],
      [],
      [makeUpdatedLead()],
      [],
    );

    const res = await request(app)
      .put(`/leads/${LEAD_ID}`)
      .send({ stage: "scheduled", projectedStartDate: "2026-05-15" });

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      id: LEAD_ID,
      stage: "scheduled",
      projectedStartDate: "2026-05-15",
    });

    // The whole point of the regression-guard: the open job was UPDATEd in
    // place — no fresh row was inserted into the jobs table.
    const jobsInserts = dbOperations.filter(
      (op) => op.method === "insert" && op.table === jobsTable,
    );
    expect(jobsInserts).toHaveLength(0);

    const jobsUpdates = dbOperations.filter(
      (op) => op.method === "update" && op.table === jobsTable,
    );
    expect(jobsUpdates).toHaveLength(1);

    // Sanity: the schedule entry was still inserted, and the lead and
    // estimate were both updated as part of the same transaction.
    expect(
      dbOperations.some((op) => op.method === "insert" && op.table === scheduleTable),
    ).toBe(true);
    expect(
      dbOperations.some((op) => op.method === "update" && op.table === estimatesTable),
    ).toBe(true);
    expect(
      dbOperations.some((op) => op.method === "update" && op.table === leadsTable),
    ).toBe(true);
  });

  it("inserts a new jobs row when the client has no open job (only completed/cancelled ones)", async () => {
    // Same call ordering as the reuse test, except the open-job SELECT
    // (step 4) returns an empty array (no open job → fall through to
    // INSERT) and step 5 is an INSERT into jobs instead of an UPDATE.
    queueDbResults(
      [makeExistingLead()],
      [makeExistingLead()],
      [],
      [],
      [],
      [],
      [makeUpdatedLead()],
      [],
    );

    const res = await request(app)
      .put(`/leads/${LEAD_ID}`)
      .send({ stage: "scheduled", projectedStartDate: "2026-05-15" });

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      id: LEAD_ID,
      stage: "scheduled",
      projectedStartDate: "2026-05-15",
    });

    // No open job existed, so a fresh jobs row must have been inserted
    // and no UPDATE jobs call should have happened.
    const jobsInserts = dbOperations.filter(
      (op) => op.method === "insert" && op.table === jobsTable,
    );
    expect(jobsInserts).toHaveLength(1);

    const jobsUpdates = dbOperations.filter(
      (op) => op.method === "update" && op.table === jobsTable,
    );
    expect(jobsUpdates).toHaveLength(0);
  });
});

// Builds a row that the supersede pipeline would have written: both
// `supersededByLeadId` and `supersededAt` are populated, pointing at a
// (presumed) winning lead.
function makeSupersededLead(overrides: Record<string, unknown> = {}) {
  return {
    ...makeExistingLead(),
    supersededByLeadId: LEAD_ID + 1,
    supersededAt: new Date("2026-04-15T00:00:00.000Z"),
    ...overrides,
  };
}

describe("POST /leads/:id/restore", () => {
  let app: Express;

  beforeEach(() => {
    resetDbQueue();
    app = buildApp();
  });

  it("clears supersededByLeadId/supersededAt and returns the restored lead", async () => {
    const archived = makeSupersededLead();
    const restored = {
      ...archived,
      supersededByLeadId: null,
      supersededAt: null,
      updatedAt: new Date("2026-05-01T12:00:00.000Z"),
    };
    // Two DB calls inside the route: SELECT existing → UPDATE ... RETURNING.
    queueDbResults([archived], [restored]);

    const res = await request(app).post(`/leads/${LEAD_ID}/restore`).send({});

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      id: LEAD_ID,
      supersededByLeadId: null,
      supersededAt: null,
    });

    const leadsUpdates = dbOperations.filter(
      (op) => op.method === "update" && op.table === leadsTable,
    );
    expect(leadsUpdates).toHaveLength(1);
  });

  it("is idempotent — already-active leads return 200 without an UPDATE", async () => {
    // existing.supersededByLeadId is null → route short-circuits and never
    // issues the UPDATE.
    queueDbResults([makeExistingLead()]);

    const res = await request(app).post(`/leads/${LEAD_ID}/restore`).send({});

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ id: LEAD_ID, supersededByLeadId: null });

    const leadsUpdates = dbOperations.filter(
      (op) => op.method === "update" && op.table === leadsTable,
    );
    expect(leadsUpdates).toHaveLength(0);
  });

  it("returns 404 when the lead does not belong to the caller's company", async () => {
    // SELECT returns nothing → tenant scope rejected.
    queueDbResults([]);

    const res = await request(app).post(`/leads/${LEAD_ID}/restore`).send({});

    expect(res.status).toBe(404);
    const leadsUpdates = dbOperations.filter(
      (op) => op.method === "update" && op.table === leadsTable,
    );
    expect(leadsUpdates).toHaveLength(0);
  });

  it("rejects invalid lead ids with 400", async () => {
    const res = await request(app).post(`/leads/not-a-number/restore`).send({});
    expect(res.status).toBe(400);
    expect(dbOperations).toHaveLength(0);
  });
});

// Regression guard for Task #224: dragging a lead to "Completed" from the
// admin pipeline (PUT /leads/:id with stage='completed') must create a
// draft invoice for the linked client/estimate via the shared helper.
// Mirrors the worker-portal "Mark Complete" coverage so a refactor of
// `createDraftInvoiceForCompletedLead` can't silently drop the invoice
// insert on the admin path either.
const COMPLETE_LEAD_ID = 73;
const COMPLETE_CLIENT_ID = 19;
const COMPLETE_ESTIMATE_ID = 31;

function makeExistingLeadForComplete(overrides: Record<string, unknown> = {}) {
  return {
    id: COMPLETE_LEAD_ID,
    companyId: COMPANY_ID,
    firstName: "Jane",
    lastName: "Doe",
    company: null,
    rccNumber: "RCC-2026-007",
    address: "123 Main St",
    phone: "555-1234",
    email: "jane@example.com",
    source: null,
    projectType: "patio",
    projectedStartDate: "2026-05-15",
    notes: "Backyard patio install",
    stage: "scheduled",
    estimatedValue: "$5000",
    convertedToClientId: COMPLETE_CLIENT_ID,
    assignedWorkerId: null,
    supersededByLeadId: null,
    supersededAt: null,
    autoRemoveAt: null,
    lastReminderSentAt: null,
    createdAt: new Date("2026-04-01T00:00:00.000Z"),
    updatedAt: new Date("2026-04-15T00:00:00.000Z"),
    ...overrides,
  };
}

function makeLinkedEstimate(overrides: Record<string, unknown> = {}) {
  return {
    id: COMPLETE_ESTIMATE_ID,
    companyId: COMPANY_ID,
    clientId: COMPLETE_CLIENT_ID,
    estimateNumber: "EST-0007",
    status: "sent",
    subtotal: "4800",
    taxRate: "0.06",
    taxAmount: "288",
    total: "5088",
    notes: "Final pricing per walkthrough",
    lineItems: [
      { description: "Concrete patio - 12x16", quantity: 1, unitPrice: 4800, total: 4800 },
    ],
    createdAt: new Date("2026-04-02T00:00:00.000Z"),
    updatedAt: new Date("2026-04-10T00:00:00.000Z"),
    ...overrides,
  };
}

function makeCompletedLead() {
  return {
    ...makeExistingLeadForComplete(),
    stage: "completed",
    updatedAt: new Date("2026-05-01T12:00:00.000Z"),
  };
}

describe("PUT /leads/:id (stage='completed' — draft invoice creation)", () => {
  let app: Express;

  beforeEach(() => {
    resetDbQueue();
    nextInvoiceNumberMock.mockClear();
    nextInvoiceNumberMock.mockResolvedValue("INV-0042");
    app = buildApp();
  });

  it("happy path: inserts a draft invoice mirroring the estimate's line items / totals, queues the office notification, and flips the stage", async () => {
    queueDbResults(
      // 1) Outer pre-check: SELECT lead supersededByLeadId/convertedToClientId
      [{ supersededByLeadId: null, convertedToClientId: COMPLETE_CLIENT_ID }],
      // Inside tx (stage='completed', so the scheduled-side block is skipped):
      // 2) helper: SELECT lead FOR UPDATE
      [makeExistingLeadForComplete()],
      // 3) helper: SELECT jobs by RCC # → no linked job
      [],
      // 4) helper: SELECT jobs fallback (latest for client) → no linked job
      [],
      // 5) helper: SELECT estimates for client
      [makeLinkedEstimate()],
      // 6) helper: SELECT invoices (dup check) — none
      [],
      // 7) helper: INSERT invoices RETURNING
      [{ id: 555, invoiceNumber: "INV-0042" }],
      // 8) helper: INSERT notifications (payout_due)
      [],
      // 9) notification label lookup: SELECT lead (firstName/lastName/rccNumber)
      [{ firstName: "Jane", lastName: "Doe", rccNumber: "RCC-2026-007" }],
      // 10) tx.insert(notificationsTable) — lead_ready_for_invoicing
      [],
      // 11) tx.update(leadsTable) ... RETURNING — stage flip
      [makeCompletedLead()],
      // 12) supersedeCompetingLeadsOnInsert: SELECT competing leads → none
      [],
    );

    const res = await request(app)
      .put(`/leads/${COMPLETE_LEAD_ID}`)
      .send({ stage: "completed" });

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ id: COMPLETE_LEAD_ID, stage: "completed" });

    // A draft invoice was inserted with the estimate's line items, totals,
    // and the freshly-allocated invoice number — all under the route's
    // transaction handle.
    expect(nextInvoiceNumberMock).toHaveBeenCalledTimes(1);
    expect(nextInvoiceNumberMock).toHaveBeenCalledWith(COMPANY_ID, expect.anything());

    const invoiceInserts = dbOperations.filter(
      (op) => op.method === "insert" && op.table === invoicesTable,
    );
    expect(invoiceInserts).toHaveLength(1);
    expect(invoiceInserts[0].scope).toBe("tx");
    expect(invoiceInserts[0].valuesArgs?.[0]).toMatchObject({
      invoiceNumber: "INV-0042",
      clientId: COMPLETE_CLIENT_ID,
      companyId: COMPANY_ID,
      estimateId: COMPLETE_ESTIMATE_ID,
      status: "draft",
      subtotal: "4800",
      taxRate: "0.06",
      taxAmount: "288",
      total: "5088",
      amountPaid: "0",
      balance: "5088",
      lineItems: [
        { description: "Concrete patio - 12x16", quantity: 1, unitPrice: 4800, total: 4800 },
      ],
    });

    // And the lead row itself was updated to stage='completed' inside the
    // same transaction.
    const leadUpdates = dbOperations.filter(
      (op) => op.method === "update" && op.table === leadsTable,
    );
    expect(leadUpdates.length).toBeGreaterThanOrEqual(1);
    const stageFlip = leadUpdates.find(
      (op) => op.scope === "tx" && (op.setArgs?.[0] as Record<string, unknown>)?.stage === "completed",
    );
    expect(stageFlip).toBeTruthy();

    // The office "ready for invoicing" notification was queued, scoped to
    // the company and pointed at this lead — same envelope worker-portal
    // emits so the bell feed groups the two completion paths together.
    const notificationInserts = dbOperations.filter(
      (op) => op.method === "insert" && op.table === notificationsTable,
    );
    const readyNotification = notificationInserts.find(
      (op) => (op.valuesArgs?.[0] as Record<string, unknown>)?.type === "lead_ready_for_invoicing",
    );
    expect(readyNotification).toBeTruthy();
    expect(readyNotification!.scope).toBe("tx");
    expect(readyNotification!.valuesArgs?.[0]).toMatchObject({
      companyId: COMPANY_ID,
      type: "lead_ready_for_invoicing",
      relatedType: "lead",
      relatedId: COMPLETE_LEAD_ID,
    });
  });

  it("dup invoice already exists for the client+estimate: skips the INSERT and burns no invoice number, but still notifies the office", async () => {
    queueDbResults(
      // 1) Outer pre-check
      [{ supersededByLeadId: null, convertedToClientId: COMPLETE_CLIENT_ID }],
      // 2) helper: SELECT lead FOR UPDATE
      [makeExistingLeadForComplete()],
      // 3) helper: SELECT jobs by RCC # → no linked job
      [],
      // 4) helper: SELECT jobs fallback (latest for client) → no linked job
      [],
      // 5) helper: SELECT estimates
      [makeLinkedEstimate()],
      // 6) helper: SELECT invoices (dup check) — found one
      [{ id: 999 }],
      // 7) notification label lookup: SELECT lead
      [{ firstName: "Jane", lastName: "Doe", rccNumber: "RCC-2026-007" }],
      // 8) tx.insert(notificationsTable) — lead_ready_for_invoicing
      [],
      // 9) tx.update(leadsTable) ... RETURNING — stage flip
      [makeCompletedLead()],
      // 10) supersedeCompetingLeadsOnInsert: SELECT competing leads → none
      [],
    );

    const res = await request(app)
      .put(`/leads/${COMPLETE_LEAD_ID}`)
      .send({ stage: "completed" });

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ id: COMPLETE_LEAD_ID, stage: "completed" });

    // No second invoice row, no counter burned.
    expect(nextInvoiceNumberMock).not.toHaveBeenCalled();
    const invoiceInserts = dbOperations.filter(
      (op) => op.method === "insert" && op.table === invoicesTable,
    );
    expect(invoiceInserts).toHaveLength(0);

    // Office still gets the notification — it decides what to do with the
    // existing draft.
    const notificationInserts = dbOperations.filter(
      (op) => op.method === "insert" && op.table === notificationsTable,
    );
    expect(notificationInserts).toHaveLength(1);
    expect(notificationInserts[0].valuesArgs?.[0]).toMatchObject({
      companyId: COMPANY_ID,
      type: "lead_ready_for_invoicing",
      relatedType: "lead",
      relatedId: COMPLETE_LEAD_ID,
    });
  });
});

describe("POST /leads/:id/convert (draft invoice creation)", () => {
  let app: Express;

  beforeEach(() => {
    resetDbQueue();
    nextInvoiceNumberMock.mockClear();
    nextInvoiceNumberMock.mockResolvedValue("INV-0042");
    app = buildApp();
  });

  it("happy path: inserts a draft invoice mirroring the estimate's line items / totals and queues the office notification", async () => {
    queueDbResults(
      // 1) tx.select(leadsTable) — load lead (already linked to a client)
      [makeExistingLeadForComplete()],
      // 2) helper: SELECT lead FOR UPDATE
      [makeExistingLeadForComplete()],
      // 3) helper: SELECT jobs by RCC # → no linked job
      [],
      // 4) helper: SELECT jobs fallback (latest for client) → no linked job
      [],
      // 5) helper: SELECT estimates
      [makeLinkedEstimate()],
      // 6) helper: SELECT invoices (dup check) — none
      [],
      // 7) helper: INSERT invoices RETURNING
      [{ id: 555, invoiceNumber: "INV-0042" }],
      // 8) helper: INSERT notifications (payout_due)
      [],
      // 9) tx.insert(notificationsTable) — lead_ready_for_invoicing
      [],
      // 10) tx.update(estimatesTable) — approve estimates for this client
      [],
      // 11) tx.select(jobsTable) — no auto-created lead job to clean up
      [],
      // 12) tx.delete(leadsTable)
      [],
    );

    const res = await request(app)
      .post(`/leads/${COMPLETE_LEAD_ID}/convert`)
      .send({ createEstimate: false, createInvoice: false });

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      clientId: COMPLETE_CLIENT_ID,
      invoiceId: 555,
    });

    expect(nextInvoiceNumberMock).toHaveBeenCalledTimes(1);
    expect(nextInvoiceNumberMock).toHaveBeenCalledWith(COMPANY_ID, expect.anything());

    const invoiceInserts = dbOperations.filter(
      (op) => op.method === "insert" && op.table === invoicesTable,
    );
    expect(invoiceInserts).toHaveLength(1);
    expect(invoiceInserts[0].scope).toBe("tx");
    expect(invoiceInserts[0].valuesArgs?.[0]).toMatchObject({
      invoiceNumber: "INV-0042",
      clientId: COMPLETE_CLIENT_ID,
      companyId: COMPANY_ID,
      estimateId: COMPLETE_ESTIMATE_ID,
      status: "draft",
      subtotal: "4800",
      taxRate: "0.06",
      taxAmount: "288",
      total: "5088",
      amountPaid: "0",
      balance: "5088",
      lineItems: [
        { description: "Concrete patio - 12x16", quantity: 1, unitPrice: 4800, total: 4800 },
      ],
    });

    // The office "ready for invoicing" notification was queued in the
    // same transaction — parity with the worker-portal and admin-PUT
    // completion paths.
    const notificationInserts = dbOperations.filter(
      (op) => op.method === "insert" && op.table === notificationsTable,
    );
    const readyNotification = notificationInserts.find(
      (op) => (op.valuesArgs?.[0] as Record<string, unknown>)?.type === "lead_ready_for_invoicing",
    );
    expect(readyNotification).toBeTruthy();
    expect(readyNotification!.scope).toBe("tx");
    expect(readyNotification!.valuesArgs?.[0]).toMatchObject({
      companyId: COMPANY_ID,
      type: "lead_ready_for_invoicing",
      relatedType: "lead",
      relatedId: COMPLETE_LEAD_ID,
    });
  });

  it("dup invoice short-circuit: skips the INSERT and burns no invoice number, but still notifies the office", async () => {
    queueDbResults(
      // 1) tx.select(leadsTable) — load lead
      [makeExistingLeadForComplete()],
      // 2) helper: SELECT lead FOR UPDATE
      [makeExistingLeadForComplete()],
      // 3) helper: SELECT jobs by RCC # → no linked job
      [],
      // 4) helper: SELECT jobs fallback (latest for client) → no linked job
      [],
      // 5) helper: SELECT estimates
      [makeLinkedEstimate()],
      // 6) helper: SELECT invoices (dup check) — found one
      [{ id: 999 }],
      // 7) tx.insert(notificationsTable) — lead_ready_for_invoicing
      [],
      // 8) tx.update(estimatesTable)
      [],
      // 9) tx.select(jobsTable) — no auto-created lead job
      [],
      // 10) tx.delete(leadsTable)
      [],
    );

    const res = await request(app)
      .post(`/leads/${COMPLETE_LEAD_ID}/convert`)
      .send({ createEstimate: false, createInvoice: false });

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      clientId: COMPLETE_CLIENT_ID,
      invoiceId: 999,
    });

    expect(nextInvoiceNumberMock).not.toHaveBeenCalled();
    const invoiceInserts = dbOperations.filter(
      (op) => op.method === "insert" && op.table === invoicesTable,
    );
    expect(invoiceInserts).toHaveLength(0);

    const notificationInserts = dbOperations.filter(
      (op) => op.method === "insert" && op.table === notificationsTable,
    );
    expect(notificationInserts).toHaveLength(1);
    expect(notificationInserts[0].valuesArgs?.[0]).toMatchObject({
      companyId: COMPANY_ID,
      type: "lead_ready_for_invoicing",
      relatedType: "lead",
      relatedId: COMPLETE_LEAD_ID,
    });
  });
});

// ---------------------------------------------------------------------------
// PUT /leads/:id/assign — per-worker assignment notifications. When the crew
// list changes, every newly-added worker gets a "you were assigned" row and
// every removed worker gets a "you were removed" row. See task #262.
// ---------------------------------------------------------------------------
import { leadAssignmentsTable, workersTable } from "@workspace/db";

// The company's sub payout percent is looked up with an extra DB read; stub it
// so the queued fake DB results in this file stay in order.
vi.mock("../lib/payout", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/payout")>()),
  getCompanySubPayoutPercent: async () => 61,
}));


describe("PUT /leads/:id/assign (per-worker assignment notifications)", () => {
  const ASSIGN_LEAD_ID = 77;
  const PRIMARY_ID = 100;
  const SECOND_ID = 200;
  let app: Express;

  function makeScheduledLeadRow(overrides: Record<string, unknown> = {}) {
    return {
      id: ASSIGN_LEAD_ID,
      companyId: COMPANY_ID,
      firstName: "Jane",
      lastName: "Doe",
      rccNumber: "RCC-2026-007",
      stage: "scheduled",
      assignedWorkerId: null,
      ...overrides,
    };
  }

  beforeEach(() => {
    resetDbQueue();
    app = buildApp();
  });

  it("rejects assignment to an archived scheduled lead", async () => {
    queueDbResults([{
      id: ASSIGN_LEAD_ID,
      stage: "scheduled",
      archivedAt: new Date("2026-08-01T00:00:00.000Z"),
    }]);

    const res = await request(app)
      .put(`/leads/${ASSIGN_LEAD_ID}/assign`)
      .send({ workerIds: [PRIMARY_ID], primaryWorkerId: PRIMARY_ID });

    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: "Archived leads cannot be assigned to an employee" });
    expect(dbOperations).toHaveLength(1);
  });

  it("inserts one notification per newly-added crew member when assigning two workers to an unassigned lead", async () => {
    queueDbResults(
      // 1) existing lead check (scheduled stage)
      [{ id: ASSIGN_LEAD_ID, stage: "scheduled" }],
      // 2) worker validation (both active in this company)
      [{ id: PRIMARY_ID }, { id: SECOND_ID }],
      // 3) tx: before-snapshot of existing assignments — empty
      [],
      // 4) setLeadAssignments: select existing — empty
      [],
      // 5) setLeadAssignments: insert new lead_assignments rows
      [],
      // 6) setLeadAssignments: update leads (mirror primary)
      [],
      // 7) tx: select lead row for label
      [makeScheduledLeadRow()],
      // 8) tx: insert notifications (the assertion target)
      [],
      // 9) getLeadAssignmentsMap select after tx
      [],
    );

    const res = await request(app)
      .put(`/leads/${ASSIGN_LEAD_ID}/assign`)
      .send({ workerIds: [PRIMARY_ID, SECOND_ID], primaryWorkerId: PRIMARY_ID });

    expect(res.status).toBe(200);

    const notificationInserts = dbOperations.filter(
      (op) => op.method === "insert" && op.table === notificationsTable,
    );
    expect(notificationInserts).toHaveLength(1);
    expect(notificationInserts[0].scope).toBe("tx");
    const rows = notificationInserts[0].valuesArgs?.[0] as Array<Record<string, unknown>>;
    expect(rows).toHaveLength(2);
    expect(rows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          companyId: COMPANY_ID,
          workerId: PRIMARY_ID,
          type: "lead_assigned",
          relatedType: "lead",
          relatedId: ASSIGN_LEAD_ID,
        }),
        expect.objectContaining({
          companyId: COMPANY_ID,
          workerId: SECOND_ID,
          type: "lead_assigned",
          relatedType: "lead",
          relatedId: ASSIGN_LEAD_ID,
        }),
      ]),
    );
    for (const row of rows) {
      expect(String(row["message"])).toContain("#RCC-2026-007");
    }
  });

  it("inserts an 'unassigned' notification when a worker is dropped from the crew", async () => {
    queueDbResults(
      // 1) existing lead check
      [{ id: ASSIGN_LEAD_ID, stage: "scheduled" }],
      // 2) worker validation — only PRIMARY remains active
      [{ id: PRIMARY_ID }],
      // 3) before-snapshot: PRIMARY + SECOND were on the crew
      [{ workerId: PRIMARY_ID }, { workerId: SECOND_ID }],
      // 4) setLeadAssignments: select existing
      [{ workerId: PRIMARY_ID, isPrimary: true }, { workerId: SECOND_ID, isPrimary: false }],
      // 5) setLeadAssignments: delete removed assignments
      [],
      // 6) setLeadAssignments: re-affirm primary (existingIds has primaryWorkerId)
      [],
      // 7) setLeadAssignments: update leads (mirror primary)
      [],
      // 8) tx: select lead row for label
      [makeScheduledLeadRow()],
      // 9) tx: insert notifications
      [],
      // 10) getLeadAssignmentsMap
      [],
    );

    const res = await request(app)
      .put(`/leads/${ASSIGN_LEAD_ID}/assign`)
      .send({ workerIds: [PRIMARY_ID], primaryWorkerId: PRIMARY_ID });

    expect(res.status).toBe(200);
    const notificationInserts = dbOperations.filter(
      (op) => op.method === "insert" && op.table === notificationsTable,
    );
    expect(notificationInserts).toHaveLength(1);
    const rows = notificationInserts[0].valuesArgs?.[0] as Array<Record<string, unknown>>;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      companyId: COMPANY_ID,
      workerId: SECOND_ID,
      type: "lead_unassigned",
      relatedType: "lead",
      relatedId: ASSIGN_LEAD_ID,
    });
  });

  it("does not insert any notification rows when the crew list is unchanged", async () => {
    queueDbResults(
      // 1) existing lead check
      [{ id: ASSIGN_LEAD_ID, stage: "scheduled" }],
      // 2) worker validation
      [{ id: PRIMARY_ID }],
      // 3) before-snapshot: same single worker already assigned
      [{ workerId: PRIMARY_ID }],
      // 4) setLeadAssignments: select existing
      [{ workerId: PRIMARY_ID, isPrimary: true }],
      // 5) setLeadAssignments: re-affirm primary (existingIds has primaryWorkerId)
      [],
      // 6) setLeadAssignments: update leads (mirror primary)
      [],
      // 7) tx: select lead row
      [makeScheduledLeadRow()],
      // 8) getLeadAssignmentsMap
      [],
    );

    const res = await request(app)
      .put(`/leads/${ASSIGN_LEAD_ID}/assign`)
      .send({ workerIds: [PRIMARY_ID], primaryWorkerId: PRIMARY_ID });

    expect(res.status).toBe(200);
    expect(
      dbOperations.some((op) => op.method === "insert" && op.table === notificationsTable),
    ).toBe(false);
  });
});

// Keep the table-import statement reachable so an unused-import lint doesn't
// flag the helper tables referenced by the assign test above.
void leadAssignmentsTable;
void workersTable;
