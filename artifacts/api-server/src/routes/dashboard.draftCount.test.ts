import { describe, it, expect, beforeEach, vi } from "vitest";
import express, { type Express, type Request, type Response, type NextFunction } from "express";
import request from "supertest";

vi.mock("@workspace/db", async () => {
  const actual = await vi.importActual<typeof import("@workspace/db")>("@workspace/db");
  const { mockDb } = await import("../test/dbMock");
  return { ...actual, db: mockDb };
});

// dashboard.ts imports formatJob from ./jobs, which pulls in Google Drive +
// Outlook side-effects at import time. None of that runs for GET /dashboard,
// but stub the modules so importing the router never touches real clients.
vi.mock("../lib/googleDrive", () => ({
  getJobFolderId: vi.fn(async () => "folder-id"),
  uploadFileToJobFolder: vi.fn(async () => ({ driveFileId: "drive-id", webViewLink: "" })),
  findFileInFolder: vi.fn(async () => null),
  listFilesInFolderByPattern: vi.fn(async () => []),
  deleteFileFromDrive: vi.fn(async () => undefined),
  downloadFileFromDrive: vi.fn(async () => ({ stream: { getReader: () => ({ read: async () => ({ done: true, value: undefined }) }) } })),
}));
vi.mock("../lib/outlookClient", () => ({
  sendOutlookEmail: vi.fn(async () => undefined),
}));

import { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import dashboardRouter from "./dashboard";
import { estimatesTable } from "@workspace/db";
import { queueDbResults, resetDbQueue, dbOperations } from "../test/dbMock";

const pgDialect = new PgDialect();
const COMPANY_ID = 42;

function buildApp(): Express {
  const app = express();
  app.use(express.json());
  app.use((req: Request, _res: Response, next: NextFunction) => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (req as any).user = { id: 1, companyId: COMPANY_ID };
    next();
  });
  app.use(dashboardRouter);
  return app;
}

// GET /dashboard fires 11 parallel queries, then a standalone company-
// thresholds select (#12), then a second Promise.all with 12 "standing"
// queries (8 current-period + 4 previous-period for trend arrows).
// With empty schedule rows the two revenue IIFEs short-circuit (no second
// job-values select), so the shift order matches the Promise.all array orders:
//   1 clients, 2 activeJobs, 3 pendingEstimates, 4 outstandingInvoices,
//   5 revenue-this-month schedule rows, 6 revenue-last-month schedule rows,
//   7 jobsByStatus, 8 recentJobs, 9 upcomingSchedule,
//   10 draftCount, 11 missingTaxForms (admin caller),
//   12 companyThresholds (standalone await),
//   13 leadsAwaitingQuote, 14 rtpUnscheduled, 15 completedUninvoiced,
//   16 overdueInvoices, 17 avgLeadToQuote, 18 avgLeadToSigned,
//   19 avgSignedToStart, 20 avgInvoiceToPaid,
//   21 prevAvgLeadToQuote, 22 prevAvgLeadToSigned,
//   23 prevAvgSignedToStart, 24 prevAvgInvoiceToPaid.
function queueDashboardResults(draftCount: number, standing?: Partial<{
  awaitingCount: number; awaitingOldest: string | null;
  awaitingQuoteDays: number; overdueDays: number;
  rtpUnscheduled: number; completedUninvoiced: number; overdueInvoices: number;
  avgLeadToQuote: number | string | null; avgLeadToSigned: number | string | null;
  signedToStartRows: { from: unknown; to: unknown }[];
  invoiceToPaidRows: { from: unknown; to: unknown }[];
  prevAvgLeadToQuote: number | string | null; prevAvgLeadToSigned: number | string | null;
  prevSignedToStartRows: { from: unknown; to: unknown }[];
  prevInvoiceToPaidRows: { from: unknown; to: unknown }[];
}>) {
  const s = standing ?? {};
  queueDbResults(
    [{ count: 0 }], // clients
    [{ count: 0 }], // active jobs (scheduled leads)
    [{ count: 0 }], // pending estimates (new leads)
    [{ total: 0 }], // outstanding invoices
    [], // revenue this month — schedule rows (empty → no follow-up select)
    [], // revenue last month — schedule rows (empty → no follow-up select)
    [], // jobs by status
    [], // recent jobs
    [], // upcoming schedule
    [{ count: draftCount }], // draft count
    [{ count: 0 }], // missing tax forms
    [{ awaitingQuoteDays: s.awaitingQuoteDays ?? 2, overdueInvoiceDays: s.overdueDays ?? 14 }], // company thresholds
    [{ count: s.awaitingCount ?? 0, oldest: s.awaitingOldest ?? null }], // standing: leads awaiting quote
    [{ count: s.rtpUnscheduled ?? 0 }], // standing: rtp unscheduled
    [{ count: s.completedUninvoiced ?? 0 }], // standing: completed uninvoiced
    [{ count: s.overdueInvoices ?? 0 }], // standing: overdue invoices
    [{ avg: s.avgLeadToQuote ?? null }], // standing: avg lead → first quote
    [{ avg: s.avgLeadToSigned ?? null }], // standing: avg lead → signed
    s.signedToStartRows ?? [], // standing: signed → start date pairs (JS-side avg)
    s.invoiceToPaidRows ?? [], // standing: invoice created → paid pairs (JS-side avg)
    [{ avg: s.prevAvgLeadToQuote ?? null }], // prev-period: avg lead → first quote
    [{ avg: s.prevAvgLeadToSigned ?? null }], // prev-period: avg lead → signed
    s.prevSignedToStartRows ?? [], // prev-period: signed → start date pairs
    s.prevInvoiceToPaidRows ?? [], // prev-period: invoice → paid pairs
  );
}

