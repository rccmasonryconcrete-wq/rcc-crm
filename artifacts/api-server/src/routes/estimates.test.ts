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

// No email may fire at signing time (the thank-you + deposit email is sent
// later from the RTP checklist), so this mock both isolates the db queue and
// lets tests assert nothing was sent.
vi.mock("../lib/outlookClient", () => ({
  sendOutlookEmail: vi.fn(async () => undefined),
}));

import estimatesRouter from "./estimates";
import { leadsTable, scheduleTable, jobsTable, notificationsTable } from "@workspace/db";
import { queueDbResults, resetDbQueue, dbOperations } from "../test/dbMock";

function buildApp(): Express {
  const app = express();
  app.use(express.json());
  app.use((req: Request, _res: Response, next: NextFunction) => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (req as any).user = { companyId: 42 };
    next();
  });
  app.use(estimatesRouter);
  return app;
}

describe("PATCH /estimates/:id/photos/:driveFileId (estimate photo caption — concurrency)", () => {
  let app: Express;

  beforeEach(() => {
    resetDbQueue();
    app = buildApp();
  });

  function estimateRow(updatedAt: Date) {
    return {
      id: 5,
      companyId: 42,
      estimateNumber: "4380",
      title: "Patio quote",
      notes: JSON.stringify({
        _quoteData: true,
        photos: [{ driveFileId: "drive-photo-1" }],
      }),
      updatedAt,
    };
  }

  it("happy path: 200 when expectedUpdatedAt matches and returns the new updatedAt", async () => {
    const expected = new Date("2026-04-26T12:00:00.000Z");
    const newUpdatedAt = new Date("2026-04-26T12:01:00.000Z");

    queueDbResults(
      // 1) SELECT estimate at the expected version → row exists
      [estimateRow(expected)],
      // 2) UPDATE estimates RETURNING updatedAt → success
      [{ updatedAt: newUpdatedAt }],
    );

    const res = await request(app)
      .patch("/estimates/5/photos/drive-photo-1")
      .send({
        caption: "Front yard",
        expectedUpdatedAt: expected.toISOString(),
      });

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      updatedAt: newUpdatedAt.toISOString(),
    });
    expect(Array.isArray(res.body.photos)).toBe(true);
  });

  it("returns 409 with the stale_write envelope when expectedUpdatedAt is out-of-date", async () => {
    const stale = new Date("2026-04-26T11:00:00.000Z");
    const latest = new Date("2026-04-26T13:00:00.000Z");

    queueDbResults(
      // 1) SELECT estimate at the expected version → no row
      [],
      // 2) SELECT estimate (buildStaleRowConflict) → latest updatedAt
      [{ updatedAt: latest }],
    );

    const res = await request(app)
      .patch("/estimates/5/photos/drive-photo-1")
      .send({
        caption: "Front yard",
        expectedUpdatedAt: stale.toISOString(),
      });

    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({
      code: "stale_write",
      current: { updatedAt: latest.toISOString() },
    });
    expect(typeof res.body.error).toBe("string");
    expect(res.body.error).toMatch(/modified by someone else/);
  });

  it("returns 400 when expectedUpdatedAt is missing entirely", async () => {
    const res = await request(app)
      .patch("/estimates/5/photos/drive-photo-1")
      .send({ caption: "Front yard" });

    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({
      error: expect.stringMatching(/expectedUpdatedAt is required/),
    });
  });

  it("returns 400 when expectedUpdatedAt is a malformed timestamp string", async () => {
    const res = await request(app)
      .patch("/estimates/5/photos/drive-photo-1")
      .send({
        caption: "Front yard",
        expectedUpdatedAt: "not-a-date",
      });

    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({
      error: expect.stringMatching(/Invalid expectedUpdatedAt/),
    });
  });
});

