import { describe, it, expect, beforeEach, vi } from "vitest";
import express, { type Express, type Request, type Response, type NextFunction } from "express";
import request from "supertest";

vi.mock("@workspace/db", async () => {
  const actual = await vi.importActual<typeof import("@workspace/db")>("@workspace/db");
  const { mockDb } = await import("../test/dbMock");
  return { ...actual, db: mockDb };
});

const { getSessionIdMock, getSessionMock, findExistingClientMock, acquireClientDedupLockMock } = vi.hoisted(() => ({
  getSessionIdMock: vi.fn(),
  getSessionMock: vi.fn(),
  findExistingClientMock: vi.fn(),
  acquireClientDedupLockMock: vi.fn(),
}));

vi.mock("../lib/auth", async () => {
  const actual = await vi.importActual<Record<string, unknown>>("../lib/auth");
  return {
    ...actual,
    getSessionId: getSessionIdMock,
    getSession: getSessionMock,
    updateSession: vi.fn(async () => undefined),
  };
});

vi.mock("../lib/dedup", async () => {
  const actual = await vi.importActual<Record<string, unknown>>("../lib/dedup");
  return {
    ...actual,
    findExistingClient: findExistingClientMock,
    acquireClientDedupLock: acquireClientDedupLockMock,
  };
});

import adminBackfillRouter from "./admin-backfill";
import { leadsTable, estimatesTable } from "@workspace/db";
import { queueDbResults, queueDbError, resetDbQueue, executeCalls, dbOperations } from "../test/dbMock";

function buildApp(): Express {
  const app = express();
  app.use(express.json());
  app.use((req: Request, _res: Response, next: NextFunction) => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (req as any).user = { companyId: 42 };
    next();
  });
  app.use(adminBackfillRouter);
  return app;
}

const SCHEDULED_PATH = "/admin/backfill-orphan-scheduled-leads";
const CUST_REQ_PATH = "/admin/backfill-orphan-customer-request-leads";
const UNLINKED_PATH = "/admin/backfill-unlinked-new-leads";
const SIGNED_PATH = "/admin/backfill-inapp-signed-stuck-leads";
const FIND_BLANK_PATH = "/admin/find-blank-quotes";
const DELETE_BLANK_PATH = "/admin/delete-blank-quotes";
const MISSING_LEAD_PATH = "/admin/missing-new-lead-recovery";

const adminSession = {
  pinVerified: true,
  verifiedPortal: "admin" as const,
  companyId: 42,
  userId: 1,
};

function resetAllMocks() {
  resetDbQueue();
  getSessionIdMock.mockReset().mockReturnValue("test-sid");
  getSessionMock.mockReset().mockResolvedValue(adminSession);
  findExistingClientMock.mockReset().mockResolvedValue(null);
  acquireClientDedupLockMock.mockReset().mockResolvedValue(undefined);
}

const orphanScheduledLead = {
  id: 10,
  rccNumber: "RCC-1",
  firstName: "Jane",
  lastName: "Doe",
  phone: "555-1212",
  email: "jane@example.com",
  company: null,
  address: "1 Main",
  notes: null,
  stage: "scheduled",
  projectType: "concrete",
  projectedStartDate: "2026-06-01",
  estimatedValue: "$1000",
  convertedToClientId: null,
  companyId: 42,
};

describe("admin backfill — admin gating", () => {
  let app: Express;
  beforeEach(() => {
    resetAllMocks();
    app = buildApp();
  });

  for (const path of [SCHEDULED_PATH, CUST_REQ_PATH, UNLINKED_PATH, SIGNED_PATH, FIND_BLANK_PATH, DELETE_BLANK_PATH, MISSING_LEAD_PATH]) {
    it(`POST ${path} returns 401 when no session cookie is present`, async () => {
      getSessionIdMock.mockReturnValueOnce(null);
      const res = await request(app).post(path);
      expect(res.status).toBe(401);
      expect(res.body).toMatchObject({ error: "Unauthorized" });
    });

    it(`POST ${path} returns 403 when the caller is not an admin portal session`, async () => {
      getSessionMock.mockResolvedValueOnce({
        pinVerified: true,
        verifiedPortal: "worker",
        companyId: 42,
        userId: 1,
      });
      const res = await request(app).post(path);
      expect(res.status).toBe(403);
      expect(res.body).toMatchObject({ error: "Admin access required" });
    });

    it(`POST ${path} returns 403 when the session has not been PIN-verified`, async () => {
      getSessionMock.mockResolvedValueOnce({
        pinVerified: false,
        verifiedPortal: "admin",
        companyId: 42,
        userId: 1,
      });
      const res = await request(app).post(path);
      expect(res.status).toBe(403);
    });
  }
});

