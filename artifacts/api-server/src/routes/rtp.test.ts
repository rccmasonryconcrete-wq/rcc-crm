import { describe, it, expect, beforeEach, vi } from "vitest";
import express, { type Express, type Request, type Response, type NextFunction } from "express";
import request from "supertest";

vi.mock("@workspace/db", async () => {
  const actual = await vi.importActual<typeof import("@workspace/db")>("@workspace/db");
  const { mockDb } = await import("../test/dbMock");
  return { ...actual, db: mockDb };
});

import rtpRouter from "./rtp";
import { jobsTable, leadsTable } from "@workspace/db";
import { PgDialect } from "drizzle-orm/pg-core";
import { queueDbResults, resetDbQueue, dbOperations, transactionCalls } from "../test/dbMock";

const COMPANY_ID = 42;
const dialect = new PgDialect();

function buildApp(): Express {
  const app = express();
  app.use(express.json());
  app.use((req: Request, _res: Response, next: NextFunction) => {
    // Stub the auth context the route reads via `req.user?.companyId`.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (req as any).user = { companyId: COMPANY_ID };
    next();
  });
  app.use(rtpRouter);
  return app;
}

function noAuthApp(): Express {
  const app = express();
  app.use(express.json());
  app.use(rtpRouter);
  return app;
}

// Serialize a captured Drizzle WHERE/SET condition to its SQL string + params
// so a test can assert *which* columns/values the route filtered on. The
// dbMock can't execute SQL, but PgDialect renders the condition the route
// built, which is enough to prove "scoped by client, not by lead id".
function renderSql(node: unknown): { sql: string; params: unknown[] } {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { sql, params } = dialect.sqlToQuery(node as any);
  return { sql, params };
}

// One raw row as the `GET /rtp-leads` selectDistinctOn query would return it,
// before the route's mapping derives the "effective" checklist values. The
// dbMock can't run SQL, so the EXISTS/scalar subqueries (permitNeeded,
// depositsTotal, etc.) are supplied here as the values Postgres would have
// computed; the test then asserts the route's derivation/mapping on top.
function makeRtpRow(overrides: Record<string, unknown> = {}) {
  return {
    leadId: 10,
    jobId: 100,
    jobTitle: "Patio install",
    stage: "rtp",
    rccNumber: "RCC-2024-001",
    address: "123 Main St",
    city: "Springfield",
    state: "MA",
    clientName: "Jane Doe",
    depositLink: "https://pay.example/abc",
    permitAppSubmitted: false,
    permitApprovedOverride: null,
    depositPaidOverride: null,
    permitCompletedAt: null,
    permitNeeded: false,
    hasPermitDoc: false,
    permitDocDriveFileId: null,
    depositsTotal: "0",
    updatedAt: new Date("2026-06-20T10:00:00.000Z"),
    ...overrides,
  };
}

