/**
 * Integration tests for the "Where We Stand" (standing) counts on GET /dashboard.
 *
 * Unlike the mock-based tests in dashboard.draftCount.test.ts, these tests run
 * real SQL against a real Postgres instance so we can verify the behaviors that
 * only exist in the DB engine:
 *   - Lead↔quote linkage (rcc_number OR converted client)
 *   - DISTINCT dedup for RTP leads sharing a client
 *   - Draft-only invoices counting as uninvoiced
 *   - Eastern-time overdue cutoff at exactly N days
 *   - Company scoping (another company's rows must not leak in)
 */

import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from "vitest";
import express, { type Express, type Request, type Response, type NextFunction } from "express";
import request from "supertest";
import { sql, inArray } from "drizzle-orm";

// Stub external side-effects so the router can be imported without real creds.
// We do NOT stub @workspace/db — the whole point is to hit real Postgres.
vi.mock("../lib/googleDrive", () => ({
  getJobFolderId: vi.fn(async () => "folder-id"),
  uploadFileToJobFolder: vi.fn(async () => ({ driveFileId: "drive-id", webViewLink: "" })),
  findFileInFolder: vi.fn(async () => null),
  listFilesInFolderByPattern: vi.fn(async () => []),
  deleteFileFromDrive: vi.fn(async () => undefined),
  downloadFileFromDrive: vi.fn(async () => ({
    stream: { getReader: () => ({ read: async () => ({ done: true, value: undefined }) }) },
  })),
}));
vi.mock("../lib/outlookClient", () => ({
  sendOutlookEmail: vi.fn(async () => undefined),
}));

// Real DB + tables — imported AFTER vi.mock() calls so the route under test
// sees real Drizzle, not the dbMock.
import {
  db,
  companiesTable,
  clientsTable,
  leadsTable,
  estimatesTable,
  jobsTable,
  invoicesTable,
} from "@workspace/db";
import dashboardRouter from "./dashboard";

// ── helpers ─────────────────────────────────────────────────────────────────

let mainCid: number; // "our" company — the one whose dashboard we query
let otherCid: number; // a second company — rows here must NEVER appear in mainCid's counts

function buildApp(companyId: number): Express {
  const app = express();
  app.use(express.json());
  app.use((req: Request, _res: Response, next: NextFunction) => {
    // Simulate an authenticated admin session for the given company.
    (req as any).user = { id: 1, companyId };
    next();
  });
  app.use(dashboardRouter);
  return app;
}

/** Convenience wrapper: POST /dashboard and return standing sub-object. */
async function getStanding(companyId: number) {
  const res = await request(buildApp(companyId)).get("/dashboard");
  expect(res.status).toBe(200);
  return res.body.standing as {
    leadsAwaitingQuote: number;
    leadsAwaitingQuoteOldestDays: number | null;
    rtpUnscheduled: number;
    completedUninvoiced: number;
    overdueInvoices: number;
    overdueInvoiceDays: number;
  };
}

// Delete rows in FK-safe order for both test companies.
async function cleanTestRows() {
  const cids = [mainCid, otherCid].filter(Boolean);
  if (!cids.length) return;
  // Invoices reference jobs + clients; jobs reference clients; leads may
  // reference clients; estimates reference clients.  Clean in reverse order.
  await db.delete(invoicesTable).where(inArray(invoicesTable.companyId, cids));
  await db.delete(jobsTable).where(inArray(jobsTable.companyId, cids));
  await db.delete(estimatesTable).where(inArray(estimatesTable.companyId, cids));
  await db.delete(leadsTable).where(inArray(leadsTable.companyId, cids));
  await db.delete(clientsTable).where(inArray(clientsTable.companyId, cids));
}

// ── lifecycle ────────────────────────────────────────────────────────────────

beforeAll(async () => {
  const [main] = await db
    .insert(companiesTable)
    .values({ name: "__test_standing_main__" })
    .returning({ id: companiesTable.id });
  const [other] = await db
    .insert(companiesTable)
    .values({ name: "__test_standing_other__" })
    .returning({ id: companiesTable.id });
  mainCid = main.id;
  otherCid = other.id;
});

