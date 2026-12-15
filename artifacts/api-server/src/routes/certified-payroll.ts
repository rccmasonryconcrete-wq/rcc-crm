import { Router, type IRouter, type Request, type Response, type NextFunction } from "express";
import { z } from "zod";
import {
  db,
  jobsTable,
  workersTable,
  companiesTable,
  timeEntriesTable,
  timesheetApprovalsTable,
  payrollRunsTable,
  workClassificationsTable,
  certifiedPayrollReportsTable,
} from "@workspace/db";
import { eq, and, desc, asc, gte, lt, lte, inArray, sql } from "drizzle-orm";
import { validateBody } from "../lib/validateBody";
import { isValidWeekStart, weekEndOf, easternWeekBoundsUtc } from "../lib/timesheets";
import {
  assembleWorkerRows,
  buildWh347Report,
  type Wh347Report,
  type Wh347Warning,
} from "../lib/certifiedPayroll";
import { generateWh347Pdf, type Wh347PdfData } from "../lib/wh347Pdf";

// Certified payroll (WH-347) for Davis-Bacon prevailing-wage jobs. Admin
// only — same gate as the payroll router.
const router: IRouter = Router();

function isAdmin(req: Request): boolean {
  if (!req.user) return false;
  // Explicit claim set by authMiddleware for worker bearer tokens; the id
  // prefix check remains as a defensive fallback for older call paths.
  if (req.user.isWorkerToken) return false;
  return !String(req.user.id ?? "").startsWith("worker:");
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
router.use("/certified-payroll", requireAdmin);
router.use("/jobs/:jobId/certified-payroll", requireAdmin);

async function loadJob(companyId: number, jobId: number) {
  const [job] = await db
    .select()
    .from(jobsTable)
    .where(and(eq(jobsTable.id, jobId), eq(jobsTable.companyId, companyId)));
  return job ?? null;
}

// ---------------------------------------------------------------------------
// Job-level settings + classification rate table
// ---------------------------------------------------------------------------

// Everything the Certified Payroll panel needs for one job in a single call.
router.get("/jobs/:jobId/certified-payroll", async (req, res) => {
  try {
    const companyId = req.user?.companyId;
    if (!companyId) return void res.status(401).json({ error: "No company context" });
    const jobId = Number(req.params.jobId);
    if (!Number.isInteger(jobId) || jobId <= 0) return void res.status(400).json({ error: "Invalid job id" });
    const job = await loadJob(companyId, jobId);
    if (!job) return void res.status(404).json({ error: "Job not found" });

    const classifications = await db
      .select()
      .from(workClassificationsTable)
      .where(and(eq(workClassificationsTable.companyId, companyId), eq(workClassificationsTable.jobId, jobId)))
      .orderBy(asc(workClassificationsTable.name));

    const reports = await db
      .select({
        id: certifiedPayrollReportsTable.id,
        payrollNumber: certifiedPayrollReportsTable.payrollNumber,
        weekStart: certifiedPayrollReportsTable.weekStart,
        weekEnding: certifiedPayrollReportsTable.weekEnding,
        warnings: certifiedPayrollReportsTable.warnings,
        warningsAcknowledgedAt: certifiedPayrollReportsTable.warningsAcknowledgedAt,
        warningsAcknowledgedBy: certifiedPayrollReportsTable.warningsAcknowledgedBy,
        createdAt: certifiedPayrollReportsTable.createdAt,
        updatedAt: certifiedPayrollReportsTable.updatedAt,
      })
      .from(certifiedPayrollReportsTable)
      .where(and(eq(certifiedPayrollReportsTable.companyId, companyId), eq(certifiedPayrollReportsTable.jobId, jobId)))
      .orderBy(desc(certifiedPayrollReportsTable.payrollNumber));

    res.json({
      settings: {
        certifiedPayrollEnabled: job.certifiedPayrollEnabled,
        cpProjectName: job.cpProjectName,
        cpContractNumber: job.cpContractNumber,
        cpAwardingAgency: job.cpAwardingAgency,
      },
      classifications,
      reports,
    });
  } catch (err) {
    console.error("Certified payroll fetch failed:", err);
    res.status(500).json({ error: "Failed to load certified payroll data" });
  }
});

const SettingsBody = z.object({
  certifiedPayrollEnabled: z.boolean(),
  cpProjectName: z.string().max(200).nullish(),
  cpContractNumber: z.string().max(100).nullish(),
  cpAwardingAgency: z.string().max(200).nullish(),
});

router.put("/jobs/:jobId/certified-payroll/settings", async (req, res) => {
  try {
    const companyId = req.user?.companyId;
    if (!companyId) return void res.status(401).json({ error: "No company context" });
    const jobId = Number(req.params.jobId);
    if (!Number.isInteger(jobId) || jobId <= 0) return void res.status(400).json({ error: "Invalid job id" });
    const parsed = validateBody(req, res, SettingsBody);
    if (!parsed) return;
    const job = await loadJob(companyId, jobId);
    if (!job) return void res.status(404).json({ error: "Job not found" });

    const [updated] = await db
      .update(jobsTable)
      .set({
        certifiedPayrollEnabled: parsed.certifiedPayrollEnabled,
        cpProjectName: parsed.cpProjectName ?? null,
        cpContractNumber: parsed.cpContractNumber ?? null,
        cpAwardingAgency: parsed.cpAwardingAgency ?? null,
        updatedAt: new Date(),
      })
      .where(and(eq(jobsTable.id, jobId), eq(jobsTable.companyId, companyId)))
      .returning();
    res.json({
      settings: {
        certifiedPayrollEnabled: updated.certifiedPayrollEnabled,
        cpProjectName: updated.cpProjectName,
        cpContractNumber: updated.cpContractNumber,
        cpAwardingAgency: updated.cpAwardingAgency,
      },
    });
  } catch (err) {
    console.error("Certified payroll settings update failed:", err);
    res.status(500).json({ error: "Failed to update certified payroll settings" });
  }
});

const ClassificationsBody = z.object({
  classifications: z.array(z.object({
    name: z.string().min(1).max(120),
    baseWage: z.coerce.number().min(0),
    fringeRate: z.coerce.number().min(0).default(0),
  })).max(50),
});

// Replace the job's prevailing-wage classification table. Entries reference
// classifications by NAME, so a replace never corrupts historical entries.
router.put("/jobs/:jobId/certified-payroll/classifications", async (req, res) => {
  try {
    const companyId = req.user?.companyId;
    if (!companyId) return void res.status(401).json({ error: "No company context" });
    const jobId = Number(req.params.jobId);
    if (!Number.isInteger(jobId) || jobId <= 0) return void res.status(400).json({ error: "Invalid job id" });
    const parsed = validateBody(req, res, ClassificationsBody);
    if (!parsed) return;
    const job = await loadJob(companyId, jobId);
    if (!job) return void res.status(404).json({ error: "Job not found" });

    // Reject duplicate names up front (the unique index would 500 instead).
    const names = parsed.classifications.map((c) => c.name.trim().toLowerCase());
    if (new Set(names).size !== names.length) {
      return void res.status(400).json({ error: "Classification names must be unique" });
    }

    await db
      .delete(workClassificationsTable)
      .where(and(eq(workClassificationsTable.companyId, companyId), eq(workClassificationsTable.jobId, jobId)));
    const rows = [];
    for (const c of parsed.classifications) {
      const [row] = await db
        .insert(workClassificationsTable)
        .values({
          companyId,
          jobId,
          name: c.name.trim(),
          baseWage: String(c.baseWage),
          fringeRate: String(c.fringeRate),
        })
        .returning();
      rows.push(row);
    }
    res.json({ classifications: rows });
  } catch (err) {
    console.error("Certified payroll classifications update failed:", err);
    res.status(500).json({ error: "Failed to update work classifications" });
  }
});

// ---------------------------------------------------------------------------
// Worker default classification + per-week entry override
// ---------------------------------------------------------------------------

const WorkerClassificationBody = z.object({
  defaultWorkClassification: z.string().max(120).nullable(),
  // WH-347 individual identifying number: last four SSN digits (or approved
  // equivalent). Optional so existing callers keep working; never full SSN.
  ssnLastFour: z.string().regex(/^\d{4}$/, "Enter the last four digits only").nullish(),
});

router.put("/certified-payroll/workers/:workerId/classification", async (req, res) => {
  try {
    const companyId = req.user?.companyId;
    if (!companyId) return void res.status(401).json({ error: "No company context" });
    const workerId = Number(req.params.workerId);
    if (!Number.isInteger(workerId) || workerId <= 0) return void res.status(400).json({ error: "Invalid worker id" });
    const parsed = validateBody(req, res, WorkerClassificationBody);
    if (!parsed) return;

    const value = parsed.defaultWorkClassification?.trim() || null;
    const [updated] = await db
      .update(workersTable)
      .set({
        defaultWorkClassification: value,
        ...(parsed.ssnLastFour !== undefined ? { ssnLastFour: parsed.ssnLastFour } : {}),
        updatedAt: new Date(),
      })
      .where(and(eq(workersTable.id, workerId), eq(workersTable.companyId, companyId)))
      .returning({
        id: workersTable.id,
        defaultWorkClassification: workersTable.defaultWorkClassification,
        ssnLastFour: workersTable.ssnLastFour,
      });
    if (!updated) return void res.status(404).json({ error: "Worker not found" });
    res.json({ worker: updated });
  } catch (err) {
    console.error("Worker classification update failed:", err);
    res.status(500).json({ error: "Failed to update worker classification" });
  }
});

const ClassifyWeekBody = z.object({
  jobId: z.coerce.number().int().positive(),
  workerId: z.coerce.number().int().positive(),
  weekStart: z.string().min(1),
  // NULL clears the per-entry override back to the worker default.
  classification: z.string().max(120).nullable(),
});

// Per-week override: stamp every one of the worker's entries on this job in
// the given week with the classification (or clear back to default).
router.post("/certified-payroll/classify-week", async (req, res) => {
  try {
    const companyId = req.user?.companyId;
    if (!companyId) return void res.status(401).json({ error: "No company context" });
    const parsed = validateBody(req, res, ClassifyWeekBody);
    if (!parsed) return;
    if (!isValidWeekStart(parsed.weekStart)) {
      return void res.status(400).json({ error: "weekStart must be a Sunday in YYYY-MM-DD format" });
    }
    const job = await loadJob(companyId, parsed.jobId);
    if (!job) return void res.status(404).json({ error: "Job not found" });

    const bounds = easternWeekBoundsUtc(parsed.weekStart);
    const value = parsed.classification?.trim() || null;
    const updated = await db
      .update(timeEntriesTable)
      .set({ workClassification: value, updatedAt: new Date() })
      .where(and(
        eq(timeEntriesTable.companyId, companyId),
        eq(timeEntriesTable.workerId, parsed.workerId),
        eq(timeEntriesTable.jobId, parsed.jobId),
        gte(timeEntriesTable.clockInAt, bounds.start),
        lt(timeEntriesTable.clockInAt, bounds.end),
      ))
      .returning({ id: timeEntriesTable.id });
    res.json({ updated: updated.length });
  } catch (err) {
    console.error("Classify week failed:", err);
    res.status(500).json({ error: "Failed to set week classification" });
  }
});

// ---------------------------------------------------------------------------
// Company-level Statement of Compliance fringe settings (4a / 4b / 4c)
// ---------------------------------------------------------------------------

router.get("/certified-payroll/company-settings", async (req, res) => {
  try {
    const companyId = req.user?.companyId;
    if (!companyId) return void res.status(401).json({ error: "No company context" });
    const [company] = await db
      .select({
        address: companiesTable.address,
        cpFringePaidToFunds: companiesTable.cpFringePaidToFunds,
        cpFringePaidInCash: companiesTable.cpFringePaidInCash,
        cpFringeExceptions: companiesTable.cpFringeExceptions,
        cpFringeRemarks: companiesTable.cpFringeRemarks,
      })
      .from(companiesTable)
      .where(eq(companiesTable.id, companyId));
    if (!company) return void res.status(404).json({ error: "Company not found" });
    res.json(company);
  } catch (err) {
    console.error("Certified payroll company settings fetch failed:", err);
    res.status(500).json({ error: "Failed to load settings" });
  }
});

const CompanySettingsBody = z.object({
  address: z.string().max(300).nullish(),
  cpFringePaidToFunds: z.boolean(),
  cpFringePaidInCash: z.boolean(),
  cpFringeExceptions: z.string().max(4000).nullish(),
  cpFringeRemarks: z.string().max(4000).nullish(),
});

router.put("/certified-payroll/company-settings", async (req, res) => {
  try {
    const companyId = req.user?.companyId;
    if (!companyId) return void res.status(401).json({ error: "No company context" });
    const parsed = validateBody(req, res, CompanySettingsBody);
    if (!parsed) return;
    const [company] = await db
      .update(companiesTable)
      .set({
        address: parsed.address?.trim() || null,
        cpFringePaidToFunds: parsed.cpFringePaidToFunds,
        cpFringePaidInCash: parsed.cpFringePaidInCash,
        cpFringeExceptions: parsed.cpFringeExceptions ?? null,
        cpFringeRemarks: parsed.cpFringeRemarks ?? null,
        updatedAt: new Date(),
      })
      .where(eq(companiesTable.id, companyId))
      .returning({
        address: companiesTable.address,
        cpFringePaidToFunds: companiesTable.cpFringePaidToFunds,
        cpFringePaidInCash: companiesTable.cpFringePaidInCash,
        cpFringeExceptions: companiesTable.cpFringeExceptions,
        cpFringeRemarks: companiesTable.cpFringeRemarks,
      });
    if (!company) return void res.status(404).json({ error: "Company not found" });
    res.json(company);
  } catch (err) {
    console.error("Certified payroll company settings update failed:", err);
    res.status(500).json({ error: "Failed to update settings" });
  }
});

// ---------------------------------------------------------------------------
// Report assembly, generation, history, and PDF
// ---------------------------------------------------------------------------

interface AssembledWeek {
  report: Wh347Report;
  warnings: Wh347Warning[];
}

// Assemble the WH-347 structure for (job, week) from time entries, approved
// timesheets, and published payroll runs. Shared by preview + generate.
async function assembleWeek(companyId: number, jobId: number, weekStart: string): Promise<AssembledWeek> {
  const weekEnding = weekEndOf(weekStart);
  const bounds = easternWeekBoundsUtc(weekStart);

  // Every company entry in the week — we need ALL of a worker's entries
  // (not just this project's) for the weekly OT attribution and the
  // "gross all projects" fallback.
  const entries = await db
    .select()
    .from(timeEntriesTable)
    .where(and(
      eq(timeEntriesTable.companyId, companyId),
      gte(timeEntriesTable.clockInAt, bounds.start),
      lt(timeEntriesTable.clockInAt, bounds.end),
    ))
    .orderBy(asc(timeEntriesTable.clockInAt));

  const projectWorkerIds = Array.from(new Set(entries.filter((e) => e.jobId === jobId).map((e) => e.workerId)));
  if (projectWorkerIds.length === 0) {
    return { report: { weekStart, weekEnding, rows: [], totalGrossThisProject: 0 }, warnings: [] };
  }

  const workers = await db
    .select({
      id: workersTable.id,
      name: workersTable.name,
      hourlyRate: workersTable.hourlyRate,
      defaultWorkClassification: workersTable.defaultWorkClassification,
      ssnLastFour: workersTable.ssnLastFour,
    })
    .from(workersTable)
    .where(and(eq(workersTable.companyId, companyId), inArray(workersTable.id, projectWorkerIds)));

  const classifications = await db
    .select()
    .from(workClassificationsTable)
    .where(and(eq(workClassificationsTable.companyId, companyId), eq(workClassificationsTable.jobId, jobId)));
  const classificationRates = classifications.map((c) => ({
    name: c.name,
    baseWage: Number(c.baseWage),
    fringeRate: Number(c.fringeRate),
  }));

  const approvals = await db
    .select({ workerId: timesheetApprovalsTable.workerId })
    .from(timesheetApprovalsTable)
    .where(and(
      eq(timesheetApprovalsTable.companyId, companyId),
      eq(timesheetApprovalsTable.weekStart, weekStart),
      inArray(timesheetApprovalsTable.workerId, projectWorkerIds),
    ));
  const approvedIds = new Set(approvals.map((a) => a.workerId));

  // Published W2 runs whose timesheet period covers this week. Newest first
  // so the first row per worker wins.
  const runs = await db
    .select()
    .from(payrollRunsTable)
    .where(and(
      eq(payrollRunsTable.companyId, companyId),
      eq(payrollRunsTable.status, "published"),
      inArray(payrollRunsTable.workerId, projectWorkerIds),
      lte(payrollRunsTable.timesheetPeriodStart, weekStart),
      gte(payrollRunsTable.timesheetPeriodEnd, weekEnding),
    ))
    .orderBy(desc(payrollRunsTable.createdAt), desc(payrollRunsTable.id));
  const runByWorker = new Map<number, (typeof runs)[number]>();
  for (const run of runs) {
    if (!runByWorker.has(run.workerId)) runByWorker.set(run.workerId, run);
  }

  const perWorker = workers
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((worker) => {
      const run = runByWorker.get(worker.id) ?? null;
      return assembleWorkerRows({
        worker,
        weekEntries: entries.filter((e) => e.workerId === worker.id),
        projectJobId: jobId,
        classificationRates,
        weekApproved: approvedIds.has(worker.id),
        payrollRun: run
          ? {
              gross: Number(run.gross),
              federalAmount: Number(run.federalAmount),
              stateAmount: Number(run.stateAmount),
              socialSecurityAmount: Number(run.socialSecurityAmount),
              medicareAmount: Number(run.medicareAmount),
              net: Number(run.net),
            }
          : null,
      });
    });

  const { report, warnings } = buildWh347Report(weekStart, perWorker);
  return { report, warnings };
}

function parseWeekParam(req: Request, res: Response): string | null {
  const weekStart = typeof req.query.weekStart === "string" ? req.query.weekStart : "";
  if (!isValidWeekStart(weekStart)) {
    res.status(400).json({ error: "weekStart must be a Sunday in YYYY-MM-DD format" });
    return null;
  }
  return weekStart;
}

// Dry-run assembly so the UI can show the rows + warnings before generating.
router.get("/jobs/:jobId/certified-payroll/preview", async (req, res) => {
  try {
    const companyId = req.user?.companyId;
    if (!companyId) return void res.status(401).json({ error: "No company context" });
    const jobId = Number(req.params.jobId);
    if (!Number.isInteger(jobId) || jobId <= 0) return void res.status(400).json({ error: "Invalid job id" });
    const weekStart = parseWeekParam(req, res);
    if (!weekStart) return;
    const job = await loadJob(companyId, jobId);
    if (!job) return void res.status(404).json({ error: "Job not found" });
    if (!job.certifiedPayrollEnabled) {
      return void res.status(400).json({ error: "This job is not marked as a certified-payroll project" });
    }
    const assembled = await assembleWeek(companyId, jobId, weekStart);
    res.json(assembled);
  } catch (err) {
    console.error("Certified payroll preview failed:", err);
    res.status(500).json({ error: "Failed to preview certified payroll" });
  }
});

const GenerateBody = z.object({
  weekStart: z.string().min(1),
  // Davis-Bacon guard: blocking warnings (unapproved timesheet week or a
  // missing work classification) refuse generation unless the admin
  // explicitly acknowledges them. The acknowledgment is stored on the report.
  acknowledgeWarnings: z.boolean().optional().default(false),
});

// Warning codes an admin must explicitly acknowledge before a WH-347 can be
// generated — a signed federal form must never be built on unvetted hours
// (week_not_approved) or unclassified labor (missing_classification).
const BLOCKING_WARNING_CODES: ReadonlySet<Wh347Warning["code"]> = new Set([
  "week_not_approved",
  "missing_classification",
]);

// Generate (or regenerate) the report for a week. Numbering is sequential
// per project in generation order; regenerating an existing week REPLACES
// its snapshot and keeps its payroll number.
router.post("/jobs/:jobId/certified-payroll/reports", async (req, res) => {
  try {
    const companyId = req.user?.companyId;
    if (!companyId) return void res.status(401).json({ error: "No company context" });
    const jobId = Number(req.params.jobId);
    if (!Number.isInteger(jobId) || jobId <= 0) return void res.status(400).json({ error: "Invalid job id" });
    const parsed = validateBody(req, res, GenerateBody);
    if (!parsed) return;
    if (!isValidWeekStart(parsed.weekStart)) {
      return void res.status(400).json({ error: "weekStart must be a Sunday in YYYY-MM-DD format" });
    }
    const job = await loadJob(companyId, jobId);
    if (!job) return void res.status(404).json({ error: "Job not found" });
    if (!job.certifiedPayrollEnabled) {
      return void res.status(400).json({ error: "This job is not marked as a certified-payroll project" });
    }

    const assembled = await assembleWeek(companyId, jobId, parsed.weekStart);
    if (assembled.report.rows.length === 0) {
      return void res.status(409).json({ error: "No time was recorded on this project during that week." });
    }

    // Hard gate: unapproved weeks / missing classifications block generation
    // until the admin explicitly acknowledges them (per-generation consent).
    const blockingWarnings = assembled.warnings.filter((w) => BLOCKING_WARNING_CODES.has(w.code));
    if (blockingWarnings.length > 0 && !parsed.acknowledgeWarnings) {
      return void res.status(409).json({
        error: "This week has unresolved compliance warnings. Resolve them or acknowledge to generate anyway.",
        code: "warnings_ack_required",
        warnings: assembled.warnings,
        blockingWarnings,
      });
    }
    // Record who acknowledged (and when) whenever blocking warnings were
    // present at generation time; clear the stamp when a clean regeneration
    // no longer has anything to acknowledge.
    const acknowledgment = blockingWarnings.length > 0
      ? {
          warningsAcknowledgedAt: new Date(),
          warningsAcknowledgedBy: String(req.user?.email ?? req.user?.id ?? "unknown"),
        }
      : { warningsAcknowledgedAt: null, warningsAcknowledgedBy: null };

    // Snapshot EVERYTHING the PDF renders — project/contract header fields,
    // contractor name, and Statement-of-Compliance fringe settings — so
    // later edits to job/company settings can never change an already-
    // generated certified payroll.
    const [companyRow] = await db
      .select({
        name: companiesTable.name,
        address: companiesTable.address,
        cpFringePaidToFunds: companiesTable.cpFringePaidToFunds,
        cpFringePaidInCash: companiesTable.cpFringePaidInCash,
        cpFringeExceptions: companiesTable.cpFringeExceptions,
        cpFringeRemarks: companiesTable.cpFringeRemarks,
      })
      .from(companiesTable)
      .where(eq(companiesTable.id, companyId));
    const snapshot = {
      ...assembled.report,
      header: {
        contractorName: companyRow?.name ?? "",
        contractorAddress: companyRow?.address ?? "",
        projectName: job.cpProjectName || job.title,
        contractNumber: job.cpContractNumber || "",
        awardingAgency: job.cpAwardingAgency || "",
        projectLocation: [job.address, job.city, job.state].filter(Boolean).join(", "),
        fringe: {
          paidToFunds: companyRow?.cpFringePaidToFunds ?? false,
          paidInCash: companyRow?.cpFringePaidInCash ?? true,
          exceptions: companyRow?.cpFringeExceptions ?? "",
          remarks: companyRow?.cpFringeRemarks ?? "",
        },
      },
    };

    const [existing] = await db
      .select({ id: certifiedPayrollReportsTable.id, payrollNumber: certifiedPayrollReportsTable.payrollNumber })
      .from(certifiedPayrollReportsTable)
      .where(and(
        eq(certifiedPayrollReportsTable.companyId, companyId),
        eq(certifiedPayrollReportsTable.jobId, jobId),
        eq(certifiedPayrollReportsTable.weekStart, parsed.weekStart),
      ));

    let report;
    if (existing) {
      [report] = await db
        .update(certifiedPayrollReportsTable)
        .set({ data: snapshot, warnings: assembled.warnings, ...acknowledgment, updatedAt: new Date() })
        .where(and(
          eq(certifiedPayrollReportsTable.id, existing.id),
          eq(certifiedPayrollReportsTable.companyId, companyId),
        ))
        .returning();
    } else {
      // Sequential numbering must be race-safe: run MAX+1 → INSERT inside a
      // single transaction (one pooled connection) serialized by a
      // transaction-scoped advisory lock on the (companyId, jobId) pair. The
      // unique index on (company, job, payroll_number) is the backstop.
      [report] = await db.transaction(async (tx) => {
        await tx.execute(sql`SELECT pg_advisory_xact_lock(${companyId}::int4, ${jobId}::int4)`);
        const [maxRow] = await tx
          .select({ max: sql<number>`COALESCE(MAX(${certifiedPayrollReportsTable.payrollNumber}), 0)` })
          .from(certifiedPayrollReportsTable)
          .where(and(
            eq(certifiedPayrollReportsTable.companyId, companyId),
            eq(certifiedPayrollReportsTable.jobId, jobId),
          ));
        return tx
          .insert(certifiedPayrollReportsTable)
          .values({
            companyId,
            jobId,
            payrollNumber: Number(maxRow?.max ?? 0) + 1,
            weekStart: parsed.weekStart,
            weekEnding: assembled.report.weekEnding,
            data: snapshot,
            warnings: assembled.warnings,
            ...acknowledgment,
          })
          .returning();
      });
    }

    res.status(existing ? 200 : 201).json({ report, warnings: assembled.warnings });
  } catch (err) {
    // Deterministic answer if two generations still collide (unique index on
    // week or payroll number): tell the admin to retry rather than 500.
    if ((err as { code?: string })?.code === "23505") {
      return void res.status(409).json({ error: "A report for this week was just generated by someone else — refresh and try again." });
    }
    console.error("Certified payroll generate failed:", err);
    res.status(500).json({ error: "Failed to generate certified payroll report" });
  }
});

// Render a stored report as the WH-347 PDF (report page + Statement of
// Compliance). Rendered from the stored snapshot so a download always
// matches exactly what was generated.
router.get("/certified-payroll/reports/:id/pdf", async (req, res) => {
  try {
    const companyId = req.user?.companyId;
    if (!companyId) return void res.status(401).json({ error: "No company context" });
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) return void res.status(400).json({ error: "Invalid report id" });

    const [report] = await db
      .select()
      .from(certifiedPayrollReportsTable)
      .where(and(eq(certifiedPayrollReportsTable.id, id), eq(certifiedPayrollReportsTable.companyId, companyId)));
    if (!report) return void res.status(404).json({ error: "Report not found" });

    // Render EXCLUSIVELY from the stored snapshot: `data.header` carries the
    // project/contract/contractor/fringe values captured at generation time,
    // so later settings edits never alter an already-generated report.
    const snapshot = report.data as Wh347Report & {
      header?: {
        contractorName: string;
        contractorAddress: string;
        projectName: string;
        contractNumber: string;
        awardingAgency: string;
        projectLocation: string;
        fringe: { paidToFunds: boolean; paidInCash: boolean; exceptions: string; remarks: string };
      };
    };
    let header = snapshot.header;
    if (!header) {
      // Legacy report generated before headers were snapshotted — fall back
      // to current job/company settings once (regeneration will backfill).
      const job = await loadJob(companyId, report.jobId);
      if (!job) return void res.status(404).json({ error: "Job not found" });
      const [company] = await db
        .select()
        .from(companiesTable)
        .where(eq(companiesTable.id, companyId));
      header = {
        contractorName: company?.name ?? "",
        contractorAddress: company?.address ?? "",
        projectName: job.cpProjectName || job.title,
        contractNumber: job.cpContractNumber || "",
        awardingAgency: job.cpAwardingAgency || "",
        projectLocation: [job.address, job.city, job.state].filter(Boolean).join(", "),
        fringe: {
          paidToFunds: company?.cpFringePaidToFunds ?? false,
          paidInCash: company?.cpFringePaidInCash ?? true,
          exceptions: company?.cpFringeExceptions ?? "",
          remarks: company?.cpFringeRemarks ?? "",
        },
      };
    }

    const pdfData: Wh347PdfData = {
      contractorName: header.contractorName,
      contractorAddress: header.contractorAddress,
      payrollNumber: report.payrollNumber,
      projectName: header.projectName,
      contractNumber: header.contractNumber,
      awardingAgency: header.awardingAgency,
      projectLocation: header.projectLocation,
      report: snapshot,
      warnings: (report.warnings as Wh347Warning[]) ?? [],
      fringe: header.fringe,
    };
    const pdf = await generateWh347Pdf(pdfData);

    res.setHeader("Content-Type", "application/pdf");
    res.setHeader(
      "Content-Disposition",
      `attachment; filename="WH-347 - Payroll ${report.payrollNumber} - week ending ${report.weekEnding}.pdf"`,
    );
    res.send(pdf);
  } catch (err) {
    console.error("Certified payroll PDF failed:", err);
    res.status(500).json({ error: "Failed to render certified payroll PDF" });
  }
});

export default router;
