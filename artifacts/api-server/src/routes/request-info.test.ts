import { describe, it, expect, beforeEach, vi } from "vitest";
import express, { type Express, type Request, type Response, type NextFunction } from "express";
import request from "supertest";

vi.mock("@workspace/db", async () => {
  const actual = await vi.importActual<typeof import("@workspace/db")>("@workspace/db");
  const { mockDb } = await import("../test/dbMock");
  return { ...actual, db: mockDb };
});

vi.mock("../lib/googleDrive", () => ({
  uploadFileToJobFolder: vi.fn(async () => ({ driveFileId: "drive-id", webViewLink: "" })),
  deleteFileFromDrive: vi.fn(async () => undefined),
}));

vi.mock("../lib/tenantGuard", () => ({
  validateClientOwnership: vi.fn(async () => true),
  validateJobOwnership: vi.fn(async () => true),
}));

import { requestInfoPrivateRouter } from "./request-info";
import estimatesRouter from "./estimates";
import { leadsTable, estimatesTable } from "@workspace/db";
import { queueDbResults, resetDbQueue, dbOperations } from "../test/dbMock";

const COMPANY_ID = 42;
const ESTIMATE_ID = 5;
const CLIENT_ID = 11;
const RCC_NUMBER = "RCC-2026-0042";

// Marker that the frontend stashes on the estimate's `notes` JSON when the
// quote was created from a public customer Request Info submission. The
// publish branching in /pages/edit-quote.tsx and the lead-creation logic in
// POST /estimates/:id/publish both key off this flag, so these tests pin
// the exact contract the frontend depends on for that branch.
function customerRequestNotes() {
  return JSON.stringify({
    _customerRequest: true,
    _quoteData: true,
    projectType: "Patio",
    description: "Replace cracked back patio",
    submittedFirstName: "Casey",
    submittedLastName: "Customer",
    submittedEmail: "casey@example.com",
    submittedPhone: "555-9999",
    submittedAddress: "200 Elm St",
  });
}

function customerRequestDraft(updatedAt = new Date("2026-05-01T12:00:00.000Z")) {
  return {
    id: ESTIMATE_ID,
    companyId: COMPANY_ID,
    estimateNumber: RCC_NUMBER,
    clientId: CLIENT_ID,
    title: "Customer Request Quote",
    status: "draft",
    total: "12500.00",
    notes: customerRequestNotes(),
    updatedAt,
  };
}

function clientRow() {
  return {
    id: CLIENT_ID,
    companyId: COMPANY_ID,
    firstName: "Casey",
    lastName: "Customer",
    email: "casey@example.com",
    phone: "555-9999",
    address: "200 Elm St",
  };
}

function buildApp(): Express {
  const app = express();
  app.use(express.json());
  app.use((req: Request, _res: Response, next: NextFunction) => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (req as any).user = { companyId: COMPANY_ID };
    next();
  });
  app.use(requestInfoPrivateRouter);
  app.use(estimatesRouter);
  return app;
}