describe("missing New Lead recovery", () => {
  let app: Express;
  beforeEach(() => {
    resetAllMocks();
    app = buildApp();
  });

  const estimate = {
    estimateId: 701,
    estimateNumber: "RCC-701",
    clientId: 81,
    title: "Patio",
    total: "4500.00",
    status: "published",
    createdAt: new Date("2026-05-01T00:00:00Z"),
    firstName: "Maya",
    lastName: "Stone",
    email: "maya@example.com",
    phone: "(617) 555-0101",
  };

  it("previews a safe missing lead without writing", async () => {
    queueDbResults([estimate], [], []);
    const res = await request(app).get(MISSING_LEAD_PATH);
    expect(res.status).toBe(200);
    expect(res.body.summary).toEqual({ scanned: 1, safe: 1, ambiguous: 0 });
    expect(res.body.candidates[0]).toMatchObject({
      estimateId: 701,
      safe: true,
      matchingLeadIds: [],
    });
    expect(dbOperations.some((operation) => operation.method === "insert")).toBe(false);
  });

  it("marks contact matches and tombstones unsafe", async () => {
    queueDbResults(
      [estimate],
      [{ id: 9, rccNumber: null, email: "MAYA@example.com ", phone: null }],
      [{ id: 4 }],
    );
    const res = await request(app).get(MISSING_LEAD_PATH);
    expect(res.status).toBe(200);
    expect(res.body.candidates[0]).toMatchObject({
      safe: false,
      matchingLeadIds: [9],
    });
    expect(res.body.candidates[0].reason).toMatch(/intentionally deleted/);
  });

  it("rechecks approved candidates, creates once, and audits the recovery", async () => {
    queueDbResults(
      [estimate], [], [], // fresh classification inside transaction
      [{ id: 5001 }], // lead insert
      [], // audit insert
    );
    const res = await request(app)
      .post(MISSING_LEAD_PATH)
      .send({ estimateIds: [701] });
    expect(res.status).toBe(200);
    expect(res.body.summary).toMatchObject({ requested: 1, created: 1, skipped: 0, auditRowsWritten: 1 });
    expect(res.body.outcomes[0]).toMatchObject({ estimateId: 701, leadId: 5001, created: true });
    const leadInsert = dbOperations.find((operation) => operation.method === "insert" && operation.table === leadsTable);
    expect(leadInsert?.valuesArgs?.[0]).toMatchObject({
      rccNumber: "RCC-701",
      convertedToClientId: 81,
      stage: "new",
      idempotencyKey: "missing-lead-recovery:701",
    });
  });

  it("is idempotent when the RCC lead already exists at apply time", async () => {
    queueDbResults(
      [estimate],
      [{ id: 5001, rccNumber: "RCC-701", email: "maya@example.com", phone: "(617) 555-0101" }],
    );
    const res = await request(app)
      .post(MISSING_LEAD_PATH)
      .send({ estimateIds: [701] });
    expect(res.status).toBe(200);
    expect(res.body.summary).toMatchObject({ created: 0, skipped: 1, auditRowsWritten: 0 });
    expect(res.body.outcomes[0].created).toBe(false);
  });

  it("creates at most one lead when two selected quotes belong to the same customer", async () => {
    const secondEstimate = {
      ...estimate,
      estimateId: 702,
      estimateNumber: "RCC-702",
      title: "Patio revision",
    };
    queueDbResults(
      [estimate, secondEstimate], [], [], [], // classification + tombstones
      [{ id: 5001 }], // first lead insert
      [], // atomic audit insert
    );
    const res = await request(app)
      .post(MISSING_LEAD_PATH)
      .send({ estimateIds: [701, 702] });
    expect(res.status).toBe(200);
    expect(res.body.summary).toMatchObject({ requested: 2, created: 1, skipped: 1, auditRowsWritten: 1 });
    expect(res.body.outcomes).toEqual([
      expect.objectContaining({ estimateId: 701, created: true }),
      expect.objectContaining({ estimateId: 702, created: false }),
    ]);
    expect(
      dbOperations.filter((operation) => operation.method === "insert" && operation.table === leadsTable),
    ).toHaveLength(1);
  });

  it("rolls back recovery when its audit row cannot be written", async () => {
    queueDbResults(
      [estimate], [], [],
      [{ id: 5001 }],
    );
    queueDbError(new Error("audit unavailable"));
    const res = await request(app)
      .post(MISSING_LEAD_PATH)
      .send({ estimateIds: [701] });
    expect(res.status).toBe(500);
    expect(res.body).toMatchObject({ error: "Recovery failed" });
  });
});

