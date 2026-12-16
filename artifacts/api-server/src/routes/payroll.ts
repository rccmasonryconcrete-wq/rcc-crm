import { Router, type IRouter, type Request, type Response, type NextFunction } from "express";
import { z } from "zod";
import { db, workersTable, payrollRunsTable, jobsTable, leadsTable, leadAssignmentsTable, timeEntriesTable, timesheetApprovalsTable } from "@workspace/db";
import { eq, and, desc, sql, isNull, inArray } from "drizzle-orm";
import { validateBody } from "../lib/validateBody";
import {
  calculateW2Payroll,
  calculate1099Payroll,
  IL_STATE_TAX_PERCENT,
  SOCIAL_SECURITY_PERCENT,
  MEDICARE_PERCENT,
} from "../lib/payrollTax";
import { generatePayrollPdf } from "../lib/payrollPdf";
import { uploadFileToPayrollFolder } from "../lib/googleDrive";
import {
  paidMinutes,
  splitOvertime,
  weeklyGross,
  isValidWeekStart,
  weekEndOf,
  easternWeekBoundsUtc,
} from "../lib/timesheets";
import { gte, lte, lt } from "drizzle-orm";

const router: IRouter = Router();

// Payroll is admin-only. Worker tokens (including PM/foreman) are
// rejected even if they know the URL. Mirrors the isAdmin pattern used
// in audit-log.ts / workers.ts / accounting.ts.
function isAdmin(req: Request): boolean {
  const id = req.user?.id ?? "";
  return !!req.user && !String(id).startsWith("worker:");
}

function requireAdmin(req: Request, res: Response, next: NextFunction) {
  if (!isAdmin(req)) {
    res.status(403).json({ error: "Admin access required" });
    return;
  }
  next();
}

// Scoped to this router's own paths: a bare router.use(requireAdmin) runs for
// EVERY request that reaches this router (all routers mount at /api), which
// locked foremen/PMs out of every route mounted after it.
router.use("/payroll", requireAdmin);