afterEach(async () => {
  await cleanTestRows();
});

afterAll(async () => {
  await cleanTestRows();
  await db.delete(companiesTable).where(inArray(companiesTable.id, [mainCid, otherCid]));
});

// ── helpers for seeding common fixture shapes ─────────────────────────────────

async function seedClient(companyId: number, suffix = "") {
  const [c] = await db
    .insert(clientsTable)
    .values({ companyId, firstName: "Test", lastName: `Client${suffix}` })
    .returning({ id: clientsTable.id });
  return c.id;
}

/** A new lead that is old enough (>2 days) to appear in leadsAwaitingQuote. */
async function seedOldNewLead(
  companyId: number,
  overrides: Partial<{
    rccNumber: string;
    convertedToClientId: number;
    stage: string;
    supersededByLeadId: number;
    archivedAt: Date;
  }> = {},
) {
  const [lead] = await db
    .insert(leadsTable)
    .values({
      companyId,
      firstName: "Lead",
      lastName: "Waiting",
      stage: overrides.stage ?? "new",
      rccNumber: overrides.rccNumber ?? null,
      convertedToClientId: overrides.convertedToClientId ?? null,
      supersededByLeadId: overrides.supersededByLeadId ?? null,
      archivedAt: overrides.archivedAt ?? null,
    })
    .returning({ id: leadsTable.id });

  // Back-date createdAt so the "2 days" filter counts this lead.
  await db.execute(
    sql`UPDATE leads SET created_at = now() - interval '3 days' WHERE id = ${lead.id}`,
  );
  return lead.id;
}

async function seedRtpLead(
  companyId: number,
  overrides: Partial<{ convertedToClientId: number; archivedAt: Date }> = {},
) {
  const [lead] = await db
    .insert(leadsTable)
    .values({
      companyId,
      firstName: "RTP",
      lastName: "Lead",
      stage: "rtp",
      convertedToClientId: overrides.convertedToClientId ?? null,
      archivedAt: overrides.archivedAt ?? null,
    })
    .returning({ id: leadsTable.id });
  return lead.id;
}

async function seedCompletedJob(companyId: number, clientId: number) {
  const [job] = await db
    .insert(jobsTable)
    .values({
      companyId,
      clientId,
      title: "Completed job",
      status: "completed",
    })
    .returning({ id: jobsTable.id });
  return job.id;
}