describe("POST /admin/backfill-orphan-scheduled-leads", () => {
  let app: Express;
  beforeEach(() => {
    resetAllMocks();
    app = buildApp();
  });

  it("dryRun preview matches the applied output for an orphan scheduled lead", async () => {
    // dryRun DB sequence for one orphan with no existing client/job/schedule:
    //   1. db.select leads        → [orphanScheduledLead]
    //   2. db.select schedule     → []  (no matching schedule entry)
    // (findExistingClient is mocked → no DB call; no jobs select because
    // there's no existingClientId in dryRun.)
    queueDbResults([orphanScheduledLead], []);
    const dry = await request(app).post(`${SCHEDULED_PATH}?dryRun=1`);
    expect(dry.status).toBe(200);
    expect(dry.body.summary).toMatchObject({
      dryRun: true,
      scanned: 1,
      clientsCreated: 1,
      jobsCreated: 1,
      scheduleEntriesCreated: 1,
      skipped: 0,
    });
    const dryOutcome = dry.body.outcomes[0];

    // Apply DB sequence for the same orphan:
    //   1. db.select leads
    //   2. tx.select lockedLead
    //   3. tx.insert clients .returning   → [{id: 1001}]
    //   4. tx.update leads (set convertedToClientId)
    //   5. tx.select existing job         → []
    //   6. tx.insert jobs .returning      → [{id: 2002}]
    //   7. tx.update estimates
    //   8. tx.select existing schedule    → []
    //   9. tx.insert schedule
    queueDbResults(
      [orphanScheduledLead],
      [orphanScheduledLead],
      [{ id: 1001 }],
      [],
      [],
      [{ id: 2002 }],
      [],
      [],
      [],
    );
    const apply = await request(app).post(SCHEDULED_PATH);
    expect(apply.status).toBe(200);
    expect(apply.body.summary).toMatchObject({
      dryRun: false,
      scanned: 1,
      clientsCreated: 1,
      jobsCreated: 1,
      scheduleEntriesCreated: 1,
      skipped: 0,
    });
    const applyOutcome = apply.body.outcomes[0];

    // The booleans the preview button shows the admin must agree with
    // what the apply step actually did. clientId / jobId are real row
    // ids on apply and null on dryRun, so compare the boolean shape.
    expect({
      leadId: applyOutcome.leadId,
      clientCreated: applyOutcome.clientCreated,
      jobCreated: applyOutcome.jobCreated,
      scheduleEntryCreated: applyOutcome.scheduleEntryCreated,
      skippedReason: applyOutcome.skippedReason ?? null,
    }).toEqual({
      leadId: dryOutcome.leadId,
      clientCreated: dryOutcome.clientCreated,
      jobCreated: dryOutcome.jobCreated,
      scheduleEntryCreated: dryOutcome.scheduleEntryCreated,
      skippedReason: dryOutcome.skippedReason ?? null,
    });

    // The per-client advisory lock and the per-row FOR UPDATE lock
    // path both fire `tx.execute(sql)` once each, so at least one
    // raw-SQL execute should have been recorded.
    expect(executeCalls.length).toBeGreaterThanOrEqual(1);

    // The lead should have been guarded with FOR UPDATE.
    expect(acquireClientDedupLockMock).toHaveBeenCalledTimes(1);
  });

  it("skips leads with no first or last name and reports skippedReason", async () => {
    const incompleteLead = { ...orphanScheduledLead, firstName: "", lastName: "Doe" };
    queueDbResults([incompleteLead]);
    const res = await request(app).post(`${SCHEDULED_PATH}?dryRun=1`);
    expect(res.status).toBe(200);
    expect(res.body.summary).toMatchObject({ scanned: 1, skipped: 1, clientsCreated: 0 });
    expect(res.body.outcomes[0].skippedReason).toMatch(/first or last name/);
  });

  it("running apply a second time is an idempotent no-op", async () => {
    // After a successful first apply, the orphan lead has been linked
    // (convertedToClientId set) and the matching job + schedule entry
    // exist. Re-running the endpoint should create nothing new.
    const repairedLead = { ...orphanScheduledLead, convertedToClientId: 1001 };
    queueDbResults(
      [repairedLead], // db.select leads
      [repairedLead], // tx.select lockedLead
      // No client insert/update because convertedToClientId is set and
      // already matches the client we would have used.
      [{ id: 2002, startDate: "2026-06-01", status: "scheduled" }], // tx.select existing job
      // No job update because startDate is already set and status is
      // already "scheduled" — the updates dict stays empty.
      [], // tx.update estimates (always runs)
      [{ id: 9001 }], // tx.select existing schedule entry
      // No schedule insert because the entry already exists.
    );
    const res = await request(app).post(SCHEDULED_PATH);
    expect(res.status).toBe(200);
    expect(res.body.summary).toMatchObject({
      scanned: 1,
      clientsCreated: 0,
      jobsCreated: 0,
      scheduleEntriesCreated: 0,
      skipped: 0,
    });
    const outcome = res.body.outcomes[0];
    expect(outcome.clientCreated).toBe(false);
    expect(outcome.jobCreated).toBe(false);
    expect(outcome.scheduleEntryCreated).toBe(false);
    expect(outcome.clientId).toBe(1001);
    expect(outcome.jobId).toBe(2002);

    // dedup lock helper must NOT be called when the lead already has a
    // converted client — that lookup is the slow, contended path we
    // want to skip on re-runs.
    expect(acquireClientDedupLockMock).not.toHaveBeenCalled();
  });
});