describe("customer-request draft publish — regression coverage for #279", () => {
  let app: Express;

  beforeEach(() => {
    resetDbQueue();
    app = buildApp();
  });

  // The frontend explicitly avoids the generic PUT path for customer-request
  // drafts (see edit-quote.tsx: `useCustomerRequestPublishPath`) precisely
  // because PUT does NOT create a lead row. If anyone ever "fixes" PUT to
  // also create a lead, the frontend's branching becomes redundant /
  // ambiguous and the original bug becomes a double-write instead. This
  // test pins the broken-by-design contract that PUT is lead-blind, so a
  // future change forces a deliberate review of the publish flow.
  it("PUT /estimates/:id with status:published does NOT insert a lead row, even for a customer-request draft", async () => {
    const draft = customerRequestDraft();

    queueDbResults(
      // 1) merge-notes SELECT (route reads current notes to preserve photos)
      [{ notes: draft.notes }],
      // 2) UPDATE estimates ... RETURNING — returns the updated row
      [{ ...draft, status: "published", updatedAt: new Date("2026-05-01T12:05:00.000Z") }],
    );

    const res = await request(app)
      .put(`/estimates/${ESTIMATE_ID}`)
      .send({
        clientId: CLIENT_ID,
        title: "Customer Request Quote",
        status: "published",
        taxRate: 0,
        notes: draft.notes,
        lineItems: [],
        expectedUpdatedAt: draft.updatedAt.toISOString(),
      });

    expect(res.status).toBe(200);

    const leadInserts = dbOperations.filter(
      (op) => op.method === "insert" && op.table === leadsTable,
    );
    expect(
      leadInserts,
      "PUT /estimates/:id must never insert into leadsTable — the frontend relies on this to route customer-request publishes through POST /publish instead",
    ).toHaveLength(0);
  });

  // The dedicated publish endpoint is what the frontend calls for
  // customer-request drafts. It must create the `leads` row that surfaces
  // in the admin /estimates "New Leads" section, otherwise the draft
  // silently vanishes (the original #279 bug).
  it("POST /estimates/:id/publish on a customer-request draft creates a leads row with source='Customer Request', stage='new', rccNumber=estimate.estimateNumber and flips the estimate to 'pending'", async () => {
    const draft = customerRequestDraft();

    queueDbResults(
      // 1) SELECT estimate (with notes)
      [draft],
      // 2) SELECT client
      [clientRow()],
      // 3) SELECT existing lead by rccNumber — none yet
      [],
      // 4) INSERT lead RETURNING
      [{ id: 777 }],
      // 5) UPDATE estimate -> status:'pending'
      [],
    );

    const res = await request(app)
      .post(`/estimates/${ESTIMATE_ID}/publish`)
      .send({});

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ success: true, leadId: 777 });

    const leadInserts = dbOperations.filter(
      (op) => op.method === "insert" && op.table === leadsTable,
    );
    expect(leadInserts).toHaveLength(1);
    const inserted = (leadInserts[0].valuesArgs?.[0] ?? {}) as Record<string, unknown>;
    expect(inserted).toMatchObject({
      source: "Customer Request",
      stage: "new",
      rccNumber: RCC_NUMBER,
      convertedToClientId: CLIENT_ID,
      companyId: COMPANY_ID,
      // Submitter values from the notes blob beat the (possibly deduped)
      // client row.
      firstName: "Casey",
      lastName: "Customer",
      email: "casey@example.com",
      phone: "555-9999",
      address: "200 Elm St",
    });

    const estimateUpdates = dbOperations.filter(
      (op) => op.method === "update" && op.table === estimatesTable,
    );
    expect(estimateUpdates).toHaveLength(1);
    const setArg = (estimateUpdates[0].setArgs?.[0] ?? {}) as Record<string, unknown>;
    expect(setArg).toMatchObject({ status: "pending" });
  });
});

describe("GET /customer-request-drafts — site-visit fields", () => {
  let app: Express;

  beforeEach(() => {
    resetDbQueue();
    app = buildApp();
  });

  // The dashboard's SiteVisitButton re-opens with draft.siteVisitTime /
  // draft.siteVisitCrew after a save-triggered refetch. If the drafts
  // endpoint omits them, the picker looks like the time "disappeared".
  it("returns saved siteVisitDate, siteVisitTime and siteVisitCrew on each draft", async () => {
    queueDbResults([
      {
        ...customerRequestDraft(),
        createdAt: new Date("2026-05-01T12:00:00.000Z"),
        siteVisitDate: "2026-07-20",
        siteVisitTime: "09:30",
        siteVisitCrew: "Crew A",
        clientName: "Casey Customer",
      },
    ]);

    const res = await request(app).get("/customer-request-drafts");

    expect(res.status).toBe(200);
    expect(res.body).toHaveLength(1);
    expect(res.body[0]).toMatchObject({
      id: ESTIMATE_ID,
      siteVisitDate: "2026-07-20",
      siteVisitTime: "09:30",
      siteVisitCrew: "Crew A",
    });
  });

  it("returns null site-visit fields when none are set", async () => {
    queueDbResults([
      {
        ...customerRequestDraft(),
        createdAt: new Date("2026-05-01T12:00:00.000Z"),
        siteVisitDate: null,
        siteVisitTime: null,
        siteVisitCrew: null,
        clientName: "Casey Customer",
      },
    ]);

    const res = await request(app).get("/customer-request-drafts");

    expect(res.status).toBe(200);
    expect(res.body[0]).toMatchObject({
      siteVisitDate: null,
      siteVisitTime: null,
      siteVisitCrew: null,
    });
  });
});