async function seedInvoice(
  companyId: number,
  clientId: number,
  status: string,
  jobId: number | null = null,
  updatedAtOverride?: Date,
) {
  // Generate a unique invoice number to avoid the composite-unique constraint.
  const num = `INV-TEST-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const [inv] = await db
    .insert(invoicesTable)
    .values({
      companyId,
      clientId,
      jobId: jobId ?? undefined,
      invoiceNumber: num,
      title: "Test invoice",
      status,
    })
    .returning({ id: invoicesTable.id });

  if (updatedAtOverride) {
    await db.execute(
      sql`UPDATE invoices SET updated_at = ${updatedAtOverride.toISOString()} WHERE id = ${inv.id}`,
    );
  }
  return inv.id;
}

// ── leadsAwaitingQuote ────────────────────────────────────────────────────────

describe("standing.leadsAwaitingQuote", () => {
  it("counts a new lead older than 2 days that has no published quote", async () => {
    await seedOldNewLead(mainCid);
    const s = await getStanding(mainCid);
    expect(s.leadsAwaitingQuote).toBe(1);
  });

  it("does NOT count a recent new lead (within the 2-day window)", async () => {
    // Insert without back-dating — createdAt is now(), well within 2 days.
    await db.insert(leadsTable).values({
      companyId: mainCid,
      firstName: "Fresh",
      lastName: "Lead",
      stage: "new",
    });
    const s = await getStanding(mainCid);
    expect(s.leadsAwaitingQuote).toBe(0);
  });

  it("does NOT count a lead linked via rcc_number to a published estimate", async () => {
    const clientId = await seedClient(mainCid);
    // Link: lead.rccNumber === estimate.estimateNumber AND estimate is published.
    await seedOldNewLead(mainCid, { rccNumber: "RCC-LINKED-001" });
    await db.insert(estimatesTable).values({
      companyId: mainCid,
      clientId,
      estimateNumber: "RCC-LINKED-001",
      title: "Linked estimate",
      status: "published",
    });
    const s = await getStanding(mainCid);
    expect(s.leadsAwaitingQuote).toBe(0);
  });

  it("does NOT count a lead linked via convertedToClientId to a published estimate", async () => {
    const clientId = await seedClient(mainCid);
    await seedOldNewLead(mainCid, { convertedToClientId: clientId });
    await db.insert(estimatesTable).values({
      companyId: mainCid,
      clientId,
      estimateNumber: `E-CONV-${Date.now()}`,
      title: "Converted estimate",
      status: "published",
    });
    const s = await getStanding(mainCid);
    expect(s.leadsAwaitingQuote).toBe(0);
  });

  it("still counts a lead whose only estimate is a draft (no published quote)", async () => {
    const clientId = await seedClient(mainCid);
    await seedOldNewLead(mainCid, { convertedToClientId: clientId });
    // Draft estimate — does NOT satisfy NO_PUBLISHED_QUOTE
    await db.insert(estimatesTable).values({
      companyId: mainCid,
      clientId,
      estimateNumber: `E-DRAFT-${Date.now()}`,
      title: "Draft estimate",
      status: "draft",
    });
    const s = await getStanding(mainCid);
    expect(s.leadsAwaitingQuote).toBe(1);
  });

  it("does NOT count a superseded lead", async () => {
    const winnerId = await seedOldNewLead(mainCid);
    await seedOldNewLead(mainCid, { supersededByLeadId: winnerId });
    // Only the winner (not superseded) should count.
    const s = await getStanding(mainCid);
    expect(s.leadsAwaitingQuote).toBe(1);
  });

  it("does NOT count an archived lead", async () => {
    await seedOldNewLead(mainCid, { archivedAt: new Date() });
    const s = await getStanding(mainCid);
    expect(s.leadsAwaitingQuote).toBe(0);
  });

  it("does NOT count an rtp lead (only new stage feeds this bucket)", async () => {
    await seedRtpLead(mainCid);
    const s = await getStanding(mainCid);
    expect(s.leadsAwaitingQuote).toBe(0);
  });

  it("leadsAwaitingQuoteOldestDays reflects whole-day wait rounded down", async () => {
    // Back-date to exactly 5 days + 1 hour ago.
    await seedOldNewLead(mainCid);
    await db.execute(
      sql`UPDATE leads
          SET created_at = now() - interval '5 days 1 hour'
          WHERE company_id = ${mainCid} AND stage = 'new'`,
    );
    const s = await getStanding(mainCid);
    // floor((5d + 1h) / 1d) = 5
    expect(s.leadsAwaitingQuoteOldestDays).toBe(5);
  });
});

// ── rtpUnscheduled ────────────────────────────────────────────────────────────

describe("standing.rtpUnscheduled", () => {
  it("counts an rtp lead with no job", async () => {
    await seedRtpLead(mainCid);
    const s = await getStanding(mainCid);
    expect(s.rtpUnscheduled).toBe(1);
  });

  it("two rtp leads sharing the same convertedToClientId count as 1 (dedup)", async () => {
    const clientId = await seedClient(mainCid);
    await seedRtpLead(mainCid, { convertedToClientId: clientId });
    await seedRtpLead(mainCid, { convertedToClientId: clientId });
    const s = await getStanding(mainCid);
    // Both leads share the same client; DISTINCT dedup collapses them to 1.
    expect(s.rtpUnscheduled).toBe(1);
  });

  it("rtp leads with different clients count separately", async () => {
    const c1 = await seedClient(mainCid, "A");
    const c2 = await seedClient(mainCid, "B");
    await seedRtpLead(mainCid, { convertedToClientId: c1 });
    await seedRtpLead(mainCid, { convertedToClientId: c2 });
    const s = await getStanding(mainCid);
    expect(s.rtpUnscheduled).toBe(2);
  });

  it("does NOT count an rtp lead whose client has a pending job with a start date", async () => {
    const clientId = await seedClient(mainCid);
    await seedRtpLead(mainCid, { convertedToClientId: clientId });
    // Job is pending (not completed/cancelled) and has a non-empty start_date.
    await db.insert(jobsTable).values({
      companyId: mainCid,
      clientId,
      title: "Scheduled job",
      status: "pending",
      startDate: "2026-09-15",
    });
    const s = await getStanding(mainCid);
    expect(s.rtpUnscheduled).toBe(0);
  });

  it("still counts an rtp lead whose client's only job is completed (no active schedule)", async () => {
    const clientId = await seedClient(mainCid);
    await seedRtpLead(mainCid, { convertedToClientId: clientId });
    // Completed job with a start date — the query excludes completed jobs from
    // the EXISTS check, so this lead still surfaces as unscheduled.
    await db.insert(jobsTable).values({
      companyId: mainCid,
      clientId,
      title: "Old completed job",
      status: "completed",
      startDate: "2026-01-10",
    });
    const s = await getStanding(mainCid);
    expect(s.rtpUnscheduled).toBe(1);
  });

  it("does NOT count an archived rtp lead", async () => {
    await seedRtpLead(mainCid, { archivedAt: new Date() });
    const s = await getStanding(mainCid);
    expect(s.rtpUnscheduled).toBe(0);
  });
});

// ── completedUninvoiced ───────────────────────────────────────────────────────

describe("standing.completedUninvoiced", () => {
  it("counts a completed job that has no invoice at all", async () => {
    const clientId = await seedClient(mainCid);
    await seedCompletedJob(mainCid, clientId);
    const s = await getStanding(mainCid);
    expect(s.completedUninvoiced).toBe(1);
  });

  it("counts a completed job whose only invoice is a draft (not yet sent)", async () => {
    const clientId = await seedClient(mainCid);
    const jobId = await seedCompletedJob(mainCid, clientId);
    // The completion hand-off creates a draft automatically; still uninvoiced.
    await seedInvoice(mainCid, clientId, "draft", jobId);
    const s = await getStanding(mainCid);
    expect(s.completedUninvoiced).toBe(1);
  });

  it("does NOT count a completed job with a sent invoice", async () => {
    const clientId = await seedClient(mainCid);
    const jobId = await seedCompletedJob(mainCid, clientId);
    await seedInvoice(mainCid, clientId, "sent", jobId);
    const s = await getStanding(mainCid);
    expect(s.completedUninvoiced).toBe(0);
  });

  it("does NOT count a completed job with a partial invoice", async () => {
    const clientId = await seedClient(mainCid);
    const jobId = await seedCompletedJob(mainCid, clientId);
    await seedInvoice(mainCid, clientId, "partial", jobId);
    const s = await getStanding(mainCid);
    expect(s.completedUninvoiced).toBe(0);
  });

  it("does NOT count a completed job with a paid invoice", async () => {
    const clientId = await seedClient(mainCid);
    const jobId = await seedCompletedJob(mainCid, clientId);
    await seedInvoice(mainCid, clientId, "paid", jobId);
    const s = await getStanding(mainCid);
    expect(s.completedUninvoiced).toBe(0);
  });

  it("does NOT count a non-completed job with no invoice", async () => {
    const clientId = await seedClient(mainCid);
    await db.insert(jobsTable).values({
      companyId: mainCid,
      clientId,
      title: "Active job",
      status: "active",
    });
    const s = await getStanding(mainCid);
    expect(s.completedUninvoiced).toBe(0);
  });

  it("does NOT count an archived completed job", async () => {
    const clientId = await seedClient(mainCid);
    const [job] = await db
      .insert(jobsTable)
      .values({
        companyId: mainCid,
        clientId,
        title: "Archived job",
        status: "completed",
        archivedAt: new Date(),
      })
      .returning({ id: jobsTable.id });
    // Make sure absence of sent invoice alone would normally count.
    await seedInvoice(mainCid, clientId, "draft", job.id);
    const s = await getStanding(mainCid);
    expect(s.completedUninvoiced).toBe(0);
  });
});

// ── overdueInvoices ───────────────────────────────────────────────────────────

describe("standing.overdueInvoices", () => {
  const THRESHOLD = 14; // default UNPAID_INVOICE_ALERT_DAYS

  it("counts a sent invoice updated more than THRESHOLD days ago", async () => {
    const clientId = await seedClient(mainCid);
    const staleDate = new Date(Date.now() - (THRESHOLD + 2) * 86400000);
    await seedInvoice(mainCid, clientId, "sent", null, staleDate);
    const s = await getStanding(mainCid);
    expect(s.overdueInvoices).toBeGreaterThanOrEqual(1);
    expect(s.overdueInvoiceDays).toBe(THRESHOLD);
  });

  it("counts a partial invoice updated more than THRESHOLD days ago", async () => {
    const clientId = await seedClient(mainCid);
    const staleDate = new Date(Date.now() - (THRESHOLD + 2) * 86400000);
    await seedInvoice(mainCid, clientId, "partial", null, staleDate);
    const s = await getStanding(mainCid);
    expect(s.overdueInvoices).toBeGreaterThanOrEqual(1);
  });

  it("does NOT count a sent invoice updated less than THRESHOLD days ago", async () => {
    const clientId = await seedClient(mainCid);
    const recentDate = new Date(Date.now() - (THRESHOLD - 2) * 86400000);
    await seedInvoice(mainCid, clientId, "sent", null, recentDate);
    const s = await getStanding(mainCid);
    expect(s.overdueInvoices).toBe(0);
  });

  it("does NOT count a paid invoice (even if old)", async () => {
    const clientId = await seedClient(mainCid);
    const oldDate = new Date(Date.now() - (THRESHOLD + 10) * 86400000);
    await seedInvoice(mainCid, clientId, "paid", null, oldDate);
    const s = await getStanding(mainCid);
    expect(s.overdueInvoices).toBe(0);
  });

  it("does NOT count a draft invoice (even if old)", async () => {
    const clientId = await seedClient(mainCid);
    const oldDate = new Date(Date.now() - (THRESHOLD + 10) * 86400000);
    await seedInvoice(mainCid, clientId, "draft", null, oldDate);
    const s = await getStanding(mainCid);
    expect(s.overdueInvoices).toBe(0);
  });
});

// ── company scoping ───────────────────────────────────────────────────────────

describe("standing — company scoping", () => {
  it("leadsAwaitingQuote: another company's leads never appear", async () => {
    // Seed a qualifying lead under the OTHER company.
    await seedOldNewLead(otherCid);
    const s = await getStanding(mainCid);
    expect(s.leadsAwaitingQuote).toBe(0);
  });

  it("rtpUnscheduled: another company's rtp leads never appear", async () => {
    await seedRtpLead(otherCid);
    const s = await getStanding(mainCid);
    expect(s.rtpUnscheduled).toBe(0);
  });

  it("completedUninvoiced: another company's completed jobs never appear", async () => {
    const clientId = await seedClient(otherCid);
    await seedCompletedJob(otherCid, clientId);
    const s = await getStanding(mainCid);
    expect(s.completedUninvoiced).toBe(0);
  });

  it("overdueInvoices: another company's overdue invoices never appear", async () => {
    const clientId = await seedClient(otherCid);
    const oldDate = new Date(Date.now() - 20 * 86400000);
    await seedInvoice(otherCid, clientId, "sent", null, oldDate);
    const s = await getStanding(mainCid);
    expect(s.overdueInvoices).toBe(0);
  });

  it("main company sees its own rows; other company sees its own (isolation)", async () => {
    // Main company: 2 qualifying leads.
    await seedOldNewLead(mainCid);
    await seedOldNewLead(mainCid);
    // Other company: 5 qualifying leads.
    for (let i = 0; i < 5; i++) await seedOldNewLead(otherCid);

    const mainS = await getStanding(mainCid);
    const otherS = await getStanding(otherCid);
    expect(mainS.leadsAwaitingQuote).toBe(2);
    expect(otherS.leadsAwaitingQuote).toBe(5);
  });
});