describe("POST /admin/backfill-orphan-customer-request-leads", () => {
  let app: Express;
  beforeEach(() => {
    resetAllMocks();
    app = buildApp();
  });

  const orphanEstimate = {
    id: 77,
    estimateNumber: "EST-77",
    companyId: 42,
    clientId: 500,
    status: "published",
    total: "1500",
    notes: JSON.stringify({
      _customerRequest: true,
      submittedFirstName: "Sam",
      submittedLastName: "River",
      submittedEmail: "sam@example.com",
      submittedPhone: "555-9999",
      submittedAddress: "9 Oak",
      projectType: "Driveway",
      description: "Re-pour driveway",
    }),
  };

  it("ignores published estimates that are not customer-request drafts", async () => {
    const regularEstimate = { ...orphanEstimate, notes: "just a normal note" };
    queueDbResults([regularEstimate]);
    const res = await request(app).post(`${CUST_REQ_PATH}?dryRun=1`);
    expect(res.status).toBe(200);
    expect(res.body.summary).toMatchObject({
      scanned: 0, // non-customer-request rows are `continue`'d before push
      leadsCreated: 0,
      statusFlipped: 0,
    });
  });

  it("dryRun preview matches the applied output for an orphan customer-request draft", async () => {
    // dryRun DB sequence:
    //   1. db.select estimates    → [orphanEstimate]
    //   2. db.select existing lead by rccNumber → []
    //   3. db.select client       → []
    //   4. db.select deletion tombstone → [] (never deleted)
    queueDbResults([orphanEstimate], [], [], []);
    const dry = await request(app).post(`${CUST_REQ_PATH}?dryRun=1`);
    expect(dry.status).toBe(200);
    expect(dry.body.summary).toMatchObject({
      dryRun: true,
      scanned: 1,
      leadsCreated: 1,
      statusFlipped: 1,
      skipped: 0,
    });
    const dryOutcome = dry.body.outcomes[0];

    // Apply DB sequence:
    //   1. db.select estimates
    //   2. db.select existing lead → []
    //   3. db.select client        → []
    //   4. db.select deletion tombstone → [] (never deleted)
    //   5. db.insert leads .returning → [{id: 600}]
    //   6. db.update estimates
    queueDbResults([orphanEstimate], [], [], [], [{ id: 600 }], []);
    const apply = await request(app).post(CUST_REQ_PATH);
    expect(apply.status).toBe(200);
    expect(apply.body.summary).toMatchObject({
      dryRun: false,
      scanned: 1,
      leadsCreated: 1,
      statusFlipped: 1,
      skipped: 0,
    });
    const applyOutcome = apply.body.outcomes[0];

    expect({
      estimateId: applyOutcome.estimateId,
      estimateNumber: applyOutcome.estimateNumber,
      leadCreated: applyOutcome.leadCreated,
      statusFlipped: applyOutcome.statusFlipped,
      skippedReason: applyOutcome.skippedReason ?? null,
    }).toEqual({
      estimateId: dryOutcome.estimateId,
      estimateNumber: dryOutcome.estimateNumber,
      leadCreated: dryOutcome.leadCreated,
      statusFlipped: dryOutcome.statusFlipped,
      skippedReason: dryOutcome.skippedReason ?? null,
    });
  });

  it("skips drafts missing both submitted and client names", async () => {
    const noNameMeta = {
      _customerRequest: true,
      submittedFirstName: "",
      submittedLastName: "",
    };
    const noNameEstimate = {
      ...orphanEstimate,
      notes: JSON.stringify(noNameMeta),
    };
    // estimate select, existingLead select (empty), client select (empty)
    queueDbResults([noNameEstimate], [], [{ firstName: "", lastName: "" }]);
    const res = await request(app).post(`${CUST_REQ_PATH}?dryRun=1`);
    expect(res.status).toBe(200);
    expect(res.body.summary).toMatchObject({ scanned: 1, leadsCreated: 0, skipped: 1 });
    expect(res.body.outcomes[0].skippedReason).toMatch(/first or last name/);
  });

  it("re-running apply is idempotent (no second lead is created)", async () => {
    // Same draft, but now a matching lead exists by rccNumber. The
    // route enters the existingLead branch: it records skippedReason
    // and flips status (already pending in reality), but does NOT
    // insert another lead.
    queueDbResults(
      [orphanEstimate], // db.select estimates
      [{ id: 600 }], // db.select existing lead → already present
      [], // db.update estimates
    );
    const res = await request(app).post(CUST_REQ_PATH);
    expect(res.status).toBe(200);
    expect(res.body.summary).toMatchObject({
      scanned: 1,
      leadsCreated: 0,
      skipped: 1,
    });
    expect(res.body.outcomes[0]).toMatchObject({
      leadId: 600,
      leadCreated: false,
      skippedReason: "lead already exists",
    });
  });
});