describe("GET /rtp-leads (list leads at the rtp stage)", () => {
  let app: Express;

  beforeEach(() => {
    resetDbQueue();
    app = buildApp();
  });

  it("returns 401 when the request has no company context", async () => {
    const res = await request(noAuthApp()).get("/rtp-leads");
    expect(res.status).toBe(401);
    expect(res.body).toMatchObject({ error: expect.stringMatching(/company/i) });
    expect(dbOperations).toHaveLength(0);
  });

  it("drives the query off the leads table (guards against swapping the FROM table)", async () => {
    queueDbResults([makeRtpRow()]);

    await request(app).get("/rtp-leads");

    const fromTables = dbOperations
      .filter((op) => op.method === "select")
      .map((op) => op.table);
    expect(fromTables).toContain(leadsTable);
  });

  it("derives effective checklist values, address, and readyToSchedule (permit not needed)", async () => {
    // Deposit is paid (auto, > 0) and no permit is required, so the lead is
    // ready to schedule purely on the deposit.
    queueDbResults([
      makeRtpRow({
        permitNeeded: false,
        depositsTotal: "500",
        permitAppSubmitted: false,
        depositPaidOverride: null,
        permitApprovedOverride: null,
      }),
    ]);

    const res = await request(app).get("/rtp-leads");

    expect(res.status).toBe(200);
    expect(res.body).toHaveLength(1);
    expect(res.body[0]).toMatchObject({
      leadId: 10,
      jobId: 100,
      jobTitle: "Patio install",
      clientName: "Jane Doe",
      rccNumber: "RCC-2024-001",
      address: "123 Main St, Springfield, MA",
      permitNeeded: false,
      depositAutoPaid: true,
      depositPaid: true,
      permitAutoApproved: false,
      permitApproved: false,
      readyToSchedule: true,
      depositsTotal: 500,
      updatedAt: new Date("2026-06-20T10:00:00.000Z").toISOString(),
    });
  });

  it("when a permit IS needed, readyToSchedule also requires the app submitted + permit approved", async () => {
    // Deposit paid but permit needed and not yet submitted/approved → not ready.
    queueDbResults([
      makeRtpRow({
        permitNeeded: true,
        depositsTotal: "500",
        permitAppSubmitted: false,
        permitCompletedAt: null,
      }),
    ]);

    const res = await request(app).get("/rtp-leads");

    expect(res.status).toBe(200);
    expect(res.body[0]).toMatchObject({
      permitNeeded: true,
      depositPaid: true,
      permitApproved: false,
      readyToSchedule: false,
    });
  });

  it("when a permit is needed and app submitted + permit completed, the lead is ready", async () => {
    queueDbResults([
      makeRtpRow({
        permitNeeded: true,
        depositsTotal: "500",
        permitAppSubmitted: true,
        permitCompletedAt: new Date("2026-06-19T09:00:00.000Z"),
      }),
    ]);

    const res = await request(app).get("/rtp-leads");

    expect(res.status).toBe(200);
    expect(res.body[0]).toMatchObject({
      permitNeeded: true,
      permitAppSubmitted: true,
      permitAutoApproved: true,
      permitApproved: true,
      depositPaid: true,
      readyToSchedule: true,
    });
  });

  it("manual overrides take precedence over the auto-tracked values", async () => {
    // Auto says deposit unpaid (total 0) and permit not approved (no
    // completedAt), but the admin overrode both to true. Permit needed, app
    // submitted → ready.
    queueDbResults([
      makeRtpRow({
        permitNeeded: true,
        depositsTotal: "0",
        depositPaidOverride: true,
        permitApprovedOverride: true,
        permitAppSubmitted: true,
        permitCompletedAt: null,
      }),
    ]);

    const res = await request(app).get("/rtp-leads");

    expect(res.status).toBe(200);
    expect(res.body[0]).toMatchObject({
      depositAutoPaid: false,
      depositPaidOverride: true,
      depositPaid: true,
      permitAutoApproved: false,
      permitApprovedOverride: true,
      permitApproved: true,
      readyToSchedule: true,
    });
  });

  it("falls back to 'Unknown client' and a null address when fields are missing", async () => {
    queueDbResults([
      makeRtpRow({
        clientName: null,
        address: null,
        city: null,
        state: null,
      }),
    ]);

    const res = await request(app).get("/rtp-leads");

    expect(res.status).toBe(200);
    expect(res.body[0]).toMatchObject({
      clientName: "Unknown client",
      address: null,
    });
  });

  it("returns an empty list when no leads are at the rtp stage", async () => {
    queueDbResults([]);

    const res = await request(app).get("/rtp-leads");

    expect(res.status).toBe(200);
    expect(res.body).toEqual([]);
  });

  it("passes the lead's stage through so scheduled-but-permit-pending rows are marked", async () => {
    // A job already scheduled (on the calendar) but its required permit is
    // still outstanding — it stays visible here for permit tracking.
    queueDbResults([
      makeRtpRow({
        stage: "scheduled",
        permitNeeded: true,
        permitAppSubmitted: true,
        permitCompletedAt: null,
        depositsTotal: "500",
      }),
    ]);

    const res = await request(app).get("/rtp-leads");

    expect(res.status).toBe(200);
    expect(res.body[0]).toMatchObject({
      stage: "scheduled",
      permitNeeded: true,
      permitApproved: false,
    });
  });

  it("filters to actionable rtp leads OR scheduled leads with an unsubmitted required permit", async () => {
    queueDbResults([makeRtpRow()]);

    await request(app).get("/rtp-leads");

    const listSelect = dbOperations.find(
      (op) => op.method === "select" && op.table === leadsTable && op.whereArgs?.length,
    );
    expect(listSelect).toBeTruthy();
    const { sql: whereSql, params } = renderSql(listSelect!.whereArgs![0]);
    // Both stages are eligible (the dialect binds the literals as params).
    expect(params).toContain("rtp");
    expect(params).toContain("scheduled");
    // The permit gating columns drive both branches.
    expect(whereSql).toMatch(/permit_needed/i);
    expect(whereSql).toMatch(/permit_approved_override/i);
    expect(whereSql).toMatch(/permit_completed_at/i);
    // Awaiting-permit exclusion: the rtp branch must negate the
    // submitted-but-unapproved condition (NOT (... permit_app_submitted ...)),
    // and the scheduled branch must require the app NOT yet submitted.
    expect(whereSql).toMatch(/not \(/i);
    expect(whereSql).toMatch(/permit_app_submitted/i);
    // The scheduled branch pins permit_app_submitted = false (bound param).
    expect(params).toContain(false);
  });
});

describe("GET /awaiting-permit-leads (submitted-but-unapproved permits)", () => {
  let app: Express;

  beforeEach(() => {
    resetDbQueue();
    app = buildApp();
  });

  it("returns 401 when the request has no company context", async () => {
    const res = await request(noAuthApp()).get("/awaiting-permit-leads");
    expect(res.status).toBe(401);
    expect(dbOperations).toHaveLength(0);
  });

  it("maps rows with the same shape/derivations as the RTP list", async () => {
    queueDbResults([
      makeRtpRow({
        stage: "rtp",
        permitNeeded: true,
        permitAppSubmitted: true,
        permitCompletedAt: null,
        depositsTotal: "500",
      }),
    ]);

    const res = await request(app).get("/awaiting-permit-leads");

    expect(res.status).toBe(200);
    expect(res.body).toHaveLength(1);
    expect(res.body[0]).toMatchObject({
      leadId: 10,
      jobId: 100,
      stage: "rtp",
      clientName: "Jane Doe",
      address: "123 Main St, Springfield, MA",
      permitNeeded: true,
      permitAppSubmitted: true,
      permitApproved: false,
      depositPaid: true,
      depositsTotal: 500,
    });
  });

  it("filters to rtp/scheduled leads with a submitted, not-yet-approved required permit", async () => {
    queueDbResults([]);

    await request(app).get("/awaiting-permit-leads");

    const listSelect = dbOperations.find(
      (op) => op.method === "select" && op.table === leadsTable && op.whereArgs?.length,
    );
    expect(listSelect).toBeTruthy();
    const { sql: whereSql, params } = renderSql(listSelect!.whereArgs![0]);
    // Both stages qualify while the city has the permit.
    expect(params).toContain("rtp");
    expect(params).toContain("scheduled");
    // Gated on: permit needed, app submitted (= true), and not effectively
    // approved (override / completedAt).
    expect(whereSql).toMatch(/permit_needed/i);
    expect(whereSql).toMatch(/permit_app_submitted/i);
    expect(params).toContain(true);
    expect(whereSql).toMatch(/permit_approved_override/i);
    expect(whereSql).toMatch(/permit_completed_at/i);
  });

  it("returns an empty list when nothing is waiting on a permit", async () => {
    queueDbResults([]);

    const res = await request(app).get("/awaiting-permit-leads");

    expect(res.status).toBe(200);
    expect(res.body).toEqual([]);
  });
});

describe("PATCH /jobs/:jobId/rtp-checklist (update checklist fields — concurrency)", () => {
  let app: Express;

  beforeEach(() => {
    resetDbQueue();
    app = buildApp();
  });

  const EXPECTED = "2026-06-20T10:00:00.000Z";

  it("happy path: 200 and returns the new updatedAt when expectedUpdatedAt matches", async () => {
    const newUpdatedAt = new Date("2026-06-20T11:00:00.000Z");

    queueDbResults(
      // 1) SELECT jobs (id) — existence check, found
      [{ id: 7 }],
      // 2) UPDATE jobs ... RETURNING updatedAt — guarded, still fresh
      [{ updatedAt: newUpdatedAt }],
    );

    const res = await request(app)
      .patch("/jobs/7/rtp-checklist")
      .send({ depositLink: "https://pay.example/x", expectedUpdatedAt: EXPECTED });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      success: true,
      updatedAt: newUpdatedAt.toISOString(),
    });

    // The route must UPDATE the jobs table.
    const updateOp = dbOperations.find((op) => op.method === "update");
    expect(updateOp?.table).toBe(jobsTable);
  });

  it("only sets the checklist fields that were provided in the body", async () => {
    const newUpdatedAt = new Date("2026-06-20T11:00:00.000Z");
    queueDbResults([{ id: 7 }], [{ updatedAt: newUpdatedAt }]);

    await request(app)
      .patch("/jobs/7/rtp-checklist")
      .send({ permitAppSubmitted: true, expectedUpdatedAt: EXPECTED });

    const updateOp = dbOperations.find((op) => op.method === "update");
    const setPayload = updateOp?.setArgs?.[0] as Record<string, unknown>;
    expect(setPayload).toHaveProperty("permitAppSubmitted", true);
    expect(setPayload).toHaveProperty("updatedAt");
    // depositLink / overrides weren't sent → must be left untouched.
    expect(setPayload).not.toHaveProperty("depositLink");
    expect(setPayload).not.toHaveProperty("permitApprovedOverride");
    expect(setPayload).not.toHaveProperty("depositPaidOverride");
  });

  it("returns 409 stale_write when the row was modified between read and write", async () => {
    const latest = new Date("2026-06-20T12:30:00.000Z");

    queueDbResults(
      // 1) SELECT jobs — found
      [{ id: 7 }],
      // 2) UPDATE jobs guarded by expectedUpdatedAt — no row matches
      [],
      // 3) buildStaleRowConflict SELECT jobs updatedAt — latest token
      [{ updatedAt: latest }],
    );

    const res = await request(app)
      .patch("/jobs/7/rtp-checklist")
      .send({ permitAppSubmitted: true, expectedUpdatedAt: EXPECTED });

    expect(res.status).toBe(409);
    expect(res.body).toEqual({
      error: expect.stringMatching(/modified by someone else/i),
      code: "stale_write",
      current: { updatedAt: latest.toISOString() },
    });
  });

  it("returns 404 when the conditional update misses and no row exists at all", async () => {
    queueDbResults(
      // 1) SELECT jobs — found (passes existence check)
      [{ id: 7 }],
      // 2) UPDATE jobs guarded — empty
      [],
      // 3) buildStaleRowConflict SELECT — no row (e.g. deleted in the meantime)
      [],
    );

    const res = await request(app)
      .patch("/jobs/7/rtp-checklist")
      .send({ permitAppSubmitted: true, expectedUpdatedAt: EXPECTED });

    expect(res.status).toBe(404);
    expect(typeof res.body.error).toBe("string");
  });

  it("returns 404 when the job doesn't belong to the caller's company", async () => {
    queueDbResults(
      // 1) SELECT jobs — no row (filtered by companyId)
      [],
    );

    const res = await request(app)
      .patch("/jobs/7/rtp-checklist")
      .send({ permitAppSubmitted: true, expectedUpdatedAt: EXPECTED });

    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: "Job not found" });
    // No UPDATE should run when the job isn't found.
    expect(dbOperations.some((op) => op.method === "update")).toBe(false);
  });

  it("returns 400 when expectedUpdatedAt is missing from the body", async () => {
    const res = await request(app)
      .patch("/jobs/7/rtp-checklist")
      .send({ permitAppSubmitted: true });

    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/expectedUpdatedAt is required/);
    // Validation must happen before any DB work.
    expect(dbOperations).toHaveLength(0);
  });

  it("returns 400 when expectedUpdatedAt is a malformed timestamp", async () => {
    const res = await request(app)
      .patch("/jobs/7/rtp-checklist")
      .send({ permitAppSubmitted: true, expectedUpdatedAt: "not-a-date" });

    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/Invalid expectedUpdatedAt/);
    expect(dbOperations).toHaveLength(0);
  });

  it("returns 400 when the jobId path param isn't a positive integer", async () => {
    const res = await request(app)
      .patch("/jobs/abc/rtp-checklist")
      .send({ permitAppSubmitted: true, expectedUpdatedAt: EXPECTED });

    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: "Invalid jobId" });
    expect(dbOperations).toHaveLength(0);
  });

  it("returns 401 when there's no company context", async () => {
    const res = await request(noAuthApp())
      .patch("/jobs/7/rtp-checklist")
      .send({ permitAppSubmitted: true, expectedUpdatedAt: EXPECTED });

    expect(res.status).toBe(401);
    expect(dbOperations).toHaveLength(0);
  });
});