// The draftCount query is the only select on estimatesTable in this route.
function renderDraftCountWhere(): { sql: string; params: unknown[] } {
  const op = dbOperations.find((o) => o.method === "select" && o.table === estimatesTable);
  const where = op?.whereArgs?.[0];
  if (!(where instanceof SQL)) {
    throw new Error("No SQL where() captured for the estimates draft-count select");
  }
  const q = pgDialect.sqlToQuery(where);
  return { sql: q.sql, params: q.params as unknown[] };
}

// --- SQL-predicate simulation -----------------------------------------------
// The dbMock never executes SQL, so to pin the *behavior* of the predicate
// (which rows count) we extract the status literal and LIKE patterns from the
// rendered where-clause and evaluate them against fixture rows with SQL LIKE
// semantics. If a future change drops one of the markers (or the draft-status
// filter), the extraction changes and the row expectations below fail.
function sqlLikeToRegExp(pattern: string): RegExp {
  // Escape regex metacharacters, then translate SQL wildcards.
  const escaped = pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp("^" + escaped.replace(/%/g, "[\\s\\S]*").replace(/_/g, "[\\s\\S]") + "$");
}

function buildPredicate(whereSql: string) {
  const statusMatch = whereSql.match(/"status" = '([^']+)'/);
  if (!statusMatch) throw new Error("draft-count predicate no longer filters on a status literal");
  const status = statusMatch[1];
  const likePatterns = [...whereSql.matchAll(/LIKE '([^']+)'/g)].map((m) => sqlLikeToRegExp(m[1]));
  if (likePatterns.length === 0) throw new Error("draft-count predicate no longer matches notes markers");
  // OR semantics: a row counts once if its status matches and ANY marker
  // pattern matches its notes.
  return (row: { status: string; notes: string | null }) =>
    row.status === status && row.notes != null && likePatterns.some((re) => re.test(row.notes as string));
}