// Sanitize ONLY the worker-name segment of the receipt filename so the
// final file is literally `Payroll - {Worker Name} - {YYYY-MM-DD}.pdf`
// (spec format). We strip Drive/filesystem-unsafe characters and
// collapse whitespace, but preserve interior spaces and hyphens.
function sanitizeWorkerName(name: string): string {
  const cleaned = name
    // Replace anything not letters/digits/space/hyphen/underscore with a space.
    .replace(/[^\p{L}\p{N}\s_-]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned.slice(0, 80) || "Worker";
}

const W2RunBody = z.object({
  workerId: z.number().int().positive(),
  hours: z.coerce.number().positive(),
  // Optional per-run hourly rate override. Defaults to the worker's
  // profile rate when omitted. Lets the office adjust pay for overtime,
  // one-off rate bumps, etc. without editing the profile.
  hourlyRate: z.coerce.number().positive().optional(),
  payDate: z.string().min(1).optional(),
  notes: z.string().nullish(),
});

const Contractor1099RunBody = z.object({
  workerId: z.number().int().positive(),
  jobId: z.number().int().positive(),
  gross: z.coerce.number().positive(),
  payDate: z.string().min(1).optional(),
  notes: z.string().nullish(),
});

// Worker list for the payroll UI. Includes the new payroll-specific
// fields so the UI can compute previews client-side. For 1099
// contractors, also returns the list of that worker's jobs that have
// **not yet** been paid out — so the dialog can pick from "their"
// unpaid jobs only (per task spec) instead of every job in the system.
router.get("/payroll/workers", async (req, res) => {
  try {
    const companyId = req.user?.companyId;
    if (!companyId) return void res.status(401).json({ error: "No company context" });

    const workers = await db
      .select({
        id: workersTable.id,
        name: workersTable.name,
        email: workersTable.email,
        status: workersTable.status,
        classification: workersTable.classification,
        hourlyRate: workersTable.hourlyRate,
        federalWithholdingPercent: workersTable.federalWithholdingPercent,
        // Surface tax-form presence so the payroll UI can warn admins
        // before they cut a check for a worker who's still missing a
        // W-4 (W2) or W-9 (1099). We intentionally don't expose the
        // drive file id here — payroll only needs to know whether the
        // form exists; viewing/replacing happens on the workers page.
        taxFormKind: workersTable.taxFormKind,
        taxFormUploadedAt: workersTable.taxFormUploadedAt,
      })
      .from(workersTable)
      .where(eq(workersTable.companyId, companyId))
      .orderBy(workersTable.name);

    // For 1099 workers: a job is "theirs" when there is a lead in the
    // same company assigned to the worker (`leads.assignedWorkerId`)
    // pointing at the same client as the job — this is how the worker
    // portal already maps workers to work (see `/worker-portal/leads`).
    // We then exclude any (worker, job) pair that already has a 1099
    // payroll run. The unique partial index on payroll_runs guarantees
    // at most one 1099 run per (company, worker, job), so the LEFT JOIN
    // here is correct.
    const c1099Ids = workers.filter(w => w.classification === "1099").map(w => w.id);
    const unpaidByWorker = new Map<number, { id: number; title: string; totalValue: string | null }[]>();
    if (c1099Ids.length > 0) {
      const rows = await db
        .select({
          workerId: leadsTable.assignedWorkerId,
          id: jobsTable.id,
          title: jobsTable.title,
          totalValue: jobsTable.totalValue,
          paidRunId: payrollRunsTable.id,
        })
        .from(leadsTable)
        .innerJoin(
          jobsTable,
          and(
            eq(jobsTable.companyId, leadsTable.companyId),
            eq(jobsTable.clientId, leadsTable.convertedToClientId),
          ),
        )
        .leftJoin(
          payrollRunsTable,
          and(
            eq(payrollRunsTable.jobId, jobsTable.id),
            eq(payrollRunsTable.workerId, leadsTable.assignedWorkerId),
            eq(payrollRunsTable.classification, "1099"),
          ),
        )
        .where(and(
          eq(leadsTable.companyId, companyId),
          // `inArray` lets drizzle bind the JS array as a single
          // parameterized list; the previous `ANY(${arr})` form
          // expanded into a tuple ("op ANY/ALL (array) requires array
          // on right side" 42809) once there were 2+ ids.
          inArray(leadsTable.assignedWorkerId, c1099Ids),
          isNull(leadsTable.supersededByLeadId),
        ));
      const seen = new Set<string>();
      for (const r of rows) {
        if (r.paidRunId != null || r.workerId == null) continue;
        // A single worker may have multiple leads against the same
        // client — dedupe (worker, job) pairs so the dropdown doesn't
        // show the same job twice.
        const key = `${r.workerId}:${r.id}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const list = unpaidByWorker.get(r.workerId) ?? [];
        list.push({ id: r.id, title: r.title, totalValue: r.totalValue });
        unpaidByWorker.set(r.workerId, list);
      }
    }

    const enriched = workers.map(w => ({
      ...w,
      unpaidJobs: w.classification === "1099" ? (unpaidByWorker.get(w.id) ?? []) : [],
    }));
    res.json(enriched);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to fetch workers" });
  }
});

// Pagination + date-range query params for the runs list. Page-based
// with an `asOf` snapshot so concurrent inserts don't shift offsets
// mid-session (the first page captures asOf=now and subsequent pages
// reuse it). `from`/`to` are inclusive YYYY-MM-DD filters on `payDate`.
// Sort is (payDate DESC, createdAt DESC, id DESC) — `id` is the final
// tiebreaker so page boundaries are stable even when two runs share a
// payDate + createdAt.
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const ListRunsQuery = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(200).default(50),
  from: z.string().regex(DATE_RE).optional(),
  to: z.string().regex(DATE_RE).optional(),
  workerId: z.coerce.number().int().positive().optional(),
  classification: z.enum(["w2", "1099"]).optional(),
  asOf: z.string().datetime().optional(),
});

router.get("/payroll/runs", async (req, res) => {
  try {
    const companyId = req.user?.companyId;
    if (!companyId) return void res.status(401).json({ error: "No company context" });

    const parsed = ListRunsQuery.safeParse(req.query);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message ?? "Invalid query" });
      return;
    }
    const { page, pageSize, from, to, workerId, classification } = parsed.data;
    // Snapshot bound: first request gets `now`; FE echoes it back on
    // subsequent pages so newly-created runs don't slide rows between
    // pages.
    const asOf = parsed.data.asOf ?? new Date().toISOString();

    const conditions = [
      eq(payrollRunsTable.companyId, companyId),
      // History shows finalized runs only; drafts live in the Drafts tab.
      eq(payrollRunsTable.status, "published"),
      sql`${payrollRunsTable.createdAt} <= ${asOf}`,
    ];
    if (from) conditions.push(sql`${payrollRunsTable.payDate} >= ${from}`);
    if (to) conditions.push(sql`${payrollRunsTable.payDate} <= ${to}`);
    if (workerId) conditions.push(eq(payrollRunsTable.workerId, workerId));
    if (classification) conditions.push(eq(payrollRunsTable.classification, classification));
    const whereClause = and(...conditions);

    const [{ total }] = await db
      .select({ total: sql<string>`COUNT(*)` })
      .from(payrollRunsTable)
      .where(whereClause);

    const rows = await db
      .select({
        id: payrollRunsTable.id,
        workerId: payrollRunsTable.workerId,
        workerName: workersTable.name,
        classification: payrollRunsTable.classification,
        jobId: payrollRunsTable.jobId,
        jobTitle: jobsTable.title,
        hours: payrollRunsTable.hours,
        hourlyRate: payrollRunsTable.hourlyRate,
        gross: payrollRunsTable.gross,
        federalWithholdingPercent: payrollRunsTable.federalWithholdingPercent,
        federalAmount: payrollRunsTable.federalAmount,
        stateAmount: payrollRunsTable.stateAmount,
        socialSecurityAmount: payrollRunsTable.socialSecurityAmount,
        medicareAmount: payrollRunsTable.medicareAmount,
        net: payrollRunsTable.net,
        notes: payrollRunsTable.notes,
        driveFileId: payrollRunsTable.driveFileId,
        driveWebViewLink: payrollRunsTable.driveWebViewLink,
        payDate: payrollRunsTable.payDate,
        createdAt: payrollRunsTable.createdAt,
      })
      .from(payrollRunsTable)
      .leftJoin(workersTable, eq(workersTable.id, payrollRunsTable.workerId))
      .leftJoin(jobsTable, eq(jobsTable.id, payrollRunsTable.jobId))
      .where(whereClause)
      .orderBy(desc(payrollRunsTable.payDate), desc(payrollRunsTable.createdAt), desc(payrollRunsTable.id))
      .limit(pageSize)
      .offset((page - 1) * pageSize);

    const totalNum = Number(total ?? 0);
    res.json({
      rows,
      total: totalNum,
      page,
      pageSize,
      hasMore: page * pageSize < totalNum,
      asOf,
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to fetch payroll runs" });
  }
});

// Thrown when the Drive upload fails so the route handler can map it
// to an HTTP 502 (the run was NOT persisted — the paper-trail
// requirement means we never save an orphan run).
class PayrollDriveError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PayrollDriveError";
  }
}

// Helper: render the PDF, upload it to the Payroll/ Drive folder, and
// only on successful upload insert the DB row. The Drive upload is
// REQUIRED — if it fails the function throws PayrollDriveError and no
// DB record is written.
async function persistRun(opts: {
  companyId: number;
  workerId: number;
  workerName: string;
  workerEmail: string;
  classification: "w2" | "1099";
  jobId: number | null;
  jobTitle: string | null;
  jobRccNumber: string | null;
  hours: number | null;
  hourlyRate: number | null;
  gross: number;
  federalPercent: number;
  federalAmount: number;
  stateAmount: number;
  socialSecurityAmount: number;
  medicareAmount: number;
  totalDeductions: number;
  net: number;
  payDate: string;
  notes: string | null;
}) {
  // Task requirement: every payroll run must be saved AND uploaded to
  // the Payroll/ Drive folder. Generate the PDF + upload FIRST and only
  // insert the DB row on success — that way the API never persists an
  // orphan run without its paper-trail receipt. On failure we throw a
  // `PayrollDriveError` and the route translates it to a 502 so the
  // user can retry.
  const pdfBuf = await generatePayrollPdf({
    companyId: opts.companyId,
    workerName: opts.workerName,
    workerEmail: opts.workerEmail,
    classification: opts.classification,
    payDate: opts.payDate,
    jobTitle: opts.jobTitle,
    jobRccNumber: opts.jobRccNumber,
    hours: opts.hours,
    hourlyRate: opts.hourlyRate,
    gross: opts.gross,
    federalPercent: opts.federalPercent,
    federalAmount: opts.federalAmount,
    statePercent: opts.classification === "w2" ? IL_STATE_TAX_PERCENT : 0,
    stateAmount: opts.stateAmount,
    socialSecurityPercent: opts.classification === "w2" ? SOCIAL_SECURITY_PERCENT : 0,
    socialSecurityAmount: opts.socialSecurityAmount,
    medicarePercent: opts.classification === "w2" ? MEDICARE_PERCENT : 0,
    medicareAmount: opts.medicareAmount,
    totalDeductions: opts.totalDeductions,
    net: opts.net,
    notes: opts.notes,
  });
  const fileName = `Payroll - ${sanitizeWorkerName(opts.workerName)} - ${opts.payDate}.pdf`;
  let driveFileId: string;
  let driveWebViewLink: string | null;
  try {
    const uploaded = await uploadFileToPayrollFolder(opts.companyId, pdfBuf, fileName, "application/pdf");
    driveFileId = uploaded.driveFileId;
    driveWebViewLink = uploaded.webViewLink || null;
  } catch (err) {
    console.error("[payroll] Drive upload failed:", err);
    throw new PayrollDriveError(err instanceof Error ? err.message : "Drive upload failed");
  }

  const [row] = await db
    .insert(payrollRunsTable)
    .values({
      companyId: opts.companyId,
      workerId: opts.workerId,
      classification: opts.classification,
      jobId: opts.jobId,
      hours: opts.hours != null ? String(opts.hours) : null,
      hourlyRate: opts.hourlyRate != null ? String(opts.hourlyRate) : null,
      gross: String(opts.gross),
      federalWithholdingPercent: opts.classification === "w2" ? String(opts.federalPercent) : null,
      federalAmount: String(opts.federalAmount),
      stateAmount: String(opts.stateAmount),
      socialSecurityAmount: String(opts.socialSecurityAmount),
      medicareAmount: String(opts.medicareAmount),
      net: String(opts.net),
      notes: opts.notes,
      payDate: opts.payDate,
      driveFileId,
      driveWebViewLink,
    })
    .returning();
  return { row };
}

const handleW2Run: import("express").RequestHandler = async (req, res) => {
  try {
    const companyId = req.user?.companyId;
    if (!companyId) return void res.status(401).json({ error: "No company context" });

    const parsed = validateBody(req, res, W2RunBody);
    if (!parsed) return;

    const [worker] = await db
      .select()
      .from(workersTable)
      .where(and(eq(workersTable.id, parsed.workerId), eq(workersTable.companyId, companyId)));
    if (!worker) {
      res.status(404).json({ error: "Worker not found" });
      return;
    }
    if (worker.classification !== "w2") {
      res.status(400).json({ error: "Worker is not classified W2. Update their profile first." });
      return;
    }
    const hourlyRate = parsed.hourlyRate ?? Number(worker.hourlyRate ?? 0);
    if (!hourlyRate || hourlyRate <= 0) {
      res.status(400).json({ error: "Worker has no hourly rate on file. Set it on their profile first." });
      return;
    }
    const fedPct = Number(worker.federalWithholdingPercent ?? 0);
    if (fedPct < 0 || fedPct > 100) {
      res.status(400).json({ error: "Worker's federal withholding percent is invalid." });
      return;
    }

    const gross = Math.round(parsed.hours * hourlyRate * 100) / 100;
    const ded = calculateW2Payroll(gross, fedPct);
    const payDate = parsed.payDate ?? new Date().toISOString().slice(0, 10);

    const { row } = await persistRun({
      companyId,
      workerId: worker.id,
      workerName: worker.name,
      workerEmail: worker.email,
      classification: "w2",
      jobId: null,
      jobTitle: null,
      jobRccNumber: null,
      hours: parsed.hours,
      hourlyRate,
      gross: ded.gross,
      federalPercent: fedPct,
      federalAmount: ded.federalAmount,
      stateAmount: ded.stateAmount,
      socialSecurityAmount: ded.socialSecurityAmount,
      medicareAmount: ded.medicareAmount,
      totalDeductions: ded.totalDeductions,
      net: ded.net,
      payDate,
      notes: parsed.notes ?? null,
    });

    res.status(201).json({ run: row });
  } catch (err) {
    if (err instanceof PayrollDriveError) {
      res.status(502).json({ error: `Drive upload failed: ${err.message}. Run not saved — please retry.` });
      return;
    }
    console.error(err);
    res.status(500).json({ error: "Failed to create W2 payroll run" });
  }
};
router.post("/payroll/runs/w2", handleW2Run);

// ---------------------------------------------------------------------------
// Payroll DRAFTS. Draft runs (status = "draft") let the office review/edit
// W2 hours ahead of a pay period WITHOUT generating a PDF receipt. Drafts
// are seeded from the planned hours the office assigned to workers on their
// jobs, then edited and finally published (which generates the PDF and flips
// the row to "published" so it appears in history like any other run).
// ---------------------------------------------------------------------------

// List all draft runs for the company (newest first).
router.get("/payroll/drafts", async (req, res) => {
  try {
    const companyId = req.user?.companyId;
    if (!companyId) return void res.status(401).json({ error: "No company context" });

    const rows = await db
      .select({
        id: payrollRunsTable.id,
        workerId: payrollRunsTable.workerId,
        workerName: workersTable.name,
        classification: payrollRunsTable.classification,
        hours: payrollRunsTable.hours,
        hourlyRate: payrollRunsTable.hourlyRate,
        gross: payrollRunsTable.gross,
        federalWithholdingPercent: payrollRunsTable.federalWithholdingPercent,
        federalAmount: payrollRunsTable.federalAmount,
        stateAmount: payrollRunsTable.stateAmount,
        socialSecurityAmount: payrollRunsTable.socialSecurityAmount,
        medicareAmount: payrollRunsTable.medicareAmount,
        net: payrollRunsTable.net,
        notes: payrollRunsTable.notes,
        payDate: payrollRunsTable.payDate,
        createdAt: payrollRunsTable.createdAt,
      })
      .from(payrollRunsTable)
      .leftJoin(workersTable, eq(workersTable.id, payrollRunsTable.workerId))
      .where(and(eq(payrollRunsTable.companyId, companyId), eq(payrollRunsTable.status, "draft")))
      .orderBy(desc(payrollRunsTable.createdAt), desc(payrollRunsTable.id));

    res.json({ drafts: rows });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to fetch payroll drafts" });
  }
});

// Seed drafts from assigned W2 planned hours. Aggregates planned hours per
// W2 worker across all their lead assignments and creates one draft per
// worker that does not already have a draft. Reports any workers skipped
// because they lack a valid hourly rate / withholding percent.
router.post("/payroll/drafts/generate", async (req, res) => {
  try {
    const companyId = req.user?.companyId;
    if (!companyId) return void res.status(401).json({ error: "No company context" });

    const rows = await db
      .select({
        workerId: leadAssignmentsTable.workerId,
        workerName: workersTable.name,
        classification: workersTable.classification,
        hourlyRate: workersTable.hourlyRate,
        federalWithholdingPercent: workersTable.federalWithholdingPercent,
        plannedHours: leadAssignmentsTable.plannedHours,
      })
      .from(leadAssignmentsTable)
      .leftJoin(workersTable, eq(workersTable.id, leadAssignmentsTable.workerId))
      .where(and(
        eq(leadAssignmentsTable.companyId, companyId),
        eq(workersTable.classification, "w2"),
        sql`${leadAssignmentsTable.plannedHours} IS NOT NULL`,
        sql`${leadAssignmentsTable.plannedHours} > 0`,
      ));

    // Sum planned hours per worker.
    const byWorker = new Map<number, { name: string; hourlyRate: number; fedPct: number; hours: number }>();
    for (const r of rows) {
      const existing = byWorker.get(r.workerId) ?? {
        name: r.workerName ?? `Worker #${r.workerId}`,
        hourlyRate: Number(r.hourlyRate ?? 0),
        fedPct: Number(r.federalWithholdingPercent ?? 0),
        hours: 0,
      };
      existing.hours += Number(r.plannedHours ?? 0);
      byWorker.set(r.workerId, existing);
    }

    // Skip workers who already have an open draft.
    const existingDrafts = await db
      .select({ workerId: payrollRunsTable.workerId })
      .from(payrollRunsTable)
      .where(and(eq(payrollRunsTable.companyId, companyId), eq(payrollRunsTable.status, "draft")));
    const draftWorkerIds = new Set(existingDrafts.map((d) => d.workerId));

    const payDate = new Date().toISOString().slice(0, 10);
    const skipped: string[] = [];
    let created = 0;

    for (const [workerId, w] of byWorker.entries()) {
      if (draftWorkerIds.has(workerId)) continue;
      const hours = Math.round(w.hours * 100) / 100;
      if (!w.hourlyRate || w.hourlyRate <= 0 || w.fedPct < 0 || w.fedPct > 100 || hours <= 0) {
        skipped.push(w.name);
        continue;
      }
      const gross = Math.round(hours * w.hourlyRate * 100) / 100;
      const ded = calculateW2Payroll(gross, w.fedPct);
      await db.insert(payrollRunsTable).values({
        companyId,
        workerId,
        classification: "w2",
        jobId: null,
        hours: String(hours),
        hourlyRate: String(w.hourlyRate),
        gross: String(ded.gross),
        federalWithholdingPercent: String(w.fedPct),
        federalAmount: String(ded.federalAmount),
        stateAmount: String(ded.stateAmount),
        socialSecurityAmount: String(ded.socialSecurityAmount),
        medicareAmount: String(ded.medicareAmount),
        net: String(ded.net),
        status: "draft",
        payDate,
        driveFileId: null,
        driveWebViewLink: null,
      });
      created += 1;
    }

    res.json({ created, skipped });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to generate payroll drafts" });
  }
});


// ---------------------------------------------------------------------------
// Timesheet → payroll pre-fill (task #566). Reads APPROVED worker-weeks in a
// pay period and turns them into W2 draft runs, so office no longer types
// hours from memory. Overtime is split per FLSA week (over 40h at 1.5x the
// worker's base rate) and the draft's gross reflects that split; the draft
// stays editable (manual override) and publishing works exactly like any
// other draft. The created run links back to the period it covered via
// timesheet_period_start/end.
// ---------------------------------------------------------------------------

const TimesheetHoursQuery = z.object({
  weekStart: z.string().min(1),
  weeks: z.coerce.number().int().min(1).max(6).default(1),
  workerId: z.coerce.number().int().positive().optional(),
});

// Preview endpoint: approved regular/OT hours per W2 worker for the pay
// period starting at `weekStart` (a Sunday) and spanning `weeks` weeks.
router.get("/payroll/timesheet-hours", async (req, res) => {
  try {
    const companyId = req.user?.companyId;
    if (!companyId) return void res.status(401).json({ error: "No company context" });
    const parsed = TimesheetHoursQuery.safeParse(req.query);
    if (!parsed.success) return void res.status(400).json({ error: parsed.error.issues[0]?.message ?? "Invalid query" });
    const { weekStart, weeks, workerId } = parsed.data;
    if (!isValidWeekStart(weekStart)) {
      return void res.status(400).json({ error: "weekStart must be a Sunday in YYYY-MM-DD format" });
    }
    const summary = await computeApprovedTimesheetHours(companyId, weekStart, weeks, workerId);
    res.json(summary);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to load timesheet hours" });
  }
});

interface ApprovedWorkerHours {
  workerId: number;
  weeks: { weekStart: string; regularHours: number; overtimeHours: number }[];
  regularHours: number;
  overtimeHours: number;
  totalHours: number;
}

function periodWeekStarts(weekStart: string, weeks: number): string[] {
  const starts: string[] = [];
  for (let i = 0; i < weeks; i++) {
    const d = new Date(`${weekStart}T12:00:00Z`);
    d.setUTCDate(d.getUTCDate() + i * 7);
    starts.push(d.toISOString().slice(0, 10));
  }
  return starts;
}

async function computeApprovedTimesheetHours(
  companyId: number,
  weekStart: string,
  weeks: number,
  workerId?: number,
): Promise<{ periodStart: string; periodEnd: string; workers: ApprovedWorkerHours[] }> {
  const starts = periodWeekStarts(weekStart, weeks);
  const periodEnd = weekEndOf(starts[starts.length - 1]);

  const approvalConds = [
    eq(timesheetApprovalsTable.companyId, companyId),
    gte(timesheetApprovalsTable.weekStart, weekStart),
    lte(timesheetApprovalsTable.weekStart, starts[starts.length - 1]),
  ];
  if (workerId) approvalConds.push(eq(timesheetApprovalsTable.workerId, workerId));
  const approvals = await db
    .select()
    .from(timesheetApprovalsTable)
    .where(and(...approvalConds));

  const byWorker = new Map<number, ApprovedWorkerHours>();
  for (const approval of approvals) {
    if (!starts.includes(approval.weekStart)) continue;
    const bounds = easternWeekBoundsUtc(approval.weekStart);
    const entries = await db
      .select()
      .from(timeEntriesTable)
      .where(and(
        eq(timeEntriesTable.companyId, companyId),
        eq(timeEntriesTable.workerId, approval.workerId),
        gte(timeEntriesTable.clockInAt, bounds.start),
        lt(timeEntriesTable.clockInAt, bounds.end),
      ));
    const totalMinutes = entries.reduce((sum, e) => sum + paidMinutes(e), 0);
    const split = splitOvertime(totalMinutes);
    const agg = byWorker.get(approval.workerId) ?? {
      workerId: approval.workerId,
      weeks: [],
      regularHours: 0,
      overtimeHours: 0,
      totalHours: 0,
    };
    agg.weeks.push({ weekStart: approval.weekStart, regularHours: split.regularHours, overtimeHours: split.overtimeHours });
    agg.regularHours = Math.round((agg.regularHours + split.regularHours) * 100) / 100;
    agg.overtimeHours = Math.round((agg.overtimeHours + split.overtimeHours) * 100) / 100;
    agg.totalHours = Math.round((agg.regularHours + agg.overtimeHours) * 100) / 100;
    byWorker.set(approval.workerId, agg);
  }
  return { periodStart: weekStart, periodEnd, workers: Array.from(byWorker.values()) };
}

const TimesheetDraftsBody = z.object({
  weekStart: z.string().min(1),
  weeks: z.coerce.number().int().min(1).max(6).default(1),
  payDate: z.string().min(1).optional(),
});

// Create W2 draft runs from approved timesheets for the pay period. One
// draft per W2 worker with approved hours; workers with an existing open
// draft, no valid rate, or no approved hours are reported as skipped.
router.post("/payroll/drafts/from-timesheets", async (req, res) => {
  try {
    const companyId = req.user?.companyId;
    if (!companyId) return void res.status(401).json({ error: "No company context" });
    const parsed = validateBody(req, res, TimesheetDraftsBody);
    if (!parsed) return;
    if (!isValidWeekStart(parsed.weekStart)) {
      return void res.status(400).json({ error: "weekStart must be a Sunday in YYYY-MM-DD format" });
    }

    const summary = await computeApprovedTimesheetHours(companyId, parsed.weekStart, parsed.weeks);
    if (summary.workers.length === 0) {
      return void res.status(409).json({ error: "No approved timesheet weeks in this period. Approve timesheets first." });
    }

    const workerRows = await db
      .select()
      .from(workersTable)
      .where(eq(workersTable.companyId, companyId));
    const workerById = new Map(workerRows.map((w) => [w.id, w]));

    // Blanket "worker already has a draft" guard applies ONLY to legacy
    // drafts with no timesheet period (manual / generated-from-planned-hours
    // drafts) — we can't tell which weeks those cover, so we stay
    // conservative and skip the worker. Drafts WITH a timesheet period are
    // handled by the per-week overlap filter below instead, so a draft for a
    // disjoint period no longer blocks paying an uncovered week.
    const existingDrafts = await db
      .select({ workerId: payrollRunsTable.workerId })
      .from(payrollRunsTable)
      .where(and(
        eq(payrollRunsTable.companyId, companyId),
        eq(payrollRunsTable.status, "draft"),
        isNull(payrollRunsTable.timesheetPeriodStart),
      ));
    const draftWorkerIds = new Set(existingDrafts.map((d) => d.workerId));

    const payDate = parsed.payDate ?? new Date().toISOString().slice(0, 10);
    const skipped: { workerId: number; name: string; reason: string }[] = [];
    const skippedWeeks: { workerId: number; name: string; weekStart: string }[] = [];
    const created: unknown[] = [];

    // The whole check-then-insert is wrapped in ONE transaction serialized
    // by a per-company advisory lock: two concurrent "Drafts from
    // Timesheets" requests would otherwise both read "no overlapping run"
    // and both insert a draft for the same worker-week (double pay). The
    // lock makes the second request wait until the first has committed its
    // drafts, so its overlap query sees them and skips those weeks.
    await db.transaction(async (tx) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`payroll-timesheet-drafts:${companyId}`})::bigint)`);

      // Overlap guard: a worker-week that is already covered by ANY existing
      // run's timesheet period (draft OR published) must never be paid again.
      // Example: a 1-week run for 8/02 exists, then office generates a 2-week
      // run for 8/02–8/15 — without this the 8/02 week would be paid twice.
      // YYYY-MM-DD strings compare correctly lexicographically.
      const overlappingRuns = await tx
        .select({
          workerId: payrollRunsTable.workerId,
          timesheetPeriodStart: payrollRunsTable.timesheetPeriodStart,
          timesheetPeriodEnd: payrollRunsTable.timesheetPeriodEnd,
        })
        .from(payrollRunsTable)
        .where(and(
          eq(payrollRunsTable.companyId, companyId),
          inArray(payrollRunsTable.status, ["draft", "published"]),
          sql`${payrollRunsTable.timesheetPeriodStart} IS NOT NULL`,
          sql`${payrollRunsTable.timesheetPeriodStart} <= ${summary.periodEnd}`,
          sql`${payrollRunsTable.timesheetPeriodEnd} >= ${summary.periodStart}`,
        ));
      const isWeekCovered = (workerId: number, weekStart: string): boolean =>
        overlappingRuns.some((r) =>
          r.workerId === workerId &&
          r.timesheetPeriodStart != null &&
          r.timesheetPeriodEnd != null &&
          r.timesheetPeriodStart <= weekStart &&
          r.timesheetPeriodEnd >= weekStart,
        );

      for (const wh of summary.workers) {
        const worker = workerById.get(wh.workerId);
        if (!worker) continue;
        if (worker.classification !== "w2") {
          skipped.push({ workerId: wh.workerId, name: worker.name, reason: "not_w2" });
          continue;
        }
        if (draftWorkerIds.has(wh.workerId)) {
          skipped.push({ workerId: wh.workerId, name: worker.name, reason: "existing_draft" });
          continue;
        }
        const rate = Number(worker.hourlyRate ?? 0);
        const fedPct = Number(worker.federalWithholdingPercent ?? 0);
        if (!rate || rate <= 0 || fedPct < 0 || fedPct > 100) {
          skipped.push({ workerId: wh.workerId, name: worker.name, reason: "missing_rate" });
          continue;
        }
        // Drop weeks already covered by an existing run's timesheet period so
        // the same approved week is never paid twice.
        const coveredWeeks = wh.weeks.filter((wk) => isWeekCovered(wh.workerId, wk.weekStart));
        const payableWeeks = wh.weeks.filter((wk) => !isWeekCovered(wh.workerId, wk.weekStart));
        for (const wk of coveredWeeks) {
          skippedWeeks.push({ workerId: wh.workerId, name: worker.name, weekStart: wk.weekStart });
        }
        if (payableWeeks.length === 0) {
          skipped.push({ workerId: wh.workerId, name: worker.name, reason: "already_paid" });
          continue;
        }
        // A run's timesheet period claims EVERY week inside [start, end], so
        // a single run must never span a gap (sparse approvals, or a covered
        // middle week): it would incorrectly mark the unpaid gap week as
        // paid. Split the payable weeks into contiguous groups (consecutive
        // Sundays) and create one draft per group.
        const groups: typeof payableWeeks[] = [];
        for (const wk of payableWeeks) {
          const last = groups[groups.length - 1];
          const prev = last?.[last.length - 1];
          if (prev && periodWeekStarts(prev.weekStart, 2)[1] === wk.weekStart) {
            last.push(wk);
          } else {
            groups.push([wk]);
          }
        }
        let createdAnyForWorker = false;
        for (const group of groups) {
          const regularHours = Math.round(group.reduce((s, wk) => s + wk.regularHours, 0) * 100) / 100;
          const overtimeHours = Math.round(group.reduce((s, wk) => s + wk.overtimeHours, 0) * 100) / 100;
          const totalHours = Math.round((regularHours + overtimeHours) * 100) / 100;
          if (totalHours <= 0) continue;
          // The stored period reflects only the weeks actually being paid, so
          // a later overlap check against THIS run stays accurate.
          const periodStart = group[0].weekStart;
          const periodEnd = weekEndOf(group[group.length - 1].weekStart);
          // Gross honors the per-week OT split at 1.5x; the stored `hours` is
          // the plain total so history still shows time actually worked.
          const gross = weeklyGross(regularHours, overtimeHours, rate);
          const ded = calculateW2Payroll(gross, fedPct);
          const note = `Timesheets ${periodStart} to ${periodEnd}: ${regularHours}h regular + ${overtimeHours}h OT (1.5x)`;
          const [row] = await tx
            .insert(payrollRunsTable)
            .values({
              companyId,
              workerId: wh.workerId,
              classification: "w2",
              jobId: null,
              hours: String(totalHours),
              hourlyRate: String(rate),
              gross: String(ded.gross),
              federalWithholdingPercent: String(fedPct),
              federalAmount: String(ded.federalAmount),
              stateAmount: String(ded.stateAmount),
              socialSecurityAmount: String(ded.socialSecurityAmount),
              medicareAmount: String(ded.medicareAmount),
              net: String(ded.net),
              status: "draft",
              notes: note,
              payDate,
              timesheetPeriodStart: periodStart,
              timesheetPeriodEnd: periodEnd,
              driveFileId: null,
              driveWebViewLink: null,
            })
            .returning();
          created.push(row);
          createdAnyForWorker = true;
        }
        if (!createdAnyForWorker) {
          skipped.push({ workerId: wh.workerId, name: worker.name, reason: "no_hours" });
        }
      }
    });

    res.status(201).json({ created: created.length, drafts: created, skipped, skippedWeeks, periodStart: summary.periodStart, periodEnd: summary.periodEnd });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to create drafts from timesheets" });
  }
});

const DraftEditBody = z.object({
  hours: z.coerce.number().positive(),
  hourlyRate: z.coerce.number().positive().optional(),
  payDate: z.string().min(1).optional(),
  notes: z.string().nullish(),
});

// Edit a draft's hours / rate / pay date and recompute the withholding.
router.put("/payroll/drafts/:id", async (req, res) => {
  try {
    const companyId = req.user?.companyId;
    if (!companyId) return void res.status(401).json({ error: "No company context" });
    const id = parseInt(req.params.id);
    if (!Number.isInteger(id)) return void res.status(400).json({ error: "Invalid draft id" });

    const parsed = DraftEditBody.safeParse(req.body ?? {});
    if (!parsed.success) return void res.status(400).json({ error: parsed.error.issues[0]?.message ?? "Invalid payload" });

    const [draft] = await db
      .select()
      .from(payrollRunsTable)
      .where(and(eq(payrollRunsTable.id, id), eq(payrollRunsTable.companyId, companyId), eq(payrollRunsTable.status, "draft")));
    if (!draft) return void res.status(404).json({ error: "Draft not found" });

    const hourlyRate = parsed.data.hourlyRate ?? Number(draft.hourlyRate ?? 0);
    if (!hourlyRate || hourlyRate <= 0) {
      return void res.status(400).json({ error: "Hourly rate is required to recompute this draft." });
    }
    const fedPct = Number(draft.federalWithholdingPercent ?? 0);
    const gross = Math.round(parsed.data.hours * hourlyRate * 100) / 100;
    const ded = calculateW2Payroll(gross, fedPct);

    const [row] = await db
      .update(payrollRunsTable)
      .set({
        hours: String(parsed.data.hours),
        hourlyRate: String(hourlyRate),
        gross: String(ded.gross),
        federalAmount: String(ded.federalAmount),
        stateAmount: String(ded.stateAmount),
        socialSecurityAmount: String(ded.socialSecurityAmount),
        medicareAmount: String(ded.medicareAmount),
        net: String(ded.net),
        payDate: parsed.data.payDate ?? draft.payDate,
        notes: parsed.data.notes ?? draft.notes,
      })
      .where(and(eq(payrollRunsTable.id, id), eq(payrollRunsTable.companyId, companyId), eq(payrollRunsTable.status, "draft")))
      .returning();

    res.json({ draft: row });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to update draft" });
  }
});

// Discard a draft.
router.delete("/payroll/drafts/:id", async (req, res) => {
  try {
    const companyId = req.user?.companyId;
    if (!companyId) return void res.status(401).json({ error: "No company context" });
    const id = parseInt(req.params.id);
    if (!Number.isInteger(id)) return void res.status(400).json({ error: "Invalid draft id" });

    const deleted = await db
      .delete(payrollRunsTable)
      .where(and(eq(payrollRunsTable.id, id), eq(payrollRunsTable.companyId, companyId), eq(payrollRunsTable.status, "draft")))
      .returning({ id: payrollRunsTable.id });
    if (deleted.length === 0) return void res.status(404).json({ error: "Draft not found" });

    res.json({ ok: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to delete draft" });
  }
});

// Publish a draft: generate + upload the PDF receipt, then flip the row to
// "published" so it enters history. Mirrors persistRun's paper-trail rule —
// if the Drive upload fails, the draft stays a draft (nothing is lost).
router.post("/payroll/drafts/:id/publish", async (req, res) => {
  try {
    const companyId = req.user?.companyId;
    if (!companyId) return void res.status(401).json({ error: "No company context" });
    const id = parseInt(req.params.id);
    if (!Number.isInteger(id)) return void res.status(400).json({ error: "Invalid draft id" });

    const [draft] = await db
      .select()
      .from(payrollRunsTable)
      .where(and(eq(payrollRunsTable.id, id), eq(payrollRunsTable.companyId, companyId), eq(payrollRunsTable.status, "draft")));
    if (!draft) return void res.status(404).json({ error: "Draft not found" });

    const [worker] = await db
      .select({ name: workersTable.name, email: workersTable.email })
      .from(workersTable)
      .where(and(eq(workersTable.id, draft.workerId), eq(workersTable.companyId, companyId)));
    if (!worker) return void res.status(404).json({ error: "Worker not found" });

    const fedPct = Number(draft.federalWithholdingPercent ?? 0);
    const totalDeductions =
      Number(draft.federalAmount) + Number(draft.stateAmount) + Number(draft.socialSecurityAmount) + Number(draft.medicareAmount);

    const pdfBuf = await generatePayrollPdf({
      companyId,
      workerName: worker.name,
      workerEmail: worker.email,
      classification: "w2",
      payDate: draft.payDate,
      jobTitle: null,
      jobRccNumber: null,
      hours: draft.hours != null ? Number(draft.hours) : null,
      hourlyRate: draft.hourlyRate != null ? Number(draft.hourlyRate) : null,
      gross: Number(draft.gross),
      federalPercent: fedPct,
      federalAmount: Number(draft.federalAmount),
      statePercent: IL_STATE_TAX_PERCENT,
      stateAmount: Number(draft.stateAmount),
      socialSecurityPercent: SOCIAL_SECURITY_PERCENT,
      socialSecurityAmount: Number(draft.socialSecurityAmount),
      medicarePercent: MEDICARE_PERCENT,
      medicareAmount: Number(draft.medicareAmount),
      totalDeductions: Math.round(totalDeductions * 100) / 100,
      net: Number(draft.net),
      notes: draft.notes,
    });

    const fileName = `Payroll - ${sanitizeWorkerName(worker.name)} - ${draft.payDate}.pdf`;
    let driveFileId: string;
    let driveWebViewLink: string | null;
    try {
      const uploaded = await uploadFileToPayrollFolder(companyId, pdfBuf, fileName, "application/pdf");
      driveFileId = uploaded.driveFileId;
      driveWebViewLink = uploaded.webViewLink || null;
    } catch (err) {
      console.error("[payroll] Draft publish Drive upload failed:", err);
      return void res.status(502).json({ error: "Drive upload failed. The draft was kept — please retry." });
    }

    const [row] = await db
      .update(payrollRunsTable)
      .set({ status: "published", driveFileId, driveWebViewLink })
      .where(and(eq(payrollRunsTable.id, id), eq(payrollRunsTable.companyId, companyId), eq(payrollRunsTable.status, "draft")))
      .returning();

    // Guards against a concurrent publish/delete that flipped the row out of
    // "draft" between our SELECT and UPDATE. The PDF was already uploaded, but
    // the row is no longer ours to finalize — report a conflict rather than a
    // misleading 200 with an undefined run.
    if (!row) {
      return void res.status(409).json({ error: "Draft was already published or removed." });
    }

    res.json({ run: row });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to publish draft" });
  }
});

// Unified endpoint matching the task-spec contract — dispatches to the
// per-classification handlers based on payload.classification.
const UnifiedRunBody = z.discriminatedUnion("classification", [
  z.object({
    classification: z.literal("w2"),
    workerId: z.number().int().positive(),
    hours: z.coerce.number().positive(),
    hourlyRate: z.coerce.number().positive().optional(),
    payDate: z.string().min(1).optional(),
    notes: z.string().nullish(),
  }),
  z.object({
    classification: z.literal("1099"),
    workerId: z.number().int().positive(),
    jobId: z.number().int().positive(),
    gross: z.coerce.number().positive(),
    payDate: z.string().min(1).optional(),
    notes: z.string().nullish(),
  }),
]);

const handle1099Run: import("express").RequestHandler = async (req, res) => {
  try {
    const companyId = req.user?.companyId;
    if (!companyId) return void res.status(401).json({ error: "No company context" });

    const parsed = validateBody(req, res, Contractor1099RunBody);
    if (!parsed) return;

    const [worker] = await db
      .select()
      .from(workersTable)
      .where(and(eq(workersTable.id, parsed.workerId), eq(workersTable.companyId, companyId)));
    if (!worker) {
      res.status(404).json({ error: "Worker not found" });
      return;
    }
    if (worker.classification !== "1099") {
      res.status(400).json({ error: "Worker is not classified 1099. Update their profile first." });
      return;
    }

    const [job] = await db
      .select()
      .from(jobsTable)
      .where(and(eq(jobsTable.id, parsed.jobId), eq(jobsTable.companyId, companyId)));
    if (!job) {
      res.status(404).json({ error: "Job not found" });
      return;
    }

    // Enforce that the job actually belongs to this worker — i.e. the
    // worker has an active (not superseded) lead for the same client in
    // the same company. Matches the source-of-truth join used by
    // GET /payroll/workers so the API can't be bypassed to pay a worker
    // for someone else's job.
    const [assignmentRow] = await db
      .select({ leadId: leadsTable.id })
      .from(leadsTable)
      .where(and(
        eq(leadsTable.companyId, companyId),
        eq(leadsTable.assignedWorkerId, worker.id),
        eq(leadsTable.convertedToClientId, job.clientId),
        isNull(leadsTable.supersededByLeadId),
      ))
      .limit(1);
    if (!assignmentRow) {
      res.status(400).json({ error: "This job is not assigned to that worker." });
      return;
    }

    // Guard against double-paying the same 1099 worker for the same job.
    // Scoped to classification='1099' to match the partial unique index
    // (and to avoid a hypothetical W2 row carrying a jobId from blocking
    // a legitimate 1099 run).
    const [existing] = await db
      .select({ id: payrollRunsTable.id })
      .from(payrollRunsTable)
      .where(and(
        eq(payrollRunsTable.companyId, companyId),
        eq(payrollRunsTable.workerId, worker.id),
        eq(payrollRunsTable.jobId, parsed.jobId),
        eq(payrollRunsTable.classification, "1099"),
      ))
      .limit(1);
    if (existing) {
      res.status(409).json({ error: "This worker has already been paid for this job." });
      return;
    }

    const ded = calculate1099Payroll(parsed.gross);
    const payDate = parsed.payDate ?? new Date().toISOString().slice(0, 10);

    try {
      const { row } = await persistRun({
        companyId,
        workerId: worker.id,
        workerName: worker.name,
        workerEmail: worker.email,
        classification: "1099",
        jobId: job.id,
        jobTitle: job.title,
        jobRccNumber: null,
        hours: null,
        hourlyRate: null,
        gross: ded.gross,
        federalPercent: 0,
        federalAmount: 0,
        stateAmount: 0,
        socialSecurityAmount: 0,
        medicareAmount: 0,
        totalDeductions: 0,
        net: ded.net,
        payDate,
        notes: parsed.notes ?? null,
      });

      res.status(201).json({ run: row });
    } catch (err: unknown) {
      // Postgres unique_violation — partial unique index on
      // (company_id, worker_id, job_id) WHERE classification = '1099'.
      // Two concurrent requests racing past the pre-check land here.
      if (err && typeof err === "object" && "code" in err && (err as { code: string }).code === "23505") {
        res.status(409).json({ error: "This worker has already been paid for this job." });
        return;
      }
      throw err;
    }
  } catch (err) {
    if (err instanceof PayrollDriveError) {
      res.status(502).json({ error: `Drive upload failed: ${err.message}. Run not saved — please retry.` });
      return;
    }
    console.error(err);
    res.status(500).json({ error: "Failed to create 1099 payroll run" });
  }
};
router.post("/payroll/runs/1099", handle1099Run);

// Unified entrypoint — validates the discriminated union body, then
// invokes the per-classification handler directly. Direct invocation
// (rather than `next()` URL-rewrite) keeps dispatch order-independent
// and ensures both branches are actually reachable.
router.post("/payroll/runs", (req, res, next) => {
  const parsed = UnifiedRunBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message ?? "Invalid payload" });
    return;
  }
  if (parsed.data.classification === "w2") {
    return handleW2Run(req, res, next);
  }
  return handle1099Run(req, res, next);
});

// Summary endpoint used by the dashboard cards: totals paid YTD and
// for the current month, plus a worker-level breakdown.
router.get("/payroll/summary", async (req, res) => {
  try {
    const companyId = req.user?.companyId;
    if (!companyId) return void res.status(401).json({ error: "No company context" });

    const ytdStart = `${new Date().getFullYear()}-01-01`;
    const monthStart = new Date();
    monthStart.setDate(1);
    const monthStartStr = monthStart.toISOString().slice(0, 10);

    const [ytdRow] = await db
      .select({
        gross: sql<string>`COALESCE(SUM(CAST(${payrollRunsTable.gross} AS NUMERIC)), 0)`,
        net: sql<string>`COALESCE(SUM(CAST(${payrollRunsTable.net} AS NUMERIC)), 0)`,
        count: sql<string>`COUNT(*)`,
      })
      .from(payrollRunsTable)
      .where(sql`${payrollRunsTable.companyId} = ${companyId} AND ${payrollRunsTable.status} = 'published' AND ${payrollRunsTable.payDate} >= ${ytdStart}`);

    const [monthRow] = await db
      .select({
        gross: sql<string>`COALESCE(SUM(CAST(${payrollRunsTable.gross} AS NUMERIC)), 0)`,
        net: sql<string>`COALESCE(SUM(CAST(${payrollRunsTable.net} AS NUMERIC)), 0)`,
        count: sql<string>`COUNT(*)`,
      })
      .from(payrollRunsTable)
      .where(sql`${payrollRunsTable.companyId} = ${companyId} AND ${payrollRunsTable.status} = 'published' AND ${payrollRunsTable.payDate} >= ${monthStartStr}`);

    res.json({
      ytd: { gross: Number(ytdRow?.gross ?? 0), net: Number(ytdRow?.net ?? 0), count: Number(ytdRow?.count ?? 0) },
      month: { gross: Number(monthRow?.gross ?? 0), net: Number(monthRow?.net ?? 0), count: Number(monthRow?.count ?? 0) },
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to fetch payroll summary" });
  }
});

export default router;