describe("POST /admin/backfill-unlinked-new-leads", () => {
  let app: Express;
  beforeEach(() => {
    resetAllMocks();
    app = buildApp();
  });

  const unlinkedLead = {
    id: 3969,
    firstName: "Hillary",
    lastName: "Anderzon",
    phone: "555-4531",
    email: "hander90@gmail.com",
    stage: "new",
    rccNumber: null,
    convertedToClientId: null,
    supersededByLeadId: null,
    companyId: 42,
  };
  const matchingClient = { id: 233 };
  const publishedQuote = {
    id: 299,
    estimateNumber: "RCC 4531",
    clientId: 233,
    status: "published",
    total: "7372.80",
    companyId: 42,
  };

  it("dryRun preview matches the applied output for an unlinked new lead", async () => {
    // dryRun DB sequence:
    //   1. db.select unlinked leads → [unlinkedLead]
    //   2. db.select matching clients → [matchingClient]
    //   3. db.select published quotes → [publishedQuote]
    queueDbResults([unlinkedLead], [matchingClient], [publishedQuote]);
    const dry = await request(app).post(`${UNLINKED_PATH}?dryRun=1`);
    expect(dry.status).toBe(200);
    expect(dry.body.summary).toMatchObject({
      dryRun: true,
      scanned: 1,
      leadsLinked: 1,
      skipped: 0,
      runId: null,
    });
    const dryOutcome = dry.body.outcomes[0];

    // Apply DB sequence:
    //   1. db.select unlinked leads
    //   2. db.select matching clients
    //   3. db.select published quotes
    //   4. db.update leads (link)
    //   5. db.insert auditLog (one batched insert)
    queueDbResults([unlinkedLead], [matchingClient], [publishedQuote], [], []);
    const apply = await request(app).post(UNLINKED_PATH);
    expect(apply.status).toBe(200);
    expect(apply.body.summary).toMatchObject({
      dryRun: false,
      scanned: 1,
      leadsLinked: 1,
      skipped: 0,
      auditRowsWritten: 1,
    });
    expect(apply.body.summary.runId).toEqual(expect.any(String));
    const applyOutcome = apply.body.outcomes[0];

    expect({
      leadId: applyOutcome.leadId,
      estimateId: applyOutcome.estimateId,
      estimateNumber: applyOutcome.estimateNumber,
      linked: applyOutcome.linked,
      skippedReason: applyOutcome.skippedReason ?? null,
    }).toEqual({
      leadId: dryOutcome.leadId,
      estimateId: dryOutcome.estimateId,
      estimateNumber: dryOutcome.estimateNumber,
      linked: dryOutcome.linked,
      skippedReason: dryOutcome.skippedReason ?? null,
    });

    // The link UPDATE writes the quote's number + total back to the lead.
    const leadUpdate = dbOperations.find(
      (o) => o.method === "update" && o.table === leadsTable,
    );
    expect(leadUpdate?.setArgs?.[0]).toMatchObject({
      convertedToClientId: 233,
      rccNumber: "RCC 4531",
      estimatedValue: "7372.80",
    });
  });

  it("re-running finds nothing to link (idempotent — already-linked leads aren't candidates)", async () => {
    // The candidate query already excludes leads that have both
    // convertedToClientId and a non-empty rccNumber, so a second run
    // returns zero candidates.
    queueDbResults([]);
    const res = await request(app).post(`${UNLINKED_PATH}?dryRun=1`);
    expect(res.status).toBe(200);
    expect(res.body.summary).toMatchObject({ scanned: 0, leadsLinked: 0, skipped: 0 });
  });

  it("skips a customer with more than one published quote", async () => {
    queueDbResults(
      [unlinkedLead],
      [matchingClient],
      [publishedQuote, { ...publishedQuote, id: 300, estimateNumber: "RCC 4600" }],
    );
    const res = await request(app).post(`${UNLINKED_PATH}?dryRun=1`);
    expect(res.status).toBe(200);
    expect(res.body.summary).toMatchObject({ scanned: 1, leadsLinked: 0, skipped: 1 });
    expect(res.body.outcomes[0].skippedReason).toMatch(/published quotes/);
  });

  it("skips a lead with no matching client", async () => {
    queueDbResults([unlinkedLead], []);
    const res = await request(app).post(`${UNLINKED_PATH}?dryRun=1`);
    expect(res.status).toBe(200);
    expect(res.body.summary).toMatchObject({ scanned: 1, leadsLinked: 0, skipped: 1 });
    expect(res.body.outcomes[0].skippedReason).toMatch(/no matching client/);
  });
});