describe("GET /dashboard — standing", () => {
  let app: Express;

  beforeEach(() => {
    resetDbQueue();
    dbOperations.length = 0;
    app = buildApp();
  });

  it("returns the where-we-stand counts and pipeline averages (rounded to 1 decimal)", async () => {
    // 5 days + 1 hour ago → floors to 5 whole days waiting.
    const oldest = new Date(Date.now() - 5 * 86400000 - 3600000).toISOString();
    queueDashboardResults(0, {
      awaitingCount: 3,
      awaitingOldest: oldest,
      rtpUnscheduled: 2,
      completedUninvoiced: 1,
      overdueInvoices: 4,
      avgLeadToQuote: 1.84,
      // Postgres returns numerics as strings — round1 must coerce.
      avgLeadToSigned: "6.25",
      signedToStartRows: [
        // 12 whole days signed → start.
        { from: "2026-08-03T00:00:00.000Z", to: "2026-08-15" },
        // Legacy garbage dates must be skipped, never throw/500.
        { from: "2026-08-03T00:00:00.000Z", to: "2024-02-31" },
        { from: "2026-08-03T00:00:00.000Z", to: "sometime in fall" },
      ],
      invoiceToPaidRows: [],
      // Previous-period data for trend arrows.
      prevAvgLeadToQuote: 3.0,
      prevAvgLeadToSigned: "8.0",
      prevSignedToStartRows: [{ from: "2026-05-01T00:00:00.000Z", to: "2026-05-15" }],
      prevInvoiceToPaidRows: [],
    });
    const res = await request(app).get("/dashboard");
    expect(res.status).toBe(200);
    expect(res.body.standing).toEqual({
      leadsAwaitingQuote: 3,
      leadsAwaitingQuoteOldestDays: 5,
      awaitingQuoteDays: 2, // company default
      rtpUnscheduled: 2,
      completedUninvoiced: 1,
      overdueInvoices: 4,
      overdueInvoiceDays: 14, // company default
      avgLeadToQuoteDays: 1.8,
      avgLeadToSignedDays: 6.3,
      avgSignedToStartDays: 12,
      avgInvoiceToPaidDays: null,
      prevAvgLeadToQuoteDays: 3,
      prevAvgLeadToSignedDays: 8,
      prevAvgSignedToStartDays: 14,
      prevAvgInvoiceToPaidDays: null,
    });
  });

  it("returns zeroed counts and null averages when nothing is behind", async () => {
    queueDashboardResults(0);
    const res = await request(app).get("/dashboard");
    expect(res.status).toBe(200);
    expect(res.body.standing.leadsAwaitingQuote).toBe(0);
    expect(res.body.standing.leadsAwaitingQuoteOldestDays).toBeNull();
    expect(res.body.standing.avgLeadToQuoteDays).toBeNull();
  });
});

describe("GET /dashboard — draftCount", () => {
  let app: Express;

  beforeEach(() => {
    resetDbQueue();
    dbOperations.length = 0;
    app = buildApp();
  });

  it("returns the server-side draft count and scopes it to the caller's company", async () => {
    queueDashboardResults(3);
    const res = await request(app).get("/dashboard");
    expect(res.status).toBe(200);
    expect(res.body.draftCount).toBe(3);

    const { sql, params } = renderDraftCountWhere();
    expect(sql).toContain('"company_id"');
    expect(params).toContain(COMPANY_ID);
  });

  it("predicate counts customer-request drafts, admin quote-builder drafts, both-marker drafts once, and nothing else", async () => {
    queueDashboardResults(0);
    const res = await request(app).get("/dashboard");
    expect(res.status).toBe(200);

    const { sql } = renderDraftCountWhere();
    // Guardrails on the raw SQL shape: draft-only status, OR'd markers.
    expect(sql).toContain("= 'draft'");
    expect(sql).toContain('"_customerRequest":true');
    expect(sql).toContain('"_quoteData":true');
    expect(sql).toMatch(/LIKE[^)]*OR[^)]*LIKE/);

    const matches = buildPredicate(sql);

    // Customer-request draft (only marker) counts.
    expect(matches({ status: "draft", notes: '{"_customerRequest":true,"name":"Jane"}' })).toBe(true);
    // Admin quote-builder draft (only marker) counts.
    expect(matches({ status: "draft", notes: '{"_quoteData":true,"scope":"patio"}' })).toBe(true);
    // A draft carrying BOTH markers is one row → count(*) counts it once.
    const rows = [
      { status: "draft", notes: '{"_customerRequest":true,"_quoteData":true}' },
      { status: "draft", notes: '{"_customerRequest":true}' },
      { status: "draft", notes: '{"_quoteData":true}' },
    ];
    expect(rows.filter(matches).length).toBe(3);

    // Non-draft statuses are excluded even with markers.
    expect(matches({ status: "pending", notes: '{"_customerRequest":true}' })).toBe(false);
    expect(matches({ status: "published", notes: '{"_quoteData":true}' })).toBe(false);
    // Unmarked drafts are excluded.
    expect(matches({ status: "draft", notes: '{"scope":"just notes"}' })).toBe(false);
    expect(matches({ status: "draft", notes: null })).toBe(false);
    // Marker must be the exact JSON flag, not a false-y variant.
    expect(matches({ status: "draft", notes: '{"_quoteData":false}' })).toBe(false);
  });
});