describe('PUT /estimates/:id/reached-out — "reached out" reminder flag', () => {
  let app: Express;

  beforeEach(() => {
    resetDbQueue();
    app = buildApp();
  });

  it("sets the flag while preserving every other notes flag (merge-safe)", async () => {
    queueDbResults(
      // 1) SELECT estimate notes and scheduled site visit
      [{ notes: customerRequestNotes(), siteVisitDate: "2026-05-15" }],
      // 2) UPDATE estimates
      [],
    );

    const res = await request(app)
      .put(`/estimates/${ESTIMATE_ID}/reached-out`)
      .send({ reachedOut: true });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ reachedOut: true });

    const update = dbOperations.find((op) => op.method === "update" && op.table === estimatesTable);
    expect(update).toBeTruthy();
    const set = update!.setArgs?.[0] as { notes: string };
    const written = JSON.parse(set.notes);
    // The new flag is present…
    expect(written._reachedOut).toBe(true);
    // …and every pre-existing flag/field survived the merge.
    expect(written).toMatchObject(JSON.parse(customerRequestNotes()));
  });

  it("clears the flag without touching other notes fields", async () => {
    const existing = JSON.parse(customerRequestNotes());
    existing._reachedOut = true;
    queueDbResults([{ notes: JSON.stringify(existing), siteVisitDate: null }], []);

    const res = await request(app)
      .put(`/estimates/${ESTIMATE_ID}/reached-out`)
      .send({ reachedOut: false });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ reachedOut: false });

    const update = dbOperations.find((op) => op.method === "update" && op.table === estimatesTable);
    const written = JSON.parse((update!.setArgs?.[0] as { notes: string }).notes);
    expect(written._reachedOut).toBeUndefined();
    expect(written).toMatchObject(JSON.parse(customerRequestNotes()));
  });

  it("does not insert leads/notifications or change status (visual-only flag)", async () => {
    queueDbResults([{ notes: customerRequestNotes(), siteVisitDate: "2026-05-15" }], []);

    const res = await request(app)
      .put(`/estimates/${ESTIMATE_ID}/reached-out`)
      .send({ reachedOut: true });

    expect(res.status).toBe(200);
    // No INSERTs of any kind, and the single UPDATE never touches status.
    expect(dbOperations.filter((op) => op.method === "insert")).toHaveLength(0);
    const updates = dbOperations.filter((op) => op.method === "update");
    expect(updates).toHaveLength(1);
    const set = updates[0].setArgs?.[0] as Record<string, unknown>;
    expect(Object.keys(set).sort()).toEqual(["notes", "updatedAt"]);
  });

  it("returns 404 when the estimate does not exist for this company", async () => {
    queueDbResults([]);

    const res = await request(app)
      .put(`/estimates/999/reached-out`)
      .send({ reachedOut: true });

    expect(res.status).toBe(404);
  });

  it.each([null, "", "   "])(
    "returns 409 and does not update when marking reached out without a site-visit date (%j)",
    async (siteVisitDate) => {
      queueDbResults([{ notes: customerRequestNotes(), siteVisitDate }]);

      const res = await request(app)
        .put(`/estimates/${ESTIMATE_ID}/reached-out`)
        .send({ reachedOut: true });

      expect(res.status).toBe(409);
      expect(res.body).toMatchObject({ code: "site_visit_required" });
      expect(dbOperations.filter((op) => op.method === "update")).toHaveLength(0);
    },
  );

  it("returns 400 on a missing/invalid body", async () => {
    const res = await request(app)
      .put(`/estimates/${ESTIMATE_ID}/reached-out`)
      .send({});

    expect(res.status).toBe(400);
  });
});

describe("GET /customer-request-drafts — reachedOut flag round-trip", () => {
  let app: Express;

  beforeEach(() => {
    resetDbQueue();
    app = buildApp();
  });

  it("exposes reachedOut: true when the notes flag is set", async () => {
    const notes = JSON.parse(customerRequestNotes());
    notes._reachedOut = true;
    queueDbResults([
      {
        ...customerRequestDraft(),
        notes: JSON.stringify(notes),
        createdAt: new Date("2026-05-01T12:00:00.000Z"),
        siteVisitDate: null,
        siteVisitTime: null,
        siteVisitCrew: null,
        clientName: "Casey Customer",
      },
    ]);

    const res = await request(app).get("/customer-request-drafts");

    expect(res.status).toBe(200);
    expect(res.body[0]).toMatchObject({ id: ESTIMATE_ID, reachedOut: true });
  });

  it("defaults reachedOut to false when the flag is absent", async () => {
    queueDbResults([
      {
        ...customerRequestDraft(),
        createdAt: new Date("2026-05-01T12:00:00.000Z"),
        siteVisitDate: null,
        siteVisitTime: null,
        siteVisitCrew: null,
        clientName: "Casey Customer",
      },
    ]);

    const res = await request(app).get("/customer-request-drafts");

    expect(res.status).toBe(200);
    expect(res.body[0]).toMatchObject({ reachedOut: false });
  });
});