describe("POST /admin/backfill-inapp-signed-stuck-leads", () => {
  let app: Express;
  beforeEach(() => {
    resetAllMocks();
    app = buildApp();
  });

  const signedEstimate = {
    id: 4576,
    estimateNumber: "RCC 7001",
    clientId: 88,
    notes: JSON.stringify({ clientSignature: "data:image/png;base64,AAAA" }),
  };
  const stuckLead = { id: 901 };

  it("dryRun preview matches the applied output for an in-app signed quote (rcc tier)", async () => {
    // dryRun DB sequence:
    //   1. db.select signed-quote candidates → [signedEstimate]
    //   2. db.select client contact info → [{email, phone}]
    //   3. findSignedLeadMatch tier-1 rcc select → [stuckLead]
    queueDbResults(
      [signedEstimate],
      [{ email: "z@example.com", phone: "555-0001" }],
      [stuckLead],
    );
    const dry = await request(app).post(`${SIGNED_PATH}?dryRun=1`);
    expect(dry.status).toBe(200);
    expect(dry.body.summary).toMatchObject({
      dryRun: true,
      scanned: 1,
      leadsMoved: 1,
      ambiguous: 0,
      runId: null,
    });
    const dryOutcome = dry.body.outcomes[0];

    // Apply DB sequence:
    //   1. db.select candidates
    //   2. db.select client
    //   3. tier-1 rcc select → [stuckLead]
    //   4. db.update leads (move to rtp)
    //   5. db.insert auditLog (one batched insert)
    queueDbResults(
      [signedEstimate],
      [{ email: "z@example.com", phone: "555-0001" }],
      [stuckLead],
      [],
      [],
    );
    const apply = await request(app).post(SIGNED_PATH);
    expect(apply.status).toBe(200);
    expect(apply.body.summary).toMatchObject({
      dryRun: false,
      scanned: 1,
      leadsMoved: 1,
      ambiguous: 0,
      auditRowsWritten: 1,
    });
    expect(apply.body.summary.runId).toEqual(expect.any(String));
    const applyOutcome = apply.body.outcomes[0];

    expect({
      estimateId: applyOutcome.estimateId,
      movedLeadIds: applyOutcome.movedLeadIds,
      ambiguous: applyOutcome.ambiguous,
      tier: applyOutcome.tier,
    }).toEqual({
      estimateId: dryOutcome.estimateId,
      movedLeadIds: dryOutcome.movedLeadIds,
      ambiguous: dryOutcome.ambiguous,
      tier: dryOutcome.tier,
    });

    // The advance UPDATE flips the matched lead's stage to "rtp".
    const leadUpdate = dbOperations.find(
      (o) => o.method === "update" && o.table === leadsTable,
    );
    expect(leadUpdate?.setArgs?.[0]).toMatchObject({ stage: "rtp" });
  });

  it("flags an ambiguous fallback match (>1 new lead for the client) without moving", async () => {
    // No rcc match (tier-1 empty), client-id fallback returns 2 leads.
    queueDbResults(
      [signedEstimate],
      [{ email: "z@example.com", phone: "555-0001" }],
      [], // tier-1 rcc: none
      [{ id: 901 }, { id: 902 }], // tier-2 client-id: ambiguous
      [], // notification insert (best-effort)
    );
    const res = await request(app).post(SIGNED_PATH);
    expect(res.status).toBe(200);
    expect(res.body.summary).toMatchObject({
      scanned: 1,
      leadsMoved: 0,
      ambiguous: 1,
    });
    expect(res.body.outcomes[0]).toMatchObject({
      ambiguous: true,
      ambiguousCount: 2,
      movedCount: 0,
    });
    // No lead UPDATE should have run for an ambiguous match.
    expect(
      dbOperations.some((o) => o.method === "update" && o.table === leadsTable),
    ).toBe(false);
  });

  it("ignores estimates whose notes only mention the word but carry no signature", async () => {
    // LIKE matched, but the parsed signature is empty → skipped, not scanned.
    queueDbResults([
      { id: 5, estimateNumber: "RCC 9", clientId: 88, notes: JSON.stringify({ clientSignature: "" }) },
    ]);
    const res = await request(app).post(`${SIGNED_PATH}?dryRun=1`);
    expect(res.status).toBe(200);
    expect(res.body.summary).toMatchObject({ scanned: 0, leadsMoved: 0, ambiguous: 0 });
    expect(res.body.outcomes).toHaveLength(0);
  });

  it("is a no-op when the linked lead already moved past 'new' (idempotent)", async () => {
    // Signature present, but no "new" lead matches any tier → nothing moves.
    queueDbResults(
      [signedEstimate],
      [{ email: "z@example.com", phone: "555-0001" }],
      [], // tier-1 rcc: none
      [], // tier-2 client-id: none
      [], // tier-3 email/phone: none
    );
    const res = await request(app).post(`${SIGNED_PATH}?dryRun=1`);
    expect(res.status).toBe(200);
    expect(res.body.summary).toMatchObject({ scanned: 1, leadsMoved: 0, ambiguous: 0 });
    expect(res.body.outcomes).toHaveLength(0);
  });
});