describe("PUT /estimates/:id (in-app signature pad — lead advance)", () => {
  let app: Express;

  beforeEach(() => {
    resetDbQueue();
    app = buildApp();
  });

  const expected = new Date("2026-04-26T12:00:00.000Z");

  // The estimate row the UPDATE ... RETURNING resolves to. The rcc number +
  // clientId let advanceSignedLead's tier-1 (rcc) match fire.
  const updatedEstimate = {
    id: 5,
    companyId: 42,
    estimateNumber: "RCC 7001",
    clientId: 88,
    title: "Patio quote",
    status: "published",
    notes: JSON.stringify({ _quoteData: true, clientSignature: "data:image/png;base64,AAAA" }),
    subtotal: "0",
    taxRate: "0",
    taxAmount: "0",
    total: "0",
    lineItems: [],
    createdAt: new Date("2026-04-01T00:00:00.000Z"),
    updatedAt: new Date("2026-04-26T12:01:00.000Z"),
  };

  // Body the frontend sends back when the customer signs in-app: notes now
  // carries a clientSignature.
  function putBody(notes: Record<string, unknown>) {
    return {
      clientId: 88,
      title: "Patio quote",
      notes: JSON.stringify(notes),
      expectedUpdatedAt: expected.toISOString(),
    };
  }

  function leadUpdate() {
    return dbOperations.find((o) => o.method === "update" && o.table === leadsTable);
  }

  it("advances the linked 'new' lead when a client signature is newly added", async () => {
    // DB sequence:
    //   1. db.select current notes              → [row without clientSignature]
    //   2. db.update estimates .returning       → [updatedEstimate]
    //   3. db.delete site_visit (non-draft)     → []
    //   4. db.select client contact info        → [{email, phone}]
    //   5. advanceSignedLead tier-1 rcc select  → [lead]
    //   6. db.update leads (move to rtp)        → []
    queueDbResults(
      [{ notes: JSON.stringify({ _quoteData: true }) }],
      [updatedEstimate],
      [],
      [], // pricing-sync precise-rcc lead select → no match (no reprice)
      [{ email: "jane@example.com", phone: "555-0001" }],
      [{ id: 901 }],
      [],
    );

    const res = await request(app)
      .put("/estimates/5")
      .send(putBody({ _quoteData: true, clientSignature: "data:image/png;base64,AAAA" }));

    expect(res.status).toBe(200);
    // Signing in-app moves the linked lead into the RTP pipeline stage.
    expect(leadUpdate()?.setArgs?.[0]).toMatchObject({ stage: "rtp" });
    // No customer email at signing time — the thank-you + deposit request
    // is sent later when the deposit link is entered on the RTP checklist.
    const { sendOutlookEmail } = await import("../lib/outlookClient");
    expect(vi.mocked(sendOutlookEmail)).not.toHaveBeenCalled();
  }, 30_000);

  it("creates the job folder for the advanced lead end-to-end", async () => {
    // Full in-app-signature save path through advanceSignedLead →
    // ensureJobForLead, proving the route inserts a job row (not just the
    // lead-stage flip):
    //   1. db.select current notes              → [row without clientSignature]
    //   2. db.update estimates .returning       → [updatedEstimate]
    //   3. db.delete site_visit (non-draft)     → []
    //   4. db.select client contact info        → [{email, phone}]
    //   5. advanceSignedLead tier-1 rcc select  → [lead]
    //   6. db.update leads (move to rtp)        → []
    //   7. ensureJobForLead select lead         → [lead w/ clientId]
    //   8. ensureJobForLead select existing job → []  (none)
    //   9. ensureJobForLead insert jobsTable    → []
    queueDbResults(
      [{ notes: JSON.stringify({ _quoteData: true }) }],
      [updatedEstimate],
      [],
      [], // pricing-sync precise-rcc lead select → no match (no reprice)
      [{ email: "jane@example.com", phone: "555-0001" }],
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
      .put("/estimates/5")
      .send(putBody({ _quoteData: true, clientSignature: "data:image/png;base64,AAAA" }));

    expect(res.status).toBe(200);
    // The lead moved to rtp AND a job row was inserted so the RTP checklist
    // has a folder to hang off of.
    expect(leadUpdate()?.setArgs?.[0]).toMatchObject({ stage: "rtp" });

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

  it("creates the job folder for a tier-2 client-id fallback match end-to-end", async () => {
    // No rcc lead matches, but the client-id fallback tier finds exactly one
    // "new" lead. The single fallback match must still flow through
    // advanceSignedLead → ensureJobForLead and insert a job row, so an in-app
    // signed quote is never stranded folder-less on the RTP page:
    //   1. db.select current notes              → [row without clientSignature]
    //   2. db.update estimates .returning       → [updatedEstimate]
    //   3. db.delete site_visit (non-draft)     → []
    //   4. db.select client contact info        → [{email, phone}]
    //   5. advanceSignedLead tier-1 rcc select  → []  (no rcc match)
    //   6. tier-2 client-id select leads        → [lead]  (one match)
    //   7. db.update leads (move to rtp)        → []
    //   8. ensureJobForLead select lead         → [lead w/ clientId]
    //   9. ensureJobForLead select existing job → []  (none)
    //  10. ensureJobForLead insert jobsTable    → []
    queueDbResults(
      [{ notes: JSON.stringify({ _quoteData: true }) }],
      [updatedEstimate],
      [],
      [], // pricing-sync precise-rcc lead select → no match (no reprice)
      [{ email: "jane@example.com", phone: "555-0001" }],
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
      .put("/estimates/5")
      .send(putBody({ _quoteData: true, clientSignature: "data:image/png;base64,AAAA" }));

    expect(res.status).toBe(200);
    // The single tier-2 fallback match moved to rtp AND got a job row.
    expect(leadUpdate()?.setArgs?.[0]).toMatchObject({ stage: "rtp" });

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

  it("creates the job folder for a tier-3 email/phone fallback match end-to-end", async () => {
    // No rcc match and no client-id match, but the email/phone contact tier
    // finds exactly one "new" lead. This single fallback match must also flow
    // through ensureJobForLead and insert a job row:
    //   1. db.select current notes              → [row without clientSignature]
    //   2. db.update estimates .returning       → [updatedEstimate]
    //   3. db.delete site_visit (non-draft)     → []
    //   4. db.select client contact info        → [{email, phone}]
    //   5. advanceSignedLead tier-1 rcc select  → []  (no rcc match)
    //   6. tier-2 client-id select leads        → []  (no client match)
    //   7. tier-3 email/phone select leads      → [lead]  (one match)
    //   8. db.update leads (move to rtp)        → []
    //   9. ensureJobForLead select lead         → [lead w/ clientId]
    //  10. ensureJobForLead select existing job → []  (none)
    //  11. ensureJobForLead insert jobsTable    → []
    queueDbResults(
      [{ notes: JSON.stringify({ _quoteData: true }) }],
      [updatedEstimate],
      [],
      [], // pricing-sync precise-rcc lead select → no match (no reprice)
      [{ email: "jane@example.com", phone: "555-0001" }],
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
      .put("/estimates/5")
      .send(putBody({ _quoteData: true, clientSignature: "data:image/png;base64,AAAA" }));

    expect(res.status).toBe(200);
    // The single tier-3 fallback match moved to rtp AND got a job row.
    expect(leadUpdate()?.setArgs?.[0]).toMatchObject({ stage: "rtp" });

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
    // A newly added client signature fires advanceSignedLead, but no rcc lead
    // matches and the client-id fallback tier finds TWO "new" leads for this
    // client — ambiguous. The in-app path must refuse to guess: no leads
    // UPDATE runs and a lead_advance_ambiguous notification is inserted
    // instead (mirrors the public signing flow's ambiguous guard).
    //   1. db.select current notes              → [row without clientSignature]
    //   2. db.update estimates .returning       → [updatedEstimate]
    //   3. db.delete site_visit (non-draft)     → []
    //   4. db.select client contact info        → [{email, phone}]
    //   5. advanceSignedLead tier-1 rcc select  → []   (no rcc match)
    //   6. tier-2 client-id select leads        → [2]  (ambiguous)
    //   7. db.insert notifications (lead_advance_ambiguous) → []
    queueDbResults(
      [{ notes: JSON.stringify({ _quoteData: true }) }],
      [updatedEstimate],
      [],
      [], // pricing-sync precise-rcc lead select → no match (no reprice)
      [{ email: "jane@example.com", phone: "555-0001" }],
      [],
      [{ id: 901 }, { id: 902 }],
      [],
    );

    const res = await request(app)
      .put("/estimates/5")
      .send(putBody({ _quoteData: true, clientSignature: "data:image/png;base64,AAAA" }));

    expect(res.status).toBe(200);

    // No lead UPDATE should have run for an ambiguous match — the wrong lead
    // is never silently advanced.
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

  it("does not advance when the client signature was already present (no-op)", async () => {
    // Current notes already carry a clientSignature, so hadClientSig is true
    // and clientSignatureNewlyAdded stays false — no advance lookups run.
    //   1. db.select current notes        → [row WITH clientSignature]
    //   2. db.update estimates .returning → [updatedEstimate]
    //   3. db.delete site_visit (non-draft) → []
    queueDbResults(
      [{ notes: JSON.stringify({ _quoteData: true, clientSignature: "data:image/png;base64,OLD" }) }],
      [updatedEstimate],
      [],
    );

    const res = await request(app)
      .put("/estimates/5")
      .send(putBody({ _quoteData: true, clientSignature: "data:image/png;base64,AAAA" }));

    expect(res.status).toBe(200);
    expect(leadUpdate()).toBeUndefined();
  });

  it("does not advance when the client signature is cleared", async () => {
    // Existing signature present, incoming notes drop it → had true, has
    // false → not newly added.
    //   1. db.select current notes        → [row WITH clientSignature]
    //   2. db.update estimates .returning → [updatedEstimate]
    //   3. db.delete site_visit (non-draft) → []
    queueDbResults(
      [{ notes: JSON.stringify({ _quoteData: true, clientSignature: "data:image/png;base64,OLD" }) }],
      [updatedEstimate],
      [],
    );

    const res = await request(app)
      .put("/estimates/5")
      .send(putBody({ _quoteData: true }));

    expect(res.status).toBe(200);
    expect(leadUpdate()).toBeUndefined();
  });

  it("does not advance when only a contractor signature is added", async () => {
    // Incoming notes carry a contractor signature but no client signature, so
    // hasClientSig is false and the lead is left untouched.
    //   1. db.select current notes        → [row without clientSignature]
    //   2. db.update estimates .returning → [updatedEstimate]
    //   3. db.delete site_visit (non-draft) → []
    queueDbResults(
      [{ notes: JSON.stringify({ _quoteData: true }) }],
      [updatedEstimate],
      [],
    );

    const res = await request(app)
      .put("/estimates/5")
      .send(putBody({ _quoteData: true, contractorSignature: "data:image/png;base64,CCCC" }));

    expect(res.status).toBe(200);
    expect(leadUpdate()).toBeUndefined();
  });
});

describe("DELETE /estimates/:id (cascades the linked site-visit calendar entry)", () => {
  let app: Express;

  beforeEach(() => {
    resetDbQueue();
    app = buildApp();
  });

  function siteVisitDelete() {
    return dbOperations.find((o) => o.method === "delete" && o.table === scheduleTable);
  }

  it("removes the linked site_visit schedule row when a draft is deleted", async () => {
    // DB sequence:
    //   1. db.update invoices (detach estimateId) → []
    //   2. db.delete site_visit schedule row      → []
    //   3. db.delete estimate                      → []
    queueDbResults([], [], []);

    const res = await request(app).delete("/estimates/5");

    expect(res.status).toBe(204);
    const del = siteVisitDelete();
    expect(del).toBeDefined();
    // Filtered by company + estimate + the site_visit type so unrelated
    // calendar rows are never touched.
    expect(del?.whereArgs?.length).toBeGreaterThan(0);
  });
});

describe("PUT /estimates/:id (converting out of draft drops the site-visit entry)", () => {
  let app: Express;

  beforeEach(() => {
    resetDbQueue();
    app = buildApp();
  });

  const expected = new Date("2026-05-01T12:00:00.000Z");

  function siteVisitDelete() {
    return dbOperations.find((o) => o.method === "delete" && o.table === scheduleTable);
  }

  function putBody(status: string) {
    return {
      clientId: 88,
      title: "Patio quote",
      status,
      notes: "",
      expectedUpdatedAt: expected.toISOString(),
    };
  }

  function updatedEstimate(status: string) {
    return {
      id: 5,
      companyId: 42,
      estimateNumber: "RCC 7001",
      clientId: 88,
      title: "Patio quote",
      status,
      notes: "",
      subtotal: "0",
      taxRate: "0",
      taxAmount: "0",
      total: "0",
      lineItems: [],
      createdAt: new Date("2026-04-01T00:00:00.000Z"),
      updatedAt: new Date("2026-05-01T12:01:00.000Z"),
    };
  }

  it("removes the site_visit entry when the estimate is no longer a draft", async () => {
    // DB sequence:
    //   1. db.update estimates .returning   → [published estimate]
    //   2. db.delete site_visit (non-draft) → []
    queueDbResults([updatedEstimate("published")], []);

    const res = await request(app).put("/estimates/5").send(putBody("published"));

    expect(res.status).toBe(200);
    expect(siteVisitDelete()).toBeDefined();
  });

  it("keeps the site_visit entry while the estimate stays a draft", async () => {
    // DB sequence:
    //   1. db.update estimates .returning → [draft estimate]
    queueDbResults([updatedEstimate("draft")]);

    const res = await request(app).put("/estimates/5").send(putBody("draft"));

    expect(res.status).toBe(200);
    expect(siteVisitDelete()).toBeUndefined();
  });
});