describe("POST /rtp-leads/:leadId/schedule (schedule guard + advance to scheduled)", () => {
  let app: Express;
  const CLIENT_ID = 555;

  beforeEach(() => {
    resetDbQueue();
    app = buildApp();
  });

  const START_DATE = "2026-07-15";

  it("happy path: sets the job startDate, advances the lead to scheduled, returns jobId", async () => {
    queueDbResults(
      // 1) SELECT lead FOR UPDATE — at rtp stage, linked to a client
      [{ id: 10, convertedToClientId: 55 }],
      // 2) selectDistinctOn job row — deposit paid, no permit needed → ready
      [
        {
          jobId: 100,
          updatedAt: new Date("2026-06-20T10:00:00.000Z"),
          permitAppSubmitted: false,
          permitApprovedOverride: null,
          depositPaidOverride: null,
          permitCompletedAt: null,
          permitNeeded: false,
          depositsTotal: "500",
        },
      ],
      // 3) UPDATE jobs (startDate)
      [],
      // 4) UPDATE leads (stage → scheduled)
      [],
    );

    const res = await request(app)
      .post("/rtp-leads/10/schedule")
      .send({ startDate: START_DATE });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true, jobId: 100 });

    // The job's startDate update and the lead's stage update both ran.
    const updates = dbOperations.filter((op) => op.method === "update");
    expect(updates.map((op) => op.table)).toEqual([jobsTable, leadsTable]);

    // The job UPDATE carried the start date.
    const jobUpdate = updates.find((op) => op.table === jobsTable);
    expect(jobUpdate?.setArgs?.[0]).toMatchObject({ startDate: START_DATE });

    // The lead UPDATE moved it to scheduled.
    const leadUpdate = updates.find((op) => op.table === leadsTable);
    expect(leadUpdate?.setArgs?.[0]).toMatchObject({ stage: "scheduled" });

    // The whole thing ran in a single transaction.
    expect(transactionCalls).toHaveLength(1);
  });

  it("advances ALL rtp leads sharing the converted client, not just the scheduled one", async () => {
    queueDbResults(
      // 1) tx.select lead FOR UPDATE — found at stage 'rtp' with a linked client
      [{ id: 100, convertedToClientId: CLIENT_ID }],
      // 2) tx.selectDistinctOn job row — checklist all satisfied so it's ready:
      //    no permit needed + a deposit on file.
      [
        {
          jobId: 9,
          updatedAt: new Date("2026-06-26T10:00:00.000Z"),
          permitAppSubmitted: false,
          permitApprovedOverride: null,
          depositPaidOverride: null,
          permitCompletedAt: null,
          permitNeeded: false,
          depositsTotal: "1500",
        },
      ],
      // 3) tx.update(jobsTable) — set startDate
      [],
      // 4) tx.update(leadsTable) — advance every sibling lead for the client
      [],
    );

    const res = await request(app)
      .post("/rtp-leads/100/schedule")
      .send({ startDate: "2026-07-15" });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true, jobId: 9 });

    // The job's startDate was set on the jobs table, scoped to the job id.
    const jobUpdate = dbOperations.find(
      (op) => op.method === "update" && op.table === jobsTable,
    );
    expect(jobUpdate?.setArgs?.[0]).toMatchObject({ startDate: "2026-07-15" });

    // The lead advance must be scoped by the converted client + stage='rtp',
    // NOT by the single leadId — that's what advances grouped duplicate leads
    // together so a sibling doesn't reappear in RTP after scheduling.
    const leadUpdate = dbOperations.find(
      (op) => op.method === "update" && op.table === leadsTable,
    );
    expect(leadUpdate).toBeTruthy();
    expect(leadUpdate!.setArgs?.[0]).toMatchObject({ stage: "scheduled" });

    const { sql: whereSql, params } = renderSql(leadUpdate!.whereArgs?.[0]);
    expect(whereSql).toMatch(/converted_to_client_id/);
    expect(whereSql).toMatch(/stage/);
    // Crucially the leads UPDATE is not narrowed to a single lead's id.
    expect(whereSql).not.toMatch(/"leads"\."id"/);
    expect(params).toContain(CLIENT_ID);
    expect(params).toContain("rtp");
  });

  it("schedules when a permit is needed and the permit checklist is satisfied", async () => {
    queueDbResults(
      [{ id: 10, convertedToClientId: 55 }],
      [
        {
          jobId: 100,
          updatedAt: new Date("2026-06-20T10:00:00.000Z"),
          permitAppSubmitted: true,
          permitApprovedOverride: null,
          depositPaidOverride: null,
          permitCompletedAt: new Date("2026-06-19T09:00:00.000Z"),
          permitNeeded: true,
          depositsTotal: "500",
        },
      ],
      [],
      [],
    );

    const res = await request(app)
      .post("/rtp-leads/10/schedule")
      .send({ startDate: START_DATE });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true, jobId: 100 });
  });

  it("returns 400 and does NOT advance when the required checklist items are incomplete", async () => {
    queueDbResults(
      [{ id: 10, convertedToClientId: 55 }],
      // Permit needed but not submitted/approved → not ready.
      [
        {
          jobId: 100,
          updatedAt: new Date("2026-06-20T10:00:00.000Z"),
          permitAppSubmitted: false,
          permitApprovedOverride: null,
          depositPaidOverride: null,
          permitCompletedAt: null,
          permitNeeded: true,
          depositsTotal: "500",
        },
      ],
    );

    const res = await request(app)
      .post("/rtp-leads/10/schedule")
      .send({ startDate: START_DATE });

    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/checklist/i);
    // The guard must run before any writes.
    expect(dbOperations.some((op) => op.method === "update")).toBe(false);
  });

  it("returns 400 when the deposit isn't paid even if no permit is needed", async () => {
    queueDbResults(
      [{ id: 10, convertedToClientId: 55 }],
      [
        {
          jobId: 100,
          updatedAt: new Date("2026-06-20T10:00:00.000Z"),
          permitAppSubmitted: false,
          permitApprovedOverride: null,
          depositPaidOverride: null,
          permitCompletedAt: null,
          permitNeeded: false,
          depositsTotal: "0",
        },
      ],
    );

    const res = await request(app)
      .post("/rtp-leads/10/schedule")
      .send({ startDate: START_DATE });

    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/checklist/i);
    expect(dbOperations.some((op) => op.method === "update")).toBe(false);
  });

  it("returns 404 when the lead isn't at the rtp stage (or doesn't exist)", async () => {
    queueDbResults(
      // SELECT lead FOR UPDATE — no row (filtered by stage='rtp')
      [],
    );

    const res = await request(app)
      .post("/rtp-leads/10/schedule")
      .send({ startDate: START_DATE });

    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: "RTP lead not found" });
    expect(dbOperations.some((op) => op.method === "update")).toBe(false);
  });

  it("returns 400 when the lead has no linked client/job", async () => {
    queueDbResults(
      // Lead found but never converted to a client.
      [{ id: 10, convertedToClientId: null }],
    );

    const res = await request(app)
      .post("/rtp-leads/10/schedule")
      .send({ startDate: START_DATE });

    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: "Lead has no linked client/job" });
  });

  it("returns 404 when no job exists for the lead's client", async () => {
    queueDbResults(
      [{ id: 10, convertedToClientId: 55 }],
      // selectDistinctOn job row — none
      [],
    );

    const res = await request(app)
      .post("/rtp-leads/10/schedule")
      .send({ startDate: START_DATE });

    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: "Job for lead not found" });
    expect(dbOperations.some((op) => op.method === "update")).toBe(false);
  });

  it("returns 400 when startDate is missing from the body", async () => {
    const res = await request(app).post("/rtp-leads/10/schedule").send({});

    expect(res.status).toBe(400);
    expect(typeof res.body.error).toBe("string");
    // Validation must happen before any DB work.
    expect(dbOperations).toHaveLength(0);
  });

  it("returns 400 when the leadId path param isn't a positive integer", async () => {
    const res = await request(app)
      .post("/rtp-leads/abc/schedule")
      .send({ startDate: START_DATE });

    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: "Invalid leadId" });
    expect(dbOperations).toHaveLength(0);
  });

  it("returns 401 when there's no company context", async () => {
    const res = await request(noAuthApp())
      .post("/rtp-leads/10/schedule")
      .send({ startDate: START_DATE });

    expect(res.status).toBe(401);
    expect(dbOperations).toHaveLength(0);
  });
});