describe("POST /admin/find-blank-quotes", () => {
  let app: Express;
  beforeEach(() => {
    resetAllMocks();
    app = buildApp();
  });

  it("lists only $0 quotes with no line items, excluding customer-request drafts", async () => {
    const blank = {
      id: 1,
      estimateNumber: "EST-1",
      clientId: 10,
      status: "draft",
      total: "0",
      lineItems: [],
      notes: null,
      createdAt: "2026-01-01",
      clientFirstName: "Ann",
      clientLastName: "Lee",
    };
    const priced = {
      id: 2,
      estimateNumber: "EST-2",
      clientId: 11,
      status: "published",
      total: "500",
      lineItems: [{ description: "Concrete", amount: 500 }],
      notes: null,
      createdAt: "2026-01-02",
      clientFirstName: "Bob",
      clientLastName: "Ray",
    };
    const customerRequest = {
      id: 3,
      estimateNumber: "EST-3",
      clientId: 12,
      status: "draft",
      total: "0",
      lineItems: [],
      notes: JSON.stringify({ _customerRequest: true }),
      createdAt: "2026-01-03",
      clientFirstName: "Cy",
      clientLastName: "Poe",
    };
    queueDbResults([blank, priced, customerRequest]);
    const res = await request(app).post(FIND_BLANK_PATH);
    expect(res.status).toBe(200);
    expect(res.body.summary).toMatchObject({ scanned: 3, blank: 1 });
    expect(res.body.candidates).toHaveLength(1);
    expect(res.body.candidates[0]).toMatchObject({
      estimateId: 1,
      estimateNumber: "EST-1",
      clientName: "Ann Lee",
    });
  });
});

describe("POST /admin/delete-blank-quotes", () => {
  let app: Express;
  beforeEach(() => {
    resetAllMocks();
    app = buildApp();
  });

  it("returns 400 when no estimate ids are provided", async () => {
    const res = await request(app).post(DELETE_BLANK_PATH).send({ estimateIds: [] });
    expect(res.status).toBe(400);
  });

  it("deletes a blank quote but skips a non-blank one that's no longer empty", async () => {
    const blank = {
      id: 1,
      estimateNumber: "EST-1",
      status: "draft",
      total: "0",
      lineItems: [],
      notes: null,
      companyId: 42,
    };
    const nowPriced = {
      id: 2,
      estimateNumber: "EST-2",
      status: "published",
      total: "500",
      lineItems: [{ description: "x", amount: 500 }],
      notes: null,
      companyId: 42,
    };
    // DB sequence:
    //   1. db.select estimates by id → [blank, nowPriced]
    //   2. db.update invoices (null ref for blank #1)
    //   3. db.delete estimates (#1)
    //   4. db.insert auditLog (one batched insert)
    queueDbResults([blank, nowPriced], [], [], []);
    const res = await request(app)
      .post(DELETE_BLANK_PATH)
      .send({ estimateIds: [1, 2] });
    expect(res.status).toBe(200);
    expect(res.body.summary).toMatchObject({
      requested: 2,
      deleted: 1,
      skipped: 1,
      auditRowsWritten: 1,
    });
    const deleted = res.body.outcomes.find((o: { estimateId: number }) => o.estimateId === 1);
    const skipped = res.body.outcomes.find((o: { estimateId: number }) => o.estimateId === 2);
    expect(deleted).toMatchObject({ deleted: true });
    expect(skipped).toMatchObject({ deleted: false });
    expect(skipped.skippedReason).toMatch(/not a blank quote/);

    // A DELETE actually hit the estimates table.
    const del = dbOperations.find(
      (o) => o.method === "delete" && o.table === estimatesTable,
    );
    expect(del).toBeTruthy();
  });

  it("skips an estimate whose status is out of scope (e.g. signed)", async () => {
    const signedBlank = {
      id: 5,
      estimateNumber: "EST-5",
      status: "signed",
      total: "0",
      lineItems: [],
      notes: null,
      companyId: 42,
    };
    queueDbResults([signedBlank]);
    const res = await request(app).post(DELETE_BLANK_PATH).send({ estimateIds: [5] });
    expect(res.status).toBe(200);
    expect(res.body.summary).toMatchObject({ requested: 1, deleted: 0, skipped: 1 });
    expect(res.body.outcomes[0].skippedReason).toMatch(/out of scope/);
    // No DELETE should have been issued.
    expect(dbOperations.some((o) => o.method === "delete")).toBe(false);
  });

  it("returns 500 if the atomic unlink+delete fails (no partial state reported)", async () => {
    const blank = {
      id: 7,
      estimateNumber: "EST-7",
      status: "draft",
      total: "0",
      lineItems: [],
      notes: null,
      companyId: 42,
    };
    // db.select → [blank]; tx.update invoices → ok; tx.delete estimates → throws
    queueDbResults([blank], []);
    queueDbError(new Error("delete failed"));
    const res = await request(app).post(DELETE_BLANK_PATH).send({ estimateIds: [7] });
    expect(res.status).toBe(500);
  });
});
